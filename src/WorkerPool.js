// Decodes in workers, so that the page stays responsive, or on the main thread
// where workers aren't available.

// The build wraps the whole decoder in this function (see tools/function.js). That
// makes its source self-contained, so workers start from it without another file.
import createDecoder from './Geometry.js?function';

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

export class WorkerPool {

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
