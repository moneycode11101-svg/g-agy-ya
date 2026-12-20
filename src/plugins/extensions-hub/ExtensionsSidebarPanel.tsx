import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Blocks,
  FileCode2,
  FolderPlus,
  LayoutGrid,
  Link2,
  Plug,
  Plus,
  RefreshCw,
} from 'lucide-react';
import { useShellNavStore } from '../../store/shellNavStore';
import {
  BUILTIN_CAPABILITIES,
  EXT_ADAPTER_IDS,
  collectMcpConnectors,
  collectUserPlugins,
  formatCompactTokens,
  getAdapterLabel,
  getStatusPillLabel,
  openExtensionsPane,
  resolveCapabilityStatus,
  revealPathInFinder,
  useExtensionsData,
} from './catalog';

const MCP_CONFIG_PATH = '~/.gemini/config/mcp_config.json';

const StatusPill: React.FC<{ label: string; warn?: boolean }> = ({ label, warn }) => (
  <span
    className="shrink-0 rounded-full px-2 py-[1px] text-[10.5px] font-medium leading-[16px]"
    style={{
      background: warn
        ? 'color-mix(in srgb, var(--warn) 14%, transparent)'
        : 'var(--pill-bg, var(--surface))',
      color: warn ? 'var(--warn)' : 'var(--muted)',
    }}
  >
    {label}
  </span>
);

export const ExtensionsSidebarPanel: React.FC = () => {
  const extensionsTab = useShellNavStore((s) => s.extensionsTab);
  const setExtensionsTab = useShellNavStore((s) => s.setExtensionsTab);
  const selectedExtension = useShellNavStore((s) => s.selectedExtension);

  const {
    snapshot,
    configsByPlugin,
    piStatus,
    piLoaded,
    runtimeAssetsByAdapter,
    scanning,
    rescanAssets,
    mountLocalPlugin,
    openConfigFile,
  } = useExtensionsData();

  const [menuOpen, setMenuOpen] = useState(false);
  const [adapterFilter, setAdapterFilter] = useState<string>('all');
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  const userPlugins = useMemo(
    () => collectUserPlugins(snapshot, runtimeAssetsByAdapter),
    [snapshot, runtimeAssetsByAdapter]
  );

  const allConnectors = useMemo(
    () => collectMcpConnectors(runtimeAssetsByAdapter, 'all'),
    [runtimeAssetsByAdapter]
  );

  const connectorAdapters = useMemo(() => {
    const present = new Set(allConnectors.map((c) => c.adapterId));
    return EXT_ADAPTER_IDS.filter((id) => present.has(id));
  }, [allConnectors]);

  const visibleConnectors = useMemo(() => {
    if (adapterFilter === 'all') return allConnectors;
    return allConnectors.filter((c) => c.adapterId === adapterFilter);
  }, [allConnectors, adapterFilter]);

  useEffect(() => {
    if (adapterFilter !== 'all' && !connectorAdapters.includes(adapterFilter as (typeof EXT_ADAPTER_IDS)[number])) {
      setAdapterFilter('all');
    }
  }, [adapterFilter, connectorAdapters]);

  return (
    <div
      className="flex h-full flex-col select-none"
      style={{ color: 'var(--fg)' }}
    >
      {/* Header */}
      <div className="flex items-center justify-between px-3 pt-2.5 pb-1.5">
        <span
          className="text-[14px] font-semibold tracking-[-0.015em]"
          style={{ color: 'var(--fg)' }}
        >
          익스텐션
        </span>
        <div className="relative" ref={menuRef}>
          <button
            type="button"
            onClick={() => setMenuOpen((v) => !v)}
            className="inline-flex h-7 w-7 items-center justify-center rounded-lg transition-colors cursor-pointer hover:bg-[var(--surface-active)]"
            style={{ color: menuOpen ? 'var(--fg)' : 'var(--muted)' }}
            title="로컬 플러그인 추가 · 설정"
            aria-label="익스텐션 추가 메뉴"
            aria-expanded={menuOpen}
          >
            <Plus size={15} strokeWidth={1.9} />
          </button>

          {menuOpen && (
            <div
              className="absolute right-0 top-8 z-50 w-[212px] rounded-xl border p-1"
              style={{
                background: 'var(--card)',
                borderColor: 'var(--border-strong)',
                boxShadow: 'var(--shadow-popover)',
              }}
            >
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  void mountLocalPlugin();
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition-colors cursor-pointer hover:bg-[var(--surface-active)]"
                style={{ color: 'var(--fg)' }}
              >
                <FolderPlus size={13.5} style={{ color: 'var(--muted)' }} />
                <span>로컬 플러그인 폴더 추가…</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  void revealPathInFinder(MCP_CONFIG_PATH);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition-colors cursor-pointer hover:bg-[var(--surface-active)]"
                style={{ color: 'var(--fg)' }}
              >
                <Link2 size={13.5} style={{ color: 'var(--muted)' }} />
                <span>MCP 설정 파일 열기</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  void openConfigFile();
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition-colors cursor-pointer hover:bg-[var(--surface-active)]"
                style={{ color: 'var(--fg)' }}
              >
                <FileCode2 size={13.5} style={{ color: 'var(--muted)' }} />
                <span>플러그인 설정 파일 열기</span>
              </button>
              <div
                className="my-1 border-t"
                style={{ borderColor: 'var(--border)' }}
              />
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  void rescanAssets();
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition-colors cursor-pointer hover:bg-[var(--surface-active)]"
                style={{ color: 'var(--fg-soft)' }}
              >
                <RefreshCw
                  size={13}
                  className={scanning ? 'animate-spin' : undefined}
                  style={{ color: 'var(--muted)' }}
                />
                <span>상태 다시 스캔</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* 2-tab underline switcher */}
      <div
        className="mx-3 flex items-center gap-4 border-b"
        style={{ borderColor: 'var(--border)' }}
      >
        {(
          [
            { id: 'extensions', label: '익스텐션', Icon: LayoutGrid },
            { id: 'connectors', label: '커넥터', Icon: Link2 },
          ] as const
        ).map(({ id, label, Icon }) => {
          const active = extensionsTab === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => setExtensionsTab(id)}
              className="relative flex items-center gap-1.5 pb-2 pt-1 text-[12.5px] transition-colors cursor-pointer"
              style={{
                color: active ? 'var(--fg)' : 'var(--muted)',
                fontWeight: active ? 600 : 500,
              }}
            >
              <Icon size={13.5} strokeWidth={active ? 2 : 1.75} />
              <span>{label}</span>
              {active && (
                <span
                  className="absolute inset-x-0 bottom-[-1px] h-[2px] rounded-full"
                  style={{ background: 'var(--fg)' }}
                />
              )}
            </button>
          );
        })}
      </div>

      {/* Scrollable body */}
      <div className="flex-1 overflow-y-auto desk-sidebar-scroll px-2 py-2.5 space-y-4">
        {extensionsTab === 'extensions' ? (
          <>
            {/* Section: 기본 */}
            <section>
              <div
                className="px-2.5 pb-1 text-[11px] font-medium"
                style={{ color: 'var(--muted)' }}
              >
                기본
              </div>
              <div className="space-y-[2px]">
                {BUILTIN_CAPABILITIES.map((cap) => {
                  const status = resolveCapabilityStatus(cap, {
                    snapshot,
                    runtimeAssetsByAdapter,
                    configsByPlugin,
                    piStatus,
                    piLoaded,
                  });
                  const pillLabel = getStatusPillLabel(status);
                  const isActive = status === 'active';
                  const isSelected =
                    selectedExtension?.kind === 'builtin' && selectedExtension.id === cap.id;
                  const Icon = cap.icon;

                  return (
                    <button
                      key={cap.id}
                      type="button"
                      onClick={() => openExtensionsPane({ kind: 'builtin', id: cap.id })}
                      className="flex h-[34px] w-full items-center gap-2.5 rounded-lg px-2.5 text-left transition-colors cursor-pointer hover:bg-[var(--surface-active)]"
                      style={{
                        background: isSelected ? 'var(--surface-active)' : undefined,
                      }}
                    >
                      <span
                        className="inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center"
                        style={{
                          color: cap.color,
                          opacity: isActive ? 1 : 0.52,
                        }}
                      >
                        <Icon size={15} strokeWidth={1.9} />
                      </span>
                      <span
                        className="min-w-0 flex-1 truncate text-[13px]"
                        style={{
                          color: isActive ? 'var(--fg)' : 'var(--muted)',
                          fontWeight: isSelected ? 600 : isActive ? 500 : 400,
                        }}
                      >
                        {cap.label}
                      </span>
                      {pillLabel && <StatusPill label={pillLabel} />}
                    </button>
                  );
                })}
              </div>
            </section>

            {/* Section: 플러그인 */}
            <section>
              <div
                className="px-2.5 pb-1 text-[11px] font-medium"
                style={{ color: 'var(--muted)' }}
              >
                플러그인
              </div>
              {userPlugins.length === 0 ? (
                <div
                  className="px-2.5 py-5 text-center text-[12px]"
                  style={{ color: 'var(--muted)' }}
                >
                  플러그인이 없습니다.
                </div>
              ) : (
                <div className="space-y-[2px]">
                  {userPlugins.map((item) => {
                    const isSelected =
                      selectedExtension?.kind === 'plugin' &&
                      selectedExtension.id === item.id &&
                      (selectedExtension.adapterId || undefined) === (item.adapterId || undefined);
                    const needsAuth = Boolean(item.asset?.authIssue?.required);
                    const pill = !item.enabled ? '꺼짐' : needsAuth ? '인증 필요' : null;

                    return (
                      <button
                        key={`${item.kind}:${item.adapterId || 'desk'}:${item.id}`}
                        type="button"
                        onClick={() =>
                          openExtensionsPane({
                            kind: 'plugin',
                            id: item.id,
                            adapterId: item.adapterId,
                          })
                        }
                        className="flex h-[34px] w-full items-center gap-2.5 rounded-lg px-2.5 text-left transition-colors cursor-pointer hover:bg-[var(--surface-active)]"
                        style={{
                          background: isSelected ? 'var(--surface-active)' : undefined,
                        }}
                      >
                        <span
                          className="inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center"
                          style={{
                            color: item.enabled ? 'var(--fg-soft)' : 'var(--muted)',
                            opacity: item.enabled ? 0.9 : 0.55,
                          }}
                        >
                          <Blocks size={14.5} strokeWidth={1.85} />
                        </span>
                        <span
                          className="min-w-0 flex-1 truncate text-[13px]"
                          style={{
                            color: item.enabled ? 'var(--fg)' : 'var(--muted)',
                            fontWeight: isSelected ? 600 : item.enabled ? 500 : 400,
                          }}
                        >
                          {item.name}
                        </span>
                        {pill && <StatusPill label={pill} warn={needsAuth && item.enabled} />}
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
          </>
        ) : (
          /* Connectors tab */
          <section className="space-y-2.5">
            {connectorAdapters.length > 1 && (
              <div className="flex flex-wrap items-center gap-1 px-1.5">
                <button
                  type="button"
                  onClick={() => setAdapterFilter('all')}
                  className="rounded-full px-2.5 py-[2px] text-[11px] font-medium transition-colors cursor-pointer"
                  style={{
                    background:
                      adapterFilter === 'all' ? 'var(--surface-active)' : 'transparent',
                    color: adapterFilter === 'all' ? 'var(--fg)' : 'var(--muted)',
                  }}
                >
                  전체
                </button>
                {connectorAdapters.map((adapterId) => {
                  const active = adapterFilter === adapterId;
                  return (
                    <button
                      key={adapterId}
                      type="button"
                      onClick={() => setAdapterFilter(adapterId)}
                      className="rounded-full px-2.5 py-[2px] text-[11px] font-medium transition-colors cursor-pointer"
                      style={{
                        background: active ? 'var(--surface-active)' : 'transparent',
                        color: active ? 'var(--fg)' : 'var(--muted)',
                      }}
                    >
                      {getAdapterLabel(adapterId)}
                    </button>
                  );
                })}
              </div>
            )}

            {visibleConnectors.length === 0 ? (
              <div className="flex flex-col items-center gap-2.5 px-3 py-8 text-center">
                <span
                  className="text-[12.5px]"
                  style={{ color: 'var(--muted)' }}
                >
                  연결된 커넥터가 없습니다.
                </span>
                <button
                  type="button"
                  onClick={() => void revealPathInFinder(MCP_CONFIG_PATH)}
                  className="rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition-colors cursor-pointer hover:bg-[var(--surface-active)]"
                  style={{
                    background: 'var(--card)',
                    borderColor: 'var(--border)',
                    color: 'var(--fg-soft)',
                  }}
                >
                  MCP 설정 파일 열기
                </button>
              </div>
            ) : (
              <div className="space-y-[2px]">
                {visibleConnectors.map(({ adapterId, adapterLabel, asset }) => {
                  const isSelected =
                    selectedExtension?.kind === 'connector' &&
                    selectedExtension.id === asset.id &&
                    selectedExtension.adapterId === adapterId;
                  const needsAuth = Boolean(asset.authIssue?.required);
                  const tokens = asset.promptTokens;

                  return (
                    <button
                      key={`${adapterId}:${asset.id}`}
                      type="button"
                      onClick={() =>
                        openExtensionsPane({
                          kind: 'connector',
                          id: asset.id,
                          adapterId,
                        })
                      }
                      className="flex h-[34px] w-full items-center gap-2.5 rounded-lg px-2.5 text-left transition-colors cursor-pointer hover:bg-[var(--surface-active)]"
                      style={{
                        background: isSelected ? 'var(--surface-active)' : undefined,
                      }}
                      title={`${asset.name} (${adapterLabel})`}
                    >
                      <span
                        className="inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center"
                        style={{
                          color: asset.enabled ? 'var(--accent)' : 'var(--muted)',
                          opacity: asset.enabled ? 0.9 : 0.55,
                        }}
                      >
                        <Plug size={14} strokeWidth={1.9} />
                      </span>
                      <span
                        className="min-w-0 flex-1 truncate text-[13px]"
                        style={{
                          color: asset.enabled ? 'var(--fg)' : 'var(--muted)',
                          fontWeight: isSelected ? 600 : asset.enabled ? 500 : 400,
                        }}
                      >
                        {asset.name}
                      </span>
                      {!asset.enabled ? (
                        <StatusPill label="꺼짐" />
                      ) : needsAuth ? (
                        <StatusPill label="인증 필요" warn />
                      ) : tokens > 0 ? (
                        <span
                          className="num shrink-0 text-[10.5px]"
                          style={{ color: 'var(--muted)' }}
                        >
                          {formatCompactTokens(tokens)}
                        </span>
                      ) : adapterFilter === 'all' && connectorAdapters.length > 1 ? (
                        <span
                          className="shrink-0 text-[10.5px]"
                          style={{ color: 'var(--muted)', opacity: 0.72 }}
                        >
                          {adapterLabel}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
};
