import type { DeskClientContext, PaneGroupRecord } from '../../kernel/shared/types';

export interface DiffLocation {
  path: string;
  line: number;
  side: 'old' | 'new';
}
export interface DiffComment extends DiffLocation { text: string }

export function parseDiffLines(diff: string) {
  let oldPath = '';
  let newPath = '';
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  return diff.split('\n').map((text) => {
    let location: DiffLocation | null = null;
    if (text.startsWith('diff --git ')) {
      inHunk = false;
      oldPath = newPath = '';
    } else if (!inHunk && text.startsWith('--- a/')) {
      oldPath = text.slice(6).split('\t')[0];
    } else if (!inHunk && text.startsWith('+++ b/')) {
      newPath = text.slice(6).split('\t')[0];
    } else if (text.startsWith('@@ ')) {
      const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
      inHunk = !!header;
      if (header) {
        oldLine = Number(header[1]);
        newLine = Number(header[2]);
      }
    } else if (inHunk && /^[ +\-]/.test(text)) {
      if (text[0] === '-' && oldPath) location = { path: oldPath, line: oldLine, side: 'old' };
      if (text[0] !== '-' && newPath) location = { path: newPath, line: newLine, side: 'new' };
      if (text[0] !== '+') oldLine++;
      if (text[0] !== '-') newLine++;
    }
    return { text, location };
  });
}

export function formatDiffComments(comments: readonly DiffComment[]): string {
  const lines = comments.filter(c => c.text.trim()).map(c =>
    '- ' + c.path + ':' + c.line + ' (' + c.side + ') ' + c.text.trim().replace(/\r?\n/g, '\n  ')
  );
  return lines.length ? ['[Git Diff 리뷰 코멘트]', ...lines].join('\n') : '';
}

/** Resolve at click time. Never fall back to a previously focused chat in another project. */
export function reviewTarget(groups: Record<string, PaneGroupRecord>, source: 'diff' | 'webview',
                             sourceTabId: string, cwd?: string) {
  if (!cwd || !cwd.startsWith('/') || cwd === '/' || cwd.includes('\0')) return null;
  const visible = Object.values(groups).flatMap(group =>
    group.tabs.filter(tab => tab.id === group.activeTabId && tab.state.cwd === cwd));
  if (!visible.some(t => t.id === sourceTabId && t.paneType === source)) return null;
  const chats = visible.filter(t => t.paneType === 'chat');
  return chats.length === 1 ? { sourceTabId, cwd, targetTabId: chats[0].id } : null;
}

export async function attachReview(ctx: DeskClientContext, source: 'diff' | 'webview', text: string,
                                   target: ReturnType<typeof reviewTarget>): Promise<boolean> {
  if (!target) {
    ctx.ui.toast('같은 프로젝트의 채팅을 옆에 하나만 표시한 뒤 첨부하세요.', 'warn');
    return false;
  }
  if (!text.trim() || text.length > 8000) {
    ctx.ui.toast('첨부할 내용을 1~8,000자로 조정해 주세요.', 'warn');
    return false;
  }
  const requestId = crypto.randomUUID();
  const accepted = await new Promise<boolean>((resolve) => {
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      void dispose();
      resolve(ok);
    };
    const dispose = ctx.bus.subscribe<{ requestId: string }>('pane-chat:review-attached', (env) => {
      if (env.source === 'pane-chat' && env.payload?.requestId === requestId) finish(true);
    });
    const timer = setTimeout(() => finish(false), 2500);
    try {
      ctx.bus.publish('pane-chat:attach-review', { source, text, requestId, ...target });
    } catch {
      finish(false);
    }
  });
  ctx.ui.toast(accepted ? '채팅 입력창에 첨부했습니다. 전송 전 확인하세요.' : '첨부 확인이 없습니다. 채팅 입력창을 옆에 열고 확인하세요.', accepted ? 'info' : 'warn');
  return accepted;
}
