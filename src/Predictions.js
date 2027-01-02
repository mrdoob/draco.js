// Prediction schemes. Values are decoded in place: on input `values` holds the
// corrections, on output the original quantized values.

import { next, previous } from './Connectivity.js';
import { fail } from './Reader.js';

// Sums of up to three products below this stay under 2^53, and so are exact.
const MAX_EXACT = 2 ** 51;

// Adds a correction to a predicted value, wrapping around the value range. The
// sum can be larger than 32 bits.
function unwrap( prediction, correction, range ) {

	const min = range.min, max = range.max;
	const value = ( prediction > max ? max : prediction < min ? min : prediction ) + correction;
	return value > max ? value - range.size : value < min ? value + range.size : value;

}

// Predicts every value from the previous one or, when connectivity is given,
// from the parallelogram formed with the adjacent triangle.
export function decodeParallelogram( values, n, range, mesh ) {

	const count = values.length;

	for ( let k = 0; k < n && k < count; k ++ ) values[ k ] = unwrap( 0, values[ k ], range );

	if ( mesh === null ) {

		for ( let i = n; i < count; i ++ ) values[ i ] = unwrap( values[ i - n ], values[ i ], range );
		return;

	}

	const { corners, entries } = mesh.order;
	const { vertices, opposite } = mesh.table;
	const { min, max, size } = range;

	for ( let p = 1, i = n; i < count; p ++ ) {

		// The previous value is the parallelogram a + b - c with a = b = c.

		let a = i - n, b = a, c = a;
		const o = opposite[ corners[ p ] ];

		if ( o >= 0 ) {

			const rem = o % 3;
			const entry = entries[ vertices[ o ] ];
			const entryNext = entries[ vertices[ rem === 2 ? o - 2 : o + 1 ] ];
			const entryPrevious = entries[ vertices[ rem === 0 ? o + 2 : o - 1 ] ];

			if ( entry < p && entryNext < p && entryPrevious < p ) {

				a = entryNext * n;
				b = entryPrevious * n;
				c = entry * n;

			}

		}

		for ( const end = i + n; i < end; i ++ ) {

			let value = values[ a ++ ] + values[ b ++ ] - values[ c ++ ] | 0;
			value = ( value > max ? max : value < min ? min : value ) + values[ i ];
			values[ i ] = value > max ? value - size : value < min ? value + size : value;

		}

	}

}

// Averages up to four parallelograms around the vertex, skipping the ones that
// cross a crease. `creases` has one list of flags per number of parallelograms.
export function decodeMultiParallelogram( values, n, range, mesh, creases ) {

	const { corners, entries } = mesh.order;
	const { vertices, opposite } = mesh.table;
	const positions = [ 0, 0, 0, 0 ];
	const found = new Int32Array( 12 );
	const sums = new Int32Array( n );

	for ( let k = 0; k < n; k ++ ) values[ k ] = unwrap( 0, values[ k ], range );

	for ( let p = 1; p < corners.length; p ++ ) {

		const start = corners[ p ];
		let c = start;
		let swingLeft = true;
		let numFound = 0;

		while ( true ) {

			const o = opposite[ c ];

			if ( o >= 0 ) {

				const entry = entries[ vertices[ o ] ];
				const entryNext = entries[ vertices[ next( o ) ] ];
				const entryPrevious = entries[ vertices[ previous( o ) ] ];

				if ( entry < p && entryNext < p && entryPrevious < p ) {

					found[ numFound ++ ] = entryNext * n;
					found[ numFound ++ ] = entryPrevious * n;
					found[ numFound ++ ] = entry * n;
					if ( numFound === 12 ) break;

				}

			}

			// Swing left and, if there is a boundary, right from the start.

			if ( swingLeft ) {

				c = opposite[ next( c ) ];

				if ( c >= 0 ) {

					c = next( c );
					if ( c === start ) break;
					continue;

				}

				swingLeft = false;
				c = start;

			}

			c = opposite[ previous( c ) ];
			if ( c < 0 ) break;
			c = previous( c );

		}

		const context = numFound / 3 - 1;
		let numUsed = 0;
		sums.fill( 0 );

		for ( let i = 0; i < numFound; i += 3 ) {

			const isCrease = creases[ context ][ positions[ context ] ++ ];

			if ( isCrease === 0 ) {

				numUsed ++;
				for ( let k = 0; k < n; k ++ ) sums[ k ] += values[ found[ i ] + k ] + values[ found[ i + 1 ] + k ] - values[ found[ i + 2 ] + k ];

			} else if ( isCrease === undefined ) {

				fail();

			}

		}

		for ( let k = 0, i = p * n; k < n; k ++, i ++ ) {

			values[ i ] = unwrap( numUsed > 0 ? sums[ k ] / numUsed | 0 : values[ i - n ], values[ i ], range );

		}

	}

}

// Predicts UVs by projecting the vertex onto the opposite edge of its triangle,
// in 3D, and placing it at the same spot in UV space. `orientations` tells on
// which side of the edge, and is consumed from the back.
export function decodeTexCoords( values, range, mesh, orientations ) {

	const { corners, entries } = mesh.order;
	const { vertices } = mesh.table;
	const index = mesh.index;
	const positions = mesh.positions.values;
	const map = mesh.positions.map;

	let numOrientations = orientations.length;

	for ( let p = 0; p < corners.length; p ++ ) {

		const c = corners[ p ];
		const rem = c % 3;
		const cNext = rem === 2 ? c - 2 : c + 1;
		const cPrevious = rem === 0 ? c + 2 : c - 1;
		const entryNext = entries[ vertices[ cNext ] ];
		const entryPrevious = entries[ vertices[ cPrevious ] ];

		let u = 0, v = 0;

		if ( entryNext < p ) {

			u = values[ entryNext * 2 ];
			v = values[ entryNext * 2 + 1 ];

		} else if ( p > 0 ) {

			u = values[ p * 2 - 2 ];
			v = values[ p * 2 - 1 ];

		}

		if ( entryNext < p && entryPrevious < p ) {

			const du = values[ entryPrevious * 2 ] - u;
			const dv = values[ entryPrevious * 2 + 1 ] - v;

			const o = map[ index[ cNext ] ] * 3;
			const e = map[ index[ cPrevious ] ] * 3;
			const t = map[ index[ c ] ] * 3;

			const x = positions[ o ], y = positions[ o + 1 ], z = positions[ o + 2 ];
			const ex = positions[ e ] - x, ey = positions[ e + 1 ] - y, ez = positions[ e + 2 ] - z;
			const tx = positions[ t ] - x, ty = positions[ t + 1 ] - y, tz = positions[ t + 2 ] - z;

			const edge2 = ex * ex + ey * ey + ez * ez;

			if ( ( du !== 0 || dv !== 0 ) && edge2 !== 0 ) {

				if ( numOrientations === 0 ) fail();
				const side = orientations[ -- numOrientations ] === 1 ? 1 : - 1;

				const dot = ex * tx + ey * ty + ez * tz;
				const length2 = tx * tx + ty * ty + tz * tz;
				const maxFactor = Math.max( length2, Math.abs( u ), Math.abs( v ) );
				const maxDelta = Math.max( Math.abs( du ), Math.abs( dv ), Math.abs( ex ), Math.abs( ey ), Math.abs( ez ) );

				if ( maxFactor * edge2 < MAX_EXACT && Math.sqrt( length2 * edge2 ) * maxDelta < MAX_EXACT ) {

					const dx = tx - Math.trunc( dot * ex / edge2 );
					const dy = ty - Math.trunc( dot * ey / edge2 );
					const dz = tz - Math.trunc( dot * ez / edge2 );
					const height = side * Math.floor( Math.sqrt( ( dx * dx + dy * dy + dz * dz ) * edge2 ) );

					u = ( u * edge2 + dot * du + dv * height ) / edge2 | 0;
					v = ( v * edge2 + dot * dv - du * height ) / edge2 | 0;

				} else {

					// Use 64 bit integers, like the encoder.

					const big = BigInt;
					const edge2n = big( ex ) * big( ex ) + big( ey ) * big( ey ) + big( ez ) * big( ez );
					const dotn = big( ex ) * big( tx ) + big( ey ) * big( ty ) + big( ez ) * big( tz );
					const dx = big( tx ) - dotn * big( ex ) / edge2n;
					const dy = big( ty ) - dotn * big( ey ) / edge2n;
					const dz = big( tz ) - dotn * big( ez ) / edge2n;
					const height = big( side ) * sqrt( big.asUintN( 64, ( dx * dx + dy * dy + dz * dz ) * edge2n ) );

					u = Number( big.asIntN( 32, big.asIntN( 64, big( u ) * edge2n + dotn * big( du ) + big( dv ) * height ) / edge2n ) );
					v = Number( big.asIntN( 32, big.asIntN( 64, big( v ) * edge2n + dotn * big( dv ) - big( du ) * height ) / edge2n ) );

				}

			}

		}

		values[ p * 2 ] = unwrap( u, values[ p * 2 ], range );
		values[ p * 2 + 1 ] = unwrap( v, values[ p * 2 + 1 ], range );

	}

}

// Integer square root of a BigInt.
function sqrt( value ) {

	let x = BigInt( Math.floor( Math.sqrt( Number( value ) ) ) );
	while ( x * x > value ) x --;
	while ( ( x + 1n ) * ( x + 1n ) <= value ) x ++;
	return x;

}

// Normals are stored as octahedral coordinates in [ 0, 2 * center ]. They are
// predicted from the previous one or, when connectivity is given, from the
// area-weighted normal of the surrounding triangles.
export function decodeNormals( values, center, mesh, flips ) {

	const count = values.length;
	const size = center * 2 + 1;
	const normals = mesh !== null ? computeNormals( mesh ) : null;

	for ( let i = 0; i < count; i += 2 ) {

		// Predicted coordinates, relative to the center.

		let s = - center, t = - center;

		if ( normals !== null ) {

			const n = i / 2 * 3;
			let x = normals[ n ], y = normals[ n + 1 ], z = normals[ n + 2 ];
			let sum = Math.abs( x ) + Math.abs( y ) + Math.abs( z );

			if ( sum > 536870912 ) {

				const quotient = Math.floor( sum / 536870912 );
				x = Math.trunc( x / quotient );
				y = Math.trunc( y / quotient );
				z = Math.trunc( z / quotient );
				sum = Math.abs( x ) + Math.abs( y ) + Math.abs( z );

			}

			// Project onto the octahedron.

			if ( sum === 0 ) {

				x = center;

			} else {

				x = scale( x, center, sum );
				y = scale( y, center, sum );
				const rest = center - Math.abs( x ) - Math.abs( y );
				z = z >= 0 ? rest : 0 - rest;

			}

			if ( flips[ i >> 1 ] === 1 ) {

				x = 0 - x;
				y = 0 - y;
				z = 0 - z;

			}

			if ( x >= 0 ) {

				s = y;
				t = z;

			} else {

				s = y < 0 ? Math.abs( z ) - center : center - Math.abs( z );
				t = z < 0 ? Math.abs( y ) - center : center - Math.abs( y );

			}

			// Points on the border have two representations. Pick the canonical one.

			const as = Math.abs( s ), at = Math.abs( t );

			if ( as === center && at === center ) {

				s = t = center;

			} else if ( s === - center && t > 0 || s === center && t < 0 ) {

				t = - t;

			} else if ( t === center && s < 0 || t === - center && s > 0 ) {

				s = - s;

			}

		} else if ( i > 0 ) {

			s = values[ i - 2 ] - center;
			t = values[ i - 1 ] - center;

		}

		// Move the prediction to the bottom left quadrant of the inner diamond, add
		// the correction there and undo.

		const isInside = Math.abs( s ) + Math.abs( t ) <= center;
		let swap;

		if ( isInside === false ) {

			swap = invert( s, t, center );
			t = invert( t, s, center );
			s = swap;

		}

		const isBottomLeft = s === 0 && t === 0 || s < 0 && t <= 0;
		const rotation = isBottomLeft ? 0 : s === 0 ? t > 0 ? 3 : 1 : s > 0 ? t >= 0 ? 2 : 1 : 3;

		if ( rotation === 1 ) { swap = s; s = t; t = 0 - swap; }
		else if ( rotation === 2 ) { s = 0 - s; t = 0 - t; }
		else if ( rotation === 3 ) { swap = s; s = 0 - t; t = swap; }

		s += values[ i ];
		t += values[ i + 1 ];
		s = s > center ? s - size : s < - center ? s + size : s;
		t = t > center ? t - size : t < - center ? t + size : t;

		if ( rotation === 3 ) { swap = s; s = t; t = 0 - swap; }
		else if ( rotation === 2 ) { s = 0 - s; t = 0 - t; }
		else if ( rotation === 1 ) { swap = s; s = 0 - t; t = swap; }

		if ( isInside === false ) {

			swap = invert( s, t, center );
			t = invert( t, s, center );
			s = swap;

		}

		values[ i ] = s + center;
		values[ i + 1 ] = t + center;

	}

}

// Returns x * center / sum, rounded towards zero. The product can be too large to
// be exact, so the quotient is corrected with the remainder, which fits in 32 bits.
function scale( x, center, sum ) {

	const a = Math.abs( x );
	let quotient = a * center / sum | 0;
	const remainder = Math.imul( a, center ) - Math.imul( quotient, sum ) | 0;

	if ( remainder >= sum ) quotient ++;
	else if ( remainder < 0 ) quotient --;

	return x < 0 ? 0 - quotient : quotient;

}

// Adds up the normals of the faces around every value, weighted by area. Exact
// for positions of up to 25 bits, above that the sums are rounded.
function computeNormals( mesh ) {

	const { entries } = mesh.order;
	const { vertices } = mesh.table;
	const index = mesh.index;
	const positions = mesh.positions.values;
	const map = mesh.positions.map;

	const normals = new Float64Array( mesh.order.corners.length * 3 );

	for ( let c = 0; c < vertices.length; c += 3 ) {

		const p0 = map[ index[ c ] ] * 3;
		const p1 = map[ index[ c + 1 ] ] * 3;
		const p2 = map[ index[ c + 2 ] ] * 3;

		const x = positions[ p0 ], y = positions[ p0 + 1 ], z = positions[ p0 + 2 ];
		const ax = positions[ p1 ] - x, ay = positions[ p1 + 1 ] - y, az = positions[ p1 + 2 ] - z;
		const bx = positions[ p2 ] - x, by = positions[ p2 + 1 ] - y, bz = positions[ p2 + 2 ] - z;

		const nx = ay * bz - az * by;
		const ny = az * bx - ax * bz;
		const nz = ax * by - ay * bx;

		for ( let k = c; k < c + 3; k ++ ) {

			const n = entries[ vertices[ k ] ] * 3;
			normals[ n ] += nx;
			normals[ n + 1 ] += ny;
			normals[ n + 2 ] += nz;

		}

	}

	return normals;

}

// Mirrors a point across the edge of the inner diamond of its quadrant. Returns
// the first coordinate, swap the arguments to get the second one.
function invert( s, t, center ) {

	if ( s >= 0 && t >= 0 ) return center - t;
	if ( s <= 0 && t <= 0 ) return - center - t;
	return s > 0 ? t + center : t - center;

}
