// The `parity` law (DESIGN §7.2): replays every native vector's trace through the wasm32
// `replay` export and requires byte-equal results.
//
//   node tools/parity.mjs SDK_DIR VECTORS.jsonl
//
// SDK_DIR is `hirsel sdk ts packages/crdt/tests --target wasm32-unknown-unknown --entry
// local/crdt_laws@1/replay/replay --entry local/crdt_laws@1/leaves/check -o SDK_DIR`;
// VECTORS.jsonl is the output of
// `hirsel run packages/crdt/tests --grant Stdout`.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [sdk, vectors] = process.argv.slice(2);
if (!sdk || !vectors) {
  console.error('usage: node tools/parity.mjs SDK_DIR VECTORS.jsonl');
  process.exit(2);
}
const { load } = await import(pathToFileURL(resolve(sdk, 'index.js')).href);
const { digest } = await import(pathToFileURL(resolve(sdk, 'artifact.js')).href);
const binding = await load(readFileSync(join(sdk, 'compute.wasm')), { digest });
const limits = { bytes: 1n << 32n, steps: 1n << 40n };
const unhex = s => Uint8Array.from(s.match(/../g) ?? [], b => parseInt(b, 16));
const hex = b => Buffer.from(b).toString('hex');

let checked = 0;
let failed = 0;
for (const line of readFileSync(vectors, 'utf8').split('\n')) {
  if (line.trim() === '') continue;
  const v = JSON.parse(line);
  if (v.replay === '') {
    console.error(`${v.law} seed ${v.seed}: the native replay refused its own trace`);
    failed++;
    continue;
  }
  const out = binding.call.modules.replay.entries.replay(unhex(v.trace), limits);
  if (out.tag !== 'Returned') {
    console.error(`${v.law} seed ${v.seed}: wasm32 ${out.tag} ${JSON.stringify(out, (_, x) => typeof x === 'bigint' ? String(x) : x)}`);
    failed++;
  } else if (hex(out.value) !== v.replay) {
    console.error(`${v.law} seed ${v.seed}: wasm32 replay differs from native (${out.value.length} vs ${v.replay.length / 2} bytes)`);
    failed++;
  }
  checked++;
}
if (checked === 0) {
  console.error('no vectors');
  process.exit(1);
}
console.log(`parity: ${checked - failed}/${checked} traces byte-equal`);
let leavesPassed = 0;
for (let seed = 0n; seed < 16n; seed++) {
  const out = binding.call.modules.leaves.entries.check(seed, limits);
  if (out.tag === 'Returned' && out.value === true) {
    leavesPassed++;
  } else {
    console.error(`leaves seed ${seed}: ${JSON.stringify(out, (_, x) => typeof x === 'bigint' ? String(x) : x)}`);
  }
}
console.log(`leaves: ${leavesPassed}/16 seeds read as the plain text`);
process.exit(failed === 0 && leavesPassed === 16 ? 0 : 1);
