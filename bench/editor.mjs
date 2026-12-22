// The kernel's Wasm build beside Loro's, in Chrome for Testing: size, start-up, edits, save and load.
//
//   node bench/editor.mjs SDK_DIR LORO_DIR TRACES_DIR CHROME_DIR [PAIRS] [TRACE...]
//
// SDK_DIR is `hirsel sdk ts bench/editor --target wasm32-unknown-unknown -o SDK_DIR`. LORO_DIR is
// `web/` of the unpacked loro-crdt package, whose digest is in bench/RESULTS.md. TRACES_DIR is
// `sequential_traces/` of josephg/editing-traces at 762fa6c. Each run is a new browser, in the
// order A B B A, and the page (bench/editor_page.mjs) checks every text against the trace's.
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { brotliCompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { serve, chrome } from './chrome.mjs';

const [sdk, loro, traces, chromeDir, pairs = '4', ...only] = process.argv.slice(2);
if (!chromeDir) {
  console.error('usage: node bench/editor.mjs SDK_DIR LORO_DIR TRACES_DIR CHROME_DIR [PAIRS] [TRACE...]');
  process.exit(2);
}
const ALL = ['automerge-paper', 'ascii_only/seph-blog1', 'ascii_only/rustcode', 'ascii_only/json-crdt-patch', 'sveltecomponent'];
const TRACES = only.length ? only.map(n => {
  const t = ALL.find(t => t.split('/').at(-1) === n);
  if (!t) throw new Error(`no trace ${n}`);
  return t;
}) : ALL;
const ARMS = ['hirsel', 'loro'];

// What a page downloads: the Wasm module and the JavaScript its entry imports.
function size(dir) {
  const files = readdirSync(dir, { recursive: true }).filter(f => ['.js', '.wasm'].includes(extname(f)) && statSync(join(dir, f)).isFile());
  const sum = (ext, z) => files.filter(f => extname(f) === ext).reduce((n, f) => n + z(readFileSync(join(dir, f))).length, 0);
  return ['.wasm', '.js'].flatMap(e => [x => x, x => gzipSync(x, { level: 9 }), brotliCompressSync].map(z => sum(e, z)));
}
console.log('| Bytes | Wasm | gzip | brotli | JavaScript | gzip | brotli |\n|---|---:|---:|---:|---:|---:|---:|');
for (const [arm, dir] of [['hirsel', sdk], ['loro', loro]]) console.log(`| ${arm} | ${size(dir).map(n => n.toLocaleString('en')).join(' | ')} |`);

const work = mkdtempSync(join(tmpdir(), 'crdt-editor-'));
for (const t of TRACES) {
  const j = JSON.parse(gunzipSync(readFileSync(join(traces, `${t}.json.gz`))));
  if ((j.startContent ?? '') !== '') throw new Error(`${t}: non-empty startContent`);
  const all = JSON.stringify(j);
  // Loro counts UTF-16 units here and the kernel scalars, so a trace must have one unit per scalar.
  if (/[\ud800-\udfff]|\\ud[89a-f]/i.test(all)) throw new Error(`${t}: a scalar outside the BMP`);
  writeFileSync(join(work, `${t.split('/').at(-1)}.json`), JSON.stringify({ txns: j.txns.map(x => x.patches), end: j.endContent }));
}

const site = await serve('editor_page.mjs', { hirsel: sdk, loro, traces: work }, () => {});
const browser = await chrome(chromeDir);
const run = async (arm, trace) => {
  const outcome = site.outcome();
  const end = await browser.visit(`${site.origin}/?arm=${arm}&trace=${trace}.json`);
  const r = await outcome;
  await end();
  if (r.error) throw new Error(`${arm} ${trace}: ${r.error}`);
  return r;
};
const median = xs => { const s = [...xs].sort((a, b) => a - b), n = s.length; return n % 2 ? s[n >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2; };
const show = x => x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x.toFixed(2);
console.log('\n| Trace | Measure | Hirsel | Loro | Hirsel / Loro |\n|---|---|---:|---:|---:|');
try {
  for (const t of TRACES) {
    const name = t.split('/').at(-1);
    const rows = [];
    for (let i = 0; i < Number(pairs); i++) {
      const row = {};
      for (const arm of i % 2 ? [...ARMS].reverse() : ARMS) row[arm] = await run(arm, name);
      rows.push(row);
    }
    for (const m of Object.keys(rows[0].hirsel)) {
      const ratios = rows.map(r => r.hirsel[m] / r.loro[m]);
      const [a, b] = ARMS.map(arm => show(median(rows.map(r => r[arm][m]))));
      console.log(`| ${name} | ${m} | ${a} | ${b} | ${median(ratios).toFixed(2)} [${Math.min(...ratios).toFixed(2)}–${Math.max(...ratios).toFixed(2)}] |`);
    }
  }
} finally {
  browser.close();
  site.close();
  rmSync(work, { recursive: true, force: true });
}
