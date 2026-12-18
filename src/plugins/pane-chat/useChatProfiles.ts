import { useEffect, useState } from 'react';
import { create } from 'zustand';
import type { DeskClientContext, RuntimeAssetsProjection } from '../../kernel/shared/types';
import type { AgentModelOption } from '../../shared/agentProtocol';
import type { ChatProfile } from '../../shared/chatProfiles';

type Directory = { rows: ChatProfile[]; error?: string };
const useDirectory = create<Record<string, Directory | undefined>>(() => ({}));

export function watchProfiles(ctx: Pick<DeskClientContext, 'rpc' | 'bus'>, adapter: string) {
  let request = 0;
  const load = async () => {
    const seq = ++request;
    try {
      const rows = await ctx.rpc.invoke<ChatProfile[]>(adapter + ':profiles.list');
      if (seq === request) useDirectory.setState({ [adapter]: { rows } });
    } catch {
      if (seq === request) useDirectory.setState({ [adapter]: { rows: [], error: '계정 목록을 확인할 수 없습니다.' } });
    }
  };
  void load();
  window.addEventListener('focus', load);
  const unsubscribe = ctx.bus.subscribe(adapter + ':profiles.updated', load);
  return () => {
    ++request;
    window.removeEventListener('focus', load);
    void unsubscribe();
    useDirectory.setState({ [adapter]: undefined });
  };
}

export function useProfileLabel(adapter: string, id?: string) {
  return useDirectory(s => id && s[adapter]?.rows.find(row => row.id === id)?.label);
}

export function useChatProfiles(
  ctx: Pick<DeskClientContext, 'rpc' | 'bus'>,
  adapter: string | undefined, selected: string | undefined, cwd: string,
) {
  const result = useDirectory(s => adapter ? s[adapter] : undefined);
  const [models, setModels] = useState<{ key: string; items: AgentModelOption[] }>();
  const [loadingModels, setLoadingModels] = useState(false);
  const [modelNotice, setModelNotice] = useState('');
  const [assets, setAssets] = useState<{ id: string; cwd: string; items: RuntimeAssetsProjection['assets'] }>();
  const [request, setRequest] = useState<{ key: string; force: boolean }>();
  const [error, setError] = useState('');
  const profiles = result?.rows ?? [];
  const profile = profiles.find(p => p.id === selected);
  const id = profile?.id;
  const key = adapter + ':' + id;
  useEffect(() => {
    setError('');
    setModelNotice('');
    setLoadingModels(false);
    if (!id) return;
    let live = true;
    const query = request?.key === key ? request : undefined;
    setLoadingModels(true);
    void ctx.rpc.invoke<AgentModelOption[]>(adapter + ':models.list', {
      profileId: id, force: !!query?.force, ...(adapter === 'agent-pi' && { live: !!query }),
    })
      .then(items => { if (live) setModels({ key, items }); })
      .catch(() => {
        if (!live) return;
        if (adapter === 'agent-pi') setModelNotice('구독 확인 실패 · 저장된 목록');
        else setError('이 계정의 모델 목록을 불러오지 못했습니다.');
      })
      .finally(() => { if (live) setLoadingModels(false); });
    return () => { live = false; };
  }, [id, key, ctx.rpc, request, adapter]);

  useEffect(() => {
    if (!id || adapter !== 'agent-codex') return;
    let live = true;
    void ctx.rpc.invoke<RuntimeAssetsProjection>(adapter + ':assets.scan', { profileId: id, cwd })
      .then(result => { if (live) setAssets({ id, cwd, items: result.assets }); })
      .catch(() => {});
    return () => { live = false; };
  }, [id, cwd, ctx.rpc, adapter]);

  return {
    profiles, current: profile,
    error: result?.error || error || (selected && result && !profile ? '기존 계정이나 프로필 경로를 확인해 주세요.' : ''),
    models: id && models?.key === key ? models.items : undefined,
    loadingModels, modelNotice,
    assets: id && assets?.id === id && assets.cwd === cwd ? assets.items : undefined,
    refresh: (force = true) => setRequest({ key, force }),
  };
}
