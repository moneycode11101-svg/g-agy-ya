// Adapted from t3code (MIT), Copyright (c) 2026 T3 Tools Inc. See acpProtocol.ts for license.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

export function profileRoot(appDataDir = 'antigravity-cli') {
  return path.join(os.homedir(), '.gemini', appDataDir);
}

export function managedFile(root: string, ...parts: string[]) {
  try {
    if (parts.some(part => !/^[\w.-]+$/.test(part) || part === '..')) return;
    const file = path.join(fs.realpathSync(root), ...parts);
    if (fs.realpathSync(file) === file && fs.statSync(file).isFile()) return file;
  } catch { /* Not created yet. */ }
}

export function readDatabase<T>(file: string | undefined, read: (db: DatabaseSync) => T) {
  if (!file) return;
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 100');
      return read(db);
    } finally { db.close(); }
  } catch { /* Native DB may be locked or from another CLI version. */ }
}

// A summary can outlive the App conversation DB. Do not hand that orphan to session/resume.
export function appSummaryOnly(sessionId: string) {
  if (conversationFile(sessionId)) return false;
  const hasSummary = (root: string) => readDatabase(managedFile(root, 'conversation_summaries.db'),
    db => db.prepare('SELECT 1 FROM conversation_summaries WHERE conversation_id = ? LIMIT 1').get(sessionId));
  return !!hasSummary(profileRoot('antigravity')) && !hasSummary(profileRoot());
}

export function conversationFile(sessionId: string, root = profileRoot()) {
  if (/^[\w-]+$/.test(sessionId)) return managedFile(root, 'conversations', sessionId + '.db');
}

/** Length-delimited fields only; varints and fixed values are skipped. */
export function protoFields(bytes: Uint8Array): ReadonlyArray<readonly [number, Uint8Array]> {
  const fields: Array<readonly [number, Uint8Array]> = [];
  let offset = 0;
  const varint = () => {
    let value = 0;
    for (let shift = 0; shift < 64; shift += 7) {
      const byte = bytes[offset++];
      if (byte === undefined) throw new Error("Truncated varint");
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    throw new Error("Overlong varint");
  };
  while (offset < bytes.length) {
    const key = varint();
    const wire = key % 8;
    const field = Math.floor(key / 8);
    if (wire === 0) varint();
    else if (wire === 1) offset += 8;
    else if (wire === 5) offset += 4;
    else if (wire === 2) {
      const length = varint();
      if (offset + length > bytes.length) throw new Error("Truncated field");
      fields.push([field, bytes.subarray(offset, offset + length)]);
      offset += length;
    } else throw new Error("Unsupported wire type");
  }
  if (offset > bytes.length) throw new Error("Truncated field");
  return fields;
}

// Field numbers from the runtime's TrajectoryMetadata proto in trajectory_metadata_blob.
const TRAJECTORY_WORKSPACES = 1;
const WORKSPACE_URI = 1;
const TRAJECTORY_SESSION_ID = 6;
const TRAJECTORY_WORKSPACE_URIS = 7;
const MAX_METADATA_BLOB_BYTES = 1024 * 1024;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function decodeTrajectoryOwnership(blob: Uint8Array):
  | {
      readonly sessionId: string | undefined;
      readonly workspaceUris: ReadonlyArray<string>;
    }
  | undefined {
  try {
    let sessionId: string | undefined;
    const workspaceUris: Array<string> = [];
    for (const [field, value] of protoFields(blob)) {
      if (field === TRAJECTORY_SESSION_ID && sessionId === undefined) {
        const decoded = utf8Decoder.decode(value).trim();
        if (decoded.length > 0) sessionId = decoded;
      } else if (field === TRAJECTORY_WORKSPACES) {
        for (const [nestedField, nestedValue] of protoFields(value)) {
          if (nestedField !== WORKSPACE_URI) continue;
          const uri = utf8Decoder.decode(nestedValue).trim();
          if (uri.length > 0) workspaceUris.push(uri);
        }
      } else if (field === TRAJECTORY_WORKSPACE_URIS) {
        const uri = utf8Decoder.decode(value).trim();
        if (uri.length > 0) workspaceUris.push(uri);
      }
    }
    return { sessionId, workspaceUris };
  } catch {
    return undefined;
  }
}


function pathKey(file: string) {
  try { file = fs.realpathSync(file); } catch { file = path.resolve(file); }
  return process.platform === 'win32' ? file.toLowerCase() : file;
}

export function antigravitySessionBelongsToOtherWorkspace({sessionId, cwd, profileDirectory}: {
  sessionId: string; cwd: string; profileDirectory?: string;
}) {
  return readDatabase(conversationFile(sessionId, profileDirectory), db => {
    const rows = db.prepare('SELECT data FROM trajectory_metadata_blob WHERE length(data) <= ? LIMIT 2').all(MAX_METADATA_BLOB_BYTES);
    if (rows.length !== 1 || !(rows[0].data instanceof Uint8Array)) return false;
    const info = decodeTrajectoryOwnership(rows[0].data);
    if (!info?.workspaceUris.length || (info.sessionId && info.sessionId !== sessionId)) return false;
    const key = pathKey(cwd);
    return info.workspaceUris.map(uri => fileURLToPath(uri)).every(file => pathKey(file) !== key);
  }) ?? false;
}
