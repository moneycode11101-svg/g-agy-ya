import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_AGY_AGENT_PROFILE,
  buildAgyAcpArgs,
  buildAgyDaemonKey,
  deleteAgyAgentProfile,
  ensureCoordinatorAgentProfile,
  listAgyAgentProfiles,
  normalizeAgentProfileId,
  parseAgentProfileMarkdown,
  parseAgyDaemonKey,
  saveAgyAgentProfile,
} from '../electron/plugins/agent-agy/agentProfiles';
import {
  DEFAULT_DELEGATION_PROMPTS,
  buildOrchestratorTurnDirective,
} from '../electron/plugins/agent-orchestrator/service';

const LEAN_SAMPLE = `---
name: lean
description: "경량 메인 · 핵심 7툴"
excludeDefaultComponents: true
mainAgent: true
commandExecutionPolicy: eager
tools: [read_file, edit_file, write_file, run_command, ask_question, invoke_subagent, send_message]
---

# Lean Agent
Keep changes surgical and verifiable.
`;

const COORDINATOR_SAMPLE = `---
name: coordinator
description: "읽기·위임 전용"
excludeDefaultComponents: true
mainAgent: true
commandExecutionPolicy: off
tools:
  - read_file
---

# Coordinator Agent
Delegate edits and shell checks to workers.
`;

describe('AGY agent profiles discovery and frontmatter parsing', () => {
  it('parses lean profile with inline tools and eager policy', () => {
    const parsed = parseAgentProfileMarkdown(LEAN_SAMPLE, 'lean', '/tmp/lean.md');
    assert.ok(parsed);
    assert.equal(parsed.id, 'lean');
    assert.equal(parsed.name, 'lean');
    assert.equal(parsed.description, '경량 메인 · 핵심 7툴');
    assert.equal(parsed.isCoordinator, false);
    assert.equal(parsed.excludeDefaultComponents, true);
    assert.equal(parsed.commandExecutionPolicy, 'eager');
    assert.equal(parsed.tools?.length, 7);
    assert.equal(parsed.sourcePath, '/tmp/lean.md');
    assert.ok(parsed.bodyPreview?.includes('Keep changes surgical'));
  });

  it('parses coordinator profile with block tool list and detects isCoordinator', () => {
    const parsed = parseAgentProfileMarkdown(COORDINATOR_SAMPLE, 'coordinator', '/tmp/coordinator.md');
    assert.ok(parsed);
    assert.equal(parsed.id, 'coordinator');
    assert.equal(parsed.isCoordinator, true);
    assert.equal(parsed.commandExecutionPolicy, 'off');
    assert.deepEqual(parsed.tools, ['read_file']);
    assert.ok(parsed.bodyPreview?.includes('Delegate edits'));
  });

  it('detects custom read-only policy-off profile as coordinator', () => {
    const raw = `---
name: planner-ro
commandExecutionPolicy: off
tools: [read_file, grep_search]
---
Read only.
`;
    const parsed = parseAgentProfileMarkdown(raw, 'planner-ro');
    assert.ok(parsed);
    assert.equal(parsed.isCoordinator, true);
  });

  it('rejects mainAgent: false, unsafe filenames, and default collisions', () => {
    const helperRaw = `---
name: worker
mainAgent: false
tools: [read_file]
---
Subagent only.
`;
    assert.equal(parseAgentProfileMarkdown(helperRaw, 'worker'), null);
    const hybridSubagentRaw = `---
name: advisor
mainAgent: true
subagent: true
commandExecutionPolicy: off
tools: [read_file]
---
Subagent advisor.
`;
    assert.equal(parseAgentProfileMarkdown(hybridSubagentRaw, 'advisor'), null);
    assert.equal(parseAgentProfileMarkdown(LEAN_SAMPLE, '../escape'), null);
    assert.equal(parseAgentProfileMarkdown(LEAN_SAMPLE, 'bad name'), null);
    assert.equal(parseAgentProfileMarkdown(LEAN_SAMPLE, 'a;rm'), null);
    assert.equal(parseAgentProfileMarkdown(LEAN_SAMPLE, 'default'), null);
    assert.equal(
      parseAgentProfileMarkdown(`---\nname: default\n---\nCollision.`, 'other'),
      null
    );
  });

  it('lists default first, then lean, coordinator, then alphabetical custom profiles', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-profiles-test-'));
    try {
      fs.writeFileSync(path.join(tmpDir, 'zeta.md'), '---\nname: zeta\ndescription: Z\n---\nBody Z\n');
      fs.writeFileSync(path.join(tmpDir, 'alpha.md'), '---\nname: alpha\ndescription: A\n---\nBody A\n');
      fs.writeFileSync(path.join(tmpDir, 'coordinator.md'), COORDINATOR_SAMPLE);
      fs.writeFileSync(path.join(tmpDir, 'lean.md'), LEAN_SAMPLE);
      fs.writeFileSync(path.join(tmpDir, 'hidden.md'), '---\nname: hidden\nmainAgent: false\n---\nNo\n');
      fs.writeFileSync(path.join(tmpDir, 'bad name.md'), LEAN_SAMPLE);

      const list = listAgyAgentProfiles({ agentsDir: tmpDir });
      assert.deepEqual(
        list.map((p) => p.id),
        ['default', 'lean', 'coordinator', 'alpha', 'zeta']
      );
      assert.equal(list[0].isBuiltin, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('returns builtin default only when agents dir does not exist', () => {
    const missing = path.join(os.tmpdir(), `agy-profiles-missing-${Date.now()}`);
    assert.deepEqual(listAgyAgentProfiles({ agentsDir: missing }), [DEFAULT_AGY_AGENT_PROFILE]);
  });

  it('saves, reads back, rejects invalid IDs, and deletes custom agent profiles', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-profiles-crud-'));
    try {
      const bad = saveAgyAgentProfile(
        { id: '../escape', description: 'bad', body: 'no' },
        { agentsDir: tmpDir }
      );
      assert.equal(bad.ok, false);

      const defaultReject = saveAgyAgentProfile(
        { id: 'default', description: 'collision', body: 'no' },
        { agentsDir: tmpDir }
      );
      assert.equal(defaultReject.ok, false);

      const saved = saveAgyAgentProfile(
        {
          id: 'front-worker',
          description: '프론트엔드 전담 워커',
          body: '# Front Worker\nKeep CSS crisp and semantic.',
          commandExecutionPolicy: 'eager',
          excludeDefaultComponents: true,
          tools: ['read_file', 'edit_file'],
        },
        { agentsDir: tmpDir }
      );
      assert.equal(saved.ok, true);
      assert.equal(saved.profile?.id, 'front-worker');
      assert.deepEqual(saved.profile?.tools, ['read_file', 'edit_file']);
      assert.ok(saved.profile?.body?.includes('Keep CSS crisp'));

      const listed = listAgyAgentProfiles({ agentsDir: tmpDir });
      assert.deepEqual(listed.map((p) => p.id), ['default', 'front-worker']);

      const delDefault = deleteAgyAgentProfile('default', { agentsDir: tmpDir });
      assert.equal(delDefault.ok, false);

      const del = deleteAgyAgentProfile('front-worker', { agentsDir: tmpDir });
      assert.equal(del.ok, true);
      assert.deepEqual(listAgyAgentProfiles({ agentsDir: tmpDir }).map((p) => p.id), ['default']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('AGY keyed daemon pool and --agent CLI args', () => {
  it('builds and parses default, profile, sandbox, and legacy daemon keys', () => {
    assert.equal(normalizeAgentProfileId(undefined), 'default');
    assert.equal(normalizeAgentProfileId('../bad'), 'default');
    assert.equal(normalizeAgentProfileId('lean'), 'lean');

    assert.equal(buildAgyDaemonKey(false, undefined), 'default:default');
    assert.equal(buildAgyDaemonKey(false, 'lean'), 'default:lean');
    assert.equal(buildAgyDaemonKey(true, 'coordinator'), 'sandbox:coordinator');

    assert.deepEqual(parseAgyDaemonKey('sandbox:coordinator'), {
      sandbox: true,
      agentId: 'coordinator',
    });
    assert.deepEqual(parseAgyDaemonKey('sandbox'), {
      sandbox: true,
      agentId: 'default',
    });
    assert.deepEqual(parseAgyDaemonKey('default'), {
      sandbox: false,
      agentId: 'default',
    });
  });

  it('builds acp args and rejects unknown profiles when allowlist is enforced', () => {
    assert.deepEqual(buildAgyAcpArgs('default:default'), ['acp', '--stdio']);
    assert.deepEqual(buildAgyAcpArgs('default:lean', new Set(['lean', 'coordinator'])), [
      'acp',
      '--stdio',
      '--agent',
      'lean',
    ]);
    assert.deepEqual(buildAgyAcpArgs('sandbox:coordinator', new Set(['lean', 'coordinator'])), [
      'acp',
      '--stdio',
      '--sandbox',
      '--agent',
      'coordinator',
    ]);
    assert.throws(
      () => buildAgyAcpArgs('default:ghost', new Set(['lean', 'coordinator'])),
      /등록되지 않은 AGY 에이전트 프로필/
    );
  });
});

describe('Orchestrator delegation prompt overrides and coordinator guardrail', () => {
  it('uses tightened default prompts when no override is configured', () => {
    const eff = buildOrchestratorTurnDirective({
      orchestrationMode: 'efficiency',
      callerAdapterId: 'agent-agy',
    });
    assert.ok(eff.includes('one coherent, verifiable deliverable'));
    assert.ok(eff.includes('Never micro-delegate'));

    const perf = buildOrchestratorTurnDirective({
      orchestrationMode: 'performance',
      callerAdapterId: 'agent-agy',
    });
    assert.ok(perf.includes('strict single-owner file boundaries'));
  });

  it('applies custom delegationPrompts override and falls back when blank', () => {
    const custom = buildOrchestratorTurnDirective({
      orchestrationMode: 'efficiency',
      callerAdapterId: 'agent-agy',
      delegationPrompts: {
        efficiency: 'Custom efficiency rule line.',
      },
    });
    assert.ok(custom.includes('Custom efficiency rule line.'));
    assert.ok(!custom.includes('Never micro-delegate'));

    const fallback = buildOrchestratorTurnDirective({
      orchestrationMode: 'efficiency',
      callerAdapterId: 'agent-agy',
      delegationPrompts: {
        efficiency: '   \n  ',
      },
    });
    assert.ok(fallback.includes(DEFAULT_DELEGATION_PROMPTS.efficiency));

    const soloCustom = buildOrchestratorTurnDirective({
      orchestrationMode: 'solo',
      delegationPrompts: {
        solo: 'Custom solo directive.',
      },
    });
    assert.ok(soloCustom.includes('Custom solo directive.'));
  });

  it('appends coordinator read-only/delegate notice only in delegating modes', () => {
    const active = buildOrchestratorTurnDirective({
      orchestrationMode: 'efficiency',
      callerAdapterId: 'agent-agy',
      agentProfile: 'coordinator',
    });
    assert.ok(active.includes('Coordinator profile is active'));
    assert.ok(active.includes('commandExecutionPolicy=off'));

    const solo = buildOrchestratorTurnDirective({
      orchestrationMode: 'solo',
      callerAdapterId: 'agent-agy',
      agentProfile: 'coordinator',
    });
    assert.ok(!solo.includes('Coordinator profile is active'));
  });
});

it('seeds only the verified coordinator frontmatter and preserves existing files', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-coordinator-'));
  const agentsDir = path.join(root, 'agents');
  const target = path.join(agentsDir, 'coordinator.md');
  try {
    assert.deepEqual(ensureCoordinatorAgentProfile({ agentsDir }), { created: true, path: target });
    assert.equal(fs.readFileSync(target, 'utf8'), `---
name: coordinator
description: 멀티에이전트 작업 분해·위임·검수 전담 코디네이터 (ACP용)
excludeDefaultComponents: true
mainAgent: true
subagent: false
commandExecutionPolicy: off
tools:
  - read_file
---
`);
    fs.writeFileSync(target, 'custom');
    assert.deepEqual(ensureCoordinatorAgentProfile({ agentsDir }), { created: false, path: target });
    assert.equal(fs.readFileSync(target, 'utf8'), 'custom');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
