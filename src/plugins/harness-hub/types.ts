import { Activity, Cpu, File, FilePlus, Files, Layers, MessageSquare, Pencil, Plug, Shield, Terminal, Wrench } from 'lucide-react';
import type { buildHarnessSnapshot, HarnessConfig, HarnessModuleFlags } from '../../../electron/plugins/agent-pi/harnessConfig';

export type HarnessSnapshot = ReturnType<typeof buildHarnessSnapshot>;
export type ModuleId = keyof HarnessModuleFlags;
export const tools = ['read', 'edit', 'write', 'bash'] as const;
export type ToolId = typeof tools[number];
export type NodeId = ModuleId | ToolId | 'prompt' | 'core';
export const colors = { core: 'var(--fg-soft)', pi: '#e56b1f', sec: '#e34b50', obs: '#4384ef' };
export const badgeColors = {
  core: colors.core,
  pi: 'color-mix(in srgb, var(--warn) 80%, var(--fg))',
  sec: 'color-mix(in srgb, var(--danger) 80%, var(--fg))',
  obs: 'color-mix(in srgb, var(--ws-layers) 80%, var(--fg))',
};
export const chips = { toolGate: 'gate', oppiPlumbing: 'oppi', resultPages: 'page', trajectoryStore: 'log' };
export type Wrapper = keyof typeof chips;

function tool(name: ToolId, icon: typeof File, sub: string, wrappers: Wrapper[]) {
  return { name, icon, sub, kind: 'core' as const, badge: 'TOOL', file: 'core/tools/' + name + '.js',
    desc: '순정 Pi 기본 ' + sub + ' 도구.', wrappers };
}
export const nodes = {
  prompt: { name: 'Prompt', icon: MessageSquare, kind: 'core', badge: 'IN', sub: '사용자 입력 · 컨텍스트',
    file: 'agent-pi/bridge.ts', desc: '채팅 입력과 현재 워크스페이스 컨텍스트를 Pi 세션 루프로 전달합니다.' },
  core: { name: 'Pi 1.10 Core', icon: Cpu, kind: 'core', badge: 'SDK', sub: '세션 루프 · CacheWarmer',
    file: 'agent-pi/worker.mjs', desc: '순정 Pi SDK 런타임입니다. 순정 모드에서는 워크스페이스 권한에 따라 기본 도구 4종으로 직결됩니다.' },
  read: tool('read', File, '파일 읽기', ['toolGate', 'oppiPlumbing', 'resultPages', 'trajectoryStore']),
  edit: tool('edit', Pencil, '부분 코드 편집', ['toolGate', 'oppiPlumbing', 'trajectoryStore']),
  write: tool('write', FilePlus, '파일 생성·덮어쓰기', ['toolGate', 'oppiPlumbing', 'trajectoryStore']),
  bash: tool('bash', Terminal, '셸 명령 실행', ['toolGate', 'oppiPlumbing', 'resultPages', 'trajectoryStore']),
  router: { name: 'load_tools', icon: Layers, kind: 'pi', badge: 'LAZY', sub: '확장 도구 지연 주입',
    file: 'agent-pi/router.mjs', desc: '모델이 load_tools를 호출하면 필요한 도구 그룹만 현재 대화에 추가합니다.' },
  mcpProxy: { name: 'mcpProxy', icon: Plug, kind: 'pi', badge: 'MCP', sub: 'MCP 프록시 지연 기동',
    file: 'agent-pi/mcpProxy.mjs', desc: 'MCP 도구를 연결하고 지연 로딩 대상 서버는 첫 호출 시점에 기동합니다.' },
  toolGate: { name: 'toolGate', icon: Shield, kind: 'sec', badge: 'PRE', sub: 'DLP · 보호경로 · 공급망',
    file: 'agent-core/toolGate.mjs', desc: '실행 직전 시크릿 외부 전송과 보호 경로 접근 등을 검사합니다. 끄면 Pi에서 이 검사를 건너뜁니다. 워크스페이스 권한은 유지됩니다.' },
  oppiPlumbing: { name: 'oppiPlumbing', icon: Wrench, kind: 'pi', badge: 'FIX', sub: '파일 피드백 · 타임아웃',
    file: 'agent-pi/oppiPlumbing.mjs', desc: '파일 도구에 편집 힌트와 결과 피드백을 추가하고 bash에 기본 타임아웃을 적용합니다.' },
  resultPages: { name: 'resultPages', icon: Files, kind: 'pi', badge: 'POST', sub: '긴 출력 페이지 분할',
    file: 'agent-pi/resultPages.mjs', desc: '긴 도구 출력을 페이지 단위로 나누고 bash 결과에서 필요한 줄만 선택할 수 있게 합니다.' },
  trajectoryStore: { name: 'trajectoryStore', icon: Activity, kind: 'obs', badge: 'LOG', sub: '실패·차단 궤적 관측',
    file: 'agent-core/trajectoryStore.ts', desc: '4엔진 공용 SQLite 실행 기록을 관측합니다. 이 토글은 맵의 로그 표시만 제어하며 공용 기록은 계속됩니다.' },
} as const;
export function isModule(id: NodeId): id is ModuleId { return nodes[id].kind !== 'core'; }
export function active(id: NodeId, config: HarnessConfig) {
  return !isModule(id) || (config.mode === 'custom' && config.modules[id]);
}
