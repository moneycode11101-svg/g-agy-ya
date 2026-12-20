import fs from 'node:fs';
import { PiPrompt } from './prompt';
import { stripInjectedSystemMessages } from '../../../src/shared/agentProtocol';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { ChatProfile } from '../../../src/shared/chatProfiles';
import type { ChatMessage, SessionSummary } from '../../../src/shared/types';
import { PiUsage } from './usage';
import { privateDirectory, requireRegularFile, type PiAccounts } from './accounts';

const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const conversation = new RegExp('^pi1:([a-f0-9]{24}):(' + uuid + ')$');
const filePattern = new RegExp('^[0-9TZ-]+_(' + uuid + ')\\.jsonl$');

export function parsePiSession(value: string) {
  const match = conversation.exec(value);
  if (!match) throw new Error('Pi 대화 식별자가 올바르지 않습니다.');
  return { profileId: match[1], id: match[2] };
}

export function sessionsDir(profile: ChatProfile) {
  return privateDirectory(path.join(privateDirectory(profile.homePath), 'sessions'));
}

function entries(profile: ChatProfile) {
  if (!fs.existsSync(profile.homePath)) return [];
  const dir = sessionsDir(profile);
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(file => {
    const match = file.isFile() && filePattern.exec(file.name);
    if (!match) return [];
    const fullPath = path.join(dir, file.name);
    const stat = fs.lstatSync(fullPath, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1) return [];
    return [{ file: fullPath, id: match[1], modified: stat.mtimeMs, profile }];
  });
}

export function conversationFile(profile: ChatProfile, id: string) {
  const matches = entries(profile).filter(item => item.id === id);
  if (matches.length !== 1) throw new Error('원래 Pi 대화 기록을 찾을 수 없습니다.');
  return requireRegularFile(matches[0].file);
}

type Entry = ReturnType<typeof entries>[number];

async function transcript(entry: Entry, preview: boolean) {
  const { id, profile, file, modified } = entry;
  const messages: ChatMessage[] = [];
  let prompt = new PiPrompt();
  let lastPrompt = '';
  let checkText: string | null = null;
  const summary: SessionSummary = {
    adapterId: 'agent-pi', conversationId: 'pi1:' + profile.id + ':' + id,
    source: 'app', title: '[' + profile.label + '] ', projectId: '', projectLabel: '',
    updatedAt: Math.round(modified), currentContext: 0, model: '',
  };
  const usage = new PiUsage(summary.conversationId);
  const stream = fs.createReadStream(requireRegularFile(file), { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line) continue;
      const row = JSON.parse(line);
      if (!summary.cwd) {
        if (row.type !== 'session' || row.id !== id || typeof row.cwd !== 'string' || !path.isAbsolute(row.cwd)) {
          throw new Error('Pi 기록의 작업 폴더나 대화 ID가 일치하지 않습니다.');
        }
        summary.cwd = summary.projectId = row.cwd;
        summary.projectLabel = path.basename(row.cwd);
      }
      if (!preview) usage.record(row);
      if (!preview && row.type === 'custom' && row.customType === 'desk.pi.check') {
        checkText = typeof row.data?.text === 'string' && row.data.text ? row.data.text : null;
        prompt.apply({ role: 'system', sections: { pi_check: checkText } });
      }
      if (row.type === 'model_change') summary.model = row.modelId;
      if (!preview && row.type === 'compaction' && row.systemMessage) {
        prompt = new PiPrompt();
        prompt.apply(row.systemMessage);
        if (checkText) prompt.apply({ role: 'system', sections: { pi_check: checkText } });
      }
      if (row.type !== 'message') continue;
      if (!preview && row.message.role === 'system') prompt.apply(row.message);
      const { role, content, timestamp } = row.message;
      if (role !== 'user' && role !== 'assistant') continue;
      const raw = typeof content === 'string' ? content :
        content.filter((part: { type: string }) => part.type === 'text').map((part: { text: string }) => part.text).join('\n');
      const text = role === 'user' ? stripInjectedSystemMessages(raw) : raw;
      if (!preview && role === 'assistant' && text) lastPrompt = prompt.render();
      if (text || role === 'user') messages.push({ id: row.id, role, text, createdAt: timestamp || Date.parse(row.timestamp) });
      if (preview && role === 'user') break;
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  if (!summary.cwd) throw new Error('Pi 대화 파일이 비어 있습니다.');
  summary.title += messages.find(message => message.role === 'user')?.text.slice(0, 80) || 'Pi';
  const last = messages.at(-1);
  if (last?.role === 'assistant' && lastPrompt) last.turnContext = { systemPrompt: lastPrompt, append: '', servers: [] };
  return { messages, summary, metrics: usage.metrics ?? null };
}

export async function listPiSessions(accounts: PiAccounts, limit: number) {
  const recent = accounts.list().flatMap(profile => {
    try { return entries(profile); } catch { return []; }
  }).sort((a, b) => b.modified - a.modified).slice(0, Math.max(0, Math.min(limit, 100)));
  const result: SessionSummary[] = [];
  for (const entry of recent) {
    try { result.push((await transcript(entry, true)).summary); } catch {}
  }
  return result;
}

export async function loadPiSession(accounts: PiAccounts, conversationId: string) {
  const { id, profileId } = parsePiSession(conversationId);
  const profile = accounts.profile(profileId);
  const file = conversationFile(profile, id);
  const { messages, metrics } = await transcript({ file, profile, id, modified: 0 }, false);
  return { messages, metrics };
}
