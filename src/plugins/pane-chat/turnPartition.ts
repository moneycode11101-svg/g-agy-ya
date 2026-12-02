import type { ChatBlock, ToolCallItem } from '../../shared/types';

export interface PartitionedAssistantTurn {
  readonly workBlocks: ChatBlock[];
  readonly finalTextBlock: Extract<ChatBlock, { type: 'text' }> | null;
  readonly trailingBlocks: ChatBlock[];
}

/**
 * Recognizes MCP App / UI panel display tool calls that can appear at the end of a turn
 * alongside the assistant's final text reply (e.g., `call_mcp_tool`, `mcp_*`, `mcp__*`, `open_*`).
 */
export function isMcpAppTool(tool: ToolCallItem): boolean {
  const name = (tool.name || '').trim().toLowerCase();
  const kind = (tool.kind || '').trim().toLowerCase();
  const title = (tool.title || '').trim().toLowerCase();
  if (kind === 'mcp_app' || kind === 'mcp-app' || kind === 'ui_app') return true;
  if (
    name === 'call_mcp_tool' ||
    name.startsWith('mcp_') ||
    name.startsWith('mcp__') ||
    name.startsWith('open_')
  ) {
    return true;
  }
  if (title.includes('mcp app') || title.includes('mcp tool') || title.includes('token band')) {
    return true;
  }
  return false;
}

/**
 * Partitions an assistant turn's blocks into:
 * - `workBlocks`: intermediate thinking/tool/progress steps collapsed under "작업 과정" once done
 * - `finalTextBlock`: the assistant's visible final text response
 * - `trailingBlocks`: trailing MCP App / UI tools (or steps/plan) emitted after `finalTextBlock`
 *
 * Guarantees the agent's reply is NEVER trapped inside the collapsed "작업 과정" section
 * when an MCP App (or trailing tool) appears at the end of the same turn.
 */
export function partitionAssistantTurnBlocks(
  blocks: readonly ChatBlock[],
  isStreaming: boolean
): PartitionedAssistantTurn {
  let lastTextIdx = -1;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.type === 'text' && b.text.trim()) {
      lastTextIdx = i;
      break;
    }
  }

  if (lastTextIdx < 0) {
    return {
      workBlocks: [...blocks],
      finalTextBlock: null,
      trailingBlocks: [],
    };
  }

  const after = blocks.slice(lastTextIdx + 1);
  if (after.length === 0) {
    return {
      workBlocks: blocks.slice(0, lastTextIdx),
      finalTextBlock: blocks[lastTextIdx] as Extract<ChatBlock, { type: 'text' }>,
      trailingBlocks: [],
    };
  }

  const hasNonMcpWorkAfter = after.some((b) => {
    if (b.type === 'thinking') return true;
    if (b.type === 'tool') return !isMcpAppTool(b.tool);
    return false;
  });

  // While actively streaming non-MCP follow-up tools/thinking, keep prior text inside work timeline.
  if (isStreaming && hasNonMcpWorkAfter) {
    return {
      workBlocks: [...blocks],
      finalTextBlock: null,
      trailingBlocks: [],
    };
  }

  // When the turn is complete (or only MCP App / steps / plan follow the final reply),
  // ALWAYS keep `finalTextBlock` visible outside the collapsed "작업 과정" section.
  const trailingMcpOrUi: ChatBlock[] = [];
  const trailingRegularWork: ChatBlock[] = [];
  for (const b of after) {
    if (b.type === 'steps' || b.type === 'plan' || (b.type === 'tool' && isMcpAppTool(b.tool))) {
      trailingMcpOrUi.push(b);
    } else {
      trailingRegularWork.push(b);
    }
  }

  return {
    workBlocks: [...blocks.slice(0, lastTextIdx), ...trailingRegularWork],
    finalTextBlock: blocks[lastTextIdx] as Extract<ChatBlock, { type: 'text' }>,
    trailingBlocks: trailingMcpOrUi,
  };
}
