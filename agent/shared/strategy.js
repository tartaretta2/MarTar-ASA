import { key } from './world.js';

export function nearestDelivery ( world, position, distancesFrom ) {
    const steps = distancesFrom( position );
    let nearestFree = null;
    let bestFree = Infinity;
    let nearestAny = null;
    let bestAny = Infinity;

    for ( const tile of world.allowedDeliveryTiles() ) {
        const distance = steps.get( key( tile.x, tile.y ) ) ?? Infinity;
        if ( distance < bestAny ) {
            bestAny = distance;
            nearestAny = tile;
        }
        if ( ! world.occupied.has( key( tile.x, tile.y ) ) && distance < bestFree ) {
            bestFree = distance;
            nearestFree = tile;
        }
    }

    return nearestFree ?? nearestAny;
}

export function parcelActionUtility ( {
    action,
    carrying,
    deliveryDistance,
    stepSeconds,
    decayPerSecond,
    parcelReward,
    stepsToParcel = 0,
} ) {
    const carried = [ ...carrying ];
    const carriedValue = ( seconds ) => carried.reduce(
        ( total, parcel ) => total + Math.max( 0, parcel.reward - decayPerSecond * seconds ),
        0,
    );

    if ( action === 'go_deliver' ) {
        if ( carried.length === 0 ) return -Infinity;
        const seconds = ( deliveryDistance + 1 ) * stepSeconds;
        if ( ! Number.isFinite( seconds ) || seconds <= 0 ) return -Infinity;
        return carriedValue( seconds ) / seconds;
    }

    if ( action === 'go_pick_up' ) {
        if ( ! Number.isFinite( stepsToParcel ) || ! Number.isFinite( deliveryDistance )
            || ! Number.isFinite( parcelReward ) ) return -Infinity;
        const seconds = ( stepsToParcel + deliveryDistance + 1 ) * stepSeconds;
        if ( ! Number.isFinite( seconds ) || seconds <= 0 ) return -Infinity;
        const value = Math.max( 0, parcelReward - decayPerSecond * seconds );
        if ( value === 0 ) return -Infinity;
        return ( carriedValue( seconds ) + value ) / seconds;
    }

    return -Infinity;
}

export function chooseBestStandardAction ( options ) {
    const candidates = options
        .filter( option => Number.isFinite( option.utility ) && option.utility > 0 )
        .sort( ( a, b ) => b.utility - a.utility );
    return candidates[ 0 ] ?? null;
}
