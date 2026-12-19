import type { OrchestrationMode } from './types';

export const DEFAULT_DELEGATION_PROMPTS: Readonly<Record<OrchestrationMode, string>> = Object.freeze({
  solo: [
    'Multi-model orchestration is OFF and the orchestrator MCP server is detached.',
    'Handle this request directly yourself without calling orchestrator delegation tools, and do not mention this mode switch unless asked.',
  ].join('\n'),
  efficiency: [
    'Pareto rule: answer simple questions, lookups, or tiny 1-file edits (<=30 lines) directly with NO delegation.',
    'When delegating, assign one coherent, verifiable deliverable per worker with clear file ownership (no overlapping edits across parallel workers).',
    'Never micro-delegate when you already hold exact small edit sites. Dispatch ready independent scopes in parallel in ONE delegate_parallel call (or one delegate_task for medium focused work) without hardcoded targetAdapter/targetModel so the live 3-provider quota optimizer picks the best cost-efficiency mix.',
  ].join('\n'),
  performance: [
    'Scope triage: answer simple Q&A, lookups, or status checks directly with NO delegation.',
    'For complex, multi-file, or high-stakes work, assign one coherent, verifiable deliverable per worker with strict single-owner file boundaries and dispatch all ready independent scopes in parallel in ONE delegate_parallel call.',
    'Include a reviewer verification pass on non-trivial changes, and avoid hardcoded targetAdapter/targetModel unless explicitly requested.',
  ].join('\n'),
});
