import "dotenv/config";
import OpenAI from "openai";
import { DjsConnect } from "@unitn-asa/deliveroo-js-sdk/client";
import { createWorld, key, sleep, WAIT_MS, lightPhase, idFromToken } from "./shared/world.js";
import { createPathfinding } from "./shared/pathfinding.js";
import {
    chooseBestStandardAction,
    nearestDelivery as nearestAvailableDelivery,
    parcelActionUtility,
} from "./shared/strategy.js";
import { createTeam, meetingTiles, handoffTile } from "./shared/team.js";

/**
 * LLM agent
 *
 * Missions arrive in the chat from "mission-master" as natural language.
 * For each mission:
 *   1. Planner:  decides if the mission is worth doing and writes a plan
 *   2. Executor: ReAct loop (Thought / Action / Observation) that runs the plan with the tools
 *   3. Replanner: if the executor fails, the planner is called again with what went wrong
 * The memory (game state, mission history, tool catalogue) is rebuilt before every LLM call.
 */

// Configuration

const LLM_BASE_URL = process.env.LITELLM_BASE_URL || "https://llm.bears.disi.unitn.it/v1";
const LLM_API_KEY = process.env.LITELLM_API_KEY;
const MODEL = process.env.LOCAL_MODEL || "llama-3.3-70b";

const HOST = process.env.HOST;
const TOKEN = process.env.LLM_TOKEN;
const BDI_ID = idFromToken( process.env.BDI_TOKEN );

if ( ! LLM_API_KEY ) {
    console.error( "Error: missing LITELLM_API_KEY in .env" );
    process.exit( 1 );
}
if ( ! HOST || ! TOKEN ) {
    console.error( "Error: missing HOST or LLM_TOKEN in .env" );
    process.exit( 1 );
}

const MISSION_MASTER_ID = "mission-master";
const MAX_EXECUTOR_STEPS = 15;
const MAX_REPLANS = 2;
// longest time to wait for the BDI agent at a meeting point
const MEET_MAX_MS = 60000;
// a parcel seen by the BDI agent is remembered for this long
const HEARD_PARCEL_MS = 5000;
// a mission interrupted by newer missions is put back in the queue at most this many times
const MAX_REQUEUES = 2;

const client = new OpenAI( { baseURL: LLM_BASE_URL, apiKey: LLM_API_KEY } );
const socket = DjsConnect( HOST, TOKEN );

console.log( `LLM agent: model ${MODEL} at ${LLM_BASE_URL}, game at ${HOST}` );

// Beliefs: me, map, other agents, crates, capacity and forbidden tiles are shared with the BDI agent (shared/world.js)

const world = createWorld( socket );
const { me, tileTypes, deliveryTiles, spawnTiles, forbidden } = world;
const { bfs, distancesFrom, distancesTo } = createPathfinding( world );
const myTile = world.myTile;

// coordination with the BDI agent: on a tie for a parcel, the LLM agent leaves it to the BDI agent
const team = createTeam( socket, world, BDI_ID, { yieldOnTie: true } );

let stepSeconds = 0.05;
let decayPerSecond = 1;
const DECAY_SECONDS = { 'frame': 0.05, '1s': 1, '2s': 2, '5s': 5, '10s': 10 };
let stepsToDelivery = new Map();
let observationDistance = 5;  // -1 = the agent sees the whole map

socket.onConfig( ( config ) => {
    stepSeconds = ( config?.GAME?.player?.movement_duration ?? 50 ) / 1000;
    decayPerSecond = 1 / ( DECAY_SECONDS[ config?.GAME?.parcels?.decaying_event ] ?? Infinity );
    observationDistance = config?.GAME?.player?.observation_distance ?? observationDistance;
} );

// true if the tile is surely in sight: a parcel there that I do not see is not there anymore
function inSight ( { x, y } ) {
    if ( observationDistance == -1 ) return true;
    return Math.abs( Math.round( x ) - Math.round( me.x ) ) + Math.abs( Math.round( y ) - Math.round( me.y ) ) < observationDistance;
}

function refreshDeliverySteps () {
    stepsToDelivery = distancesTo( world.allowedDeliveryTiles() );
}

socket.onMap( refreshDeliverySteps );

/** @type { Map< string, {id:string, x:number, y:number, reward:number, carriedBy?:string, seenAt:number} > } */
const parcels = new Map();

socket.onSensing( ( sensing ) => {
    parcels.clear();
    const now = Date.now();
    for ( const p of sensing.parcels ?? [] ) parcels.set( p.id, { ...p, seenAt: now } );
    team.shareParcels( sensing.parcels ?? [] );
} );

/** @type { Map< string, {id:string, x:number, y:number, reward:number, seenAt:number} > } parcels seen by the BDI agent */
const heardParcels = new Map();

function mergeTeammateParcels ( list ) {
    const now = Date.now();
    for ( const p of list )
        if ( p?.id && Number.isInteger( p.x ) && Number.isInteger( p.y ) )
            heardParcels.set( p.id, { id: p.id, x: p.x, y: p.y, reward: Number( p.reward ) || 0, seenAt: now } );
}

// parcels on the ground that I see, plus those seen by the BDI agent a short time ago
function knownFreeParcels () {
    const now = Date.now();
    for ( const [ id, p ] of heardParcels )
        if ( now - p.seenAt > HEARD_PARCEL_MS || parcels.has( id ) || inSight( p ) ) heardParcels.delete( id );
    return [ ...parcels.values(), ...heardParcels.values() ].filter( p => ! p.carriedBy );
}

// parcels I put down for the BDI agent: I must not pick them up again
const handedOver = new Set();

function carried () {
    return [ ...parcels.values() ].filter( p => p.carriedBy == me.id );
}

function estimatedReward ( parcel ) {
    const seconds = ( Date.now() - parcel.seenAt ) / 1000;
    return parcel.reward - decayPerSecond * seconds;
}

function batchSize () {
    const n = world.deliverBatch;
    return n != null && n <= world.capacity ? n : null;
}

function readyToDeliver ( count = carried().length ) {
    // when parcels are handed over, the BDI agent follows the batch rule
    if ( team.handoffBonus > 0 ) return count > 0;
    return count > 0 && count >= ( batchSize() ?? 1 );
}

// with the handoff mission, every parcel I carry is worth the bonus too (the BDI agent delivers it)
function carriedForUtility () {
    const carrying = carried();
    if ( team.handoffBonus == 0 ) return carrying;
    return carrying.map( p => ( { ...p, reward: p.reward + team.handoffBonus } ) );
}

function deliveryDistance ( position ) {
    return stepsToDelivery.get( key( Math.round( position.x ), Math.round( position.y ) ) ) ?? Infinity;
}

function explorationTarget () {
    const steps = distancesFrom( me );
    const current = myTile();
    const pool = ( spawnTiles.length > 0 ? spawnTiles : world.walkableTiles )
        .map( tile => ( { ...tile, steps: steps.get( key( tile.x, tile.y ) ) ?? Infinity } ) )
        .filter( tile => Number.isFinite( tile.steps )
            && ( tile.x != current.x || tile.y != current.y )
            && ! world.occupied.has( key( tile.x, tile.y ) ) );
    const far = pool.filter( tile => tile.steps > 3 );
    const candidates = far.length > 0 ? far : pool;
    if ( candidates.length == 0 ) return null;
    return candidates[ Math.floor( Math.random() * candidates.length ) ];
}

function bestStandardAction () {
    const carrying = carriedForUtility();
    const steps = distancesFrom( me );
    const options = [];

    if ( readyToDeliver( carrying.length ) && team.handoffBonus > 0 && BDI_ID ) {
        // handoff mission: put the parcels down next to a delivery tile, the BDI agent delivers them
        const target = handoffTile( world, steps, stepsToDelivery );
        if ( target ) {
            const utility = parcelActionUtility( {
                action: 'go_deliver',
                carrying,
                deliveryDistance: target.steps,
                stepSeconds,
                decayPerSecond,
            } );
            if ( Number.isFinite( utility ) && utility > 0 )
                options.push( { action: 'handoff', target: { x: target.x, y: target.y }, utility } );
        }
    } else if ( readyToDeliver( carrying.length ) ) {
        const target = nearestAvailableDelivery( world, me, distancesFrom );
        if ( target ) {
            const utility = parcelActionUtility( {
                action: 'go_deliver',
                carrying,
                deliveryDistance: deliveryDistance( me ),
                stepSeconds,
                decayPerSecond,
            } );
            if ( Number.isFinite( utility ) && utility > 0 )
                options.push( { action: 'deliver', target, utility } );
        }
    }

    if ( carrying.length < world.capacity ) {
        for ( const parcel of knownFreeParcels() ) {
            if ( parcel.carriedBy || ! Number.isInteger( parcel.x ) || ! Number.isInteger( parcel.y ) )
                continue;
            if ( world.occupied.has( key( parcel.x, parcel.y ) ) ) continue;
            if ( handedOver.has( parcel.id ) ) continue;

            const parcelSteps = steps.get( key( parcel.x, parcel.y ) ) ?? Infinity;
            // the BDI agent is going there and is closer (or as close)
            if ( team.leaveToTeammate( parcel.id, parcelSteps ) ) continue;
            const utility = parcelActionUtility( {
                action: 'go_pick_up',
                carrying,
                deliveryDistance: deliveryDistance( parcel ),
                stepsToParcel: parcelSteps,
                parcelReward: estimatedReward( parcel ),
                stepSeconds,
                decayPerSecond,
            } );
            if ( Number.isFinite( utility ) && utility > 0 )
                options.push( { action: 'pickup', target: { x: parcel.x, y: parcel.y }, parcelId: parcel.id, steps: parcelSteps, utility } );
        }
    }

    const best = chooseBestStandardAction( options );
    if ( best )
        return {
            ...best,
            alternatives: options
                .filter( option => Number.isFinite( option.utility ) && option.utility > 0 )
                .sort( ( a, b ) => b.utility - a.utility )
                .slice( 0, 5 ),
        };

    const target = explorationTarget();
    return target ? { action: 'explore', target: { x: target.x, y: target.y } } : { action: 'wait' };
}

async function goToTarget ( target, { shouldInterrupt = () => false, avoidAgentsOnly = false } = {} ) {
    for ( let attempt = 0; attempt < 6; attempt++ ) {
        if ( shouldInterrupt() ) return 'interrupted';

        const start = myTile();
        if ( start.x == target.x && start.y == target.y ) return 'arrived';

        const path = bfs( start, target, true ) ?? ( avoidAgentsOnly ? null : bfs( start, target, false ) );
        if ( ! path ) return 'unreachable';

        for ( const direction of path ) {
            if ( shouldInterrupt() ) return 'interrupted';
            if ( ! await world.move( direction, shouldInterrupt ) ) {
                if ( shouldInterrupt() ) return 'interrupted';
                if ( world.light != 'green' ) return 'blocked';
                await sleep( WAIT_MS );
                break;
            }
        }
    }

    const end = myTile();
    return end.x == target.x && end.y == target.y ? 'arrived' : 'blocked';
}

// Tools

// the agent that sent the mission being executed (answers go back to it)
let currentSender = MISSION_MASTER_ID;

// go_to stops when a new mission arrives: the current mission goes back in the queue, after the new one
const INTERRUPTED = "Interrupted: a new mission arrived";
function newMissionWaiting () {
    return currentEntry != null && currentEntry.requeues < MAX_REQUEUES && queue.some( e => e.preempts );
}

function toInt ( value ) {
    const n = Number( value );
    return Number.isInteger( n ) ? n : null;
}

// tiles from {"tiles": [{x, y}, ...]} or from a single {x, y}; null if a coordinate is not an integer
function tilesFrom ( args ) {
    const list = Array.isArray( args?.tiles ) ? args.tiles : [ args ];
    const tiles = list.map( t => ( { x: toInt( t?.x ), y: toInt( t?.y ) } ) );
    if ( tiles.length == 0 || tiles.some( t => t.x === null || t.y === null ) ) return null;
    return tiles;
}

const TOOLS = {

    // get_state: the LLM doesn't see the game, without this it would invent positions and coordinates.
    get_state: {
        description: "get_state {}: your position, score, carried parcels, capacity, map size, delivery tiles and the nearest free parcels",
        run: async () => {
            const steps = distancesFrom( me );
            const withSteps = ( t ) => ( { ...t, steps: steps.get( key( t.x, t.y ) ) ?? "unreachable" } );
            const freeParcels = [ ...parcels.values() ]
                .filter( p => ! p.carriedBy )
                .map( p => withSteps( { x: Math.round( p.x ), y: Math.round( p.y ), reward: p.reward } ) )
                .sort( ( a, b ) => ( typeof a.steps == "number" ? a.steps : 1e9 ) - ( typeof b.steps == "number" ? b.steps : 1e9 ) )
                .slice( 0, 5 );
            return JSON.stringify( {
                me: { name: me.name, ...myTile(), score: me.score },
                carrying: carried().map( p => ( { id: p.id, reward: p.reward } ) ),
                capacity: world.capacity === Infinity ? "unlimited" : world.capacity,
                map: { width: world.width, height: world.height, x_range: [ 0, world.width - 1 ], y_range: [ 0, world.height - 1 ] },
                delivery_tiles: world.allowedDeliveryTiles().map( withSteps ),
                no_delivery_tiles: [ ...world.noDelivery ],
                deliver_exactly: world.deliverBatch,
                nearest_free_parcels: freeParcels,
                forbidden_tiles: [ ...forbidden ],
                traffic_light: world.light,
            } );
        },
    },

    best_standard_action: {
        description: "best_standard_action {}: returns the best pickup or delivery by the BDI points-per-second utility, with target coordinates",
        run: async () => JSON.stringify( bestStandardAction() ),
    },

    // calculate: to avoid the LLM errors with calculations
    calculate: {
        description: 'calculate {"expression": "4*2"}: evaluates an arithmetic expression (+ - * / % ** and parentheses)',
        run: async ( { expression } ) => {
            const expr = String( expression ?? "" ).replace( /\^/g, "**" );
            if ( ! /^[\d\s+\-*/%().]+$/.test( expr ) ) return "Error: only numbers, + - * / % ** and parentheses are allowed";
            try {
                const value = Function( `"use strict"; return (${expr});` )();
                return String( value );
            } catch ( error ) {
                return `Error: ${error.message}`;
            }
        },
    },


    // go_to: the LLM decides where to go, the code calculates how to get there
    go_to: {
        description: 'go_to {"x": 4, "y": 7}: walks to the tile (x, y) along the shortest path, avoiding walls, arrows and forbidden tiles',
        run: async ( { x, y } ) => {
            const target = { x: toInt( x ), y: toInt( y ) };
            if ( target.x === null || target.y === null ) return "Error: x and y must be integers (use calculate first)";
            if ( ! tileTypes.has( key( target.x, target.y ) ) ) return `Error: (${target.x},${target.y}) is outside the map`;
            if ( tileTypes.get( key( target.x, target.y ) ) == "0" ) return `Error: (${target.x},${target.y}) is a wall`;
            if ( forbidden.has( key( target.x, target.y ) ) ) return `Error: (${target.x},${target.y}) is a forbidden tile`;

            const result = await goToTarget( target, { shouldInterrupt: newMissionWaiting } );
            if ( result == 'interrupted' ) return INTERRUPTED;
            if ( result == 'arrived' ) return `Arrived at (${target.x},${target.y})`;
            if ( result == 'unreachable' ) return `Error: (${target.x},${target.y}) is not reachable from (${myTile().x},${myTile().y})`;
            const end = myTile();
            return `Error: blocked, stopped at (${end.x},${end.y})`;
        },
    },

    // pickup: pickup parcels
    pickup: {
        description: "pickup {}: picks up the parcels on your current tile",
        run: async () => {
            const picked = await socket.emitPickup();
            if ( ! picked?.length ) return `No parcel picked up at (${myTile().x},${myTile().y})`;
            return `Picked up ${picked.length} parcel(s): ${JSON.stringify( picked.map( p => ( { id: p.id, reward: p.reward } ) ) )}`;
        },
    },

    // putdown : thanks to this the LLM understands if the parcel was put down or delivered
    putdown: {
        description: "putdown {}: puts down all carried parcels on your current tile (on a delivery tile they are delivered)",
        run: async () => {
            const tile = myTile();
            if ( world.noDelivery.has( key( tile.x, tile.y ) ) )
                return `Error: (${tile.x},${tile.y}) is a tile where you must never deliver, move to another tile first`;
            const dropped = await socket.emitPutdown();
            if ( ! dropped?.length ) return "Nothing put down (you carry no parcels)";
            const here = myTile();
            const isDelivery = deliveryTiles.some( t => t.x == here.x && t.y == here.y );
            return `Put down ${dropped.length} parcel(s) at (${here.x},${here.y})${isDelivery ? ", a delivery tile" : ""}`;
        },
    },

    // find_tile: for the missions that describe a tile with words
    find_tile: {
        description: 'find_tile {"which": "leftmost|rightmost|topmost|bottommost|nearest", "kind": "any|delivery|spawn"}: finds a tile by description; ties are broken by distance',
        run: async ( { which = "nearest", kind = "any" } ) => {
            let pool;
            if ( kind == "delivery" ) pool = world.allowedDeliveryTiles();
            else if ( kind == "spawn" ) pool = spawnTiles;
            else pool = [ ...tileTypes.entries() ].filter( ( [ , t ] ) => t != "0" ).map( ( [ k ] ) => {
                const [ x, y ] = k.split( "," ).map( Number );
                return { x, y };
            } );

            const steps = distancesFrom( me );
            const reachable = pool.filter( t => steps.has( key( t.x, t.y ) ) && ! forbidden.has( key( t.x, t.y ) ) );
            if ( reachable.length == 0 ) return `Error: no reachable ${kind} tile`;

            const score = {
                leftmost: t => t.x,
                rightmost: t => -t.x,
                bottommost: t => t.y,
                topmost: t => -t.y,
                nearest: () => 0,
            }[ which ];
            if ( ! score ) return "Error: which must be leftmost, rightmost, topmost, bottommost or nearest";

            const best = Math.min( ...reachable.map( score ) );
            const candidates = reachable.filter( t => score( t ) == best );
            candidates.sort( ( a, b ) => steps.get( key( a.x, a.y ) ) - steps.get( key( b.x, b.y ) ) );
            const t = candidates[ 0 ];
            return JSON.stringify( { x: t.x, y: t.y, steps: steps.get( key( t.x, t.y ) ), other_tiles_with_same_score: candidates.length - 1 } );
        },
    },

    // avoid_tile: for missions like "do not step on (x,y)"; all the tiles in one call, so that the BDI agent knows them sooner
    avoid_tile: {
        description: 'avoid_tile {"tiles": [{"x": 2, "y": 2}, {"x": 3, "y": 2}]}: never step on these tiles again (tiles that give a penalty); pass all of them in one call',
        run: async ( args ) => {
            const tiles = tilesFrom( args );
            if ( ! tiles ) return 'Error: give {"tiles": [{"x": 2, "y": 2}, ...]} with integer coordinates';
            for ( const t of tiles ) {
                forbidden.add( key( t.x, t.y ) );
                if ( BDI_ID ) await socket.emitSay( BDI_ID, { type: 'avoid', x: t.x, y: t.y } );
            }
            refreshDeliverySteps();
            return `Tiles ${tiles.map( t => `(${t.x},${t.y})` ).join( " " )} will be avoided`;
        },
    },

    // avoid_delivery: for missions like "never deliver in (x,y)"
    avoid_delivery: {
        description: 'avoid_delivery {"tiles": [{"x": 15, "y": 31}, {"x": 16, "y": 31}]}: never deliver on these tiles again (walking over them is fine); pass all of them in one call',
        run: async ( args ) => {
            const tiles = tilesFrom( args );
            if ( ! tiles ) return 'Error: give {"tiles": [{"x": 15, "y": 31}, ...]} with integer coordinates';
            for ( const t of tiles ) {
                world.noDelivery.add( key( t.x, t.y ) );
                if ( BDI_ID ) await socket.emitSay( BDI_ID, { type: 'no_deliver', x: t.x, y: t.y } );
            }
            refreshDeliverySteps();
            return `No delivery on ${tiles.map( t => `(${t.x},${t.y})` ).join( " " )} from now on`;
        },
    },

    // deliver_exactly: for missions like "deliver exactly 3 parcels at a time"; the BDI agent follows the rule
    deliver_exactly: {
        description: 'deliver_exactly {"n": 3}: from now on the BDI agent delivers exactly n parcels with each putdown; n = 0 removes the rule',
        run: async ( { n } ) => {
            const count = toInt( n );
            if ( count === null || count < 0 ) return "Error: n must be a whole number, 0 or more";
            world.deliverBatch = count > 0 ? count : null;
            if ( BDI_ID ) await socket.emitSay( BDI_ID, { type: 'carry', n: count } );
            if ( count == 0 ) return "Rule removed: deliveries with any number of parcels";
            if ( count > world.capacity ) return `Warning: n = ${count} is more than the capacity (${world.capacity}), the rule cannot be followed`;
            return `From now on the BDI agent delivers exactly ${count} parcel(s) at a time`;
        },
    },

    // handoff_mode: for missions like "a parcel picked up by one agent and delivered by another gives a bonus"
    handoff_mode: {
        description: 'handoff_mode {"bonus": 500}: from now on you put your parcels down next to a delivery tile and the BDI agent delivers them, to get the bonus for parcels picked up by one agent and delivered by the other; bonus = 0 stops it',
        run: async ( { bonus } ) => {
            const value = Number( bonus );
            if ( ! Number.isFinite( value ) || value < 0 ) return "Error: bonus must be a number, 0 or more";
            if ( ! BDI_ID ) return "Error: the BDI agent is not known (BDI_TOKEN missing)";
            team.handoffBonus = value;
            await team.say( { type: 'handoff_mode', bonus: value } );
            return value > 0
                ? `Handoff mode on (bonus ${value}): your parcels are left next to a delivery tile for the BDI agent`
                : "Handoff mode off";
        },
    },

    // meet: for missions like "both agents within distance 3 of (x,y), waiting for each other"
    meet: {
        description: 'meet {"x": 5, "y": 5, "radius": 3, "wait_seconds": 5}: you and the BDI agent both go within radius (Manhattan distance) of (x, y) and wait there together for wait_seconds',
        run: async ( { x, y, radius = 3, wait_seconds = 5 } ) => {
            const m = { x: toInt( x ), y: toInt( y ), radius: toInt( radius ) };
            if ( m.x === null || m.y === null || m.radius === null || m.radius < 0 )
                return "Error: x, y and radius must be integers (use calculate first)";
            if ( ! BDI_ID ) return "Error: the BDI agent is not known (BDI_TOKEN missing)";
            if ( meetingTiles( world, distancesFrom( me ), m ).length == 0 )
                return `Error: no reachable tile within ${m.radius} of (${m.x},${m.y})`;

            team.teammateAtMeeting = null;
            await team.say( { type: 'meet', ...m } );
            const deadline = Date.now() + MEET_MAX_MS;
            const inside = () => {
                const t = myTile();
                return Math.abs( t.x - m.x ) + Math.abs( t.y - m.y ) <= m.radius && ! forbidden.has( key( t.x, t.y ) );
            };
            const end = async ( text ) => {
                await team.say( { type: 'meet_done' } );
                return text;
            };

            while ( ! inside() && Date.now() < deadline ) {
                const tile = meetingTiles( world, distancesFrom( me ), m ).find( t => ! world.occupied.has( key( t.x, t.y ) ) );
                if ( ! tile ) { await sleep( WAIT_MS ); continue; }
                const result = await goToTarget( tile );
                if ( result != 'arrived' ) await sleep( WAIT_MS );
            }
            if ( ! inside() ) return end( `Error: could not reach a tile within ${m.radius} of (${m.x},${m.y})` );

            while ( ! team.teammateAtMeeting && Date.now() < deadline ) await sleep( 100 );
            if ( ! team.teammateAtMeeting ) return end( "Error: the BDI agent did not reach the meeting point in time" );

            const seconds = Math.min( 30, Math.max( 0, Number( wait_seconds ) || 0 ) );
            await sleep( seconds * 1000 );
            const here = myTile();
            const other = team.teammateAtMeeting;
            return end( `Both agents waited ${seconds}s within ${m.radius} of (${m.x},${m.y}): you at (${here.x},${here.y}), the BDI agent at (${other.x},${other.y})` );
        },
    },

    // reply: reply privately to the sender
    reply: {
        description: 'reply {"text": "rome"}: sends a private message to whoever sent the mission',
        run: async ( { text } ) => {
            if ( ! text ) return "Error: empty text";
            await socket.emitSay( currentSender, String( text ) );
            return `Sent to ${currentSender}: ${text}`;
        },
    },

    // shout: for missions that require to shout the answer
    shout: {
        description: 'shout {"text": "rome"}: sends a message to everybody in the game',
        run: async ( { text } ) => {
            if ( ! text ) return "Error: empty text";
            await socket.emitShout( String( text ) );
            return `Shouted: ${text}`;
        },
    },

};

// groups the description for the prompt
const TOOL_CATALOGUE = Object.values( TOOLS ).map( t => `- ${t.description}` ).join( "\n" );

// Memory

/** @type { {text:string, decision:string, outcome:string}[] } */
const missionHistory = [];

// awards announced by mission-master: they show which missions gave points and which took them away
const awardLog = [];

// reconstruct the memory before a call, so it is dinamically updated
async function memorySnapshot () {
    const history = missionHistory.slice( -8 )
        .map( m => `- "${m.text}" -> ${m.decision}; ${m.outcome}` ).join( "\n" ) || "(none)";
    const awards = awardLog.slice( -8 ).map( a => `- ${a}` ).join( "\n" ) || "(none)";
    return [
        `GAME STATE: ${await TOOLS.get_state.run( {} )}`,
        `PREVIOUS MISSIONS:\n${history}`,
        `RECENT AWARDS:\n${awards}`,
    ].join( "\n\n" );
}

const GAME_RULES = `
You control an agent in Deliveroo.js, a grid game where agents pick up parcels and deliver them on delivery tiles for points.
Coordinates: x grows to the right, y grows upwards. (0,0) is the bottom-left corner.
"top" means the highest y, "bottom" y = 0, "left" x = 0, "right" the highest x.
Special missions arrive in natural language from the mission master. Some give points, some take points away.
You have a teammate, the BDI agent, that collects and delivers parcels by itself; some tools coordinate with it.
`.trim();

// LLM calls

// call with temperature = 0, for predictable answers
async function callModel ( messages ) {
    for ( let attempt = 1; attempt <= 3; attempt++ ) {
        try {
            const response = await client.chat.completions.create( { model: MODEL, messages, temperature: 0 } );
            return response.choices?.[ 0 ]?.message?.content ?? "";
        } catch ( error ) {
            console.log( `[LLM error, attempt ${attempt}] ${error.message}` );
            await sleep( 1000 * attempt );
        }
    }
    return "";
}

// returns the first complete JSON object in the text (the model sometimes adds comments or more objects)
function parseJson ( text ) {
    for ( let start = text.indexOf( "{" ); start != -1; start = text.indexOf( "{", start + 1 ) ) {
        let depth = 0;
        let inString = false;
        for ( let i = start; i < text.length; i++ ) {
            const c = text[ i ];
            if ( inString ) {
                if ( c == "\\" ) i++;
                else if ( c == '"' ) inString = false;
            } else if ( c == '"' ) inString = true;
            else if ( c == "{" ) depth++;
            else if ( c == "}" && --depth == 0 ) {
                try {
                    return JSON.parse( text.slice( start, i + 1 ) );
                } catch {
                    break;
                }
            }
        }
    }
    return null;
}

// Planner / Replanner

const PLANNER_PROMPT = `
${GAME_RULES}

You are the PLANNER. Given a mission, decide whether it is worth doing and write a short plan.

Available tools:
${TOOL_CATALOGUE}

Decision rules:
- If the mission states points (e.g. "+10pts", "-10pts", "lose 50 points"), use that number as expected_bonus.
  If it states no points, expected_bonus is null: never invent a number.
- Negative points, penalties, "forbidden", "do not step on" => the mission must NOT be performed.
  If it names tiles to stay away from, the plan is only ONE avoid_tile call with all of them (worth_doing = true).
  If it names tiles where you must not deliver ("never deliver in (x,y)"), the plan is only ONE avoid_delivery call
  with all of them (worth_doing = true): you can still walk over them, so do NOT use avoid_tile for these.
- "Deliver exactly N parcels at a time" with a bonus => the plan is only ONE deliver_exactly call with n = N
  (worth_doing = true; write the number as a digit, e.g. "one" => 1). If the mission makes deliveries worth LESS
  (e.g. points multiplied by 0.3) it is not worth doing.
- A question to answer is always worth doing (it costs nothing).
- A bonus for parcels picked up by one agent and delivered by another => the plan is only ONE handoff_mode call
  with that bonus (worth_doing = true); your teammate is the BDI agent, parcels are then handed over automatically.
- Both agents (you and your teammate) near / within distance D of a tile, waiting for each other => the plan is only
  ONE meet call with x, y and radius = D (worth_doing = true, unless the bonus is negative).
- Traffic light missions (green / yellow / red light) are handled automatically: the agent already stops on yellow and red.
  For them the plan is empty and worth_doing = false (reason: "handled automatically").
- Positive bonus or no points stated => worth doing, unless the target is unreachable.
- Never invent coordinates: arithmetic goes through calculate, tiles described in words go through find_tile.
- Facts already in GAME STATE (map size, position, parcels) can be used directly, without tools.
- To deliver or drop a parcel you must carry one: if you carry none, first go to a free parcel and pick it up.
- Even if you receive a mission that is the same as a previous one, you must plan it again (the game state may have changed and you may receive new points).

Answer ONLY with ONE JSON object, no other text:
{"worth_doing": true, "expected_bonus": 10, "reason": "...", "plan": ["step 1", "step 2"]}
`.trim();

// points written in the mission ("+10pts", "lose 50 points", "Bonus is 500pts"), or null if there are none
function statedPoints ( mission ) {
    const match = String( mission ).match( /([+-]?)\s*(\d+(?:\.\d+)?)\s*(?:pts?|points?)\b/i );
    if ( ! match ) return null;
    const value = Number( match[ 2 ] );
    const before = mission.slice( 0, match.index );
    const negative = match[ 1 ] == '-' || /\b(lose|loses|losing|penalty|penalt|minus|cost|costs)\b/i.test( before );
    return negative ? -value : value;
}

// plan works as a planner and a replanner. first time planner, second time (failure not null) replanner
async function plan ( mission, failure = null ) {
    const user = [
        await memorySnapshot(),
        `MISSION: ${mission}`,
        failure ? `THE PREVIOUS PLAN FAILED:\n${failure}\nWrite a new plan that avoids the problem, or give up (worth_doing = false).` : "",
    ].filter( Boolean ).join( "\n\n" );

    const messages = [
        { role: "system", content: PLANNER_PROMPT },
        { role: "user", content: user },
    ];
    for ( let attempt = 0; attempt < 2; attempt++ ) {
        const output = await callModel( messages );
        const decision = parseJson( output );
        if ( decision && Array.isArray( decision.plan ) ) {
            // the bonus is taken from the text of the mission, not from the model
            decision.expected_bonus = statedPoints( mission );
            return decision;
        }
        console.log( `[Planner] invalid output:\n${output}` );
        messages.push( { role: "assistant", content: output } );
        messages.push( { role: "user", content: "Answer again with ONE JSON object only, with the keys worth_doing, expected_bonus, reason, plan." } );
    }
    return { worth_doing: false, expected_bonus: null, reason: "planner output not valid", plan: [] };
}

// Executor (ReAct loop)

const EXECUTOR_PROMPT = `
${GAME_RULES}

You are the EXECUTOR. Carry out the plan for the mission, one tool call at a time.

Available tools (Action Input is always a JSON object, {} when there are no arguments):
${TOOL_CATALOGUE}

Output exactly ONE of these two formats:

Thought: <brief reasoning>
Action: <tool name>
Action Input: <JSON object>

Thought: <brief reasoning>
Final Answer: DONE <short summary>   (or: FAILED <what went wrong>)

Rules:
- One Action per message, then wait for the Observation. Never write the Observation yourself.
- Never compute arithmetic yourself: use calculate.
- Never guess positions or tiles: use get_state or find_tile.
- For standard parcel collection/delivery, use best_standard_action instead of choosing targets by guesswork.
- Answers to questions must be the bare answer only (e.g. "rome", "42"), lowercase, no sentence.
  Use shout if the mission says to shout, otherwise reply.
- If a tool returns an Error, try another way; if the mission cannot be completed, answer FAILED.
`.trim();

function parseStep ( text ) {
    const action = text.match( /^Action:\s*([a-z_]+)/im )?.[ 1 ];
    if ( action ) {
        const inputText = text.match( /^Action Input:\s*([\s\S]*)$/im )?.[ 1 ] ?? "{}";
        return { action, input: parseJson( inputText ) ?? {} };
    }
    const final = text.match( /^Final Answer:\s*([\s\S]*)$/im )?.[ 1 ];
    if ( final ) return { final: final.trim() };
    return null;
}

async function execute ( mission, decision ) {
    const messages = [
        { role: "system", content: EXECUTOR_PROMPT },
        {
            role: "user",
            content: `${await memorySnapshot()}\n\nMISSION: ${mission}\n\nPLAN:\n${decision.plan.map( ( s, i ) => `${i + 1}. ${s}` ).join( "\n" )}`,
        },
    ];

    for ( let i = 0; i < MAX_EXECUTOR_STEPS; i++ ) {
        // the model sometimes writes a fake Observation: cut it
        const output = ( await callModel( messages ) ).split( /^Observation:/im )[ 0 ].trim();
        console.log( `[Executor ${i + 1}]\n${output}` );
        messages.push( { role: "assistant", content: output } );

        const parsed = parseStep( output );
        if ( ! parsed ) {
            messages.push( { role: "user", content: "Observation: Error: invalid format. Output one Action or one Final Answer." } );
            continue;
        }
        if ( parsed.final ) {
            return { ok: /^DONE/i.test( parsed.final ), summary: parsed.final };
        }

        const tool = TOOLS[ parsed.action ];
        const observation = tool
            ? await tool.run( parsed.input ).catch( error => `Error: ${error.message}` )
            : `Error: unknown tool '${parsed.action}'. Tools: ${Object.keys( TOOLS ).join( ", " )}`;
        console.log( `[Observation] ${observation}` );
        if ( observation == INTERRUPTED ) return { ok: false, interrupted: true, summary: INTERRUPTED };
        messages.push( { role: "user", content: `Observation: ${observation}` } );
    }
    return { ok: false, summary: `FAILED: no result after ${MAX_EXECUTOR_STEPS} steps` };
}

// Mission handling

// planner -> if it isn't worth it, ignore -> executor -> if it fails, replanner (max 2 times) -> register result in missionHistory
async function handleMission ( mission ) {
    console.log( `\n=== MISSION: ${mission} ===` );

    let decision = await plan( mission );
    for ( let replans = 0; ; replans++ ) {
        console.log( `[Planner] ${JSON.stringify( decision )}` );

        if ( ! decision.worth_doing ) {
            missionHistory.push( { text: mission, decision: "ignored", outcome: decision.reason } );
            return;
        }

        const result = await execute( mission, decision );
        console.log( `[Result] ${result.summary}` );
        if ( result.interrupted ) return 'interrupted';
        if ( result.ok || replans >= MAX_REPLANS ) {
            missionHistory.push( { text: mission, decision: "done", outcome: result.summary } );
            return;
        }

        decision = await plan( mission, result.summary );
    }
}

// Special missions take priority over the deterministic standard parcel loop.
const queue = [];
let busy = false;
let standardActionInProgress = false;
let standardLoopStarted = false;

// mission being planned or executed
let currentEntry = null;

async function processQueue () {
    if ( busy || standardActionInProgress ) return;
    busy = true;
    try {
        while ( queue.length > 0 ) {
            const entry = queue.shift();
            // a question has already been answered while it waited in the queue
            if ( await entry.answered ) continue;
            entry.preempts = false;
            currentEntry = entry;
            currentSender = entry.sender;
            try {
                const outcome = await handleMission( entry.text );
                if ( outcome == 'interrupted' ) {
                    entry.requeues++;
                    console.log( `[Queue] "${entry.text}" interrupted, it goes back in the queue` );
                    queue.push( entry );
                }
            } catch ( error ) {
                console.log( `[Error] ${error.stack ?? error}` );
            } finally {
                currentEntry = null;
            }
        }
    } finally {
        busy = false;
    }
}

// Questions: answered as soon as they arrive, also while another mission is running (they do not move the agent)

const QUESTION_PROMPT = `
${GAME_RULES}

You read ONE mission. Decide if it ONLY asks to answer a question or to compute a value and send the answer in the chat
(no moving, no parcels).
If yes, answer with: {"question": true, "expression": "...", "answer": "...", "shout": false}
- "expression": the arithmetic expression to compute, only if the answer is a calculation (e.g. "(5*(5+3)/2)+2"), otherwise "".
  The code computes it: do not compute it yourself.
- "answer": the bare answer, lowercase, no sentence (e.g. "rome"); "" if there is an expression.
- "shout": true if the mission says to shout or to tell everybody, otherwise false.
If the mission asks anything else (going somewhere, delivering, avoiding tiles, rules for the game), answer {"question": false}.
Answer ONLY with ONE JSON object, no other text.
`.trim();

// announcement of the red light green light mission (e.g. "Green: move freely! Yellow: ... Red: moving is penalized!")
const LIGHT_ANNOUNCEMENT = /\bgreen\b[\s\S]*\bred\b|\bred\b[\s\S]*\bgreen\b/i;

// only the missions that may be questions are checked, the others go to the planner without waiting
const MAYBE_QUESTION = /\?|\b(answer|calculate|compute|how much|how many|what|which|who|shout|tell|reply|capital)\b/i;

// returns true if the mission was a question and has been answered
async function answerIfQuestion ( entry ) {
    if ( ! MAYBE_QUESTION.test( entry.text ) ) return false;
    try {
        const output = await callModel( [
            { role: "system", content: QUESTION_PROMPT },
            { role: "user", content: `GAME STATE: ${await TOOLS.get_state.run( {} )}\n\nMISSION: ${entry.text}` },
        ] );
        const decision = parseJson( output );
        if ( ! decision?.question ) return false;

        let answer = String( decision.answer ?? "" ).trim().toLowerCase();
        if ( decision.expression ) {
            const value = await TOOLS.calculate.run( { expression: decision.expression } );
            if ( ! value.startsWith( "Error" ) ) answer = value;
        }
        if ( ! answer ) return false;

        if ( decision.shout ) await socket.emitShout( answer );
        else await socket.emitSay( entry.sender, answer );
        console.log( `[Question] "${entry.text}" -> ${decision.shout ? "shouted" : "replied"} "${answer}"` );
        missionHistory.push( { text: entry.text, decision: "answered", outcome: answer } );
        return true;
    } catch ( error ) {
        console.log( `[Question] ${error.message ?? error}` );
        return false;
    }
}

async function deliverStandardParcels () {
    const carriedParcels = carried();
    const n = batchSize();
    const groups = [];
    if ( n == null ) groups.push( [] );
    else {
        const ids = carriedParcels.map( p => p.id );
        for ( let i = 0; i + n <= ids.length; i += n )
            groups.push( ids.slice( i, i + n ) );
    }

    for ( const [ index, group ] of groups.entries() ) {
        if ( queue.length > 0 || busy ) break;
        if ( index > 0 ) await sleep( 200 );
        if ( queue.length > 0 || busy ) break;
        const dropped = await socket.emitPutdown( group );
        if ( ! dropped?.length ) {
            console.log( "[Standard] putdown returned no parcels" );
            break;
        }
        for ( const parcel of dropped ) parcels.delete( parcel.id );
        console.log( `[Standard] delivered ${dropped.length} parcel(s)` );
    }
}

async function performStandardAction () {
    if ( world.light != 'green' ) return;

    const decision = bestStandardAction();
    if ( decision.action == 'wait' ) return;
    console.log( `[Standard] ${decision.action}${decision.utility != null ? ` (utility ${decision.utility.toFixed(2)})` : ''}` );
    if ( decision.action == 'pickup' ) await team.claim( decision.parcelId, decision.steps );

    let parcelLost = false;
    const movement = await goToTarget( decision.target, {
        shouldInterrupt: () => {
            if ( queue.length > 0 || busy ) return true;
            if ( decision.action == 'pickup' && ! stillWorthPicking( decision ) ) return parcelLost = true;
            return false;
        },
        avoidAgentsOnly: true,
    } );
    if ( parcelLost ) {
        heardParcels.delete( decision.parcelId );
        console.log( `[Standard] parcel at (${decision.target.x},${decision.target.y}) taken or left to the BDI agent, choosing again` );
        return;
    }
    if ( movement == 'interrupted' || queue.length > 0 || busy ) return;
    if ( movement != 'arrived' ) {
        console.log( `[Standard] could not reach ${decision.action} target (${decision.target.x},${decision.target.y}): ${movement}` );
        return;
    }

    if ( decision.action == 'pickup' ) {
        heardParcels.delete( decision.parcelId );
        const picked = await socket.emitPickup();
        if ( ! picked?.length ) {
            console.log( `[Standard] no parcel to pick up at (${decision.target.x},${decision.target.y})` );
            return;
        }
        for ( const parcel of picked ) {
            const known = parcels.get( parcel.id );
            if ( known ) known.carriedBy = me.id;
        }
        console.log( `[Standard] picked up ${picked.length} parcel(s)` );
    } else if ( decision.action == 'deliver' && readyToDeliver() ) {
        await deliverStandardParcels();
    } else if ( decision.action == 'handoff' && team.handoffBonus > 0 ) {
        await handOverParcels();
    }
}

// false if the parcel I am going to is gone, taken by someone, or the BDI agent is going there and is closer
function stillWorthPicking ( { parcelId, target } ) {
    const seen = parcels.get( parcelId );
    if ( seen?.carriedBy ) return false;
    if ( ! seen && inSight( target ) ) return false;
    const claim = team.teammateClaim;
    if ( claim?.id == parcelId ) {
        const steps = distancesFrom( me ).get( key( target.x, target.y ) ) ?? Infinity;
        if ( team.leaveToTeammate( parcelId, steps ) ) return false;
    }
    return true;
}

// puts down the carried parcels for the BDI agent, tells it where they are, then frees the tile
async function handOverParcels () {
    const dropped = await socket.emitPutdown();
    if ( ! dropped?.length ) return;
    const here = myTile();
    const list = dropped.map( p => ( { id: p.id, x: here.x, y: here.y, reward: p.reward } ) );
    for ( const p of list ) handedOver.add( p.id );
    await team.say( { type: 'handoff', list } );
    console.log( `[Standard] handed over ${list.length} parcel(s) at (${here.x},${here.y})` );

    // the BDI agent does not go to a tile with another agent on it
    const steps = distancesFrom( me );
    const aside = world.walkableTiles.find( t => steps.get( key( t.x, t.y ) ) == 1
        && ! world.occupied.has( key( t.x, t.y ) )
        && ! world.deliveryTiles.some( d => d.x == t.x && d.y == t.y ) )
        ?? world.walkableTiles.find( t => steps.get( key( t.x, t.y ) ) == 1 && ! world.occupied.has( key( t.x, t.y ) ) );
    if ( aside ) await goToTarget( aside, { shouldInterrupt: () => queue.length > 0 || busy, avoidAgentsOnly: true } );
}

async function standardLoop () {
    while ( true ) {
        if ( busy || standardActionInProgress || queue.length > 0 || ! me.id || tileTypes.size == 0 ) {
            await sleep( 100 );
            continue;
        }

        standardActionInProgress = true;
        try {
            await performStandardAction();
        } catch ( error ) {
            console.error( `[Standard] ${error.stack ?? error}` );
        } finally {
            standardActionInProgress = false;
            if ( queue.length > 0 ) processQueue();
        }
        await sleep( 250 );
    }
}

socket.onMsg( ( id, name, msg ) => {
    if ( BDI_ID && id == BDI_ID ) {
        team.handle( msg, { onParcels: mergeTeammateParcels } );
        return;
    }
    const text = typeof msg == "string" ? msg : JSON.stringify( msg );
    if ( id != MISSION_MASTER_ID ) {
        //console.log( `[Chat] ${name}: ${text}` );
        return;
    }
    
    if ( text.includes( "🏅" ) ) {
        console.log( `[Award] ${text}` );
        // red light penalties would fill the memory: the light is handled by world.move()
        if ( ! /red light/i.test( text ) ) awardLog.push( text.replace( /^.*?\[Mission\]\s*/, "" ) );
        return;
    }

    // light phases (green / yellow / red) are handled by shared/world.js, not by the LLM
    if ( lightPhase( text ) ) return;

    const mission = text.replace( /^.*?\[Mission\]\s*/, "" ).trim();
    if ( ! mission ) return;
    // a mission that may be a question interrupts go_to only once it is known that it is not one;
    // the traffic light announcement never does (the light is handled by world.move())
    const isLight = LIGHT_ANNOUNCEMENT.test( mission );
    const entry = { text: mission, sender: id, requeues: 0, preempts: ! isLight && ! MAYBE_QUESTION.test( mission ) };
    entry.answered = answerIfQuestion( entry ).then( answered => {
        if ( ! answered && ! isLight ) entry.preempts = true;
        return answered;
    } );
    queue.push( entry );
    processQueue();
} );

socket.onConnect( () => {
    console.log( "Connected, waiting for missions from mission-master..." );
    if ( ! standardLoopStarted ) {
        standardLoopStarted = true;
        standardLoop();
    }
} );
