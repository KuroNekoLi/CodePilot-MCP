'use strict';
// Adapter only: no networking, no package installation, no source parsing.
const fs = require('node:fs');
globalThis.kitInput = fs.readFileSync(0, 'utf8');
require('./engine.compiled.js');
if (typeof globalThis.kitOutput !== 'string') {
  process.stderr.write('kitEngineNoOutput\n');
  process.exitCode = 2;
} else {
  process.stdout.write(globalThis.kitOutput);
}
