import 'dotenv/config';
import { DjsConnect, DjsClientSocket } from "@unitn-asa/deliveroo-js-sdk/client";
import { createWorld, idFromToken, key, WAIT_MS } from './shared/world.js';
import { createPathfinding, moves } from './shared/pathfinding.js';
import { nearestDelivery as nearestAvailableDelivery, parcelActionUtility } from './shared/strategy.js';
import { createTeam, meetingTiles } from './shared/team.js';

const HOST = process.env.HOST;
const BDI_TOKEN = process.env.BDI_TOKEN;
const socket = DjsConnect( HOST, BDI_TOKEN );

/** @type { function ({x:number, y:number}, {x:number, y:number}): number } */
function distance( {x:x1, y:y1}, {x:x2, y:y2}) {
    const dx = Math.abs( Math.round(x1) - Math.round(x2) )
    const dy = Math.abs( Math.round(y1) - Math.round(y2) )
    return dx + dy;
}

const LLM_ID = idFromToken( process.env.LLM_TOKEN );

/**
 * Belief revision
 */

// me, map, other agents, crates and capacity are shared with the LLM agent (shared/world.js)
const world = createWorld( socket );
const { me, tileTypes, occupied, crates, forbidden } = world;
const spawnerTiles = world.spawnTiles;      //parcels spawner
const walkableTiles = world.walkableTiles;
const move = world.move;

const { canEnter, bfs, distancesFrom, distancesTo } = createPathfinding( world );

// coordination with the LLM agent: on a tie for a parcel, the BDI agent keeps it
const team = createTeam( socket, world, LLM_ID );

let stepSeconds = 0.05;      // duration of a move
let decayPerSecond = 1;      // points a parcel loses every second
const DECAY_SECONDS = { 'frame': 0.05, '1s': 1, '2s': 2, '5s': 5, '10s': 10 };

let observationDistance = 5;  // -1 = the agent sees the whole map

socket.onConfig( ( config ) => {
    stepSeconds = ( config?.GAME?.player?.movement_duration ?? 50 ) / 1000;
    decayPerSecond = 1 / ( DECAY_SECONDS[ config?.GAME?.parcels?.decaying_event ] ?? Infinity );
    observationDistance = config?.GAME?.player?.observation_distance ?? observationDistance;
} );

// a parcel out of sight is remembered for this long, then another agent has probably taken it
const PARCEL_MEMORY_MS = 10000;

// pause between two putdowns of the same delivery, so that each group counts as a separate delivery
const BATCH_PAUSE_MS = 200;

// waiting for another agent to clear the way
const MAX_WAITS = 10;

// a meeting the LLM agent does not close is abandoned after this time
const MEET_MAX_MS = 90000;

/**
 * @type { Map< string, {id: string, carriedBy?: string, x:number, y:number, reward:number} > }
 */
const parcels = new Map();

const carrying = new Map();
//let myAgent;

socket.onSensing( async ( sensing ) => {
    // add or update perceived parcels
    const now = Date.now();
    for (const p of sensing.parcels) {
        parcels.set( p.id, { ...p, seenAt: now } );
        
        // check parcels being carried by me
        if ( p.carriedBy == me.id ) 
            carrying.set( p.id, p );
        else  
            carrying.delete( p.id );
    }

    // a parcel no longer perceived is forgotten only if it should be in sight, if it was carried
    // (it moves), or if it has not been seen for a while; otherwise it is out of sight but still there
    // parcels handed over by the LLM agent are remembered until they are seen gone
    const perceived_ids = new Set( sensing.parcels.map( p => p.id ) );
    for ( const [ id, p ] of parcels ) {
        if ( perceived_ids.has( id ) ) continue;
        const forgotten = now - p.seenAt > PARCEL_MEMORY_MS && ! team.handoffParcels.has( id );
        if ( p.carriedBy || inSight( p ) || forgotten || estimatedReward( p ) <= 0 )
            parcels.delete( id );
    }

    team.shareParcels( sensing.parcels );

    for ( const id of carrying.keys() ) {
        if ( ! perceived_ids.has( id ) )
            carrying.delete( id );
    }

    if ( carrying.size === 0 )
        myAgent?.cancelCurrent( 'go_deliver' );
} )

// true if the tile is surely in sight 
function inSight ( { x, y } ) {
    if ( observationDistance == -1 ) return true;
    return Math.abs( Math.round( x ) - Math.round( me.x ) ) + Math.abs( Math.round( y ) - Math.round( me.y ) ) < observationDistance;
}

// reward of a parcel now, counting the decay since it was last seen
function estimatedReward ( parcel ) {
    const seconds = ( Date.now() - ( parcel.seenAt ?? Date.now() ) ) / 1000;
    return parcel.reward - decayPerSecond * seconds;
}

// steps from each tile to the nearest delivery tile, following the arrows
let stepsToDelivery = new Map();

socket.onMap( () => {
    stepsToDelivery = distancesTo( world.allowedDeliveryTiles() );
} )

// parcels seen by the LLM agent: added to my beliefs, unless I have seen them more recently
function mergeTeammateParcels ( list ) {
    const now = Date.now();
    for ( const p of list ) {
        if ( ! p?.id || ! Number.isInteger( p.x ) || ! Number.isInteger( p.y ) ) continue;
        const known = parcels.get( p.id );
        if ( known && ( known.carriedBy || now - known.seenAt < 500 ) ) continue;
        parcels.set( p.id, { id: p.id, x: p.x, y: p.y, reward: Number( p.reward ) || 0, seenAt: now } );
    }
}

socket.onMsg( (id, name, msg) =>{
    if ( id != LLM_ID) return;
    if ( team.handle( msg, { onParcels: mergeTeammateParcels } ) ) {
        if ( team.meeting && team.meeting.at == null ) team.meeting.at = Date.now();
        return;
    }
    if ( msg?.type == 'avoid'){
        forbidden.add( key(msg.x, msg.y) );
        stepsToDelivery = distancesTo( world.allowedDeliveryTiles() );
        console.log( `[Avoid] (${msg.x},${msg.y}) from LLM agent` );
    }
    if ( msg?.type == 'no_deliver'){
        world.noDelivery.add( key(msg.x, msg.y) );
        stepsToDelivery = distancesTo( world.allowedDeliveryTiles() );
        console.log( `[No delivery] (${msg.x},${msg.y}) from LLM agent` );
    }
    if ( msg?.type == 'carry'){
        const n = Number( msg.n );
        world.deliverBatch = Number.isInteger( n ) && n > 0 ? n : null;
        console.log( `[Carry] deliver ${world.deliverBatch ?? 'any number of'} parcels at a time, from LLM agent` );
    }
    }
)

// parcels to deliver with each putdown, or null if there is no rule or it cannot be followed (capacity too small)
function batchSize () {
    const n = world.deliverBatch;
    return n != null && n <= world.capacity ? n : null;
}

// true if the parcels I carry are enough for a delivery
function readyToDeliver () {
    return carrying.size > 0 && carrying.size >= ( batchSize() ?? 1 );
}

function deliveryDistance ( {x, y} ) {
    return stepsToDelivery.get( key( Math.round(x), Math.round(y) ) ) ?? Infinity;
}

function stepsIn ( steps, {x, y} ) {
    return steps.get( key( Math.round(x), Math.round(y) ) ) ?? Infinity;
}

// nearest delivery tile
function nearestDelivery ( position ) {
    return nearestAvailableDelivery( world, position, distancesFrom );
}

function pickExploreTarget(){
    const steps = distancesFrom( me );
    let candidates = [];
    if( spawnerTiles.length > 0 ){
        candidates = spawnerTiles;
    } else { candidates = walkableTiles; }

    let reachable = [];
    for( const t of candidates ){
        const len = stepsIn( steps, t );
        if ( len < Infinity ){
            reachable.push({x: t.x, y: t.y, len: len});
        }
    }
    
    const far = reachable.filter( tile => tile.len > 3);

    let pool =[];
    if (far.length > 0){
        pool = far;
    } else { pool = reachable; }

    let index = Math.floor( Math.random() * pool.length );
    return pool[index];
} 

/**
 * Options generation and filtering function
 */
function optionsGeneration () {

    // TODO revisit beliefset revision so to trigger option generation only in the case a new parcel is observed

    /**
     * Options generation
     * @type { Array< [string, ...any] > }
     */
    // a meeting asked by the LLM agent comes before everything else
    if ( team.meeting ) {
        myAgent.push( [ 'go_meet' ] );
        return;
    }

    const options = []
    const steps = distancesFrom( me );

    if ( readyToDeliver() )
        options.push( [ 'go_deliver' ] );

    if ( carrying.size < world.capacity )
        for (const parcel of parcels.values())
            // a parcel on the ground is always on a whole tile; skip it while another agent stands on it,
            // and leave it to the LLM agent if it is going there and is closer
            if ( ! parcel.carriedBy && Number.isInteger( parcel.x ) && Number.isInteger( parcel.y )
                && ! occupied.has( key( parcel.x, parcel.y ) )
                && ! team.leaveToTeammate( parcel.id, stepsIn( steps, parcel ) ) )
                options.push( [ 'go_pick_up', parcel.x, parcel.y, parcel.id ] );

    /**
     * Options filtering: the best one is the one with the highest utility
     */
    let best_option;
    let best = 0;
    for (const option of options) {
        const u = utility( option, steps );
        if ( u > best ) {
            best_option = option;
            best = u;
        }
    }

    myAgent.push( best_option ?? ['explore'] );

    // tell the LLM agent which parcel I am going for
    const current = myAgent.intention_queue[0]?.predicate;
    if ( current?.[0] == 'go_pick_up' && parcels.has( current[3] ) )
        team.claim( current[3], stepsIn( steps, parcels.get( current[3] ) ) );
}

/**
 * Generate options at every sensing event
 */
socket.onSensing( optionsGeneration )
setInterval( optionsGeneration, 500 );

// /**
//  * Alternatively, generate options continuously
//  */
// while (true) {
//     if ( ! me.id || ! parcels.size ) {
//         await new Promise( res => setTimeout( res, 100 ) );
//         continue;
//     }
//     optionsGeneration();
//     await new Promise( res => setTimeout( res ) );
// }



/**
 * Intention revision loop
 */
class IntentionRevision {

    /** @type {IntentionDeliberation[]} */
    #intention_queue = new Array();
    get intention_queue () {
        return this.#intention_queue;
    }

    cancelCurrent ( predicate ) {
        const current = this.intention_queue[0];
        if ( current?.predicate[0] === predicate ) {
            console.log( 'Canceling invalid intention', current.predicate );
            current.stop();
        }
    }

    async loop ( ) {
        while ( true ) {
            // Consumes intention_queue if not empty
            if ( this.intention_queue.length > 0 ) {
                console.log( 'intentionRevision.loop', this.intention_queue.map(i=>i.predicate) );
            
                // Current intention
                const intention = this.intention_queue[0];
                
                // Is queued intention still valid? Do I still want to achieve it?
                // TODO this hard-coded implementation is an example
                let id = intention.predicate[3]
                let p = parcels.get(id)
                if ( intention.predicate[0] == 'go_pick_up' && p && p.carriedBy ) {
                    console.log( 'Skipping intention because no more valid', intention.predicate )
                }
                else if (intention.predicate[0] == 'go_deliver' && ! readyToDeliver()) {
                    console.log( 'Skipping intention because no more valid', intention.predicate )
                }
                else {
                    await intention.achieve().catch( error => {
                        console.log( 'Failed intention', ...intention.predicate, 'with error:', error );
                    } );
                }

                // Remove from the queue
                this.intention_queue.shift();
            }
            if ( this.intention_queue.length > 0 )
                await new Promise( res => setImmediate( res ) );
            else
                await new Promise( res => setTimeout( res, 50 ) );
        }
    }

    // async push ( predicate ) { }

    /** @type { function(...any): void } */
    log ( ...args ) {
        console.log( ...args )
    }

    /**
     * @abstract
     * @param { [string, ...any] } predicate is in the form ['go_to', x, y]
     */
    async push ( predicate ) {
    }

}

/**
 * @extends { IntentionRevision }
 */
class IntentionRevisionQueue extends IntentionRevision {

    /**
     * @param { [string, ...any] } predicate is in the form ['go_to', x, y]
     */
    async push ( predicate ) {
        
        // Check if already queued
        if ( this.intention_queue.find( (i) => i.predicate.join(' ') == predicate.join(' ') ) )
            return; // intention is already queued

        console.log( 'IntentionRevisionQueue.push', predicate );
        const intention = new IntentionDeliberation( this, predicate );
        this.intention_queue.push( intention );
    }

}

class IntentionRevisionReplace extends IntentionRevision {

    /**
     * @param { [string, ...any] } predicate is in the form ['go_to', x, y]
     */
    async push ( predicate ) {

        // Check if already queued
        const last = this.intention_queue[this.intention_queue.length - 1];        
        if ( last && last.predicate.join(' ') == predicate.join(' ') ) {
            return; // intention is already being achieved
        }
        
        console.log( 'IntentionRevisionReplace.push', predicate );
        const intention = new IntentionDeliberation( this, predicate );
        this.intention_queue.push( intention );
        
        // Force current intention stop 
        if ( last ) {
            last.stop();
        }
    }

}

/* points expected from the parcels I carry if delivered after some seconds
function carriedValue ( seconds ) {
    let total = 0;
    for ( const parcel of carrying.values() )
        total += Math.max( 0, parcel.reward - decayPerSecond * seconds );
    return total;
}*/

// utility = points per second, so that delivering and collecting more can be compared
// parcel reward plus the bonus for delivering a parcel picked up by the LLM agent
function rewardWithBonus ( parcel, reward = parcel.reward ) {
    return reward + ( team.handoffParcels.has( parcel.id ) ? team.handoffBonus : 0 );
}

function carryingWithBonus () {
    return [ ...carrying.values() ].map( p => ( { ...p, reward: rewardWithBonus( p ) } ) );
}

function utility ( predicate, steps = distancesFrom( me ) ) {
    if ( predicate[0] === 'explore' ) return 0;
    if ( predicate[0] === 'go_meet' ) return team.meeting ? Infinity : -Infinity;

    if ( predicate[0] === 'go_deliver' ) {
        if ( ! readyToDeliver() ) return -Infinity;
        /*const seconds = ( deliveryDistance( me ) + 1 ) * stepSeconds;
        if ( seconds == Infinity ) return -Infinity;
        return carriedValue( seconds ) / seconds;*/
        return parcelActionUtility( {
            action: predicate[0],
            carrying: carryingWithBonus(),
            deliveryDistance: deliveryDistance( me ),
            stepSeconds,
            decayPerSecond,
        } );
    }

    if ( predicate[0] === 'go_pick_up' ) {
        const parcel = parcels.get( predicate[3] );
        if ( ! parcel || parcel.carriedBy ) return -Infinity;
        return parcelActionUtility( {
            action: predicate[0],
            carrying: carryingWithBonus(),
            deliveryDistance: deliveryDistance( parcel ),
            stepsToParcel: stepsIn( steps, parcel ),
            parcelReward: rewardWithBonus( parcel, estimatedReward( parcel ) ),
            stepSeconds,
            decayPerSecond,
        } );
    }

    return -Infinity;
}

class IntentionRevisionRevise extends IntentionRevision {

    /**
     * @param { [string, ...any] } predicate is in the form ['go_to', x, y]
     */
    async push ( predicate ) {
        console.log( 'Revising intention queue. Received', ...predicate );
        
        let current = this.intention_queue[0];

        // if the queue is empty, add the new one
        if(current == undefined){
            const intention = new IntentionDeliberation( this, predicate );
            this.intention_queue.push( intention );
            return;
        }
        
        // if the new one is alewady in the queue, return
        if ( this.intention_queue.find( (i) => i.predicate.join(' ') == predicate.join(' ') ) ){
            return;
        }

        const newUtility = utility(predicate);
        const currentUtility = utility(current.predicate);

        // if current = -Infinity OR the new one is much better -> add the new one and stop the current
        if(currentUtility == -Infinity || newUtility > currentUtility * 1.2 ){ //if it is better than 20%
            const intention = new IntentionDeliberation( this, predicate );
            this.intention_queue.push( intention );
    
            current.stop();
        }

        
    }

}

/**
 * Start intention revision loop
 */

// const myAgent = new IntentionRevisionQueue();
//const myAgent = new IntentionRevisionReplace();
const myAgent = new IntentionRevisionRevise();
myAgent.loop();



/**
 * IntentionDeliberation
 */
class IntentionDeliberation {

    // Plan currently used for achieving the desire 
    /** @type { Plan | undefined } */
    #current_plan;
    
    // This is used to stop the intentionDeliberation
    #stopped = false;
    get stopped () {
        return this.#stopped;
    }
    stop () {
        // this.log( 'stop intentionDeliberation', ...this.#predicate );
        this.#stopped = true;
        if ( this.#current_plan)
            this.#current_plan.stop();
    }

    /**
     * #parent refers to caller
     */
    #parent;

    /**
     * Desire to be achieved, for example ['go_to', x, y]
     * @type { [string, ...any] } predicate is in the form ['go_to', x, y]
     */
    #predicate;
    get predicate () {
        return this.#predicate;
    }

    /**
     * @param { IntentionRevision | PlanBase } parent 
     * @param { [string, ...any] } predicate 
     */
    constructor ( parent, predicate ) {
        this.#parent = parent;
        this.#predicate = predicate;
    }

    /** @type { function(...any): void } */
    log ( ...args ) {
        if ( this.#parent && this.#parent.log )
            this.#parent.log( '\t', ...args )
        else
            console.log( ...args )
    }

    #started = false;
    /**
     * Using the plan library to achieve an intention
     * @returns { Promise<boolean> } the result of the plan execution
     */
    async achieve () {
        // Cannot start twice
        if ( this.#started)
            return false;
        else
            this.#started = true;

        // Trying all plans in the library
        for (const planClass of planLibrary) {

            // if stopped then quit
            if ( this.stopped ) throw [ 'stopped intention', ...this.predicate ];

            // if plan is 'statically' applicable
            if ( planClass.isApplicableTo( ...this.predicate ) ) {
                // plan is instantiated
                this.#current_plan = new planClass(this.#parent);
                this.log('achieving intention', ...this.predicate, 'with plan', planClass.name);
                // and plan is executed and result returned
                try {
                    const plan_res = await this.#current_plan?.execute( ...this.predicate );
                    this.log( 'successful intention', ...this.predicate, 'with plan', planClass.name, 'with result:', plan_res );
                    return plan_res || false;
                // or errors are caught so to continue with next plan
                } catch (error) {
                    this.log( 'failed intention', ...this.predicate,'with plan', planClass.name, 'with error:', error );
                }
            }

        }

        // if stopped then quit
        if ( this.stopped ) throw [ 'stopped intention', ...this.predicate ];

        // no plans have been found to satisfy the intention
        // this.log( 'no plan satisfied the intention ', ...this.predicate );
        throw ['no plan satisfied the intention ', ...this.predicate ]
    }

}

/**
 * @typedef { {
 *      stop: ()=>void,
 *      stopped: boolean,
 *      log: (...arg0: any[])=>void,
 *      subIntention: (predicate: any) => Promise<any>,
 *      execute: function (string, ...any) : Promise<boolean>
 * } } Plan
 */

/**
 * @typedef { {
 *      name: string,
 *      isApplicableTo: function (string, ...any) : boolean,
 *      prototype: Plan
 * } } PlanClass
 */

/**
 * Plan library
 * @type { PlanClass [] }
 */
const planLibrary = [];

/**
 * @abstract
 */
class PlanBase {

    // This is used to stop the plan
    #stopped = false;
    stop () {
        // this.log( 'stop plan' );
        this.#stopped = true;
        for ( const i of this.#sub_intentions ) {
            i.stop();
        }
    }
    get stopped () {
        return this.#stopped;
    }

    /**
     * #parent refers to caller
     */
    #parent;

    /**
     * @param { IntentionDeliberation } parent
     */
    constructor ( parent ) {
        this.#parent = parent;
    }

    /** @type { function(...any): void } */
    log ( ...args ) {
        if ( this.#parent && this.#parent.log )
            this.#parent.log( '\t', ...args )
        else
            console.log( ...args )
    }

    // this is an array of sub intention. Multiple ones could eventually being achieved in parallel.
    /** @type { IntentionDeliberation [] } */
    #sub_intentions = [];

    /**
     * @param { [string, ...any] } predicate 
     * @returns { Promise<boolean> }
     */
    async subIntention ( predicate ) {
        const sub_intention = new IntentionDeliberation( this, predicate );
        this.#sub_intentions.push( sub_intention );
        return sub_intention.achieve();
    }

}

/**
 * @implements { Plan }
 */
class GoPickUp extends PlanBase {

    /**
     * @type { function( string, ...any ) : boolean } 
     */
    static isApplicableTo ( go_pick_up, x, y, id ) {
        return go_pick_up == 'go_pick_up';
    }

    /**
     * @type { function( string, ...any ) : Promise<boolean> } 
     */
    async execute ( go_pick_up, x, y, id ) {
        if ( this.stopped ) throw ['stopped']; // if stopped then quit
        await this.subIntention( ['go_to', x, y] );
        if ( this.stopped ) throw ['stopped']; // if stopped then quit
        const picked = await socket.emitPickup()
        if ( this.stopped ) throw ['stopped']; // if stopped then quit

        // if no parcel was picked up, remove it from the beliefset and throw an error
        if ( ! picked?.length ) {
            parcels.delete( id );
            throw [ 'no parcel picked up', id ];
        }
        
        // update parcels beliefset and carrying set
        for (const p of picked) {
            const parcel = parcels.get(p.id);
            if (parcel) {
                parcel.carriedBy = me.id;
                carrying.set(parcel.id, parcel);
            }
        }

        return true;
    }

}

class Explore extends PlanBase {
    static isApplicableTo(explore){
        if (explore == 'explore'){
            return true;
        } return false;
    }

    async execute(explore){
        let target = pickExploreTarget();
        if ( !target ) throw ['no tile to explore']; //if target doesn't exist
        if ( this.stopped ) throw ['stopped'];
        await this.subIntention(['go_to', target.x, target.y]);
        if ( this.stopped ) throw ['stopped'];  

        return true;
    }
}


class GoToBFS extends PlanBase{
    static isApplicableTo(go_to, x, y){
        return go_to == 'go_to' 
    }

    async execute(go_to, x, y){
        let replans = 0; //how many times recalculated

        while (true){
            if ( this.stopped ) throw ['stopped'];
            const sx = Math.round(me.x);
            const sy = Math.round(me.y);

            if( sx == x && sy == y ) return true;

            const path = bfs( {x: sx, y: sy}, {x, y}, true ); 

            if ( path == null ) throw ['no path'];

            for (const direction of path ){
                if ( this.stopped ) throw ['stopped'];

                const m = moves.find( m => m.name == direction );
                const nx = Math.round( me.x ) + m.dx;
                const ny = Math.round( me.y ) + m.dy;
                if ( forbidden.has( key( nx, ny ) ) ) break;

                if ( ! await move( direction ) ) {
                    replans++;
                    if ( replans > 3 ) throw ['stuck'];
                    break;
                }
            }
        }
    }
}

/**
 * @implements { Plan }
 * @extends { PlanBase }
 */
class GoDeliver extends PlanBase {

    /**
     * @type { function( string ) : boolean }
     */
    static isApplicableTo ( go_deliver ) {
        return go_deliver == 'go_deliver';
    }

    /**
     * @type { function( string ) : Promise<boolean> }
     */
    async execute ( go_deliver ) {
        if ( this.stopped || ! readyToDeliver() )
            throw [ 'no parcels to deliver' ];

        const delivery = nearestDelivery( me );
        if ( ! delivery )
            throw [ 'no delivery tile available' ];

        await this.subIntention( [ 'go_to', delivery.x, delivery.y ] );
        if ( this.stopped || ! readyToDeliver() ) throw [ 'stopped' ];

        // with the rule "exactly N parcels at a time": one putdown for each group of N, the rest stays carried
        const n = batchSize();
        const groups = [];
        if ( n == null ) groups.push( [] );                    // [] = put down everything
        else {
            const ids = [ ...carrying.keys() ];
            for ( let i = 0; i + n <= ids.length; i += n ) groups.push( ids.slice( i, i + n ) );
        }

        for ( const [ i, group ] of groups.entries() ) {
            // the mission counts the parcels that disappear together: wait a few frames between two groups
            if ( i > 0 ) await new Promise( res => setTimeout( res, BATCH_PAUSE_MS ) );
            const dropped = await socket.emitPutdown( group );

            // delivered parcels disappear from the game, so forget them
            for (const p of dropped) {
                parcels.delete(p.id);
                carrying.delete(p.id);
            }
        }
        return true;
    }
}

/**
 * Used when the only way is through another agent: wait for it to move
 * @implements { Plan }
 * @extends { PlanBase }
 */
class WaitAndGo extends PlanBase {

    static isApplicableTo ( go_to, x, y ) {
        return go_to == 'go_to';
    }

    async execute ( go_to, x, y ) {
        let waits = 0;

        while ( Math.round(me.x) != x || Math.round(me.y) != y ) {
            if ( this.stopped ) throw ['stopped'];

            if ( occupied.has( key(x, y) ) ) throw ['target occupied'];

            const sx = Math.round(me.x);
            const sy = Math.round(me.y);

            // go around the other agents if possible, otherwise queue behind them
            const path = bfs( {x: sx, y: sy}, {x, y}, true ) ?? bfs( {x: sx, y: sy}, {x, y} );
            if ( path == null ) throw ['no path'];

            const next = moves.find( m => m.name == path[0] );
            const free = ! occupied.has( key(sx + next.dx, sy + next.dy) );

            if ( free && await move( path[0] ) ) {
                waits = 0;
            } else {
                if ( ++waits > MAX_WAITS ) throw ['still blocked'];
                await new Promise( res => setTimeout( res, WAIT_MS ) );
            }
        }
        return true;
    }
}

/**
 * Meeting asked by the LLM agent: reach a tile within the radius and wait there until the LLM agent ends the meeting
 * @implements { Plan }
 * @extends { PlanBase }
 */
class GoMeet extends PlanBase {

    static isApplicableTo ( go_meet ) {
        return go_meet == 'go_meet';
    }

    async execute ( go_meet ) {
        let announced = false;
        while ( team.meeting ) {
            if ( this.stopped ) throw ['stopped'];
            const m = team.meeting;
            if ( Date.now() - ( m.at ?? Date.now() ) > MEET_MAX_MS ) {
                console.log( '[Meet] no end of the meeting from the LLM agent, giving up' );
                team.meeting = null;
                break;
            }

            const here = { x: Math.round( me.x ), y: Math.round( me.y ) };
            if ( Math.abs( here.x - m.x ) + Math.abs( here.y - m.y ) <= m.radius && ! forbidden.has( key( here.x, here.y ) ) ) {
                if ( ! announced ) {
                    announced = true;
                    console.log( `[Meet] waiting at (${here.x},${here.y})` );
                    await team.say( { type: 'at_meet', x: here.x, y: here.y } );
                }
                await new Promise( res => setTimeout( res, 100 ) );
                continue;
            }

            announced = false;
            const tile = meetingTiles( world, distancesFrom( me ), m ).find( t => ! occupied.has( key( t.x, t.y ) ) );
            if ( ! tile ) throw ['no reachable meeting tile'];
            try {
                await this.subIntention( [ 'go_to', tile.x, tile.y ] );
            } catch ( error ) {
                if ( this.stopped ) throw ['stopped'];
                await new Promise( res => setTimeout( res, WAIT_MS ) );
            }
        }
        return true;
    }
}

// plan classes are added to plan library 
planLibrary.push( GoMeet )
planLibrary.push( GoPickUp )
planLibrary.push( Explore )
planLibrary.push( GoToBFS )
planLibrary.push( GoDeliver )
planLibrary.push( WaitAndGo )
