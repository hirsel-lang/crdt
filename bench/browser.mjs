// Runs bench/page.mjs in the host's Chrome for Testing and prints its JSON lines.
//
//   node bench/browser.mjs SDK_DIR DOCS_DIR CHROME_DIR [PROFILE_DIR] [--d-cap]
//
// SDK_DIR is `hirsel sdk ts bench --target wasm32-unknown-unknown --entry
// local/crdt_bench@1/calls/keystroke --entry local/crdt_bench@1/calls/remote`.
// DOCS_DIR holds
// the documents the native arm wrote; CHROME_DIR holds `chrome` and `chromedriver`. The page
// is served from 127.0.0.1 with COOP and COEP, so it is cross-origin isolated and
// `performance.now()` has its finest resolution.
import { spawn } from 'node:child_process';
import { readFileSync, mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve, dirname, extname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const [sdk, docs, chromeDir, ...options] = process.argv.slice(2);
const profileArg = options.find(x => x !== '--d-cap');
const capOnly = options.includes('--d-cap');
if (!sdk || !docs || !chromeDir) {
  console.error('usage: node bench/browser.mjs SDK_DIR DOCS_DIR CHROME_DIR [PROFILE_DIR] [--d-cap]');
  process.exit(2);
}
const here = dirname(fileURLToPath(import.meta.url));
const types = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.html': 'text/html' };
const page = '<!doctype html><meta charset="utf-8"><title>crdt spike</title><script type="module" src="/page.mjs"></script>';

let finish;
const finished = new Promise(r => { finish = r; });
const server = createServer((req, res) => {
  const headers = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cache-Control': 'no-store' };
  if (req.method === 'POST') {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      res.writeHead(204, headers).end();
      if (req.url === '/line') console.log(body);
      else if (req.url === '/done') finish(JSON.parse(body));
    });
    return;
  }
  const url = req.url.split('?')[0];
  let file;
  if (url === '/') file = null;
  else if (url === '/page.mjs') file = join(here, 'page.mjs');
  else if (url.startsWith('/sdk/')) file = join(resolve(sdk), url.slice(5));
  else if (url.startsWith('/docs/')) file = join(resolve(docs), url.slice(6));
  else { res.writeHead(404, headers).end(); return; }
  try {
    const body = file ? readFileSync(file) : page;
    res.writeHead(200, { ...headers, 'Content-Type': file ? types[extname(file)] ?? 'application/octet-stream' : 'text/html' }).end(body);
  } catch {
    res.writeHead(404, headers).end();
  }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}/${capOnly ? "?mode=d-cap" : ""}`;

const driverPort = 9515 + Math.floor(Math.random() * 1000);
const driver = spawn(join(chromeDir, 'chromedriver'), [`--port=${driverPort}`], { stdio: 'ignore' });
const wd = async (method, path, body) => {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${driverPort}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
      return await r.json();
    } catch (e) {
      if (i > 50) throw e;
      await new Promise(r => setTimeout(r, 100));
    }
  }
};
const profile = profileArg ?? mkdtempSync(join(tmpdir(), 'crdt-spike-chrome-'));
const session = await wd('POST', '/session', {
  capabilities: { alwaysMatch: { browserName: 'chrome', 'goog:chromeOptions': {
    binary: join(chromeDir, 'chrome'),
    args: ['--headless=new', `--user-data-dir=${profile}`, '--disable-gpu', '--no-first-run'],
  } } },
});
const id = session.value?.sessionId;
if (!id) { console.error(JSON.stringify(session)); driver.kill(); process.exit(1); }
await wd('POST', `/session/${id}/url`, { url: origin });
const result = await finished;
await wd('DELETE', `/session/${id}`);
driver.kill();
server.close();
if (result.error) { console.error(result.error); process.exit(1); }
