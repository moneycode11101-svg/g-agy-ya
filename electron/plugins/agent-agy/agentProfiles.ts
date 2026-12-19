import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgyAgentProfile } from '../../../src/plugins/agent-agy/types';

export const SAFE_AGENT_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/i;

const READ_ONLY_TOOLS = new Set([
  'read_file',
  'list_dir',
  'find_by_name',
  'grep_search',
  'view_file',
  'view_file_outline',
  'view_code_item',
]);

export const DEFAULT_AGY_AGENT_PROFILE: AgyAgentProfile = Object.freeze({
  id: 'default',
  name: '기본',
  description: '순정 AGY · 전체 툴',
  isBuiltin: true,
  isCoordinator: false,
});

export function normalizeAgentProfileId(raw?: string | null): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed || trimmed.toLowerCase() === 'default') return 'default';
  if (!SAFE_AGENT_NAME_RE.test(trimmed)) return 'default';
  return trimmed;
}

export function resolveGeminiAgentsDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir()
): string {
  const customRoot = env.AGY_GEMINI_DIR?.trim();
  if (customRoot) {
    const directAgents = path.join(customRoot, 'agents');
    if (fs.existsSync(directAgents)) return directAgents;
    return path.join(customRoot, 'config', 'agents');
  }
  return path.join(homeDir, '.gemini', 'config', 'agents');
}

function unquoteYamlValue(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseBool(raw: string): boolean | undefined {
  const lower = raw.trim().toLowerCase();
  if (lower === 'true') return true;
  if (lower === 'false') return false;
  return undefined;
}

function parseInlineArray(raw: string): string[] {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) return [];
  return inner
    .split(',')
    .map((item) => unquoteYamlValue(item))
    .filter(Boolean);
}

/**
 * Lightweight, dependency-free YAML frontmatter parser for `~/.gemini/config/agents/*.md`.
 * Rejects unsafe agent IDs and profiles explicitly marked `mainAgent: false`.
 */
export function parseAgentProfileMarkdown(
  raw: string,
  fallbackId: string,
  sourcePath?: string
): AgyAgentProfile | null {
  if (!SAFE_AGENT_NAME_RE.test(fallbackId) || fallbackId.toLowerCase() === 'default') {
    return null;
  }

  let body = raw;
  const frontmatter = new Map<string, string>();
  let tools: string[] = [];

  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (fmMatch) {
    body = raw.slice(fmMatch[0].length);
    const lines = fmMatch[1].split(/\r?\n/);
    let currentListKey: string | null = null;
    for (const line of lines) {
      if (!line.trim() || line.trim().startsWith('#')) continue;
      const listMatch = line.match(/^\s+-\s+(.*)$/);
      if (listMatch && currentListKey === 'tools') {
        const toolName = unquoteYamlValue(listMatch[1]);
        if (toolName) tools.push(toolName);
        continue;
      }
      currentListKey = null;
      const kvMatch = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      if (!kvMatch) continue;
      const key = kvMatch[1];
      const val = kvMatch[2].trim();
      if (key === 'tools') {
        if (val.startsWith('[') && val.endsWith(']')) {
          tools = parseInlineArray(val);
        } else if (!val) {
          currentListKey = 'tools';
        } else {
          tools = [unquoteYamlValue(val)].filter(Boolean);
        }
        continue;
      }
      frontmatter.set(key, unquoteYamlValue(val));
    }
  }

  const rawName = frontmatter.get('name')?.trim();
  const id = rawName && SAFE_AGENT_NAME_RE.test(rawName) ? rawName : fallbackId;
  if (id.toLowerCase() === 'default') return null;

  const mainAgentVal = frontmatter.has('mainAgent') ? parseBool(frontmatter.get('mainAgent')!) : undefined;
  if (mainAgentVal === false) return null;

  const subagentVal = frontmatter.has('subagent') ? parseBool(frontmatter.get('subagent')!) : undefined;
  if (subagentVal === true) return null;

  const excludeDefaultComponents = frontmatter.has('excludeDefaultComponents')
    ? parseBool(frontmatter.get('excludeDefaultComponents')!)
    : undefined;
  const commandExecutionPolicy = frontmatter.get('commandExecutionPolicy')?.trim() || undefined;
  const description =
    frontmatter.get('description')?.trim() ||
    (tools.length > 0 ? `커스텀 AGY 프로필 · ${tools.length}툴` : '커스텀 AGY 프로필');

  const isReadOnlyTools = tools.length > 0 && tools.every((t) => READ_ONLY_TOOLS.has(t));
  const isCoordinator =
    id.toLowerCase() === 'coordinator' ||
    (commandExecutionPolicy?.toLowerCase() === 'off' && isReadOnlyTools);

  const trimmedBody = body.trim();
  const bodyPreview = trimmedBody ? trimmedBody.slice(0, 2400) : undefined;

  return {
    id,
    name: id,
    description,
    isCoordinator,
    ...(commandExecutionPolicy ? { commandExecutionPolicy } : {}),
    ...(excludeDefaultComponents !== undefined ? { excludeDefaultComponents } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(sourcePath ? { sourcePath } : {}),
    ...(bodyPreview ? { bodyPreview } : {}),
  };
}

export function listAgyAgentProfiles(opts?: { agentsDir?: string }): AgyAgentProfile[] {
  const dir = opts?.agentsDir ?? resolveGeminiAgentsDir();
  const discovered: AgyAgentProfile[] = [];
  const seen = new Set<string>(['default']);

  try {
    if (fs.existsSync(dir)) {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() && !entry.isSymbolicLink()) continue;
        if (!entry.name.toLowerCase().endsWith('.md')) continue;
        const stem = entry.name.slice(0, -3);
        if (!SAFE_AGENT_NAME_RE.test(stem)) continue;
        const fullPath = path.join(dir, entry.name);
        try {
          const stat = fs.statSync(fullPath);
          if (!stat.isFile()) continue;
          const raw = fs.readFileSync(fullPath, 'utf8');
          const parsed = parseAgentProfileMarkdown(raw, stem, fullPath);
          if (parsed && !seen.has(parsed.id)) {
            seen.add(parsed.id);
            discovered.push(parsed);
          }
        } catch {
          // skip unreadable profile file
        }
      }
    }
  } catch {
    // missing or unreadable agents dir — return builtin default only
  }

  discovered.sort((a, b) => {
    // Prioritize lean then coordinator, then alphabetical
    const rank = (p: AgyAgentProfile) => {
      const lower = p.id.toLowerCase();
      if (lower === 'lean') return 0;
      if (lower === 'coordinator' || p.isCoordinator) return 1;
      return 2;
    };
    const diff = rank(a) - rank(b);
    return diff !== 0 ? diff : a.id.localeCompare(b.id);
  });

  return [DEFAULT_AGY_AGENT_PROFILE, ...discovered];
}

export function buildAgyDaemonKey(sandbox: boolean, agentProfile?: string | null): string {
  const modePrefix = sandbox ? 'sandbox' : 'default';
  const agentId = normalizeAgentProfileId(agentProfile);
  return `${modePrefix}:${agentId}`;
}

export function parseAgyDaemonKey(key: string): { sandbox: boolean; agentId: string } {
  const colonIdx = key.indexOf(':');
  if (colonIdx === -1) {
    return { sandbox: key === 'sandbox', agentId: 'default' };
  }
  const modePart = key.slice(0, colonIdx);
  const agentPart = key.slice(colonIdx + 1);
  return {
    sandbox: modePart === 'sandbox',
    agentId: normalizeAgentProfileId(agentPart),
  };
}

export function buildAgyAcpArgs(key: string, allowedProfileIds?: ReadonlySet<string>): string[] {
  const { sandbox, agentId } = parseAgyDaemonKey(key);
  const args = ['acp', '--stdio'];
  if (sandbox) {
    args.push('--sandbox');
  }
  if (agentId !== 'default') {
    if (!SAFE_AGENT_NAME_RE.test(agentId)) {
      throw new Error(`유효하지 않은 AGY 에이전트 프로필 이름입니다: ${agentId}`);
    }
    if (allowedProfileIds && !allowedProfileIds.has(agentId)) {
      throw new Error(`등록되지 않은 AGY 에이전트 프로필입니다: ${agentId}`);
    }
    args.push('--agent', agentId);
  }
  return args;
}
