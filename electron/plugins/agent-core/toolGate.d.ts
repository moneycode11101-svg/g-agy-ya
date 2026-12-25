// Bundler resolution looks for .d.mts rather than .d.ts for explicit .mjs imports.
declare module '*agent-core/toolGate.mjs' {
  export interface ToolGateRule {
    id: string;
    enabled?: boolean;
    gate: 'before';
    tools: string[];
    command: string | [string, ...string[]];
    trustedDir?: string;
    timeoutMs?: number;
    message?: string;
    onError?: 'allow' | 'block';
    source?: 'global' | 'project';
  }

  export function loadGlobalToolGates(options?: { globalDir?: string; projectDir?: string }): {
    rules: ToolGateRule[];
    rejectedProjectRules: { id?: string; file: string; source: 'project' }[];
  };

  export function evaluateToolGate(ctx: {
    toolName: string;
    toolCallId: string;
    input: Record<string, unknown>;
    cwd: string;
    adapter: string;
    rules?: ToolGateRule[];
    dlp?: boolean;
    allowedScopeRoots?: string[];
    timeoutMs?: number;
  }): Promise<{ allow: true; warning?: string; warnings?: string[] } |
    { allow: false; ruleId: string; reason: string }>;
}
