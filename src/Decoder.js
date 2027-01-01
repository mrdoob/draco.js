// Pure-JavaScript decoder for Draco 2.2 meshes.
//
// Based on Google Draco (Apache-2.0), https://github.com/google/draco

import { decodeEdgebreaker, decodeSequential } from './Connectivity.js';
import { decodeMultiParallelogram, decodeNormals, decodeParallelogram, decodeTexCoords } from './Predictions.js';
import { Reader, decodeSymbols, fail, openBits } from './Reader.js';
import { traverse } from './Traversal.js';

// Draco data types. 64 bit integers (7, 8) and booleans (11) have no array: they
// are skipped and read as zeros.
const INT8 = 1, UINT32 = 6, FLOAT32 = 9;

const _arrays = [ , Int8Array, Uint8Array, Int16Array, Uint16Array, Int32Array, Uint32Array, , , Float32Array, Float64Array ];
const _sizes = [ , 1, 1, 2, 2, 4, 4, 8, 8, 4, 8, 1 ];

const fround = Math.fround;

// Returns { index, numPoints, attributes }. Attributes stay quantized until they
// are requested with extractAttribute().
export function decodeMesh( data ) {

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
				const ArrayType = _arrays[ attribute.dataType ];
				if ( ArrayType ) attribute.values = new ArrayType( data.slice( start, start + size ).buffer );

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
	const hasPrediction = prediction !== - 2;

	if ( prediction < - 2 || prediction > 6 ) fail();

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
export function extractAttribute( attribute, numPoints, OutputArray ) {

	const isFloat = attribute.dataType >= FLOAT32;

	if ( attribute.isNormalized === false || isFloat === ( OutputArray === Float32Array ) ) return extract( attribute, numPoints, OutputArray );

	// The integers of normalized attributes stand for the range 0 to 1, or -1 to 1
	// if they are signed, so they are scaled when they are converted from or to floats.

	const values = extract( attribute, numPoints, Float32Array );
	const IntegerArray = isFloat ? OutputArray : _arrays[ attribute.dataType ];
	if ( IntegerArray === undefined ) return values;

	const bits = IntegerArray.BYTES_PER_ELEMENT * 8;
	const maxValue = 2 ** ( new IntegerArray( [ - 1 ] )[ 0 ] < 0 ? bits - 1 : bits ) - 1;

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
	if ( values === null ) return output;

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
