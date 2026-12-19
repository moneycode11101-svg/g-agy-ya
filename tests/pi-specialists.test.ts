import assert from 'node:assert/strict';
import { test } from 'node:test';
import { specialistCheck, specialistInstructions } from '../electron/plugins/agent-pi/specialists.mjs';
import { projectSpecialist } from '../electron/plugins/agent-pi/specialistContext.mjs';
import { deskPreamble, PiPrompt, specialistPreamble } from '../electron/plugins/agent-pi/prompt';
import { projectTaskTools } from '../electron/plugins/agent-pi/router.mjs';
import { PI_HARNESS_MODES } from '../src/shared/piHarness.ts';

test('Pi efficiency and unrecognized mode values add no instructions or follow-up', () => {
  for (const mode of ['efficiency', '', undefined, null, 1, '__proto__', 'constructor', 'toString',
    'coding\nextra instructions', ['coding'], { toString: () => 'design' }]) {
    assert.equal(specialistInstructions(mode), '');
    assert.equal(specialistCheck(mode), '');
  }
});

test('task switches drop only unused superseded declarations, preserving effective permissions and all calls', () => {
  const tools = (...names: string[]) => names.map(name => ({ name }));
  const initial = { role: 'system', sections: { preamble: deskPreamble, cwd: '/sample' },
    toolsAdded: tools('load_tools', 'bash', 'read', 'clock_now', 'clock_sleep', 'write') };
  const call = { role: 'assistant', content: [{ type: 'toolCall', name: 'bash' }] };
  const result = { role: 'toolResult', toolName: 'clock_now' };
  const update = { role: 'system', sections: { pi_task: 'old', addendum: 'immutable', additional_workspaces: '[]' },
    toolsRemoved: tools('load_tools', 'write', 'bash', 'clock_now', 'clock_sleep'),
    toolsAdded: [{ name: 'load_tools', description: 'read-only' }] };
  const input = [initial, call, result, update];
  const copy = structuredClone(input);
  assert.equal(projectTaskTools(input, 0), input);
  const first = projectSpecialist(input, 'design', false);
  assert.deepEqual(first[0].toolsAdded, tools('bash', 'read', 'clock_now'));
  assert.deepEqual(first[3].toolsRemoved, tools('bash', 'clock_now'));
  assert.equal(first[3].toolsAdded[0].description, 'read-only');
  assert.equal(first[0].sections.preamble, specialistPreamble);
  assert.deepEqual(first[3].sections, { addendum: 'immutable', additional_workspaces: '[]' });
  assert.equal(first[1], call);
  assert.equal(first[2], result);
  assert.deepEqual(input, copy);
  const tail = { role: 'system', toolsAdded: tools('write') };
  const continued = projectSpecialist([...input, tail], 'design', false);
  assert.deepEqual(continued.slice(0, first.length), first);
  assert.equal(continued.at(-1), tail);
  const legacy = projectSpecialist([{ ...initial, sections: { preamble: 'original SDK prompt' } }, update], 'design', false);
  assert.equal(legacy[0].sections.preamble, 'original SDK prompt');
  assert.equal(legacy[0].toolsAdded, initial.toolsAdded);
});

test('editing prompts never elevate output, follow the complete batch and reset at a permission change', () => {
  const start = { role: 'system', sections: { preamble: deskPreamble, pi_task: 'old task' } };
  const result = { role: 'toolResult', toolName: 'edit', details: { deskCheck: 'coding' },
    content: [{ type: 'text', text: 'never copy this line' }] };
  const batch = [start, result, result, { role: 'toolResult', toolName: 'read' }];
  const projected = projectSpecialist(batch, 'coding', true);
  assert.equal(projected.length, batch.length + 1);
  assert.equal(projected.at(-1).sections.pi_check, '<pi_check>\n' + specialistCheck('coding') + '\n</pi_check>');
  assert.equal(projected.at(-2), batch.at(-1));
  const render = (messages: unknown[], edit = true) => {
    const out = new PiPrompt();
    for (const row of projectSpecialist(messages, 'coding', edit)) out.apply(row);
    return out.render();
  };
  assert.doesNotMatch(render(batch, false), /pi_check/);
  assert.doesNotMatch(render([start, { ...result, isError: true }]), /pi_check/);
  assert.doesNotMatch(render(batch), /never copy this line|old task/);
  const locked = [...batch, { role: 'system', toolsRemoved: [{ name: 'edit' }] }];
  assert.doesNotMatch(render(locked), /pi_check/);
  assert.match(render([...locked, result]), /pi_check/);
  const switched = [...batch, { role: 'system', sections: { pi_task: null } },
    { role: 'system', sections: { pi_task: 'back' } }];
  assert.doesNotMatch(render(switched), /pi_check/);
});

test('each Pi specialist pairs a domain procedure with a focused check for the changed artifact', () => {
  const workflows = {
    design: [/alternatives.*criteria.*sources/i, /assumption/i],
    stem: [/units.*substitution.*proof/i, /boundaries/i],
    neural: [/split.*training.*baseline.*validation.*test data/i, /tensor.*leakage/i],
    twin: [/align.*calibrate.*independent real/i, /measurements.*drift/i],
    harness: [/fixed task.*success.*latency.*token/i, /regress.*savings/i],
    coding: [/callers.*reproduce.*test the changed path/i, /failure.*diff/i],
    media: [/timestamps.*audio.*timeline.*drift/i, /frames.*sync/i],
    writing: [/audience.*voice.*spoken rhythm/i, /transitions/i],
    marketing: [/audience.*channel.*metric.*hypothesis/i, /claim.*customer action/i],
  };
  const ids = PI_HARNESS_MODES.map(mode => mode.id).filter(id => id !== 'efficiency');
  assert.deepEqual([...ids].sort(), Object.keys(workflows).sort());
  for (const id of ids) {
    const [procedure, check] = workflows[id];
    assert.match(specialistInstructions(id), procedure, id);
    assert.match(specialistCheck(id), check, id);
  }
});

test('Pi specialists keep additions short, task-scoped and independent of tool availability', () => {
  for (const { id } of PI_HARNESS_MODES) {
    if (id === 'efficiency') continue;
    const instructions = specialistInstructions(id);
    const check = specialistCheck(id);
    assert.ok(instructions.length <= 320 && check.length <= 96, id);
    assert.match(instructions, /language and scope/i, id);
    assert.doesNotMatch(instructions + ' ' + check, /\b(act as|you are|bash|load_tools|delegate_review|clock_sleep)\b/i, id);
  }
});
