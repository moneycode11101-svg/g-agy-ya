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

it('round-trips workflow model chains, empty slots and disabled presets', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-preset-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const rule = parseWorkflowMarkdown(`---
name: Preset
lead: agent-agy/neon
web_search:
explore: disabled
maintainer: off
worker: agent-pi/gpt-6.3-astra, agent-codex/org/model
custom-agent: off: agent-claude/opus
---
Instructions`, 'preset');
  assert.ok(rule);
  assert.equal(rule.routes?.lead?.models[0].model, 'neon');
  assert.deepEqual(rule.routes?.web_search, { enabled: true, models: [] });
  assert.equal(rule.routes?.explore?.enabled, false);
  assert.equal(rule.routes?.maintainer?.enabled, false);
  assert.deepEqual(rule.agents?.worker.models.map(m => m.model), ['gpt-6.3-astra', 'org/model']);
  assert.ok(rule.agents?.worker.models[0].label);
  assert.equal(rule.agents?.['custom-agent'].enabled, false);
  assert.ok(saveWorkflowFile(rule, tmp).ok);
  const loaded = readWorkflowFile('preset', tmp);
  assert.deepEqual(loaded?.agents, rule.agents);
  assert.deepEqual(loaded?.routes, { lead: rule.routes?.lead, web_search: rule.routes?.web_search });
  assert.match(serializeWorkflowMarkdown(rule), /custom-agent: off: agent-claude\/opus/);
});
