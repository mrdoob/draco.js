// tools/function.js — rollup plugin that imports a module as a function.
//
//   import create from './Module.js?function';
//
// `create()` runs the module, with everything it imports, and returns its exports.
// The function doesn't refer to anything outside of it, so its source can be sent
// to a worker, while the main thread can still call it. The code ships only once.

import { rollup } from 'rollup';
import path from 'path';

const SUFFIX = '?function';

export function asFunction() {
  return {
    name: 'function',
    resolveId(source, importer) {
      if (source.endsWith(SUFFIX)) return path.resolve(path.dirname(importer), source);
    },
    async load(id) {
      if (!id.endsWith(SUFFIX)) return null;

      const bundle = await rollup({ input: id.slice(0, -SUFFIX.length) });
      const { output } = await bundle.generate({ format: 'es' });
      await bundle.close();
      for (const file of bundle.watchFiles) this.addWatchFile(file);

      const exports = /^export (\{[\w\s,]*\});\s*$/m;
      if (output.length !== 1 || !exports.test(output[0].code)) this.error(`can't wrap ${id}`);
      const code = output[0].code.replace(exports, 'return $1;').replace(/^(?=.)/gm, '\t');

      return `export default function createDecoder() {\n\n${code}\n}\n`;
    },
  };
}
