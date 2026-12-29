// The browser arm of the §6.2 spike, run by bench/browser.mjs in Chrome for Testing.
//
// The whole call includes the generated binding's argument and result codecs.
// The guest time covers hc_run, including the guest's decoding and encoding.
// `hc_run` is timed by wrapping what makes an instance, so the generated binding is used
// unchanged.
const query = new URL(location.href).searchParams;
const SAMPLES = Number(query.get('samples') ?? 10000);
const wanted = doc => !query.has('doc') || query.get('doc') === doc;
const D_CAP = 320 * 1024;
const LIMITS = { bytes: 1n << 31n, steps: 1n << 44n };
const LOCAL = 100, REMOTE = 101;

let guestMs = 0;
const RealInstance = WebAssembly.Instance, instantiate = WebAssembly.instantiate;
function timed({ exports }) {
  const wrapped = Object.create(null);
  for (const k of Object.keys(exports)) wrapped[k] = exports[k];
  wrapped.hc_run = (...a) => {
    const t0 = performance.now();
    try { return exports.hc_run(...a); } finally { guestMs = performance.now() - t0; }
  };
  return { exports: wrapped };
}
WebAssembly.Instance = function (module, imports) { return timed(new RealInstance(module, imports)); };
WebAssembly.instantiate = async (module, imports) => timed(await instantiate(module, imports));

const post = (path, body) => fetch(path, { method: 'POST', body: JSON.stringify(body) });
const log = line => post('/line', line);

function returned(out, what) {
  if (out.tag !== 'Returned') throw new Error(`${what}: ${JSON.stringify(out, (_, x) => typeof x === 'bigint' ? String(x) : x)}`);
  return out.value;
}

function keystroke(calls, saved, site, counter, at, ch) {
  const t0 = performance.now();
  const stroke = returned(calls.keystroke(saved, site, counter, BigInt(at), ch, LIMITS), 'keystroke');
  const whole = performance.now() - t0;
  if (stroke.edit.tag !== 'Inserted') throw new Error('keystroke edit is not Inserted');
  return { whole, guest: guestMs, text: stroke.text, op: stroke.op };
}

function remote(calls, saved, op) {
  const t0 = performance.now();
  const result = returned(calls.remote(saved, op, LIMITS), 'remote');
  return { whole: performance.now() - t0, guest: guestMs, text: result.text };
}

function scalars(calls, saved) {
  return Number(returned(calls.length(saved, LIMITS), 'length'));
}

// The native fixtures concatenate length-prefixed saves. Keep their prefix in the capacity charge.
const encodedSize = saved => saved.length + 4;
function split(all) {
  const out = [];
  const view = new DataView(all.buffer, all.byteOffset, all.byteLength);
  for (let at = 0; at < all.length;) {
    const end = at + 4 + view.getUint32(at, true);
    if (end > all.length) throw new Error('truncated block fixture');
    out.push(all.subarray(at + 4, end));
    at = end;
  }
  return out;
}

// A seeded generator, so the browser arm's indexes are reproducible.
function rng(seed) {
  let s = BigInt(seed) | 1n;
  return n => { s ^= s << 13n; s &= (1n << 64n) - 1n; s ^= s >> 7n; s ^= s << 17n; s &= (1n << 64n) - 1n; return Number(s % BigInt(n)); };
}

function summary(xs) {
  const s = Float64Array.from(xs).sort();
  const n = s.length;
  return { n, median_ms: s[n >> 1], p99_ms: s[Math.ceil(n * 0.99) - 1], max_ms: s[n - 1] };
}

async function cell(doc, call, pos, run) {
  const whole = [], guest = [];
  for (let i = 0; i < SAMPLES; i++) { const t = run(i); whole.push(t.whole); guest.push(t.guest); }
  await log({ kind: 'cell', arm: 'browser', doc, call, pos, whole: summary(whole), guest: summary(guest) });
}

// One document, four cells. `pick(i)` gives the base `Text` of sample i (a random block for
// D-blocks); typing cells keep one replica (one per block for D-blocks) and a cursor in it.
async function measure(calls, doc, bases, ch, next, typingBases = bases, cap) {
  let peak = 0;
  const withinCap = text => {
    if (cap === undefined) return;
    const size = encodedSize(text);
    if (size > cap) throw new Error(`${doc} exceeded ${cap} encoded bytes: ${size}`);
    peak = Math.max(peak, size);
  };
  const big = Math.max(...bases.map(encodedSize));
  const len = bases.map(x => scalars(calls, x));
  let counter = 0;
  const pickRandom = () => { const k = next(bases.length); return [k, next(len[k] + 1)]; };
  await cell(doc, 'keystroke', 'random', () => {
    const [k, at] = pickRandom();
    const t = keystroke(calls, bases[k], LOCAL, counter++, at, ch);
    withinCap(t.text);
    return t;
  });
  await cell(doc, 'apply', 'random', () => {
    const [k, at] = pickRandom();
    const { op } = keystroke(calls, bases[k], REMOTE, counter++, at, ch);
    const t = remote(calls, bases[k], op);
    withinCap(t.text);
    return t;
  });
  for (const call of ['keystroke', 'apply']) {
    const mine = typingBases.slice(), theirs = typingBases.slice();
    const cursor = typingBases.map(x => next(scalars(calls, x) + 1));
    const counters = typingBases.map(() => 0);
    await cell(doc, call, 'typing', () => {
      const k = next(bases.length);
      const at = cursor[k]++;
      let t;
      if (call === 'keystroke') {
        t = keystroke(calls, mine[k], LOCAL, counters[k]++, at, ch);
      } else {
        const stroke = keystroke(calls, theirs[k], REMOTE, counters[k]++, at, ch);
        theirs[k] = stroke.text;
        t = remote(calls, mine[k], stroke.op);
      }
      mine[k] = t.text;
      withinCap(t.text);
      return t;
    });
  }
  if (cap !== undefined) await log({ kind: 'capacity', doc, base_bytes: big, peak_bytes: peak, cap_bytes: cap });
}

// The smallest `bytes` budget under which one keystroke on `base` returns: the guest's peak
// logical heap for that call, found by bisection.
function heapPeak(calls, base, at, ch) {
  const attempt = bytes => calls.keystroke(base, LOCAL, 0, BigInt(at), ch,
    { bytes: BigInt(bytes), steps: LIMITS.steps }).tag === 'Returned';
  let lo = 0, hi = 1 << 30;
  if (!attempt(hi)) throw new Error('keystroke fails at 1 GiB');
  while (hi - lo > 4096) { const mid = Math.floor((lo + hi) / 2); if (attempt(mid)) hi = mid; else lo = mid; }
  return hi;
}

try {
  const { load } = await import('./sdk/index.js');
  const { digest } = await import('./sdk/artifact.js');
  const { values } = await import('./sdk/codec.js');
  const binding = await load(await fetch('./sdk/compute.wasm'), { digest });
  const calls = binding.call.modules.calls.entries;
  const get = async name => new Uint8Array(await (await fetch(`./docs/${name}`)).arrayBuffer());
  await log({ kind: 'env', userAgent: navigator.userAgent, crossOriginIsolated, hardwareConcurrency: navigator.hardwareConcurrency });
  const next = rng(0x5A2);
  if (wanted('D-blocks')) {
    await measure(calls, 'D-blocks', split(await get('blocks.bin')), 'x', next);
  }
  for (const [doc, ch] of [['D-cap-ascii', 'x'], ['D-cap-wide', 'é']]) {
    if (!wanted(doc)) continue;
    const base = values.bytes.decode(await get(`${doc}.bin`));
    const typing = values.bytes.decode(await get(`${doc}-typing.bin`));
    if (encodedSize(base) > D_CAP || typing.length >= base.length) {
      throw new Error(`${doc} fixture sizes are wrong: ${base.length}, ${typing.length}`);
    }
    await measure(calls, doc, [base], ch, next, [typing], D_CAP);
    const at = next(scalars(calls, base) + 1);
    await log({ kind: 'heap', doc, call: 'keystroke', at, peak_bytes: heapPeak(calls, base, at, ch), encoded_bytes: encodedSize(base) });
  }
  await post('/done', {});
} catch (err) {
  await post('/done', { error: String(err && err.stack || err) });
}
