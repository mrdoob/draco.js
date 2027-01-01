// Byte reader and the entropy decoders built on top of it.
//
// Malformed input is reported by throwing. Reads past the end of the data throw
// too, so callers never have to check for a failed read.

export function fail( message = 'Invalid Draco data.' ) {

	throw new Error( 'THREE.DRACOLoader: ' + message );

}

export class Reader {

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
export function openBits( reader ) {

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
export function decodeSymbols( reader, count, numComponents ) {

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

		const mask = bits < 32 ? ( 1 << bits ) - 1 : - 1;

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
