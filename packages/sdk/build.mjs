// Builds dist/yeshie-sdk.js (a <script> tag, global `Yeshie`) and dist/yeshie-sdk.esm.js.
import { build } from 'esbuild';
const common = { entryPoints: ['src/index.ts'], bundle: true, target: 'es2020', sourcemap: true, logLevel: 'info',
  // Page helpers are serialised by the extension, so keep their names and source text readable.
  keepNames: false, minifyIdentifiers: false };
await build({ ...common, format: 'iife', globalName: 'Yeshie', outfile: 'dist/yeshie-sdk.js' });
await build({ ...common, format: 'esm', outfile: 'dist/yeshie-sdk.esm.js' });
