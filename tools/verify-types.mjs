// tools/verify-types.mjs
//
// WASM-parity test for type conversions: encodes a small mesh with a color
// attribute of every data type, with and without the normalized flag, and
// asserts that every output type matches Google's reference draco3d decoder.
//
//   node tools/verify-types.mjs
//
// Conversions that the reference rejects (out of range values) are skipped.

import { createRequire } from 'module';
import { decodeMesh, extractAttribute } from '../src/Decoder.js';

const require = createRequire(import.meta.url);
const draco3d = require('draco3d');

// name: [ draco3d name, array, values ]
const sources = {
  Int8: ['INT8', Int8Array, [-128, -127, -1, 0, 1, 127, 64, 5, -5, 3, 2, 100]],
  UInt8: ['UINT8', Uint8Array, [0, 1, 255, 254, 128, 127, 7, 8, 9, 200, 3, 60]],
  Int16: ['INT16', Int16Array, [-32768, -32767, -1, 0, 1, 32767, 300, -300, 5, 255, 256, 128]],
  UInt16: ['UINT16', Uint16Array, [0, 1, 65535, 65534, 32768, 255, 256, 128, 9, 300, 7, 40000]],
  Int32: ['INT32', Int32Array, [-5000000, -1, 0, 1, 5000000, 300, 70000, -70000, 9, 128, 255, 40000]],
  UInt32: ['UINT32', Uint32Array, [0, 1, 5000000, 16777215, 9, 255, 256, 70000, 128, 3, 2, 1]],
  Float: ['FLOAT32', Float32Array, [0, 1, 0.5, 0.25, 0.75, 0.1, 0.9, 0.3, 0.2, 0.6, 0.498, 0.502]],
};

const E = await draco3d.createEncoderModule({});
const D = await draco3d.createDecoderModule({});

function encode(name, method, speed, normalized) {
  const [type, ArrayType, values] = sources[name];
  const encoder = new E.Encoder();
  const builder = new E.MeshBuilder();
  const mesh = new E.Mesh();

  builder.AddFacesToMesh(mesh, 2, new Uint32Array([0, 1, 2, 2, 1, 3]));
  builder.AddFloatAttribute(mesh, E.POSITION, 4, 3, new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]));
  builder[`Add${name}Attribute`](mesh, E.COLOR, 4, 3, new ArrayType(values));
  encoder.SetEncodingMethod(method);
  encoder.SetSpeedOptions(speed, speed);

  const encoded = new E.DracoInt8Array();
  const length = encoder.EncodeMeshToDracoBuffer(mesh, encoded);
  const data = Uint8Array.from({ length }, (_, i) => encoded.GetValue(i));

  // The encoder can't set the normalized flag, so set it in the attribute
  // description: type, data type, number of components, flag.
  const matches = [];
  for (let i = 10; i < length - 3; i++) {
    if (data[i] === 2 && data[i + 1] === D[`DT_${type}`] && data[i + 2] === 3 && data[i + 3] === 0) matches.push(i);
  }
  if (length === 0 || matches.length !== 1) throw new Error(`${name}: could not prepare the test mesh`);
  data[matches[0] + 3] = normalized ? 1 : 0;

  return data;
}

let compared = 0;
let skipped = 0;
let failed = 0;

for (const name in sources) for (const method of [0, 1]) for (const speed of [0, 10]) for (const normalized of [false, true]) {
  const data = encode(name, method, speed, normalized);
  const decoder = new D.Decoder();
  const reference = new D.Mesh();
  if (!decoder.DecodeArrayToMesh(new Int8Array(data.buffer), data.length, reference).ok()) throw new Error(`${name}: the reference can't decode it`);
  const referenceAttribute = decoder.GetAttribute(reference, decoder.GetAttributeId(reference, D.COLOR));

  const mesh = decodeMesh(data);
  const attribute = mesh.attributes.find((a) => a.type === 2);

  for (const [type, OutputArray] of Object.values(sources)) {
    const size = reference.num_points() * 3 * OutputArray.BYTES_PER_ELEMENT;
    const ptr = D._malloc(size);
    const ok = decoder.GetAttributeDataArrayForAllPoints(reference, referenceAttribute, D[`DT_${type}`], size, ptr);
    const expected = new OutputArray(D.HEAPU8.buffer.slice(ptr, ptr + size));
    D._free(ptr);

    if (!ok) { skipped++; continue; }

    const actual = extractAttribute(attribute, mesh.numPoints, OutputArray);
    compared++;
    if (actual.length !== expected.length || actual.some((v, i) => v !== expected[i])) {
      failed++;
      console.log(`FAIL  ${name} -> ${type}, method ${method}, speed ${speed}, normalized ${normalized}`);
      console.log(`      expected ${expected.join(' ')}\n      actual   ${actual.join(' ')}`);
    }
  }
}

console.log(`type conversions: ${compared}, failed: ${failed}, rejected by the reference: ${skipped}`);
process.exit(failed > 0 ? 1 : 0);
