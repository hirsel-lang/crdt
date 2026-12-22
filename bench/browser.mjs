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
import { serve, chrome } from './chrome.mjs';

const [sdk, docs, chromeDir, ...options] = process.argv.slice(2);
const profile = options.find(x => x !== '--d-cap');
const capOnly = options.includes('--d-cap');
if (!sdk || !docs || !chromeDir) {
  console.error('usage: node bench/browser.mjs SDK_DIR DOCS_DIR CHROME_DIR [PROFILE_DIR] [--d-cap]');
  process.exit(2);
}
const site = await serve('page.mjs', { sdk, docs }, line => console.log(line));
const browser = await chrome(chromeDir, profile);
const finished = site.outcome();
const end = await browser.visit(`${site.origin}/${capOnly ? '?mode=d-cap' : ''}`);
const result = await finished;
await end();
browser.close();
site.close();
if (result.error) { console.error(result.error); process.exit(1); }
