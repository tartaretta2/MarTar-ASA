import { key } from './world.js';

/**
 * Movement on the grid, following walls, arrows, crates and forbidden tiles.
 * createPathfinding( world ) returns the functions bound to the beliefs of one agent.
 */

export const moves = [
    { name: 'up',    dx:  0, dy:  1 },
    { name: 'down',  dx:  0, dy: -1 },
    { name: 'right', dx:  1, dy:  0 },
    { name: 'left',  dx: -1, dy:  0 },
];

// an arrow tile cannot be entered from the neighbour it points to
export const arrowDirections = {
    '↑': { dx:  0, dy:  1 },
    '→': { dx:  1, dy:  0 },
    '↓': { dx:  0, dy: -1 },
    '←': { dx: -1, dy:  0 },
};

export function createPathfinding ( world ) {

    // true if the agent can move from the tile "from" to the near tile "to"
    function canEnter ( fromX, fromY, toX, toY, avoidAgents = false ) {
        const type = world.tileTypes.get( key( toX, toY ) );

        if ( ! type || type == '0' ) return false;               // outside the map or wall
        if ( world.crates.has( key( toX, toY ) ) ) return false;
        if ( world.forbidden.has( key( toX, toY ) ) ) return false;

        if ( type in arrowDirections ) {
            const v = arrowDirections[ type ];
            if ( toX - fromX == -v.dx && toY - fromY == -v.dy ) return false;
        }

        if ( avoidAgents && world.occupied.has( key( toX, toY ) ) ) return false;

        return true;
    }

    // moves to go from start to target, e.g. ['up', 'up', 'left'], or null if the target cannot be reached
    function bfs ( start, target, avoidAgents = false ) {
        if ( start.x == target.x && start.y == target.y ) return [];

        const visited = new Map( [ [ key( start.x, start.y ), null ] ] );
        const queue = [ start ];

        for ( let head = 0; head < queue.length; head++ ) {
            const cur = queue[ head ];
            for ( const m of moves ) {
                const nx = cur.x + m.dx;
                const ny = cur.y + m.dy;
                if ( visited.has( key( nx, ny ) ) || ! canEnter( cur.x, cur.y, nx, ny, avoidAgents ) ) continue;

                visited.set( key( nx, ny ), { from: cur, move: m.name } );

                if ( nx == target.x && ny == target.y ) {
                    const path = [];
                    let pos = target;
                    while ( visited.get( key( pos.x, pos.y ) ) != null ) {
                        const step = visited.get( key( pos.x, pos.y ) );
                        path.unshift( step.move );
                        pos = step.from;
                    }
                    return path;
                }
                queue.push( { x: nx, y: ny } );
            }
        }
        return null;
    }

    // steps from a tile to every reachable tile
    function distancesFrom ( { x, y } ) {
        const start = { x: Math.round( x ), y: Math.round( y ) };
        const steps = new Map( [ [ key( start.x, start.y ), 0 ] ] );
        const queue = [ start ];
        for ( let head = 0; head < queue.length; head++ ) {
            const cur = queue[ head ];
            const d = steps.get( key( cur.x, cur.y ) );
            for ( const m of moves ) {
                const nx = cur.x + m.dx;
                const ny = cur.y + m.dy;
                if ( steps.has( key( nx, ny ) ) || ! canEnter( cur.x, cur.y, nx, ny ) ) continue;
                steps.set( key( nx, ny ), d + 1 );
                queue.push( { x: nx, y: ny } );
            }
        }
        return steps;
    }

    // steps from every tile to the nearest of the targets: the same search, done backwards
    function distancesTo ( targets ) {
        const steps = new Map();
        const queue = targets.slice();
        for ( const t of queue ) steps.set( key( t.x, t.y ), 0 );
        for ( let head = 0; head < queue.length; head++ ) {
            const cur = queue[ head ];
            const d = steps.get( key( cur.x, cur.y ) );
            for ( const m of moves ) {
                const px = cur.x - m.dx;
                const py = cur.y - m.dy;
                const type = world.tileTypes.get( key( px, py ) );
                if ( ! type || type == '0' || steps.has( key( px, py ) ) ) continue;
                if ( ! canEnter( px, py, cur.x, cur.y ) ) continue;
                steps.set( key( px, py ), d + 1 );
                queue.push( { x: px, y: py } );
            }
        }
        return steps;
    }

    return { canEnter, bfs, distancesFrom, distancesTo };
}
