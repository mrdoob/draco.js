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

const _arrayTypes = {
	'Float32Array': Float32Array,
	'Int8Array': Int8Array,
	'Int16Array': Int16Array,
	'Int32Array': Int32Array,
	'Uint8Array': Uint8Array,
	'Uint16Array': Uint16Array,
	'Uint32Array': Uint32Array
};

// Returns { index, attributes: [ { name, array, itemSize } ] }.
export function decodeBuffer( buffer, { attributeIDs, attributeTypes, useUniqueIDs } ) {

	const mesh = decodeMesh( new Uint8Array( buffer ) );
	const attributes = [];

	for ( const name in attributeIDs ) {

		const OutputArray = _arrayTypes[ attributeTypes[ name ] ];
		if ( ! OutputArray ) continue;

		const id = attributeIDs[ name ];
		const attribute = mesh.attributes.find( useUniqueIDs ? ( a ) => a.uniqueId === id : ( a ) => a.type === _attributeTypes[ id ] );
		if ( ! attribute ) continue;

		attributes.push( {
			name,
			array: extractAttribute( attribute, mesh.numPoints, OutputArray ),
			itemSize: attribute.itemSize
		} );

	}

	// The decoder is done with the indices, so reinterpret them as the unsigned
	// type three.js requires instead of copying them.

	return { index: new Uint32Array( mesh.index.buffer ), attributes };

}
