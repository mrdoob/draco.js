import {
	BufferAttribute,
	BufferGeometry,
	Color,
	ColorManagement,
	FileLoader,
	InterleavedBuffer,
	InterleavedBufferAttribute,
	Loader,
	LinearSRGBColorSpace,
	SRGBColorSpace
} from 'three';

import { WorkerPool } from './WorkerPool.js';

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
