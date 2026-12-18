import { key } from './world.js';

/**
 * Coordination between the two agents of the team (BDI and LLM), through private messages.
 *
 * Messages:
 *   {type:'claim', id, steps}          I am going to pick up this parcel, it is this many steps away
 *   {type:'parcels', list}             parcels I see, so that the teammate knows them too
 *   {type:'handoff_mode', bonus}       a parcel picked up by one agent and delivered by the other gives a bonus
 *   {type:'handoff', list}             I put down these parcels for you: pick them up and deliver them
 *   {type:'meet', x, y, radius}        reach a tile within radius of (x,y) and wait there
 *   {type:'at_meet', x, y}             I am waiting at the meeting point
 *   {type:'meet_done'}                 the meeting is over
 */

// a claim not renewed for this long is ignored (the teammate may have changed its mind)
const CLAIM_MS = 3000;
// parcels are sent to the teammate at most once in this time
const SHARE_MS = 1000;

export function createTeam ( socket, world, teammateId, { yieldOnTie = false } = {} ) {

    const team = {
        teammateId,

        /** @type { {id:string, steps:number, at:number} | null } parcel the teammate is going to pick up */
        teammateClaim: null,

        // points for each parcel picked up by one agent and delivered by the other, 0 = no such mission
        handoffBonus: 0,
        /** @type { Set<string> } parcels put down by the teammate for me */
        handoffParcels: new Set(),

        /** @type { {x:number, y:number, radius:number} | null } */
        meeting: null,
        /** @type { {x:number, y:number} | null } where the teammate waits for the meeting */
        teammateAtMeeting: null,

        async say ( msg ) {
            if ( ! teammateId ) return;
            try {
                await socket.emitSay( teammateId, msg );
            } catch ( error ) {
                console.log( `[Team] message ${msg.type} not sent: ${error.message ?? error}` );
            }
        },

        // tells the teammate which parcel I am going for; repeated claims of the same parcel are sent once a second
        _lastClaim: null,
        async claim ( parcelId, steps ) {
            const last = team._lastClaim;
            if ( last && last.id == parcelId && Date.now() - last.at < CLAIM_MS / 3 ) return;
            team._lastClaim = { id: parcelId, at: Date.now() };
            await team.say( { type: 'claim', id: parcelId, steps } );
        },

        // true if I should leave the parcel to the teammate: it is going there and it is closer (ties: one agent yields)
        leaveToTeammate ( parcelId, mySteps ) {
            const claim = team.teammateClaim;
            if ( ! claim || claim.id != parcelId || Date.now() - claim.at > CLAIM_MS ) return false;
            if ( claim.steps < mySteps ) return true;
            return claim.steps == mySteps && yieldOnTie;
        },

        _lastShare: 0,
        async shareParcels ( parcels ) {
            if ( Date.now() - team._lastShare < SHARE_MS ) return;
            team._lastShare = Date.now();
            const list = parcels
                .filter( p => ! p.carriedBy && Number.isInteger( p.x ) && Number.isInteger( p.y ) )
                .map( p => ( { id: p.id, x: p.x, y: p.y, reward: p.reward } ) );
            if ( list.length > 0 ) await team.say( { type: 'parcels', list } );
        },

        /**
         * Handles a message of the teammate.
         * onParcels( list ) receives the parcels the teammate sees or put down for me.
         * @returns { boolean } true if the message was a team message
         */
        handle ( msg, { onParcels = () => {} } = {} ) {
            switch ( msg?.type ) {
                case 'claim':
                    team.teammateClaim = { id: msg.id, steps: Number( msg.steps ), at: Date.now() };
                    return true;
                case 'parcels':
                    if ( Array.isArray( msg.list ) ) onParcels( msg.list );
                    return true;
                case 'handoff_mode':
                    team.handoffBonus = Math.max( 0, Number( msg.bonus ) || 0 );
                    console.log( `[Team] handoff mode, bonus ${team.handoffBonus}` );
                    return true;
                case 'handoff':
                    if ( ! Array.isArray( msg.list ) ) return true;
                    for ( const p of msg.list ) team.handoffParcels.add( p.id );
                    onParcels( msg.list );
                    console.log( `[Team] ${msg.list.length} parcel(s) handed over at ${msg.list.map( p => `(${p.x},${p.y})` ).join( ' ' )}` );
                    return true;
                case 'meet':
                    team.meeting = { x: Number( msg.x ), y: Number( msg.y ), radius: Number( msg.radius ) };
                    team.teammateAtMeeting = null;
                    console.log( `[Team] meeting within ${msg.radius} of (${msg.x},${msg.y})` );
                    return true;
                case 'at_meet':
                    team.teammateAtMeeting = { x: msg.x, y: msg.y };
                    return true;
                case 'meet_done':
                    team.meeting = null;
                    team.teammateAtMeeting = null;
                    console.log( '[Team] meeting over' );
                    return true;
            }
            return false;
        },
    };

    // the handed over parcels that do not exist anymore are forgotten
    socket.onSensing( ( { parcels } ) => {
        for ( const p of parcels ?? [] )
            if ( p.carriedBy && p.carriedBy != world.me.id && p.carriedBy != teammateId )
                team.handoffParcels.delete( p.id );
    } );

    return team;
}

/**
 * Tiles within radius (Manhattan distance) of (x, y) where an agent can wait, nearest first.
 * @param steps distances from the agent (distancesFrom)
 */
export function meetingTiles ( world, steps, { x, y, radius } ) {
    const tiles = [];
    for ( const t of world.walkableTiles ) {
        if ( Math.abs( t.x - x ) + Math.abs( t.y - y ) > radius ) continue;
        if ( world.forbidden.has( key( t.x, t.y ) ) ) continue;
        const d = steps.get( key( t.x, t.y ) );
        if ( d == undefined ) continue;
        tiles.push( { x: t.x, y: t.y, steps: d } );
    }
    return tiles.sort( ( a, b ) => a.steps - b.steps );
}

/**
 * Tile where to put down parcels for the teammate: next to a delivery tile, so it only has to make one step.
 * Not a delivery tile (the parcels would be delivered), not forbidden, not occupied.
 */
export function handoffTile ( world, steps, stepsToDelivery ) {
    let best = null;
    for ( const t of world.walkableTiles ) {
        const k = key( t.x, t.y );
        if ( world.forbidden.has( k ) || world.occupied.has( k ) ) continue;
        if ( world.deliveryTiles.some( d => d.x == t.x && d.y == t.y ) ) continue;
        if ( stepsToDelivery.get( k ) != 1 ) continue;
        const d = steps.get( k );
        if ( d == undefined ) continue;
        if ( ! best || d < best.steps ) best = { x: t.x, y: t.y, steps: d };
    }
    return best;
}
