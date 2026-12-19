import type { ChatMode } from '../../shared/types';

const MODE_OPTIONS: Array<{ value: ChatMode; label: string; desc: string }> = [
  { value: 'turbo', label: '터보', desc: '모든 도구 자동 실행' },
  { value: 'auto', label: '자동', desc: '안전 기준 자동 승인' },
  { value: 'accept-edits', label: '편집 허용', desc: '파일 편집 자동 허용' },
  { value: 'plan', label: '계획', desc: '읽기·계획 전용' },
  { value: 'strict', label: '엄격', desc: '샌드박스 제한 실행' },
];

const PI_MODES: typeof MODE_OPTIONS = [
  { value: 'auto', label: '승인 요청', desc: '파일 편집과 셸 실행 전 확인' },
  { value: 'accept-edits', label: '편집 허용', desc: '셸 실행 전 확인' },
  { value: 'plan', label: '계획', desc: '읽기와 계획만 허용' },
  { value: 'strict', label: '읽기 전용', desc: '파일 편집과 셸 실행 차단' },
];

export function chatModeOptions(adapterId: string, selected: ChatMode) {
  const pi = adapterId === 'agent-pi';
  const modes = pi ? PI_MODES : MODE_OPTIONS;
  const mode = pi && selected === 'turbo' ? 'accept-edits' : selected;
  return { modes, mode, label: modes.find(m => m.value === mode)?.label || '실행 모드' };
}
