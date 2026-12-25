import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { defaultDbPath, TrajectoryStore } from '../electron/plugins/agent-core/trajectoryStore.ts';

const { values } = parseArgs({ options: {
  db: { type: 'string', default: defaultDbPath },
  days: { type: 'string', default: '7' },
  json: { type: 'boolean' },
} });
const days = Number(values.days);
if (!Number.isFinite(days) || days <= 0) throw Error('--days must be a positive number');

let report = { groups: [], failures: [] };
if (existsSync(values.db)) {
  const store = new TrajectoryStore(values.db);
  try { report = store.getSummary({ sinceMs: Date.now() - days * 86400000 }); }
  finally { store.close(); }
}

if (values.json) console.log(JSON.stringify(report, null, 2));
else if (!report.groups.length) console.log('No trajectories recorded in the last ' + days + ' days.');
else {
  const pct = value => (value * 100).toFixed(1) + '%';
  console.log('Trajectories · last ' + days + ' days');
  console.table(report.groups.map(row => ({
    adapter: row.adapter, model: row.model ?? '-', turns: row.turns, success: pct(row.success_rate),
    toolErrors: pct(row.tool_error_rate), editFailures: row.edit_failures,
    rereads: row.post_edit_rereads, blocks: row.gate_blocks, cache: pct(row.cache_hit_rate),
  })));
  for (const category of ['plumbing', 'behavior', 'unknown']) {
    console.log('\n' + category);
    const rows = report.failures.filter(row => row.failure_class === category);
    if (!rows.length) console.log('  (none)');
    for (const row of rows) console.log('  ' + row.count + ' × ' + row.tool_name + ': ' + row.cause);
  }
}
