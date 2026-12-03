import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  Folder,
  FolderOpen,
  FolderPlus,
  Plus,
  X,
} from 'lucide-react';
import type { DeskClientContext } from '../../kernel/client';
import {
  SIDEBAR_WORKSPACE_RPC,
  type CreateWorkspaceProjectInput,
  type UpdateWorkspaceProjectInput,
  type WorkspaceProjectMutationResult,
  type WorkspaceProjectRecord,
} from './types';

export interface ProjectModalRequest {
  mode: 'create' | 'edit';
  project?: WorkspaceProjectRecord;
  initialName?: string;
  initialFolders?: string[];
  initialFolderMode?: 'new' | 'existing';
}

export interface ProjectEditorModalProps {
  ctx: DeskClientContext;
  request: ProjectModalRequest;
  onClose: () => void;
  onSaved: (project: WorkspaceProjectRecord, opts: { openNewChat: boolean }) => void;
}

function folderBasename(dir: string): string {
  const cleaned = dir.trim().replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return (parts[parts.length - 1] || cleaned).normalize('NFC');
}

function joinPreviewPath(parentDir: string, folderName: string): string {
  const cleanParent = parentDir.trim().replace(/[\\/]+$/, '');
  const cleanName = folderName.trim();
  if (!cleanParent) return cleanName;
  if (!cleanName) return cleanParent;
  return `${cleanParent}/${cleanName}`;
}

export const ProjectEditorModal: React.FC<ProjectEditorModalProps> = ({
  ctx,
  request,
  onClose,
  onSaved,
}) => {
  const isEdit = request.mode === 'edit' && Boolean(request.project);
  const initialFolders = useMemo(
    () =>
      isEdit && request.project
        ? [...request.project.folders]
        : Array.isArray(request.initialFolders)
          ? [...request.initialFolders]
          : [],
    [isEdit, request.initialFolders, request.project]
  );

  const [name, setName] = useState<string>(() =>
    isEdit && request.project
      ? request.project.name
      : request.initialName || (initialFolders[0] ? folderBasename(initialFolders[0]) : '')
  );
  const [nameTouched, setNameTouched] = useState<boolean>(
    Boolean(isEdit || request.initialName)
  );
  const [folderMode, setFolderMode] = useState<'new' | 'existing'>(() => {
    if (request.initialFolderMode) return request.initialFolderMode;
    if (isEdit || initialFolders.length > 0) return 'existing';
    return 'new';
  });
  const [folders, setFolders] = useState<string[]>(initialFolders);
  const [manualPath, setManualPath] = useState('');
  const [parentDir, setParentDir] = useState('');
  const [newFolderName, setNewFolderName] = useState(() =>
    !isEdit && request.initialName ? request.initialName : ''
  );
  const [newFolderTouched, setNewFolderTouched] = useState(false);
  const [openChatAfterCreate, setOpenChatAfterCreate] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const nameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    nameInputRef.current?.focus();
    if (isEdit) {
      nameInputRef.current?.select();
    }
  }, [isEdit]);

  useEffect(() => {
    let alive = true;
    void ctx.rpc
      .invoke<string>(SIDEBAR_WORKSPACE_RPC.GET_DEFAULT_PARENT)
      .then((dir) => {
        if (alive && dir) setParentDir(dir);
      })
      .catch(() => {
        if (alive) setParentDir(window.deskKernel?.env.homeDir || '');
      });
    return () => {
      alive = false;
    };
  }, [ctx.rpc]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, submitting]);

  const handleNameChange = (val: string) => {
    setName(val);
    setNameTouched(val.trim().length > 0);
    if (!isEdit && folderMode === 'new' && !newFolderTouched) {
      setNewFolderName(val);
    }
    if (error) setError(null);
  };

  const handleNewFolderNameChange = (val: string) => {
    setNewFolderName(val);
    setNewFolderTouched(val.trim().length > 0);
    if (!nameTouched) {
      setName(val);
    }
    if (error) setError(null);
  };

  const appendFolders = (dirs: string[]) => {
    if (dirs.length === 0) return;
    setFolders((prev) => {
      const next = [...prev];
      const existingLower = new Set(prev.map((d) => d.normalize('NFC').toLowerCase()));
      for (const raw of dirs) {
        const clean = raw.trim().replace(/[\\/]+$/, '');
        if (!clean) continue;
        const key = clean.normalize('NFC').toLowerCase();
        if (existingLower.has(key)) continue;
        existingLower.add(key);
        next.push(clean);
      }
      if (!nameTouched && next.length > 0) {
        setName(folderBasename(next[0]));
      }
      return next;
    });
    if (error) setError(null);
  };

  const handlePickExistingFolders = async () => {
    try {
      const picked = await ctx.rpc.invoke<string[]>(SIDEBAR_WORKSPACE_RPC.PICK_DIRECTORIES, {
        multi: true,
        title: '프로젝트에 연결할 폴더 선택',
      });
      if (Array.isArray(picked) && picked.length > 0) {
        appendFolders(picked);
      }
    } catch {
      // ignore cancel
    }
  };

  const handlePickParentDir = async () => {
    try {
      const picked = await ctx.rpc.invoke<string | null>(SIDEBAR_WORKSPACE_RPC.PICK_DIRECTORY);
      if (picked) {
        setParentDir(picked);
        if (error) setError(null);
      }
    } catch {
      // ignore cancel
    }
  };

  const handleAddManualPath = () => {
    const trimmed = manualPath.trim();
    if (!trimmed) return;
    appendFolders([trimmed]);
    setManualPath('');
  };

  const handleRemoveFolder = (dir: string) => {
    setFolders((prev) => prev.filter((item) => item !== dir));
  };

  const wantsNewFolder = !isEdit && folderMode === 'new' && newFolderName.trim().length > 0;
  const effectivePendingNewFolder =
    !isEdit && folderMode === 'new'
      ? {
          parentDir: parentDir.trim(),
          folderName: (newFolderName.trim() || name.trim()),
        }
      : undefined;

  const pendingManualPath = manualPath.trim();
  const effectiveFolders = useMemo(
    () => (pendingManualPath ? [...folders, pendingManualPath] : folders),
    [folders, pendingManualPath]
  );

  const canSubmit =
    !submitting &&
    (effectiveFolders.length > 0 ||
      (Boolean(effectivePendingNewFolder?.parentDir) &&
        Boolean(effectivePendingNewFolder?.folderName)));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setError(null);

    if (isEdit && request.project) {
      if (effectiveFolders.length === 0) {
        setError('최소 하나 이상의 프로젝트 폴더가 필요합니다.');
        return;
      }
      setSubmitting(true);
      try {
        const payload: UpdateWorkspaceProjectInput = {
          id: request.project.id,
          name: name.trim() || folderBasename(effectiveFolders[0]),
          folders: effectiveFolders,
        };
        const res = await ctx.rpc.invoke<WorkspaceProjectMutationResult>(
          SIDEBAR_WORKSPACE_RPC.UPDATE_PROJECT,
          payload
        );
        if (!res?.ok || !res.project) {
          setError(res?.error || '프로젝트를 저장하지 못했습니다.');
          return;
        }
        onSaved(res.project, { openNewChat: false });
      } catch (err) {
        setError(err instanceof Error ? err.message : '프로젝트를 저장하지 못했습니다.');
      } finally {
        setSubmitting(false);
      }
      return;
    }

    const createNewFolder =
      folderMode === 'new'
        ? {
            parentDir: parentDir.trim(),
            folderName: (newFolderName.trim() || name.trim()),
          }
        : undefined;

    if (folderMode === 'new') {
      if (!createNewFolder?.parentDir) {
        setError('새 폴더를 만들 상위 위치를 선택하세요.');
        return;
      }
      if (!createNewFolder?.folderName) {
        setError('새 폴더 이름 또는 프로젝트 이름을 입력하세요.');
        return;
      }
    } else if (effectiveFolders.length === 0) {
      setError('최소 하나 이상의 폴더를 선택하세요.');
      return;
    }

    setSubmitting(true);
    try {
      const payload: CreateWorkspaceProjectInput = {
        name:
          name.trim() ||
          createNewFolder?.folderName ||
          (effectiveFolders[0] ? folderBasename(effectiveFolders[0]) : ''),
        folders: effectiveFolders,
        ...(createNewFolder ? { createNewFolder } : {}),
      };
      const res = await ctx.rpc.invoke<WorkspaceProjectMutationResult>(
        SIDEBAR_WORKSPACE_RPC.CREATE_PROJECT,
        payload
      );
      if (!res?.ok || !res.project) {
        setError(res?.error || '프로젝트를 만들지 못했습니다.');
        return;
      }
      onSaved(res.project, { openNewChat: openChatAfterCreate });
    } catch (err) {
      setError(err instanceof Error ? err.message : '프로젝트를 만들지 못했습니다.');
    } finally {
      setSubmitting(false);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[140] flex items-center justify-center p-4"
      style={{ background: 'rgba(15, 23, 42, 0.36)', backdropFilter: 'blur(2px)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={isEdit ? '프로젝트 편집' : '새 프로젝트 만들기'}
        className="w-full max-w-[460px] rounded-2xl border overflow-hidden"
        style={{
          background: 'var(--card)',
          borderColor: 'var(--border-strong)',
          boxShadow: 'var(--shadow-popover)',
          color: 'var(--fg)',
        }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {/* 헤더 */}
        <div
          className="px-5 py-3.5 border-b flex items-center justify-between gap-3"
          style={{ borderColor: 'var(--border)' }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <span
              className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0"
              style={{
                background: 'color-mix(in srgb, var(--accent) 12%, transparent)',
                color: 'var(--accent)',
              }}
            >
              <FolderPlus size={15} />
            </span>
            <div className="min-w-0">
              <h2 className="text-[14px] font-semibold leading-tight truncate">
                {isEdit ? '프로젝트 편집' : '새 프로젝트 만들기'}
              </h2>
              <p className="text-[11.5px] truncate" style={{ color: 'var(--muted)' }}>
                {isEdit
                  ? '프로젝트 이름과 연결된 폴더를 관리합니다.'
                  : '하나 이상의 폴더로 Antigravity 공용 프로젝트를 만듭니다.'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="p-1.5 rounded-lg hover:bg-[var(--surface)] cursor-pointer transition-colors"
            style={{ color: 'var(--muted)' }}
            aria-label="닫기"
          >
            <X size={15} />
          </button>
        </div>

        {/* 폼 바디 */}
        <form onSubmit={(e) => void handleSubmit(e)} className="p-5 space-y-4">
          {/* 프로젝트 이름 */}
          <div className="space-y-1.5">
            <label className="block text-[12px] font-medium" style={{ color: 'var(--fg-soft)' }}>
              프로젝트 이름
            </label>
            <input
              ref={nameInputRef}
              type="text"
              value={name}
              onChange={(e) => handleNameChange(e.target.value)}
              placeholder="프로젝트 이름 입력..."
              className="w-full px-3 py-2 rounded-xl border text-[13px] outline-none transition-colors focus:border-[var(--accent)]"
              style={{
                background: 'var(--bg)',
                borderColor: 'var(--border-strong)',
                color: 'var(--fg)',
              }}
            />
          </div>

          {/* 생성 방식 선택 (생성 모드 전용) */}
          {!isEdit && (
            <div className="space-y-1.5">
              <label className="block text-[12px] font-medium" style={{ color: 'var(--fg-soft)' }}>
                프로젝트 폴더
              </label>
              <div
                className="grid grid-cols-2 gap-1 p-1 rounded-xl border"
                style={{ background: 'var(--surface)', borderColor: 'var(--border)' }}
              >
                <button
                  type="button"
                  onClick={() => {
                    setFolderMode('new');
                    if (!newFolderTouched && name.trim()) {
                      setNewFolderName(name.trim());
                    }
                    if (error) setError(null);
                  }}
                  className="px-2.5 py-1.5 rounded-lg text-[12px] font-medium cursor-pointer transition-colors"
                  style={{
                    background: folderMode === 'new' ? 'var(--card)' : 'transparent',
                    color: folderMode === 'new' ? 'var(--fg)' : 'var(--muted)',
                    boxShadow: folderMode === 'new' ? 'var(--shadow-sm)' : undefined,
                  }}
                >
                  새 폴더 만들기
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setFolderMode('existing');
                    if (error) setError(null);
                  }}
                  className="px-2.5 py-1.5 rounded-lg text-[12px] font-medium cursor-pointer transition-colors"
                  style={{
                    background: folderMode === 'existing' ? 'var(--card)' : 'transparent',
                    color: folderMode === 'existing' ? 'var(--fg)' : 'var(--muted)',
                    boxShadow: folderMode === 'existing' ? 'var(--shadow-sm)' : undefined,
                  }}
                >
                  기존 폴더 선택
                </button>
              </div>
            </div>
          )}

          {/* 새 폴더 만들기 섹션 */}
          {!isEdit && folderMode === 'new' && (
            <div
              className="rounded-xl border p-3 space-y-2.5"
              style={{ background: 'var(--sidebar)', borderColor: 'var(--border)' }}
            >
              <div className="space-y-1">
                <span className="block text-[11px] font-medium" style={{ color: 'var(--muted)' }}>
                  상위 위치
                </span>
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={parentDir}
                    onChange={(e) => {
                      setParentDir(e.target.value);
                      if (error) setError(null);
                    }}
                    placeholder="/Users/.../Documents"
                    className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border text-[12px] font-mono outline-none focus:border-[var(--accent)]"
                    style={{
                      background: 'var(--bg)',
                      borderColor: 'var(--border-strong)',
                      color: 'var(--fg)',
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => void handlePickParentDir()}
                    className="px-2.5 py-1.5 rounded-lg border text-[12px] shrink-0 cursor-pointer hover:bg-[var(--surface)] transition-colors flex items-center gap-1"
                    style={{
                      background: 'var(--card)',
                      borderColor: 'var(--border-strong)',
                      color: 'var(--fg-soft)',
                    }}
                  >
                    <FolderOpen size={13} />
                    <span>변경</span>
                  </button>
                </div>
              </div>

              <div className="space-y-1">
                <span className="block text-[11px] font-medium" style={{ color: 'var(--muted)' }}>
                  새 폴더 이름
                </span>
                <input
                  type="text"
                  value={newFolderName}
                  onChange={(e) => handleNewFolderNameChange(e.target.value)}
                  placeholder={name.trim() || '예: my-project'}
                  className="w-full px-2.5 py-1.5 rounded-lg border text-[12.5px] outline-none focus:border-[var(--accent)]"
                  style={{
                    background: 'var(--bg)',
                    borderColor: 'var(--border-strong)',
                    color: 'var(--fg)',
                  }}
                />
              </div>

              {(parentDir.trim() || newFolderName.trim() || name.trim()) && (
                <div
                  className="text-[11px] font-mono truncate px-2 py-1 rounded-md"
                  style={{ background: 'var(--surface)', color: 'var(--muted)' }}
                  title={joinPreviewPath(parentDir, newFolderName.trim() || name.trim())}
                >
                  생성 경로: {joinPreviewPath(parentDir, newFolderName.trim() || name.trim())}
                </div>
              )}
            </div>
          )}

          {/* 기존 폴더 선택 / 추가 폴더 연결 섹션 */}
          {(isEdit || folderMode === 'existing') && (
            <div className="space-y-2">
              {isEdit && (
                <label className="block text-[12px] font-medium" style={{ color: 'var(--fg-soft)' }}>
                  연결된 폴더
                </label>
              )}
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handlePickExistingFolders()}
                  className="px-3 py-1.5 rounded-xl border text-[12.5px] font-medium cursor-pointer hover:bg-[var(--surface)] transition-colors flex items-center gap-1.5 shrink-0"
                  style={{
                    background: 'var(--bg)',
                    borderColor: 'var(--border-strong)',
                    color: 'var(--fg)',
                  }}
                >
                  <FolderOpen size={14} style={{ color: 'var(--accent)' }} />
                  <span>폴더 추가...</span>
                </button>
                <input
                  type="text"
                  value={manualPath}
                  onChange={(e) => setManualPath(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddManualPath();
                    }
                  }}
                  placeholder="또는 절대 경로 입력 (예: ~/Documents/app)"
                  className="flex-1 min-w-0 px-2.5 py-1.5 rounded-xl border text-[12px] font-mono outline-none focus:border-[var(--accent)]"
                  style={{
                    background: 'var(--bg)',
                    borderColor: 'var(--border-strong)',
                    color: 'var(--fg)',
                  }}
                />
                {manualPath.trim() && (
                  <button
                    type="button"
                    onClick={handleAddManualPath}
                    className="p-1.5 rounded-lg border cursor-pointer hover:bg-[var(--surface)]"
                    style={{ borderColor: 'var(--border-strong)', color: 'var(--fg)' }}
                    title="경로 추가"
                  >
                    <Plus size={14} />
                  </button>
                )}
              </div>
            </div>
          )}

          {/* 선택된 폴더 목록 */}
          {folders.length > 0 && (
            <div className="space-y-1 max-h-[140px] overflow-y-auto scroll-thin">
              {folders.map((dir, idx) => (
                <div
                  key={dir}
                  className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border text-[12px]"
                  style={{ background: 'var(--sidebar)', borderColor: 'var(--border)' }}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <Folder size={13} style={{ color: 'var(--muted)' }} className="shrink-0" />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="font-medium truncate">{folderBasename(dir)}</span>
                        {idx === 0 && !wantsNewFolder && (
                          <span
                            className="text-[10px] px-1.5 py-0.2 rounded-full shrink-0"
                            style={{
                              background: 'color-mix(in srgb, var(--accent) 12%, transparent)',
                              color: 'var(--accent)',
                            }}
                          >
                            기본
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] font-mono truncate" style={{ color: 'var(--muted)' }}>
                        {dir}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleRemoveFolder(dir)}
                    className="p-1 rounded hover:bg-[var(--surface-active)] cursor-pointer shrink-0"
                    style={{ color: 'var(--muted)' }}
                    title="폴더 제거"
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* 생성 후 바로 대화 열기 옵션 */}
          {!isEdit && (
            <label className="flex items-center gap-2 text-[12.5px] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={openChatAfterCreate}
                onChange={(e) => setOpenChatAfterCreate(e.target.checked)}
                className="rounded accent-[var(--accent)] cursor-pointer"
              />
              <span style={{ color: 'var(--fg-soft)' }}>생성 후 이 프로젝트에서 바로 새 대화 시작</span>
            </label>
          )}

          {/* 오류 표시 */}
          {error && (
            <div
              className="flex items-start gap-2 px-3 py-2 rounded-xl border text-[12px]"
              style={{
                background: 'color-mix(in srgb, var(--danger) 8%, var(--card))',
                borderColor: 'color-mix(in srgb, var(--danger) 30%, var(--border))',
                color: 'var(--danger)',
              }}
            >
              <AlertCircle size={14} className="shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {/* 푸터 버튼 */}
          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="px-3.5 py-1.5 rounded-xl border text-[12.5px] font-medium cursor-pointer hover:bg-[var(--surface)] transition-colors"
              style={{
                background: 'var(--card)',
                borderColor: 'var(--border-strong)',
                color: 'var(--fg-soft)',
              }}
            >
              취소
            </button>
            <button
              type="submit"
              disabled={!canSubmit}
              className="px-4 py-1.5 rounded-xl text-[12.5px] font-medium text-white cursor-pointer transition-opacity disabled:opacity-40 disabled:cursor-default"
              style={{ background: 'var(--accent)' }}
            >
              {submitting
                ? isEdit
                  ? '저장 중...'
                  : '만드는 중...'
                : isEdit
                  ? '변경 사항 저장'
                  : '프로젝트 만들기'}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
};
