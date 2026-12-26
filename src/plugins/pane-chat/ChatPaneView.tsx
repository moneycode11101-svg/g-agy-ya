import {
  isReadonlyOrchestratorModel,
  READONLY_ORCHESTRATOR_AGENT_PROFILE,
} from '../agent-agy/readonlyOrchestrator';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useChatProfiles } from './useChatProfiles';
import { sessionProfile, supportsProfiles } from '../../shared/chatProfiles';
import { PI_MODELS } from '../agent-pi/manifest';
import { FALLBACK_CODEX_MODELS } from '../agent-codex/types';
import { ChatIdentity } from './ChatIdentity';
import { PiUsageDialog } from './PiUsageDialog';
import { ProviderIcon } from '../../components/ProviderIcon';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUp,
  AtSign,
  Check,
  ChevronDown,
  ChevronUp,
  Columns2,
  Copy,
  FileText,
  Folder,
  FolderOpen,
  Globe,
  Image as ImageIcon,
  KeyRound,
  Loader2,
  Lock,
  MessageSquare,
  Minimize2,
  Paperclip,
  Pencil,
  Plus,
  Rows2,
  Shield,
  ShieldAlert,
  Sparkles,
  SquareSlash,
  Terminal,
  Trash2,
} from 'lucide-react';
import {
  BUILTIN_PLUGIN_IDS,
  getDeskKernelBridge,
  PANE_WIDGET_ANCHORS,
  SlotOutlet,
  useCommandRegistry,
  useIntrospectionStore,
  useLayoutStore,
  usePluginConfigStore,
  useSlotRegistry,
  type ContextMenuItemDescriptor,
  type DeskClientContext,
  type PaneComponentProps,
} from '../../kernel/client';
import type { AdminPolicySnapshot } from '../../shared/adminPolicy';
import type { ChatMessage, ChatMode, SessionMetrics } from '../../shared/types';
import { agentRpc, preservePromptText } from '../../shared/agentProtocol';
import { PI_HARNESS_MODES } from '../../shared/piHarness';
import { saveSessionOrchestrationPref } from '../../shared/sessionOrchPrefs';
import { fmtKo } from '../../utils/formatKo';
import { AssistantTurnView, UserMessageBubble } from './AssistantTurnView';
import { ComposerAttachmentStrip } from './AttachmentThumbnail';
import {
  SIDEBAR_CONVERSATION_MIME,
  extractStandalonePastedUrl,
  extractWebLinkFromDragData,
  fallbackLinkTitle,
  formatPromptWithMentions,
  hasDraggedConversationPayload,
  hasWebLinkDragPayload,
  parseDraggedConversationJson,
  type AttachedWebLink,
  type MentionedConversation,
} from './composerMentions';
import { WorkspaceFolderPopover, getFolderBaseName, loadRecentFolders, recordRecentFolder, shouldAutoRestoreRecentFolder } from './WorkspaceFolderPopover';
import { ModelPickerPopover } from './ModelPickerPopover';
import { QuestionPromptCard } from './QuestionPromptCard';
import { BtwQuickAskPopover } from './BtwQuickAskPopover';
import { SessionActions } from './SessionActions';
import { followTabLink, watchReviews } from './SessionTabs';
import { btwQuestion, tabLinkId, type QuickAsk } from './sessionUx';
import { ORCHESTRATOR_RPC } from '../agent-orchestrator/types';
import {
  useChatSessionStore,
  withRuntimeMetrics,
  resolveModelSwitch,
  type ChatPromptDeliveryOption,
  type ChatTabState,
  type QueuedPromptItem,
} from './chatStore';
import type { PaneChatConfig } from './manifest';
import {
  BUILTIN_SLASH_COMMANDS,
  formatModelDisplayLabel,
  groupModelsIntoFamilies,
  resolveConcreteModelSelection,
  TIER_KO as EFFORT_LABELS,
  type SlashCommandItem,
} from './modelCatalog';
import { selectHudQuotaView } from '../hud-token-bar/quotaModel';

interface MentionFileEntry {
  name: string;
  relPath: string;
  fullPath: string;
  isDir: boolean;
}

const EMPTY_MESSAGES: ChatMessage[] = [];

// Keep the session transcript intact for orchestration and history.
function timelineMessage(message: ChatMessage): ChatMessage | null {
  if (message.role !== 'user' || !message.text.includes('<agy-orch-message')) return message;
  // A batched prompt can contain ordinary text before a length-delimited notification.
  const envelope = /<agy-orch-message\b[\s\S]*?\/>/g;
  let cursor = 0;
  let body = '';
  for (const match of message.text.matchAll(envelope)) {
    const tag = match[0];
    const segment = message.text.slice(cursor, match.index);
    if (/\bkind\s*=\s*["']agent-notification["']/.test(tag)) {
      const length = tag.match(/\blength="(\d+)"/);
      if (length && segment.endsWith('\n\n')) {
        body += segment.slice(0, Math.max(0, segment.length - 2 - Number(length[1])));
      }
    } else if (!/^위임 태스크 task-\S+.*일시 대기 중입니다.*$/.test(segment.trim())) {
      body += segment;
    }
    cursor = match.index + tag.length;
  }
  if (!cursor) return message;
  body = (body + message.text.slice(cursor)).trimEnd();
  return body || message.images?.length ? { ...message, text: body } : null;
}

const EMPTY_QUEUE: QueuedPromptItem[] = [];

export const chatDrafts = new Map<string, {
  input: string;
  images: string[];
  links: AttachedWebLink[];
  mentions: MentionedConversation[];
}>();

const MODE_OPTIONS: Array<{ value: ChatMode; label: string; desc: string }> = [
  { value: 'turbo', label: '터보', desc: '모든 도구 자동 실행' },
  { value: 'auto', label: '자동', desc: '안전 기준 자동 승인' },
  { value: 'accept-edits', label: '편집 허용', desc: '파일 편집 자동 허용' },
  { value: 'plan', label: '계획', desc: '읽기·계획 전용' },
  { value: 'strict', label: '엄격', desc: '샌드박스 제한 실행' },
];

const PI_MODES: typeof MODE_OPTIONS = [
  { value: 'turbo', label: '터보', desc: '위험 명령 외 도구 자동 실행' },
  { value: 'auto', label: '승인 요청', desc: '파일 편집과 셸 실행 전 확인' },
  { value: 'accept-edits', label: '편집 허용', desc: '셸 실행 전 확인' },
  { value: 'plan', label: '계획', desc: '읽기와 계획만 허용' },
  { value: 'strict', label: '읽기 전용', desc: '파일 편집과 셸 실행 차단' },
];

function translatePermissionOption(opt: { optionId: string; name: string; kind?: string }): string {
  if (opt.optionId.startsWith('video:')) return opt.name;
  const k = (opt.kind || opt.optionId || '').toLowerCase();
  if (k.includes('allow_session')) return '이 세션에서 허용';
  if (k.includes('allow_always') || opt.name.toLowerCase().includes('always')) return '항상 허용';
  if (k.includes('allow_once') || k === 'allow' || opt.name.toLowerCase() === 'allow') return '허용';
  if (k.includes('reject') || k.includes('deny') || opt.name.toLowerCase().includes('deny') || opt.name.toLowerCase().includes('reject')) {
    return '거부';
  }
  return opt.name;
}

function hasExternalFilePayload(dt: DataTransfer | null): boolean {
  if (!dt) return false;
  const types = Array.from(dt.types || []);
  if (types.includes('Files')) return true;
  if (dt.items && Array.from(dt.items).some((it) => it.kind === 'file')) return true;
  return false;
}

function detectChatDragKind(dt: DataTransfer | null): 'conversation' | 'file' | 'link' | null {
  if (!dt) return null;
  const types = Array.from(dt.types || []);
  if (hasDraggedConversationPayload(types)) return 'conversation';
  if (hasExternalFilePayload(dt)) return 'file';
  if (hasWebLinkDragPayload(types)) return 'link';
  return null;
}

function parseFileUriList(raw: string): string[] {
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.toLowerCase().startsWith('file://')) {
      try {
        const u = new URL(trimmed);
        const decoded = decodeURIComponent(u.pathname);
        if (decoded) out.push(decoded);
      } catch {
        // ignore invalid URI
      }
    }
  }
  return out;
}

function readFileAsDataUrl(file: File): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

export interface ChatPaneViewProps extends PaneComponentProps<ChatTabState> {
  ctx: DeskClientContext<PaneChatConfig>;
}

// Pane switches unmount the view, but must not reset a session's folder choice.
const folderAutoRestoreHandledSessions = new Set<string>();
function markFolderHandled(sessionId: string) {
  folderAutoRestoreHandledSessions.delete(sessionId);
  folderAutoRestoreHandledSessions.add(sessionId);
  if (folderAutoRestoreHandledSessions.size > 2048) {
    folderAutoRestoreHandledSessions.delete(folderAutoRestoreHandledSessions.values().next().value!);
  }
}

export const ChatPaneView: React.FC<ChatPaneViewProps> = ({ groupId, tab, updateState, ctx, active }) => {
  const state = tab.state;
  const sessionId = state.sessionId;
  const adapterId = state.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY;
  const externalSessionId = state.externalSessionId ?? state.agyConversationId ?? null;

  const cfg = ctx.config.useConfig();
  const messages = useChatSessionStore((s) => s.messagesBySession[sessionId]) ?? EMPTY_MESSAGES;
  const queuedPrompts = useChatSessionStore((s) => s.queuedPromptsBySession[sessionId]) ?? EMPTY_QUEUE;
  const metrics = useChatSessionStore((s) => s.metricsBySession[sessionId]);
  const isRunning = useChatSessionStore((s) => Boolean(s.runningSessions[sessionId]));
  const locked = !!externalSessionId || isRunning || queuedPrompts.length > 0 || messages.length > 0;
  const activeTurnId = useChatSessionStore((s) => s.activeTurnIdBySession[sessionId] ?? null);
  const isCompacting = useChatSessionStore((s) => Boolean(s.compactingSessions[sessionId]));
  const authPrompt = useChatSessionStore((s) => s.authPrompts[sessionId]);
  const permissionPrompt = useChatSessionStore((s) => s.permissionPrompts[sessionId]);
  const choosingVideoAccount = permissionPrompt?.toolName === 'video_view' && adapterId === 'agent-pi';
  const questionPrompt = useChatSessionStore((s) => s.questionPrompts[sessionId]);
  const notices = useChatSessionStore((s) => s.noticesBySession[sessionId]);
  const errorText = useChatSessionStore((s) => s.errorsBySession[sessionId]);
  const availableAdapters = useChatSessionStore((s) => s.availableAdapters);
  const currentAdapter = availableAdapters.find((a) => a.id === adapterId) || null;
  const adapterAvailable = Boolean(currentAdapter);
  const isCodex = adapterId === 'agent-codex';
  const profiled = supportsProfiles(adapterId);
  const profileId = externalSessionId ? sessionProfile(adapterId, externalSessionId) : state.profileId;
  const accounts = useChatProfiles(ctx, profiled && adapterAvailable ? adapterId : undefined, profileId, state.cwd);
  const manageProfiles = () => void ctx.commands.execute('pane-chat:accounts', { adapterId, sessionId });
  const sharedModels = useChatSessionStore(
    (s) => s.availableModelsByAdapter[adapterId] ?? s.availableModels
  );
  const profileCatalog = profiled && (!!profileId || !externalSessionId);
  const availableModels = profileCatalog ? accounts.models ?? (isCodex ? FALLBACK_CODEX_MODELS : PI_MODELS) : sharedModels;
  const pi = adapterId === 'agent-pi';
  const piSelectionMissing = pi && !!accounts.models && !!state.model && state.model !== 'default' &&
    !accounts.models.some(m => m.value === state.model &&
      (!state.effort || state.effort === 'default' || m.supportedEfforts?.includes(state.effort)));
  const accountQuotaByAdapter = useChatSessionStore((s) => s.accountQuotaByAdapter);
  const legacyAgyQuota = useChatSessionStore((s) => s.accountQuota);
  const runtimeInfoByAdapter = useChatSessionStore((s) => s.runtimeInfoByAdapter);
  const loadingQuota = useChatSessionStore((s) => Boolean(s.loadingQuotaByAdapter[adapterId]));
  const availableCommands = useChatSessionStore((s) => s.availableCommands);
  const refreshModels = useChatSessionStore((s) => s.refreshModels);
  const refreshAccountQuota = useChatSessionStore((s) => s.refreshAccountQuota);
  const refreshRuntimeInfo = useChatSessionStore((s) => s.refreshRuntimeInfo);
  const sendPrompt = useChatSessionStore((s) => s.sendPrompt);
  const removeQueuedPrompt = useChatSessionStore((s) => s.removeQueuedPrompt);
  const updateQueuedPrompt = useChatSessionStore((s) => s.updateQueuedPrompt);
  const sendQueuedNow = useChatSessionStore((s) => s.sendQueuedNow);
  const cancelTurn = useChatSessionStore((s) => s.cancelTurn);
  const submitAuthCode = useChatSessionStore((s) => s.submitAuthCode);
  const startCliLogin = useChatSessionStore((s) => s.startCliLogin);
  const cancelCliLogin = useChatSessionStore((s) => s.cancelCliLogin);
  const dismissAuthPrompt = useChatSessionStore((s) => s.dismissAuthPrompt);
  const respondPermission = useChatSessionStore((s) => s.respondPermission);
  const respondQuestion = useChatSessionStore((s) => s.respondQuestion);
  const dismissNotice = useChatSessionStore((s) => s.dismissNotice);
  const syncTrigger = useChatSessionStore((s) => s.syncTriggerBySession[sessionId] || 0);
  const setSessionMetrics = useChatSessionStore((s) => s.setSessionMetrics);

  const groups = useLayoutStore((s) => s.groups);
  const splitGroup = useLayoutStore((s) => s.splitGroup);
  const addTabToGroup = useLayoutStore((s) => s.addTabToGroup);
  const closeSplitPane = useLayoutStore((s) => s.closeSplitPane);
  const registeredPaneTypes = useSlotRegistry((s) => s.paneTypes);
  const contextMenuContribs = useSlotRegistry((s) => s.bySlot['context-menu.item']);
  const sharedAssets = useIntrospectionStore(
    (s) => s.snapshot?.runtimeAssetsByAdapter?.[adapterId]?.assets
  );

  const runtimeAssets = profileId ? accounts.assets : sharedAssets;

  const draft = chatDrafts.get(sessionId);
  const [input, setInput] = useState(state.initialPrompt ?? draft?.input ?? '');
  const [authCode, setAuthCode] = useState('');
  const [quickAsk, setQuickAsk] = useState<QuickAsk | null>(null);
  const [attachedImages, setAttachedImages] = useState<string[]>(draft?.images ?? []);
  const [attachedLinks, setAttachedLinks] = useState<AttachedWebLink[]>(draft?.links ?? []);
  const [mentionedConversations, setMentionedConversations] = useState<MentionedConversation[]>(draft?.mentions ?? []);
  React.useLayoutEffect(() => {
    if (input || attachedImages.length || attachedLinks.length || mentionedConversations.length) {
      chatDrafts.set(sessionId, { input, images: attachedImages, links: attachedLinks, mentions: mentionedConversations });
    } else chatDrafts.delete(sessionId);
  }, [sessionId, input, attachedImages, attachedLinks, mentionedConversations]);
  const [adminPolicy, setAdminPolicy] = useState<AdminPolicySnapshot | null>(null);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [usageSession, setUsageSession] = useState<string>();
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const [folderMenuOpen, setFolderMenuOpen] = useState(false);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [dragOverlayKind, setDragOverlayKind] = useState<'file' | 'link' | 'conversation' | null>(null);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionItems, setMentionItems] = useState<MentionFileEntry[]>([]);
  const [queueCardCollapsed, setQueueCardCollapsed] = useState(false);
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const [editingQueueText, setEditingQueueText] = useState('');
  const [pendingSwitch, setPendingSwitch] = useState<{ model: string; effort: string; label: string } | null>(null);

  const nearBottom = useRef(true);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const referencePick = useRef<symbol | null>(null);
  React.useLayoutEffect(() => () => { referencePick.current = null; },
    [sessionId, adapterId, profileId, externalSessionId, state.cwd, isRunning]);
  const modelBtnRef = useRef<HTMLButtonElement | null>(null);
  const plusBtnRef = useRef<HTMLButtonElement | null>(null);
  const scrollFadeTimerRef = useRef<number | null>(null);
  const dragDepthRef = useRef(0);
  const isComposingRef = useRef(false);
  const compositionDataRef = useRef('');
  const compositionFlushResolverRef = useRef<((committedValue: string) => void) | null>(null);
  const postSubmitGuardUntilRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    void ctx.rpc
      .invoke<AdminPolicySnapshot>('pane-chat:getAdminPolicy')
      .then((pol) => {
        if (!cancelled && pol) setAdminPolicy(pol);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [ctx.rpc]);

  // Listen for sidebar context menu "현재 채팅에 멘션하기"
  useEffect(() => {
    const unsub = ctx.bus.subscribe<{
      groupId?: string | null;
      conversation?: MentionedConversation;
    }>('chat:mention-conversation', (env) => {
      const p = env.payload;
      if (!p?.conversation?.conversationId) return;
      if (p.groupId && p.groupId !== groupId) return;
      const focusedGrp = useLayoutStore.getState().groups[groupId];
      if (focusedGrp && focusedGrp.activeTabId !== tab.id) return;
      setMentionedConversations((prev) =>
        prev.some((c) => c.conversationId === p.conversation!.conversationId)
          ? prev
          : [...prev, p.conversation!]
      );
      requestAnimationFrame(() => textareaRef.current?.focus());
    });
    return () => {
      void unsub();
    };
  }, [ctx.bus, groupId, tab.id]);

  const appendDraft = React.useCallback((text: string) => {
    const editor = textareaRef.current;
    if (!editor || isComposingRef.current || editor.value.trimStart().startsWith('/')) return false;
    setInput(prev => prev ? prev + '\n\n' + text : text);
    requestAnimationFrame(() => textareaRef.current?.focus());
    return true;
  }, []);

  useEffect(() => {
    const off = watchReviews(ctx, tab.id, appendDraft);
    return () => { void off(); };
  }, [ctx, tab.id, appendDraft]);

  useEffect(() => { setQuickAsk(null); }, [sessionId]);

  // Keep backend sessionWorkflows map synced for restored/switched tabs
  useEffect(() => {
    if (!sessionId) return;
    void ctx.rpc
      .invoke(ORCHESTRATOR_RPC.SESSION_WORKFLOW_SET, {
        tabSessionId: sessionId,
        workflowId: state.workflowId || 'default',
      })
      .catch(() => {});
  }, [ctx.rpc, sessionId, state.workflowId]);

  // Consume one-shot initialPrompt (e.g. from X-Ray "Ask Agent") so it does not repeat on reload
  useEffect(() => {
    if (state.initialPrompt) {
      setInput(state.initialPrompt);
      updateState({ initialPrompt: undefined });
      textareaRef.current?.focus();
    }
  }, [state.initialPrompt, updateState]);

  // Listen for `chat:prefill-prompt` from Plugin Studio / UI X-Ray "이 플러그인 수정 에이전트에 묻기"
  useEffect(() => {
    const unsub = ctx.bus.subscribe<{
      groupId?: string | null;
      tabId?: string | null;
      cwd?: string;
      prompt?: string;
    }>('chat:prefill-prompt', (env) => {
      const p = env.payload;
      if (!p?.prompt) return;
      if (p.tabId && p.tabId !== tab.id) return;
      if (!p.tabId && p.groupId && p.groupId !== groupId) return;
      setInput(p.prompt);
      if (p.cwd && !locked) {
        updateState({
          cwd: p.cwd,
          ...(p.cwd !== state.cwd ? { projectLabel: undefined } : {}),
        });
      }
      requestAnimationFrame(() => textareaRef.current?.focus());
    });
    return () => {
      void unsub();
    };
  }, [ctx.bus, groupId, locked, state.cwd, tab.id, updateState]);

  const activeStreamingMessage = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].streaming) return messages[i];
    }
    return messages[messages.length - 1];
  }, [messages]);
  const last = messages.at(-1);
  const lastMsgKey = [messages.length, last?.id, last?.role, last?.text, last?.blocks?.length].join(':');
  const previousTrigger = useRef(syncTrigger);
  useEffect(() => {
    const el = scrollRef.current;
    const explicit = previousTrigger.current !== syncTrigger;
    previousTrigger.current = syncTrigger;
    if (el && (explicit || nearBottom.current)) {
      nearBottom.current = true;
      el.scrollTop = el.scrollHeight;
    }
  }, [
    syncTrigger,
    lastMsgKey,
    queuedPrompts.length,
    activeStreamingMessage?.text,
    activeStreamingMessage?.thinking,
    activeStreamingMessage?.blocks?.length,
    activeStreamingMessage?.focus,
    permissionPrompt?.requestId,
  ]);

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(160, Math.max(32, ta.scrollHeight))}px`;
  }, [input]);

  useEffect(() => {
    setSlashDismissed(false);
    setSlashIndex(0);
    setMentionDismissed(false);
    setMentionIndex(0);
  }, [input]);

  useEffect(() => {
    if (!modeMenuOpen && !plusMenuOpen) return;
    const onClick = () => {
      setModeMenuOpen(false);
      setPlusMenuOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { onClick(); textareaRef.current?.focus(); }
    };
    window.addEventListener('click', onClick);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('click', onClick);
      window.removeEventListener('keydown', escape);
    };
  }, [modeMenuOpen, plusMenuOpen]);

  useEffect(() => {
    return () => {
      if (scrollFadeTimerRef.current !== null) window.clearTimeout(scrollFadeTimerRef.current);
    };
  }, []);

  const lastSyncAt = useRef(0);
  const lastTrigger = useRef(0);
  useEffect(() => {
    if (!externalSessionId || !adapterAvailable) return;
    const force = syncTrigger > lastTrigger.current;
    lastTrigger.current = syncTrigger;
    lastSyncAt.current = Date.now();
    void useChatSessionStore.getState().syncSessionFromDisk(sessionId, adapterId, externalSessionId, { force });
  }, [adapterAvailable, adapterId, externalSessionId, sessionId, syncTrigger]);

  useEffect(() => {
    if (!active || !externalSessionId || !adapterAvailable) return;
    const refresh = () => {
      const now = Date.now();
      if (now - lastSyncAt.current < 2000) return;
      lastSyncAt.current = now;
      void useChatSessionStore.getState().syncSessionFromDisk(sessionId, adapterId, externalSessionId);
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [active, adapterAvailable, adapterId, externalSessionId, sessionId]);

  useEffect(() => {
    if (!externalSessionId || !adapterAvailable) return;
    const unsub = ctx.bus.subscribe<{
      adapterId: string; conversationId: string; tabSessionId?: string; revision?: string;
    }>('agent:transcript-updated', ({ payload }) => {
      if (payload?.adapterId !== adapterId || payload.conversationId !== externalSessionId) return;
      void useChatSessionStore.getState().syncSessionFromDisk(sessionId, adapterId, externalSessionId, { force: true });
    });
    return () => { void unsub(); };
  }, [adapterAvailable, adapterId, ctx.bus, externalSessionId, sessionId]);

  useEffect(() => {
    if (!externalSessionId || !adapterAvailable) return;
    let cancelled = false;
    const initialMetrics = useChatSessionStore.getState().metricsBySession[sessionId];
    void ctx.rpc
      .invoke<SessionMetrics | null>(agentRpc(adapterId, 'sessions.watch'), {
        tabSessionId: sessionId,
        conversationId: externalSessionId,
      })
      .then((watched) => {
        if (cancelled || !watched || watched.conversationId !== externalSessionId) return;
        const current = useChatSessionStore.getState().metricsBySession[sessionId];
        // A disk load can win the race with watch. Fill only missing runtime fields.
        setSessionMetrics(sessionId, current && current !== initialMetrics
          ? withRuntimeMetrics(current, watched) : watched);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      void ctx.rpc.invoke(agentRpc(adapterId, 'sessions.unwatch'), { tabSessionId: sessionId }).catch(() => {});
    };
  }, [adapterAvailable, adapterId, ctx.rpc, externalSessionId, sessionId, setSessionMetrics]);

  const modelFamilies = useMemo(() => groupModelsIntoFamilies(availableModels), [availableModels]);

  // Migrate any legacy `'default'` / unset model or effort on open tabs to concrete adapter selections
  useEffect(() => {
    if (modelFamilies.length === 0 || (profileCatalog && !accounts.models && !accounts.error)) return;
    const needsModelMigration = !state.model || state.model === 'default';
    const activeFam = needsModelMigration
      ? null
      : modelFamilies.find(
          (f) => f.variants.some((v) => v.value === state.model) || f.resolvedModel === state.model
        ) || null;
    const needsEffortMigration =
      Boolean(activeFam?.defaultVariantEffort) && (!state.effort || state.effort === 'default');
    if (!needsModelMigration && !needsEffortMigration) return;

    const adapterCfg = (usePluginConfigStore.getState().configsByPlugin[adapterId] || {}) as {
      defaultModel?: string;
      defaultEffort?: string;
    };
    const resolved = resolveConcreteModelSelection({
      models: availableModels,
      currentModel: needsModelMigration ? undefined : state.model,
      currentEffort: needsEffortMigration ? undefined : state.effort,
      preferredModel: adapterCfg.defaultModel,
      preferredEffort: adapterCfg.defaultEffort,
    });
    const patch: Partial<ChatTabState> = {};
    if (needsModelMigration && resolved.model && resolved.model !== state.model) {
      patch.model = resolved.model;
    }
    if ((needsModelMigration || needsEffortMigration) && resolved.effort !== state.effort) {
      patch.effort = resolved.effort;
    }
    if (Object.keys(patch).length > 0) {
      updateState(patch);
    }
  }, [adapterId, profileCatalog, accounts.models, accounts.error, availableModels, modelFamilies, state.effort, state.model, updateState]);

  const allSlashItems = useMemo<SlashCommandItem[]>(() => {
    const items: SlashCommandItem[] = [...BUILTIN_SLASH_COMMANDS];
    const seen = new Set(items.map((i) => i.command.toLowerCase()));
    const builtinSet = new Set(BUILTIN_SLASH_COMMANDS.map((i) => i.command.toLowerCase()));

    if (!seen.has('/btw')) {
      seen.add('/btw');
      items.push({ command: '/btw', description: '본 대화와 분리된 짧은 곁질문', category: '내장 명령' });
    }
    // Merge live official commands/skills announced by `agy acp`
    for (const acpCmd of availableCommands) {
      const cmd = acpCmd.name.startsWith('/') ? acpCmd.name : `/${acpCmd.name}`;
      const key = cmd.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({
        command: cmd,
        description: acpCmd.description || 'agy 명령어 · 스킬',
        category: builtinSet.has(key) ? '내장 명령' : '스킬',
      });
    }

    if (Array.isArray(runtimeAssets)) {
      for (const asset of runtimeAssets) {
        if (asset.kind !== 'skill' || !asset.enabled) continue;
        const cmd = `/${asset.name}`;
        if (seen.has(cmd.toLowerCase())) continue;
        seen.add(cmd.toLowerCase());
        items.push({
          command: cmd,
          description: asset.description || '설치된 agy 스킬',
          category: '스킬',
        });
      }
    }
    return items;
  }, [availableCommands, runtimeAssets]);

  const slashMatch = useMemo(() => {
    if (slashDismissed) return null;
    const m = input.match(/^\/([^\s\n]*)$/);
    return m ? m[1].toLowerCase() : null;
  }, [input, slashDismissed]);

  const filteredSlashItems = useMemo(() => {
    if (slashMatch === null) return [];
    if (!slashMatch) return allSlashItems;
    return allSlashItems.filter(
      (item) =>
        item.command.toLowerCase().includes(slashMatch) ||
        item.description.toLowerCase().includes(slashMatch)
    );
  }, [allSlashItems, slashMatch]);

  const slashMenuOpen = slashMatch !== null && filteredSlashItems.length > 0;

  // `@` workspace file/folder mention detection & live listing
  const mentionMatch = useMemo(() => {
    if (mentionDismissed || slashMenuOpen) return null;
    const m = input.match(/(?:^|\s)@([^\s\n]*)$/);
    return m ? m[1] : null;
  }, [input, mentionDismissed, slashMenuOpen]);

  useEffect(() => {
    if (mentionMatch === null) {
      setMentionItems([]);
      return;
    }
    let cancelled = false;
    void ctx.rpc
      .invoke<MentionFileEntry[]>('pane-chat:listFiles', {
        cwd: state.cwd,
        query: mentionMatch,
        limit: 16,
      })
      .then((res) => {
        if (!cancelled && Array.isArray(res)) {
          setMentionItems(res);
          setMentionIndex(0);
        }
      })
      .catch(() => {
        if (!cancelled) setMentionItems([]);
      });
    return () => {
      cancelled = true;
    };
  }, [ctx.rpc, mentionMatch, state.cwd]);

  const mentionMenuOpen = mentionMatch !== null && mentionItems.length > 0;

  const selectMentionItem = (entry: MentionFileEntry) => {
    const nextInput = input.replace(/@([^\s\n]*)$/, `@${entry.relPath} `);
    setInput(nextInput);
    setMentionDismissed(true);
    if (!entry.isDir) {
      setAttachedImages((prev) => Array.from(new Set([...prev, entry.fullPath])));
    } else if (entry.fullPath !== state.cwd) {
      const nextDirs = Array.from(new Set([...(state.addDirs || []), entry.fullPath]));
      updateState({ addDirs: nextDirs });
    }
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const triggerMentionFromMenu = () => {
    setPlusMenuOpen(false);
    setMentionDismissed(false);
    setInput((prev) => {
      if (/(?:^|\s)@$/.test(prev)) return prev;
      return prev && !/\s$/.test(prev) ? `${prev} @` : `${prev}@`;
    });
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const triggerSlashFromMenu = () => {
    setPlusMenuOpen(false);
    setSlashDismissed(false);
    setInput((prev) => (prev.startsWith('/') ? prev : '/'));
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const triggerBrowserFromMenu = () => {
    setPlusMenuOpen(false);
    if (registeredPaneTypes['webview']) {
      splitGroup(groupId, 'h', 'webview');
    } else {
      setInput('/browser ');
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
  };

  const selectSlashItem = (item: SlashCommandItem) => {
    setInput(`${item.command} `);
    setSlashDismissed(true);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  // Apply side effects only after any cache-reset confirmation.
  const commitModelSwitch = (model: string, effort: string) => {
    const { patch, notice } = resolveModelSwitch(state, model, effort);
    updateState(patch);
    if (patch.orchestrationMode) {
      const prefs = { orchestrationMode: patch.orchestrationMode, moonshotBoost: state.moonshotBoost };
      void ctx.rpc.invoke(ORCHESTRATOR_RPC.SESSION_MODE_SET, {
        tabSessionId: sessionId,
        ...prefs,
      }).catch(() => {});
      if (externalSessionId) saveSessionOrchestrationPref(externalSessionId, prefs);
    }
    if (notice) useChatSessionStore.getState().showInfoNotice(sessionId, notice);
  };

  // Independent `warnOnCacheReset` — works even when `hud-token-bar` plugin is OFF (mandatory fix c)
  const requestSwitchModel = (modelValue: string, effort?: string) => {
    setModelMenuOpen(false);
    const nextEffort = effort && effort !== 'default' ? effort : '';
    const curEffort = state.effort && state.effort !== 'default' ? state.effort : '';
    const needsCoordinator = isReadonlyOrchestratorModel(modelValue) &&
      (state.agentProfile !== READONLY_ORCHESTRATOR_AGENT_PROFILE || state.orchestrationMode === 'solo');
    if (modelValue === state.model && nextEffort === curEffort && !needsCoordinator) return;
    const ctxTokens = metrics?.currentContext ?? 0;
    const modelChanged = modelValue !== state.model;
    if (cfg.warnOnCacheReset !== false && modelChanged && ctxTokens > 5000) {
      const baseLabel = formatModelDisplayLabel(
        modelValue,
        availableModels,
        currentAdapter?.shortLabel ||
          (adapterId === 'agent-claude' ? 'Claude' : adapterId === 'agent-codex' ? 'Codex' : 'agy')
      );
      const label = nextEffort
        ? `${baseLabel} · ${EFFORT_LABELS[nextEffort] || nextEffort}`
        : baseLabel;
      setPendingSwitch({ model: modelValue, effort: nextEffort, label });
    } else {
      commitModelSwitch(modelValue, nextEffort);
    }
  };

  const handleRefreshModels = async () => {
    setRefreshingModels(true);
    try {
      if (profileId) accounts.refresh();
      else await refreshModels(true, adapterId);
    } finally {
      setRefreshingModels(false);
    }
  };

  const handleSwitchAdapter = (nextAdapterId: string) => {
    if (nextAdapterId === adapterId || locked) return;
    void ctx.rpc.invoke(agentRpc(adapterId, 'sessions.close'), { tabSessionId: sessionId }).catch(() => {});
    const nextModels = useChatSessionStore.getState().availableModelsByAdapter[nextAdapterId] ?? [];
    const nextCfg = (usePluginConfigStore.getState().configsByPlugin[nextAdapterId] || {}) as {
      defaultModel?: string;
      defaultEffort?: string;
      defaultMode?: ChatMode;
      localPermission?: ChatMode;
    };
    const resolved = supportsProfiles(nextAdapterId) ? { model: 'default', effort: 'default' } : resolveConcreteModelSelection({
      models: nextModels,
      preferredModel: nextCfg.defaultModel,
      preferredEffort: nextCfg.defaultEffort,
    });
    const nextDefaultMode = nextCfg.defaultMode ?? nextCfg.localPermission;
    const syncedMode =
      nextAdapterId === 'agent-pi'
        ? (nextDefaultMode ?? ('auto' as const))
        : nextDefaultMode;
    updateState({
      adapterId: nextAdapterId,
      ...(isReadonlyOrchestratorModel(state.model) && state.agentProfile === READONLY_ORCHESTRATOR_AGENT_PROFILE
        ? { agentProfile: undefined }
        : {}),
      profileId: cfg.defaultProfiles?.[nextAdapterId],
      piHarness: nextAdapterId === 'agent-pi' ? 'efficiency' : undefined,
      ...(syncedMode ? { mode: syncedMode } : {}),
      model: resolved.model,
      effort: resolved.effort,
      externalSessionId: null,
      agyConversationId: null,
    });
    if (!supportsProfiles(nextAdapterId)) void refreshModels(false, nextAdapterId);
  };

  const folderPick = useRef<symbol | null>(null);
  const selectFolder = (dir: string) => {
    if (locked || !dir) return;
    markFolderHandled(sessionId);
    recordRecentFolder(dir);
    updateState({ cwd: dir, projectLabel: undefined });
  };

  const handlePickCwd = async () => {
    if (locked) return;
    const request = Symbol();
    folderPick.current = request;
    setPlusMenuOpen(false);
    try {
      const dir = await ctx.rpc.invoke<string | null>('pane-chat:pickDirectory');
      if (dir && folderPick.current === request) selectFolder(dir);
    } catch {
      // ignore
    }
  };

  const handlePickFiles = async () => {
    setPlusMenuOpen(false);
    try {
      const files = await ctx.rpc.invoke<string[]>('pane-chat:pickFiles');
      if (Array.isArray(files) && files.length > 0) {
        setAttachedImages((prev) => Array.from(new Set([...prev, ...files])));
      }
    } catch {
      // ignore
    }
  };

  const handlePickReference = async () => {
    setPlusMenuOpen(false);
    const pick = Symbol();
    referencePick.current = pick;
    try {
      const text = await ctx.rpc.invoke<string | null>('agent-pi:reference.pick');
      if (!text || referencePick.current !== pick) return;
      if (!appendDraft(text + '\n\n')) ctx.ui.toast('일반 메시지 초안에서 다시 시도하세요.', 'warn');
    } catch {
      if (referencePick.current === pick) ctx.ui.toast('32 KiB 이하의 UTF-8 텍스트 파일을 선택하세요.', 'warn');
    }
  };

  const handleAddExtraDir = async () => {
    setPlusMenuOpen(false);
    try {
      const dir = await ctx.rpc.invoke<string | null>('pane-chat:pickDirectory');
      if (dir && dir !== state.cwd) {
        const next = Array.from(new Set([...(state.addDirs || []), dir]));
        updateState({ addDirs: next });
      }
    } catch {
      // ignore
    }
  };

  const handleRemoveAddDir = (dir: string) => {
    const next = (state.addDirs || []).filter((d) => d !== dir);
    updateState({ addDirs: next.length > 0 ? next : undefined });
  };

  const attachWebLink = (url: string, hostname: string, immediateTitle?: string) => {
    const cleanImmediate = immediateTitle?.trim();
    const initialTitle = cleanImmediate || fallbackLinkTitle(url);
    const needsResolve = !cleanImmediate;

    setAttachedLinks((prev) => {
      if (prev.some((l) => l.url === url)) return prev;
      return [...prev, { url, title: initialTitle, hostname, loading: needsResolve }];
    });

    if (needsResolve) {
      void ctx.rpc
        .invoke<{ url: string; title: string | null }>('pane-chat:resolveLinkTitle', { url })
        .then((res) => {
          setAttachedLinks((prev) =>
            prev.map((item) =>
              item.url === url
                ? {
                    ...item,
                    title: res?.title?.trim() || item.title,
                    loading: false,
                  }
                : item
            )
          );
        })
        .catch(() => {
          setAttachedLinks((prev) =>
            prev.map((item) => (item.url === url ? { ...item, loading: false } : item))
          );
        });
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imageItems = items.filter((it) => it.kind === 'file' && it.type.startsWith('image/'));
    if (imageItems.length === 0) {
      // Resolve standalone pasted URLs into titled link chips identically to dragged links
      const plain = e.clipboardData?.getData('text/plain') || '';
      const pastedUrl = extractStandalonePastedUrl(plain);
      if (pastedUrl) {
        e.preventDefault();
        attachWebLink(pastedUrl.url, pastedUrl.hostname);
      }
      return;
    }

    const hasPlainText = items.some((it) => it.kind === 'string' && it.type === 'text/plain');
    if (!hasPlainText) e.preventDefault();

    for (const item of imageItems) {
      const file = item.getAsFile();
      if (!file) continue;
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = typeof reader.result === 'string' ? reader.result : '';
        if (!dataUrl) return;
        void ctx.rpc
          .invoke<string | null>('pane-chat:saveClipboardImage', {
            dataUrl,
            ext: file.type.split('/')[1] || 'png',
          })
          .then((savedPath) => {
            if (savedPath) {
              setAttachedImages((prev) => Array.from(new Set([...prev, savedPath])));
            }
          })
          .catch(() => {});
      };
      reader.readAsDataURL(file);
    }
  };

  const openExternalSafe = async (url: string) => {
    const linkCmd = useCommandRegistry.getState().commands['link:open'];
    if (linkCmd) {
      await ctx.commands.execute('link:open', { url });
      return;
    }
    try {
      await ctx.rpc.invoke('pane-chat:openExternal', { url });
    } catch {
      // ignore
    }
  };

  const handleSubmit = async (e?: React.FormEvent, delivery?: ChatPromptDeliveryOption) => {
    e?.preventDefault();
    if (profiled && !externalSessionId && !accounts.current) {
      manageProfiles();
      return;
    }
    if (profileCatalog && !externalSessionId && (!state.model || state.model === 'default')) {
      ctx.ui.toast('이 계정의 모델 목록을 확인 중입니다.', 'info');
      return;
    }
    if (!isRunning && piSelectionMissing) {
      ctx.ui.toast('현재 구독에서 사용할 모델과 추론 모드를 다시 선택해 주세요.', 'warn');
      return;
    }
    const ta = textareaRef.current;

    // Flush active macOS dictation / multi-word IME composition BEFORE reading `ta.value`
    // so pressing Send right after speaking quickly never cuts the last 1-2 dictated words.
    const composingNow = isComposingRef.current;
    const compData = compositionDataRef.current;
    const isShortHangulSyllable =
      compData.length <= 2 && /[\u1100-\u11FF\u3130-\u318F\uAC00-\uD7A3]/.test(compData);

    let raw = ta?.value ?? input;
    if (composingNow && ta && !isShortHangulSyllable) {
      raw = await new Promise<string>((resolve) => {
        let settled = false;
        const finish = (val: string) => {
          if (settled) return;
          settled = true;
          compositionFlushResolverRef.current = null;
          resolve(val);
        };
        compositionFlushResolverRef.current = finish;
        ta.blur();
        setTimeout(() => finish(textareaRef.current?.value ?? raw), 45);
      });
    }

    const question = btwQuestion(raw);
    if (question !== null) {
      if (!adapterAvailable || question.length > 4000) {
        ctx.ui.toast('활성 모델에서 4,000자 이내의 곁질문을 입력하세요.', 'warn');
        return;
      }
      if (quickAsk || !question || attachedImages.length || attachedLinks.length || mentionedConversations.length) {
        ctx.ui.toast(quickAsk ? '먼저 열린 곁질문을 닫아 주세요.' :
          !question ? '/btw 뒤에 질문을 입력하세요.' : '곁질문은 첨부 없는 텍스트만 보냅니다.', 'warn');
        return;
      }
      setQuickAsk({ question, adapterId, profileId, cwd: state.cwd, model: state.model, effort: state.effort });
      setInput('');
      return;
    }
    const formattedText = formatPromptWithMentions(raw, attachedLinks, mentionedConversations);
    if (!formattedText && attachedImages.length === 0) return;

    // Force macOS Korean IME to terminate any in-flight composition cleanly so no ghost syllable leaks back
    chatDrafts.delete(sessionId);
    postSubmitGuardUntilRef.current = Date.now() + 80;
    if (isComposingRef.current && ta) {
      isComposingRef.current = false;
      compositionDataRef.current = '';
      ta.blur();
      ta.value = '';
      setInput('');
      requestAnimationFrame(() => {
        if (textareaRef.current) {
          textareaRef.current.value = '';
          textareaRef.current.focus();
        }
      });
    } else {
      setInput('');
      if (ta) ta.value = '';
      if (composingNow && ta) {
        requestAnimationFrame(() => textareaRef.current?.focus());
      }
    }

    const imgs = [...attachedImages];
    setAttachedImages([]);
    setAttachedLinks([]);
    setMentionedConversations([]);
    // Only a composer submission resets human-input counters. Do not duplicate
    // private message bodies, review attachments or quoted answers into the directory.
    await ctx.rpc.invoke(ORCHESTRATOR_RPC.SESSION_HUMAN_INPUT, { tabSessionId: sessionId }).catch(() => {});
    await sendPrompt(groupId, tab.id, state, formattedText, imgs, delivery);
  };

  const jump = (target: string) => {
    void followTabLink(ctx, sessionId, target).catch(() => false).then(opened => {
      if (!opened) ctx.ui.toast('연결된 탭을 찾을 수 없습니다. 다른 세션은 열지 않았습니다.', 'warn');
    });
  };

  const handleMarkdownClick = (e: React.MouseEvent) => {
    const anchor = (e.target as HTMLElement | null)?.closest('a');
    if (!anchor) return;
    const href = anchor.getAttribute('href');
    const target = tabLinkId(href || '');
    if (target) {
      e.preventDefault();
      e.stopPropagation();
      jump(target);
      return;
    }
    if (href && /^https?:\/\//i.test(href)) {
      e.preventDefault();
      void openExternalSafe(href);
    }
  };

  const handleDragEnter = (e: React.DragEvent) => {
    if (useLayoutStore.getState().draggedTab) return;
    const kind = detectChatDragKind(e.dataTransfer);
    if (!kind) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragOverlayKind(kind);
  };

  const handleDragOver = (e: React.DragEvent) => {
    if (useLayoutStore.getState().draggedTab) return;
    const kind = detectChatDragKind(e.dataTransfer);
    if (!kind) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (dragOverlayKind !== kind) setDragOverlayKind(kind);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    if (useLayoutStore.getState().draggedTab) return;
    const kind = detectChatDragKind(e.dataTransfer);
    if (!kind) return;
    const related = e.relatedTarget as Node | null;
    if (!related || !e.currentTarget.contains(related)) {
      dragDepthRef.current = 0;
      setDragOverlayKind(null);
      return;
    }
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDragOverlayKind(null);
    }
  };

  const handleDrop = async (e: React.DragEvent) => {
    if (useLayoutStore.getState().draggedTab) return;

    // 1) Sidebar conversation drag -> mention conversation in message box
    const convJson = e.dataTransfer.getData(SIDEBAR_CONVERSATION_MIME) || '';
    if (convJson) {
      const conv = parseDraggedConversationJson(convJson);
      if (conv) {
        e.preventDefault();
        e.stopPropagation();
        dragDepthRef.current = 0;
        setDragOverlayKind(null);
        setMentionedConversations((prev) =>
          prev.some((c) => c.conversationId === conv.conversationId) ? prev : [...prev, conv]
        );
        requestAnimationFrame(() => textareaRef.current?.focus());
        return;
      }
    }

    const rawUriList = e.dataTransfer.getData('text/uri-list') || '';
    const hasFileUriFallback = parseFileUriList(rawUriList).length > 0 || /data:image\//i.test(rawUriList);
    const hasFiles = hasExternalFilePayload(e.dataTransfer) || hasFileUriFallback;

    // 2) Dragged web link -> show resolved page title just like pasted links
    if (!hasFiles) {
      const draggedLink = extractWebLinkFromDragData({
        mozUrl: e.dataTransfer.getData('text/x-moz-url') || '',
        html: e.dataTransfer.getData('text/html') || '',
        uriList: rawUriList,
        plain: e.dataTransfer.getData('text/plain') || '',
      });
      if (draggedLink) {
        e.preventDefault();
        e.stopPropagation();
        dragDepthRef.current = 0;
        setDragOverlayKind(null);
        attachWebLink(draggedLink.url, draggedLink.hostname, draggedLink.title);
        requestAnimationFrame(() => textareaRef.current?.focus());
        return;
      }
      dragDepthRef.current = 0;
      setDragOverlayKind(null);
      return;
    }

    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setDragOverlayKind(null);

    const bridge = getDeskKernelBridge();
    const droppedFiles = Array.from(e.dataTransfer.files || []);
    const localPaths: string[] = [];
    const memoryImages: File[] = [];

    for (const file of droppedFiles) {
      const electronPath = bridge?.files?.getPathForFile?.(file) || '';
      const legacyPath = (file as File & { path?: string }).path || '';
      const resolved = electronPath || legacyPath;
      if (resolved) {
        localPaths.push(resolved);
      } else if (file.type.startsWith('image/')) {
        memoryImages.push(file);
      }
    }

    // Fallback: parse `file://` or `data:image/` URIs when dragged from browsers or apps without File list
    const inlineDataUrls: Array<{ dataUrl: string; ext: string }> = [];
    if (localPaths.length === 0 && memoryImages.length === 0) {
      const uriList = e.dataTransfer.getData('text/uri-list') || '';
      for (const p of parseFileUriList(uriList)) {
        localPaths.push(p);
      }
      const dataUriMatch = uriList.match(/data:image\/([a-z0-9+.-]+);base64,[A-Za-z0-9+/=]+/i);
      if (dataUriMatch) {
        inlineDataUrls.push({ dataUrl: dataUriMatch[0], ext: dataUriMatch[1].split('+')[0] || 'png' });
      } else {
        const html = e.dataTransfer.getData('text/html') || '';
        const htmlDataMatch = html.match(/src=["'](data:image\/([a-z0-9+.-]+);base64,[^"']+)["']/i);
        if (htmlDataMatch) {
          inlineDataUrls.push({ dataUrl: htmlDataMatch[1], ext: htmlDataMatch[2].split('+')[0] || 'png' });
        }
      }
    }

    const nextFilePaths: string[] = [];
    const nextDirPaths: string[] = [];

    if (localPaths.length > 0) {
      try {
        const inspected = await ctx.rpc.invoke<
          Array<{ path: string; exists: boolean; isDir: boolean; isImage: boolean; name: string }>
        >('pane-chat:inspectPaths', { paths: Array.from(new Set(localPaths)) });
        if (Array.isArray(inspected)) {
          for (const item of inspected) {
            if (!item.exists) continue;
            if (item.isDir) {
              if (item.path !== state.cwd) nextDirPaths.push(item.path);
            } else {
              nextFilePaths.push(item.path);
            }
          }
        }
      } catch {
        nextFilePaths.push(...localPaths);
      }
    }

    for (const file of memoryImages) {
      const dataUrl = await readFileAsDataUrl(file);
      if (!dataUrl || !dataUrl.startsWith('data:image/')) continue;
      try {
        const saved = await ctx.rpc.invoke<string | null>('pane-chat:saveClipboardImage', {
          dataUrl,
          ext: file.type.split('/')[1]?.split('+')[0] || 'png',
        });
        if (saved) nextFilePaths.push(saved);
      } catch {
        // ignore save error
      }
    }

    for (const inlineImg of inlineDataUrls) {
      try {
        const saved = await ctx.rpc.invoke<string | null>('pane-chat:saveClipboardImage', inlineImg);
        if (saved) nextFilePaths.push(saved);
      } catch {
        // ignore save error
      }
    }

    if (nextFilePaths.length > 0) {
      setAttachedImages((prev) => Array.from(new Set([...prev, ...nextFilePaths])));
    }
    if (nextDirPaths.length > 0) {
      const mergedDirs = Array.from(new Set([...(state.addDirs || []), ...nextDirPaths]));
      updateState({ addDirs: mergedDirs });
    }
    if (nextFilePaths.length > 0 || nextDirPaths.length > 0) {
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
  };

  const colMaxWidthClass =
    cfg.chatWidth === 'wide' ? 'max-w-none' : cfg.chatWidth === 'medium' ? 'max-w-[960px]' : 'max-w-[840px]';

  const activeModelFamily = useMemo(() => {
    if (state.model && state.model !== 'default') {
      return (
        modelFamilies.find((f) => f.variants.some((v) => v.value === state.model)) ||
        modelFamilies.find((f) => f.resolvedModel === state.model) ||
        null
      );
    }
    return modelFamilies.find((f) => f.isDefault) || modelFamilies[0] || null;
  }, [modelFamilies, state.model]);

  const combinedQuota = useMemo(
    () =>
      selectHudQuotaView({
        adapterId,
        model: state.model,
        accountQuotaByAdapter,
        legacyAgyQuota,
        metrics,
      }),
    [accountQuotaByAdapter, adapterId, legacyAgyQuota, metrics, state.model]
  );

  const profileQuota = accountQuotaByAdapter[adapterId]?.accounts?.find(a => a.homePath === accounts.current?.homePath);
  const hudQuotaView = profileId && accountQuotaByAdapter[adapterId]?.accounts
    ? { ...combinedQuota, buckets: profileQuota?.buckets ?? [], updatedAt: profileQuota?.updatedAt ?? null,
        title: 'Codex · ' + (accounts.current?.label ?? '계정 확인 필요') }
    : combinedQuota;

  const currentModelLabel = piSelectionMissing ? '모델 다시 선택' : formatModelDisplayLabel(
    state.model,
    availableModels,
    currentAdapter?.shortLabel || (adapterId === 'agent-claude' ? 'Claude' : adapterId === 'agent-codex' ? 'Codex' : 'agy')
  );
  const modelHasEmbeddedTier = Boolean(
    state.model && state.model !== 'default' && /-(low|medium|high|xhigh|max)$/i.test(state.model)
  );
  const displayedEffort = adapterId === 'agent-pi' && state.effort && state.effort !== 'default'
    ? state.effort
    : activeModelFamily?.isEffortSubmenu
    ? state.effort &&
      state.effort !== 'default' &&
      activeModelFamily.variants.some((v) => v.effort === state.effort)
      ? state.effort
      : activeModelFamily.defaultVariantEffort || ''
    : !activeModelFamily && !modelHasEmbeddedTier && state.effort && state.effort !== 'default'
      ? state.effort
      : '';
  const currentEffortSuffix = !piSelectionMissing && displayedEffort
    ? ` · ${EFFORT_LABELS[displayedEffort] || displayedEffort}`
    : '';
  const specialized = pi && state.piHarness !== 'efficiency'
    ? PI_HARNESS_MODES.find(option => option.id === state.piHarness)
    : undefined;
  const harnessSuffix = specialized ? ` · ${specialized.label}` : '';
  const modes = pi ? PI_MODES : MODE_OPTIONS;
  const mode = pi && state.mode === 'turbo' ? 'accept-edits' : state.mode;
  const currentModeLabel = modes.find(m => m.value === mode)?.label || '실행 모드';
  const readonlyModel = isReadonlyOrchestratorModel(state.model) || state.agentProfile === READONLY_ORCHESTRATOR_AGENT_PROFILE;
  const starting = !locked && adapterAvailable && !errorText;
  const totalGroups = Object.keys(groups).length;
  const env: { homeDir: string; scratchDir?: string } | undefined = window.deskKernel?.env;
  const normalizeDir = (dir?: string) => (dir || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const homeDirNormalized = normalizeDir(env?.homeDir);
  const scratchDir = normalizeDir(env?.scratchDir);
  const cwdNormalized = normalizeDir(state.cwd);
  const cwdBaseName = getFolderBaseName(state.cwd) || '/';
  const isHomeCwd = Boolean(homeDirNormalized && cwdNormalized === homeDirNormalized);
  const isScratchCwd = scratchDir && (cwdNormalized === scratchDir || cwdNormalized.startsWith(scratchDir + '/'));
  React.useLayoutEffect(() => () => { folderPick.current = null; }, [sessionId, locked, state.cwd]);

  // Restore only an untouched new conversation, never an explicit project or a running session.
  useEffect(() => {
    const restore = shouldAutoRestoreRecentFolder(
      folderAutoRestoreHandledSessions, sessionId, cwdNormalized, scratchDir,
      !locked && !input && !state.initialPrompt && !state.projectLabel,
    );
    markFolderHandled(sessionId);
    if (!restore) return;
    const [last] = loadRecentFolders();
    if (last && normalizeDir(last) !== scratchDir) updateState({ cwd: last, projectLabel: undefined });
  }, [sessionId, locked, input, state.initialPrompt, state.projectLabel, scratchDir, cwdNormalized, updateState]);

  const extraFolders = useMemo(() => folderMenuOpen
    ? Object.values(groups).flatMap(group => group.tabs.flatMap(other =>
        other.id !== tab.id && other.paneType === 'chat' && typeof other.state?.cwd === 'string'
          ? [other.state.cwd] : []))
    : [], [folderMenuOpen, groups, tab.id]);

  const workspaceChipLabel = isScratchCwd
    ? '임시 작업공간'
    : isHomeCwd
      ? state.projectLabel || '홈 폴더'
      : state.projectLabel === 'CLI Project' ? state.projectLabel : cwdBaseName;
  const workspaceChipTitle = isScratchCwd
    ? '임시 작업공간 (scratch)'
    : state.projectLabel && state.projectLabel !== cwdBaseName
      ? `${state.projectLabel} · ${state.cwd}`
      : state.cwd;

  const handlePaneContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    const sel = window.getSelection()?.toString() || '';
    const extraItems: ContextMenuItemDescriptor[] = [];
    for (const entry of contextMenuContribs || []) {
      const c = entry.contribution as {
        target?: string;
        resolve?: (arg: { groupId?: string; tab?: typeof tab }) => ContextMenuItemDescriptor[];
      };
      if (c.target === 'pane-body' && typeof c.resolve === 'function') {
        try {
          extraItems.push(...c.resolve({ groupId, tab }));
        } catch {
          // isolate plugin menu error
        }
      }
    }

    const items: ContextMenuItemDescriptor[] = [
      ...(sel
        ? [
            {
              type: 'item' as const,
              label: '선택 텍스트 복사',
              icon: <Copy size={13} />,
              shortcut: '⌘C',
              onSelect: () => void navigator.clipboard.writeText(sel),
            },
            { type: 'separator' as const },
          ]
        : []),
      {
        type: 'item',
        label: '오른쪽으로 분할 (프로젝트 보기)',
        icon: <Columns2 size={13} />,
        shortcut: '⌘D',
        onSelect: () => splitGroup(groupId, 'h', registeredPaneTypes['launcher'] ? 'launcher' : 'chat'),
      },
      {
        type: 'item',
        label: '아래로 분할 (프로젝트 보기)',
        icon: <Rows2 size={13} />,
        shortcut: '⌘⇧D',
        onSelect: () => splitGroup(groupId, 'v', registeredPaneTypes['launcher'] ? 'launcher' : 'chat'),
      },
      ...(registeredPaneTypes['terminal'] || registeredPaneTypes['webview']
        ? [
            { type: 'separator' as const },
            ...(registeredPaneTypes['terminal']
              ? [
                  {
                    type: 'item' as const,
                    label: '옆에 터미널 열기',
                    icon: <Terminal size={13} />,
                    onSelect: () => splitGroup(groupId, 'h', 'terminal', { cwd: state.cwd }),
                  },
                ]
              : []),
            ...(registeredPaneTypes['webview']
              ? [
                  {
                    type: 'item' as const,
                    label: '옆에 웹사이트 열기',
                    icon: <Globe size={13} />,
                    onSelect: () => splitGroup(groupId, 'h', 'webview'),
                  },
                ]
              : []),
          ]
        : []),
      { type: 'separator' },
      {
        type: 'item',
        label: '이 창에 새 채팅 탭 추가',
        icon: <MessageSquare size={13} />,
        shortcut: '⌘N',
        onSelect: () =>
          addTabToGroup(groupId, 'chat', {
            cwd: state.cwd,
            ...(state.projectLabel ? { projectLabel: state.projectLabel } : {}),
          }),
      },
      {
        type: 'item',
        label: '/compact 컨텍스트 압축',
        icon: <Minimize2 size={13} />,
        disabled: isRunning || messages.length === 0 || !adapterAvailable,
        onSelect: () => void sendPrompt(groupId, tab.id, state, '/compact'),
      },
      ...(extraItems.length > 0 ? [{ type: 'separator' as const }, ...extraItems] : []),
      ...(totalGroups > 1
        ? [
            { type: 'separator' as const },
            {
              type: 'item' as const,
              label: '이 분할 창 닫기',
              icon: <Trash2 size={13} />,
              danger: true,
              onSelect: () => void closeSplitPane(groupId),
            },
          ]
        : []),
    ];

    ctx.ui.showContextMenu(e.clientX, e.clientY, items);
  };

  return (
    <div
      className={`relative flex-1 min-w-0 min-h-0 flex flex-col @container ${starting ? 'chat-start' : ''}`}
      style={{ background: 'var(--bg)' }}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={(e) => void handleDrop(e)}
      onContextMenu={handlePaneContextMenu}
    >
      {pi && usageSession === sessionId && (
        <PiUsageDialog metrics={metrics} running={isRunning} label={accounts.current?.label}
          onDismiss={() => setUsageSession(undefined)} />
      )}
      {dragOverlayKind && (
        <div
          className="pointer-events-none absolute inset-2 z-40 rounded-2xl border-2 border-dashed flex items-center justify-center transition-all"
          style={{
            borderColor: 'var(--accent)',
            background: 'color-mix(in srgb, var(--accent) 8%, transparent)',
          }}
        >
          <div
            className="inline-flex items-center gap-2 px-4 py-2 rounded-full text-[13px] font-medium"
            style={{
              background: 'var(--card)',
              color: 'var(--fg)',
              border: '1px solid color-mix(in srgb, var(--accent) 45%, var(--border))',
              boxShadow: 'var(--shadow-popover)',
            }}
          >
            {dragOverlayKind === 'conversation' ? (
              <>
                <MessageSquare size={15} style={{ color: 'var(--accent)' }} />
                <span>대화를 여기에 놓아 멘션</span>
              </>
            ) : dragOverlayKind === 'link' ? (
              <>
                <Globe size={15} style={{ color: 'var(--accent)' }} />
                <span>링크를 여기에 놓아 제목과 함께 추가</span>
              </>
            ) : (
              <>
                <ImageIcon size={15} style={{ color: 'var(--accent)' }} />
                <span>이미지 · 파일을 여기에 놓아 첨부</span>
              </>
            )}
          </div>
        </div>
      )}
      {/* 중앙 채팅 스크롤 영역 */}
      <div
        ref={scrollRef}
        onScroll={({ currentTarget: el }) => {
          nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
          el.classList.add('is-scrolling');
          if (scrollFadeTimerRef.current !== null) window.clearTimeout(scrollFadeTimerRef.current);
          scrollFadeTimerRef.current = window.setTimeout(() => {
            el.classList.remove('is-scrolling');
            scrollFadeTimerRef.current = null;
          }, 700);
        }}
        onClick={handleMarkdownClick}
        className="chat-scroll flex-1 min-h-0 overflow-y-auto overflow-x-hidden scroll-thin"
      >
        <div className={`${colMaxWidthClass} mx-auto w-full px-6 pt-8 pb-6 space-y-6 min-w-0`}>
          {!adapterAvailable && (
            <div
              className="rounded-2xl border px-4 py-3 flex items-center justify-between gap-3 text-xs"
              style={{
                borderColor: 'color-mix(in srgb, var(--warn) 40%, transparent)',
                background: 'color-mix(in srgb, var(--warn) 8%, var(--card))',
                color: 'var(--fg)',
              }}
            >
              <div>
                <div className="font-semibold">에이전트 어댑터({adapterId})가 비활성화되어 있습니다.</div>
                <div className="text-[11.5px] mt-0.5" style={{ color: 'var(--muted)' }}>
                  플러그인을 다시 켜면 즉시 대화를 이어갈 수 있습니다.
                </div>
              </div>
              <button
                type="button"
                onClick={() =>
                  void useIntrospectionStore.getState().sendCommand({
                    type: 'plugin:toggle',
                    pluginId: adapterId,
                    enabled: true,
                  })
                }
                className="px-3 py-1.5 rounded-lg text-[11.5px] font-medium cursor-pointer shrink-0"
                style={{ background: 'var(--accent)', color: '#fff' }}
              >
                {adapterId} 켜기
              </button>
            </div>
          )}

          {starting ? (
            <h1 className="text-center text-[24px] @[460px]:text-[28px] font-semibold tracking-[-0.03em] text-[var(--fg)]">무엇을 작업할까요?</h1>
          ) : (
            messages.map((message) => {
              const m = timelineMessage(message);
              if (!m) return null;
              return m.role === 'system' ? (
                <div key={m.id} className="flex items-center gap-3 py-1 select-none" role="status">
                  <span className="flex-1 h-px bg-[var(--border)]" />
                  <span className="text-[11px] font-medium text-[var(--muted)] whitespace-nowrap">
                    {m.text}
                  </span>
                  <span className="flex-1 h-px bg-[var(--border)]" />
                </div>
              ) : m.role === 'user' ? (
                <div
                  key={m.id}
                  className="space-y-1 [--chat-font-size:13.5px]
                    [&>div>div.whitespace-pre-wrap]:max-w-[74%] [&>div>div.whitespace-pre-wrap]:rounded-[16px]
                    [&>div>div.whitespace-pre-wrap]:px-3.5 [&>div>div.whitespace-pre-wrap]:py-2
                    [&>div>div.whitespace-pre-wrap]:leading-[1.55]"
                >
                  {m.steered && (
                    <div className="flex justify-end pr-1">
                      <span
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium border"
                        style={{
                          background: 'color-mix(in srgb, var(--accent) 10%, var(--card))',
                          borderColor: 'color-mix(in srgb, var(--accent) 30%, var(--border))',
                          color: 'var(--accent)',
                        }}
                        title="진행 중인 턴을 중단하지 않고 미드턴 스티어링으로 전달되었습니다"
                      >
                        <Sparkles size={10} />
                        <span>스티어링 전달</span>
                      </span>
                    </div>
                  )}
                  <UserMessageBubble message={m} />
                </div>
              ) : (
                <AssistantTurnView
                  key={m.id}
                  message={m}
                  transcriptView={cfg.transcriptView || 'normal'}
                  cwd={state.cwd}
                  groupId={groupId}
                  adminPolicy={adminPolicy}
                  onOpenPluginCard={() => {
                    if (ctx.panes.getType('plugin-studio')) {
                      ctx.workspace.openTab('plugin-studio');
                    } else {
                      void ctx.commands.execute('settings:open', 'runtime-context-inspector');
                    }
                  }}
                />
              );
            })
          )}

          {errorText && (
            <div
              className="rounded-2xl border px-4 py-3 text-xs whitespace-pre-wrap"
              style={{
                borderColor: 'color-mix(in srgb, var(--danger) 35%, transparent)',
                color: 'var(--danger)',
                background: 'color-mix(in srgb, var(--danger) 6%, var(--card))',
              }}
            >
              {errorText}
            </div>
          )}
        </div>
      </div>

      {/* 하단 플로팅 영역: 배너 + 동적 위젯 슬롯(chat:above-composer) + 대기 중인 메시지 카드 + 컴포저 */}
      <div className="shrink-0 w-full chat-composer-gutter">
        <div className={`${colMaxWidthClass} mx-auto w-full px-6 pt-1.5 pb-3.5 space-y-2`}>
          {pendingSwitch && (
            <div
              className="rounded-xl border px-3.5 py-2 flex items-center justify-between gap-2 text-xs"
              style={{
                background: 'color-mix(in srgb, var(--warn) 10%, var(--card))',
                borderColor: 'color-mix(in srgb, var(--warn) 40%, transparent)',
              }}
            >
              <div className="flex items-center gap-2 min-w-0">
                <AlertTriangle size={14} style={{ color: 'var(--warn)' }} className="shrink-0" />
                <span className="truncate">
                  모델을 <strong>{pendingSwitch.label}</strong>(으)로 바꾸면 이 대화 캐시(
                  <strong>{fmtKo(metrics?.currentContext)}</strong>)가 다음 전송 때 0%로 초기화됩니다.
                </span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    commitModelSwitch(pendingSwitch.model, pendingSwitch.effort);
                    setPendingSwitch(null);
                  }}
                  className="px-2.5 py-1 rounded-lg text-[11px] font-medium cursor-pointer"
                  style={{ background: 'var(--warn)', color: '#fff' }}
                >
                  변경
                </button>
                <button
                  type="button"
                  onClick={() => setPendingSwitch(null)}
                  className="px-2 py-1 rounded-lg text-[11px] cursor-pointer hover:bg-[var(--surface)]"
                  style={{ color: 'var(--muted)' }}
                >
                  취소
                </button>
              </div>
            </div>
          )}

          {notices && notices.length > 0 && (
            <div className="space-y-1.5">
              {notices.map((n) => (
                <div
                  key={n.id}
                  className="rounded-xl border px-3.5 py-2 flex items-center justify-between gap-2 text-xs"
                  style={{
                    background:
                      n.level === 'warn'
                        ? 'color-mix(in srgb, var(--warn) 10%, var(--card))'
                        : 'var(--surface)',
                    borderColor:
                      n.level === 'warn'
                        ? 'color-mix(in srgb, var(--warn) 38%, transparent)'
                        : 'var(--border)',
                    color: 'var(--fg-soft)',
                  }}
                >
                  <span className="break-words min-w-0">{n.text}</span>
                  <button
                    type="button"
                    onClick={() => dismissNotice(sessionId, n.id)}
                    className="text-[11px] px-1.5 py-0.5 rounded hover:bg-[var(--card)] cursor-pointer shrink-0"
                    style={{ color: 'var(--muted)' }}
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
          )}

          {questionPrompt && (
            <QuestionPromptCard
              prompt={questionPrompt}
              onSubmit={(answers) => void respondQuestion(sessionId, questionPrompt.requestId, answers)}
              onCancel={() => void respondQuestion(sessionId, questionPrompt.requestId, null)}
            />
          )}

          {permissionPrompt && (
            <div
              className="rounded-2xl border px-4 py-3 text-xs space-y-2.5"
              style={{
                background: 'var(--card)',
                borderColor: 'color-mix(in srgb, var(--warn) 45%, transparent)',
                boxShadow: 'var(--shadow-sm)',
              }}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-start gap-2 min-w-0">
                  <ShieldAlert size={15} className="shrink-0 mt-0.5" style={{ color: 'var(--warn)' }} />
                  <div className="min-w-0">
                    <div className="font-semibold flex items-center gap-1.5 flex-wrap">
                      <span>{choosingVideoAccount ? permissionPrompt.title : '도구 실행 승인 요청'}</span>
                      {!choosingVideoAccount && <span
                        className="font-mono text-[10.5px] px-1.5 py-0.5 rounded-md font-normal"
                        style={{ background: 'var(--surface)', color: 'var(--muted)' }}
                      >
                        {permissionPrompt.toolName}
                      </span>}
                    </div>
                    <div className="mt-0.5 font-mono text-[11.5px] break-all" style={{ color: 'var(--fg-soft)' }}>
                      {permissionPrompt.argsSummary || permissionPrompt.title}
                    </div>
                  </div>
                </div>
              </div>

              {permissionPrompt.rawInput && (
                <details className="text-[11px]" style={{ color: 'var(--muted)' }}>
                  <summary className="cursor-pointer select-none hover:opacity-100 opacity-80">
                    실행 파라미터 상세 보기
                  </summary>
                  <pre
                    className="mt-1.5 p-2 rounded-xl border font-mono text-[11px] overflow-x-auto max-h-36 whitespace-pre-wrap break-words"
                    style={{ background: 'var(--sidebar)', borderColor: 'var(--border)' }}
                  >
                    {permissionPrompt.rawInput}
                  </pre>
                </details>
              )}

              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                {permissionPrompt.options.map((opt, idx) => {
                  const isReject =
                    (opt.kind || opt.optionId).toLowerCase().includes('reject') ||
                    (opt.kind || opt.optionId).toLowerCase().includes('deny');
                  const isPrimary = idx === 0 && !isReject && !choosingVideoAccount;
                  return (
                    <button
                      key={opt.optionId}
                      type="button"
                      onClick={() =>
                        void respondPermission(sessionId, permissionPrompt.requestId, opt.optionId)
                      }
                      className="px-3 py-1.5 rounded-lg text-[11.5px] font-medium cursor-pointer transition-opacity hover:opacity-90"
                      style={
                        isPrimary
                          ? { background: 'var(--accent)', color: '#fff' }
                          : isReject
                            ? {
                                background: 'color-mix(in srgb, var(--danger) 12%, var(--surface))',
                                color: 'var(--danger)',
                              }
                            : { background: 'var(--surface)', color: 'var(--fg-soft)' }
                      }
                    >
                      {translatePermissionOption(opt)}
                    </button>
                  );
                })}
                {!choosingVideoAccount && <button
                  type="button"
                  onClick={() => void respondPermission(sessionId, permissionPrompt.requestId, null)}
                  className="px-2.5 py-1.5 rounded-lg text-[11.5px] cursor-pointer hover:bg-[var(--surface)]"
                  style={{ color: 'var(--muted)' }}
                >
                  취소
                </button>}
              </div>
            </div>
          )}

          {authPrompt && (
            <div
              className="rounded-2xl border px-4 py-3 text-xs space-y-2.5"
              style={{
                background: 'var(--card)',
                borderColor: 'color-mix(in srgb, var(--accent) 45%, transparent)',
                boxShadow: 'var(--shadow-sm)',
              }}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-start gap-2 min-w-0">
                  <KeyRound size={14} className="shrink-0 mt-0.5" style={{ color: 'var(--accent)' }} />
                  <div className="min-w-0">
                    <div className="font-semibold" style={{ color: 'var(--fg)' }}>
                      {authPrompt.title || `${currentAdapter?.displayName || 'CLI'} 로그인 필요`}
                    </div>
                    <div className="mt-0.5 text-[11.5px] leading-relaxed" style={{ color: 'var(--fg-soft)' }}>
                      {authPrompt.message}
                    </div>
                  </div>
                </div>
                {!authPrompt.loggingIn && (
                  <button
                    type="button"
                    onClick={() => dismissAuthPrompt(sessionId)}
                    className="text-[11px] px-1.5 py-0.5 rounded hover:bg-[var(--surface)] cursor-pointer shrink-0"
                    style={{ color: 'var(--muted)' }}
                    title="닫기"
                    aria-label="로그인 안내 닫기"
                  >
                    ✕
                  </button>
                )}
              </div>

              {authPrompt.error && (
                <div
                  className="rounded-lg px-2.5 py-1.5 text-[11px]"
                  style={{
                    background: 'color-mix(in srgb, var(--danger) 8%, var(--surface))',
                    color: 'var(--danger)',
                  }}
                >
                  {authPrompt.error}
                </div>
              )}

              {authPrompt.mode === 'code' && authPrompt.url ? (
                <>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void openExternalSafe(authPrompt.url!)}
                      className="px-3 py-1.5 rounded-lg text-[11.5px] font-medium cursor-pointer shrink-0"
                      style={{ background: 'var(--accent)', color: '#fff' }}
                    >
                      Google 로그인 열기
                    </button>
                  </div>
                  <form
                    className="flex items-center gap-2"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (authCode.trim()) {
                        void submitAuthCode(sessionId, authCode);
                        setAuthCode('');
                      }
                    }}
                  >
                    <input
                      type="text"
                      value={authCode}
                      onChange={(e) => setAuthCode(e.target.value)}
                      placeholder="인증 코드를 붙여넣고 Enter..."
                      className="flex-1 px-3 py-1.5 rounded-lg border text-xs outline-none"
                      style={{ background: 'var(--bg)', borderColor: 'var(--border-strong)', color: 'var(--fg)' }}
                    />
                    <button
                      type="submit"
                      className="px-3 py-1.5 rounded-lg text-[11px] font-medium cursor-pointer"
                      style={{ background: 'var(--fg)', color: 'var(--bg)' }}
                    >
                      확인
                    </button>
                  </form>
                </>
              ) : (authPrompt.mode === 'code' && !authPrompt.url) ||
                (!authPrompt.url && Array.isArray(authPrompt.methods) && authPrompt.methods.length === 0) ? (
                <div className="space-y-2 pt-0.5">
                  <div
                    className="rounded-lg border px-2.5 py-2 text-[11.5px] flex items-start gap-2"
                    style={{
                      background: 'color-mix(in srgb, var(--warn) 8%, var(--surface))',
                      borderColor: 'color-mix(in srgb, var(--warn) 34%, var(--border))',
                      color: 'var(--fg-soft)',
                    }}
                  >
                    <AlertTriangle size={13} className="shrink-0 mt-0.5" style={{ color: 'var(--warn)' }} />
                    <span>
                      로그인에 필요한 인증 링크를 불러오지 못했습니다. 연결 상태를 확인한 뒤 다시 시도해 주세요.
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={authPrompt.loggingIn}
                      onClick={() => void startCliLogin(sessionId)}
                      className="px-3 py-1.5 rounded-lg text-[11.5px] font-medium cursor-pointer transition-opacity hover:opacity-90 disabled:opacity-50"
                      style={{ background: 'var(--accent)', color: '#fff' }}
                    >
                      {authPrompt.loggingIn ? '재시도 중…' : '다시 시도'}
                    </button>
                    {registeredPaneTypes['terminal'] && (
                      <button
                        type="button"
                        onClick={() => splitGroup(groupId, 'h', 'terminal', { cwd: state.cwd })}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11.5px] cursor-pointer hover:bg-[var(--surface)]"
                        style={{ color: 'var(--muted)' }}
                        title="옆에 터미널을 열어 CLI로 직접 로그인"
                      >
                        <Terminal size={12} />
                        <span>터미널 열기</span>
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                  {authPrompt.loggingIn ? (
                    <>
                      <div
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11.5px] font-medium"
                        style={{
                          background: 'color-mix(in srgb, var(--accent) 12%, var(--surface))',
                          color: 'var(--accent)',
                        }}
                      >
                        <Loader2 size={12} className="animate-spin" />
                        <span>브라우저에서 로그인 완료 대기 중...</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void cancelCliLogin(sessionId)}
                        className="px-2.5 py-1.5 rounded-lg text-[11.5px] cursor-pointer hover:bg-[var(--surface)]"
                        style={{ color: 'var(--muted)' }}
                      >
                        취소
                      </button>
                    </>
                  ) : (
                    <>
                      {(authPrompt.methods && authPrompt.methods.length > 0
                        ? authPrompt.methods
                        : [{ id: 'oauth-personal', label: 'CLI 로그인' }]
                      ).map((m, idx) => (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => void startCliLogin(sessionId, m.id)}
                          className={
                            idx === 0
                              ? 'px-3 py-1.5 rounded-lg text-[11.5px] font-medium cursor-pointer transition-opacity hover:opacity-90'
                              : 'px-2.5 py-1.5 rounded-lg text-[11.5px] font-medium cursor-pointer transition-colors hover:bg-[var(--surface-active)]'
                          }
                          style={
                            idx === 0
                              ? { background: 'var(--accent)', color: '#fff' }
                              : { background: 'var(--surface)', color: 'var(--fg-soft)' }
                          }
                          title={m.description}
                        >
                          {m.label}
                        </button>
                      ))}
                      {registeredPaneTypes['terminal'] && (
                        <button
                          type="button"
                          onClick={() => splitGroup(groupId, 'h', 'terminal', { cwd: state.cwd })}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11.5px] cursor-pointer hover:bg-[var(--surface)]"
                          style={{ color: 'var(--muted)' }}
                          title="옆에 터미널을 열어 CLI로 직접 로그인"
                        >
                          <Terminal size={12} />
                          <span>터미널 열기</span>
                        </button>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          {isCompacting && (
            <div
              className="rounded-xl border px-3.5 py-2 flex items-center gap-2 text-xs"
              style={{
                background: 'color-mix(in srgb, var(--accent) 7%, var(--card))',
                borderColor: 'color-mix(in srgb, var(--accent) 28%, var(--border))',
                color: 'var(--fg-soft)',
              }}
            >
              <Loader2 size={13} className="animate-spin shrink-0" style={{ color: 'var(--accent)' }} />
              <span className="truncate">
                컨텍스트 압축 진행 중 — 지금 입력한 메시지는 압축 완료 후 대기열에서 안전하게 전송됩니다.
              </span>
            </div>
          )}

          {/* 동적 플러그인 슬롯: chat:above-composer (hud-token-bar 등) */}
          <SlotOutlet
            slotId="pane.widget"
            targetPaneType="chat"
            anchor={PANE_WIDGET_ANCHORS.CHAT_ABOVE_COMPOSER}
            groupId={groupId}
            tab={tab}
          />

          {/* 순정 Antigravity 스타일 `대기 중인 메시지` 카드 */}
          {queuedPrompts.length > 0 && (
            <div
              className="rounded-[20px] border px-4 py-3 transition-all"
              style={{
                background: 'var(--card)',
                borderColor: 'var(--border-strong)',
                boxShadow: 'var(--shadow-sm)',
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-[13px] font-semibold shrink-0" style={{ color: 'var(--fg)' }}>
                    대기 중인 메시지
                  </span>
                  <span
                    className="inline-flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full text-[11px] font-semibold tabular-nums shrink-0"
                    style={{ background: 'var(--surface)', color: 'var(--fg-soft)' }}
                  >
                    {queuedPrompts.length}
                  </span>
                  <span className="text-[12px] truncate" style={{ color: 'var(--muted)' }}>
                    {!adapterAvailable
                      ? '어댑터가 활성화되면 전송 가능'
                      : questionPrompt || permissionPrompt
                        ? '응답·승인 완료 후 순서대로 전송됨'
                        : isCompacting
                          ? '컨텍스트 압축 완료 후 전송됨'
                          : '에이전트 작업이 끝난 후 전송됨'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setQueueCardCollapsed((v) => !v)}
                  className="p-1 rounded-lg hover:bg-[var(--surface)] cursor-pointer shrink-0"
                  style={{ color: 'var(--muted)' }}
                  title={queueCardCollapsed ? '대기 메시지 펼치기' : '대기 메시지 접기'}
                  aria-label="대기 중인 메시지 접기/펼치기"
                >
                  {queueCardCollapsed ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                </button>
              </div>

              {!queueCardCollapsed && (
                <div className="mt-2.5 space-y-1.5">
                  {queuedPrompts.map((q) => (
                    <div
                      key={q.id}
                      className="flex items-center justify-between gap-2 py-1 rounded-xl"
                    >
                      {editingQueueId === q.id ? (
                        <input
                          type="text"
                          autoFocus
                          value={editingQueueText}
                          onChange={(e) => setEditingQueueText(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                              e.preventDefault();
                              updateQueuedPrompt(sessionId, q.id, editingQueueText);
                              setEditingQueueId(null);
                            } else if (e.key === 'Escape') {
                              e.preventDefault();
                              setEditingQueueId(null);
                            }
                          }}
                          onBlur={() => {
                            updateQueuedPrompt(sessionId, q.id, editingQueueText);
                            setEditingQueueId(null);
                          }}
                          className="flex-1 min-w-0 px-2.5 py-1 rounded-lg border text-[13px] outline-none"
                          style={{
                            background: 'var(--bg)',
                            borderColor: 'var(--accent)',
                            color: 'var(--fg)',
                          }}
                        />
                      ) : (
                        <div className="min-w-0 flex-1 text-[13.5px] truncate" style={{ color: 'var(--fg)' }}>
                          {q.prompt}
                        </div>
                      )}

                      <div className="flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => void sendQueuedNow(groupId, tab.id, state, q.id)}
                          className="p-1.5 rounded-lg hover:bg-[var(--surface)] cursor-pointer transition-colors"
                          style={{ color: 'var(--muted)' }}
                          title="지금 바로 전송"
                          aria-label="지금 바로 전송"
                        >
                          <ArrowRight size={14} />
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingQueueId(q.id);
                            setEditingQueueText(q.prompt);
                          }}
                          className="p-1.5 rounded-lg hover:bg-[var(--surface)] cursor-pointer transition-colors"
                          style={{ color: 'var(--muted)' }}
                          title="대기 메시지 편집"
                          aria-label="대기 메시지 편집"
                        >
                          <Pencil size={14} />
                        </button>
                        <button
                          type="button"
                          onClick={() => removeQueuedPrompt(sessionId, q.id)}
                          className="p-1.5 rounded-lg hover:bg-[var(--surface)] cursor-pointer transition-colors"
                          style={{ color: 'var(--muted)' }}
                          title="대기 메시지 삭제"
                          aria-label="대기 메시지 삭제"
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          <SessionActions key={sessionId} ctx={ctx} sessionId={sessionId} adapter={adapterId}
            available={availableAdapters.map(a => a.id)} jump={jump} />
          {quickAsk && <BtwQuickAskPopover key={"btw:" + sessionId} ctx={ctx} ask={quickAsk}
            onClose={() => setQuickAsk(null)} onContinue={text => {
              if (appendDraft(text)) setQuickAsk(null);
              else ctx.ui.toast('입력 중인 명령을 정리한 뒤 다시 시도하세요.', 'warn');
            }} />}

          <div
            className="rounded-[18px] border border-[var(--border-strong)] transition-colors focus-within:border-[color-mix(in_srgb,var(--fg)_22%,var(--border-strong))]"
            style={{
              background: 'var(--card)',
              borderColor: dragOverlayKind ? 'var(--accent)' : undefined,
              boxShadow: dragOverlayKind
                ? '0 0 0 2px color-mix(in srgb, var(--accent) 22%, transparent), var(--shadow-composer)'
                : 'var(--shadow-composer)',
            }}
          >
            <SlotOutlet
              slotId="pane.widget"
              targetPaneType="chat"
              anchor={PANE_WIDGET_ANCHORS.CHAT_COMPOSER_STATUS}
              groupId={groupId}
              tab={tab}
              compactError
            />
            <form
              onSubmit={(e) => void handleSubmit(e)}
              className="relative"
            >
            {/* `@` 워크스페이스 파일·폴더 멘션 자동완성 팝오버 */}
            {mentionMenuOpen && (
              <div
                onClick={(e) => e.stopPropagation()}
                className="absolute bottom-full left-0 right-0 mb-2 rounded-2xl border p-1.5 z-50 max-h-64 overflow-y-auto scroll-thin"
                style={{
                  background: 'var(--card)',
                  borderColor: 'var(--border)',
                  boxShadow: 'var(--shadow-popover)',
                }}
              >
                <div
                  className="px-2.5 py-1 flex items-center justify-between text-[10.5px] font-semibold"
                  style={{ color: 'var(--muted)' }}
                >
                  <span>@ 파일 · 폴더 멘션 ({isScratchCwd ? workspaceChipLabel : cwdBaseName})</span>
                  <span>↑↓ 선택 · Tab/Enter 삽입 · Esc 닫기</span>
                </div>
                {mentionItems.slice(0, 12).map((entry, idx) => {
                  const selected = idx === Math.min(mentionIndex, Math.min(mentionItems.length, 12) - 1);
                  return (
                    <button
                      key={entry.fullPath}
                      type="button"
                      onMouseEnter={() => setMentionIndex(idx)}
                      onClick={() => selectMentionItem(entry)}
                      className="w-full text-left px-2.5 py-1.5 rounded-xl flex items-center justify-between gap-3 text-xs cursor-pointer transition-colors"
                      style={{
                        background: selected ? 'var(--surface-active)' : undefined,
                        color: 'var(--fg)',
                      }}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        {entry.isDir ? (
                          <Folder size={13} className="shrink-0" style={{ color: 'var(--accent)' }} />
                        ) : (
                          <FileText size={13} className="shrink-0" style={{ color: 'var(--muted)' }} />
                        )}
                        <span className="font-mono text-[12px] truncate">{entry.relPath}</span>
                      </div>
                      <span
                        className="text-[10px] px-1.5 py-0.5 rounded-md shrink-0"
                        style={{ background: 'var(--surface)', color: 'var(--muted)' }}
                      >
                        {entry.isDir ? '폴더' : '파일'}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            {/* 슬래시 명령어 · 설치된 스킬 자동완성 팝오버 */}
            {slashMenuOpen && (
              <div
                onClick={(e) => e.stopPropagation()}
                className="absolute bottom-full left-0 right-0 mb-2 rounded-2xl border p-1.5 z-50 max-h-64 overflow-y-auto scroll-thin"
                style={{
                  background: 'var(--card)',
                  borderColor: 'var(--border)',
                  boxShadow: 'var(--shadow-popover)',
                }}
              >
                <div
                  className="px-2.5 py-1 flex items-center justify-between text-[10.5px] font-semibold"
                  style={{ color: 'var(--muted)' }}
                >
                  <span>슬래시 명령어 · 스킬</span>
                  <span>↑↓ 선택 · Tab/Enter 입력 · Esc 닫기</span>
                </div>
                {filteredSlashItems.slice(0, 12).map((item, idx) => {
                  const selected = idx === Math.min(slashIndex, Math.min(filteredSlashItems.length, 12) - 1);
                  return (
                    <button
                      key={item.command}
                      type="button"
                      onMouseEnter={() => setSlashIndex(idx)}
                      onClick={() => selectSlashItem(item)}
                      className="w-full text-left px-2.5 py-1.5 rounded-xl flex items-center justify-between gap-3 text-xs cursor-pointer transition-colors"
                      style={{
                        background: selected ? 'var(--surface-active)' : undefined,
                        color: 'var(--fg)',
                      }}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        {item.category === '스킬' && (
                          <Sparkles size={12} className="shrink-0" style={{ color: 'var(--accent)' }} />
                        )}
                        <span className="font-mono font-medium shrink-0">{item.command}</span>
                        <span className="truncate text-[11.5px]" style={{ color: 'var(--muted)' }}>
                          {item.description}
                        </span>
                      </div>
                      <span
                        className="text-[10px] px-1.5 py-0.5 rounded-md shrink-0"
                        style={{ background: 'var(--surface)', color: 'var(--muted)' }}
                      >
                        {item.category}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            <div className="px-3.5 pt-2 empty:hidden">
              <ComposerAttachmentStrip
                attachedFiles={attachedImages}
                addDirs={undefined}
                attachedLinks={attachedLinks}
                mentionedConversations={mentionedConversations}
                onRemoveFile={(img) => setAttachedImages((prev) => prev.filter((x) => x !== img))}
                onRemoveAddDir={handleRemoveAddDir}
                onRemoveLink={(url) => setAttachedLinks((prev) => prev.filter((x) => x.url !== url))}
                onRemoveConversation={(convId) =>
                  setMentionedConversations((prev) => prev.filter((c) => c.conversationId !== convId))
                }
                onOpenLink={(url) => void openExternalSafe(url)}
              />
            </div>

            <textarea
              ref={textareaRef}
              aria-label="메시지"
              rows={1}
              spellCheck={false}
              value={input}
              onCompositionStart={(e) => {
                isComposingRef.current = true;
                compositionDataRef.current = e.data || '';
              }}
              onCompositionUpdate={(e) => {
                compositionDataRef.current = e.data || '';
              }}
              onCompositionEnd={(e) => {
                isComposingRef.current = false;
                compositionDataRef.current = '';
                const committedVal = e.currentTarget.value;
                if (compositionFlushResolverRef.current) {
                  const resolver = compositionFlushResolverRef.current;
                  compositionFlushResolverRef.current = null;
                  resolver(committedVal);
                  return;
                }
                if (Date.now() < postSubmitGuardUntilRef.current) {
                  setInput('');
                  if (textareaRef.current) textareaRef.current.value = '';
                  return;
                }
                setInput(committedVal);
              }}
              onChange={(e) => {
                if (Date.now() < postSubmitGuardUntilRef.current) {
                  setInput('');
                  if (textareaRef.current) textareaRef.current.value = '';
                  return;
                }
                setInput(e.target.value);
              }}
              onPaste={handlePaste}
              onKeyDown={(e) => {
                // Ctrl+C cancels an active turn when nothing is selected (matches vanilla Antigravity)
                if (
                  isRunning &&
                  e.ctrlKey &&
                  !e.metaKey &&
                  !e.altKey &&
                  e.key.toLowerCase() === 'c' &&
                  !window.getSelection()?.toString()
                ) {
                  e.preventDefault();
                  void cancelTurn(sessionId);
                  return;
                }

                const composing =
                  e.nativeEvent.isComposing || e.keyCode === 229 || isComposingRef.current;
                const isEnterKey = e.key === 'Enter' || e.code === 'Enter';
                const currentVal = e.currentTarget.value;
                // Korean 2-beolsik has no candidate popup: allow single-Enter submission while Hangul composes
                const isHangulComposing =
                  composing &&
                  /[\u1100-\u11FF\u3130-\u318F\uAC00-\uD7A3]/.test(
                    compositionDataRef.current || currentVal.slice(-1)
                  );

                if (mentionMenuOpen && !composing) {
                  const visibleCount = Math.min(mentionItems.length, 12);
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setMentionIndex((i) => (i + 1) % visibleCount);
                    return;
                  }
                  if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setMentionIndex((i) => (i - 1 + visibleCount) % visibleCount);
                    return;
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    setMentionDismissed(true);
                    return;
                  }
                  if (e.key === 'Tab' || (isEnterKey && !e.shiftKey && !e.metaKey && !e.ctrlKey)) {
                    const target = mentionItems[Math.min(mentionIndex, visibleCount - 1)];
                    if (target) {
                      e.preventDefault();
                      selectMentionItem(target);
                      return;
                    }
                  }
                }
                if (slashMenuOpen && !composing) {
                  const visibleCount = Math.min(filteredSlashItems.length, 12);
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setSlashIndex((i) => (i + 1) % visibleCount);
                    return;
                  }
                  if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setSlashIndex((i) => (i - 1 + visibleCount) % visibleCount);
                    return;
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    setSlashDismissed(true);
                    return;
                  }
                  if (e.key === 'Tab' || (isEnterKey && !e.shiftKey && !e.metaKey && !e.ctrlKey)) {
                    const target = filteredSlashItems[Math.min(slashIndex, visibleCount - 1)];
                    if (target && currentVal.trim().toLowerCase() !== target.command.toLowerCase()) {
                      e.preventDefault();
                      selectSlashItem(target);
                      return;
                    }
                  }
                }
                if (isEnterKey && (!composing || isHangulComposing)) {
                  const wantCmd = cfg.sendKey === 'cmd-enter';
                  const isAltImmediate = isRunning && e.altKey && !e.shiftKey && !e.metaKey && !e.ctrlKey;
                  const forceQueue = isRunning && (e.metaKey || e.ctrlKey) && !e.altKey && e.shiftKey === wantCmd;
                  const isNormalSend =
                    (wantCmd && (e.metaKey || e.ctrlKey)) || (!wantCmd && !e.shiftKey && !e.altKey);
                  if (forceQueue || isAltImmediate || isNormalSend) {
                    e.preventDefault();
                    void handleSubmit(undefined, forceQueue ? 'queue' : isAltImmediate ? 'immediate' : undefined);
                  }
                }
              }}
              placeholder={
                cfg.sendKey === 'cmd-enter'
                  ? '메시지 입력 · ⌘ Enter로 전송'
                  : '메시지 입력 · @ 파일 · / 명령'
              }
              className="block w-full bg-transparent outline-none resize-none px-3.5 pt-2 pb-1 text-[13.5px] leading-[1.5]"
              style={{ color: 'var(--fg)', minHeight: 32 }}
            />

            {/* 반중력 스타일 컴포저 2줄 하단 컨트롤 바 */}
            <div className="px-2.5 pb-2 pt-0.5 flex items-center justify-between gap-2 text-[12.5px] min-w-0">
              <div className="flex items-center gap-1 min-w-0 flex-1 overflow-visible relative">
                <div className="relative shrink-0">
                  <button
                    ref={plusBtnRef}
                    aria-expanded={plusMenuOpen}
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setModelMenuOpen(false);
                      setModeMenuOpen(false);
                      setFolderMenuOpen(false);
                      setPlusMenuOpen((v) => !v);
                    }}
                    className="grid size-7 place-items-center rounded-lg hover:bg-[var(--surface)] hover:text-[var(--fg)] cursor-pointer transition-colors shrink-0"
                    style={{ color: 'var(--muted)' }}
                    title={`컨텍스트 추가${state.addDirs?.length ? ' · 참조 폴더 ' + state.addDirs.length : ''}`}
                    aria-label="컨텍스트 추가"
                  >
                    <Plus size={16} />
                  </button>

                  {plusMenuOpen && (
                    <div
                      onClick={(e) => e.stopPropagation()}
                      className="absolute bottom-full left-0 mb-2 w-72 max-w-[calc(100cqw-2.5rem)] max-h-[55vh] overflow-y-auto scroll-thin rounded-2xl border p-1.5 z-50 space-y-0.5"
                      style={{
                        maxHeight: starting ? '36vh' : undefined,
                        background: 'var(--card)',
                        borderColor: 'var(--border)',
                        boxShadow: 'var(--shadow-popover)',
                      }}
                    >
                      <div className="px-2.5 py-1 text-[11px] font-semibold" style={{ color: 'var(--muted)' }}>
                        컨텍스트 추가
                      </div>
                      <button
                        type="button"
                        onClick={() => void handlePickFiles()}
                        className="w-full text-left px-2.5 py-1.5 rounded-xl text-[13px] cursor-pointer hover:bg-[var(--surface)] flex items-center gap-2.5"
                        style={{ color: 'var(--fg)' }}
                      >
                        <Paperclip size={15} style={{ color: 'var(--muted)' }} />
                        <span>파일 첨부</span>
                      </button>
                      {pi && !externalSessionId && !isRunning && !messages.length && (
                        <button type="button" onClick={() => void handlePickReference()}
                          title="TXT, MD, CSV, TSV · 첫 메시지에 직접 넣기 · 최대 32 KiB"
                          className="w-full text-left px-2.5 py-1.5 rounded-xl text-[13px] cursor-pointer hover:bg-[var(--surface)] flex items-center gap-2.5"
                          style={{ color: 'var(--fg)' }}>
                          <FileText size={15} style={{ color: 'var(--muted)' }} />
                          <span>참고자료 본문 넣기</span>
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={locked}
                        title={locked ? `작업 폴더 고정 · ${workspaceChipTitle}` : workspaceChipTitle}
                        onClick={() => void handlePickCwd()}
                        className="w-full text-left px-2.5 py-1.5 rounded-xl text-[12.5px] cursor-pointer hover:bg-[var(--surface)] flex items-center justify-between gap-2"
                        style={{ color: 'var(--fg)' }}
                      >
                        <span className="inline-flex items-center gap-2.5">
                          <FolderOpen size={14} style={{ color: 'var(--muted)' }} />
                          <span>{locked ? '작업 폴더 고정' : '작업 폴더 변경'}</span>
                        </span>
                        <span className="text-[11px] font-mono truncate max-w-[90px]" style={{ color: 'var(--accent)' }}>
                          {workspaceChipLabel}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleAddExtraDir()}
                        className="w-full text-left px-2.5 py-1.5 rounded-xl text-[13px] cursor-pointer hover:bg-[var(--surface)] flex items-center gap-2.5"
                        style={{ color: 'var(--fg)' }}
                      >
                        <Folder size={15} style={{ color: 'var(--muted)' }} />
                        <span>참조 폴더 추가</span>
                      </button>
                      {state.addDirs?.map(dir => (
                        <div key={dir} className="flex items-center gap-2 pl-9 pr-2 text-xs text-[var(--muted)]">
                          <span className="flex-1 truncate text-left" title={dir}>{dir}</span>
                          <button type="button" aria-label={`참조 폴더 삭제: ${dir}`} onClick={() => handleRemoveAddDir(dir)}
                            className="size-6 rounded-full hover:bg-[var(--surface)] cursor-pointer">×</button>
                        </div>
                      ))}
                      <button
                        type="button"
                        onClick={triggerMentionFromMenu}
                        className="w-full text-left px-2.5 py-1.5 rounded-xl text-[13px] cursor-pointer hover:bg-[var(--surface)] flex items-center gap-2.5"
                        style={{ color: 'var(--fg)' }}
                      >
                        <AtSign size={15} style={{ color: 'var(--muted)' }} />
                        <span>멘션</span>
                      </button>
                      <button
                        type="button"
                        onClick={triggerSlashFromMenu}
                        className="w-full text-left px-2.5 py-1.5 rounded-xl text-[13px] cursor-pointer hover:bg-[var(--surface)] flex items-center gap-2.5"
                        style={{ color: 'var(--fg)' }}
                      >
                        <SquareSlash size={15} style={{ color: 'var(--muted)' }} />
                        <span>작업</span>
                      </button>
                      <button
                        type="button"
                        onClick={triggerBrowserFromMenu}
                        className="w-full text-left px-2.5 py-1.5 rounded-xl text-[13px] cursor-pointer hover:bg-[var(--surface)] flex items-center gap-2.5"
                        style={{ color: 'var(--fg)' }}
                      >
                        <Globe size={15} style={{ color: 'var(--muted)' }} />
                        <span>브라우저</span>
                      </button>
                      <div onClick={() => setPlusMenuOpen(false)}>
                        <SlotOutlet slotId="pane.widget" targetPaneType="chat" anchor={PANE_WIDGET_ANCHORS.CHAT_COMPOSER_TOOLS}
                          groupId={groupId} tab={tab} compactError />
                      </div>
                      <div className="border-t my-1" style={{ borderColor: 'var(--border)' }} />
                      <div className="px-2.5 py-1 text-[11px] font-semibold text-[var(--muted)]">엔진 · 계정</div>
                      <div className="px-1 [&_.identity-folder]:hidden [&_.identity-divider]:hidden">
                        {adapterAvailable && <ChatIdentity adapters={availableAdapters} adapterId={adapterId} profileId={profileId}
                          accounts={accounts} folder={workspaceChipLabel}
                          path={workspaceChipTitle} locked={locked} legacy={!!externalSessionId && !profileId && isCodex}
                          switchAdapter={handleSwitchAdapter} selectProfile={id => {
                            if (!locked && id !== profileId) updateState({
                              profileId: id, model: 'default', effort: 'default', ...(pi && { piHarness: 'efficiency' as const }),
                            });
                          }}
                          manage={manageProfiles} pickFolder={() => void handlePickCwd()} />}
                      </div>
                    </div>
                  )}
                </div>

                <WorkspaceFolderPopover
                  open={folderMenuOpen}
                  locked={locked}
                  cwd={state.cwd}
                  homeDir={env?.homeDir}
                  scratchDir={env?.scratchDir}
                  isScratchCwd={!!isScratchCwd}
                  extraFolders={extraFolders}
                  onOpenChange={(open) => {
                    if (open) {
                      setPlusMenuOpen(false);
                      setModelMenuOpen(false);
                      setModeMenuOpen(false);
                    }
                    setFolderMenuOpen(open);
                  }}
                  onSelectFolder={selectFolder}
                  onPickDirectory={handlePickCwd}
                  onResetToScratch={() => env?.scratchDir && selectFolder(env.scratchDir)}
                />

                <div className="relative flex items-center gap-1 shrink min-w-7 overflow-hidden">
                  <button
                    ref={modelBtnRef}
                    aria-label={`모델 선택 · ${currentModelLabel}${currentEffortSuffix}${harnessSuffix}`}
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setModeMenuOpen(false);
                      setPlusMenuOpen(false);
                      if (!modelMenuOpen && pi && profileId) accounts.refresh(false);
                      setFolderMenuOpen(false);
                      setModelMenuOpen((prev) => {
                        const next = !prev;
                        if (next) {
                          if (!profileCatalog) void refreshModels(false, adapterId);
                          if (currentAdapter?.capabilities.quota) void refreshAccountQuota(false, adapterId);
                          if (!profileCatalog) void refreshRuntimeInfo(adapterId);
                        }
                        return next;
                      });
                    }}
                    className="inline-flex items-center h-7 gap-1.5 px-2 rounded-lg hover:bg-[var(--surface)] hover:text-[var(--fg)] cursor-pointer transition-colors text-[12.5px] font-medium max-w-full min-w-0 overflow-hidden @max-[420px]:[&>:not(:first-child)]:hidden"
                    style={{ color: 'var(--fg-soft)' }}
                  >
                    <ProviderIcon adapterId={adapterId} size={13} tone="brand" className="shrink-0" />
                    <span className="truncate min-w-0">
                      {currentModelLabel}
                      {currentEffortSuffix}
                      {harnessSuffix}
                    </span>
                    <ChevronDown size={12.5} className="shrink-0" style={{ color: 'var(--muted)' }} />
                  </button>

                  {readonlyModel && (
                    <span
                      className="inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px]"
                      style={{
                        background: 'color-mix(in srgb, var(--fg) 4%, transparent)',
                        color: 'var(--muted)',
                      }}
                    >
                      <Lock size={10} />읽기전용
                    </span>
                  )}
                  <ModelPickerPopover
                    open={modelMenuOpen}
                    anchorRef={modelBtnRef}
                    onClose={() => setModelMenuOpen(false)}
                    adapterId={adapterId}
                    planTier={profiled ? accounts.current?.planTier ?? null : runtimeInfoByAdapter[adapterId]?.planTier ?? null}
                    availableModelsCount={availableModels.filter((m) => m.value !== 'default').length}
                    modelFamilies={modelFamilies}
                    currentModel={state.model}
                    currentEffort={state.effort}
                    piHarness={state.piHarness}
                    running={isRunning}
                    onSelectPiHarness={pi ? piHarness => {
                      updateState({ piHarness });
                      saveSessionOrchestrationPref(externalSessionId, { piHarness });
                    } : undefined}
                    refreshingModels={refreshingModels || accounts.loadingModels}
                    modelNotice={pi ? !profileId ? '계정 선택 전 · 기본 목록' : accounts.modelNotice : undefined}
                    onRefreshModels={() => void handleRefreshModels()}
                    onSelectModel={requestSwitchModel}
                    quotaBuckets={hudQuotaView.buckets}
                    quotaTitle={hudQuotaView.title}
                    quotaUpdatedAt={hudQuotaView.updatedAt}
                    loadingQuota={loadingQuota}
                    onRefreshQuota={() => void refreshAccountQuota(true, adapterId)}
                    onUpgradePlan={(url) => {
                      setModelMenuOpen(false);
                      void openExternalSafe(url);
                    }}
                    onOpenUsage={() => {
                      setModelMenuOpen(false);
                      if (pi) return setUsageSession(sessionId);
                      if (ctx.panes.getType('token-band')) {
                        void ctx.commands.execute('hud-token-bar:open-global', { splitIfMissing: true });
                      } else {
                        void ctx.commands.execute('settings:open', `${adapterId}-settings`);
                      }
                    }}
                  />
                </div>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                <div className="relative">
                  <button
                    type="button"
                    aria-expanded={modeMenuOpen}
                    onClick={(e) => {
                      e.stopPropagation();
                      setModelMenuOpen(false);
                      setPlusMenuOpen(false);
                      setFolderMenuOpen(false);
                      setModeMenuOpen((v) => !v);
                    }}
                    className="inline-flex items-center h-7 gap-1 px-2 rounded-lg hover:bg-[var(--surface)] hover:text-[var(--fg)] cursor-pointer transition-colors text-[12px] font-medium"
                    style={{ color: 'var(--muted)' }}
                    title={`실행 모드: ${currentModeLabel}`}
                  >
                    <Shield size={12.5} />
                    <span className="hidden @[440px]:inline">{currentModeLabel}</span>
                    <ChevronDown size={12} />
                  </button>

                  {modeMenuOpen && (
                    <div
                      onClick={(e) => e.stopPropagation()}
                      className="absolute bottom-full right-0 mb-2 w-48 max-h-[40vh] overflow-y-auto scroll-thin rounded-xl border p-1.5 z-50 space-y-0.5"
                      style={{
                        background: 'var(--card)',
                        borderColor: 'var(--border)',
                        boxShadow: 'var(--shadow-popover)',
                      }}
                    >
                      {modes.map((m) => (
                        <button
                          key={m.value}
                          type="button"
                          onClick={() => {
                            updateState({ mode: m.value });
                            setModeMenuOpen(false);
                          }}
                          className="w-full text-left px-2.5 py-1.5 rounded-lg text-xs cursor-pointer hover:bg-[var(--surface)] flex items-center justify-between gap-2"
                          style={{
                            background: mode === m.value ? 'var(--surface-active)' : undefined,
                            fontWeight: mode === m.value ? 600 : 400,
                          }}
                        >
                          <div>
                            <div>{m.label}</div>
                            <div className="text-[10.5px] font-normal" style={{ color: 'var(--muted)' }}>
                              {m.desc}
                            </div>
                          </div>
                          {mode === m.value && <Check size={12} className="shrink-0" />}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {isRunning &&
                !preservePromptText(input) &&
                attachedImages.length === 0 &&
                attachedLinks.length === 0 &&
                mentionedConversations.length === 0 ? (
                  <button
                    type="button"
                    onMouseDown={(e) => {
                      // Prevent stealing focus from active dictation/IME composition so pending spoken words stay intact
                      e.preventDefault();
                    }}
                    onClick={() => void cancelTurn(sessionId)}
                    className="w-7 h-7 rounded-full flex items-center justify-center cursor-pointer transition-opacity hover:opacity-85"
                    style={{ background: 'var(--surface)' }}
                    title="응답 중지 (⌃C)"
                    aria-label="응답 중지 (⌃C)"
                  >
                    <span className="w-2.5 h-2.5 rounded-[2px]" style={{ background: '#ef4444' }} />
                  </button>
                ) : (() => {
                  const hasDraftContent = Boolean(
                    preservePromptText(input) ||
                      attachedImages.length > 0 ||
                      attachedLinks.length > 0 ||
                      mentionedConversations.length > 0
                  );
                  const pendingMode = cfg.pendingMessageMode || 'auto';
                  const willSteerNow =
                    isRunning &&
                    pendingMode === 'auto' &&
                    !questionPrompt &&
                    !permissionPrompt &&
                    !isCompacting &&
                    Boolean(currentAdapter?.capabilities?.steering) &&
                    Boolean(activeTurnId);
                  const submitTitle = willSteerNow
                    ? '진행 중 턴에 스티어링 전송 (Enter · ⌥Enter 중단 후 즉시 전송)'
                    : isRunning
                      ? pendingMode === 'immediate'
                        ? '중단 후 즉시 전송 (Enter)'
                        : '대기열에 추가 (Enter · ⌥Enter 즉시 전송)'
                      : '전송 (Enter)';
                  const submitAria = willSteerNow
                    ? '스티어링 전송'
                    : isRunning && pendingMode !== 'immediate'
                      ? '대기열에 추가'
                      : '전송';
                  const canSend = hasDraftContent && adapterAvailable;
                  return (
                    <button
                      type="submit"
                      disabled={!canSend}
                      className="size-7 rounded-full flex items-center justify-center transition-all enabled:cursor-pointer enabled:hover:opacity-85 disabled:cursor-default"
                      style={
                        canSend
                          ? { background: 'var(--fg)', color: 'var(--bg)' }
                          : { background: 'var(--surface)', color: 'var(--placeholder)' }
                      }
                      title={submitTitle}
                      aria-label={submitAria}
                    >
                      <ArrowUp size={15} strokeWidth={2.3} />
                    </button>
                  );
                })()}
              </div>
            </div>
            </form>
          </div>

          {/* 동적 플러그인 슬롯: chat:footer */}
          <SlotOutlet
            slotId="pane.widget"
            targetPaneType="chat"
            anchor={PANE_WIDGET_ANCHORS.CHAT_FOOTER}
            groupId={groupId}
            tab={tab}
          />
        </div>
      </div>
    </div>
  );
};
