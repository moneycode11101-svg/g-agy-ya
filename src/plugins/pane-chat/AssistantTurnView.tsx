import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Copy,
  FileText,
  FolderOpen,
  Loader2,
  MinusCircle,
  Pencil,
  Search,
  Sparkles,
  Terminal,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import { getDeskKernelBridge } from '../../kernel/client';
import type { AdminPolicySnapshot } from '../../shared/adminPolicy';
import type { ChatBlock, ChatMessage, ChatStepItem, ToolCallItem } from '../../shared/types';
import { fmtAgo } from '../../utils/formatKo';
import { handleMarkdownCodeCopyClick, isRenderableLocalImagePath, renderSanitizedMarkdown } from './sanitizeMarkdown';
import { MessageAttachmentGrid } from './AttachmentThumbnail';
import { partitionAssistantTurnBlocks } from './turnPartition';
import { InlineHtmlEmbed } from '../pane-artifact/InteractiveHtmlFrame';
import { parseAgentEmbedSegments } from '../pane-artifact/interactiveHtml';
import { isArtifactPreviewablePath, openLocalArtifactInPane, parseLineRange } from '../pane-artifact/openArtifact';

export function formatElapsedKo(ms: number): string {
  if (ms < 1000) return '';
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec}초`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}분 ${rem}초` : `${min}분`;
}

// Only mounted while streaming. Keep clock ticks out of React's render path.
function ElapsedTicker({ startedAt, prefix = '', className }: {
  startedAt: number;
  prefix?: string;
  className?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const span = ref.current;
    if (!span) return;
    const tick = () => {
      const elapsed = formatElapsedKo(Date.now() - startedAt);
      span.textContent = elapsed ? prefix + elapsed : '';
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [startedAt, prefix]);
  return <span ref={ref} className={className} />;
}

function getToolPresentation(tool: ToolCallItem): {
  Icon: React.FC<{ size?: number; className?: string; style?: React.CSSProperties }>;
  verb: string;
  runningVerb: string;
} {
  const n = (tool.name || '').toLowerCase();
  const k = (tool.kind || '').toLowerCase();
  if (k === 'execute' || n.includes('command') || n.includes('shell') || n.includes('terminal')) {
    return { Icon: Terminal, verb: '실행', runningVerb: '실행 중' };
  }
  if (k === 'read' || n.includes('read') || n.includes('view') || n.includes('list')) {
    return { Icon: FileText, verb: '읽기', runningVerb: '읽는 중' };
  }
  if (k === 'edit' || n.includes('edit') || n.includes('write') || n.includes('replace')) {
    return { Icon: Pencil, verb: '편집', runningVerb: '편집 중' };
  }
  if (k === 'search' || n.includes('search') || n.includes('grep') || n.includes('find')) {
    return { Icon: Search, verb: '검색', runningVerb: '검색 중' };
  }
  return { Icon: Wrench, verb: '도구', runningVerb: '실행 중' };
}

function normalizeMessageBlocks(message: ChatMessage): ChatBlock[] {
  if (message.blocks && message.blocks.length > 0) {
    return message.blocks;
  }
  const out: ChatBlock[] = [];
  if (message.thinking) {
    out.push({
      id: `legacy-th-${message.id}`,
      type: 'thinking',
      text: message.thinking,
      startedAt: message.createdAt,
      endedAt: message.endedAt ?? message.createdAt,
    });
  }
  if (message.tools && message.tools.length > 0) {
    for (const tool of message.tools) {
      out.push({ id: `legacy-tb-${tool.id}`, type: 'tool', tool });
    }
  }
  if (message.text) {
    out.push({ id: `legacy-tx-${message.id}`, type: 'text', text: message.text });
  }
  return out;
}

function extractAssistantCopyText(blocks: ChatBlock[], fallback: string): string {
  const parts = blocks.flatMap(block => block.type === 'text' && block.text.trim() ? [block.text] : []);
  return parts.join('\n\n') || fallback;
}

const ThinkingBlockView: React.FC<{
  block: Extract<ChatBlock, { type: 'thinking' }>;
  isTurnStreaming: boolean;
  defaultOpen?: boolean;
}> = ({ block, isTurnStreaming, defaultOpen = false }) => {
  const isActive = isTurnStreaming && !block.endedAt;
  const [open, setOpen] = useState(defaultOpen);

  useEffect(() => {
    setOpen(defaultOpen);
  }, [defaultOpen]);

  const elapsed = formatElapsedKo((block.endedAt ?? block.startedAt) - block.startedAt);

  return (
    <div className="text-[12.5px]">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1.5 py-0.5 rounded-md cursor-pointer transition-opacity opacity-80 hover:opacity-100 select-none"
        style={{ color: 'var(--muted)' }}
      >
        {isActive ? (
          <Loader2 size={12} className="animate-spin shrink-0" style={{ color: 'var(--accent)' }} />
        ) : (
          <Sparkles size={12} className="shrink-0 opacity-75" />
        )}
        {isActive ? (
          <span className="font-medium">생각 중…<ElapsedTicker startedAt={block.startedAt} prefix=" " /></span>
        ) : (
          <span>{elapsed ? `사고 과정 · ${elapsed}` : '사고 과정'}</span>
        )}
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
      </button>
      {open && block.text && (
        <div
          className="mt-1.5 pl-3 py-1 border-l-2 whitespace-pre-wrap break-words text-[12px] leading-relaxed max-h-56 overflow-y-auto scroll-thin"
          style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}
        >
          {block.text.trim()}
        </div>
      )}
    </div>
  );
};

const ToolBlockRow: React.FC<{ tool: ToolCallItem; defaultOpen?: boolean }> = ({
  tool,
  defaultOpen = false,
}) => {
  const [open, setOpen] = useState(defaultOpen);
  useEffect(() => {
    setOpen(defaultOpen);
  }, [defaultOpen]);

  const { Icon, verb, runningVerb } = getToolPresentation(tool);
  const running = tool.status === 'running';
  const hasError = tool.status === 'error';
  const hasOutput = Boolean(tool.outputPreview && tool.outputPreview.trim());
  const summary = tool.argsSummary || tool.title || tool.name;

  return (
    <div className="text-[12.5px]">
      <button
        type="button"
        onClick={() => {
          if (hasOutput) setOpen((v) => !v);
        }}
        className={`w-full text-left flex items-center gap-2 py-0.5 rounded-md transition-colors ${
          hasOutput ? 'cursor-pointer hover:bg-[var(--surface)] px-1.5 -mx-1.5' : 'cursor-default'
        }`}
        style={{ color: hasError ? 'var(--danger)' : 'var(--fg-soft)' }}
      >
        <span className="shrink-0 flex items-center" style={{ color: 'var(--muted)' }}>
          {running ? (
            <Loader2 size={12} className="animate-spin" style={{ color: 'var(--accent)' }} />
          ) : hasError ? (
            <AlertTriangle size={12} style={{ color: 'var(--danger)' }} />
          ) : (
            <Icon size={12} />
          )}
        </span>
        <span className="text-[11.5px] font-medium shrink-0" style={{ color: 'var(--muted)' }}>
          {running ? runningVerb : verb}
        </span>
        <span className="truncate font-mono text-[11.5px] min-w-0 flex-1">{summary}</span>
        {tool.name && summary !== tool.name && (
          <span
            className="text-[10px] font-mono px-1.5 py-[1px] rounded shrink-0 hidden sm:inline"
            style={{ background: 'var(--surface)', color: 'var(--muted)' }}
          >
            {tool.name}
          </span>
        )}
        {hasOutput && (
          <span className="shrink-0" style={{ color: 'var(--muted)' }}>
            {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </span>
        )}
      </button>
      {open && hasOutput && (
        <pre
          className="mt-1 ml-4 p-2.5 rounded-xl border text-[11px] font-mono overflow-x-auto max-h-40 whitespace-pre-wrap break-words scroll-thin"
          style={{
            background: 'var(--sidebar)',
            borderColor: 'var(--border)',
            color: hasError ? 'var(--danger)' : 'var(--muted)',
          }}
        >
          {tool.outputPreview}
        </pre>
      )}
    </div>
  );
};

const StepsChecklistView: React.FC<{ items: ChatStepItem[] }> = ({ items }) => {
  const doneCount = items.filter((i) => i.status === 'done').length;
  return (
    <div
      className="rounded-xl border px-3 py-2.5 space-y-1.5"
      style={{ background: 'var(--card)', borderColor: 'var(--border)' }}
    >
      <div className="flex items-center justify-between text-[11px] font-semibold" style={{ color: 'var(--muted)' }}>
        <span>진행 단계</span>
        <span className="tabular-nums">
          {doneCount} / {items.length} 완료
        </span>
      </div>
      <div className="space-y-1">
        {items.map((item, idx) => (
          <div key={`${item.title}-${idx}`} className="flex items-center gap-2 text-[12px]">
            {item.status === 'done' ? (
              <CheckCircle2 size={13} className="shrink-0" style={{ color: '#22c55e' }} />
            ) : item.status === 'in_progress' ? (
              <Loader2 size={13} className="shrink-0 animate-spin" style={{ color: 'var(--accent)' }} />
            ) : item.status === 'failed' ? (
              <XCircle size={13} className="shrink-0" style={{ color: 'var(--danger)' }} />
            ) : item.status === 'skipped' ? (
              <MinusCircle size={13} className="shrink-0" style={{ color: 'var(--muted)' }} />
            ) : (
              <Circle size={13} className="shrink-0 opacity-45" style={{ color: 'var(--muted)' }} />
            )}
            <span
              className={item.status === 'done' ? 'line-through opacity-65' : undefined}
              style={{ color: item.status === 'in_progress' ? 'var(--fg)' : 'var(--fg-soft)' }}
            >
              {item.title}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
};

export const InlineImageLightbox: React.FC<{
  src: string;
  alt?: string;
  localPath?: string;
  onClose: () => void;
}> = ({ src, alt, localPath, onClose }) => {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const fileName = localPath ? localPath.split('/').pop() || localPath : alt || '이미지 미리보기';

  return createPortal(
    <div
      className="fixed inset-0 z-[200] flex items-center justify-center p-6"
      style={{ background: 'rgba(0, 0, 0, 0.76)', backdropFilter: 'blur(4px)' }}
      onClick={onClose}
    >
      <div
        className="relative max-w-[90vw] max-h-[88vh] flex flex-col items-center gap-2.5"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={onClose}
          className="absolute -top-3 -right-3 w-7 h-7 rounded-full flex items-center justify-center cursor-pointer transition-transform hover:scale-105"
          style={{
            background: 'var(--card)',
            color: 'var(--fg)',
            border: '1px solid var(--border-strong)',
            boxShadow: 'var(--shadow-popover)',
          }}
          title="닫기 (Esc)"
          aria-label="이미지 미리보기 닫기"
        >
          <X size={14} />
        </button>
        <img
          src={src}
          alt={alt || fileName}
          className="max-w-[88vw] max-h-[78vh] rounded-xl object-contain"
          style={{ background: 'var(--card)', boxShadow: '0 20px 60px rgba(0, 0, 0, 0.45)' }}
        />
        <div
          className="px-3 py-1.5 rounded-full text-[11.5px] flex items-center gap-2.5 max-w-[84vw]"
          style={{ background: 'rgba(18, 20, 24, 0.86)', color: '#f4f4f5' }}
        >
          <span className="truncate font-mono">{fileName}</span>
          {localPath && (
            <button
              type="button"
              onClick={() => {
                void getDeskKernelBridge()?.rpc.invoke('kernel:shell:show-in-finder', { targetPath: localPath });
              }}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] cursor-pointer hover:bg-white/15 shrink-0"
              style={{ color: '#93c5fd' }}
              title={localPath}
            >
              <FolderOpen size={11} />
              <span>Finder</span>
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};

export interface AssistantTurnViewProps {
  message: ChatMessage;
  transcriptView: 'normal' | 'thinking' | 'detailed';
  cwd?: string;
  groupId?: string;
  adminPolicy?: AdminPolicySnapshot | null;
  onOpenPluginCard?: (catalogId: string) => void;
}

export const AssistantTurnView: React.FC<AssistantTurnViewProps> = ({
  message,
  transcriptView,
  cwd,
  groupId,
  adminPolicy,
  onOpenPluginCard,
}) => {
  const blocks = useMemo(() => normalizeMessageBlocks(message), [message]);
  const [workExpanded, setWorkExpanded] = useState(transcriptView !== 'normal');
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyGeneration = useRef(0);
  useEffect(() => () => {
    copyGeneration.current++;
    if (copyTimer.current !== null) clearTimeout(copyTimer.current);
  }, []);

  const [copied, setCopied] = useState(false);
  const [lightbox, setLightbox] = useState<{ src: string; alt?: string; localPath?: string } | null>(null);

  useEffect(() => {
    setWorkExpanded(transcriptView !== 'normal');
  }, [transcriptView]);

  // Separate final answer text from work steps while keeping replies visible even when an MCP App appears at turn end
  const { workBlocks, finalTextBlock, trailingBlocks } = useMemo(
    () => partitionAssistantTurnBlocks(blocks, Boolean(message.streaming)),
    [blocks, message.streaming]
  );

  const markdownOpts = useMemo(
    () => ({
      marketplaceDisabled: Boolean(adminPolicy?.marketplaceDisabled),
      marketplaceDisabledReason: adminPolicy?.marketplaceDisabledReason ?? null,
    }),
    [adminPolicy?.marketplaceDisabled, adminPolicy?.marketplaceDisabledReason]
  );

  const renderedFinalSegments = useMemo(() => {
    if (!finalTextBlock) return [];
    return parseAgentEmbedSegments(finalTextBlock.text, cwd).map((seg) =>
      seg.type === 'embed'
        ? seg
        : { type: 'markdown' as const, html: renderSanitizedMarkdown(seg.text, cwd, markdownOpts) }
    );
  }, [finalTextBlock, cwd, markdownOpts]);

  const renderMarkdownWithEmbeds = (
    text: string,
    proseClassName: string,
    proseStyle?: React.CSSProperties
  ) => {
    const segs = parseAgentEmbedSegments(text, cwd);
    if (segs.length === 1 && segs[0].type === 'markdown') {
      return (
        <div
          className={proseClassName}
          style={proseStyle}
          onClick={handleProseClick}
          dangerouslySetInnerHTML={{ __html: renderSanitizedMarkdown(segs[0].text, cwd, markdownOpts) }}
        />
      );
    }
    return (
      <div className="space-y-1.5 min-w-0">
        {segs.map((seg, segIdx) =>
          seg.type === 'embed' ? (
            <InlineHtmlEmbed key={`embed-${segIdx}-${seg.filePath}`} filePath={seg.filePath} groupId={groupId} />
          ) : (
            <div
              key={`md-${segIdx}`}
              className={proseClassName}
              style={proseStyle}
              onClick={handleProseClick}
              dangerouslySetInnerHTML={{ __html: renderSanitizedMarkdown(seg.text, cwd, markdownOpts) }}
            />
          )
        )}
      </div>
    );
  };

  const handleProseClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    if (handleMarkdownCodeCopyClick(target)) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (!target) return;

    const pluginAction = target.closest('[data-plugin-card-action]') as HTMLElement | null;
    if (pluginAction) {
      e.preventDefault();
      e.stopPropagation();
      const catalogId = pluginAction.getAttribute('data-plugin-card-action');
      if (catalogId && !adminPolicy?.marketplaceDisabled) {
        onOpenPluginCard?.(catalogId);
      }
      return;
    }

    const img = target.closest('img.md-chat-img') as HTMLImageElement | null;
    if (img) {
      e.preventDefault();
      e.stopPropagation();
      const src = img.getAttribute('src');
      if (src) {
        setLightbox({
          src,
          alt: img.getAttribute('alt') || undefined,
          localPath: img.getAttribute('data-local-path') || undefined,
        });
      }
      return;
    }

    const link = target.closest('a') as HTMLAnchorElement | null;
    if (!link) return;

    const localFile = link.getAttribute('data-local-file');
    if (localFile) {
      e.preventDefault();
      e.stopPropagation();
      if (isRenderableLocalImagePath(localFile)) {
        setLightbox({
          src: `desk-app://local-media?path=${encodeURIComponent(localFile)}`,
          alt: link.textContent || undefined,
          localPath: localFile,
        });
      } else if (isArtifactPreviewablePath(localFile)) {
        const range = parseLineRange(link.getAttribute('data-local-lines'));
        const opened = openLocalArtifactInPane({
          filePath: localFile,
          sourceGroupId: groupId,
          ...range,
        });
        if (!opened) {
          void getDeskKernelBridge()?.rpc.invoke('kernel:shell:open-path', { targetPath: localFile });
        }
      } else {
        void getDeskKernelBridge()?.rpc.invoke('kernel:shell:open-path', { targetPath: localFile });
      }
      return;
    }

    const href = link.getAttribute('href') || '';
    if (/^https?:\/\//i.test(href)) {
      e.preventDefault();
      e.stopPropagation();
      void getDeskKernelBridge()?.rpc.invoke('kernel:shell:open-external', { url: href });
    }
  };

  const toolCount = useMemo(
    () => workBlocks.filter((b) => b.type === 'tool').length,
    [workBlocks]
  );
  const hasThinking = useMemo(
    () => workBlocks.some((b) => b.type === 'thinking'),
    [workBlocks]
  );
  const elapsed = formatElapsedKo((message.endedAt ?? message.createdAt) - message.createdAt);

  if (!message.streaming && workBlocks.length === 0 && !finalTextBlock && trailingBlocks.length === 0) {
    return null;
  }

  const workSummaryLabel = (() => {
    const durPart = elapsed ? ` · ${elapsed}` : '';
    if (toolCount > 0) {
      return `작업 과정${durPart} · 도구 ${toolCount}개`;
    }
    if (hasThinking) {
      return `사고 과정${durPart}`;
    }
    return `진행 과정${durPart}`;
  })();

  const copyText = message.streaming ? '' : extractAssistantCopyText(blocks, message.text);
  const handleCopy = async () => {
    if (!copyText) return;
    const generation = ++copyGeneration.current;
    if (copyTimer.current !== null) clearTimeout(copyTimer.current);
    try {
      await navigator.clipboard.writeText(copyText);
      if (generation !== copyGeneration.current) return;
      setCopied(true);
      copyTimer.current = setTimeout(() => setCopied(false), 1600);
    } catch {
      if (generation === copyGeneration.current) setCopied(false);
    }
  };

  const renderBlockItem = (block: ChatBlock, idx: number, isStreaming: boolean) => {
    if (block.type === 'thinking') {
      return (
        <ThinkingBlockView
          key={block.id || idx}
          block={block}
          isTurnStreaming={isStreaming}
          defaultOpen={transcriptView === 'thinking' || transcriptView === 'detailed'}
        />
      );
    }
    if (block.type === 'tool') {
      return (
        <ToolBlockRow
          key={block.id || idx}
          tool={block.tool}
          defaultOpen={transcriptView === 'detailed'}
        />
      );
    }
    if (block.type === 'steps') {
      return <StepsChecklistView key={block.id || idx} items={block.items} />;
    }
    if (block.type === 'plan') {
      return (
        <div
          key={block.id || idx}
          className="rounded-xl border px-3.5 py-2.5 space-y-1.5"
          style={{
            background: 'color-mix(in srgb, var(--accent) 5%, var(--card))',
            borderColor: 'color-mix(in srgb, var(--accent) 30%, var(--border))',
          }}
        >
          <div className="text-[11px] font-semibold" style={{ color: 'var(--accent)' }}>
            제안된 구현 계획
          </div>
          <div
            className="md-prose text-[12.5px] leading-relaxed"
            onClick={handleProseClick}
            dangerouslySetInnerHTML={{ __html: renderSanitizedMarkdown(block.text, cwd, markdownOpts) }}
          />
        </div>
      );
    }
    // Intermediate progress text between tool steps (styled quieter than final response, just like vanilla Antigravity)
    return (
      <React.Fragment key={block.id || idx}>
        {renderMarkdownWithEmbeds(block.text, 'md-prose text-[13px] leading-relaxed opacity-85', {
          color: 'var(--fg-soft)',
        })}
      </React.Fragment>
    );
  };

  return (
    <div className="space-y-2 group/assistant-turn">
      {/* 1. 스트리밍 중: 실시간 작업 타임라인 + 포커스 표시 */}
      {message.streaming ? (
        <div className="space-y-2">
          {workBlocks.length > 0 && (
            <div className="space-y-1.5 pl-0.5">
              {workBlocks.map((b, i) => renderBlockItem(b, i, true))}
            </div>
          )}

          {(!finalTextBlock || message.focus) && (
            <div
              className="inline-flex items-center gap-2 text-[12.5px] select-none"
              style={{ color: 'var(--muted)' }}
            >
              <Loader2 size={13} className="animate-spin shrink-0" style={{ color: 'var(--accent)' }} />
              <span>{message.focus || (workBlocks.length > 0 ? '작업 진행 중…' : '생각 중…')}</span>
              <ElapsedTicker startedAt={message.createdAt} className="tabular-nums opacity-75 empty:hidden" />
            </div>
          )}
        </div>
      ) : (
        /* 2. 완료된 턴: 순정 Antigravity처럼 작업 과정을 깔끔하게 접고 펼침 */
        workBlocks.length > 0 && (
          <div>
            <button
              type="button"
              onClick={() => setWorkExpanded((v) => !v)}
              className="inline-flex items-center gap-1.5 py-1 px-2 -ml-2 rounded-lg text-[12.5px] cursor-pointer transition-colors hover:bg-[var(--surface)] select-none"
              style={{ color: 'var(--muted)' }}
            >
              {workExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span>{workSummaryLabel}</span>
            </button>
            {workExpanded && (
              <div
                className="mt-1.5 pl-3 border-l-2 space-y-2"
                style={{ borderColor: 'var(--border)' }}
              >
                {workBlocks.map((b, i) => renderBlockItem(b, i, false))}
              </div>
            )}
          </div>
        )
      )}

      {/* 3. 최종 응답 마크다운 + 인라인 인터랙티브 `<agent-embed>` 위젯 */}
      {finalTextBlock && (
        renderedFinalSegments.length === 1 && renderedFinalSegments[0].type === 'markdown' ? (
          <div
            className="md-prose break-words"
            onClick={handleProseClick}
            dangerouslySetInnerHTML={{ __html: renderedFinalSegments[0].html }}
          />
        ) : (
          <div className="space-y-1.5 min-w-0">
            {renderedFinalSegments.map((seg, segIdx) =>
              seg.type === 'embed' ? (
                <InlineHtmlEmbed
                  key={`final-embed-${segIdx}-${seg.filePath}`}
                  filePath={seg.filePath}
                  groupId={groupId}
                />
              ) : (
                <div
                  key={`final-md-${segIdx}`}
                  className="md-prose break-words"
                  onClick={handleProseClick}
                  dangerouslySetInnerHTML={{ __html: seg.html }}
                />
              )
            )}
          </div>
        )
      )}

      {/* 3.5. 턴 끝 MCP App / 후행 도구·단계 블록 (응답을 작업 과정 안에 숨기지 않고 아래에 표시) */}
      {trailingBlocks.length > 0 && (
        <div className="space-y-1.5 pt-0.5">
          {trailingBlocks.map((b, i) => renderBlockItem(b, i, Boolean(message.streaming)))}
        </div>
      )}

      {lightbox && (
        <InlineImageLightbox
          src={lightbox.src}
          alt={lightbox.alt}
          localPath={lightbox.localPath}
          onClose={() => setLightbox(null)}
        />
      )}

      {/* 4. 완료된 응답 하단 액션 바 (복사 · 타임스탬프 · 소요 시간) */}
      {copyText && (
        <div
          className="pt-0.5 flex items-center gap-2 text-[11px] select-none opacity-75 group-hover/assistant-turn:opacity-100 transition-opacity"
          style={{ color: 'var(--muted)' }}
        >
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 -ml-1.5 rounded-md hover:bg-[var(--surface)] cursor-pointer"
            title="응답 복사"
          >
            {copied ? <Check size={11} style={{ color: '#22c55e' }} /> : <Copy size={11} />}
            <span>{copied ? '복사됨' : '복사'}</span>
          </button>
          {message.createdAt > 0 && <span>{fmtAgo(message.createdAt)}</span>}
          {elapsed && (
            <span className="tabular-nums opacity-75">· {elapsed}</span>
          )}
        </div>
      )}
    </div>
  );
};

export const QueuedUserBubble: React.FC<{
  prompt: string;
  images?: string[];
  onCancel: () => void;
}> = ({ prompt, images, onCancel }) => (
  <div className="flex justify-end items-center gap-1.5 group/queued-msg">
    <button
      type="button"
      onClick={onCancel}
      className="p-1.5 rounded-lg hover:bg-[var(--surface)] cursor-pointer text-[11px] opacity-55 hover:opacity-100 transition-opacity shrink-0"
      style={{ color: 'var(--muted)' }}
      title="대기 중인 메시지 취소"
      aria-label="대기 중인 메시지 취소"
    >
      ✕
    </button>
    <div
      className="relative max-w-[80%] rounded-[18px] border px-4 py-2.5 leading-relaxed whitespace-pre-wrap break-words overflow-hidden"
      style={{
        fontSize: 'var(--chat-font-size, 14px)',
        background: 'var(--card)',
        borderColor: 'var(--border)',
        color: 'var(--fg)',
        boxShadow: 'var(--shadow-sm)',
      }}
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 animate-pulse"
        style={{ background: 'color-mix(in srgb, var(--fg) 5%, transparent)' }}
      />
      <div className="relative">
        {images && images.length > 0 && (
          <MessageAttachmentGrid images={images} chipBackground="var(--surface)" />
        )}
        {prompt && <div>{prompt}</div>}
        <div className="mt-1 flex items-center gap-1 text-[10.5px]" style={{ color: 'var(--muted)' }}>
          <Loader2 size={9} className="animate-spin" />
          <span>대기 중</span>
        </div>
      </div>
    </div>
  </div>
);

export const UserMessageBubble: React.FC<{ message: ChatMessage }> = ({ message }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard.writeText(message.text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };

  return (
    <div className="flex justify-end items-center gap-1.5 group/user-msg">
      <button
        type="button"
        onClick={handleCopy}
        className="p-1.5 rounded-lg hover:bg-[var(--surface)] cursor-pointer opacity-0 group-hover/user-msg:opacity-80 hover:!opacity-100 transition-opacity shrink-0"
        style={{ color: 'var(--muted)' }}
        title="메시지 복사"
      >
        {copied ? <Check size={12} style={{ color: '#22c55e' }} /> : <Copy size={12} />}
      </button>
      <div
        className="max-w-[80%] rounded-[18px] rounded-br-[6px] px-4 py-2.5 leading-relaxed whitespace-pre-wrap break-words"
        style={{
          fontSize: 'var(--chat-font-size, 14px)',
          background: 'var(--surface)',
          color: 'var(--fg)',
        }}
      >
        {message.images && message.images.length > 0 && (
          <MessageAttachmentGrid images={message.images} chipBackground="var(--card)" />
        )}
        {message.text}
      </div>
    </div>
  );
};
