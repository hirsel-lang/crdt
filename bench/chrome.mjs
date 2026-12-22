// A cross-origin isolated page on 127.0.0.1 and a headless Chrome for Testing to open it, for
// browser.mjs and editor.mjs.
import { spawn } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve, dirname, extname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
// The page and the libraries it measures can reach this server and nothing else.
const POLICY = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; webrtc 'block'";
const types = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm', '.html': 'text/html' };

// Serves `script` of this directory as the page, and `mounts`: a map from a first path segment to
// a directory. The page posts result lines to /line, given to `line`, then its outcome to /done.
export async function serve(script, mounts, line) {
  const page = `<!doctype html><meta charset="utf-8"><title>crdt</title><script type="module" src="/${script}"></script>`;
  let finish;
  const server = createServer((req, res) => {
    const headers = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cache-Control': 'no-store', 'Content-Security-Policy': POLICY };
    if (req.method === 'POST') {
      let body = '';
      req.on('data', d => { body += d; });
      req.on('end', () => {
        res.writeHead(204, headers).end();
        if (req.url === '/line') line(body);
        else if (req.url === '/done') finish(JSON.parse(body));
      });
      return;
    }
    const [, first, ...rest] = req.url.split('?')[0].split('/');
    let file;
    if (first === '') file = null;
    else if (first === script) file = join(here, script);
    else if (Object.hasOwn(mounts, first)) file = join(resolve(mounts[first]), ...rest);
    else { res.writeHead(404, headers).end(); return; }
    try {
      const body = file ? readFileSync(file) : page;
      res.writeHead(200, { ...headers, 'Content-Type': file ? types[extname(file)] ?? 'application/octet-stream' : 'text/html' }).end(body);
    } catch {
      res.writeHead(404, headers).end();
    }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => server.close(),
    // The outcome of the next page to finish.
    outcome: () => new Promise(r => { finish = r; }),
  };
}

// `visit(url)` opens a page in a new browser with a profile of its own, or in `profile`, and
// returns what ends that browser.
export async function chrome(dir, profile) {
  const port = 9515 + Math.floor(Math.random() * 1000);
  const driver = spawn(join(dir, 'chromedriver'), [`--port=${port}`], { stdio: 'ignore' });
  const wd = async (method, path, body) => {
    for (let i = 0; ; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
        return await r.json();
      } catch (e) {
        if (i > 50) throw e;
        await new Promise(r => setTimeout(r, 100));
      }
    }
  };
  return {
    close: () => driver.kill(),
    visit: async url => {
      const own = profile ?? mkdtempSync(join(tmpdir(), 'crdt-chrome-'));
      const session = await wd('POST', '/session', {
        capabilities: { alwaysMatch: { browserName: 'chrome', 'goog:chromeOptions': {
          binary: join(dir, 'chrome'),
          args: ['--headless=new', `--user-data-dir=${own}`, '--disable-gpu', '--no-first-run'],
        } } },
      });
      const id = session.value?.sessionId;
      if (!id) { driver.kill(); throw new Error(JSON.stringify(session)); }
      await wd('POST', `/session/${id}/url`, { url });
      return async () => {
        await wd('DELETE', `/session/${id}`);
        if (!profile) rmSync(own, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      };
    },
  };
}
