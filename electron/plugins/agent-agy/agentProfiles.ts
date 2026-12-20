import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgyAgentDeleteResult,
  AgyAgentProfile,
  AgyAgentSaveRequest,
  AgyAgentSaveResult,
} from '../../../src/plugins/agent-agy/types';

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
  const fullBody = trimmedBody ? trimmedBody.slice(0, 32_000) : undefined;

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
    ...(fullBody ? { body: fullBody } : {}),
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

function yamlSingleLine(value: string): string {
  const clean = value.replace(/[\r\n]+/g, ' ').trim();
  return JSON.stringify(clean);
}

export function saveAgyAgentProfile(
  req: AgyAgentSaveRequest,
  opts?: { agentsDir?: string }
): AgyAgentSaveResult {
  const rawId = typeof req?.id === 'string' ? req.id.trim() : '';
  if (!rawId || rawId.toLowerCase() === 'default' || !SAFE_AGENT_NAME_RE.test(rawId)) {
    return {
      ok: false,
      error: '에이전트 ID는 영문·숫자로 시작하고 영문·숫자·-·_만 사용할 수 있습니다 (default 제외).',
    };
  }
  const dir = opts?.agentsDir ?? resolveGeminiAgentsDir();
  const targetPath = path.join(dir, `${rawId}.md`);
  const description = typeof req.description === 'string' ? req.description.trim() : '';
  const body = typeof req.body === 'string' ? req.body.trim() : '';
  const policy =
    typeof req.commandExecutionPolicy === 'string' && req.commandExecutionPolicy.trim()
      ? req.commandExecutionPolicy.trim()
      : undefined;
  const tools = Array.isArray(req.tools)
    ? req.tools.map((t) => String(t).trim()).filter((t) => SAFE_AGENT_NAME_RE.test(t))
    : [];

  const fmLines: string[] = ['---', `name: ${rawId}`];
  if (description) fmLines.push(`description: ${yamlSingleLine(description)}`);
  if (req.excludeDefaultComponents !== undefined) {
    fmLines.push(`excludeDefaultComponents: ${req.excludeDefaultComponents ? 'true' : 'false'}`);
  }
  fmLines.push('mainAgent: true');
  if (policy) fmLines.push(`commandExecutionPolicy: ${yamlSingleLine(policy)}`);
  if (tools.length > 0) {
    fmLines.push('tools:');
    for (const tool of tools) {
      fmLines.push(`  - ${tool}`);
    }
  }
  fmLines.push('---', '');
  const content = fmLines.join('\n') + (body ? `${body}\n` : '');

  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(targetPath, content, 'utf8');
    const parsed = parseAgentProfileMarkdown(content, rawId, targetPath);
    if (!parsed) {
      return { ok: false, error: '저장한 에이전트 프로필을 파싱하지 못했습니다.' };
    }
    return { ok: true, profile: parsed };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function deleteAgyAgentProfile(
  rawId: string,
  opts?: { agentsDir?: string }
): AgyAgentDeleteResult {
  const id = typeof rawId === 'string' ? rawId.trim() : '';
  if (!id || id.toLowerCase() === 'default' || !SAFE_AGENT_NAME_RE.test(id)) {
    return { ok: false, error: '삭제할 수 없는 에이전트 ID입니다.' };
  }
  const dir = opts?.agentsDir ?? resolveGeminiAgentsDir();
  const targetPath = path.join(dir, `${id}.md`);
  try {
    if (fs.existsSync(targetPath)) {
      fs.unlinkSync(targetPath);
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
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

export function ensureCoordinatorAgentProfile(opts?: { agentsDir?: string }): {
  created: boolean;
  path: string;
} {
  const dir = opts?.agentsDir ?? resolveGeminiAgentsDir();
  const target = path.join(dir, 'coordinator.md');
  // ACP exposes MCP automatically; call_mcp_tool is not a registered profile component.
  const content = `---
name: coordinator
description: 멀티에이전트 작업 분해·위임·검수 전담 코디네이터 (ACP용)
excludeDefaultComponents: true
mainAgent: true
subagent: false
commandExecutionPolicy: off
tools:
  - read_file
---
`;
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.writeFileSync(target, content, { flag: 'wx' });
    return { created: true, path: target };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    return { created: false, path: target };
  }
}
