import { useCallback, useEffect, useState } from 'react';
import {
  Bell,
  Film,
  GitBranch,
  Globe,
  Languages,
  Minimize2,
  MousePointerClick,
  Network,
  PieChart,
  Sparkles,
  Terminal,
  type LucideIcon,
} from 'lucide-react';
import {
  BUILTIN_PLUGIN_IDS,
  getDeskKernelBridge,
  useIntrospectionStore,
  useLayoutStore,
  usePluginConfigStore,
  type KernelIntrospectionSnapshot,
  type PluginNodeSnapshot,
  type RuntimeAssetsProjection,
  type RuntimeContextAsset,
} from '../../kernel/client';
import { useShellNavStore, type SelectedExtensionTarget } from '../../store/shellNavStore';
import type { PiStatus } from '../agent-pi/manifest';

export const EXT_ADAPTER_IDS = [
  BUILTIN_PLUGIN_IDS.AGENT_AGY,
  BUILTIN_PLUGIN_IDS.AGENT_CLAUDE,
  BUILTIN_PLUGIN_IDS.AGENT_CODEX,
] as const;

export const EXT_ADAPTER_LABELS: Record<string, string> = {
  [BUILTIN_PLUGIN_IDS.AGENT_AGY]: '반중력',
  [BUILTIN_PLUGIN_IDS.AGENT_CLAUDE]: 'Claude',
  [BUILTIN_PLUGIN_IDS.AGENT_CODEX]: 'Codex',
};

export type BuiltinCapabilityId =
  | 'git-worktree'
  | 'browser-preview'
  | 'terminal-exec'
  | 'visualization'
  | 'token-band-hud'
  | 'korean-pack'
  | 'auto-compact'
  | 'multi-model-orch'
  | 'hand-v2-control'
  | 'notify-feedback'
  | 'pi-media';

export type CapabilityStatus = 'active' | 'off' | 'not-installed' | 'unavailable';

export interface BuiltinCapabilityDef {
  readonly id: BuiltinCapabilityId;
  readonly label: string;
  readonly description: string;
  readonly category: string;
  readonly icon: LucideIcon;
  readonly color: string;
  readonly backingKind: 'plugin' | 'plugin-and-bundle' | 'agy-bundle' | 'plugin-config' | 'pi-status';
  readonly pluginId?: string;
  readonly configKey?: string;
  readonly configDefault?: boolean;
  readonly bundleSlug?: string;
}

export const BUILTIN_CAPABILITIES: readonly BuiltinCapabilityDef[] = [
  {
    id: 'git-worktree',
    label: 'Git & 워크트리',
    description: '저장소 변경 사항 비교(Diff), 브랜치·워크트리 탐색 및 코드 리뷰 패인을 제공합니다.',
    category: '작업 공간',
    icon: GitBranch,
    color: '#f97316',
    backingKind: 'plugin',
    pluginId: BUILTIN_PLUGIN_IDS.PANE_GIT_DIFF,
  },
  {
    id: 'browser-preview',
    label: '브라우저 프리뷰',
    description: '앱 안에서 로컬 서버와 웹 문서를 바로 미리 보고 조작하는 내장 웹뷰 패인입니다.',
    category: '작업 공간',
    icon: Globe,
    color: '#3b82f6',
    backingKind: 'plugin',
    pluginId: BUILTIN_PLUGIN_IDS.PANE_WEBVIEW,
  },
  {
    id: 'terminal-exec',
    label: '터미널 & 실행',
    description: '내장 PTY 터미널과 셸 실행 환경을 분할 패인에서 즉시 사용합니다.',
    category: '작업 공간',
    icon: Terminal,
    color: '#0ea5e9',
    backingKind: 'plugin',
    pluginId: BUILTIN_PLUGIN_IDS.PANE_TERMINAL,
  },
  {
    id: 'visualization',
    label: '시각화',
    description: 'HTML·SVG·차트 아티팩트 프리뷰와 generative-ui 번들 도구를 함께 관리합니다.',
    category: '생성 · 표현',
    icon: Sparkles,
    color: '#f59e0b',
    backingKind: 'plugin-and-bundle',
    pluginId: BUILTIN_PLUGIN_IDS.PANE_ARTIFACT,
    bundleSlug: 'generative-ui',
  },
  {
    id: 'token-band-hud',
    label: '토큰 밴드 HUD',
    description: '세션별 컨텍스트 사용량·캐시 효율과 3사 할당량(Quota)을 실시간으로 시각화합니다.',
    category: '모니터링',
    icon: PieChart,
    color: '#8b5cf6',
    backingKind: 'plugin',
    pluginId: BUILTIN_PLUGIN_IDS.HUD_TOKEN_BAR,
  },
  {
    id: 'korean-pack',
    label: '한국어 응답 팩',
    description: 'Antigravity 번들 플러그인으로 한국어 응답 품질과 용어 일관성을 높입니다.',
    category: '언어 · 번들',
    icon: Languages,
    color: '#10b981',
    backingKind: 'agy-bundle',
    bundleSlug: 'korean-pack',
  },
  {
    id: 'auto-compact',
    label: '자동 컨텍스트 압축',
    description: '대화가 길어지면 agy 워커가 오래된 맥락을 자동 요약·압축해 토큰 한도를 보호합니다.',
    category: '에이전트',
    icon: Minimize2,
    color: '#6366f1',
    backingKind: 'plugin-config',
    pluginId: BUILTIN_PLUGIN_IDS.AGENT_AGY,
    configKey: 'autoCompactEnabled',
    configDefault: true,
  },
  {
    id: 'multi-model-orch',
    label: '멀티모델 협업',
    description: '반중력·Claude·Codex 간 병렬 위임과 쿼타 소진 시 자동 우회를 활성화합니다.',
    category: '에이전트',
    icon: Network,
    color: '#a855f7',
    backingKind: 'plugin-config',
    pluginId: 'agent-orchestrator',
    configKey: 'enabled',
    configDefault: true,
  },
  {
    id: 'hand-v2-control',
    label: 'hand-v2 로컬 화면 제어 · v3 HUD',
    description: '로컬 hand-v2 데몬 제어와 hand-v3 연속 자율 실행 HUD, 실시간 스티어링, 위험 작업 1회 승인 카드를 제공합니다.',
    category: '시스템',
    icon: MousePointerClick,
    color: '#0284c7',
    backingKind: 'plugin',
    pluginId: BUILTIN_PLUGIN_IDS.HAND_V2_CONTROL,
  },
  {
    id: 'notify-feedback',
    label: '알림 · 완료 사운드',
    description: '응답 완료·승인 대기·오류 발생 시 macOS 시스템 알림과 완료 사운드를 울립니다.',
    category: '시스템',
    icon: Bell,
    color: '#ec4899',
    backingKind: 'plugin',
    pluginId: BUILTIN_PLUGIN_IDS.NOTIFY_FEEDBACK,
  },
  {
    id: 'pi-media',
    label: 'Pi 미디어 읽기',
    description: 'Pi 확장의 video_read·audio_read 도구와 FFmpeg/ffprobe 설치 상태를 확인합니다.',
    category: '런타임 진단',
    icon: Film,
    color: '#f43f5e',
    backingKind: 'pi-status',
  },
];

export const SURFACED_BUNDLE_SLUGS = ['korean-pack', 'generative-ui', 'token-band'] as const;

export function getStatusPillLabel(status: CapabilityStatus): string | null {
  switch (status) {
    case 'active':
      return null;
    case 'off':
      return '꺼짐';
    case 'not-installed':
      return '설치되지 않음';
    case 'unavailable':
      return '사용할 수 없음';
  }
}

export function getAdapterLabel(adapterId: string): string {
  return EXT_ADAPTER_LABELS[adapterId] || adapterId.replace(/^agent-/, '');
}

export function matchBundleSlug(asset: RuntimeContextAsset, slug: string): boolean {
  const lower = slug.toLowerCase();
  const idLower = asset.id.toLowerCase();
  const nameLower = asset.name.toLowerCase();
  const pathLower = asset.sourcePath.toLowerCase();
  return (
    idLower === `plugin:${lower}` ||
    idLower.endsWith(`:${lower}`) ||
    idLower.includes(lower) ||
    nameLower.includes(lower) ||
    pathLower.endsWith(`/${lower}`)
  );
}

export function isSurfacedBundle(asset: RuntimeContextAsset): boolean {
  return SURFACED_BUNDLE_SLUGS.some((slug) => matchBundleSlug(asset, slug));
}

export function findPluginBundleAsset(
  runtimeAssetsByAdapter: Record<string, RuntimeAssetsProjection> | undefined,
  slug: string,
  preferredAdapterId: string = BUILTIN_PLUGIN_IDS.AGENT_AGY
): { adapterId: string; asset: RuntimeContextAsset } | null {
  if (!runtimeAssetsByAdapter) return null;
  const order = [
    preferredAdapterId,
    ...Object.keys(runtimeAssetsByAdapter).filter((id) => id !== preferredAdapterId),
  ];
  for (const adapterId of order) {
    const proj = runtimeAssetsByAdapter[adapterId];
    if (!proj) continue;
    const found = proj.assets.find((a) => a.kind === 'plugin-bundle' && matchBundleSlug(a, slug));
    if (found) return { adapterId, asset: found };
  }
  return null;
}

export function isDeskPluginEnabled(
  pluginId: string,
  snapshot: KernelIntrospectionSnapshot | null
): boolean {
  const node = snapshot?.plugins[pluginId];
  if (!node) return true; // Optimistic default while snapshot hydrates in pure browser preview
  return node.enabledInConfig && node.lifecycleState !== 'disabled';
}

export interface ResolveCapabilityContext {
  snapshot: KernelIntrospectionSnapshot | null;
  runtimeAssetsByAdapter?: Record<string, RuntimeAssetsProjection>;
  configsByPlugin: Record<string, Record<string, unknown>>;
  piStatus: PiStatus | null;
  piLoaded: boolean;
}

export function resolveCapabilityStatus(
  cap: BuiltinCapabilityDef,
  ctx: ResolveCapabilityContext
): CapabilityStatus {
  const { snapshot, configsByPlugin, piStatus, piLoaded } = ctx;
  const assetsMap = ctx.runtimeAssetsByAdapter || snapshot?.runtimeAssetsByAdapter;

  if (cap.backingKind === 'plugin' || cap.backingKind === 'plugin-and-bundle') {
    if (!cap.pluginId) return 'unavailable';
    if (snapshot && !snapshot.plugins[cap.pluginId]) return 'not-installed';
    return isDeskPluginEnabled(cap.pluginId, snapshot) ? 'active' : 'off';
  }

  if (cap.backingKind === 'agy-bundle') {
    if (!cap.bundleSlug) return 'not-installed';
    const found = findPluginBundleAsset(assetsMap, cap.bundleSlug);
    if (!found) return 'not-installed';
    return found.asset.enabled ? 'active' : 'off';
  }

  if (cap.backingKind === 'plugin-config') {
    if (!cap.pluginId || !cap.configKey) return 'unavailable';
    if (snapshot && !snapshot.plugins[cap.pluginId]) return 'not-installed';
    const cfg = configsByPlugin[cap.pluginId] || snapshot?.plugins[cap.pluginId]?.currentConfig || {};
    const raw = cfg[cap.configKey];
    const enabled = raw === undefined ? cap.configDefault !== false : raw !== false;
    return enabled ? 'active' : 'off';
  }

  if (cap.backingKind === 'pi-status') {
    if (!piLoaded) return 'unavailable';
    if (!piStatus) return 'unavailable';
    return piStatus.media && piStatus.ffmpeg ? 'active' : 'unavailable';
  }

  return 'unavailable';
}

export interface UserPluginItem {
  readonly kind: 'local-desk' | 'agent-bundle';
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly adapterId?: string;
  readonly adapterLabel?: string;
  readonly deskNode?: PluginNodeSnapshot;
  readonly asset?: RuntimeContextAsset;
}

export function collectUserPlugins(
  snapshot: KernelIntrospectionSnapshot | null,
  runtimeAssetsByAdapter: Record<string, RuntimeAssetsProjection> | undefined
): UserPluginItem[] {
  const items: UserPluginItem[] = [];

  if (snapshot) {
    for (const node of Object.values(snapshot.plugins)) {
      if (node.origin !== 'local-dev') continue;
      items.push({
        kind: 'local-desk',
        id: node.id,
        name: node.manifest.name,
        description: node.manifest.description,
        enabled: node.enabledInConfig && node.lifecycleState !== 'disabled',
        deskNode: node,
      });
    }
  }

  if (runtimeAssetsByAdapter) {
    const seen = new Set<string>();
    for (const [adapterId, proj] of Object.entries(runtimeAssetsByAdapter)) {
      for (const asset of proj.assets) {
        if (asset.kind !== 'plugin-bundle') continue;
        if (isSurfacedBundle(asset)) continue;
        const dedupeKey = `${adapterId}:${asset.id}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        items.push({
          kind: 'agent-bundle',
          id: asset.id,
          name: asset.name,
          description: asset.description,
          enabled: asset.enabled,
          adapterId,
          adapterLabel: getAdapterLabel(adapterId),
          asset,
        });
      }
    }
  }

  items.sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    return a.name.localeCompare(b.name, 'ko');
  });
  return items;
}

export interface McpConnectorItem {
  readonly adapterId: string;
  readonly adapterLabel: string;
  readonly asset: RuntimeContextAsset;
}

export function collectMcpConnectors(
  runtimeAssetsByAdapter: Record<string, RuntimeAssetsProjection> | undefined,
  adapterFilter: string = 'all'
): McpConnectorItem[] {
  if (!runtimeAssetsByAdapter) return [];
  const items: McpConnectorItem[] = [];
  for (const [adapterId, proj] of Object.entries(runtimeAssetsByAdapter)) {
    if (adapterFilter !== 'all' && adapterId !== adapterFilter) continue;
    for (const asset of proj.assets) {
      if (asset.kind !== 'mcp') continue;
      items.push({
        adapterId,
        adapterLabel: getAdapterLabel(adapterId),
        asset,
      });
    }
  }
  items.sort((a, b) => {
    if (a.asset.enabled !== b.asset.enabled) return a.asset.enabled ? -1 : 1;
    return a.asset.name.localeCompare(b.asset.name, 'ko');
  });
  return items;
}

export function getBundleChildAssets(
  runtimeAssetsByAdapter: Record<string, RuntimeAssetsProjection> | undefined,
  adapterId: string | undefined,
  bundleAsset: RuntimeContextAsset
): RuntimeContextAsset[] {
  if (!runtimeAssetsByAdapter || !adapterId) return [];
  const proj = runtimeAssetsByAdapter[adapterId];
  if (!proj) return [];
  const rawSlug = bundleAsset.id.replace(/^plugin:/, '').toLowerCase();
  const baseName = bundleAsset.sourcePath.split('/').filter(Boolean).pop()?.toLowerCase() || '';
  return proj.assets.filter((a) => {
    if (a.kind === 'plugin-bundle') return false;
    const parent = a.parentPluginName?.toLowerCase();
    if (!parent) return false;
    return parent === rawSlug || (baseName && parent === baseName);
  });
}

export function formatCompactTokens(tokens: number): string {
  if (!tokens || tokens <= 0) return '0';
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(tokens >= 10000 ? 0 : 1)}k`;
  return String(tokens);
}

export function openExtensionsPane(target?: SelectedExtensionTarget | null): void {
  const nav = useShellNavStore.getState();
  nav.setActiveRail('extensions');
  if (target !== undefined) {
    nav.selectExtension(target);
    if (target?.kind === 'connector') {
      nav.setExtensionsTab('connectors');
    } else if (target) {
      nav.setExtensionsTab('extensions');
    }
  }

  const layout = useLayoutStore.getState();
  if (!layout.sidebarOpen) {
    layout.setSidebarOpen(true);
  }

  // Focus existing singleton extensions (or legacy plugin-studio) tab if present
  for (const grp of Object.values(layout.groups)) {
    const existing = grp.tabs.find(
      (t) => t.paneType === 'extensions' || t.paneType === 'plugin-studio'
    );
    if (existing) {
      layout.setActiveTab(grp.id, existing.id);
      return;
    }
  }

  layout.openTab('extensions');
}

export async function revealPathInFinder(targetPath: string): Promise<void> {
  const bridge = getDeskKernelBridge();
  const pushToast = useIntrospectionStore.getState().pushToast;
  if (!bridge) {
    pushToast('데스크톱 앱 환경에서만 Finder 열기를 지원합니다.', 'warn');
    return;
  }
  try {
    const res = await bridge.rpc.invoke<{ ok: boolean; error?: string }>(
      'plugin-studio:reveal-path',
      { targetPath }
    );
    if (res && !res.ok) {
      pushToast(res.error || '경로를 찾을 수 없습니다.', 'warn');
    }
  } catch {
    try {
      await bridge.rpc.invoke('kernel:shell:show-in-finder', { targetPath });
    } catch (err) {
      pushToast(err instanceof Error ? err.message : '경로를 열 수 없습니다.', 'error');
    }
  }
}

export const CONTROL_MODE_META: Record<
  RuntimeContextAsset['controlMode'],
  { label: string; tone: 'ok' | 'accent' | 'warn' | 'muted' }
> = {
  'live-toggle': { label: '즉시 전환', tone: 'ok' },
  'next-turn': { label: '다음 턴 반영', tone: 'accent' },
  'new-session': { label: '새 세션 반영', tone: 'accent' },
  'global-only': { label: '전역 CLI 설정', tone: 'warn' },
  'read-only-cli': { label: '읽기 전용', tone: 'muted' },
};

// Module-level guards so multiple mounted views don't spam initial RPC scans
let initialScanStarted = false;
let cachedPiStatus: PiStatus | null = null;
let cachedPiLoaded = false;

export interface ExtensionsDataState {
  snapshot: KernelIntrospectionSnapshot | null;
  configsByPlugin: Record<string, Record<string, unknown>>;
  piStatus: PiStatus | null;
  piLoaded: boolean;
  extraProjections: Record<string, RuntimeAssetsProjection>;
  runtimeAssetsByAdapter: Record<string, RuntimeAssetsProjection>;
  scanning: boolean;
  rescanAssets: (adapterId?: string) => Promise<void>;
  refreshPiStatus: () => Promise<void>;
  togglePlugin: (pluginId: string, nextEnabled: boolean) => Promise<boolean>;
  toggleRuntimeAsset: (
    adapterId: string,
    asset: RuntimeContextAsset,
    nextEnabled?: boolean
  ) => Promise<boolean>;
  updatePluginConfig: (pluginId: string, patch: Record<string, unknown>) => Promise<boolean>;
  mountLocalPlugin: () => Promise<void>;
  openConfigFile: () => Promise<void>;
  revealSourceForPlugin: (pluginId: string) => Promise<void>;
  reloadPlugin: (pluginId: string) => Promise<void>;
  unmountLocalPlugin: (pluginId: string) => Promise<void>;
}

export function useExtensionsData(): ExtensionsDataState {
  const snapshot = useIntrospectionStore((s) => s.snapshot);
  const acquireLive = useIntrospectionStore((s) => s.acquireLiveSubscription);
  const sendCommand = useIntrospectionStore((s) => s.sendCommand);
  const pushToast = useIntrospectionStore((s) => s.pushToast);
  const configsByPlugin = usePluginConfigStore((s) => s.configsByPlugin);
  const setPluginConfig = usePluginConfigStore((s) => s.setPluginConfig);

  const [piStatus, setPiStatus] = useState<PiStatus | null>(cachedPiStatus);
  const [piLoaded, setPiLoaded] = useState<boolean>(cachedPiLoaded);
  const [extraProjections, setExtraProjections] = useState<Record<string, RuntimeAssetsProjection>>({});
  const [scanning, setScanning] = useState(false);

  useEffect(() => {
    const release = acquireLive();
    return () => release();
  }, [acquireLive]);

  const refreshPiStatus = useCallback(async () => {
    const bridge = getDeskKernelBridge();
    if (!bridge) {
      cachedPiLoaded = true;
      setPiLoaded(true);
      return;
    }
    try {
      const value = await bridge.rpc.invoke<PiStatus>('agent-pi:status');
      cachedPiStatus = value || null;
      cachedPiLoaded = true;
      setPiStatus(value || null);
      setPiLoaded(true);
    } catch {
      cachedPiStatus = null;
      cachedPiLoaded = true;
      setPiStatus(null);
      setPiLoaded(true);
    }
  }, []);

  const rescanAssets = useCallback(
    async (adapterId?: string) => {
      const bridge = getDeskKernelBridge();
      if (!bridge) return;
      setScanning(true);
      try {
        await sendCommand(
          adapterId
            ? { type: 'runtime-asset:rescan', adapterPluginId: adapterId }
            : { type: 'runtime-asset:rescan' }
        );
        const targets = adapterId ? [adapterId] : [...EXT_ADAPTER_IDS];
        const results = await Promise.allSettled(
          targets.map(async (id) => {
            const proj = await bridge.rpc.invoke<RuntimeAssetsProjection>(`${id}:assets.scan`, {});
            return { id, proj };
          })
        );
        const nextMap: Record<string, RuntimeAssetsProjection> = {};
        for (const r of results) {
          if (r.status === 'fulfilled' && r.value.proj) {
            nextMap[r.value.proj.adapterPluginId || r.value.id] = r.value.proj;
          }
        }
        if (Object.keys(nextMap).length > 0) {
          setExtraProjections((prev) => ({ ...prev, ...nextMap }));
        }
      } finally {
        setScanning(false);
      }
    },
    [sendCommand]
  );

  useEffect(() => {
    if (!cachedPiLoaded) {
      void refreshPiStatus();
    }
    if (!initialScanStarted) {
      initialScanStarted = true;
      void rescanAssets();
    }
  }, [refreshPiStatus, rescanAssets]);

  const runtimeAssetsByAdapter: Record<string, RuntimeAssetsProjection> = {
    ...(snapshot?.runtimeAssetsByAdapter || {}),
    ...extraProjections,
  };

  const togglePlugin = useCallback(
    async (pluginId: string, nextEnabled: boolean): Promise<boolean> => {
      const res = await sendCommand({ type: 'plugin:toggle', pluginId, enabled: nextEnabled });
      if (res.ok) {
        const label = snapshot?.plugins[pluginId]?.manifest.name || pluginId;
        pushToast(`${label} ${nextEnabled ? '활성화됨' : '비활성화됨'}`, 'info');
        return true;
      }
      pushToast(res.error || '상태를 변경하지 못했습니다.', 'error');
      return false;
    },
    [pushToast, sendCommand, snapshot?.plugins]
  );

  const toggleRuntimeAsset = useCallback(
    async (
      adapterId: string,
      asset: RuntimeContextAsset,
      explicitNext?: boolean
    ): Promise<boolean> => {
      if (asset.controlMode === 'read-only-cli') {
        pushToast('읽기 전용 항목은 여기서 변경할 수 없습니다.', 'warn');
        return false;
      }
      const nextEnabled = explicitNext ?? !asset.enabled;
      if (asset.controlMode === 'global-only') {
        const confirmed = window.confirm(
          `"${asset.name}"은(는) 전역 CLI 설정을 변경합니다.\n` +
            `다른 터미널과 새 세션에도 함께 적용됩니다. 계속할까요?`
        );
        if (!confirmed) return false;
      }
      const res = await sendCommand({
        type: 'runtime-asset:toggle',
        adapterPluginId: adapterId,
        assetId: asset.id,
        enabled: nextEnabled,
        scope: asset.controlMode === 'global-only' ? 'global' : 'workspace',
      });
      if (res.ok) {
        pushToast(`${asset.name} ${nextEnabled ? '활성화됨' : '비활성화됨'}`, 'info');
        // Refresh scanned projection for this adapter so sidebar & detail stay aligned
        const bridge = getDeskKernelBridge();
        if (bridge) {
          try {
            const proj = await bridge.rpc.invoke<RuntimeAssetsProjection>(
              `${adapterId}:assets.scan`,
              {}
            );
            if (proj) {
              setExtraProjections((prev) => ({
                ...prev,
                [proj.adapterPluginId || adapterId]: proj,
              }));
            }
          } catch {
            // snapshot delta already updated from introspection
          }
        }
        return true;
      }
      pushToast(res.error || '항목 토글에 실패했습니다.', 'error');
      return false;
    },
    [pushToast, sendCommand]
  );

  const updatePluginConfig = useCallback(
    async (pluginId: string, patch: Record<string, unknown>): Promise<boolean> => {
      const prev = usePluginConfigStore.getState().configsByPlugin[pluginId] || {};
      setPluginConfig(pluginId, { ...prev, ...patch });
      const res = await sendCommand({ type: 'plugin:update-config', pluginId, patch });
      if (res.ok) {
        if (res.data && typeof res.data === 'object') {
          setPluginConfig(pluginId, res.data as Record<string, unknown>);
        }
        return true;
      }
      setPluginConfig(pluginId, prev);
      pushToast(res.error || '설정을 저장하지 못했습니다.', 'error');
      return false;
    },
    [pushToast, sendCommand, setPluginConfig]
  );

  const mountLocalPlugin = useCallback(async () => {
    const res = await sendCommand({ type: 'plugin:mount-local-dialog', watch: true });
    if (res.ok) {
      pushToast('로컬 플러그인이 추가되었습니다.', 'info');
    } else if (res.error && !/cancel/i.test(res.error)) {
      pushToast(res.error, 'error');
    }
  }, [pushToast, sendCommand]);

  const openConfigFile = useCallback(async () => {
    const res = await sendCommand({ type: 'plugin:open-config-file' });
    if (!res.ok) {
      pushToast(res.error || '설정 파일을 열 수 없습니다.', 'warn');
    }
  }, [pushToast, sendCommand]);

  const revealSourceForPlugin = useCallback(
    async (pluginId: string) => {
      const res = await sendCommand({ type: 'plugin:reveal-source', pluginId });
      if (!res.ok) {
        pushToast(res.error || '소스 폴더를 찾을 수 없습니다.', 'warn');
      }
    },
    [pushToast, sendCommand]
  );

  const reloadPlugin = useCallback(
    async (pluginId: string) => {
      const res = await sendCommand({ type: 'plugin:reload', pluginId });
      if (res.ok) {
        pushToast(`${pluginId} 다시 로드됨`, 'info');
      } else {
        pushToast(res.error || '다시 로드 실패', 'error');
      }
    },
    [pushToast, sendCommand]
  );

  const unmountLocalPlugin = useCallback(
    async (pluginId: string) => {
      const confirmed = window.confirm(`"${pluginId}" 로컬 플러그인을 제거할까요?\n디스크 파일은 삭제되지 않습니다.`);
      if (!confirmed) return;
      const res = await sendCommand({ type: 'plugin:unmount-local', pluginId });
      if (res.ok) {
        pushToast(`${pluginId} 제거됨`, 'info');
        const sel = useShellNavStore.getState().selectedExtension;
        if (sel?.kind === 'plugin' && sel.id === pluginId) {
          useShellNavStore.getState().selectExtension(null);
        }
      } else {
        pushToast(res.error || '제거 실패', 'error');
      }
    },
    [pushToast, sendCommand]
  );

  return {
    snapshot,
    configsByPlugin,
    piStatus,
    piLoaded,
    extraProjections,
    runtimeAssetsByAdapter,
    scanning,
    rescanAssets,
    refreshPiStatus,
    togglePlugin,
    toggleRuntimeAsset,
    updatePluginConfig,
    mountLocalPlugin,
    openConfigFile,
    revealSourceForPlugin,
    reloadPlugin,
    unmountLocalPlugin,
  };
}
