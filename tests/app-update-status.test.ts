import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { compareCounts, manualUpdateReason } from '../src/plugins/app-updater/types';

test('one-click updates are available for clean fast forwards and local builds', () => {
  const remote = { mode: 'git', status: 'update-available', updateSource: 'remote', dirtyWorkingTree: false } as const;
  const counts = compareCounts('7\t1\n');
  assert.deepEqual(counts, { localOnlyCount: 7, aheadCount: 1 });
  assert.match(manualUpdateReason({ ...remote, ...counts })!, /7개/);
  assert.equal(manualUpdateReason({ ...remote, ...compareCounts('0 1') }), undefined);
  assert.match(manualUpdateReason({ ...remote, dirtyWorkingTree: true })!, /수정 중/);
  assert.equal(manualUpdateReason({ ...remote, ...counts, updateSource: 'local-commit' }), undefined);
  assert.equal(manualUpdateReason({ ...remote, ...counts, status: 'ready-to-restart' }), undefined);
  assert.equal(manualUpdateReason({ ...remote, ...counts, mode: 'release' }), undefined);
  assert.throws(() => compareCounts('1'));
});
