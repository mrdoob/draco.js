// tools/verify-random.mjs
//
// WASM-parity test on random meshes: encodes meshes with random topology,
// attributes, precision and compression settings, and asserts that the decoder
// returns the same indices and values as Google's reference draco3d decoder.
// The samples are all alike, so this is what covers the unusual files.
//
//   node tools/verify-random.mjs              # the default 1000 meshes
//   node tools/verify-random.mjs 20000 7      # number of meshes, first seed

import { createRequire } from 'module';
import { decodeMesh, extractAttribute } from '../src/Decoder.js';

const require = createRequire(import.meta.url);
const draco3d = require('draco3d');

const COUNT = Number(process.argv[2] || 1000);
const FIRST = Number(process.argv[3] || 1);

const integers = {
  Int8: Int8Array, UInt8: Uint8Array, Int16: Int16Array, UInt16: Uint16Array, Int32: Int32Array, UInt32: Uint32Array,
};

const quiet = { print() {}, printErr() {} };
let E = await draco3d.createEncoderModule(quiet);
const D = await draco3d.createDecoderModule({});

let seed;
function random() { // mulberry32
  seed = seed + 0x6D2B79F5 | 0;
  let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
  t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
  return ((t ^ t >>> 14) >>> 0) / 4294967296;
}
const int = (min, max) => min + Math.floor(random() * (max - min + 1));
const pick = (list) => list[int(0, list.length - 1)];

// Grids, optionally closed into tubes or tori, with holes, welded vertices and
// split corners.
function createMesh(extreme) {
  const w = int(1, 12), h = int(1, 12);
  const wrapX = w > 2 && random() < 0.4, wrapY = h > 2 && random() < 0.4;
  const columns = wrapX ? w : w + 1, rows = wrapY ? h : h + 1;
  const holes = pick([0, 0, 0.1, 0.4]);
  const weld = pick([0, 0, 0, 0.1]);
  const remap = Array.from({ length: columns * rows }, (_, i) => random() < weld ? int(0, i) : i);
  let index = [];

  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (random() < holes) continue;
    const id = (i, j) => remap[(j % rows) * columns + i % columns];
    const a = id(x, y), b = id(x + 1, y), c = id(x, y + 1), d = id(x + 1, y + 1);
    index.push(a, b, c, c, b, d);
  }
  if (index.length === 0) index = [0, 1, 2];

  // Split corners get their own normals, UVs and colors: these are the seams.
  const sources = Array.from({ length: columns * rows }, (_, i) => i); // point -> vertex
  const split = pick([0, 0.05, 0.5, 1]);
  index = index.map((v) => random() < split ? sources.push(v) - 1 : v);

  const shape = extreme ? pick([0, 2]) : int(0, 2);
  const positions = sources.map((v) => {
    const x = v % columns, y = Math.floor(v / columns);
    if (shape === 0) return [x, 0, y + (v * 7919 % 13) / 50]; // flat
    if (shape === 1) return [Math.cos(x) * y, Math.sin(x) * y, y * y / 10];
    return [x * 1000, y * 0.01, 0]; // slivers
  });

  const uvs = sources.map((v) => [(v % columns) / columns, Math.floor(v / columns) / rows]);

  return { index, positions, uvs, numPoints: sources.length };
}

function encode() {
  // Some meshes use the highest precision everywhere, to overflow the predictions.
  const extreme = random() < 0.2;
  const { index, positions, uvs, numPoints } = createMesh(extreme);
  const mesh = new E.Mesh();
  const builder = new E.MeshBuilder();
  const bits = [];
  const log = [];

  function add(name, type, itemSize, values, quantization = 0, normalized = false) {
    const id = builder[`Add${name}Attribute`](mesh, E[type], numPoints, itemSize, values);
    if (normalized) builder.SetNormalizedFlagForAttribute(mesh, id, true);
    if (quantization > 0) bits.push([id, quantization]);
    log.push(`${type}:${name}x${itemSize}${quantization ? `@${quantization}` : ''}${normalized ? 'n' : ''}`);
  }

  function addIntegers(type, itemSize) {
    const name = pick(Object.keys(integers));
    const values = new integers[name](numPoints * itemSize);
    const size = 2 ** (8 * values.BYTES_PER_ELEMENT);
    const top = values.fill(-1)[0] < 0 ? size / 2 : size;
    const range = pick([10, 200, 1e5]);
    const high = random() < 0.5; // next to the largest value of the type
    for (let i = 0; i < values.length; i++) values[i] = high ? top - 1 - Math.floor(random() * Math.min(range, size)) : Math.floor(random() * Math.min(range, top));
    add(name, type, itemSize, values, 0, random() < 0.5);
  }

  // The encoder runs out of memory with more than 20 bits.
  const precision = () => extreme ? int(18, 20) : pick([0, int(1, 14), int(8, 14)]);

  builder.AddFacesToMesh(mesh, index.length / 3, new Uint32Array(index));
  add('Float', 'POSITION', 3, new Float32Array(positions.flat()), precision());

  if (random() < 0.6) {
    const axis = extreme || random() < 0.3; // all along the same axis
    const normals = positions.flatMap(() => axis ? [0, 1, 0] : [random() - 0.5, 1, random() - 0.5]);
    add('Float', 'NORMAL', 3, new Float32Array(normals), extreme ? int(25, 30) : pick([0, int(2, 12), int(8, 18)]));
  }

  if (random() < 0.7) {
    const noise = pick([0, 0.01, 1]);
    const values = uvs.flat().map((v) => v + random() * noise);
    add('Float', 'TEX_COORD', 2, new Float32Array(values), precision());
  }

  if (random() < 0.5) addIntegers('COLOR', int(3, 4));
  if (random() < 0.5) addIntegers('GENERIC', int(1, 4));

  const method = random() < 0.75 ? E.MESH_EDGEBREAKER_ENCODING : E.MESH_SEQUENTIAL_ENCODING;
  const speed = extreme ? int(0, 3) : int(0, 10);
  const encoder = new E.ExpertEncoder(mesh);
  encoder.SetEncodingMethod(method);
  encoder.SetSpeedOptions(speed, speed);
  for (const [id, quantization] of bits) encoder.SetAttributeQuantization(id, quantization);

  const encoded = new E.DracoInt8Array();
  const length = encoder.EncodeToDracoBuffer(random() < 0.7, encoded);
  const data = new Uint8Array(length);
  for (let i = 0; i < length; i++) data[i] = encoded.GetValue(i);
  for (const object of [encoded, encoder, builder, mesh]) E.destroy(object);

  return { data, label: `${index.length / 3} faces, method ${method}, speed ${speed}, ${log.join(' ')}` };
}

const arrays = { 1: Int8Array, 2: Uint8Array, 3: Int16Array, 4: Uint16Array, 5: Int32Array, 6: Uint32Array, 9: Float32Array };

function compare(data) {
  const decoder = new D.Decoder();
  const reference = new D.Mesh();

  try {
    if (!decoder.DecodeArrayToMesh(new Int8Array(data.buffer), data.length, reference).ok()) return null;

    const mesh = decodeMesh(data);
    const numPoints = reference.num_points();
    if (mesh.numPoints !== numPoints) return `${mesh.numPoints} points instead of ${numPoints}`;
    if (mesh.index.length !== reference.num_faces() * 3) return 'wrong number of faces';
    if (mesh.attributes.length !== reference.num_attributes()) return 'wrong number of attributes';

    const read = (size, callback) => {
      const ptr = D._malloc(size);
      const ok = callback(ptr);
      const buffer = D.HEAPU8.slice(ptr, ptr + size).buffer;
      D._free(ptr);
      return ok ? buffer : null;
    };
    const differs = (actual, expected) => actual.length !== expected.length || actual.some((v, i) => v !== expected[i]);

    const size = mesh.index.length * 4;
    const index = new Int32Array(read(size, (ptr) => decoder.GetTrianglesUInt32Array(reference, size, ptr)));
    if (differs(mesh.index, index)) return 'different indices';

    for (let i = 0; i < mesh.attributes.length; i++) {
      const attribute = mesh.attributes[i];
      const referenceAttribute = decoder.GetAttribute(reference, i);

      for (const type of new Set([attribute.dataType, D.DT_FLOAT32])) {
        const OutputArray = arrays[type];
        const size = numPoints * attribute.itemSize * OutputArray.BYTES_PER_ELEMENT;
        const buffer = read(size, (ptr) => decoder.GetAttributeDataArrayForAllPoints(reference, referenceAttribute, type, size, ptr));
        if (buffer !== null && differs(extractAttribute(attribute, numPoints, OutputArray), new OutputArray(buffer))) return `different values in attribute ${i} as ${OutputArray.name}`;
      }
    }

    return '';
  } catch (e) {
    return e.message;
  } finally {
    D.destroy(reference);
    D.destroy(decoder);
  }
}

let compared = 0, failed = 0, skipped = 0;

for (let i = FIRST; i < FIRST + COUNT; i++) {
  seed = i;
  let mesh;

  try {
    mesh = encode();
  } catch (e) { // the encoder aborts on some of them
    E = await draco3d.createEncoderModule(quiet);
    skipped++;
    continue;
  }

  const result = mesh.data.length > 0 ? compare(mesh.data) : null;
  if (result === null) { skipped++; continue; }

  compared++;
  if (result !== '') {
    failed++;
    if (failed <= 10) console.log(`FAIL  seed ${i}: ${result} (${mesh.label})`);
  }
}

console.log(`random meshes: ${compared}, failed: ${failed}, not encoded by the reference: ${skipped}`);
process.exit(failed > 0 || compared < COUNT / 2 ? 1 : 0);
