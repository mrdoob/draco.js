# Draco.js

A pure-JavaScript [Draco](https://github.com/google/draco) mesh **loader** for
three.js. It's a drop-in `DRACOLoader` that decodes Draco-compressed triangle
meshes — both the EdgeBreaker connectivity used by glTF's
`KHR_draco_mesh_compression` and Draco's sequential connectivity — directly in
JavaScript.

**[Live demo →](https://mrdoob.github.io/draco.js/)**

Why a JS port instead of the official WASM build?

- **Small** — ~9 KB gzipped (20 KB minified), vs ~100 KB gzipped for the
  `draco3d` WASM decoder + glue (~11× smaller).
- **Simple to ship** — one ES module. No `.wasm` fetch, no worker/glue setup,
  no cross-origin or CSP headaches.
- **Doesn't block the page** — meshes decode in workers, which the loader starts
  from its own code.
- **Fast** — on par with the WASM decoder once warmed up, with byte-for-byte
  identical output.

The first decode on a page is where WASM can still be ahead: JavaScript starts
out unoptimized, so it takes about 0.7–1.6× as long as starting up and running
the WASM decoder. The smaller download usually makes up for it, so the model
often **displays sooner** end-to-end.

## Status

Targets **Draco bitstream version 2.2** — what current Draco encoders and glTF
exporters produce. Older bitstreams (< 2.2) are rejected with an error.

Not implemented:

- **Deprecated encodings** that Draco's encoder no longer produces: predictive
  EdgeBreaker, (unconstrained) multi-parallelogram and the original texture
  coordinate prediction, and non-canonicalized octahedral normals. These are
  rejected with an error.
- **Point-cloud decoding** (sequential and KD-tree) — only triangle meshes are
  decoded.
- **Metadata content** — geometry metadata is parsed (so metadata-bearing files
  still decode correctly) but is not surfaced on the returned geometry.

## Installation

```sh
npm install @mrdoob/draco.js
```

Or without a build step, next to `three` in an import map:

```html
<script type="importmap">
{
  "imports": {
    "three": "https://cdn.jsdelivr.net/npm/three@0.188.0/build/three.module.js",
    "three/addons/": "https://cdn.jsdelivr.net/npm/three@0.188.0/examples/jsm/",
    "@mrdoob/draco.js": "https://cdn.jsdelivr.net/npm/@mrdoob/draco.js@0.1.0/build/DRACOLoader.min.js"
  }
}
</script>
```

## Usage

`DRACOLoader` is a drop-in replacement for three.js's own `DRACOLoader` — plug it
into `GLTFLoader` the usual way. There's no decoder path or WASM to configure
(`setDecoderPath` / `setDecoderConfig` are accepted but do nothing).

```js
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from '@mrdoob/draco.js';

const gltfLoader = new GLTFLoader();
gltfLoader.setDRACOLoader( new DRACOLoader() );

gltfLoader.load( 'model.glb', ( gltf ) => scene.add( gltf.scene ) );
```

It can also load standalone `.drc` files:

```js
const geometry = await new DRACOLoader().loadAsync( 'model.drc' ); // BufferGeometry
```

### Workers

Meshes decode in up to 2 workers. Decoding moves to the main thread where workers
can't start, for example when a content security policy doesn't allow
`worker-src blob:`.

```js
const loader = new DRACOLoader();

loader.preload(); // optional: start a worker before the first model arrives
loader.setWorkerLimit( 4 ); // optional: 0 decodes on the main thread

loader.dispose(); // stops the workers once they finish their work
```

Each worker warms up on its own, so raising the limit helps when loading many
models, but it can slow down the first one.

## Credits

- Decoder logic is based on [Google Draco](https://github.com/google/draco)
  (Apache-2.0), restructured into a few flat modules: `Reader` (bytes and entropy
  coding), `Connectivity`, `Traversal`, `Predictions` and `Decoder`. `Geometry` and
  `WorkerPool` run it in workers.
- `DRACOLoader.js` follows the API of three.js's
  [`DRACOLoader`](https://github.com/mrdoob/three.js/blob/dev/examples/jsm/loaders/DRACOLoader.js)
  (MIT) so it drops into `GLTFLoader` unchanged.
