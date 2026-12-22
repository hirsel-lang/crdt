// One arm on one trace, for bench/editor.mjs: ?page=edit or ?page=open, &arm=NAME, &trace=NAME. The
// arm's code is fetched, compiled and used for the first time inside this page.
const ROUNDS = 9;
const KEYS = 2000;
const OPENS = 6;
const LIMITS = { bytes: 1n << 30n, steps: 1n << 50n };

const got = (o, what) => {
  if (o.tag !== 'Returned') throw new Error(`${what}: ${o.tag}`);
  return o.value;
};

// Every arm: `blank` and `load` open a document; `insert` and `erase` make one local edit;
// `sent` ends a transaction.
//
// The kernel's edits are the binding's encoded calls: a page writes the arguments into one frame and
// gets the operations as the bytes it sends to other sites.
async function hirsel(name) {
  const { load } = await import(`./${name}/index.js`);
  const binding = await load(await fetch(`./${name}/compute.wasm`));
  const open = binding.open.modules.doc.entries;
  const utf8 = new TextEncoder(), ops = new Uint8Array(1 << 20);
  const frame = new Uint8Array(1 << 20), word = new DataView(frame.buffer), text = frame.subarray(12);
  const edited = (n, what) => {
    if (typeof n !== 'number') throw new Error(`${what}: ${n.tag}`);
    if (ops[0] !== 1) throw new Error(`${what} was refused`);
  };
  const doc = m => {
    const step = m.rawInto.step.modules.doc.entries, view = m.view.modules.doc.entries;
    return {
      insert: (at, s) => {
        const { read, written } = utf8.encodeInto(s, text);
        if (read !== s.length) throw new Error('an insert is longer than the frame');
        word.setBigUint64(0, BigInt(at), true);
        word.setUint32(8, written, true);
        edited(step.insert(ops, frame.subarray(0, 12 + written), LIMITS), 'insert');
      },
      erase: (at, n) => {
        word.setBigUint64(0, BigInt(at), true);
        word.setBigUint64(8, BigInt(n), true);
        edited(step.erase(ops, frame.subarray(0, 16), LIMITS), 'erase');
      },
      sent: () => {},
      read: () => got(view.read(LIMITS), 'read'),
      save: () => got(view.saved(LIMITS), 'save'),
      close: () => m.close(),
    };
  };
  // A site must be new to the text, and the saves hold the edit page's.
  let site = q.get('page') === 'open' ? 1000 : 1;
  return {
    blank: () => doc(got(open.blank(site++, LIMITS), 'blank')),
    load: saved => {
      const r = got(open.restore(saved, site++, LIMITS), 'restore');
      if (r.tag !== 'Ok') throw new Error('restore was refused');
      return doc(r.value);
    },
  };
}

async function loro() {
  const { default: init, LoroDoc } = await import('./loro/index.js');
  await init();
  const doc = d => {
    const t = d.getText('text');
    return {
      insert: (at, s) => t.insert(at, s),
      erase: (at, n) => t.delete(at, n),
      sent: () => d.commit(),
      read: () => t.toString(),
      save: () => d.export({ mode: 'shallow-snapshot', frontiers: d.frontiers() }),
      close: () => d.free(),
    };
  };
  return {
    blank: () => doc(new LoroDoc()),
    load: saved => { const d = new LoroDoc(); d.import(saved); return doc(d); },
  };
}

const median = xs => xs.sort((a, b) => a - b)[xs.length >> 1];
// Between rounds, a turn of the event loop for what the arm does in the background.
const turn = () => new Promise(r => setTimeout(r, 5));

const q = new URL(location.href).searchParams;
const code = () => q.get('arm') === 'loro' ? loro() : hirsel(q.get('arm'));
const trace = async () => (await fetch(`./traces/${q.get('trace')}.json`)).json();

async function edit() {
  const t0 = performance.now();
  const arm = await code();
  const first = arm.blank();
  first.insert(0, 'x');
  first.sent();
  if (first.read() !== 'x') throw new Error('the first edit is lost');
  const start = performance.now() - t0;
  first.close();

  const { txns, end } = await trace();
  await turn();
  const d = arm.blank();
  const e0 = performance.now();
  for (const patches of txns) {
    for (const [at, del, ins] of patches) {
      if (del > 0) d.erase(at, del);
      if (ins !== '') d.insert(at, ins);
    }
    d.sent();
  }
  const edits = performance.now() - e0;
  if (d.read() !== end) throw new Error('the text after the edits is wrong');

  const saved = d.save();
  const middle = end.length >> 1;
  const times = { load: [], read: [], edit: [], save: [] };
  for (let i = 0; i < ROUNDS; i++) {
    await turn();
    const a = performance.now();
    const x = arm.load(saved);
    const b = performance.now();
    const text = x.read();
    const c = performance.now();
    if (text !== end) throw new Error('the loaded text is wrong');
    x.close();
    await turn();
    const e = performance.now();
    const y = arm.load(saved);
    y.insert(middle, 'x');
    y.sent();
    const f = performance.now();
    y.close();
    // Loro keeps the bytes of a text that did not change.
    d.insert(middle, 'x');
    d.sent();
    const g = performance.now();
    d.save();
    const h = performance.now();
    times.load.push(b - a);
    times.read.push(c - a);
    times.edit.push(f - e);
    times.save.push(h - g);
  }

  // One key at a time, all over the text.
  let s = 0x5A2;
  const k0 = performance.now();
  for (let i = 0; i < KEYS; i++) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    d.insert(s % end.length, 'x');
    d.sent();
  }
  const keys = performance.now() - k0;
  return {
    start_ms: start,
    edits_ms: edits,
    key_us: keys * 1000 / KEYS,
    save_ms: median(times.save),
    load_ms: median(times.load),
    load_read_ms: median(times.read),
    load_edit_ms: median(times.edit),
    saved_bytes: saved.length,
    saved: btoa(Array.from(saved, b => String.fromCharCode(b)).join('')),
  };
}

// The first loads of a page that has run nothing else.
async function open() {
  const t0 = performance.now();
  const arm = await code();
  const saved = new Uint8Array(await (await fetch(`./traces/${q.get('trace')}.${q.get('arm')}`)).arrayBuffer());
  const row = {}, texts = [];
  for (let i = 1; i <= OPENS; i++) {
    const a = performance.now();
    const x = arm.load(saved);
    const b = performance.now();
    const text = x.read();
    const c = performance.now();
    x.insert(text.length >> 1, 'x');
    x.sent();
    const e = performance.now();
    texts.push(text);
    x.close();
    if (i === 1) row.open_ms = c - t0;
    row[`load${i}_ms`] = b - a;
    row[`load${i}_edit_ms`] = e - a;
    await turn();
  }
  const { end } = await trace();
  if (texts.some(t => t !== end)) throw new Error('a loaded text is wrong');
  return row;
}

const done = body => fetch('/done', { method: 'POST', body: JSON.stringify(body) });
try {
  await done(await { edit, open }[q.get('page')]());
} catch (err) {
  await done({ error: String(err && err.stack || err) });
}
