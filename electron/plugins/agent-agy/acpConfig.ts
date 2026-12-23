// Adapted from t3code (MIT), Copyright (c) 2026 T3 Tools Inc. See acpProtocol.ts for license.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { profileRoot } from './sessionFiles';

export type ModeState = {availableModes?: {id: string}[]};
export function antigravitySessionMode(id: string, modes?: ModeState) {
  if (id === 'auto' && !modes?.availableModes?.some(m => m.id === id)) return 'default';
  return id === 'yolo' || id === 'auto_edit' ? 'default' : id;
}

type Choice = {value: string; name?: string};
export type ConfigOption = {id: string; category?: string; type: string; currentValue?: string;
  options?: (Choice | {options: Choice[]})[]};

export function configChoices(option?: ConfigOption): Choice[] {
  if (option?.type !== 'select' || !Array.isArray(option.options)) return [];
  return option.options.flatMap(entry => entry && 'value' in entry ? [entry] : entry?.options ?? [])
    .filter(o => typeof o?.value === 'string');
}

export function antigravityModelOptions(options: ConfigOption[]) {
  return configChoices(options.find(o => o?.id === 'model'));
}
export function antigravityThinkingConfig(options: ConfigOption[]) {
  return options.find(o => o?.category === 'thought_level' && o.type === 'select');
}

export function antigravitySessionMeta(append: string | undefined, eager: string[], supportsEager: boolean) {
  const antigravity = {
    ...(append?.trim() ? {systemPrompt: {append}} : {}),
    ...(supportsEager && eager.length ? {eagerMcpServers: eager} : {}),
  };
  return Object.keys(antigravity).length ? {antigravity} : undefined;
}

export function antigravityAuthMethodId(id: string, methods?: {id: string}[]) {
  return id === 'oauth-business' && methods && !methods.some(m => m.id === id) ? 'oauth-personal' : id;
}

export const acceptsUnadvertisedHttpMcp = true;

function json(file: string) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch { return undefined; }
}

export function readAntigravityProfileMcpNames(dir = path.join(profileRoot(), '..', 'config')) {
  const names = new Set<string>();
  function add(folder: string, prefix = '') {
    const servers = json(path.join(folder, 'mcp_config.json'))?.mcpServers;
    for (const k of Object.keys(servers ?? {})) if (servers[k]?.disabled !== true) names.add(prefix + k);
  }
  add(dir);
  const preferences = json(path.join(dir, 'config.json'))?.plugins;
  try {
    for (const name of fs.readdirSync(path.join(dir, 'plugins'))) {
      const folder = path.join(dir, 'plugins', name);
      const enabled = preferences?.[name]?.enabled;
      if (enabled === false) continue;
      for (const sub of ['.antigravity-plugin', '.gemini-plugin', '']) {
        const manifest = json(path.join(folder, sub, 'plugin.json'));
        if (!manifest) continue;
        if (!manifest.disabled || enabled) add(folder, name + '_');
        break;
      }
    }
  } catch { /* No plugins installed. */ }
  return names;
}

export async function waitForAntigravityProfileMcpServers(names: Set<string>, log: string) {
  if (!names.size) return;
  const signal = AbortSignal.timeout(10_000);
  try {
    const port = Number(/^I.* server\.go:\d+\] Language server listening on random port at (\d+) for HTTP\r?$/m.exec(
      await fs.promises.readFile(log, {encoding:'utf8', signal}))?.[1]);
    if (!(port > 0 && port <= 65535)) return;
    while (!signal.aborted) {
      const res = await fetch('http://127.0.0.1:' + port + '/exa.language_server_pb.LanguageServerService/GetMcpServerStates', {
        method: 'POST', redirect: 'error', signal, body: '{}',
        headers: {'Connect-Protocol-Version': '1', 'Content-Type': 'application/json'},
      });
      if (!res.ok) return;
      const {states} = await res.json() as {states: {spec:{serverName:string};status:string}[]};
      const ready = new Set(states.filter(s => /^MCP_SERVER_STATUS_(READY|ERROR|DISABLED_BY_ADMIN)$/.test(s.status)).map(s => s.spec.serverName));
      if ([...names].every(n => ready.has(n))) return;
      await sleep(250, undefined, {signal});
    }
  } catch { /* Older CLI or unavailable diagnostic endpoint. */ }
}

const media: Record<string,string> = {
  bmp:'image/bmp', png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', webp:'image/webp', gif:'image/gif',
  webm:'audio/webm', mp3:'audio/mpeg', wav:'audio/wav', ogg:'audio/ogg', m4a:'audio/mp4', flac:'audio/flac', aac:'audio/aac',
};
const MIB = 1024 * 1024;
export function buildAntigravityPrompt(prompt: string, attachments: string[] = []) {
  const blocks: Record<string,unknown>[] = [], refs: string[] = [];
  let inline = 0, total = 0;
  for (const file of attachments) {
    const ext = path.extname(file).slice(1).toLowerCase();
    const mimeType = media[ext];
    try {
      const stat = fs.statSync(file);
      const size = stat.size;
      const uri = pathToFileURL(file).href;
      if (stat.isFile() && size && total + size <= 50 * MIB) {
        if (ext === 'pdf') {
          blocks.push({type:'resource_link', uri, name:path.basename(file), mimeType:'application/pdf', size});
        } else if (typeof mimeType === 'string' && inline + size <= 30 * MIB &&
            size <= (mimeType.startsWith('audio') ? 20 : 10) * MIB) {
          const bytes = fs.readFileSync(file);
          if (bytes.length !== size) throw new Error('attachment changed');
          blocks.push({type:mimeType.split('/')[0], mimeType, data:bytes.toString('base64')});
          inline += size;
        } else if (size <= MIB && /^(txt|md|mdx|json|jsonl|tsv|js|mjs|cjs|ts|tsx|jsx|py|go|rs|java|html|css|xml|csv|yaml|yml|toml|sh|log|sql|c|cpp|h|rb|swift|kt|diff|patch)$/.test(ext)) {
          const bytes = fs.readFileSync(file);
          const text = new TextDecoder('utf-8', {fatal:true}).decode(bytes);
          if (bytes.length !== size || text.includes('\0')) throw new Error('not a stable text file');
          blocks.push({type:'resource', resource:{uri, mimeType:'text/plain', text}});
        } else {
          refs.push('[첨부 파일: ' + file + ']');
          continue;
        }
        total += size;
        continue;
      }
    } catch { /* Keep a path reference instead. */ }
    refs.push('[첨부 파일: ' + file + ']');
  }
  const text = [refs.join('\n'), prompt].filter(Boolean).join('\n\n');
  if (text || !blocks.length) blocks.push({type:'text', text:text || '첨부된 이미지를 확인해 주세요.'});
  return blocks;
}
