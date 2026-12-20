import React, { useState } from 'react';
import { ArrowLeft, Blocks, Cable, type LucideIcon } from 'lucide-react';
import {
  getDeskKernelBridge,
  SchemaSettingsForm,
  useIntrospectionStore,
  useLayoutStore,
  type PaneComponentProps,
  type PluginNodeSnapshot,
  type RuntimeContextAsset,
} from '../../kernel/client';
import { useShellNavStore } from '../../store/shellNavStore';
import {
  BUILTIN_CAPABILITIES,
  CONTROL_MODE_META,
  collectMcpConnectors,
  collectUserPlugins,
  findPluginBundleAsset,
  getBundleChildAssets,
  getStatusPillLabel,
  resolveCapabilityStatus,
  useExtensionsData,
  type BuiltinCapabilityDef,
  type ExtensionsDataState,
} from './catalog';

const impactLabels = {
  instant: '즉시 전환',
  'stateful-pane': '탭 상태 보존',
  'dependency-critical': '의존 플러그인에 영향',
};

const button = 'inline-flex items-center gap-2 rounded-lg border border-[var(--border-strong)] px-3 py-2 text-xs hover:bg-[var(--surface-active)] disabled:opacity-50 cursor-pointer disabled:cursor-default';
const row = 'flex flex-wrap items-center gap-2';
const section = 'mt-7 border-t border-[var(--border)] pt-5 space-y-3';
const muted = 'text-[var(--muted)] text-xs';
const pill = 'rounded-full bg-[var(--surface)] px-2.5 py-1 text-xs text-[var(--fg-soft)]';

function Badge({ icon: Icon, color = 'var(--accent)' }: { icon: LucideIcon; color?: string }) {
  return (
    <span className="inline-flex shrink-0 rounded-xl p-2.5"
      style={{ color, background: `color-mix(in srgb, ${color} 12%, transparent)` }}>
      <Icon size={21} />
    </span>
  );
}

function Switch({ label, enabled, change }: {
  label: string;
  enabled: boolean;
  change: (next: boolean) => Promise<boolean>;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <button type="button" role="switch" aria-label={label} aria-checked={enabled}
      disabled={busy} onClick={async () => {
        setBusy(true);
        try {
          await change(!enabled);
        } finally {
          setBusy(false);
        }
      }}
      className="flex shrink-0 h-[22px] w-[38px] items-center rounded-full cursor-pointer transition-colors disabled:opacity-50"
      style={{ background: enabled ? 'var(--accent)' : 'var(--border-strong)' }}>
      <span className="size-4 rounded-full bg-white shadow transition-transform"
        style={{ transform: enabled ? 'translateX(19px)' : 'translateX(3px)' }} />
    </button>
  );
}

function Header({ title, icon, color, badge, description, children }: React.PropsWithChildren<{
  title: string; icon: LucideIcon; color?: string; badge: string; description: string;
}>) {
  return (
    <header className="mb-6 space-y-4">
      <div className={row}>
        <Badge icon={icon} color={color} />
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        <span className={pill}>{badge}</span>
        <div className="ml-auto">{children}</div>
      </div>
      {description && <p className="leading-relaxed text-[var(--fg-soft)]">{description}</p>}
    </header>
  );
}

function Settings({ data, node }: { data: ExtensionsDataState; node?: PluginNodeSnapshot }) {
  if (!node?.manifest.configSchema?.length) return null;
  return (
    <section className={section}>
      <h2 className="font-semibold">설정</h2>
      <SchemaSettingsForm
        schema={node.manifest.configSchema}
        values={data.configsByPlugin[node.id] ?? node.currentConfig}
        onChange={(patch) => void data.updatePluginConfig(node.id, patch)}
        onPickDirectory={async () =>
          getDeskKernelBridge()?.rpc.invoke<string | null>('plugin-studio:pick-directory').catch(() => null) ?? null
        }
      />
    </section>
  );
}

function AssetSwitch({ data, adapterId, asset }: {
  data: ExtensionsDataState; adapterId: string; asset: RuntimeContextAsset;
}) {
  if (asset.controlMode === 'read-only-cli') {
    return <span className={muted}>{asset.enabled ? '켜짐' : '꺼짐'} · 읽기 전용</span>;
  }
  return <Switch label={asset.name} enabled={asset.enabled}
    change={(next) => data.toggleRuntimeAsset(adapterId, asset, next)} />;
}

type CapabilityProps = { data: ExtensionsDataState; cap: BuiltinCapabilityDef };

function CapabilityControl({ cap, data }: CapabilityProps) {
  const status = resolveCapabilityStatus(cap, data);
  const { pluginId, configKey, backingKind } = cap;
  if (backingKind === 'pi-status') {
    return <span className={muted}>{!data.piLoaded ? '확인 중' : status === 'active' ? '사용 가능' : '진단 필요'}</span>;
  }
  if (backingKind === 'agy-bundle' && cap.bundleSlug) {
    const bundle = findPluginBundleAsset(data.runtimeAssetsByAdapter, cap.bundleSlug);
    if (bundle) return <AssetSwitch data={data} {...bundle} />;
    if (data.scanning) return <span className={muted}>확인 중</span>;
  }
  if (!pluginId || status === 'not-installed' || status === 'unavailable') {
    return <span className={muted}>{getStatusPillLabel(status)}</span>;
  }
  const enabled = status === 'active';
  if (backingKind === 'plugin-config' && configKey) {
    return <Switch label={cap.label} enabled={enabled}
      change={(next) => data.updatePluginConfig(pluginId, { [configKey]: next })} />;
  }
  if (data.snapshot?.plugins[pluginId]?.locked) return <span className={muted}>변경 불가</span>;
  return <Switch label={cap.label} enabled={enabled} change={(next) => data.togglePlugin(pluginId, next)} />;
}

function BuiltinDetail({ cap, data }: CapabilityProps) {
  const node = cap.pluginId ? data.snapshot?.plugins[cap.pluginId] : undefined;
  const pane = node?.manifest.contributes?.paneTypes?.[0];
  const bundle = cap.bundleSlug && findPluginBundleAsset(data.runtimeAssetsByAdapter, cap.bundleSlug);
  const pi = data.piStatus;
  return (
    <>
      <Header title={cap.label} icon={cap.icon} color={cap.color} badge={cap.category} description={cap.description}>
        <CapabilityControl cap={cap} data={data} />
      </Header>
      {pane && (
        <button className={button} disabled={resolveCapabilityStatus(cap, data) !== 'active'}
          onClick={() => useLayoutStore.getState().openTab(pane.type)}>
          {pane.label} 탭 열기
        </button>
      )}
      {cap.backingKind === 'pi-status' && (
        <section className={section}>
          <h2 className="font-semibold">설치 진단 · 읽기 전용</h2>
          <p>{pi
            ? `Pi ${pi.version ?? '버전 미확인'} · 미디어 도구 ${pi.media ? '설치됨' : '없음'} · FFmpeg/ffprobe ${pi.ffmpeg ? '설치됨' : '없음'}`
            : data.piLoaded ? 'Pi 상태를 가져올 수 없습니다.' : '확인 중…'}</p>
          <button className={button} onClick={data.refreshPiStatus}>다시 확인</button>
        </section>
      )}
      {bundle && (
        <section className={section}>
          {cap.backingKind === 'plugin-and-bundle' && (
            <div className={row}>
              <h2 className="font-semibold">{bundle.asset.name} 번들</h2>
              <AssetSwitch data={data} {...bundle} />
            </div>
          )}
          <AssetInfo data={data} {...bundle} />
        </section>
      )}
      <Settings node={node} data={data} />
    </>
  );
}

async function reveal(targetPath: string) {
  try {
    const ok = await getDeskKernelBridge()?.rpc.invoke<boolean>('kernel:shell:show-in-finder', { targetPath });
    if (ok) return;
  } catch {
    // Missing desktop bridge or unsupported shell operation.
  }
  useIntrospectionStore.getState().pushToast('Finder에서 경로를 열 수 없습니다.', 'warn');
}

function tokenCost(asset: RuntimeContextAsset) {
  const { basis, onDemandBody } = asset.tokenCost;
  if (basis === 'unmeasured') return '미측정';
  const extra = onDemandBody ? ` · 요청 시 +${onDemandBody.toLocaleString()}` : '';
  return `${asset.promptTokens.toLocaleString()} 토큰${extra} · ${basis === 'measured-cache' ? '캐시 실측' : '추정'}`;
}

function AssetInfo({ data, asset, adapterId }: {
  data: ExtensionsDataState; asset: RuntimeContextAsset; adapterId: string;
}) {
  const mode = CONTROL_MODE_META[asset.controlMode];
  const children = asset.kind === 'plugin-bundle'
    ? getBundleChildAssets(data.runtimeAssetsByAdapter, adapterId, asset) : [];
  return (
    <div className="space-y-4">
      <div className="space-y-2 rounded-xl bg-[var(--sidebar)] p-4 text-[var(--fg-soft)]">
        <p><strong style={{ color: `var(--${mode.tone})` }}>{mode.label}</strong> {asset.controlReason}</p>
        {asset.pendingNextSession && <p>새 세션에서 변경 사항이 적용됩니다.</p>}
        {asset.sideEffects?.map((note) => <p className={muted} key={note}>{note}</p>)}
        {asset.kind === 'mcp' && (
          <p>연결 · {!asset.enabled ? '꺼짐' : asset.authIssue?.required ? '인증 대기' : '활성화됨 (연결 미확인)'}</p>
        )}
        {asset.authIssue?.required
          ? <p className="text-[var(--warn)]">인증 필요 · {asset.authIssue.notice || 'CLI에서 인증해 주세요.'}</p>
          : asset.kind === 'mcp' && <p>인증 · 보고된 문제 없음</p>}
        <p>컨텍스트 비용 · {tokenCost(asset)}</p>
      </div>
      {asset.sourcePath && (
        <div className={row}>
          <button className={button} onClick={() => reveal(asset.sourcePath)}>Finder에서 보기</button>
          <span className={muted}>{asset.sourcePath}</span>
        </div>
      )}
      {children.length > 0 && (
        <section className={section}>
          <h2 className="font-semibold">포함 항목 · {children.length}</h2>
          {children.map((child) => (
            <div className={row} key={child.id}>
              <span className={pill}>{child.kind}</span>
              <span title={child.description}>{child.name}</span>
              <span className={`ml-auto ${muted}`}>{tokenCost(child)}</span>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}

async function rollback(pluginId: string) {
  const { sendCommand, pushToast } = useIntrospectionStore.getState();
  const result = await sendCommand({ type: 'plugin:rollback', pluginId });
  if (result.ok) pushToast('마지막 정상 버전으로 복원했습니다.', 'info');
  else pushToast(result.error || '복원에 실패했습니다.', 'error');
}

function Overview({ data }: { data: ExtensionsDataState }) {
  return (
    <>
      <header className={row}>
        <h1 className="mr-auto text-xl font-semibold">익스텐션</h1>
        <button className={button} onClick={data.mountLocalPlugin}>+ 로컬 플러그인 추가</button>
        <button className={button} onClick={data.openConfigFile}>설정 파일 열기</button>
      </header>
      <div className="mt-7 grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 280px), 1fr))' }}>
        {BUILTIN_CAPABILITIES.map((cap) => (
          <article key={cap.id} className="relative rounded-xl border border-[var(--border)] bg-[var(--card)] p-5 hover:border-[var(--border-strong)]">
            <div className={row}>
              <Badge icon={cap.icon} color={cap.color} />
              <button className="text-left font-semibold cursor-pointer after:absolute after:inset-0"
                onClick={() => useShellNavStore.getState().selectExtension({ kind: 'builtin', id: cap.id })}>
                {cap.label}
              </button>
              <div className="relative ml-auto"><CapabilityControl cap={cap} data={data} /></div>
            </div>
            <p className="mt-3 text-xs leading-relaxed text-[var(--fg-soft)]">{cap.description}</p>
          </article>
        ))}
      </div>
    </>
  );
}

export const ExtensionsDetailPane: React.FC<PaneComponentProps> = () => {
  const selected = useShellNavStore((s) => s.selectedExtension);
  const live = useExtensionsData();
  // A live kernel update can supersede this pane's last manual scan.
  const assets = { ...live.runtimeAssetsByAdapter };
  for (const [id, projection] of Object.entries(live.snapshot?.runtimeAssetsByAdapter ?? {})) {
    if (projection.scannedAt > assets[id].scannedAt) assets[id] = projection;
  }
  const data = { ...live, runtimeAssetsByAdapter: assets };
  const cap = selected?.kind === 'builtin' && BUILTIN_CAPABILITIES.find((c) => c.id === selected.id);
  const plugin = selected?.kind === 'plugin'
    ? collectUserPlugins(data.snapshot, assets).find((p) => p.id === selected.id && p.adapterId === selected.adapterId)
    : undefined;
  const connector = selected?.kind === 'connector'
    ? collectMcpConnectors(assets, selected.adapterId).find((c) => c.asset.id === selected.id)
    : undefined;
  const node = plugin?.deskNode;
  const asset = connector?.asset ?? plugin?.asset;
  const adapterId = connector?.adapterId ?? plugin?.adapterId;

  let content: React.ReactNode;
  if (!selected) {
    content = <Overview data={data} />;
  } else if (cap) {
    content = <BuiltinDetail cap={cap} data={data} />;
  } else if (node && plugin) {
    content = (
      <>
        <Header title={plugin.name} icon={Blocks} badge={node.origin} description={plugin.description}>
          {node.locked ? '변경 불가' : <Switch label={plugin.name} enabled={plugin.enabled}
            change={(next) => data.togglePlugin(node.id, next)} />}
        </Header>
        <p className={muted}>{node.lifecycleState} · {impactLabels[node.impactClass]} · 컨텍스트 비용 미측정</p>
        <div className={`mt-5 ${row}`}>
          <button className={button} onClick={() => node.sourcePath ? reveal(node.sourcePath) : data.revealSourceForPlugin(node.id)}>Finder에서 보기</button>
          <button className={button} onClick={() => data.reloadPlugin(node.id)}>다시 로드</button>
          <button className={button} disabled={!node.hasLastGoodVersion} onClick={() => rollback(node.id)}>이전 버전 복원</button>
          <button className={`${button} text-[var(--danger)]`} onClick={() => data.unmountLocalPlugin(node.id)}>마운트 해제</button>
        </div>
        <Settings data={data} node={node} />
      </>
    );
  } else if (asset && adapterId) {
    content = (
      <>
        <Header title={asset.name} icon={connector ? Cable : Blocks} description={asset.description}
          badge={`${connector?.adapterLabel ?? plugin?.adapterLabel} · ${asset.scope}`}>
          <AssetSwitch data={data} asset={asset} adapterId={adapterId} />
        </Header>
        <AssetInfo data={data} asset={asset} adapterId={adapterId} />
      </>
    );
  } else {
    content = (
      <div className={row}>
        {data.scanning ? '확인 중…' : '선택한 항목을 찾을 수 없습니다.'}
        <button className={button} disabled={data.scanning} onClick={() => data.rescanAssets(selected.adapterId)}>다시 검색</button>
      </div>
    );
  }

  return (
    <div key={JSON.stringify(selected)} className="h-full overflow-auto scroll-thin bg-[var(--bg)] text-[13px] text-[var(--fg)] [overflow-wrap:anywhere]">
      <div className="mx-auto max-w-[920px] px-[6%] py-9">
        {selected && (
          <button className="mb-7 inline-flex items-center gap-1 text-[var(--muted)] hover:text-[var(--fg)] cursor-pointer"
            onClick={() => useShellNavStore.getState().selectExtension(null)}>
            <ArrowLeft size={14} /> 익스텐션
          </button>
        )}
        {content}
      </div>
    </div>
  );
};
