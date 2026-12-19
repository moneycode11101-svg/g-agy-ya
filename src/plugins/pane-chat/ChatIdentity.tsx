import { createPortal } from 'react-dom';
import { ChevronDown, FolderOpen, LockKeyhole } from 'lucide-react';
import { ProviderIcon } from '../../components/ProviderIcon';
import type { ClientAgentAdapterDescriptor } from '../../shared/agentProtocol';
import { supportsProfiles } from '../../shared/chatProfiles';
import type { useChatProfiles } from './useChatProfiles';
import './identity.css';

interface Props {
  headerHost?: HTMLElement | null;
  adapters: readonly ClientAgentAdapterDescriptor[];
  adapterId: string;
  profileId?: string;
  accounts: ReturnType<typeof useChatProfiles>;
  folder: string;
  path: string;
  locked: boolean;
  legacy: boolean;
  switchAdapter: (adapterId: string) => void;
  selectProfile: (id: string) => void;
  manage: () => void;
  pickFolder: () => void;
}

export function ChatIdentity({ headerHost, adapters, adapterId, profileId, accounts, folder, path, locked,
  legacy, switchAdapter, selectProfile, manage, pickFolder }: Props) {
  const name = adapters.find(item => item.id === adapterId)?.shortLabel || adapterId;
  const profiled = supportsProfiles(adapterId);
  const choices = accounts.profiles.filter(p => p.managed || p.id === profileId);
  const label = accounts.current?.label || (legacy ? '기본 계정' : profileId ? '계정 확인' : '계정 선택');
  const chooseEngine = !locked && adapters.length > 1;
  const hint = accounts.current?.homePath;
  const controls = (
    <div className="identity-group">
      <span className="identity-picker" title={name}>
        {!headerHost && <ProviderIcon adapterId={adapterId} size={14} tone="brand" />}
        <span>{name}</span>
        {chooseEngine && <>
          <ChevronDown size={12} />
          <select aria-label="엔진" value={adapterId} onChange={e => switchAdapter(e.target.value)}>
            {adapters.map(a => <option key={a.id} value={a.id}>{a.shortLabel}</option>)}
          </select>
        </>}
      </span>
      {profiled && <>
        {!headerHost && <span className="identity-divider" />}
        {locked ? (
          <button type="button" className="identity-picker" onClick={manage}
            title={`${hint || label} · 이 탭의 계정은 고정되어 있습니다. 계정 관리 열기`}>
            <LockKeyhole size={11} /><span>{label}</span>
          </button>
        ) : choices.length ? (
          <span className="identity-picker" title={hint || '이 탭에서 쓸 계정을 선택하세요'} data-pick={!accounts.current}>
            <span>{label}</span>
            <ChevronDown size={12} />
            <select aria-label="계정" value={profileId ?? ''} onChange={e => {
              if (e.target.value === 'manage') manage();
              else selectProfile(e.target.value);
            }}>
              <option value="" disabled>계정 선택</option>
              {profileId && !accounts.current && <option value={profileId} disabled>계정 확인 필요</option>}
              {choices.map(p => <option key={p.id} value={p.id}>{p.label}{p.email || p.planTier ? ' · ' + (p.email || p.planTier) : ''}</option>)}
              <option value="manage">계정 추가 및 관리…</option>
            </select>
          </span>
        ) : <button type="button" className="identity-picker" data-pick onClick={manage}>계정 연결</button>}
      </>}
    </div>
  );
  const location = (
    <button type="button" className="identity-picker identity-folder" onClick={pickFolder}
      aria-label="작업 폴더 변경" title={path}>
      <FolderOpen size={13} /><span>{folder}</span>
    </button>
  );
  return <>
    {headerHost
      ? createPortal(<>{location}{controls}</>, headerHost)
      : <div className="chat-identity">{controls}{location}</div>}
    {profiled && accounts.error && <div className="px-2 text-xs text-[var(--warn)]" role="alert">
      {accounts.error} <button type="button" className="underline cursor-pointer" onClick={manage}>계정 관리</button>
    </div>}
  </>;
}
