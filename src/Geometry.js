// Turns a Draco buffer into plain typed arrays. It doesn't depend on three.js, so
// that it can run in a worker.

import { decodeMesh, extractAttribute } from './Decoder.js';

const _attributeTypes = {
	'POSITION': 0,
	'NORMAL': 1,
	'COLOR': 2,
	'TEX_COORD': 3,
	'GENERIC': 4
};

// Returns { index, attributes: [ { name, array, itemSize, stride } ] }.
export function decodeBuffer( buffer, { attributeIDs, attributeTypes, useUniqueIDs } ) {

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
