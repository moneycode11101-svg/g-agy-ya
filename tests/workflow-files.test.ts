import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  deleteWorkflowFile,
  listWorkflowFiles,
  parseWorkflowMarkdown,
  readWorkflowFile,
  saveWorkflowFile,
  serializeWorkflowMarkdown,
} from '../electron/plugins/agent-orchestrator/workflowFiles';

describe('Workflow real-file CRUD (~/.gemini/config/workflows/*.md)', () => {
  it('seeds default.md, saves/reads/lists custom workflow with cwd, and protects default from delete', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wf-test-'));
    try {
      const initial = listWorkflowFiles(tmpDir);
      assert.equal(initial.length, 1);
      assert.equal(initial[0].id, 'default');
      assert.equal(initial[0].isDefault, true);

      const saved = saveWorkflowFile(
        {
          id: 'd4-baal',
          name: '디아 바알런 루프',
          description: '네온 설계 ↔ Codex E2E 루프',
          cwd: '/tmp/d4-run',
          body: '# D4\nTest body',
        },
        tmpDir
      );
      assert.equal(saved.ok, true);
      assert.equal(saved.rule?.id, 'd4-baal');
      assert.equal(saved.rule?.cwd, '/tmp/d4-run');

      const loaded = readWorkflowFile('d4-baal', tmpDir);
      assert.equal(loaded?.name, '디아 바알런 루프');
      assert.equal(loaded?.cwd, '/tmp/d4-run');
      assert.equal(loaded?.body.trim(), '# D4\nTest body');

      const all = listWorkflowFiles(tmpDir);
      assert.equal(all.length, 2);
      assert.equal(all[0].id, 'default');
      assert.equal(all[1].id, 'd4-baal');

      const delDefault = deleteWorkflowFile('default', tmpDir);
      assert.equal(delDefault.ok, false);

      const delCustom = deleteWorkflowFile('d4-baal', tmpDir);
      assert.equal(delCustom.ok, true);
      assert.equal(readWorkflowFile('d4-baal', tmpDir), null);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('round-trips YAML frontmatter with colons and quotes cleanly', () => {
    const raw = serializeWorkflowMarkdown({
      name: '영상: 컷편집',
      description: '설명 "따옴표" 포함',
      cwd: '/Users/lee/Projects/video',
      body: 'Line 1\nLine 2',
    });
    const parsed = parseWorkflowMarkdown(raw, 'video');
    assert.equal(parsed?.name, '영상: 컷편집');
    assert.equal(parsed?.description, '설명 "따옴표" 포함');
    assert.equal(parsed?.cwd, '/Users/lee/Projects/video');
    assert.equal(parsed?.body.trim(), 'Line 1\nLine 2');
  });
});
