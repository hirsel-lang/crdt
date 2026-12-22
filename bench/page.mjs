// The browser arm of the §6.2 spike, run by bench/browser.mjs in Chrome for Testing.
//
// Calls go through the generated binding's `rawInto`. Each replica lives at the start of
// its own buffer: a call's tuple is the encoded `Text` with the other arguments written
// after it in place, and the call writes its result back over the same buffer. `Stroke`
// and `Remote` start with the new `Text`, so the next call needs no JavaScript copy. The
// copies left are the binding's: the tuple into guest memory, the result out of it.
//
// Two times per sample:
//   whole call  writing the arguments after the `Text`, plus `rawInto`;
//   in-guest    `hc_run`, which decodes the tuple, runs the call and encodes the result.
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

// A plain saved text behind its u32 length.
function textLen(b, at) {
  return 4 + new DataView(b.buffer, b.byteOffset).getUint32(at, true);
}

// `Edit.Inserted(at: u64, at16: u64, text: String)`: tag, two u64, u32 length and UTF-8.
function editLen(b, at) {
  const v = new DataView(b.buffer, b.byteOffset);
  if (v.getUint32(at, true) !== 0) throw new Error('keystroke edit is not Inserted');
  return 4 + 16 + 4 + v.getUint32(at + 20, true);
}

// A replica: a buffer whose prefix is the encoded `Text`.
function replica(textBytes) {
  const buf = new Uint8Array(textBytes.length * 2 + 4096);
  buf.set(textBytes);
  return { buf, len: textBytes.length, view: new DataView(buf.buffer) };
}
function reset(r, textBytes) { r.buf.set(textBytes); r.len = textBytes.length; }

function check(out, what) {
  if (typeof out !== 'number') throw new Error(`${what}: ${JSON.stringify(out, (_, x) => typeof x === 'bigint' ? String(x) : x)}`);
  return out;
}

const enc = new TextEncoder();
// keystroke(saved: Bytes, site: u32, counter: u32, at: u64, ch: String) -> Stroke{text, edit, op}
function keystroke(b, r, site, counter, at, ch) {
  const t0 = performance.now();
  let p = r.len;
  r.view.setUint32(p, site, true); p += 4;
  r.view.setUint32(p, counter, true); p += 4;
  r.view.setBigUint64(p, BigInt(at), true); p += 8;
  r.view.setUint32(p, ch.length, true); p += 4;
  r.buf.set(ch, p); p += ch.length;
  const n = check(b.rawInto.modules.calls.entries.keystroke(r.buf, r.buf.subarray(0, p), LIMITS), 'keystroke');
  const whole = performance.now() - t0;
  const guest = guestMs;
  r.len = textLen(r.buf, 0);
  const opAt = r.len + editLen(r.buf, r.len);
  return { whole, guest, op: r.buf.slice(opAt, n) };
}
// remote(saved: Bytes, op) -> Remote{text, edits}
function remote(b, r, op) {
  const t0 = performance.now();
  r.buf.set(op, r.len);
  check(b.rawInto.modules.calls.entries.remote(r.buf, r.buf.subarray(0, r.len + op.length), LIMITS), 'remote');
  const whole = performance.now() - t0;
  const guest = guestMs;
  r.len = textLen(r.buf, 0);
  return { whole, guest };
}

// Live scalars of a replica's bytes: the u32 length, then the saved `Text`.
function scalars(b, bytes) {
  const o = b.call.modules.calls.entries.length(bytes.subarray(4), LIMITS);
  if (o.tag !== 'Returned') throw new Error(`length: ${o.tag}`);
  return Number(o.value);
}

function split(all) {
  const out = [];
  for (let at = 0; at < all.length;) { const n = textLen(all, at); out.push(all.subarray(at, at + n)); at += n; }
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
async function measure(b, doc, bases, ch, next, typingBases = bases, cap) {
  let peak = 0;
  const withinCap = r => {
    if (cap === undefined) return;
    if (r.len > cap) throw new Error(`${doc} exceeded ${cap} encoded bytes: ${r.len}`);
    peak = Math.max(peak, r.len);
  };
  const big = Math.max(...bases.map(x => x.length));
  const work = replica(new Uint8Array(big)), other = replica(new Uint8Array(big));
  const len = bases.map(x => scalars(b, x));
  let counter = 0;
  const pickRandom = () => { const k = next(bases.length); return [k, next(len[k] + 1)]; };
  await cell(doc, 'keystroke', 'random', () => {
    const [k, at] = pickRandom();
    reset(work, bases[k]);
    const t = keystroke(b, work, LOCAL, counter++, at, ch);
    withinCap(work);
    return t;
  });
  await cell(doc, 'apply', 'random', () => {
    const [k, at] = pickRandom();
    reset(other, bases[k]);
    const { op } = keystroke(b, other, REMOTE, counter++, at, ch);
    reset(work, bases[k]);
    const t = remote(b, work, op);
    withinCap(work);
    return t;
  });
  for (const call of ['keystroke', 'apply']) {
    const mine = typingBases.map(replica), theirs = typingBases.map(replica);
    const cursor = typingBases.map(x => next(scalars(b, x) + 1));
    const counters = typingBases.map(() => 0);
    await cell(doc, call, 'typing', () => {
      const k = next(bases.length);
      const at = cursor[k]++;
      let t;
      if (call === 'keystroke') {
        t = keystroke(b, mine[k], LOCAL, counters[k]++, at, ch);
      } else {
        const { op } = keystroke(b, theirs[k], REMOTE, counters[k]++, at, ch);
        t = remote(b, mine[k], op);
      }
      withinCap(mine[k]);
      return t;
    });
  }
  if (cap !== undefined) await log({ kind: 'capacity', doc, base_bytes: big, peak_bytes: peak, cap_bytes: cap });
}

// The smallest `bytes` budget under which one keystroke on `base` returns: the guest's peak
// logical heap for that call, found by bisection.
function heapPeak(b, base, at, ch) {
  const r = replica(base);
  const attempt = bytes => {
    reset(r, base);
    let p = r.len;
    r.view.setUint32(p, LOCAL, true); r.view.setUint32(p + 4, 0, true); r.view.setBigUint64(p + 8, BigInt(at), true);
    r.view.setUint32(p + 16, ch.length, true); r.buf.set(ch, p + 20); p += 20 + ch.length;
    return typeof b.rawInto.modules.calls.entries.keystroke(r.buf, r.buf.subarray(0, p), { bytes: BigInt(bytes), steps: LIMITS.steps }) === 'number';
  };
  let lo = 0, hi = 1 << 30;
  if (!attempt(hi)) throw new Error('keystroke fails at 1 GiB');
  while (hi - lo > 4096) { const mid = Math.floor((lo + hi) / 2); if (attempt(mid)) hi = mid; else lo = mid; }
  return hi;
}

try {
  const { load } = await import('./sdk/index.js');
  const b = await load(await fetch('./sdk/compute.wasm'));
  const get = async name => new Uint8Array(await (await fetch(`./docs/${name}`)).arrayBuffer());
  await log({ kind: 'env', userAgent: navigator.userAgent, crossOriginIsolated, hardwareConcurrency: navigator.hardwareConcurrency });
  const next = rng(0x5A2);
  const x = enc.encode('x');
  if (wanted('D-blocks')) {
    await measure(b, 'D-blocks', split(await get('blocks.bin')), x, next);
  }
  for (const [doc, ch] of [['D-cap-ascii', x], ['D-cap-wide', enc.encode('é')]]) {
    if (!wanted(doc)) continue;
    const base = await get(`${doc}.bin`);
    const typing = await get(`${doc}-typing.bin`);
    if (base.length > D_CAP || typing.length >= base.length) {
      throw new Error(`${doc} fixture sizes are wrong: ${base.length}, ${typing.length}`);
    }
    await measure(b, doc, [base], ch, next, [typing], D_CAP);
    const at = next(scalars(b, base) + 1);
    await log({ kind: 'heap', doc, call: 'keystroke', at, peak_bytes: heapPeak(b, base, at, ch), encoded_bytes: base.length });
  }
  await post('/done', {});
} catch (err) {
  await post('/done', { error: String(err && err.stack || err) });
}
