/**
 * Beliefs about the world shared by the BDI agent and the LLM agent:
 * the agent itself, the map, the other agents, the crates, the capacity and the forbidden tiles.
 * Each agent calls createWorld( socket ) once, before registering its own listeners,
 * so these beliefs are already updated when its own listeners run.
 */

export const WAIT_MS = 200;

// maximum wait for green; callers may interrupt the wait when higher-priority work arrives
const MAX_LIGHT_WAIT_MS = 15000;

/**
 * Red light green light mission: mission-master announces every phase in the chat.
 * Moving during red costs points, yellow warns that red is coming: we stop on both.
 * @returns { 'green'|'yellow'|'red'|null } the new phase, or null if the message is not about the light
 */
export function lightPhase ( msg ) {
    const text = String( msg );
    if ( text.includes( '🏁' ) && /red light/i.test( text ) ) return 'green';  // the mission is over
    if ( /^\s*🟢|GREEN LIGHT/.test( text ) ) return 'green';
    if ( /^\s*🟡|YELLOW LIGHT/.test( text ) ) return 'yellow';
    if ( /^\s*🔴|RED LIGHT/.test( text ) ) return 'red';
    return null;
}

export function key ( x, y ) {
    return `${x},${y}`;
}

export const sleep = ( ms ) => new Promise( res => setTimeout( res, ms ) );

/**
 * @param { import("@unitn-asa/deliveroo-js-sdk/client").DjsClientSocket } socket
 */
export function createWorld ( socket ) {

    const world = {
        /** @type { {id:string, name:string, x:number, y:number, score:number} } */
        me: { id: '', name: '', x: -1, y: -1, score: 0 },

        width: 0,
        height: 0,

        // set by the server (GAME.player.capacity, -1 = unlimited); 5 is the server default
        capacity: 5,

        /** @type { Map<string, string> } tile type by key(x,y), '0' = wall */
        tileTypes: new Map(),
        /** @type { {x:number, y:number}[] } */
        deliveryTiles: [],
        /** @type { {x:number, y:number}[] } parcels spawn here */
        spawnTiles: [],
        /** @type { {x:number, y:number}[] } */
        walkableTiles: [],

        // tiles occupied by other agents (both tiles while an agent is moving)
        occupied: new Set(),
        crates: new Set(),
        // tiles never to step on (missions with a penalty)
        forbidden: new Set(),
        // delivery tiles where we must never deliver (missions with a penalty)
        noDelivery: new Set(),

        // parcels to deliver with each putdown (missions "deliver exactly N parcels at a time"), null = no rule
        deliverBatch: null,

        // delivery tiles where delivering is allowed
        allowedDeliveryTiles () {
            return world.deliveryTiles.filter( t => ! world.noDelivery.has( key( t.x, t.y ) ) );
        },

        // traffic light announced by mission-master (green when there is no light mission)
        light: 'green',

        myTile () {
            return { x: Math.round( world.me.x ), y: Math.round( world.me.y ) };
        },

        // waits until the light is green again (at most MAX_LIGHT_WAIT_MS)
        async waitForGreen ( shouldInterrupt = () => false ) {
            const start = Date.now();
            while ( world.light != 'green' && Date.now() - start < MAX_LIGHT_WAIT_MS && ! shouldInterrupt() )
                await sleep( 50 );
            return world.light == 'green' && ! shouldInterrupt();
        },

        // makes one step and updates my position, returns false if the step failed
        async move ( direction, shouldInterrupt = () => false ) {
            if ( world.light != 'green' ) {
                const canMove = await world.waitForGreen( shouldInterrupt );
                if ( ! canMove ) {
                    if ( shouldInterrupt() ) return false;
                    console.warn( `[Move] ${direction} skipped: light is still ${world.light}` );
                    return false;
                }
            }
            const from = world.myTile();
            try {
                const result = await socket.emitMove( direction );
                if ( ! result ) {
                    console.warn( `[Move] ${direction} from (${from.x},${from.y}) was rejected by the server` );
                    return false;
                }
                world.me.x = result.x;
                world.me.y = result.y;
                return true;
            } catch ( error ) {
                const detail = error instanceof Error ? error.message : String( error );
                console.warn( `[Move] ${direction} from (${from.x},${from.y}) failed: ${detail}` );
                await sleep( WAIT_MS );
                return false;
            }
        },
    };

    socket.onMsg( ( id, name, msg ) => {
        if ( id != 'mission-master' ) return;
        const phase = lightPhase( msg );
        if ( ! phase || phase == world.light ) return;
        world.light = phase;
        console.log( `[Light] ${phase}: ${phase == 'green' ? 'moving again' : 'stopped'}` );
    } );

    socket.onConfig( ( config ) => {
        const capacity = config?.GAME?.player?.capacity;
        if ( capacity === -1 ) world.capacity = Infinity;
        else if ( typeof capacity === 'number' ) world.capacity = capacity;
    } );

    // the server sends the highest x and y, not the size: the size is computed from the tiles
    socket.onMap( ( maxX, maxY, tiles ) => {
        world.width = Math.max( -1, ...tiles.map( t => t.x ) ) + 1;
        world.height = Math.max( -1, ...tiles.map( t => t.y ) ) + 1;
        world.tileTypes.clear();
        world.deliveryTiles.length = 0;
        world.spawnTiles.length = 0;
        world.walkableTiles.length = 0;

        for ( const tile of tiles ) {
            world.tileTypes.set( key( tile.x, tile.y ), tile.type );
            if ( tile.type == '0' ) continue;
            world.walkableTiles.push( { x: tile.x, y: tile.y } );
            if ( tile.type == '1' ) world.spawnTiles.push( { x: tile.x, y: tile.y } );
            if ( tile.type == '2' || tile.type == '9' ) world.deliveryTiles.push( { x: tile.x, y: tile.y } );
        }
    } );

    socket.onSensing( ( { self, agents, crates } ) => {
        if ( self ) {
            world.me.id = self.id;
            world.me.name = self.name;
            if ( self.x != undefined ) world.me.x = self.x;
            if ( self.y != undefined ) world.me.y = self.y;
            world.me.score = self.score;
        }

        world.occupied.clear();
        for ( const a of agents ?? [] ) {
            if ( a.id == world.me.id || a.x == undefined || a.y == undefined ) continue;
            world.occupied.add( key( Math.floor( a.x ), Math.floor( a.y ) ) );
            world.occupied.add( key( Math.ceil( a.x ), Math.ceil( a.y ) ) );
        }

        world.crates.clear();
        for ( const c of crates ?? [] ) {
            if ( c.x == undefined || c.y == undefined ) continue;
            world.crates.add( key( Math.round( c.x ), Math.round( c.y ) ) );
        }
    } );

    return world;
}


export function idFromToken(token){
    if (token == null) return null;
    try {
        const part = token.split( '.' )[1];                         // 1. central part
        const json = Buffer.from( part, 'base64url' ).toString();   // 2. base64url -> JSON text
        const payload = JSON.parse( json );                         // 3. text -> object
        return payload.id;
    } catch {
        return null;
    }
}