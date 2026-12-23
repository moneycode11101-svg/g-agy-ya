// Adapted from t3code (MIT), Copyright (c) 2026 T3 Tools Inc. See acpProtocol.ts for license.
import { conversationFile, managedFile, profileRoot, protoFields, readDatabase } from './sessionFiles';

const STEP_METADATA = 5;
const METADATA_TOOL_CALL = 4;
const STEP_INVOKE_SUBAGENT = 143;
const INVOKE_SPECS = 9;
const INVOKE_RESULTS = 10;
interface AntigravityChildLaunch {
  readonly role: string;
  readonly prompt: string;
}

function decodeSwarmAddInput(input: unknown) {
  const raw = input as Record<string, unknown> | null;
  if (typeof raw?.action !== 'string') return;
  const str = (v: unknown) => typeof v === 'string' ? v : undefined;
  return { action: raw.action, name: str(raw.name), role: str(raw.role), brief: str(raw.brief),
    n: typeof raw.n === 'number' ? raw.n : 0,
    tasks: Array.isArray(raw.tasks) ? raw.tasks.slice(0, 64).map(t => str(t) || '') : [] };
}
// The tool input is untrusted; a huge `n` must not allocate a launch per requested worker.
const MAX_SWARM_ADD_LAUNCHES = 64;

function swarmAddLaunches(input: unknown): ReadonlyArray<AntigravityChildLaunch> | undefined {
  const decoded = decodeSwarmAddInput(input);
  if (decoded === undefined || decoded.action.trim().toLowerCase() !== "add") return undefined;
  const baseName = decoded.name?.trim().replace(/^@/, "") ?? "";
  const brief = decoded.brief?.trim() ?? "";
  const tasks = decoded.tasks ?? [];
  const requestedCount =
    decoded.n !== undefined && Number.isFinite(decoded.n) ? Math.trunc(decoded.n) : 0;
  const count = Math.min(Math.max(tasks.length, requestedCount, 1), MAX_SWARM_ADD_LAUNCHES);
  const roleSuffix =
    decoded.role !== undefined && decoded.role.trim().length > 0 && decoded.role !== "worker"
      ? ` (${decoded.role.trim()})`
      : "";

  if (count === 1) {
    const task = tasks[0]?.trim() ?? "";
    const prompt = brief.length > 0 && task.length > 0 ? `${brief}\n\n${task}` : brief || task;
    return [
      {
        role: baseName.length > 0 ? `@${baseName}${roleSuffix}` : `Swarm worker${roleSuffix}`,
        prompt,
      },
    ];
  }

  return Array.from({ length: count }, (_, index) => {
    const task = tasks[index]?.trim() ?? "";
    const prompt = brief.length > 0 && task.length > 0 ? `${brief}\n\n${task}` : task || brief;
    const role =
      baseName.length > 0
        ? `@${baseName}-${index + 1}${roleSuffix}`
        : `Swarm worker ${index + 1}${roleSuffix}`;
    return { role, prompt };
  });
}

/** `invoke_subagent` or native `swarm` (`action: "add"`) arguments. */
export function antigravitySubagentLaunches(
  input: unknown,
): ReadonlyArray<AntigravityChildLaunch> | undefined {

  const raw = input as Record<string, unknown> | null;
  const entries = Array.isArray(raw?.Subagents) ? raw.Subagents : [raw];
  if (entries.length && entries.every(e => typeof e?.Role === 'string' && typeof e.Prompt === 'string')) {
    return entries.slice(0, 64).map(e => ({role:e.Role, prompt:e.Prompt}));
  }
  return swarmAddLaunches(input);
}

/** Batch title and prompt; reads match permission-prompt tool call ids against this exact text. */
export function describeAntigravitySubagentLaunches(
  launches: ReadonlyArray<AntigravityChildLaunch>,
) {
  const [only] = launches;
  return launches.length === 1 && only !== undefined
    ? { title: only.role, prompt: only.prompt }
    : {
        title: launches.map((launch) => launch.role).join(", "),
        prompt: launches.map((launch) => `${launch.role}\n${launch.prompt}`).join("\n\n"),
      };
}

// Keep a leading byte order mark: T3 stores launch text with it.
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const messages = (bytes: Uint8Array, field: number) =>
  protoFields(bytes).flatMap(([number, value]) => (number === field ? [value] : []));
const message = (bytes: Uint8Array | undefined, field: number) =>
  bytes === undefined ? undefined : messages(bytes, field)[0];
const text = (bytes: Uint8Array | undefined, field: number) => {
  const value = message(bytes, field);
  return value === undefined ? undefined : textDecoder.decode(value);
};

interface InvokeRecord {
  readonly toolCallId: string | undefined;
  readonly launches: ReadonlyArray<AntigravityChildLaunch>;
  readonly children: ReadonlyArray<{
    readonly conversationId: string;
    readonly logUri?: string | undefined;
  }>;
}

const NATIVE_ID = /^[A-Za-z0-9-]{1,64}$/;

/** Undefined for steps this reader cannot decode, so they never count as proof. */
const safely =
  <A>(decode: (payload: Uint8Array) => A) =>
  (payload: Uint8Array): A | undefined => {
    try {
      return decode(payload);
    } catch {
      return undefined;
    }
  };

const decodeInvokeRecord = safely((payload): InvokeRecord | undefined => {
  const invoke = message(payload, STEP_INVOKE_SUBAGENT);
  if (invoke === undefined) return undefined;
  const children = messages(invoke, INVOKE_RESULTS).map((result) => ({
    conversationId: text(result, 1) ?? "",
    logUri: text(result, 2) ?? "",
  }));
  if (!children.every((child) => NATIVE_ID.test(child.conversationId))) return undefined;
  return {
    toolCallId: text(message(message(payload, STEP_METADATA), METADATA_TOOL_CALL), 1),
    launches: messages(invoke, INVOKE_SPECS).map((spec) => ({
      role: text(spec, 2) ?? "",
      prompt: text(spec, 3) ?? "",
    })),
    children,
  };
});

// Only report workers for the observed parent call; older invoke rows belong to earlier turns.
export function readAntigravityChildrenAtWork(sessionId: string, toolId: string, root = profileRoot()) {
  return readDatabase(conversationFile(sessionId, root), db => {
    const rows = db.prepare('SELECT step_payload FROM steps WHERE step_type = 127 AND length(step_payload) <= 1048576 ORDER BY idx DESC LIMIT 8');
    for (const row of rows.iterate()) {
      if (!(row.step_payload instanceof Uint8Array)) continue;
      const invoke = decodeInvokeRecord(row.step_payload);
      if (invoke?.toolCallId === toolId) return invoke.children.slice(0,16).map((child,i) => ({
        sessionId: child.conversationId, role: invoke.launches[i]?.role,
        status: readDatabase(conversationFile(child.conversationId, root), childDb =>
          childDb.prepare('SELECT status FROM steps ORDER BY idx DESC LIMIT 1').get()?.status),
      }));
    }
  }) ?? [];
}

export function discoverArtifacts(sessionId: string, root = profileRoot()) {
  return ['implementation_plan.md', 'walkthrough.md', 'task.md'].flatMap(name => {
    const file = managedFile(root, 'brain', sessionId, name);
    return file ? [file] : [];
  });
}
