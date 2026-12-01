import http from 'node:http';
import readline from 'node:readline';

export const MCP_BRIDGE_URL_ENV = 'AGY_ORCH_MCP_URL';
export const MCP_BRIDGE_TOKEN_ENV = 'AGY_ORCH_MCP_TOKEN';

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function validateLoopbackEndpoint(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:') {
    throw new Error(`Unsupported MCP bridge protocol: ${parsed.protocol}`);
  }
  if (!ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new Error(`Refusing non-loopback MCP bridge host: ${parsed.hostname}`);
  }
  return parsed;
}

export function postJsonRpcLine(endpoint: URL, token: string, line: string): Promise<string | null> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let gotResponse = false;
    const finishResolve = (val: string | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const bodyBuf = Buffer.from(line, 'utf8');
    const req = http.request(
      {
        protocol: endpoint.protocol,
        hostname: endpoint.hostname,
        port: endpoint.port || 80,
        path: `${endpoint.pathname}${endpoint.search}`,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'Content-Length': String(bodyBuf.length),
        },
      },
      (res) => {
        gotResponse = true;
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', finishReject);
        res.on('aborted', () => {
          finishReject(new Error('Orchestrator MCP response aborted before completion'));
        });
        res.on('end', () => {
          if (!res.complete) {
            finishReject(new Error('Orchestrator MCP response ended prematurely'));
            return;
          }
          const status = res.statusCode ?? 0;
          const body = Buffer.concat(chunks).toString('utf8').trim();
          if (status === 200) {
            finishResolve(body.length > 0 ? body : null);
          } else if (status === 202) {
            finishResolve(null);
          } else {
            finishReject(new Error(`Orchestrator MCP server answered HTTP ${status}${body ? `: ${body}` : ''}`));
          }
        });
        res.on('close', () => {
          if (!settled && !res.complete) {
            finishReject(new Error('Orchestrator MCP response closed before completion'));
          }
        });
      }
    );
    req.on('error', finishReject);
    req.on('close', () => {
      if (!settled && !gotResponse) {
        finishReject(new Error('Orchestrator MCP request closed before receiving response'));
      }
    });
    req.write(bodyBuf);
    req.end();
  });
}

function buildFallbackErrorFrame(rawLine: string, error: unknown): string | null {
  try {
    const parsed = JSON.parse(rawLine) as { id?: unknown };
    if (parsed && typeof parsed === 'object' && parsed.id !== undefined && parsed.id !== null) {
      const message = error instanceof Error ? error.message : String(error);
      return JSON.stringify({
        jsonrpc: '2.0',
        id: parsed.id,
        error: { code: -32603, message },
      });
    }
  } catch {
    // Malformed line with no recoverable request id
  }
  return null;
}

export function runStdioBridge(): void {
  const rawUrl = process.env[MCP_BRIDGE_URL_ENV]?.trim() ?? '';
  const token = process.env[MCP_BRIDGE_TOKEN_ENV]?.trim() ?? '';
  if (!rawUrl || !token) {
    process.stderr.write(
      `[mcp-stdio-bridge] Missing required env vars (${MCP_BRIDGE_URL_ENV} / ${MCP_BRIDGE_TOKEN_ENV})\n`
    );
    process.exitCode = 1;
    return;
  }

  let endpoint: URL;
  try {
    endpoint = validateLoopbackEndpoint(rawUrl);
  } catch (err) {
    process.stderr.write(`[mcp-stdio-bridge] ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
    return;
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let inFlight = 0;
  let stdinClosed = false;
  let stdoutBroken = false;
  let exiting = false;

  process.stdout.on('error', () => {
    stdoutBroken = true;
  });

  const writeStdoutLine = (frame: string): Promise<void> =>
    new Promise((resolve) => {
      if (stdoutBroken || process.stdout.destroyed) {
        resolve();
        return;
      }
      try {
        process.stdout.write(`${frame}\n`, 'utf8', () => {
          resolve();
        });
      } catch {
        stdoutBroken = true;
        resolve();
      }
    });

  const maybeFinish = () => {
    if (exiting || !stdinClosed || inFlight > 0) return;
    exiting = true;
    http.globalAgent.destroy();
    if (stdoutBroken || process.stdout.destroyed || process.stdout.writableLength === 0) {
      process.exit(0);
      return;
    }
    process.stdout.once('drain', () => {
      process.exit(0);
    });
  };

  rl.on('line', (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;

    inFlight += 1;
    // Dispatch each NDJSON request independently so long-running delegate_task calls never block other calls.
    void postJsonRpcLine(endpoint, token, trimmed)
      .then((answer) => {
        if (answer) {
          return writeStdoutLine(answer);
        }
        return undefined;
      })
      .catch((err) => {
        const frame = buildFallbackErrorFrame(trimmed, err);
        if (frame) {
          return writeStdoutLine(frame);
        }
        return undefined;
      })
      .finally(() => {
        inFlight -= 1;
        maybeFinish();
      });
  });

  rl.on('close', () => {
    stdinClosed = true;
    maybeFinish();
  });
}

const isDirectEntry =
  typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module;

if (isDirectEntry) {
  runStdioBridge();
}
