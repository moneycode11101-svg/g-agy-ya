import React, { useEffect, useState } from 'react';
import {
  BookOpen, Boxes, ChevronDown, ChevronRight, File, FileCode2, FileText, Folder, FolderOpen,
  FolderTree, RefreshCw, Sparkles,
} from 'lucide-react';
import type { DeskClientContext } from '../../kernel/client';
import { PROJECT_CONTEXT, PROJECT_FILES, type DirectoryPage, type ProjectContext, type ProjectReference } from './types';

type Context = DeskClientContext;
const row = 'flex w-full h-7 items-center gap-2 px-2 min-w-0 rounded-md text-left text-[12.5px] cursor-pointer hover:bg-[var(--surface-active)] focus-visible:bg-[var(--surface-active)]';
const hint = 'text-[11px] text-[var(--muted)]';
const muted = 'text-[var(--muted)] shrink-0';
const sections = [
  ['files', '파일', FolderTree], ['instructions', '지침', BookOpen],
  ['skills', '스킬', Sparkles], ['dependencies', '의존성', Boxes],
] as const;
type Section = typeof sections[number][0];

function reveal(ctx: Context, targetPath: string) {
  void ctx.rpc.invoke('kernel:shell:show-in-finder', { targetPath });
}

export function Directory({ ctx, cwd, parts }: { ctx: Context; cwd: string; parts: string[] }) {
  const [page, setPage] = useState<DirectoryPage | null>(null);
  const [offset, setOffset] = useState(0);
  const [error, setError] = useState(false);
  const key = JSON.stringify(parts);
  useEffect(() => {
    let alive = true;
    void ctx.rpc.invoke<DirectoryPage>(PROJECT_FILES, { cwd, parts, offset }).then(next => {
      if (alive) setPage(prev => ({ entries: offset ? [...(prev?.entries ?? []), ...next.entries] : next.entries, more: next.more }));
    }, () => { if (alive) setError(true); });
    return () => { alive = false; };
  }, [ctx, cwd, key, offset]);
  if (error) return <p className="p-2 text-[12px] text-[var(--muted)]">폴더를 열 수 없습니다. 경로와 접근 권한을 확인하세요.</p>;
  if (!page || !page.entries.length) return <p className={hint + ' p-2'}>{page ? '표시할 파일이 없습니다.' : '폴더 여는 중…'}</p>;
  return (
    <div className={parts.length ? 'ml-4 border-l border-[var(--border)]' : ''}>
      {page.entries.map(({ name, folder }) =>
        <Entry key={name} ctx={ctx} cwd={cwd} parts={[...parts, name]} folder={folder} />)}
      {page.more && <button type="button" className={row + ' text-[var(--accent)]'}
        disabled={offset >= page.entries.length} onClick={() => setOffset(page.entries.length)}>더 보기</button>}
    </div>
  );
}

function Entry({ ctx, cwd, parts, folder }: { ctx: Context; cwd: string; parts: string[]; folder: boolean }) {
  const [open, setOpen] = useState(false);
  const name = parts.at(-1)!;
  const Icon = folder ? open ? FolderOpen : Folder : /\.(jsx?|tsx?|py|go|rs|json|css)$/i.test(name)
    ? FileCode2 : /\.(txt|md)$/i.test(name) ? FileText : File;
  const Chevron = open ? ChevronDown : ChevronRight;
  const target = [cwd.replace(/\/$/, ''), ...parts].join('/');
  return <>
    <button type="button" className={row} aria-expanded={folder ? open : undefined}
      onClick={() => folder ? setOpen(!open) : reveal(ctx, target)}
      title={folder ? target : 'Finder에서 보기 · ' + target}>
      {folder ? <Chevron size={12} className={muted} /> : <span className="w-3 shrink-0" />}
      <Icon size={14} className={folder ? 'shrink-0 text-[var(--accent)]' : muted} />
      <span className="truncate">{name.normalize('NFC')}</span>
    </button>
    {folder && open && <Directory ctx={ctx} cwd={cwd} parts={parts} />}
  </>;
}

function References({ ctx, entries }: { ctx: Context; entries: ProjectReference[] }) {
  return <>
    <p className={hint + ' px-2 py-1.5'}>발견한 파일 · Pi는 자동으로 읽지 않습니다.</p>
    {(['project', 'global'] as const).map(scope => {
      const files = entries.filter(file => file.scope === scope);
      return <div key={scope} className="mb-2">
        <h4 className={hint + ' px-2 pt-2 pb-1 font-medium'}>{scope === 'project' ? '프로젝트' : '전역'}</h4>
        {!files.length && <p className={hint + ' px-2'}>없음</p>}
        {files.map(file => <button className={row} type="button" key={file.path}
          title={'Finder에서 보기 · ' + file.path} onClick={() => reveal(ctx, file.path)}>
          <FileText size={13} className={muted} /><span className="truncate">{file.label.normalize('NFC')}</span>
          {file.path.endsWith('/SKILL.md') && <span className={hint + ' shrink-0 ml-auto'}>{file.path.split('/skills/')[0].split('/').at(-1)}</span>}
        </button>)}
      </div>;
    })}
  </>;
}

export function Dependencies({ ctx, cwd, data }: { ctx: Context; cwd: string; data: ProjectContext }) {
  return <>
    <p className={hint + ' px-2 py-1.5'}>{data.manifests.length ? '파일에 선언된 의존성' : '지원하는 의존성 파일이 없습니다.'}</p>
    {data.manifests.map(name => <button key={name} type="button" className={row + ' font-medium'}
      onClick={() => reveal(ctx, cwd + '/' + name)}><FileCode2 size={14} className={muted} />{name}</button>)}
    {data.dependencies.map(dep => <div key={dep.group + ':' + dep.name} className="flex items-center gap-3 h-7 mx-2 text-[12px]">
      <span className="truncate" title={dep.name}>{dep.name}</span>
      <span className={hint + ' ml-auto truncate font-mono'}>{dep.version}</span>
      <span className={hint + ' shrink-0'}>{dep.group}</span>
    </div>)}
  </>;
}

export function ProjectOverview({ ctx, cwd, choose }: { ctx: Context; cwd: string; choose: () => void }) {
  const [section, setSection] = useState<Section>('files');
  const [data, setData] = useState<ProjectContext | null>(null);
  const [error, setError] = useState(false);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let alive = true;
    void ctx.rpc.invoke<ProjectContext>(PROJECT_CONTEXT, { cwd }).then(value => {
      if (alive) setData(value);
    }, () => { if (alive) setError(true); });
    return () => { alive = false; };
  }, [ctx, cwd, version]);
  const home = window.deskKernel?.env.homeDir;
  const display = home && (cwd === home || cwd.startsWith(home + '/')) ? '~' + cwd.slice(home.length) : cwd;
  return (
    <section aria-label="프로젝트 탐색기" className="min-w-0 mt-5">
      <div className="flex items-center gap-1 mb-2">
        <button onClick={choose} type="button" title={cwd + ' · 폴더 변경'}
          className="flex items-center gap-2 min-w-0 px-1 py-1 cursor-pointer hover:text-[var(--accent)]">
          <FolderOpen size={16} className="shrink-0" />
          <span className="truncate text-[13px] font-medium">{display.normalize('NFC')}</span>
          <ChevronDown className={muted} size={13} />
        </button>
        <button type="button" title="프로젝트 새로고침" className="ml-auto p-1.5 rounded-md text-[var(--muted)] hover:bg-[var(--surface-active)] cursor-pointer"
          onClick={() => { setData(null); setError(false); setVersion(version + 1); }}><RefreshCw size={13} /></button>
      </div>
      <div className="flex items-center gap-1 border-b border-[var(--border)] overflow-x-auto scroll-thin">
        {sections.map(([key, label, Icon]) => <button type="button" key={key} aria-pressed={section === key}
          onClick={() => setSection(key)}
          className="shrink-0 flex items-center gap-1.5 px-1.5 @[400px]:px-3 h-8 text-[12px] text-[var(--muted)] hover:text-[var(--fg)] aria-pressed:text-[var(--fg)] aria-pressed:font-medium border-b-2 border-transparent aria-pressed:border-[var(--fg)] cursor-pointer">
          <Icon size={13} className="hidden @[400px]:block" />{label}
          {key !== 'files' && data && <span className="text-[10.5px] tabular-nums text-[var(--muted)]">{data[key].length}</span>}
        </button>)}
      </div>
      <div key={version} className="mt-2 min-h-32 pb-3">
        <div hidden={section !== 'files'}><Directory ctx={ctx} cwd={cwd} parts={[]} /></div>
        {section !== 'files' && (!data ? <p className={hint + ' p-2'}>{error ? '프로젝트 폴더를 확인하세요.' : '확인 중…'}</p>
          : section === 'dependencies' ? <Dependencies ctx={ctx} cwd={cwd} data={data} />
          : <References ctx={ctx} entries={data[section]} />)}
        {section !== 'files' && data?.notes.map(note => <p key={note} className={hint + ' px-2 py-1'}>{note}</p>)}
      </div>
    </section>
  );
}
