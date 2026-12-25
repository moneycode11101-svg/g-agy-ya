export type BrainMode = 'auto' | 'cloud-ws' | 'l4-fast' | 'hand-v2-safe';

export interface BrainModeOption {
  readonly value: BrainMode;
  readonly label: string;
  readonly description: string;
}

export const BRAIN_MODE_OPTIONS: readonly BrainModeOption[] = [
  { value: 'auto', label: 'auto (ws+l4)', description: 'Cloud WS + L4 자동 하이브리드' },
  { value: 'cloud-ws', label: 'cloud-ws', description: 'Cloud WebSocket Brain 우선' },
  { value: 'l4-fast', label: 'l4-fast', description: 'External L4 GPU 고속 추론' },
  { value: 'hand-v2-safe', label: 'hand-v2-safe', description: '로컬 hand-v2 안전 제어 모드' },
] as const;

export type TierStatus = 'connected' | 'active' | 'fallback' | 'idle' | 'offline';

export interface TierPillState {
  status: TierStatus;
  label?: string;
  latencyMs?: number;
  updatedAt?: number;
}

export interface ThreeTierStatus {
  localMac: TierPillState;
  externalL4: TierPillState;
  cloudWs: TierPillState;
}

export interface CacheHitRates {
  l1Frame: number | null;
  l2Visual: number | null;
  l3Kv: number | null;
  l4Action: number | null;
}

export interface ContinuousTelemetry {
  ttftMs: number | null;
  p50LatencyMs: number | null;
  lastLatencyMs: number | null;
  actionIntervalMs: number | null;
  aiWaitPct: number | null;
  cacheHits: CacheHitRates;
  stepCount: number;
  updatedAt: number | null;
}

export interface PreemptionState {
  active: boolean;
  generation: number;
  detectionLatencyMs: number | null;
  source?: string;
  reason?: string;
  detectedAt: number;
}

export type ApprovalRiskCategory =
  | 'destructive'
  | 'payment'
  | 'auth'
  | 'system'
  | 'network'
  | 'file-write'
  | 'app-quit'
  | 'input-sensitive'
  | 'other';

export interface PendingApproval {
  id: string;
  source: 'continuous' | 'daemon';
  category: ApprovalRiskCategory | string;
  reason: string;
  actionSummary: string;
  step?: number;
  target?: string;
  createdAt: number;
  oneTime: true;
}

export type ContinuousRunPhase =
  | 'idle'
  | 'starting'
  | 'running'
  | 'paused'
  | 'awaiting_approval'
  | 'preempted'
  | 'stopping'
  | 'completed'
  | 'failed'
  | 'unavailable';

export interface ContinuousRunStartRequest {
  goal: string;
  targetApp?: string;
  targetWindowId?: string;
  targetWindowTitle?: string;
  brainMode?: BrainMode;
  maxSteps?: number;
}

export interface ContinuousLogEntry {
  id: string;
  at: number;
  level: 'info' | 'action' | 'steer' | 'warn' | 'error';
  text: string;
}

export interface ContinuousSessionSnapshot {
  runId: string | null;
  phase: ContinuousRunPhase;
  goal: string;
  targetLabel: string;
  brainMode: BrainMode;
  engineAvailable: boolean;
  engineMode: 'continuous-cli' | 'unavailable';
  pid?: number;
  startedAt: number | null;
  endedAt: number | null;
  lastSteer: { text: string; source: 'text' | 'voice'; at: number } | null;
  tiers: ThreeTierStatus;
  telemetry: ContinuousTelemetry;
  preemption: PreemptionState | null;
  pendingApprovals: PendingApproval[];
  recentEvents: ContinuousLogEntry[];
  errorMessage?: string;
}

export interface ContinuousCommandResult {
  ok: boolean;
  unavailable?: boolean;
  error?: string;
  message?: string;
  runId?: string;
  approved?: boolean;
  approvalId?: string;
  source?: 'continuous' | 'daemon';
  expectedPaths?: string[];
  snapshot: ContinuousSessionSnapshot;
}

export interface TargetWindowOption {
  id: string;
  app: string;
  title: string;
  label: string;
}

/** Stdin JSONL command messages sent from HandV2Bridge -> continuous runner */
export type ContinuousStdinCommand =
  | { type: 'steer'; runId: string; text: string; source: 'text' | 'voice'; ts: number }
  | { type: 'pause'; runId: string; ts: number }
  | { type: 'resume'; runId: string; ts: number }
  | { type: 'stop'; runId: string; emergency: false; cancelLease: true; reason?: string; ts: number }
  | { type: 'emergency_stop'; runId: string; emergency: true; cancelLease: true; reason: string; ts: number }
  | { type: 'approve'; runId: string; approvalId: string; oneTime: true; ts: number }
  | { type: 'reject'; runId: string; approvalId: string; reason?: string; ts: number };

const MAX_RECENT_EVENTS = 40;
const VALID_TIER_STATUSES = new Set<TierStatus>(['connected', 'active', 'fallback', 'idle', 'offline']);
const VALID_BRAIN_MODES = new Set<BrainMode>(['auto', 'cloud-ws', 'l4-fast', 'hand-v2-safe']);

export function normalizeBrainMode(value: unknown, fallback: BrainMode = 'auto'): BrainMode {
  return typeof value === 'string' && VALID_BRAIN_MODES.has(value as BrainMode)
    ? (value as BrainMode)
    : fallback;
}

/** Redact API keys, bearer/tunnel tokens, passwords, JWTs, and credential URLs before storing or displaying. */
export function redactSecrets(input: string): string {
  if (!input) return '';
  let text = String(input);

  // URL basic auth credentials: https://user:pass@host -> https://user:[REDACTED]@host
  text = text.replace(/\b(https?|wss?):\/\/([^:\s/@]+):([^@\s/]+)@/gi, '$1://$2:[REDACTED]@');

  // Sensitive URL query params
  text = text.replace(
    /([?&](?:token|key|api_key|apikey|secret|password|passwd|auth|access_token|refresh_token|tunnel_token|signature)=)[^&\s#]+/gi,
    '$1[REDACTED]'
  );

  // Authorization headers / Bearer / Basic tokens
  text = text.replace(/\b(Authorization\s*:\s*(?:Bearer|Basic|Token)\s+)[^\s,;]+/gi, '$1[REDACTED]');
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]');

  // Known token prefixes & JWTs
  text = text.replace(/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_KEY]');
  text = text.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_KEY]');
  text = text.replace(/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, '[REDACTED_TOKEN]');
  text = text.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED_TOKEN]');
  text = text.replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_KEY]');
  text = text.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]');
  text = text.replace(/\b(?:cf|ngrok|tunnel)_[A-Za-z0-9_-]{12,}\b/gi, '[REDACTED_TOKEN]');

  // CLI flags with secret values
  text = text.replace(
    /(--(?:password|passwd|pwd|secret|token|api-key|apikey|tunnel-token|auth-token|access-token)(?:=|\s+))(?:"[^"]*"|'[^']*'|\S+)/gi,
    '$1[REDACTED]'
  );

  // Key=value / JSON "key": "value" patterns for secrets
  text = text.replace(
    /((?:"|')?(?:password|passwd|pwd|passcode|otp|pin|secret|token|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|private[_-]?key|tunnel[_-]?token|auth[_-]?token|client[_-]?secret|cookie|session[_-]?id)(?:"|')?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,&;}\]]+)/gi,
    '$1[REDACTED]'
  );

  return text;
}

/** Sanitize action summary for confirmation cards — never expose passwords or secret text inputs. */
export function sanitizeApprovalSummary(summary: string, category?: string): string {
  const redacted = redactSecrets(summary).trim();
  if (!redacted) return '세부 실행 요약 없음';
  const cat = (category || '').toLowerCase();
  if (cat === 'auth' || cat === 'input-sensitive' || /\b(password|passwd|비밀번호|암호|otp|보안코드)\b/i.test(redacted)) {
    const maskedTyped = redacted.replace(
      /\b(type|input|paste|write|입력)\s+(?:"[^"]*"|'[^']*'|\S+)/gi,
      '$1 [민감 입력 숨김]'
    );
    return maskedTyped;
  }
  return redacted;
}

export function createInitialTiers(localConnected = false): ThreeTierStatus {
  return {
    localMac: { status: localConnected ? 'connected' : 'idle' },
    externalL4: { status: 'idle' },
    cloudWs: { status: 'idle' },
  };
}

export function createInitialTelemetry(): ContinuousTelemetry {
  return {
    ttftMs: null,
    p50LatencyMs: null,
    lastLatencyMs: null,
    actionIntervalMs: null,
    aiWaitPct: null,
    cacheHits: {
      l1Frame: null,
      l2Visual: null,
      l3Kv: null,
      l4Action: null,
    },
    stepCount: 0,
    updatedAt: null,
  };
}

export function createInitialContinuousSnapshot(
  opts: { brainMode?: BrainMode; localConnected?: boolean; engineAvailable?: boolean } = {}
): ContinuousSessionSnapshot {
  const engineAvailable = opts.engineAvailable ?? true;
  return {
    runId: null,
    phase: 'idle',
    goal: '',
    targetLabel: '현재 활성 창 (Auto)',
    brainMode: opts.brainMode ?? 'auto',
    engineAvailable,
    engineMode: engineAvailable ? 'continuous-cli' : 'unavailable',
    startedAt: null,
    endedAt: null,
    lastSteer: null,
    tiers: createInitialTiers(opts.localConnected ?? false),
    telemetry: createInitialTelemetry(),
    preemption: null,
    pendingApprovals: [],
    recentEvents: [],
  };
}

export function isRunActivePhase(phase: ContinuousRunPhase): boolean {
  return phase === 'starting' || phase === 'running' || phase === 'paused' || phase === 'awaiting_approval' || phase === 'preempted';
}

export function shouldShowFloatingHud(
  snapshot: ContinuousSessionSnapshot,
  opts: { hudPinned: boolean; showFloatingHud: boolean }
): boolean {
  if (opts.hudPinned) return true;
  if (!opts.showFloatingHud) return false;
  return (
    isRunActivePhase(snapshot.phase) ||
    snapshot.pendingApprovals.length > 0 ||
    Boolean(snapshot.preemption?.active)
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function clampPct(value: number | null): number | null {
  if (value === null) return null;
  const clamped = Math.max(0, Math.min(100, value));
  return Math.round(clamped * 10) / 10;
}

function clampMs(value: number | null): number | null {
  if (value === null) return null;
  return Math.max(0, Math.round(value));
}

function normalizeTierStatus(value: unknown): TierStatus | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (VALID_TIER_STATUSES.has(normalized as TierStatus)) return normalized as TierStatus;
  if (normalized === 'running' || normalized === 'busy' || normalized === 'streaming') return 'active';
  if (normalized === 'ready' || normalized === 'online' || normalized === 'ok') return 'connected';
  if (normalized === 'degraded' || normalized === 'backup') return 'fallback';
  if (normalized === 'disconnected' || normalized === 'error' || normalized === 'unavailable') return 'offline';
  return null;
}

function sanitizeTierLabel(label: unknown): string | undefined {
  if (typeof label !== 'string' || !label.trim()) return undefined;
  const cleaned = redactSecrets(label).replace(/\b(?:https?|wss?):\/\/\S+/gi, '[endpoint]').trim();
  return cleaned.slice(0, 48) || undefined;
}

function mergeTierPill(prev: TierPillState, raw: unknown, now: number): TierPillState {
  if (typeof raw === 'string') {
    const status = normalizeTierStatus(raw);
    return status ? { ...prev, status, updatedAt: now } : prev;
  }
  const rec = asRecord(raw);
  if (!rec) return prev;
  const status = normalizeTierStatus(rec.status ?? rec.state) ?? prev.status;
  const label = rec.label !== undefined ? sanitizeTierLabel(rec.label) : (rec.model !== undefined ? sanitizeTierLabel(rec.model) : prev.label);
  const latency = clampMs(asNumber(rec.latencyMs ?? rec.latency_ms ?? rec.rttMs));
  return {
    status,
    ...(label !== undefined ? { label } : {}),
    ...(latency !== null ? { latencyMs: latency } : prev.latencyMs !== undefined ? { latencyMs: prev.latencyMs } : {}),
    updatedAt: now,
  };
}

function applyTierPatch(prev: ThreeTierStatus, raw: Record<string, unknown>, now: number): ThreeTierStatus {
  const nested = asRecord(raw.tiers) ?? raw;
  const next: ThreeTierStatus = {
    localMac: prev.localMac,
    externalL4: prev.externalL4,
    cloudWs: prev.cloudWs,
  };

  const localRaw = nested.localMac ?? nested.local_mac ?? nested.local;
  const l4Raw = nested.externalL4 ?? nested.external_l4 ?? nested.l4 ?? nested.l4Gpu;
  const cloudRaw = nested.cloudWs ?? nested.cloud_ws ?? nested.cloud ?? nested.cloudBrain;

  if (localRaw !== undefined) next.localMac = mergeTierPill(prev.localMac, localRaw, now);
  if (l4Raw !== undefined) next.externalL4 = mergeTierPill(prev.externalL4, l4Raw, now);
  if (cloudRaw !== undefined) next.cloudWs = mergeTierPill(prev.cloudWs, cloudRaw, now);

  // Also support single-tier updates: { type: 'tier_status', tier: 'cloudWs', status: 'active', ... }
  const tierKey = typeof raw.tier === 'string' ? raw.tier.trim().toLowerCase() : '';
  if (tierKey) {
    if (tierKey === 'localmac' || tierKey === 'local_mac' || tierKey === 'local') {
      next.localMac = mergeTierPill(prev.localMac, raw, now);
    } else if (tierKey === 'externall4' || tierKey === 'external_l4' || tierKey === 'l4' || tierKey === 'l4gpu') {
      next.externalL4 = mergeTierPill(prev.externalL4, raw, now);
    } else if (tierKey === 'cloudws' || tierKey === 'cloud_ws' || tierKey === 'cloud') {
      next.cloudWs = mergeTierPill(prev.cloudWs, raw, now);
    }
  }
  return next;
}

function readPctField(obj: Record<string, unknown>, pctKeys: string[], rateKeys: string[]): number | null {
  for (const key of pctKeys) {
    const val = asNumber(obj[key]);
    if (val !== null) return clampPct(val);
  }
  for (const key of rateKeys) {
    const val = asNumber(obj[key]);
    if (val !== null) return clampPct(val <= 1 ? val * 100 : val);
  }
  return null;
}

function applyTelemetryPatch(prev: ContinuousTelemetry, raw: Record<string, unknown>, now: number): ContinuousTelemetry {
  const src = asRecord(raw.telemetry) ?? asRecord(raw.metrics) ?? raw;
  const cacheObj = asRecord(src.cacheHits ?? src.cache_hits ?? src.cacheHitRates ?? src.cache) ?? src;

  const ttft = clampMs(asNumber(src.ttftMs ?? src.ttft_ms ?? src.ttft));
  const p50 = clampMs(asNumber(src.p50LatencyMs ?? src.p50_latency_ms ?? src.p50Ms ?? src.p50_ms ?? src.p50));
  const last = clampMs(asNumber(src.lastLatencyMs ?? src.last_latency_ms ?? src.latencyMs ?? src.latency_ms));
  const interval = clampMs(asNumber(src.actionIntervalMs ?? src.action_interval_ms ?? src.intervalMs));
  const aiWait = readPctField(src, ['aiWaitPct', 'ai_wait_pct', 'aiWaitPercent'], ['aiWaitRatio', 'ai_wait_ratio']);
  const stepCount = asNumber(src.stepCount ?? src.step_count ?? src.steps ?? src.step);

  const l1Frame = readPctField(cacheObj, ['l1Frame', 'l1_frame', 'l1FramePct', 'l1', 'frame'], ['l1FrameRate', 'l1_frame_rate']);
  const l2Visual = readPctField(cacheObj, ['l2Visual', 'l2_visual', 'l2VisualPct', 'l2', 'visual'], ['l2VisualRate', 'l2_visual_rate']);
  const l3Kv = readPctField(cacheObj, ['l3Kv', 'l3_kv', 'l3KvPct', 'l3', 'kv'], ['l3KvRate', 'l3_kv_rate']);
  const l4Action = readPctField(cacheObj, ['l4Action', 'l4_action', 'l4ActionPct', 'l4', 'action'], ['l4ActionRate', 'l4_action_rate']);

  return {
    ttftMs: ttft ?? prev.ttftMs,
    p50LatencyMs: p50 ?? prev.p50LatencyMs,
    lastLatencyMs: last ?? prev.lastLatencyMs,
    actionIntervalMs: interval ?? prev.actionIntervalMs,
    aiWaitPct: aiWait ?? prev.aiWaitPct,
    cacheHits: {
      l1Frame: l1Frame ?? prev.cacheHits.l1Frame,
      l2Visual: l2Visual ?? prev.cacheHits.l2Visual,
      l3Kv: l3Kv ?? prev.cacheHits.l3Kv,
      l4Action: l4Action ?? prev.cacheHits.l4Action,
    },
    stepCount: stepCount !== null ? Math.max(prev.stepCount, Math.floor(stepCount)) : prev.stepCount,
    updatedAt: now,
  };
}

export function appendLogEntry(
  events: ContinuousLogEntry[],
  entry: Omit<ContinuousLogEntry, 'id'>
): ContinuousLogEntry[] {
  const sanitizedText = redactSecrets(entry.text).trim();
  if (!sanitizedText) return events;
  const next: ContinuousLogEntry = {
    id: `${entry.at}-${events.length}-${Math.random().toString(36).slice(2, 7)}`,
    at: entry.at,
    level: entry.level,
    text: sanitizedText.slice(0, 280),
  };
  const combined = [...events, next];
  return combined.length > MAX_RECENT_EVENTS ? combined.slice(-MAX_RECENT_EVENTS) : combined;
}

export function parseContinuousEventLine(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return asRecord(parsed);
  } catch {
    return null;
  }
}

export function applyContinuousEvent(
  prev: ContinuousSessionSnapshot,
  rawEvent: Record<string, unknown>,
  now = Date.now()
): ContinuousSessionSnapshot {
  const type = String(rawEvent.type ?? rawEvent.event ?? rawEvent.kind ?? '').trim().toLowerCase();
  if (!type) return prev;

  let next: ContinuousSessionSnapshot = {
    ...prev,
    tiers: prev.tiers,
    telemetry: prev.telemetry,
    pendingApprovals: prev.pendingApprovals,
    recentEvents: prev.recentEvents,
  };

  // Any event can optionally carry tier updates or telemetry updates alongside its primary type.
  if (rawEvent.tiers !== undefined || type === 'tier_status' || type === 'tiers' || type === 'engine_status') {
    next.tiers = applyTierPatch(next.tiers, rawEvent, now);
  }
  if (rawEvent.telemetry !== undefined || rawEvent.metrics !== undefined || type === 'telemetry' || type === 'metrics') {
    next.telemetry = applyTelemetryPatch(next.telemetry, rawEvent, now);
  }

  switch (type) {
    case 'session_started':
    case 'started':
    case 'ready': {
      next.phase = 'running';
      next.engineAvailable = true;
      next.engineMode = 'continuous-cli';
      if (typeof rawEvent.runId === 'string' && rawEvent.runId) next.runId = rawEvent.runId;
      if (typeof rawEvent.message === 'string' && rawEvent.message.trim()) {
        next.recentEvents = appendLogEntry(next.recentEvents, { at: now, level: 'info', text: rawEvent.message });
      }
      return next;
    }

    case 'status': {
      const phaseRaw = typeof rawEvent.phase === 'string' ? rawEvent.phase.trim().toLowerCase() : '';
      const allowedPhases: ContinuousRunPhase[] = [
        'idle', 'starting', 'running', 'paused', 'awaiting_approval',
        'preempted', 'stopping', 'completed', 'failed', 'unavailable',
      ];
      if (allowedPhases.includes(phaseRaw as ContinuousRunPhase)) {
        next.phase = phaseRaw as ContinuousRunPhase;
      }
      if (typeof rawEvent.message === 'string' && rawEvent.message.trim()) {
        next.recentEvents = appendLogEntry(next.recentEvents, { at: now, level: 'info', text: rawEvent.message });
      }
      return next;
    }

    case 'tier_status':
    case 'tiers':
    case 'engine_status':
    case 'telemetry':
    case 'metrics': {
      if (next.phase === 'starting') next.phase = 'running';
      return next;
    }

    case 'action':
    case 'step': {
      if (next.phase === 'starting') next.phase = 'running';
      const stepNum = asNumber(rawEvent.step ?? rawEvent.stepCount);
      const nextStep = stepNum !== null ? Math.max(next.telemetry.stepCount, Math.floor(stepNum)) : next.telemetry.stepCount + 1;
      const lastLatencyMs = clampMs(asNumber(rawEvent.latencyMs ?? rawEvent.latency_ms)) ?? next.telemetry.lastLatencyMs;
      const actionIntervalMs = clampMs(asNumber(rawEvent.actionIntervalMs ?? rawEvent.intervalMs)) ?? next.telemetry.actionIntervalMs;
      next.telemetry = {
        ...next.telemetry,
        stepCount: nextStep,
        lastLatencyMs,
        actionIntervalMs,
        updatedAt: now,
      };
      const summary = typeof rawEvent.summary === 'string'
        ? rawEvent.summary
        : typeof rawEvent.action === 'string'
          ? rawEvent.action
          : typeof rawEvent.command === 'string'
            ? rawEvent.command
            : `Step #${nextStep} 실행`;
      next.recentEvents = appendLogEntry(next.recentEvents, {
        at: now,
        level: 'action',
        text: `#${nextStep} ${summary}`,
      });
      return next;
    }

    case 'steer_ack':
    case 'steered': {
      const text = typeof rawEvent.text === 'string' ? rawEvent.text : '방향 수정 반영됨';
      next.recentEvents = appendLogEntry(next.recentEvents, {
        at: now,
        level: 'steer',
        text: `방향 수정 적용: ${text}`,
      });
      return next;
    }

    case 'preempted':
    case 'human_preemption':
    case 'input': {
      const prevGen = next.preemption?.generation ?? 0;
      const genNum = asNumber(rawEvent.generation ?? rawEvent.preemptionGeneration ?? rawEvent.gen);
      const generation = genNum !== null ? Math.max(1, Math.floor(genNum)) : prevGen + 1;
      const detectionLatencyMs = clampMs(
        asNumber(rawEvent.detectionLatencyMs ?? rawEvent.detectLatencyMs ?? rawEvent.latencyMs ?? rawEvent.latency_ms)
      );
      const source = typeof rawEvent.source === 'string' ? redactSecrets(rawEvent.source) : undefined;
      const reason = typeof rawEvent.reason === 'string' ? redactSecrets(rawEvent.reason) : undefined;
      next.preemption = {
        active: true,
        generation,
        detectionLatencyMs,
        ...(source ? { source } : {}),
        ...(reason ? { reason } : {}),
        detectedAt: now,
      };
      if (next.phase === 'starting' || next.phase === 'running' || next.phase === 'awaiting_approval') {
        next.phase = 'preempted';
      }
      const latencyText = detectionLatencyMs !== null ? `, ${detectionLatencyMs}ms` : '';
      next.recentEvents = appendLogEntry(next.recentEvents, {
        at: now,
        level: 'warn',
        text: `사용자 개입 감지 — 즉시 중단됨 (Gen #${generation}${latencyText})`,
      });
      return next;
    }

    case 'approval_required':
    case 'confirmation_required': {
      const approvalId = String(rawEvent.approvalId ?? rawEvent.pendingId ?? rawEvent.id ?? '').trim();
      if (!approvalId) return next;
      const category = typeof rawEvent.category === 'string' && rawEvent.category.trim()
        ? rawEvent.category.trim()
        : typeof rawEvent.riskCategory === 'string' && rawEvent.riskCategory.trim()
          ? rawEvent.riskCategory.trim()
          : 'other';
      const reason = redactSecrets(
        String(rawEvent.reason ?? rawEvent.confirmationReason ?? '위험 작업 실행 전 승인 필요')
      );
      const rawSummary = String(rawEvent.actionSummary ?? rawEvent.summary ?? rawEvent.command ?? rawEvent.action ?? '');
      const actionSummary = sanitizeApprovalSummary(rawSummary, category);
      const step = asNumber(rawEvent.step) ?? undefined;
      const target = typeof rawEvent.target === 'string' ? redactSecrets(rawEvent.target) : undefined;
      const approval: PendingApproval = {
        id: approvalId,
        source: 'continuous',
        category,
        reason,
        actionSummary,
        ...(step !== undefined ? { step: Math.floor(step) } : {}),
        ...(target ? { target } : {}),
        createdAt: asNumber(rawEvent.createdAt) ?? now,
        oneTime: true,
      };
      const filtered = next.pendingApprovals.filter((item) => item.id !== approvalId);
      next.pendingApprovals = [...filtered, approval];
      if (next.phase === 'starting' || next.phase === 'running') {
        next.phase = 'awaiting_approval';
      }
      next.recentEvents = appendLogEntry(next.recentEvents, {
        at: now,
        level: 'warn',
        text: `승인 대기 [${category}]: ${reason}`,
      });
      return next;
    }

    case 'approval_resolved': {
      const approvalId = String(rawEvent.approvalId ?? rawEvent.pendingId ?? rawEvent.id ?? '').trim();
      if (!approvalId) return next;
      next.pendingApprovals = next.pendingApprovals.filter((item) => item.id !== approvalId);
      const hasContinuousPending = next.pendingApprovals.some((item) => item.source === 'continuous');
      if (!hasContinuousPending && next.phase === 'awaiting_approval') {
        next.phase = 'running';
      }
      return next;
    }

    case 'paused': {
      next.phase = 'paused';
      next.recentEvents = appendLogEntry(next.recentEvents, {
        at: now,
        level: 'info',
        text: typeof rawEvent.reason === 'string' && rawEvent.reason.trim()
          ? `일시정지됨 (${rawEvent.reason})`
          : '실행 일시정지됨',
      });
      return next;
    }

    case 'resumed': {
      next.phase = 'running';
      if (next.preemption?.active) {
        next.preemption = { ...next.preemption, active: false };
      }
      next.recentEvents = appendLogEntry(next.recentEvents, {
        at: now,
        level: 'info',
        text: '연속 자율 실행 재개됨',
      });
      return next;
    }

    case 'stopped':
    case 'cancelled': {
      next.phase = 'idle';
      next.endedAt = now;
      next.pendingApprovals = next.pendingApprovals.filter((item) => item.source !== 'continuous');
      next.recentEvents = appendLogEntry(next.recentEvents, {
        at: now,
        level: 'info',
        text: typeof rawEvent.reason === 'string' && rawEvent.reason.trim()
          ? `실행 중단됨 (${rawEvent.reason})`
          : '실행 중단됨',
      });
      return next;
    }

    case 'completed':
    case 'done': {
      next.phase = 'completed';
      next.endedAt = now;
      next.pendingApprovals = next.pendingApprovals.filter((item) => item.source !== 'continuous');
      const stepCount = asNumber(rawEvent.stepCount ?? rawEvent.steps);
      if (stepCount !== null) {
        next.telemetry = { ...next.telemetry, stepCount: Math.max(next.telemetry.stepCount, Math.floor(stepCount)), updatedAt: now };
      }
      next.recentEvents = appendLogEntry(next.recentEvents, {
        at: now,
        level: 'info',
        text: typeof rawEvent.summary === 'string' && rawEvent.summary.trim()
          ? `완료: ${rawEvent.summary}`
          : '자율 작업 완료',
      });
      return next;
    }

    case 'error': {
      const msg = redactSecrets(String(rawEvent.message ?? rawEvent.error ?? '알 수 없는 실행 오류'));
      next.errorMessage = msg;
      next.recentEvents = appendLogEntry(next.recentEvents, {
        at: now,
        level: 'error',
        text: msg,
      });
      if (rawEvent.fatal === true) {
        next.phase = 'failed';
        next.endedAt = now;
        next.pendingApprovals = next.pendingApprovals.filter((item) => item.source !== 'continuous');
      }
      return next;
    }

    default:
      return next;
  }
}

export function parseWindowOptions(reply: unknown): TargetWindowOption[] {
  const rec = asRecord(reply);
  if (!rec) return [];
  const rawList = Array.isArray(rec.windows)
    ? rec.windows
    : Array.isArray(rec.data)
      ? rec.data
      : Array.isArray(rec.result)
        ? rec.result
        : [];
  const seen = new Set<string>();
  const out: TargetWindowOption[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const item = asRecord(rawList[i]);
    if (!item) continue;
    const app = redactSecrets(String(item.app ?? item.owner ?? item.ownerName ?? item.bundleId ?? '')).trim();
    const title = redactSecrets(String(item.title ?? item.name ?? '')).trim();
    const id = String(item.id ?? item.windowId ?? item.wid ?? `${app || 'win'}-${i}`);
    if (seen.has(id)) continue;
    seen.add(id);
    const label = app && title ? `${app} — ${title}` : app || title || `Window #${id}`;
    out.push({ id, app, title, label: label.slice(0, 96) });
  }
  return out;
}

export function formatMs(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${Math.round(value)}ms`;
}

export function formatPct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const rounded = Math.round(value * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}%`;
}

export function tierStatusMeta(status: TierStatus): { label: string; color: string; pulse?: boolean } {
  switch (status) {
    case 'active':
      return { label: '활성', color: 'var(--ok)', pulse: true };
    case 'connected':
      return { label: '연결됨', color: 'var(--accent)' };
    case 'fallback':
      return { label: '폴백', color: 'var(--warn)' };
    case 'idle':
      return { label: '대기', color: 'var(--muted)' };
    case 'offline':
      return { label: '오프라인', color: 'var(--danger)' };
  }
}

export function phaseMeta(phase: ContinuousRunPhase): { label: string; color: string } {
  switch (phase) {
    case 'starting':
      return { label: '엔진 시작 중', color: 'var(--accent)' };
    case 'running':
      return { label: '자율 실행 중', color: 'var(--ok)' };
    case 'paused':
      return { label: '일시정지', color: 'var(--warn)' };
    case 'awaiting_approval':
      return { label: '승인 대기', color: 'var(--warn)' };
    case 'preempted':
      return { label: '사용자 개입 중단', color: 'var(--danger)' };
    case 'stopping':
      return { label: '중단 중', color: 'var(--warn)' };
    case 'completed':
      return { label: '완료', color: 'var(--ok)' };
    case 'failed':
      return { label: '오류 종료', color: 'var(--danger)' };
    case 'unavailable':
      return { label: '엔진 미설치', color: 'var(--warn)' };
    case 'idle':
    default:
      return { label: '대기', color: 'var(--muted)' };
  }
}

export function approvalCategoryMeta(category: string): { label: string; color: string } {
  switch (category.toLowerCase()) {
    case 'destructive':
      return { label: '파괴적 작업', color: 'var(--danger)' };
    case 'payment':
      return { label: '결제 · 송금', color: 'var(--danger)' };
    case 'auth':
    case 'input-sensitive':
      return { label: '인증 · 민감 입력', color: 'var(--danger)' };
    case 'app-quit':
      return { label: '앱 종료', color: 'var(--warn)' };
    case 'system':
      return { label: '시스템 변경', color: 'var(--warn)' };
    case 'file-write':
      return { label: '파일 쓰기', color: 'var(--warn)' };
    case 'network':
      return { label: '외부 전송', color: 'var(--accent)' };
    default:
      return { label: category || '확인 필요', color: 'var(--warn)' };
  }
}
