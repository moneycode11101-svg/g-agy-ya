import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validProfileName, type ChatProfile } from '../../../src/shared/chatProfiles';

export interface Encryption {
  isEncryptionAvailable(): boolean;
  getSelectedStorageBackend?(): string;
  encryptString(text: string): Buffer;
  decryptString(data: Buffer): string;
}

export interface Subscription {
  type: 'oauth';
  accountId: string;
  expires: number;
  access: string;
  refresh: string;
}

export function privateDirectory(dir: string) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('연결된 Pi 경로는 사용할 수 없습니다.');
  return fs.realpathSync(dir);
}

export function requireRegularFile(file: string) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Pi 파일 경로를 확인해 주세요.');
  return file;
}

function accountKeys(root: string, credential: Subscription) {
  if (credential?.type !== 'oauth' || !Number.isFinite(credential.expires) ||
      ![credential.accountId, credential.refresh, credential.access].every(s => typeof s === 'string' && s.trim())) {
    throw new Error('ChatGPT 구독 로그인을 확인해 주세요.');
  }
  // The first key is for new accounts. Migrated vaults and sessions retain the old key.
  const legacy = path.join(os.homedir(), '.gemini', 'antigravity', 'plugin-data', 'agent-pi');
  const roots = new Set([root, legacy]);
  try { roots.add(fs.realpathSync(legacy)); } catch { /* migration may have removed the old directory */ }
  return [...roots].map(dir =>
    createHash('sha256').update(JSON.stringify([dir, credential.accountId])).digest('hex').slice(0, 24));
}

export class PiAccounts {
  keychain: boolean | null = null;
  constructor(readonly root: string, private readonly storage: Encryption) {}

  available() {
    try {
      this.keychain = this.storage.isEncryptionAvailable() &&
        (process.platform !== 'linux' || this.storage.getSelectedStorageBackend?.() !== 'basic_text');
    } catch {
      this.keychain = false;
    }
    return this.keychain;
  }

  list(): ChatProfile[] {
    if (!fs.existsSync(this.root)) return [];
    const root = privateDirectory(this.root);
    return fs.readdirSync(root, { withFileTypes: true }).flatMap(file => {
      const match = /^([A-Za-z0-9_-]{1,32})\.([a-f0-9]{24})\.vault$/.exec(file.name);
      if (!file.isFile() || !match || !validProfileName(match[1])) return [];
      const [, label, id] = match;
      return [{ label, id, homePath: path.join(root, id), email: null, planTier: 'ChatGPT', managed: true }];
    });
  }

  profile(id: string) {
    const matches = this.list().filter(item => item.id === id);
    if (matches.length !== 1) throw new Error('이 대화에 연결된 Pi 계정을 찾을 수 없습니다.');
    return matches[0];
  }

  validateLogin(label: string, existing?: string) {
    if (!this.available()) throw new Error('키체인을 사용할 수 없습니다. 잠금을 해제해 주세요.');
    if (!validProfileName(label)) throw new Error('프로필 이름을 확인해 주세요.');
    if (existing !== undefined && this.profile(existing).label !== label) throw new Error('다른 Pi 프로필입니다.');
    if (this.list().some(p => p.label.toLowerCase() === label.toLowerCase() && p.id !== existing)) {
      throw new Error('이미 있는 Pi 프로필입니다.');
    }
  }

  read(id: string) {
    if (!this.available()) throw new Error('키체인 잠금을 해제해 주세요.');
    const profile = this.profile(id);
    const root = path.dirname(profile.homePath);
    const file = requireRegularFile(path.join(root, profile.label + '.' + id + '.vault'));
    try {
      const data: { label: string; credential: Subscription } = JSON.parse(this.storage.decryptString(fs.readFileSync(file)));
      if (data.label === profile.label && accountKeys(root, data.credential).includes(id)) return data.credential;
    } catch {}
    throw new Error('이 Pi 프로필의 키체인이나 로그인 정보가 변경되었습니다.');
  }

  save(label: string, credential: Subscription, existing?: string) {
    this.validateLogin(label, existing);
    const root = privateDirectory(this.root);
    const keys = accountKeys(root, credential);
    const id = existing ?? keys[0];
    if (existing !== undefined && !keys.includes(existing)) throw new Error('원래 계정으로 로그인해 주세요. 기존 연결을 유지합니다.');
    if (existing === undefined && this.list().some(p => keys.includes(p.id))) {
      throw new Error('이미 다른 이름으로 연결한 ChatGPT 계정입니다.');
    }
    const file = path.join(root, label + '.' + id + '.vault');
    const ciphertext = this.storage.encryptString(JSON.stringify({ label, credential }));
    if (existing === undefined) {
      fs.writeFileSync(file, ciphertext, { flag: 'wx', mode: 0o600 });
    } else {
      requireRegularFile(file);
      const tmp = path.join(root, randomUUID() + '.tmp');
      fs.writeFileSync(tmp, ciphertext, { flag: 'wx', mode: 0o600 });
      try { fs.renameSync(tmp, file); } finally { fs.rmSync(tmp, { force: true }); }
    }
    return id;
  }
}
