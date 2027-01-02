// Triangle connectivity: EdgeBreaker and sequential.
//
// Meshes are described with corners. Face f owns corners 3f, 3f + 1 and 3f + 2.
// A connectivity table holds three arrays:
//
//   vertices  corner -> vertex
//   opposite  corner -> corner across the facing edge, -1 on a boundary
//   leftmost  vertex -> left-most corner, -1 if the vertex is unused

import { decodeSymbols, fail, openBits } from './Reader.js';

// Symbols, in the order used by the valence contexts.
const C = 0, S = 1, L = 2, R = 3, E = 4;

export function next( c ) {

	return c % 3 === 2 ? c - 2 : c + 1;

}

export function previous( c ) {

	return c % 3 === 0 ? c + 2 : c - 1;

}

// Decodes an EdgeBreaker mesh. Based on Isenburg et al'02 "Spirale Reversi:
// Reverse decoding of the Edgebreaker encoding".
// Returns { index, numPoints, table, attributeTables }.
export function decodeEdgebreaker( reader ) {

	const method = reader.u8();
	if ( method !== 0 && method !== 2 ) fail( 'Unsupported EdgeBreaker method.' );

	let maxVertices = reader.varint();
	const numFaces = reader.varint();
	const numAttributeTables = reader.u8();
	const numSymbols = reader.varint();
	const numSplitSymbols = reader.varint();

	if ( maxVertices > numFaces * 3 || numSymbols > numFaces || numSplitSymbols > numSymbols ||
		numFaces > numSymbols + Math.floor( numSymbols / 3 ) ) fail();

	maxVertices += numSplitSymbols;

	// Topology splits. Each one connects an edge of an earlier face to a later S
	// symbol. Symbols are decoded in reverse order, one face each.

	const numSplits = reader.varint();
	if ( numSplits > numFaces ) fail();

	const splits = [];
	const splitCorners = new Map();

	for ( let i = 0, source = 0; i < numSplits; i ++ ) {

		source += reader.varint();
		splits.push( [ numSymbols - 1 - source, numSymbols - 1 - source + reader.varint() ] );

	}

	const splitEdges = reader.skip( numSplits + 7 >>> 3 );

	for ( let i = numSplits - 1; i >= 0; i -- ) {

		const [ source, target ] = splits[ i ];
		const isRight = reader.data[ splitEdges + ( i >>> 3 ) ] >>> ( i & 7 ) & 1;
		if ( source < 0 || source >= target ) fail();
		splitCorners.set( target, source * 3 + ( isRight ? 1 : 2 ) );

	}

	// Symbols, start faces and attribute seams are stored one after the other.

	let symbols = null, contexts = null;

	if ( method === 0 ) {

		const size = reader.varint();
		if ( numSymbols > size * 8 ) fail();
		symbols = readSymbols( reader.data, reader.skip( size ), numSymbols );

	}

	const startFaceBits = openBits( reader );
	const seamBits = [];

	for ( let i = 0; i < numAttributeTables; i ++ ) seamBits.push( openBits( reader ) );

	if ( method === 2 ) {

		let remaining = numSymbols - 1;
		contexts = [];

		for ( let i = 0; i < 6; i ++ ) {

			const count = reader.varint();
			if ( count > numFaces ) fail();
			contexts.push( { symbols: decodeSymbols( reader, count, 1 ), count } );
			remaining -= count;

		}

		if ( remaining > 0 ) fail();

	}

	// Faces.

	const table = {
		vertices: new Int32Array( numFaces * 3 ).fill( - 1 ),
		opposite: new Int32Array( numFaces * 3 ).fill( - 1 ),
		leftmost: new Int32Array( maxVertices ).fill( - 1 ),
		numVertices: 0,
		traversals: []
	};

	const isBoundary = new Uint8Array( maxVertices ).fill( 1 );
	const unused = [];
	const active = decodeFaces( table, isBoundary, unused, symbols, contexts, splitCorners, numSymbols );

	closeHoles( table, isBoundary, active, startFaceBits( active.length ), numSymbols * 3 );

	if ( numAttributeTables === 0 ) {

		table.numVertices = removeUnusedVertices( table, unused );
		return { index: table.vertices, numPoints: table.numVertices, table, attributeTables: [] };

	}

	return { table, ...decodeSeams( table, isBoundary, seamBits, unused.length > 0 ) };

}

// Symbols take one bit for C and three for the rest.
function readSymbols( data, start, count ) {

	const symbols = new Uint8Array( count );
	let pos = start * 8;

	for ( let i = 0; i < count; i ++ ) {

		const byte = pos >>> 3;
		const bits = ( data[ byte ] | data[ byte + 1 ] << 8 ) >>> ( pos & 7 );

		if ( bits & 1 ) {

			symbols[ i ] = ( bits >>> 1 & 3 ) + 1;
			pos += 3;

		} else {

			pos ++;

		}

	}

	return symbols;

}

// Adds one face per symbol. Returns the edges that are still active at the end.
function decodeFaces( table, isBoundary, unused, symbols, contexts, splitCorners, numSymbols ) {

	const { vertices, opposite, leftmost } = table;
	const maxVertices = leftmost.length;
	const valences = new Int32Array( contexts !== null ? maxVertices : 0 );
	const stack = new Int32Array( numSymbols + 1 );

	let stackSize = 0;
	let numVertices = 0;
	let corner = 0;
	let context = null;

	for ( let i = 0; i < numSymbols; i ++, corner += 3 ) {

		let symbol = E; // valence coding always starts with E

		if ( symbols !== null ) symbol = symbols[ i ];
		else if ( context !== null ) symbol = context.symbols[ -- context.count ];

		if ( symbol === E ) {

			// New face, not connected to anything yet.

			if ( numVertices + 3 > maxVertices ) fail();

			for ( let k = corner; k < corner + 3; k ++ ) {

				leftmost[ numVertices ] = k;
				vertices[ k ] = numVertices ++;

			}

			stackSize ++;

		} else {

			if ( stackSize === 0 ) fail();

			let a = stack[ stackSize - 1 ];
			let b = a;

			if ( symbol === S ) {

				// Joins the last two active edges. One of them can come from a split.

				const split = splitCorners.get( i );
				if ( split !== undefined ) stack[ stackSize - 1 ] = split;
				else if ( -- stackSize === 0 ) fail();

				a = stack[ stackSize - 1 ];

			}

			if ( opposite[ a ] >= 0 ) fail();

			const aNext = vertices[ a % 3 === 2 ? a - 2 : a + 1 ];
			const aPrevious = vertices[ a % 3 === 0 ? a + 2 : a - 1 ];

			if ( symbol === C ) {

				// Closes the fan around aNext, which becomes an interior vertex.

				b = next( leftmost[ aNext ] );
				if ( a === b || opposite[ b ] >= 0 ) fail();

				const bNext = vertices[ b % 3 === 2 ? b - 2 : b + 1 ];
				if ( aNext === aPrevious || aNext === bNext ) fail();

				opposite[ a ] = corner + 1;
				opposite[ corner + 1 ] = a;
				opposite[ b ] = corner + 2;
				opposite[ corner + 2 ] = b;

				vertices[ corner ] = aNext;
				vertices[ corner + 1 ] = bNext;
				vertices[ corner + 2 ] = aPrevious;
				leftmost[ aPrevious ] = corner + 2;
				isBoundary[ aNext ] = 0;

			} else if ( symbol === S ) {

				if ( a === b || opposite[ b ] >= 0 ) fail();

				opposite[ a ] = corner + 2;
				opposite[ corner + 2 ] = a;
				opposite[ b ] = corner + 1;
				opposite[ corner + 1 ] = b;

				const bPrevious = vertices[ previous( b ) ];

				vertices[ corner ] = aPrevious;
				vertices[ corner + 1 ] = aNext;
				vertices[ corner + 2 ] = bPrevious;
				leftmost[ bPrevious ] = corner + 2;

				// Merge vertex bNext into aPrevious.

				const first = next( b );
				const merged = vertices[ first ];

				if ( contexts !== null ) valences[ aPrevious ] += valences[ merged ];
				leftmost[ aPrevious ] = leftmost[ merged ];

				replaceVertex( table, first, aPrevious );
				leftmost[ merged ] = - 1;
				unused.push( merged );

			} else if ( symbol === L || symbol === R ) {

				// Extends the active edge with a new vertex.

				if ( numVertices === maxVertices ) fail();

				const tip = symbol === R ? corner + 2 : corner + 1;
				const left = symbol === R ? corner + 1 : corner;
				const right = symbol === R ? corner : corner + 2;

				opposite[ tip ] = a;
				opposite[ a ] = tip;

				leftmost[ numVertices ] = tip;
				vertices[ tip ] = numVertices ++;
				vertices[ right ] = aPrevious;
				leftmost[ aPrevious ] = right;
				vertices[ left ] = aNext;

			} else {

				fail();

			}

		}

		stack[ stackSize - 1 ] = corner;

		if ( contexts !== null ) {

			// The valence of the next vertex selects the context of the next symbol.

			if ( symbol > S ) valences[ vertices[ corner ] ] += symbol === E ? 2 : 1;
			valences[ vertices[ corner + 2 ] ] += symbol > L ? 2 : 1;
			const valence = valences[ vertices[ corner + 1 ] ] += symbol === L || symbol === E ? 2 : 1;

			context = contexts[ valence < 2 ? 0 : valence > 7 ? 5 : valence - 2 ];

		}

	}

	table.numVertices = numVertices;
	return stack.subarray( 0, stackSize );

}

// Assigns a vertex to all the corners to the left of `first`, included.
function replaceVertex( { vertices, opposite }, first, vertex ) {

	let c = first;

	do {

		vertices[ c ] = vertex;
		c = opposite[ next( c ) ];
		if ( c < 0 ) return;
		c = next( c );

	} while ( c !== first );

	fail();

}

// Start faces close the holes left by the remaining active edges.
function closeHoles( table, isBoundary, active, startFaces, corner ) {

	const { vertices, opposite, leftmost } = table;

	for ( let i = 0; i < startFaces.length; i ++ ) {

		if ( startFaces[ i ] === 0 ) continue;

		if ( corner === vertices.length ) fail();

		const a = active[ active.length - 1 - i ];
		const v2 = vertices[ next( a ) ];
		const b = next( leftmost[ v2 ] );
		const v0 = vertices[ next( b ) ];
		const c = next( leftmost[ v0 ] );
		const v1 = vertices[ next( c ) ];

		if ( a === b || a === c || b === c || opposite[ a ] >= 0 || opposite[ b ] >= 0 || opposite[ c ] >= 0 ) fail();

		opposite[ corner ] = a;
		opposite[ a ] = corner;
		opposite[ corner + 1 ] = b;
		opposite[ b ] = corner + 1;
		opposite[ corner + 2 ] = c;
		opposite[ c ] = corner + 2;

		vertices[ corner ] = v0;
		vertices[ corner + 1 ] = v1;
		vertices[ corner + 2 ] = v2;

		isBoundary[ v0 ] = isBoundary[ v1 ] = isBoundary[ v2 ] = 0;

		corner += 3;

	}

	if ( corner !== vertices.length ) fail();

}

// Fills the gaps left by merged vertices with the last vertices of the table.
function removeUnusedVertices( { vertices, opposite, leftmost, numVertices }, unused ) {

	for ( const vertex of unused ) {

		while ( leftmost[ numVertices - 1 ] < 0 ) numVertices --;

		const last = numVertices - 1;
		if ( last < vertex ) continue;

		// The left-most corner is at the boundary end of an open fan.

		const first = leftmost[ last ];
		let c = first;

		do {

			vertices[ c ] = vertex;
			c = opposite[ previous( c ) ];
			if ( c >= 0 ) c = previous( c );

		} while ( c >= 0 && c !== first );

		leftmost[ vertex ] = first;
		leftmost[ last ] = - 1;
		numVertices --;

	}

	return numVertices;

}

// Attributes can have several values at a vertex, separated by seam edges. Each
// one gets its own connectivity table, and corners become points wherever any of
// the attributes changes.
function decodeSeams( table, isBoundary, seamBits, hasUnused ) {

	const edges = getInteriorEdges( table.opposite );
	const isRegular = hasRegularFans( table, isBoundary );
	const onSeam = isBoundary.slice();
	const attributeTables = [];
	const seamIds = [];
	let lastBits = null;
	let lastTable = null;

	for ( const decodeBits of seamBits ) {

		const bits = decodeBits( edges.length );

		if ( lastBits === null || isEqual( bits, lastBits ) === false ) {

			lastTable = table;

			if ( isRegular === false || bits.includes( 1 ) ) {

				lastTable = createSeamTable( table, edges, bits, onSeam );
				seamIds.push( lastTable.vertices );

			}

		}

		attributeTables.push( lastTable );
		lastBits = bits;

	}

	// Without seams or gaps, vertices are points.

	if ( seamIds.length === 0 && hasUnused === false ) {

		return { index: table.vertices, numPoints: table.numVertices, attributeTables };

	}

	return { ...assignPoints( table, isBoundary, onSeam, seamIds ), attributeTables };

}

function isEqual( a, b ) {

	for ( let i = 0; i < a.length; i ++ ) if ( a[ i ] !== b[ i ] ) return false;
	return true;

}

// Returns one corner for each interior edge.
function getInteriorEdges( opposite ) {

	const edges = new Int32Array( opposite.length >> 1 );
	let count = 0;

	for ( let c = 0; c < opposite.length; c ++ ) {

		if ( opposite[ c ] >= c - c % 3 ) edges[ count ++ ] = c;

	}

	return edges.subarray( 0, count );

}

// Without seams the base table can be used as is, as long as the left-most
// corner of its boundary vertices is at the end of the fan.
function hasRegularFans( { opposite, leftmost, numVertices }, isBoundary ) {

	for ( let v = 0; v < numVertices; v ++ ) {

		const c = leftmost[ v ];
		if ( c >= 0 && isBoundary[ v ] === 1 && opposite[ c % 3 === 2 ? c - 2 : c + 1 ] >= 0 ) return false;

	}

	return true;

}

// Creates a point for each group of corners that share all attribute values.
function assignPoints( { vertices, opposite, leftmost, numVertices }, isBoundary, onSeam, seamIds ) {

	const index = new Int32Array( vertices.length );
	let numPoints = 0;

	for ( let v = 0; v < numVertices; v ++ ) {

		let first = leftmost[ v ];
		if ( first < 0 ) continue;

		const isSeam = onSeam[ v ] === 1;
		if ( isSeam && isBoundary[ v ] === 0 ) first = findSeam( opposite, first, seamIds );

		let c = first;

		do {

			index[ c ] = numPoints;

			const o = opposite[ c % 3 === 0 ? c + 2 : c - 1 ];
			if ( o < 0 ) break;

			const last = c;
			c = o % 3 === 0 ? o + 2 : o - 1;

			if ( isSeam && c !== first && isSplit( seamIds, c, last ) ) numPoints ++;

		} while ( c !== first );

		numPoints ++;

	}

	return { index, numPoints };

}

function isSplit( seamIds, a, b ) {

	for ( let i = 0; i < seamIds.length; i ++ ) {

		const ids = seamIds[ i ];
		if ( ids[ a ] !== ids[ b ] ) return true;

	}

	return false;

}

// Finds the corner of a closed fan where the first attribute with seams changes.
function findSeam( opposite, first, seamIds ) {

	for ( let i = 0; i < seamIds.length; i ++ ) {

		const ids = seamIds[ i ];
		let c = first;

		do {

			c = previous( opposite[ previous( c ) ] );

		} while ( c !== first && ids[ c ] === ids[ first ] );

		if ( c !== first ) return c;

	}

	return first;

}

// Splits the vertices of `table` along the edges flagged in `bits`.
function createSeamTable( table, edges, bits, onSeam ) {

	const base = table.opposite;
	const opposite = base.slice();
	const vertices = new Int32Array( base.length );
	const leftmost = new Int32Array( base.length );
	let numVertices = 0;

	cutSeams( table.vertices, opposite, edges, bits, onSeam );

	for ( let v = 0; v < table.numVertices; v ++ ) {

		let first = table.leftmost[ v ];
		if ( first < 0 ) continue;

		if ( onSeam[ v ] === 1 ) {

			// Swing left until a seam or boundary.

			const start = first;

			do {

				const o = opposite[ next( first ) ];
				if ( o < 0 ) break;
				first = next( o );

			} while ( first !== start );

		}

		let c = first;
		leftmost[ numVertices ] = c;

		do {

			vertices[ c ] = numVertices;

			const o = base[ c % 3 === 0 ? c + 2 : c - 1 ];
			if ( o < 0 ) break;
			c = o % 3 === 0 ? o + 2 : o - 1;

			if ( c !== first && opposite[ o ] < 0 ) leftmost[ ++ numVertices ] = c;

		} while ( c !== first );

		numVertices ++;

	}

	return { vertices, opposite, leftmost, numVertices, traversals: [] };

}

function cutSeams( vertices, opposite, edges, bits, onSeam ) {

	for ( let i = 0; i < bits.length; i ++ ) {

		if ( bits[ i ] === 0 ) continue;

		const c = edges[ i ];
		opposite[ opposite[ c ] ] = - 1;
		opposite[ c ] = - 1;
		onSeam[ vertices[ next( c ) ] ] = 1;
		onSeam[ vertices[ previous( c ) ] ] = 1;

	}

}

// Returns { index, numPoints }.
export function decodeSequential( reader ) {

	const numFaces = reader.varint();
	const numPoints = reader.varint();

	if ( numFaces > ( reader.data.length - reader.pos ) / 3 ) fail();

	const count = numFaces * 3;
	let index;

	if ( reader.u8() === 0 ) {

		// Entropy-coded differences.

		index = decodeSymbols( reader, count, 1 );

		for ( let i = 0, last = 0; i < count; i ++ ) {

			const value = index[ i ];
			last += value & 1 ? - ( value >>> 1 ) : value >>> 1;
			if ( last < 0 || last >= numPoints ) fail();
			index[ i ] = last;

		}

	} else {

		index = new Int32Array( count );

		for ( let i = 0; i < count; i ++ ) {

			index[ i ] = numPoints < 256 ? reader.u8()
				: numPoints < 65536 ? reader.u16()
					: numPoints < 2097152 ? reader.varint()
						: reader.i32();
			if ( index[ i ] >= numPoints ) fail();

		}

	}

	return { index, numPoints };

}
