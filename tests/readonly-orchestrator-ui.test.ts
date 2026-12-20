import assert from 'node:assert/strict';
import test from 'node:test';
import { READONLY_ORCHESTRATOR_MODELS } from '../src/plugins/agent-agy/readonlyOrchestrator';
import {
  formatModelDisplayLabel,
  groupModelsIntoFamilies,
  resolveConcreteModelSelection,
} from '../src/plugins/pane-chat/modelCatalog';
import {
  useChatSessionStore,
  resolveModelSwitch,
  resolveOutgoingPromptCoordinatorParams,
} from '../src/plugins/pane-chat/chatStore';

const familyId = 'agy-readonly-orchestrator-neon';
const high = familyId + '-high';
const normal = 'gemini-4-neon-high';
const models = [
  { value: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
  { value: 'gemini-4-carbon-high', label: 'Gemini Carbon (High)' },
  ...[...READONLY_ORCHESTRATOR_MODELS].reverse(),
  { value: normal, label: 'Gemini Neon (High)' },
];

test('read-only Neon is a separate tier submenu immediately after Gemini Neon', () => {
  const families = groupModelsIntoFamilies(models);
  assert.deepEqual(families.map(f => f.id), ['gemini-4-neon', familyId, 'gemini-4-carbon', 'orchestrator']);
  const family = families[1];
  assert.equal(family.name, '오케스트레이터 네온 (읽기전용)');
  assert.equal(family.description, '읽기·멀티에이전트 위임 전담 (직접 수정/셸 차단)');
  assert.deepEqual(family.badge, { label: '읽기전용 코디', tone: 'new' });
  assert.equal(family.isDefault, false);
  assert.equal(family.isEffortSubmenu, true);
  assert.deepEqual(family.variants.map(v => [v.tierKey, v.tierLabel]), [
    ['medium', '보통'], ['high', '높음'], ['xhigh', '매우 높음'],
  ]);
  assert.ok(family.variants.some(v => v.value === family.defaultVariantValue));
  assert.deepEqual(families[3].variants.map(v => v.value), ['gemini-pro-orchestrator-neon']);
  assert.equal(families[3].variants[0].tierLabel, 'Neon');
});

test('composer labels and model selection preserve embedded tiers without extra effort', () => {
  for (const label of ['Medium', 'High', 'XHigh']) {
    const model = familyId + '-' + label.toLowerCase();
    assert.equal(formatModelDisplayLabel(model, models), '오케스트레이터 네온 (' + label + ')');
    assert.deepEqual(resolveConcreteModelSelection({ models, currentModel: model }), { model, effort: '' });
  }
});

test('solo switch pins delegation and announces it; leaving clears only coordinator', () => {
  const { patch, notice } = resolveModelSwitch({ model: normal, orchestrationMode: 'solo' }, high);
  assert.deepEqual(patch, {
    model: high, effort: '', agentProfile: 'coordinator',
    orchestrationMode: 'efficiency', orchestrationModePinned: true,
  });
  assert.deepEqual(resolveModelSwitch({ model: normal }, high).patch, patch);
  assert.equal(notice, '오케스트레이터 네온(읽기전용) 활성화 — 직접 수정·명령 차단, 멀티에이전트 위임 전담');
  const store = useChatSessionStore;
  store.getState().showInfoNotice('empty-tab', notice);
  const banner = store.getState().noticesBySession['empty-tab'][0];
  assert.equal(banner.text, notice);
  store.getState().dismissNotice('empty-tab', banner.id);
  const back = resolveModelSwitch({ model: high, agentProfile: 'coordinator' }, normal);
  assert.deepEqual(back.patch, { model: normal, effort: '', agentProfile: undefined });
  assert.equal(back.notice, undefined);
  assert.ok(!('agentProfile' in resolveModelSwitch({ model: high, agentProfile: 'lean' }, normal).patch));
  const performance = resolveModelSwitch({ model: normal, orchestrationMode: 'performance' }, high);
  assert.equal(performance.notice, undefined);
  assert.ok(!('orchestrationMode' in performance.patch));
});

test('outgoing coordinator prompts override stale profiles and missing or solo modes', () => {
  for (const { value: model } of READONLY_ORCHESTRATOR_MODELS) {
    for (const orchestrationMode of [undefined, 'solo', 'efficiency', 'performance'] as const) {
      assert.deepEqual(resolveOutgoingPromptCoordinatorParams({ model, agentProfile: 'lean', orchestrationMode }), {
        agentProfile: 'coordinator',
        orchestrationMode: orchestrationMode === 'performance' ? 'performance' : 'efficiency',
      });
    }
    assert.equal(resolveOutgoingPromptCoordinatorParams({ model, orchestrationMode: 'performance' }, 'solo').orchestrationMode, 'efficiency');
  }
  assert.deepEqual(resolveOutgoingPromptCoordinatorParams({ model: normal, orchestrationMode: 'solo' }), { orchestrationMode: 'solo' });
});
