// Converts the law-3 editing traces (josephg/editing-traces at 762fa6c) into the line format
// `bench/main.hirsel` reads, so the Hirsel side parses no JSON.
//
//   node bench/traces.mjs /tmp/ref-editing-traces OUT.txt
//
// Every file in sequential_traces/ (not its ascii_only/ variants) and in concurrent_traces/.
// A sequential trace becomes one agent whose transactions form a chain. Per trace:
//
//   trace NAME AGENTS TXNS
//   txn AGENT PARENTS          PARENTS is comma-separated txn indexes, or - for none
//   p POS DEL HEX              one patch: scalar position, scalars deleted, UTF-8 of the insert
//   end HEX                    the trace's endContent
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

const [root, out] = process.argv.slice(2);
if (!root || !out) {
  console.error('usage: node bench/traces.mjs EDITING_TRACES_DIR OUT.txt');
  process.exit(2);
}
const hex = s => Buffer.from(s, 'utf8').toString('hex');
const lines = [];
for (const dir of ['sequential_traces', 'concurrent_traces']) {
  for (const file of readdirSync(join(root, dir)).filter(f => f.endsWith('.json.gz')).sort()) {
    const j = JSON.parse(gunzipSync(readFileSync(join(root, dir, file))));
    if ((j.startContent ?? '') !== '') throw new Error(`${file}: non-empty startContent`);
    const concurrent = j.kind === 'concurrent';
    const name = `${dir === 'concurrent_traces' ? 'concurrent' : 'sequential'}/${file.replace('.json.gz', '')}`;
    lines.push(`trace ${name} ${concurrent ? j.numAgents : 1} ${j.txns.length}`);
    j.txns.forEach((t, i) => {
      const parents = concurrent ? t.parents : (i === 0 ? [] : [i - 1]);
      lines.push(`txn ${concurrent ? t.agent : 0} ${parents.length ? parents.join(',') : '-'}`);
      for (const [pos, del, ins] of t.patches) lines.push(`p ${pos} ${del} ${hex(ins) || '-'}`);
    });
    lines.push(`end ${hex(j.endContent) || '-'}`);
  }
}
writeFileSync(out, lines.join('\n') + '\n');
