import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, FolderOpen, GripVertical, Plus, Trash2, X } from 'lucide-react';
import { getDeskKernelBridge } from '../../kernel/client';
import type { AgentAdapterId } from '../../shared/agentProtocol';
import {
  NEW_WORKFLOW_TEMPLATE,
  ROUTE_SLOT_META,
  WORKFLOW_MODEL_GROUPS,
  formatModelEntryLabel,
  type ModelChainEntry,
  type RouteSlotConfig,
  type RouteSlotId,
  type WorkflowAgentItem,
  type WorkflowRuleItem,
} from './workflowTypes';

// ============================================================================
// Shared Primitives (Mixdog-faithful modal chrome, light & dark theme aware)
// ============================================================================

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function encodeModelValue(adapterId: AgentAdapterId, model: string): string {
  return `${adapterId}::${model}`;
}

function decodeModelValue(raw: string): { adapterId: AgentAdapterId; model: string; label: string } | null {
  if (!raw) return null;
  const idx = raw.indexOf('::');
  if (idx <= 0) return null;
  const adapterId = raw.slice(0, idx) as AgentAdapterId;
  const model = raw.slice(idx + 2);
  if (!model) return null;
  let label = model;
  for (const g of WORKFLOW_MODEL_GROUPS) {
    if (g.adapterId === adapterId) {
      const found = g.options.find((o) => o.value === model);
      if (found) {
        label = found.label;
        break;
      }
    }
  }
  return { adapterId, model, label };
}

const ModalOverlay: React.FC<{
  title: string;
  titleId: string;
  headerRight?: React.ReactNode;
  closeLabel: string;
  maxWidthClass?: string;
  onClose: () => void;
  children: React.ReactNode;
  footer: React.ReactNode;
}> = ({
  title,
  titleId,
  headerRight,
  closeLabel,
  maxWidthClass = 'max-w-[540px]',
  onClose,
  children,
  footer,
}) => {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  return createPortal(
    <div
      className="fixed inset-0 z-[1200] flex items-center justify-center p-4"
      style={{ background: 'rgba(0, 0, 0, 0.56)', backdropFilter: 'blur(2px)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={`w-full ${maxWidthClass} max-h-[86vh] flex flex-col rounded-2xl border shadow-2xl overflow-hidden`}
        style={{
          background: 'var(--card)',
          borderColor: 'var(--border)',
          color: 'var(--fg)',
        }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          className="flex items-center justify-between gap-3 px-6 pt-5 pb-3.5 shrink-0"
        >
          <h2
            id={titleId}
            className="text-[16px] font-semibold tracking-[-0.015em] truncate"
            style={{ color: 'var(--fg)' }}
          >
            {title}
          </h2>
          <div className="flex items-center gap-2.5 shrink-0">
            {headerRight}
            <button
              type="button"
              aria-label={closeLabel}
              onClick={onClose}
              className="w-7 h-7 rounded-lg flex items-center justify-center cursor-pointer transition-colors hover:bg-[var(--surface-active)]"
              style={{ color: 'var(--muted)' }}
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 overflow-y-auto px-6 pb-4 space-y-5">
          {children}
        </div>

        {/* Footer */}
        <div
          className="flex items-center justify-between gap-2 px-6 py-4 shrink-0 border-t"
          style={{ borderColor: 'var(--border)' }}
        >
          {footer}
        </div>
      </div>
    </div>,
    document.body
  );
};

const ToggleSwitch: React.FC<{
  checked: boolean;
  onChange: (checked: boolean) => void;
  ariaLabel: string;
}> = ({ checked, onChange, ariaLabel }) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={ariaLabel}
    onClick={() => onChange(!checked)}
    className="relative inline-flex h-[22px] w-[38px] shrink-0 items-center rounded-full transition-colors cursor-pointer"
    style={{
      background: checked ? 'var(--accent)' : 'var(--border)',
    }}
  >
    <span
      className="inline-block h-[16px] w-[16px] rounded-full shadow-sm transition-transform"
      style={{
        background: '#ffffff',
        transform: checked ? 'translateX(19px)' : 'translateX(3px)',
      }}
    />
  </button>
);

const ModelChainEditor: React.FC<{
  entries: ModelChainEntry[];
  onChange: (next: ModelChainEntry[]) => void;
  ariaPrefix: string;
}> = ({ entries, onChange, ariaPrefix }) => {
  const [dragIndex, setDragIndex] = useState<number | null>(null);

  // Always show at least one row (empty selector when none chosen)
  const rows: (ModelChainEntry | null)[] = entries.length > 0 ? entries : [null];
  const canAddFallback = entries.length > 0 && Boolean(entries[entries.length - 1]?.model);

  const handleSelectModel = (rowIndex: number, rawValue: string) => {
    if (!rawValue) {
      // Cleared selection
      const next = entries.filter((_, i) => i !== rowIndex);
      onChange(next);
      return;
    }
    const decoded = decodeModelValue(rawValue);
    if (!decoded) return;
    if (entries.length === 0 && rowIndex === 0) {
      onChange([
        {
          id: makeId('m'),
          adapterId: decoded.adapterId,
          model: decoded.model,
          label: decoded.label,
        },
      ]);
      return;
    }
    const next = [...entries];
    const existing = next[rowIndex];
    next[rowIndex] = {
      id: existing?.id ?? makeId('m'),
      adapterId: decoded.adapterId,
      model: decoded.model,
      label: decoded.label,
    };
    onChange(next);
  };

  const handleAddFallback = () => {
    if (!canAddFallback) return;
    onChange([
      ...entries,
      {
        id: makeId('m'),
        adapterId: 'agent-agy',
        model: '',
        label: '',
      },
    ]);
  };

  const handleRemove = (rowIndex: number) => {
    onChange(entries.filter((_, i) => i !== rowIndex));
  };

  const handleDrop = (targetIndex: number) => {
    if (dragIndex === null || dragIndex === targetIndex || entries.length < 2) {
      setDragIndex(null);
      return;
    }
    const next = [...entries];
    const [moved] = next.splice(dragIndex, 1);
    next.splice(targetIndex, 0, moved);
    onChange(next);
    setDragIndex(null);
  };

  return (
    <div className="space-y-2.5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="text-[13px] font-semibold" style={{ color: 'var(--fg)' }}>
            모델
          </div>
          <div className="text-[11.5px] mt-0.5" style={{ color: 'var(--muted)' }}>
            첫 번째 모델을 먼저 사용합니다. 실패하면 다음 모델을 사용합니다.
          </div>
        </div>
        <button
          type="button"
          aria-label="대체 모델 추가"
          title="대체 모델 추가"
          disabled={!canAddFallback}
          onClick={handleAddFallback}
          className="w-7 h-7 rounded-lg border flex items-center justify-center shrink-0 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed hover:bg-[var(--surface-active)]"
          style={{
            borderColor: 'var(--border)',
            background: 'var(--surface)',
            color: 'var(--fg)',
          }}
        >
          <Plus size={14} />
        </button>
      </div>

      <div
        role="list"
        className="rounded-xl border divide-y overflow-hidden"
        style={{
          borderColor: 'var(--border)',
          background: 'var(--surface)',
        }}
      >
        {rows.map((entry, idx) => {
          const selectVal =
            entry && entry.model ? encodeModelValue(entry.adapterId, entry.model) : '';
          const draggable = entries.length > 1;
          return (
            <div
              key={entry?.id ?? `empty_${idx}`}
              role="listitem"
              draggable={draggable}
              onDragStart={() => setDragIndex(idx)}
              onDragOver={(e) => {
                if (draggable) e.preventDefault();
              }}
              onDrop={() => handleDrop(idx)}
              onDragEnd={() => setDragIndex(null)}
              className="flex items-center gap-2 px-3 py-2.5"
              style={{
                borderColor: 'var(--border)',
                opacity: dragIndex === idx ? 0.5 : 1,
              }}
            >
              <button
                type="button"
                aria-label={`모델 ${idx + 1} 순서 변경`}
                disabled={!draggable}
                className="w-5 h-5 flex items-center justify-center shrink-0 cursor-grab active:cursor-grabbing disabled:opacity-35 disabled:cursor-default"
                style={{ color: 'var(--muted)' }}
                title={draggable ? '드래그해서 순서 변경' : undefined}
              >
                <GripVertical size={13} />
              </button>

              <div className="relative flex-1 min-w-0 max-w-[280px]">
                <select
                  aria-label={`${ariaPrefix} 모델 ${idx + 1}`}
                  value={selectVal}
                  onChange={(e) => handleSelectModel(idx, e.target.value)}
                  className="w-full appearance-none rounded-lg border pl-3 pr-8 py-1.5 text-[12.5px] font-medium outline-none cursor-pointer transition-colors"
                  style={{
                    borderColor: 'var(--border)',
                    background: 'var(--card)',
                    color: selectVal ? 'var(--fg)' : 'var(--muted)',
                  }}
                >
                  <option value="">모델 선택</option>
                  {WORKFLOW_MODEL_GROUPS.map((group) => (
                    <optgroup key={group.adapterId} label={group.groupLabel}>
                      {group.options.map((opt) => (
                        <option
                          key={`${group.adapterId}::${opt.value}`}
                          value={encodeModelValue(group.adapterId, opt.value)}
                        >
                          {opt.label}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
                <ChevronDown
                  size={13}
                  className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2"
                  style={{ color: 'var(--muted)' }}
                />
              </div>

              {entry && (entries.length > 1 || Boolean(entry.model)) && (
                <button
                  type="button"
                  aria-label={`모델 ${idx + 1} 제거`}
                  onClick={() => handleRemove(idx)}
                  className="ml-auto w-6 h-6 rounded-md flex items-center justify-center cursor-pointer transition-colors hover:bg-[var(--surface-active)]"
                  style={{ color: 'var(--muted)' }}
                  title="제거"
                >
                  <X size={13} />
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};

// ============================================================================
// 1. Workflow Rule Modal (워크플로우 편집 / 워크플로우 만들기)
// ============================================================================

export const WorkflowRuleModal: React.FC<{
  mode: 'create' | 'edit';
  initial?: WorkflowRuleItem;
  onSave: (rule: WorkflowRuleItem) => Promise<void> | void;
  onDelete?: (id: string) => Promise<void> | void;
  onClose: () => void;
}> = ({ mode, initial, onSave, onDelete, onClose }) => {
  const isEdit = mode === 'edit' && Boolean(initial);
  const isDefault = Boolean(initial?.isDefault || initial?.id === 'default');

  const [name, setName] = useState(isEdit ? initial!.name : '');
  const [description, setDescription] = useState(isEdit ? initial!.description : '');
  const [cwd, setCwd] = useState(isEdit ? initial!.cwd ?? '' : '');
  const [body, setBody] = useState(isEdit ? initial!.body : NEW_WORKFLOW_TEMPLATE);
  const [saving, setSaving] = useState(false);

  const handlePickCwd = async () => {
    const bridge = getDeskKernelBridge();
    if (!bridge) return;
    try {
      const picked = await bridge.rpc.invoke<string | null>('kernel:dialog:pick-dir');
      if (picked) setCwd(picked);
    } catch {
      // cancelled or unavailable
    }
  };

  const nameRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!isEdit) nameRef.current?.focus();
  }, [isEdit]);

  const canSave = name.trim().length > 0 && body.trim().length > 0 && !saving;

  const handleSave = async () => {
    if (!canSave) return;
    setSaving(true);
    try {
      await onSave({
        id: isEdit ? initial!.id : '',
        name: name.trim(),
        description: description.trim(),
        cwd: cwd.trim() || undefined,
        body,
        isDefault,
      });
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!isEdit || isDefault || !onDelete || saving) return;
    setSaving(true);
    try {
      await onDelete(initial!.id);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalOverlay
      title={isEdit ? '워크플로우 편집' : '워크플로우 만들기'}
      titleId="workflows-dialog-title"
      closeLabel="워크플로우 편집기 닫기"
      maxWidthClass="max-w-[680px]"
      onClose={onClose}
      footer={
        <>
          <div>
            {isEdit && !isDefault && onDelete && (
              <button
                type="button"
                disabled={saving}
                onClick={handleDelete}
                className="px-3.5 py-1.5 rounded-lg text-[12.5px] font-medium cursor-pointer transition-opacity hover:opacity-90 disabled:opacity-40"
                style={{ background: '#7f1d1d', color: '#fecaca' }}
              >
                삭제
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-1.5 rounded-lg text-[12.5px] font-medium cursor-pointer transition-colors hover:bg-[var(--surface-active)]"
              style={{ color: 'var(--fg-soft)' }}
            >
              취소
            </button>
            <button
              type="button"
              disabled={!canSave}
              onClick={handleSave}
              className="px-4 py-1.5 rounded-lg text-[12.5px] font-semibold cursor-pointer transition-opacity hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed"
              style={{ background: 'var(--fg)', color: 'var(--bg)' }}
            >
              저장
            </button>
          </div>
        </>
      }
    >
      <div className="space-y-1.5">
        <label className="block text-[13px] font-semibold" htmlFor="wf-name-input">
          이름
        </label>
        <p className="text-[11.5px]" style={{ color: 'var(--muted)' }}>
          워크플로우 목록과 입력창에 표시됩니다.
        </p>
        <input
          ref={nameRef}
          id="wf-name-input"
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="예: Research, Release"
          className="w-full rounded-lg border px-3 py-2 text-[13px] outline-none transition-colors focus:border-[var(--accent)]"
          style={{
            borderColor: 'var(--border)',
            background: 'var(--surface)',
            color: 'var(--fg)',
          }}
        />
      </div>

      <div className="space-y-1.5">
        <label className="block text-[13px] font-semibold" htmlFor="wf-desc-input">
          설명
        </label>
        <p className="text-[11.5px]" style={{ color: 'var(--muted)' }}>
          워크플로우 목록에 노출되며 시스템 프롬프트에도 반영됩니다.
        </p>
        <input
          id="wf-desc-input"
          type="text"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="이 워크플로우의 목적을 한 줄로 설명하세요."
          className="w-full rounded-lg border px-3 py-2 text-[13px] outline-none transition-colors focus:border-[var(--accent)]"
          style={{
            borderColor: 'var(--border)',
            background: 'var(--surface)',
            color: 'var(--fg)',
          }}
        />
      </div>

      <div className="space-y-1.5">
        <label className="block text-[13px] font-semibold" htmlFor="wf-cwd-input">
          작업 폴더 <span className="font-normal text-[11.5px]" style={{ color: 'var(--muted)' }}>(선택)</span>
        </label>
        <p className="text-[11.5px]" style={{ color: 'var(--muted)' }}>
          입력창에서 이 워크플로우를 선택할 때 기본으로 연결할 폴더입니다.
        </p>
        <div className="flex items-center gap-2">
          <input
            id="wf-cwd-input"
            type="text"
            value={cwd}
            onChange={(e) => setCwd(e.target.value)}
            placeholder="비워 두면 현재 채팅 폴더 유지"
            className="flex-1 min-w-0 rounded-lg border px-3 py-2 font-mono text-[12px] outline-none transition-colors focus:border-[var(--accent)]"
            style={{
              borderColor: 'var(--border)',
              background: 'var(--surface)',
              color: 'var(--fg)',
            }}
          />
          <button
            type="button"
            onClick={() => void handlePickCwd()}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border text-[12px] font-medium shrink-0 cursor-pointer transition-colors hover:bg-[var(--surface-active)]"
            style={{
              borderColor: 'var(--border)',
              background: 'var(--surface)',
              color: 'var(--fg)',
            }}
          >
            <FolderOpen size={13.5} />
            찾아보기
          </button>
        </div>
      </div>

      <div className="space-y-1.5">
        <label className="block text-[13px] font-semibold" htmlFor="wf-body-input">
          WORKFLOW.md
        </label>
        <p className="text-[11.5px]" style={{ color: 'var(--muted)' }}>
          이 워크플로우의 동작을 정의하는 지침입니다.
        </p>
        <textarea
          id="wf-body-input"
          aria-label="WORKFLOW.md body"
          rows={11}
          spellCheck={false}
          value={body}
          onChange={(e) => setBody(e.target.value)}
          className="w-full rounded-lg border px-3.5 py-2.5 font-mono text-[12.5px] leading-relaxed outline-none resize-y transition-colors focus:border-[var(--accent)]"
          style={{
            borderColor: 'var(--border)',
            background: 'var(--surface)',
            color: 'var(--fg)',
          }}
        />
      </div>
    </ModalOverlay>
  );
};

// ============================================================================
// 2. Route Agent Modal (Lead / Web Search / Explore / Maintainer 편집)
// ============================================================================

export const RouteAgentModal: React.FC<{
  slotId: RouteSlotId;
  initial: RouteSlotConfig;
  onSave: (slotId: RouteSlotId, next: RouteSlotConfig) => Promise<void> | void;
  onClose: () => void;
}> = ({ slotId, initial, onSave, onClose }) => {
  const meta = ROUTE_SLOT_META[slotId];
  const [enabled, setEnabled] = useState(meta.hasToggle ? initial.enabled : true);
  const [models, setModels] = useState<ModelChainEntry[]>(() => [...initial.models]);
  const [saving, setSaving] = useState(false);

  const cleanedModels = useMemo(() => models.filter((m) => Boolean(m.model)), [models]);
  const dirty = useMemo(() => {
    if (meta.hasToggle && enabled !== initial.enabled) return true;
    if (cleanedModels.length !== initial.models.length) return true;
    return cleanedModels.some(
      (m, i) =>
        m.adapterId !== initial.models[i]?.adapterId || m.model !== initial.models[i]?.model
    );
  }, [cleanedModels, enabled, initial, meta.hasToggle]);

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    try {
      await onSave(slotId, {
        enabled: meta.hasToggle ? enabled : true,
        models: cleanedModels,
      });
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalOverlay
      title={meta.modalTitle}
      titleId="route-dialog-title"
      closeLabel="라우트 편집기 닫기"
      maxWidthClass="max-w-[520px]"
      headerRight={
        meta.hasToggle ? (
          <ToggleSwitch
            checked={enabled}
            onChange={setEnabled}
            ariaLabel={`${meta.title} · 활성화`}
          />
        ) : undefined
      }
      onClose={onClose}
      footer={
        <>
          <div />
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-1.5 rounded-lg text-[12.5px] font-medium cursor-pointer transition-colors hover:bg-[var(--surface-active)]"
              style={{ color: 'var(--fg-soft)' }}
            >
              취소
            </button>
            <button
              type="button"
              disabled={!dirty || saving}
              onClick={handleSave}
              className="px-4 py-1.5 rounded-lg text-[12.5px] font-semibold cursor-pointer transition-opacity hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed"
              style={{ background: 'var(--fg)', color: 'var(--bg)' }}
            >
              저장
            </button>
          </div>
        </>
      }
    >
      <div className="space-y-1">
        <div className="text-[13px] font-semibold" style={{ color: 'var(--fg)' }}>
          {meta.sectionLabel}
        </div>
        <p className="text-[12px] leading-relaxed" style={{ color: 'var(--muted)' }}>
          {meta.description}
        </p>
      </div>

      <ModelChainEditor
        entries={models}
        onChange={(next) => {
          setModels(next);
          if (meta.hasToggle && !enabled && next.some((m) => Boolean(m.model))) {
            setEnabled(true);
          }
        }}
        ariaPrefix={meta.title}
      />
    </ModalOverlay>
  );
};

// ============================================================================
// 3. Worker Agent Modal (에이전트 편집 / 에이전트 만들기)
// ============================================================================

export const WorkerAgentModal: React.FC<{
  mode: 'create' | 'edit';
  initial?: WorkflowAgentItem;
  onSave: (agent: WorkflowAgentItem) => Promise<void> | void;
  onDelete?: (id: string) => Promise<void> | void;
  onClose: () => void;
}> = ({ mode, initial, onSave, onDelete, onClose }) => {
  const isEdit = mode === 'edit' && Boolean(initial);

  const [enabled, setEnabled] = useState(isEdit ? initial!.enabled : true);
  const [name, setName] = useState(isEdit ? initial!.name : '');
  const [whenToUse, setWhenToUse] = useState(isEdit ? initial!.whenToUse : '');
  const [models, setModels] = useState<ModelChainEntry[]>(() =>
    isEdit ? [...initial!.models] : []
  );
  const [personaMd, setPersonaMd] = useState(isEdit ? initial!.personaMd : '');
  const [agentMd, setAgentMd] = useState(isEdit ? initial!.agentMd : '');
  const [saving, setSaving] = useState(false);

  const nameRef = useRef<HTMLInputElement>(null);
  const personaFileRef = useRef<HTMLInputElement>(null);
  const agentFileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isEdit) nameRef.current?.focus();
  }, [isEdit]);

  const canSave = name.trim().length > 0 && !saving;

  const handleLoadTextFile = (
    file: File | undefined,
    setter: (value: string) => void
  ) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setter(reader.result);
      }
    };
    reader.readAsText(file, 'utf-8');
  };

  const handleSave = async () => {
    if (!canSave) return;
    setSaving(true);
    try {
      const cleanedModels = models.filter((m) => Boolean(m.model));
      await onSave({
        id: isEdit ? initial!.id : makeId('agent'),
        name: name.trim(),
        enabled,
        whenToUse: whenToUse.trim(),
        models: cleanedModels,
        personaMd,
        agentMd,
        linkedRole: initial?.linkedRole,
        isBuiltin: initial?.isBuiltin,
      });
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!isEdit || !onDelete || saving) return;
    setSaving(true);
    try {
      await onDelete(initial!.id);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalOverlay
      title={isEdit ? '에이전트 편집' : '에이전트 만들기'}
      titleId="agent-dialog-title"
      closeLabel="에이전트 편집기 닫기"
      maxWidthClass="max-w-[680px]"
      headerRight={
        <ToggleSwitch
          checked={enabled}
          onChange={setEnabled}
          ariaLabel="에이전트 상태"
        />
      }
      onClose={onClose}
      footer={
        <>
          <div>
            {isEdit && onDelete && (
              <button
                type="button"
                disabled={saving}
                onClick={handleDelete}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-[12.5px] font-medium cursor-pointer transition-opacity hover:opacity-90 disabled:opacity-40"
                style={{ background: '#7f1d1d', color: '#fecaca' }}
              >
                <Trash2 size={13} />
                삭제
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-1.5 rounded-lg text-[12.5px] font-medium cursor-pointer transition-colors hover:bg-[var(--surface-active)]"
              style={{ color: 'var(--fg-soft)' }}
            >
              취소
            </button>
            <button
              type="button"
              disabled={!canSave}
              onClick={handleSave}
              className="px-4 py-1.5 rounded-lg text-[12.5px] font-semibold cursor-pointer transition-opacity hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed"
              style={{ background: 'var(--fg)', color: 'var(--bg)' }}
            >
              저장
            </button>
          </div>
        </>
      }
    >
      {/* 이름 */}
      <div className="space-y-1.5">
        <label className="block text-[13px] font-semibold" htmlFor="agent-name-input">
          이름
        </label>
        <p className="text-[11.5px]" style={{ color: 'var(--muted)' }}>
          에이전트 목록과 위임 메뉴에 표시됩니다.
        </p>
        <input
          ref={nameRef}
          id="agent-name-input"
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="예: Worker, Reviewer"
          className="w-full rounded-lg border px-3 py-2 text-[13px] outline-none transition-colors focus:border-[var(--accent)]"
          style={{
            borderColor: 'var(--border)',
            background: 'var(--surface)',
            color: 'var(--fg)',
          }}
        />
      </div>

      {/* 사용 조건 */}
      <div className="space-y-1.5">
        <label className="block text-[13px] font-semibold" htmlFor="agent-when-input">
          사용 조건
        </label>
        <p className="text-[11.5px]" style={{ color: 'var(--muted)' }}>
          이 에이전트에 작업을 위임할 조건입니다.
        </p>
        <input
          id="agent-when-input"
          type="text"
          value={whenToUse}
          onChange={(e) => setWhenToUse(e.target.value)}
          placeholder="어떤 작업일 때 이 에이전트에게 맡길지 입력하세요."
          className="w-full rounded-lg border px-3 py-2 text-[13px] outline-none transition-colors focus:border-[var(--accent)]"
          style={{
            borderColor: 'var(--border)',
            background: 'var(--surface)',
            color: 'var(--fg)',
          }}
        />
      </div>

      {/* 모델 폴백 체인 */}
      <ModelChainEditor
        entries={models}
        onChange={setModels}
        ariaPrefix="에이전트"
      />

      {/* 성격과 일하는 방식 */}
      <div className="pt-4 border-t space-y-4" style={{ borderColor: 'var(--border)' }}>
        <div className="text-[13.5px] font-semibold" style={{ color: 'var(--fg)' }}>
          성격과 일하는 방식
        </div>

        {/* PERSONA.md */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="agent-persona-input"
              className="flex items-center gap-2 text-[12.5px] font-medium"
            >
              <span>성격</span>
              <span className="font-mono text-[11px]" style={{ color: 'var(--muted)' }}>
                PERSONA.md
              </span>
            </label>
            <input
              ref={personaFileRef}
              type="file"
              accept=".md,.txt,text/markdown,text/plain"
              className="hidden"
              onChange={(e) => {
                handleLoadTextFile(e.target.files?.[0], setPersonaMd);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              onClick={() => personaFileRef.current?.click()}
              className="text-[11.5px] font-medium cursor-pointer transition-colors hover:underline"
              style={{ color: 'var(--muted)' }}
            >
              파일 불러오기
            </button>
          </div>
          <textarea
            id="agent-persona-input"
            aria-label="PERSONA.md"
            rows={4}
            spellCheck={false}
            value={personaMd}
            onChange={(e) => setPersonaMd(e.target.value)}
            placeholder="말투, 부르는 호칭, 성격을 입력하세요"
            className="w-full rounded-lg border px-3.5 py-2.5 text-[12.5px] leading-relaxed outline-none resize-y transition-colors focus:border-[var(--accent)]"
            style={{
              borderColor: 'var(--border)',
              background: 'var(--surface)',
              color: 'var(--fg)',
            }}
          />
        </div>

        {/* AGENT.md */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="agent-md-input"
              className="flex items-center gap-2 text-[12.5px] font-medium"
            >
              <span>일하는 방식</span>
              <span className="font-mono text-[11px]" style={{ color: 'var(--muted)' }}>
                AGENT.md
              </span>
            </label>
            <input
              ref={agentFileRef}
              type="file"
              accept=".md,.txt,text/markdown,text/plain"
              className="hidden"
              onChange={(e) => {
                handleLoadTextFile(e.target.files?.[0], setAgentMd);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              onClick={() => agentFileRef.current?.click()}
              className="text-[11.5px] font-medium cursor-pointer transition-colors hover:underline"
              style={{ color: 'var(--muted)' }}
            >
              파일 불러오기
            </button>
          </div>
          <textarea
            id="agent-md-input"
            aria-label="AGENT.md"
            rows={6}
            spellCheck={false}
            value={agentMd}
            onChange={(e) => setAgentMd(e.target.value)}
            placeholder="작업 절차, 원칙, 검증 기준을 입력하세요"
            className="w-full rounded-lg border px-3.5 py-2.5 font-mono text-[12.5px] leading-relaxed outline-none resize-y transition-colors focus:border-[var(--accent)]"
            style={{
              borderColor: 'var(--border)',
              background: 'var(--surface)',
              color: 'var(--fg)',
            }}
          />
        </div>
      </div>
    </ModalOverlay>
  );
};

export { formatModelEntryLabel };
