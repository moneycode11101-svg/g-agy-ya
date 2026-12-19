// Pi's task instructions are independent of provider effort, permissions and delegation.
export const PI_HARNESS_MODES = [
  { id: 'efficiency', label: '효율', description: '필요한 도구만 열고 긴 결과는 필요한 부분부터 확인합니다.' },
  { id: 'design', label: '설계', description: '서로 다른 대안을 비교하고 결정을 바꿀 근거를 찾습니다.' },
  { id: 'stem', label: 'STEM', description: '가정과 단위를 밝히고 경계값이나 독립 계산으로 검산합니다.' },
  { id: 'neural', label: '신경망', description: '데이터 누수와 기준선을 점검하고 실험 변수를 분리합니다.' },
  { id: 'twin', label: '디지털 트윈', description: '시뮬레이션을 실측과 대조하고 환경 차이와 오차를 추적합니다.' },
  { id: 'harness', label: '하네스', description: '동일 과제에서 정답률과 비용을 비교하고 회귀를 확인합니다.' },
  { id: 'coding', label: '개발', description: '문제를 재현하고 변경 범위와 관련 테스트를 점검합니다.' },
  { id: 'media', label: '영상·음성', description: '화면과 소리를 같은 시간축에서 대조하고 관찰과 해석을 구분합니다.' },
  { id: 'writing', label: '작문', description: '독자와 매체에 맞춰 대본이나 글의 흐름과 어조를 다듬습니다.' },
  { id: 'marketing', label: '마케팅', description: '대상과 채널에 맞는 메시지를 설계하고 성과 지표를 정합니다.' },
] as const;

export type PiHarnessMode = (typeof PI_HARNESS_MODES)[number]['id'];

export function piHarnessMode(value: unknown): PiHarnessMode {
  return PI_HARNESS_MODES.find(option => option.id === value)?.id ?? 'efficiency';
}
