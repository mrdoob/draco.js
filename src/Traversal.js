// Attribute values are stored in the order in which a traversal of the mesh
// first visits their vertices.

import { next, previous } from './Connectivity.js';

// Traverses a connectivity table. Method 0 is depth first, method 1 visits the
// vertices with more decoded neighbors first ("Multi-way Geometry Encoding",
// Cohen-or et al. '02).
// Returns { corners, entries, map }: entry -> corner, vertex -> entry and
// point -> entry. Attributes that share a table also share the result.
export function traverse( table, method, index, numPoints ) {

	if ( table.traversals[ method ] ) return table.traversals[ method ];

	const { vertices, opposite, leftmost, numVertices } = table;
	const numCorners = vertices.length;

	const corners = new Int32Array( numVertices );
	const entries = new Int32Array( numVertices ).fill( - 1 );
	const visited = new Uint8Array( numCorners / 3 );
	let count = 0;

	// Depth first uses a single stack, otherwise there is one per priority.
	const stack = [];
	const stacks = [ stack, [], [] ];
	const degrees = method === 1 ? new Int32Array( numVertices ) : null;
	let best = 0;

	function visit( c ) {

		const v = vertices[ c ];

		if ( entries[ v ] < 0 ) {

			corners[ count ] = c;
			entries[ v ] = count ++;

		}

	}

	function getPriority( c ) {

		const v = vertices[ c ];
		return entries[ v ] >= 0 ? 0 : ++ degrees[ v ] > 1 ? 1 : 2;

	}

	function push( c, priority ) {

		stacks[ priority ].push( c );
		if ( priority < best ) best = priority;

	}

	for ( let start = 0; start < numCorners; start += 3 ) {

		if ( visited[ start / 3 ] === 1 ) continue;

		visit( start + 1 );
		visit( start + 2 );

		if ( method === 0 ) {

			stack.push( start );

			while ( stack.length > 0 ) {

				let c = stack.pop();
				let face = c / 3 | 0;

				while ( visited[ face ] === 0 ) {

					visited[ face ] = 1;

					const v = vertices[ c ];
					const rem = c - face * 3;
					const right = opposite[ rem === 2 ? c - 2 : c + 1 ];

					if ( entries[ v ] < 0 ) {

						corners[ count ] = c;
						entries[ v ] = count ++;

						const l = leftmost[ v ];

						if ( opposite[ l % 3 === 2 ? l - 2 : l + 1 ] >= 0 ) {

							// Interior vertex: the face on the right can't be visited yet.

							c = right;
							face = c / 3 | 0;
							continue;

						}

					}

					const left = opposite[ rem === 0 ? c + 2 : c - 1 ];
					const rightFace = right / 3 | 0;
					const leftFace = left / 3 | 0;
					const goLeft = left >= 0 && visited[ leftFace ] === 0;

					if ( right >= 0 && visited[ rightFace ] === 0 ) {

						// Continue on the right and come back to the left later.

						if ( goLeft ) stack.push( left );
						c = right;
						face = rightFace;

					} else if ( goLeft ) {

						c = left;
						face = leftFace;

					}

				}

			}

		} else {

			visit( start );
			push( start, 0 );
			best = 0;

			while ( best < 3 ) {

				if ( stacks[ best ].length === 0 ) {

					best ++;
					continue;

				}

				let c = stacks[ best ].pop();
				if ( visited[ c / 3 | 0 ] === 1 ) continue;

				while ( true ) {

					visited[ c / 3 | 0 ] = 1;
					visit( c );

					const right = opposite[ next( c ) ];
					const left = opposite[ previous( c ) ];
					const goRight = right >= 0 && visited[ right / 3 | 0 ] === 0;

					if ( left >= 0 && visited[ left / 3 | 0 ] === 0 ) {

						const priority = getPriority( left );

						if ( goRight === false && priority <= best ) {

							c = left;
							continue;

						}

						push( left, priority );

					}

					if ( goRight === false ) break;

					const priority = getPriority( right );

					if ( priority > best ) {

						push( right, priority );
						break;

					}

					c = right;

				}

			}

		}

	}

	const map = mapPoints( index, vertices, entries, numPoints );
	return table.traversals[ method ] = { corners: corners.subarray( 0, count ), entries, map };

}

function mapPoints( index, vertices, entries, numPoints ) {

	const map = new Uint32Array( numPoints );
	for ( let c = 0; c < index.length; c ++ ) map[ index[ c ] ] = entries[ vertices[ c ] ];
	return map;

}
