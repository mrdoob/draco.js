/**
 * Draco.js — pure-JavaScript Draco decoder for three.js.
 * https://mrdoob.github.io/draco.js/  @license MIT
 */
import { Loader, FileLoader, SRGBColorSpace, LinearSRGBColorSpace, BufferGeometry, BufferAttribute, InterleavedBufferAttribute, InterleavedBuffer, Color, ColorManagement } from 'three';

function createDecoder () {

	// Byte reader and the entropy decoders built on top of it.
	//
	// Malformed input is reported by throwing. Reads past the end of the data throw
	// too, so callers never have to check for a failed read.

	function fail( message = 'Invalid Draco data.' ) {

		throw new Error( 'THREE.DRACOLoader: ' + message );

	}

	class Reader {

		constructor( data ) {

			this.data = data;
			this.view = new DataView( data.buffer, data.byteOffset, data.byteLength );
			this.pos = 0;

		}

		// Advances past `size` bytes and returns the position they start at.
		skip( size ) {

			const start = this.pos;
			if ( size > this.data.length - start ) fail();
			this.pos = start + size;
			return start;

		}

		u8() {

			return this.data[ this.skip( 1 ) ];

		}

		i8() {

			return this.u8() << 24 >> 24;

		}

		u16() {

			return this.view.getUint16( this.skip( 2 ), true );

		}

		i32() {

			return this.view.getInt32( this.skip( 4 ), true );

		}

		f32() {

			return this.view.getFloat32( this.skip( 4 ), true );

		}

		varint() {

			let value = 0, scale = 1, byte;

			do {

				byte = this.u8();
				value += ( byte & 127 ) * scale;
				scale *= 128;

			} while ( byte > 127 );

			return value;

		}

	}

	// rANS streams are consumed backwards. The two top bits of the last byte give
	// the size of the initial state, which is stored in the bytes before it.
	class AnsStream {

		constructor( reader, base ) {

			const size = reader.varint();
			const data = reader.data;

			this.start = reader.skip( size );
			this.pos = reader.pos;

			if ( size === 0 ) fail();

			let bytes = data[ this.pos - 1 ] >> 6;
			if ( bytes >= size ) fail();

			let state = data[ -- this.pos ] & 63;
			while ( bytes -- > 0 ) state = state << 8 | data[ -- this.pos ];

			this.state = state + base;
			if ( this.state >= base * 256 ) fail();

		}

	}

	// Opens a stream of adaptive bits. Returns a function that decodes the next
	// `count` bits, so that callers can defer until they know how many they need.
	function openBits( reader ) {

		const p = 256 - reader.u8();
		const ans = new AnsStream( reader, 4096 );
		const data = reader.data;

		return function ( count ) {

			const bits = new Uint8Array( count );
			const start = ans.start;
			let pos = ans.pos;
			let state = ans.state;

			for ( let i = 0; i < count; i ++ ) {

				if ( state < 4096 && pos > start ) state = state << 8 | data[ -- pos ];

				const rem = state & 255;
				const base = ( state >>> 8 ) * p;

				if ( rem < p ) {

					bits[ i ] = 1;
					state = base + rem;

				} else {

					state -= base + p;

				}

			}

			return bits;

		};

	}

	// Decodes `count` entropy-coded symbols.
	function decodeSymbols( reader, count, numComponents ) {

		const symbols = new Int32Array( count );
		if ( count === 0 ) return symbols;

		// 0: every entry has a tag with the bit length of its raw components.
		// 1: every value is its own symbol.
		const scheme = reader.u8();
		const symbolBits = scheme === 0 ? 5 : reader.u8();
		if ( scheme > 1 || symbolBits < 1 || symbolBits > 18 ) fail();

		const precisionBits = Math.min( Math.max( 3 * symbolBits >> 1, 12 ), 20 );
		const table = readTable( reader, 1 << precisionBits );

		if ( scheme === 1 ) {

			decodeAns( reader, precisionBits, table, symbols );

		} else {

			const tags = new Int32Array( Math.ceil( count / numComponents ) );
			decodeAns( reader, precisionBits, table, tags );
			readTagged( reader, tags, numComponents, symbols );

		}

		return symbols;

	}

	// Reads the probabilities of the symbols.
	function readTable( reader, precision ) {

		const numSymbols = reader.varint();
		if ( numSymbols === 0 || numSymbols / 64 > reader.data.length - reader.pos ) fail();

		const probabilities = new Uint32Array( numSymbols );
		const offsets = new Uint32Array( numSymbols );
		const lut = new ( numSymbols > 65536 ? Uint32Array : Uint16Array )( precision );
		let total = 0;

		for ( let i = 0; i < numSymbols; i ++ ) {

			const byte = reader.u8();
			const token = byte & 3;

			if ( token === 3 ) {

				i += byte >> 2; // run of unused symbols

			} else {

				let probability = byte >> 2;
				for ( let k = 0; k < token; k ++ ) probability |= reader.u8() << 8 * k + 6;

				const start = total;
				total += probability;
				if ( total > precision ) fail();

				probabilities[ i ] = probability;
				offsets[ i ] = start;

				if ( probability > 32 ) lut.fill( i, start, total );
				else for ( let k = start; k < total; k ++ ) lut[ k ] = i;

			}

		}

		if ( total !== precision ) fail();

		return { probabilities, offsets, lut };

	}

	function decodeAns( reader, precisionBits, { probabilities, offsets, lut }, symbols ) {

		const base = 4 << precisionBits;
		const mask = ( 1 << precisionBits ) - 1;
		const data = reader.data;
		const ans = new AnsStream( reader, base );
		const start = ans.start;
		let pos = ans.pos;
		let state = ans.state;

		for ( let i = 0; i < symbols.length; i ++ ) {

			while ( state < base && pos > start ) state = state << 8 | data[ -- pos ];

			const rem = state & mask;
			const symbol = lut[ rem ];
			symbols[ i ] = symbol;
			state = ( state >>> precisionBits ) * probabilities[ symbol ] + rem - offsets[ symbol ];

		}

	}

	// Reads raw values, with as many bits as the tag of their entry.
	function readTagged( reader, tags, numComponents, symbols ) {

		const data = reader.data;
		let pos = reader.pos;
		let shift = 0;

		for ( let i = 0, k = 0; i < tags.length; i ++ ) {

			const bits = tags[ i ];
			if ( bits > 32 ) fail();

			const mask = bits < 32 ? ( 1 << bits ) - 1 : -1;

			for ( const end = k + numComponents; k < end; k ++ ) {

				let value = ( data[ pos ] | data[ pos + 1 ] << 8 | data[ pos + 2 ] << 16 | data[ pos + 3 ] << 24 ) >>> shift;
				if ( shift + bits > 32 ) value |= data[ pos + 4 ] << 32 - shift;
				symbols[ k ] = value & mask;

				shift += bits;
				pos += shift >> 3;
				shift &= 7;

			}

		}

		reader.skip( pos - reader.pos + ( shift > 0 ? 1 : 0 ) );

	}

	// Triangle connectivity: EdgeBreaker and sequential.
	//
	// Meshes are described with corners. Face f owns corners 3f, 3f + 1 and 3f + 2.
	// A connectivity table holds three arrays:
	//
	//   vertices  corner -> vertex
	//   opposite  corner -> corner across the facing edge, -1 on a boundary
	//   leftmost  vertex -> left-most corner, -1 if the vertex is unused


	// Symbols, in the order used by the valence contexts.
	const C = 0, S = 1, L = 2, R = 3, E = 4;

	function next( c ) {

		return c % 3 === 2 ? c - 2 : c + 1;

	}

	function previous( c ) {

		return c % 3 === 0 ? c + 2 : c - 1;

	}

	// Decodes an EdgeBreaker mesh. Based on Isenburg et al'02 "Spirale Reversi:
	// Reverse decoding of the Edgebreaker encoding".
	// Returns { index, numPoints, table, attributeTables }.
	function decodeEdgebreaker( reader ) {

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
			vertices: new Int32Array( numFaces * 3 ).fill( -1 ),
			opposite: new Int32Array( numFaces * 3 ).fill( -1 ),
			leftmost: new Int32Array( maxVertices ).fill( -1 ),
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
					leftmost[ merged ] = -1;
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
			leftmost[ last ] = -1;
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
			opposite[ opposite[ c ] ] = -1;
			opposite[ c ] = -1;
			onSeam[ vertices[ next( c ) ] ] = 1;
			onSeam[ vertices[ previous( c ) ] ] = 1;

		}

	}

	// Returns { index, numPoints }.
	function decodeSequential( reader ) {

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

	// Prediction schemes. Values are decoded in place: on input `values` holds the
	// corrections, on output the original quantized values.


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
	function decodeParallelogram( values, n, range, mesh ) {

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
	function decodeMultiParallelogram( values, n, range, mesh, creases ) {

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
	function decodeTexCoords( values, range, mesh, orientations ) {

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
					const side = orientations[ -- numOrientations ] === 1 ? 1 : -1;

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
	function decodeNormals( values, center, mesh, flips ) {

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

	// Attribute values are stored in the order in which a traversal of the mesh
	// first visits their vertices.

	// Traverses a connectivity table. Method 0 is depth first, method 1 visits the
	// vertices with more decoded neighbors first.
	// Returns { corners, entries, map }: entry -> corner, vertex -> entry and
	// point -> entry. Attributes that share a table also share the result.
	function traverse( table, method, index, numPoints ) {

		if ( table.traversals[ method ] ) return table.traversals[ method ];

		const corners = new Int32Array( table.numVertices );
		const entries = new Int32Array( table.numVertices ).fill( -1 );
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

	// Pure-JavaScript decoder for Draco 2.2 meshes.
	//
	// Based on Google Draco (Apache-2.0), https://github.com/google/draco


	// Draco data types.
	const INT8 = 1, UINT32 = 6, INT64 = 7, UINT64 = 8, FLOAT32 = 9, BOOL = 11;

	const _arrays = [ , Int8Array, Uint8Array, Int16Array, Uint16Array, Int32Array, Uint32Array, BigInt64Array, BigUint64Array, Float32Array, Float64Array, Uint8Array ];
	const _sizes = [ , 1, 1, 2, 2, 4, 4, 8, 8, 4, 8, 1 ];

	const fround = Math.fround;

	// Returns { index, numPoints, attributes }. Attributes stay quantized until they
	// are requested with extractAttribute().
	function decodeMesh( data ) {

		const reader = new Reader( data );

		// Header

		if ( String.fromCharCode( ...data.subarray( 0, 5 ) ) !== 'DRACO' ) fail( 'Not a Draco file.' );
		reader.pos = 5;

		const major = reader.u8();
		const minor = reader.u8();

		if ( reader.u8() !== 1 ) fail( 'Unexpected geometry type.' );
		if ( major !== 2 || minor !== 2 ) fail( 'Unsupported bitstream version (only Draco 2.2 meshes are supported).' );

		const method = reader.u8();
		if ( method > 1 ) fail( 'Unsupported mesh encoding method.' );

		if ( reader.u16() & 0x8000 ) {

			for ( let i = reader.varint(); i > 0; i -- ) {

				reader.varint();
				skipMetadata( reader );

			}

			skipMetadata( reader );

		}

		// Connectivity

		const mesh = method === 1 ? decodeEdgebreaker( reader ) : decodeSequential( reader );
		const { index, numPoints } = mesh;

		// Attributes are split in groups that share the order of their values.

		const groups = [];
		const attributes = [];

		for ( let i = reader.u8(); i > 0; i -- ) {

			const group = { table: null, traversal: 0, attributes: [] };
			groups.push( group );

			if ( method === 1 ) {

				const id = reader.i8();
				const isPerCorner = reader.u8() !== 0;
				group.table = isPerCorner ? mesh.attributeTables[ id ] : mesh.table;
				group.traversal = reader.u8();

				if ( group.table === undefined || group.traversal > ( isPerCorner ? 0 : 1 ) ) fail();

			}

		}

		for ( const group of groups ) {

			const count = reader.varint();
			if ( count === 0 || count > data.length ) fail();

			for ( let i = 0; i < count; i ++ ) {

				const type = reader.u8();
				const dataType = reader.u8();
				const itemSize = reader.u8();
				const isNormalized = reader.u8() !== 0;

				if ( type > 4 || itemSize === 0 || _sizes[ dataType ] === undefined ) fail();

				const attribute = {
					type,
					dataType,
					itemSize,
					isNormalized,
					uniqueId: reader.varint(),
					encoding: 0,
					values: null, // in encoded order
					map: null, // point -> value
					min: null,
					scale: 0
				};

				group.attributes.push( attribute );
				attributes.push( attribute );

			}

			for ( const attribute of group.attributes ) attribute.encoding = reader.u8();

		}

		for ( const { table, traversal, attributes: groupAttributes } of groups ) {

			const order = table !== null ? traverse( table, traversal, index, numPoints ) : null;
			const count = order !== null ? order.corners.length : numPoints;

			for ( const attribute of groupAttributes ) {

				if ( order !== null ) attribute.map = order.map;

				if ( attribute.encoding === 0 ) {

					const size = count * attribute.itemSize * _sizes[ attribute.dataType ];
					const start = reader.skip( size );
					attribute.values = new _arrays[ attribute.dataType ]( data.slice( start, start + size ).buffer );
					if ( attribute.dataType === INT64 || attribute.dataType === UINT64 ) attribute.values = Float64Array.from( attribute.values, Number );

				} else {

					const positions = attributes.find( ( a ) => a.type === 0 );
					decodeValues( reader, attribute, count, order !== null ? { table, order, index, positions } : null );

				}

			}

			// Dequantization parameters.

			for ( const attribute of groupAttributes ) {

				if ( attribute.encoding === 2 ) {

					attribute.min = [];
					for ( let i = 0; i < attribute.itemSize; i ++ ) attribute.min.push( reader.f32() );

					const range = reader.f32();
					const bits = reader.u8();
					if ( bits < 1 || bits > 30 ) fail();
					attribute.scale = fround( range / fround( ( 1 << bits ) - 1 ) );

				} else if ( attribute.encoding === 3 ) {

					const bits = reader.u8();
					if ( bits < 2 || bits > 30 ) fail();
					attribute.scale = fround( 2 / fround( ( 1 << bits ) - 2 ) );

				}

			}

		}

		return { index, numPoints, attributes };

	}

	function skipMetadata( reader ) {

		for ( let i = reader.varint(); i > 0; i -- ) {

			reader.skip( reader.u8() );
			reader.skip( reader.varint() );

		}

		for ( let i = reader.varint(); i > 0; i -- ) {

			reader.skip( reader.u8() );
			skipMetadata( reader );

		}

	}

	// Decodes the integer values of an attribute. `encoding` is 1 for integers, 2
	// for quantized floats and 3 for normals.
	function decodeValues( reader, attribute, count, mesh ) {

		const { encoding, dataType } = attribute;
		const isNormal = encoding === 3;

		if ( encoding > 3 || ( encoding === 1 ? dataType < INT8 || dataType > UINT32 : dataType !== FLOAT32 ) ||
			( isNormal && attribute.itemSize !== 3 ) ) fail();

		const n = isNormal ? 2 : attribute.itemSize;
		const length = count * n;

		const prediction = reader.i8();
		const hasPrediction = prediction !== -2;

		if ( prediction < -2 || prediction > 6 ) fail();

		// Corrections wrap around the value range, or the octahedron for normals.
		if ( hasPrediction && reader.i8() !== ( isNormal ? 3 : 1 ) ) fail( 'Unsupported prediction transform.' );

		// Corrections

		let values;

		if ( reader.u8() > 0 ) {

			values = decodeSymbols( reader, length, n );

		} else {

			const size = reader.u8();
			values = new Int32Array( length );

			for ( let i = 0; i < length; i ++ ) {

				for ( let shift = 0; shift < size * 8; shift += 8 ) values[ i ] |= reader.u8() << shift;

			}

		}

		if ( ! ( isNormal && hasPrediction ) ) toSigned( values );

		attribute.values = values;
		if ( hasPrediction === false ) return;

		// Predictions

		if ( mesh === null || prediction < 1 ) mesh = null;
		else if ( prediction > 4 && ( ! mesh.positions?.values || mesh.positions.encoding === 0 || mesh.positions.itemSize !== 3 ) ) fail();

		if ( isNormal ) {

			const maxValue = reader.i32();
			reader.i32(); // the center, which follows from the maximum value
			if ( maxValue < 3 || maxValue % 2 === 0 ) fail();

			const center = ( 1 << 31 - Math.clz32( maxValue ) ) - 1;

			if ( mesh !== null && prediction !== 6 ) mesh = null;
			decodeNormals( values, center, mesh, mesh !== null ? openBits( reader )( count ) : null );
			return;

		}

		let extra = null;

		if ( mesh !== null ) {

			if ( prediction === 4 ) {

				extra = [];

				for ( let i = 0; i < 4; i ++ ) {

					const numFlags = reader.varint();
					if ( numFlags > mesh.index.length ) fail();
					extra.push( numFlags > 0 ? openBits( reader )( numFlags ) : [] );

				}

			} else if ( prediction === 5 ) {

				const numOrientations = reader.i32();
				if ( numOrientations < 0 || numOrientations > count || n !== 2 ) fail();

				// Each bit tells if the orientation is the same as the last one.

				extra = openBits( reader )( numOrientations );
				for ( let i = 0, last = 1; i < numOrientations; i ++ ) last = extra[ i ] = extra[ i ] === 1 ? last : 1 - last;

			} else if ( prediction !== 1 ) {

				fail( 'Unsupported prediction scheme.' );

			}

		}

		const min = reader.i32();
		const max = reader.i32();
		if ( min > max ) fail();

		const range = { min, max, size: max - min + 1 };

		if ( prediction === 4 && mesh !== null ) decodeMultiParallelogram( values, n, range, mesh, extra );
		else if ( prediction === 5 && mesh !== null ) decodeTexCoords( values, range, mesh, extra );
		else decodeParallelogram( values, n, range, mesh );

	}

	// The sign of corrections is stored in the lowest bit.
	function toSigned( values ) {

		for ( let i = 0; i < values.length; i ++ ) values[ i ] = values[ i ] >>> 1 ^ - ( values[ i ] & 1 );

	}

	// Returns the values of an attribute for every point, as the requested type. The
	// math is rounded to 32 bit floats at every step to match the reference decoder.
	function extractAttribute( attribute, numPoints, OutputArray ) {

		const { dataType } = attribute;
		const isFloat = dataType >= FLOAT32;

		if ( attribute.isNormalized === false || dataType === BOOL || isFloat === ( OutputArray === Float32Array ) ) return extract( attribute, numPoints, OutputArray );

		// The integers of normalized attributes stand for the range 0 to 1, or -1 to 1
		// if they are signed, so they are scaled when they are converted from or to floats.

		const values = extract( attribute, numPoints, Float32Array );
		const integerType = isFloat ? _arrays.indexOf( OutputArray ) : dataType;
		const maxValue = 2 ** ( _sizes[ integerType ] * 8 - integerType % 2 ) - 1; // signed types are odd

		if ( isFloat === false ) {

			for ( let i = 0; i < values.length; i ++ ) values[ i ] /= fround( maxValue );

			return values;

		}

		const output = new OutputArray( values.length );
		for ( let i = 0; i < values.length; i ++ ) output[ i ] = Math.floor( values[ i ] * maxValue + 0.5 );

		return output;

	}

	function extract( attribute, numPoints, OutputArray ) {

		const { encoding, itemSize, map, min, scale } = attribute;
		const output = new OutputArray( numPoints * itemSize );

		let values = attribute.values;

		// Integers wrap to their original type before they are converted.
		if ( encoding === 1 ) values = new _arrays[ attribute.dataType ]( values );

		if ( encoding === 3 ) extractNormals( values, map, scale, output );
		else extractValues( values, map, itemSize, encoding === 2 ? min : null, scale, output );

		return output;

	}

	function extractValues( values, map, itemSize, min, scale, output ) {

		for ( let p = 0, i = 0; i < output.length; p ++ ) {

			let o = ( map !== null ? map[ p ] : p ) * itemSize;

			if ( min !== null ) {

				for ( let k = 0; k < itemSize; k ++ ) output[ i ++ ] = fround( fround( fround( values[ o ++ ] ) * scale ) + min[ k ] );

			} else {

				for ( let k = 0; k < itemSize; k ++ ) output[ i ++ ] = values[ o ++ ];

			}

		}

	}

	// Converts octahedral coordinates to unit vectors.
	function extractNormals( values, map, scale, output ) {

		for ( let p = 0, i = 0; i < output.length; p ++, i += 3 ) {

			const o = ( map !== null ? map[ p ] : p ) * 2;

			let y = fround( fround( fround( values[ o ] ) * scale ) - 1 );
			let z = fround( fround( fround( values[ o + 1 ] ) * scale ) - 1 );
			const x = fround( fround( 1 - Math.abs( y ) ) - Math.abs( z ) );

			if ( x < 0 ) {

				y = fround( y < 0 ? y - x : y + x );
				z = fround( z < 0 ? z - x : z + x );

			}

			const length2 = fround( fround( fround( x * x ) + fround( y * y ) ) + fround( z * z ) );
			const d = length2 < 1e-6 ? 0 : fround( 1 / fround( Math.sqrt( length2 ) ) );

			output[ i ] = fround( x * d );
			output[ i + 1 ] = fround( y * d );
			output[ i + 2 ] = fround( z * d );

		}

	}

	// Turns a Draco buffer into plain typed arrays. It doesn't depend on three.js, so
	// that it can run in a worker.


	const _attributeTypes = {
		'POSITION': 0,
		'NORMAL': 1,
		'COLOR': 2,
		'TEX_COORD': 3,
		'GENERIC': 4
	};

	// Returns { index, attributes: [ { name, array, itemSize, stride } ] }.
	function decodeBuffer( buffer, { attributeIDs, attributeTypes, useUniqueIDs } ) {

		const mesh = decodeMesh( new Uint8Array( buffer ) );
		const attributes = [];

		for ( const name in attributeIDs ) {

			const OutputArray = globalThis[ attributeTypes[ name ] ];
			if ( ! OutputArray ) continue;

			const id = attributeIDs[ name ];
			const attribute = mesh.attributes.find( useUniqueIDs ? ( a ) => a.uniqueId === id : ( a ) => a.type === _attributeTypes[ id ] );
			if ( ! attribute ) continue;

			// WebGPU needs every item to start at a multiple of 4 bytes.

			const { itemSize } = attribute;
			const unit = Math.max( 4 / OutputArray.BYTES_PER_ELEMENT, 1 );
			const stride = Math.ceil( itemSize / unit ) * unit;
			const array = extractAttribute( attribute, mesh.numPoints, OutputArray );

			attributes.push( { name, array: stride > itemSize ? pad( array, itemSize, stride ) : array, itemSize, stride } );

		}

		// The decoder is done with the indices, so reinterpret them as the unsigned
		// type three.js requires instead of copying them.

		return { index: new Uint32Array( mesh.index.buffer ), attributes };

	}

	function pad( array, itemSize, stride ) {

		const output = new array.constructor( array.length / itemSize * stride );

		for ( let i = 0, o = 0; i < array.length; o += stride - itemSize ) {

			for ( let k = 0; k < itemSize; k ++ ) output[ o ++ ] = array[ i ++ ];

		}

		return output;

	}

	return { decodeBuffer };
}

// Decodes in workers, so that the page stays responsive, or on the main thread
// where workers aren't available.


let _decoder = null;
let _workerURL = null;

function decodeOnMainThread( buffer, config ) {

	if ( _decoder === null ) _decoder = createDecoder();

	return _decoder.decodeBuffer( buffer, config );

}

// Runs in the worker, so it can't use anything else from this file.
function startWorker( decoder ) {

	self.onmessage = ( event ) => {

		const [ buffer, config ] = event.data;

		try {

			const geometry = decoder.decodeBuffer( buffer, config );
			self.postMessage( [ geometry ], [ geometry.index.buffer, ...geometry.attributes.map( ( a ) => a.array.buffer ) ] );

		} catch ( e ) {

			self.postMessage( [ null, e.message ] );

		}

	};

}

class WorkerPool {

	constructor() {

		// Each worker has to warm up its own copy of the decoder, so more of them make
		// the first model slower.

		this.limit = 2;
		this.threads = [];

	}

	// Resolves with the result of decodeBuffer().
	decode( buffer, config ) {

		return new Promise( ( resolve, reject ) => {

			const thread = this.getThread();

			if ( thread === null ) {

				resolve( decodeOnMainThread( buffer, config ) );
				return;

			}

			// The buffer is copied, not transferred. It is small, callers can keep using
			// it, and it is still here if the worker turns out to be blocked.

			thread.worker.postMessage( [ buffer, config ] );
			thread.tasks.push( { buffer, config, resolve, reject } );
			thread.load += buffer.byteLength;

		} );

	}

	// Returns an idle thread, a new one, or the one with the least work left. Null
	// means that the main thread has to do it.
	getThread() {

		const { threads } = this;

		if ( this.limit === 0 ) return null;

		let thread = null;
		for ( const t of threads ) if ( thread === null || t.load < thread.load ) thread = t;

		if ( threads.length < this.limit && ( thread === null || thread.load > 0 ) ) thread = this.addThread() || thread;

		return thread;

	}

	addThread() {

		let worker;

		try {

			if ( _workerURL === null ) _workerURL = URL.createObjectURL( new Blob( [ `"use strict";(${ startWorker })((${ createDecoder })())` ] ) );

			worker = new Worker( _workerURL );

		} catch ( e ) {

			this.limit = 0;
			return null;

		}

		const thread = { worker, tasks: [], load: 0, disposed: false };
		this.threads.push( thread );

		worker.onmessage = ( event ) => {

			// A worker answers in the order it was asked.

			const [ geometry, error ] = event.data;
			const task = thread.tasks.shift();
			thread.load -= task.buffer.byteLength;

			if ( geometry !== null ) task.resolve( geometry );
			else task.reject( new Error( error ) );

			if ( thread.disposed && thread.tasks.length === 0 ) worker.terminate();

		};

		// Decoding errors are caught in the worker, so this means that it couldn't
		// start. A content security policy can block it, for example.

		worker.onerror = ( event ) => {

			event.preventDefault();

			this.limit = 0;
			this.threads = this.threads.filter( ( t ) => t !== thread );
			worker.terminate();

			for ( const { buffer, config, resolve } of thread.tasks ) resolve( this.decode( buffer, config ) );

		};

		return thread;

	}

	// Stops the workers once they finish what they were asked to decode.
	dispose() {

		for ( const thread of this.threads ) {

			if ( thread.tasks.length === 0 ) thread.worker.terminate();
			else thread.disposed = true;

		}

		this.threads = [];

	}

}

const _taskCache = new WeakMap();

class DRACOLoader extends Loader {

	constructor( manager ) {

		super( manager );

		this.defaultAttributeIDs = {
			position: 'POSITION',
			normal: 'NORMAL',
			color: 'COLOR',
			uv: 'TEX_COORD'
		};

		this.defaultAttributeTypes = {
			position: 'Float32Array',
			normal: 'Float32Array',
			color: 'Float32Array',
			uv: 'Float32Array'
		};

		this.workerPool = new WorkerPool();

	}

	setDecoderPath() {

		return this;

	}

	setDecoderConfig() {

		return this;

	}

	// Use 0 to decode on the main thread.
	setWorkerLimit( limit ) {

		this.workerPool.limit = limit;

		return this;

	}

	load( url, onLoad, onProgress, onError ) {

		const loader = new FileLoader( this.manager );

		loader.setPath( this.path );
		loader.setResponseType( 'arraybuffer' );
		loader.setRequestHeader( this.requestHeader );
		loader.setWithCredentials( this.withCredentials );

		// Assigned directly because the setters only exist since r188.

		loader.priority = this.priority;
		loader.cache = this.cache;

		loader.load( url, ( buffer ) => {

			this.parse( buffer, onLoad, onError );

		}, onProgress, onError );

	}

	parse( buffer, onLoad, onError = () => {} ) {

		this.decodeDracoFile( buffer, onLoad, null, null, SRGBColorSpace, onError ).catch( onError );

	}

	decodeDracoFile( buffer, callback, attributeIDs, attributeTypes, vertexColorSpace = LinearSRGBColorSpace, onError = () => {} ) {

		const taskConfig = {
			attributeIDs: attributeIDs || this.defaultAttributeIDs,
			attributeTypes: attributeTypes || this.defaultAttributeTypes,
			useUniqueIDs: !! attributeIDs,
			vertexColorSpace: vertexColorSpace,
		};

		return this.decodeGeometry( buffer, taskConfig ).then( callback ).catch( onError );

	}

	decodeGeometry( buffer, taskConfig ) {

		const taskKey = JSON.stringify( taskConfig );

		const cachedTask = _taskCache.get( buffer );
		if ( cachedTask !== undefined && cachedTask.key === taskKey ) return cachedTask.promise;

		const promise = this.workerPool.decode( buffer, taskConfig )
			.then( ( data ) => this._createGeometry( data, taskConfig ) );

		_taskCache.set( buffer, { key: taskKey, promise } );

		return promise;

	}

	_createGeometry( { index, attributes }, taskConfig ) {

		const geometry = new BufferGeometry();

		for ( const { name, array, itemSize, stride } of attributes ) {

			const attribute = stride === itemSize
				? new BufferAttribute( array, itemSize )
				: new InterleavedBufferAttribute( new InterleavedBuffer( array, stride ), itemSize, 0 );

			if ( name === 'color' ) {

				this._assignVertexColorSpace( attribute, taskConfig.vertexColorSpace );
				attribute.normalized = ( array instanceof Float32Array ) === false;

			}

			geometry.setAttribute( name, attribute );

		}

		geometry.setIndex( new BufferAttribute( index, 1 ) );

		return geometry;

	}

	_assignVertexColorSpace( attribute, inputColorSpace ) {

		if ( inputColorSpace !== SRGBColorSpace ) return;

		const _color = new Color();

		for ( let i = 0, il = attribute.count; i < il; i ++ ) {

			_color.fromBufferAttribute( attribute, i );
			ColorManagement.colorSpaceToWorking( _color, SRGBColorSpace );
			attribute.setXYZ( i, _color.r, _color.g, _color.b );

		}

	}

	// Starts a worker ahead of time.
	preload() {

		if ( this.workerPool.threads.length === 0 ) this.workerPool.getThread();

		return this;

	}

	dispose() {

		this.workerPool.dispose();

		return this;

	}

}

export { DRACOLoader };
