import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  clearAdminPolicyCache,
  isAlwaysAllowBlockedByPolicy,
  loadAdminPolicy,
  parseAdminPolicyObject,
} from '../electron/plugins/shared/adminPolicy';
import {
  decideAgyPermission,
  filterBlockedPermissionOptions,
} from '../electron/plugins/agent-agy/bridge';
import { bypassApprovesAsk } from '../electron/plugins/agent-claude/bypassApproval';
import {
  extractStandalonePastedUrl,
  extractWebLinkFromDragData,
  formatPromptWithMentions,
  parseDraggedConversationJson,
} from '../src/plugins/pane-chat/composerMentions';
import {
  groupModelsIntoFamilies,
  isLowRemainingQuota,
  resolvePlanUpgradeInfo,
} from '../src/plugins/pane-chat/modelCatalog';
import {
  isMcpAppTool,
  partitionAssistantTurnBlocks,
} from '../src/plugins/pane-chat/turnPartition';
import {
  preservePromptText,
  safeTruncateUtf16,
  type AgentModelOption,
} from '../src/shared/agentProtocol';
import type { ChatBlock, PermissionOption } from '../src/shared/types';

describe('Antigravity v2.37.0 parity — model selector plan & 20% quota highlight', () => {
  it('shows upgrade prompts only on upgradeable plans and hides them on top/enterprise/unknown plans', () => {
    const free = resolvePlanUpgradeInfo('agent-agy', 'Free');
    assert.equal(free.hasUpgrade, true);
    assert.ok(free.upgradeUrl);

    const pro = resolvePlanUpgradeInfo('agent-agy', 'Google AI Pro');
    assert.equal(pro.hasUpgrade, true);
    assert.equal(pro.upgradeLabel, 'Ultra로 업그레이드');

    const ultra = resolvePlanUpgradeInfo('agent-agy', 'Google AI Ultra');
    assert.equal(ultra.hasUpgrade, false);

    const enterprise = resolvePlanUpgradeInfo('agent-agy', 'Gemini Enterprise');
    assert.equal(enterprise.hasUpgrade, false);

    const claudeMax = resolvePlanUpgradeInfo('agent-claude', 'Claude Max');
    assert.equal(claudeMax.hasUpgrade, false);

    const codexPlus = resolvePlanUpgradeInfo('agent-codex', 'ChatGPT Plus');
    assert.equal(codexPlus.hasUpgrade, true);

    const codexPro = resolvePlanUpgradeInfo('agent-codex', 'ChatGPT Pro');
    assert.equal(codexPro.hasUpgrade, false);

    const unknown = resolvePlanUpgradeInfo('agent-agy', null);
    assert.equal(unknown.hasUpgrade, false);
  });

  it('preserves requiresUpgrade and requiredPlan metadata when grouping model families', () => {
    const models: AgentModelOption[] = [
      { value: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
      {
        value: 'gemini-4-neon-xhigh',
        label: 'Gemini 4 Neon (XHigh)',
        requiresUpgrade: true,
        requiredPlan: 'Ultra',
      },
    ];
    const families = groupModelsIntoFamilies(models);
    const neon = families.find((f) => f.id === 'gemini-4-neon');
    const hydrogen = families.find((f) => f.id === 'gemini-4-hydrogen');
    assert.equal(neon?.requiresUpgrade, true);
    assert.equal(neon?.requiredPlan, 'Ultra');
    assert.notEqual(hydrogen?.requiresUpgrade, true);
  });

  it('highlights any quota bucket with 20% or less remaining', () => {
    assert.equal(isLowRemainingQuota(0.2), true);
    assert.equal(isLowRemainingQuota(0.19), true);
    assert.equal(isLowRemainingQuota(0), true);
    assert.equal(isLowRemainingQuota(0.21), false);
    assert.equal(isLowRemainingQuota(0.85), false);
    assert.equal(isLowRemainingQuota(null), false);
  });
});

describe('Antigravity v2.37.0 parity — dragged links & sidebar conversation mentions', () => {
  it('extracts dragged link titles from text/x-moz-url and text/html anchors', () => {
    const fromMoz = extractWebLinkFromDragData({
      mozUrl: 'https://antigravity.google/docs/changelog\nAntigravity Changelog & Release Notes',
    });
    assert.deepEqual(fromMoz, {
      url: 'https://antigravity.google/docs/changelog',
      hostname: 'antigravity.google',
      title: 'Antigravity Changelog & Release Notes',
    });

    const fromHtml = extractWebLinkFromDragData({
      html: '<a href="https://example.com/guide?a=1&amp;b=2"><b>Guide &amp; Docs</b></a>',
    });
    assert.deepEqual(fromHtml, {
      url: 'https://example.com/guide?a=1&b=2',
      hostname: 'example.com',
      title: 'Guide & Docs',
    });

    const fromUriList = extractWebLinkFromDragData({
      uriList: '# comment\nhttps://github.com/google/antigravity\n',
    });
    assert.equal(fromUriList?.url, 'https://github.com/google/antigravity');
    assert.equal(fromUriList?.title, undefined);

    const pasted = extractStandalonePastedUrl('  https://antigravity.google/docs  ');
    assert.equal(pasted?.url, 'https://antigravity.google/docs');
    assert.equal(extractStandalonePastedUrl('see https://antigravity.google/docs please'), null);
  });

  it('parses dragged sidebar conversations and formats prompt with links and mentions intact', () => {
    const conv = parseDraggedConversationJson(
      JSON.stringify({
        conversationId: 'conv-1234',
        title: '멀티모델 협업 설계',
        adapterId: 'agent-agy',
        projectLabel: 'agy-desk',
      })
    );
    assert.ok(conv);
    assert.equal(conv.conversationId, 'conv-1234');
    assert.equal(conv.title, '멀티모델 협업 설계');

    const prompt = formatPromptWithMentions(
      '이 내용 참고해줘',
      [{ url: 'https://antigravity.google/docs/changelog', title: 'Changelog', hostname: 'antigravity.google' }],
      [conv]
    );
    assert.ok(prompt.includes('@[대화: 멀티모델 협업 설계](conversation://conv-1234)'));
    assert.ok(prompt.includes('[Changelog](https://antigravity.google/docs/changelog)'));
    assert.ok(prompt.endsWith('이 내용 참고해줘'));
  });
});

describe('Antigravity v2.37.0 parity — MCP App reply visibility at turn end', () => {
  it('keeps agent reply visible outside collapsed work section when an MCP App tool appears at end of turn', () => {
    const blocks: ChatBlock[] = [
      { id: 'th-1', type: 'thinking', text: 'checking quota', startedAt: 1, endedAt: 2 },
      {
        id: 'tb-1',
        type: 'tool',
        tool: { id: 't1', name: 'read_file', argsSummary: 'foo.ts', status: 'done' },
      },
      { id: 'tx-1', type: 'text', text: '토큰 밴드 대시보드를 열었습니다.' },
      {
        id: 'tb-2',
        type: 'tool',
        tool: {
          id: 't2',
          name: 'call_mcp_tool',
          title: 'MCP Tool open_token_band',
          argsSummary: 'open_token_band',
          status: 'done',
        },
      },
    ];

    assert.equal(isMcpAppTool((blocks[3] as Extract<ChatBlock, { type: 'tool' }>).tool), true);

    const completed = partitionAssistantTurnBlocks(blocks, false);
    assert.equal(completed.finalTextBlock?.text, '토큰 밴드 대시보드를 열었습니다.');
    assert.equal(completed.workBlocks.length, 2);
    assert.equal(completed.trailingBlocks.length, 1);
    assert.equal(completed.trailingBlocks[0].id, 'tb-2');

    // Even while streaming, trailing MCP App tools must not hide the reply
    const streaming = partitionAssistantTurnBlocks(blocks, true);
    assert.equal(streaming.finalTextBlock?.text, '토큰 밴드 대시보드를 열었습니다.');
    assert.equal(streaming.trailingBlocks.length, 1);
  });

  it('keeps intermediate text inside workBlocks while non-MCP follow-up tools are actively streaming', () => {
    const blocks: ChatBlock[] = [
      { id: 'tx-1', type: 'text', text: '파일을 먼저 읽어보겠습니다.' },
      {
        id: 'tb-1',
        type: 'tool',
        tool: { id: 't1', name: 'read_file', argsSummary: 'src/App.tsx', status: 'running' },
      },
    ];

    const streaming = partitionAssistantTurnBlocks(blocks, true);
    assert.equal(streaming.finalTextBlock, null);
    assert.equal(streaming.workBlocks.length, 2);

    // Once the turn finishes with no subsequent text, still show the reply visibly
    const finished = partitionAssistantTurnBlocks(blocks, false);
    assert.equal(finished.finalTextBlock?.text, '파일을 먼저 읽어보겠습니다.');
  });
});

describe('Antigravity v2.37.0 parity — Emoji, Persian, Urdu, Hindi & Malayalam preservation', () => {
  it('preserves ZWJ emojis, ZWNJ Persian/Urdu words, Hindi and Malayalam chillu sequences untouched', () => {
    const multilingual =
      '  👨‍👩‍👧‍👦 👩‍💻 ❤️‍🔥 می‌خواهم (Persian) خوبصورتی (Urdu) हिन्दी कक्षा (Hindi) മലയാളം ൻ്റെ (Malayalam)  ';
    const preserved = preservePromptText(multilingual);
    assert.equal(preserved, multilingual.trim());
    assert.ok(preserved.includes('\u200D')); // ZWJ preserved
    assert.ok(preserved.includes('\u200C')); // ZWNJ preserved
    assert.ok(preserved.includes('\uFE0F')); // VS16 preserved

    // Grapheme-safe truncation never leaves a dangling lone surrogate or trailing ZWJ
    const emojiStr = '👨‍👩‍👧‍👦👩‍💻🏳️‍🌈테스트';
    const truncated = safeTruncateUtf16(emojiStr, 10);
    assert.ok(!/[\uD800-\uDBFF]$/.test(truncated.slice(0, -1)));
    assert.ok(!truncated.slice(0, -1).endsWith('\u200D'));
    assert.ok(truncated.endsWith('…'));
  });
});

describe('Antigravity v2.37.0 parity — Admin policy (Marketplace & blocked Always allow)', () => {
  it('reads admin_settings.json policy and blocks Always allow across agy & Claude guards', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-admin-policy-'));
    const policyFile = path.join(tmpDir, 'admin_settings.json');
    try {
      fs.writeFileSync(
        policyFile,
        JSON.stringify({
          disableMarketplace: true,
          permissions: {
            blockedAlwaysAllowRules: ['Bash', 'run_command*'],
          },
        }),
        'utf8'
      );
      clearAdminPolicyCache();
      const policy = loadAdminPolicy({ paths: [policyFile], force: true });
      assert.equal(policy.marketplaceDisabled, true);
      assert.ok(policy.marketplaceDisabledReason);
      assert.equal(isAlwaysAllowBlockedByPolicy(policy, 'Bash', 'rm -rf /tmp/x'), true);
      assert.equal(isAlwaysAllowBlockedByPolicy(policy, 'run_command', 'npm test'), true);
      assert.equal(isAlwaysAllowBlockedByPolicy(policy, 'read_file', 'README.md'), false);

      // Agy permission decision must fail closed when admin policy blocks Always allow
      const opts: PermissionOption[] = [
        { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ];
      const filtered = filterBlockedPermissionOptions(opts, true);
      assert.equal(
        filtered.some((o) => o.kind === 'allow_always'),
        false
      );
      assert.equal(filtered.length, 2);

      const dec = decideAgyPermission({
        mode: 'turbo',
        toolCall: { name: 'run_command', title: 'Run shell' },
        options: filtered,
        adminPolicy: policy,
        argsSummary: 'npm test',
      });
      assert.equal(dec.action, 'ask_user');
      assert.equal(dec.reason, 'admin_policy_always_allow_blocked');

      // Claude bypassApprovesAsk must refuse auto-approve when blocked by admin policy
      assert.equal(
        bypassApprovesAsk(
          'Bash',
          { decisionReasonType: 'safetyCheck' },
          policy,
          'echo hi'
        ),
        false
      );
      assert.equal(
        bypassApprovesAsk(
          'Read',
          { decisionReasonType: 'safetyCheck' },
          policy,
          'README.md'
        ),
        true
      );
    } finally {
      clearAdminPolicyCache();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports global disableAlwaysAllow flag in admin policy', () => {
    const pol = parseAdminPolicyObject({ permissions: { allowAlwaysAllow: false } });
    assert.equal(pol.alwaysAllowDisabled, true);
    assert.equal(isAlwaysAllowBlockedByPolicy(pol, 'any_tool', 'anything'), true);
  });
});
