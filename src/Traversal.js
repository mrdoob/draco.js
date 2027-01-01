// Attribute values are stored in the order in which a traversal of the mesh
// first visits their vertices.

// Traverses a connectivity table. Method 0 is depth first, method 1 visits the
// vertices with more decoded neighbors first.
// Returns { corners, entries, map }: entry -> corner, vertex -> entry and
// point -> entry. Attributes that share a table also share the result.
export function traverse( table, method, index, numPoints ) {

	if ( table.traversals[ method ] ) return table.traversals[ method ];

	const corners = new Int32Array( table.numVertices );
	const entries = new Int32Array( table.numVertices ).fill( - 1 );
	const count = ( method === 0 ? traverseDepthFirst : traverseByDegree )( table, corners, entries );
	const map = mapPoints( index, table.vertices, entries, numPoints );

	return table.traversals[ method ] = { corners: corners.subarray( 0, count ), entries, map };

}

function mapPoints( index, vertices, entries, numPoints ) {

	const map = new Uint32Array( numPoints );
	for ( let c = 0; c < index.length; c ++ ) map[ index[ c ] ] = entries[ vertices[ c ] ];
	return map;

}

function traverseDepthFirst( { vertices, opposite, leftmost }, corners, entries ) {

	const visited = new Uint8Array( vertices.length / 3 );
	const stack = [];
	let count = 0;

	for ( let start = 0; start < vertices.length; start += 3 ) {

		if ( visited[ start / 3 ] === 1 ) continue;

		for ( let c = start + 1; c < start + 3; c ++ ) {

			if ( entries[ vertices[ c ] ] < 0 ) {

				corners[ count ] = c;
				entries[ vertices[ c ] ] = count ++;

			}

		}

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

	}

	return count;

}

// Based on "Multi-way Geometry Encoding", Cohen-or et al. '02. Corners wait in
// one stack per priority: 0 when their vertex is already decoded, 1 when it has
// been reached from several faces and 2 otherwise.
function traverseByDegree( { vertices, opposite, numVertices }, corners, entries ) {

	const visited = new Uint8Array( vertices.length / 3 );
	const degrees = new Int32Array( numVertices );
	const stacks = [ [], [], [] ];
	let count = 0;

	for ( let start = 0; start < vertices.length; start += 3 ) {

		if ( visited[ start / 3 ] === 1 ) continue;

		for ( let k = 1; k < 4; k ++ ) {

			const c = start + k % 3;

			if ( entries[ vertices[ c ] ] < 0 ) {

				corners[ count ] = c;
				entries[ vertices[ c ] ] = count ++;

			}

		}

		stacks[ 0 ].push( start );
		let best = 0;

		while ( best < 3 ) {

			const stack = stacks[ best ];

			if ( stack.length === 0 ) {

				best ++;
				continue;

			}

			let c = stack.pop();
			let face = c / 3 | 0;

			while ( visited[ face ] === 0 ) {

				visited[ face ] = 1;

				const v = vertices[ c ];

				if ( entries[ v ] < 0 ) {

					corners[ count ] = c;
					entries[ v ] = count ++;

				}

				const rem = c - face * 3;
				const right = opposite[ rem === 2 ? c - 2 : c + 1 ];
				const left = opposite[ rem === 0 ? c + 2 : c - 1 ];
				const rightFace = right / 3 | 0;
				const leftFace = left / 3 | 0;
				const goRight = right >= 0 && visited[ rightFace ] === 0;

				if ( left >= 0 && visited[ leftFace ] === 0 ) {

					const w = vertices[ left ];
					const priority = entries[ w ] >= 0 ? 0 : ++ degrees[ w ] > 1 ? 1 : 2;

					if ( goRight === false && priority <= best ) {

						c = left;
						face = leftFace;
						continue;

					}

					stacks[ priority ].push( left );
					if ( priority < best ) best = priority;

				}

				if ( goRight ) {

					const w = vertices[ right ];
					const priority = entries[ w ] >= 0 ? 0 : ++ degrees[ w ] > 1 ? 1 : 2;

					if ( priority <= best ) {

						c = right;
						face = rightFace;

					} else {

						stacks[ priority ].push( right );

					}

				}

			}

		}

	}

	return count;

}
