import { readFileSync } from 'node:fs';
import { hrtime } from 'node:process';

const [arm, path] = process.argv.slice(2);
const now = hrtime.bigint;
const unhex = s => s === '-' ? '' : Buffer.from(s, 'hex').toString('utf8');

function input() {
  const txns = [];
  let agents, count, end;
  for (const line of readFileSync(path, 'utf8').trimEnd().split('\n')) {
    const [tag, a, b, c] = line.split(' ');
    switch (tag) {
      case 'trace':
        agents = Number(b);
        count = Number(c);
        break;
      case 'txn':
        txns.push({ site: Number(a), need: b === '-' ? [] : b.split(',').map(Number), patches: [] });
        break;
      case 'p':
        txns.at(-1).patches.push([Number(a), Number(b), unhex(c)]);
        break;
      case 'end':
        end = unhex(a);
        break;
      default:
        throw Error('bad plan');
    }
  }
  if (end === undefined || count !== txns.length) throw Error('incomplete plan');
  return { agents, txns, end };
}

async function bindings() {
  if (arm === 'yrs') {
    const Y = await import('ywasm');
    return {
      create(id) {
        const doc = new Y.YDoc({ clientID: id });
        return { doc, text: doc.getText('text') };
      },
      merge({ doc }, updates) {
        for (const bytes of updates) Y.applyUpdate(doc, bytes);
      },
      edit({ doc, text }, patches, log) {
        const txn = doc.beginTransaction();
        for (const [pos, del, ins] of patches) {
          if (del) text.delete(pos, del, txn);
          if (ins) text.insert(pos, ins, undefined, txn);
        }
        const update = log && txn.encodeUpdate();
        txn.free();
        return update;
      },
      save: ({ doc }) => Y.encodeStateAsUpdateV2(doc),
      load(bytes) {
        const doc = new Y.YDoc({ clientID: 100 });
        Y.applyUpdateV2(doc, bytes);
        return { doc, text: doc.getText('text') };
      },
      text: ({ text }) => text.toString(),
    };
  }
  if (arm === 'loro') {
    const { LoroDoc } = await import('loro-crdt');
    return {
      create(id) {
        const doc = new LoroDoc();
        doc.setPeerId(id);
        return { doc, text: doc.getText('text') };
      },
      merge: ({ doc }, updates) => doc.importBatch(updates),
      edit({ doc, text }, patches, log) {
        const from = log && doc.oplogVersion();
        for (const [pos, del, ins] of patches) {
          if (del) text.delete(pos, del);
          if (ins) text.insert(pos, ins);
        }
        doc.commit();
        if (log) {
          const update = doc.export({ mode: 'update', from });
          from.free();
          return update;
        }
      },
      save: ({ doc }) => doc.export({ mode: 'snapshot' }),
      load: bytes => ({ doc: LoroDoc.fromSnapshot(bytes) }),
      text: ({ doc }) => doc.getText('text').toString(),
    };
  }
  if (arm !== 'automerge') throw Error('unknown peer');
  const A = await import('./node_modules/@automerge/automerge/dist/mjs/wasm_bindgen_output/nodejs/automerge_wasm.cjs');
  let root, text;
  return {
    create(id) {
      if (!root) {
        root = A.create({ actor: '00000000' });
        text = root.putObject('_root', 'text', '');
        root.commit(undefined, 0);
      }
      return root.fork(id.toString(16).padStart(8, '0'));
    },
    merge: (doc, changes) => doc.applyChanges(changes),
    edit(doc, patches, log) {
      for (const [pos, del, ins] of patches) doc.splice(text, pos, del, ins);
      doc.commit(undefined, 0);
      if (log) return doc.getLastLocalChange();
    },
    save: doc => doc.save(),
    load: bytes => A.load(bytes),
    text: doc => doc.text(text),
  };
}

const api = await bindings();
const { agents, txns, end } = input();
const start = now();
const docs = Array.from({ length: agents }, (_, i) => api.create(i + 1));
const log = [];
let merge = 0n;
for (const { site, need, patches } of txns) {
  const doc = docs[site];
  if (need.length) {
    const before = now();
    api.merge(doc, need.map(i => log[i]));
    merge += now() - before;
  }
  const ops = api.edit(doc, patches, agents > 1);
  if (agents > 1) log.push(ops);
}
const final = docs[txns.at(-1).site];
const replayed = now();
const saved = api.save(final);
const encoded = now();
const restored = api.load(saved);
const decoded = now();
if (api.text(final) !== end || api.text(restored) !== end) throw Error(arm + ' failed exact endContent check on ' + path);
console.log([replayed - start, merge, encoded - replayed, decoded - encoded, saved.length].join(' '));
