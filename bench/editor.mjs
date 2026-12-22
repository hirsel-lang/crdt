// The kernel's Wasm build beside Loro's, in Chrome for Testing: size, start-up, edits, save and load.
//
//   node bench/editor.mjs SDK_DIR[,SDK_DIR...] LORO_DIR TRACES_DIR CHROME_DIR [ROUNDS] [OPENS] [TRACE...]
//
// SDK_DIR is `hirsel sdk ts bench/editor --target wasm32-unknown-unknown -o SDK_DIR`. Every other
// build is compared with the first. LORO_DIR is `web/` of the unpacked loro-crdt package, whose
// digest is in bench/RESULTS.md. TRACES_DIR is `sequential_traces/` of josephg/editing-traces at
// 762fa6c. Each run is a new browser, every second round reverses the one before it, and the page
// (bench/editor_page.mjs) checks every text against the trace's. A trace's ROUNDS runs edit, save and
// load; its OPENS runs then only load what those saved, so their first load is the first call the page
// makes. The figures of each run go to stderr as JSON lines. Naming traces leaves the sizes out.
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { brotliCompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { serve, chrome } from './chrome.mjs';

const [sdk, loro, traces, chromeDir, rounds = '4', opens = '12', ...only] = process.argv.slice(2);
if (!chromeDir) {
  console.error('usage: node bench/editor.mjs SDK_DIR[,SDK_DIR...] LORO_DIR TRACES_DIR CHROME_DIR [ROUNDS] [OPENS] [TRACE...]');
  process.exit(2);
}
const ALL = ['automerge-paper', 'ascii_only/seph-blog1', 'ascii_only/rustcode', 'ascii_only/json-crdt-patch', 'sveltecomponent'];
const TRACES = only.length ? only.map(n => {
  const t = ALL.find(t => t.split('/').at(-1) === n);
  if (!t) throw new Error(`no trace ${n}`);
  return t;
}) : ALL;
const sdks = Object.fromEntries(sdk.split(',').map((dir, i) => [`hirsel${i || ''}`, dir]));
const DIRS = { ...sdks, loro }, ARMS = Object.keys(DIRS);

// What a page downloads: the Wasm module and the JavaScript its entry imports.
function size(dir) {
  const files = readdirSync(dir, { recursive: true }).filter(f => ['.js', '.wasm'].includes(extname(f)) && statSync(join(dir, f)).isFile());
  const sum = (ext, z) => files.filter(f => extname(f) === ext).reduce((n, f) => n + z(readFileSync(join(dir, f))).length, 0);
  return ['.wasm', '.js'].flatMap(e => [x => x, x => gzipSync(x, { level: 9 }), brotliCompressSync].map(z => sum(e, z)));
}
if (!only.length) console.log('| Bytes | Wasm | gzip | brotli | JavaScript | gzip | brotli |\n|---|---:|---:|---:|---:|---:|---:|');
if (!only.length) for (const [arm, dir] of Object.entries(DIRS)) console.log(`| ${arm} | ${size(dir).map(n => n.toLocaleString('en')).join(' | ')} |`);

const work = mkdtempSync(join(tmpdir(), 'crdt-editor-'));
for (const t of TRACES) {
  const j = JSON.parse(gunzipSync(readFileSync(join(traces, `${t}.json.gz`))));
  if ((j.startContent ?? '') !== '') throw new Error(`${t}: non-empty startContent`);
  const all = JSON.stringify(j);
  // Loro counts UTF-16 units here and the kernel scalars, so a trace must have one unit per scalar.
  if (/[\ud800-\udfff]|\\ud[89a-f]/i.test(all)) throw new Error(`${t}: a scalar outside the BMP`);
  writeFileSync(join(work, `${t.split('/').at(-1)}.json`), JSON.stringify({ txns: j.txns.map(x => x.patches), end: j.endContent }));
}

const site = await serve('editor_page.mjs', { ...DIRS, traces: work }, () => {});
const browser = await chrome(chromeDir);
const run = async (page, arm, trace, i) => {
  const outcome = site.outcome();
  const end = await browser.visit(`${site.origin}/?page=${page}&arm=${arm}&trace=${trace}`);
  const { error, saved, ...row } = await outcome;
  await end();
  if (error) throw new Error(`${arm} ${trace}: ${error}`);
  if (saved) writeFileSync(join(work, `${trace}.${arm}`), Buffer.from(saved, 'base64'));
  console.error(JSON.stringify({ page, trace, arm, i, ...row }));
  return row;
};
// The median and its 95% interval by the sign test, which for fewer than 6 values is their range.
const middle = xs => {
  const s = [...xs].sort((a, b) => a - b), n = s.length;
  const k = n < 6 ? 0 : Math.max(0, Math.floor(n / 2 - 0.98 * Math.sqrt(n)));
  return [n % 2 ? s[n >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2, s[k], s[n - 1 - k]];
};
const show = x => x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x.toFixed(2);
const others = ARMS.slice(1);
console.log(`\n| Trace | Measure | ${ARMS.join(' | ')} | ${others.map(a => `hirsel / ${a}`).join(' | ')} |\n|---|---|${'---:|'.repeat(ARMS.length + others.length)}`);
try {
  for (const t of TRACES) {
    const name = t.split('/').at(-1);
    for (const [page, n] of [['edit', rounds], ['open', opens]]) {
      const rows = [];
      for (let i = 0; i < Number(n); i++) {
        const row = {}, from = (i >> 1) % ARMS.length;
        const order = [...ARMS.slice(from), ...ARMS.slice(0, from)];
        for (const arm of i % 2 ? order.reverse() : order) row[arm] = await run(page, arm, name, i);
        rows.push(row);
      }
      for (const m of Object.keys(rows[0]?.hirsel ?? {})) {
        const times = ARMS.map(arm => show(middle(rows.map(r => r[arm][m]))[0]));
        const ratios = others.map(arm => middle(rows.map(r => r.hirsel[m] / r[arm][m])).map(x => x.toFixed(2)));
        console.log(`| ${name} | ${m} | ${times.join(' | ')} | ${ratios.map(([x, lo, hi]) => `${x} [${lo}–${hi}]`).join(' | ')} |`);
      }
    }
  }
} finally {
  browser.close();
  site.close();
  rmSync(work, { recursive: true, force: true });
}
