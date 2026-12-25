# 제제이야 (`g-agy-ya`) 개발일지

> 프로젝트 전체 구조·목표·기술 자산은 [`PROJECT_MAP.md`](PROJECT_MAP.md) 참조.

---

## 2026-12-25 · Sprint 1: 4대 모델 무결점 기반(2 GB 현실 예산 · Shadow Git Checkpoint · Claude 패리티) + 자체 하네스 강화(결정론 Gate · `oppi v2` 배관 · 4엔진 실패 관측기) 통합 착수

- **목적**　여러 연구·실험으로 흩어져 있던 제제이야 단일 개발환경 전환, 탑랭커 하네스·바운티 패턴(`omp` `gate: before` · `oppi v2` · `traj-analyser`), `pi-harness-lab` 실측 결과를 하나의 통합 아키텍처로 묶어 착수했다. 목표는 ① AGY·Codex·Claude·Pi 4대 모델을 제제이야에서 100% 이상 없이 운용하는 기반 마감과 ② 자체 하네스(`agent-pi`) 및 4대 엔진 공용 메타-하네스 계층 구축이다.
- **변화**
  - **2 GB 현실 예산 & 패인/터미널 안정화**: 과잉 600 MB 제한치 5곳 완화(`electron/kernel/index.ts` RSS 워치독 `750 → 1800 MB` + `powerMonitor` 적응형 폴링, `electron/main.ts` 캐시 강제 스위치 제거, `pane-webview` warm `2→4` / `3분→15분` + `invisible`+`inert` + `PaneGroupView.tsx` 안정 tab ID 정렬, `chatStore.ts` LRU `3→10`, `AttachmentThumbnail.tsx` `16→48 MB`, `pane-terminal` 64 KB replay + dead PTY reconciler).
  - **Claude / Codex 유휴·세션 패리티**: 유휴 회수 TTL을 현실 예산에 맞춰 완화(`agent-claude` 15분, `agent-codex` 10분/20분)하고, `agent-claude/bridge.ts`에서 non-default effort → `default` 해제 시 `applyFlagSettings({ effortLevel: null })` 대신 `preserveSession: true` 안전 재기동(resume)으로 수정(`t3code` `ClaudeAdapter` 근거).
  - **Shadow Git Checkpoint 백엔드**: `electron/plugins/pane-git-diff/checkpoints.ts` 신설(전용 scratch index, 심링크·비정규 파일 방어, 커밋 객체 타입 `^{commit}` 강제 검증, untracked `5,000`파일/`256 MiB` 가드 + staged 신규 파일 보존, `diffCheckpoints`/`listAuthoredPaths`) 및 `worktrees.ts`/`index.ts` 비동기 정리·상세 조회 RPC 8종 추가.
  - **1단계 · 결정론 사전 게이트 (`agent-core/toolGate.mjs`)**: `omp` PR `#20216` 패턴 이식. 사용자 전역 규칙(`~/.gemini/antigravity/harness-gates/*.json`)만 로드하고 프로젝트 로컬 `command:` 규칙은 공급망 방어를 위해 원천 차단. 신뢰된 전역 디렉터리에서 실행, PATH 심링크 필터링, 타임아웃 시 프로세스 그룹(`-pid`) 전체 종료, 내장 DLP(현대 토큰 패턴·파이프라인 단위 판정·`.env.example` 예외) 및 `worker.mjs` 실경로 Scope Whitelist 연동.
  - **2단계 · `oppi v2` 무충돌 배관 4종 (`agent-pi/oppiPlumbing.mjs`)**: `edit` 성공 `compactDiff`(800자) + 실패 `closestMatch`(예산 제한·다중 실패·탭 `→`·미변경 명시), `\r` 진행률 압축(`resultPages`·`bash` `changedLines`·`run_job` 적용, `read` 파일 CR 원문 보존), `bash` 기본 300초 타임아웃 + `run_job` 힌트(macOS 호환), `read` 이미지 경로명 + `write` 줄/바이트 수 피드백.
  - **3단계 · 4엔진 공용 SQLite 실패 관측기 (`agent-core/trajectoryStore.ts`, `trajectoryObserver.ts`, `scripts/traj-report.mjs`)**: 내장 `node:sqlite` WAL 저장소를 커널(`electron/kernel/index.ts`)에 자동 부착. DB 저장 경계에서 토큰·비밀번호·이메일·홈 경로를 강제 마스킹하고 실패를 3분류(`plumbing` / `behavior` / `unknown`) 및 `post_edit_rereads`로 집계.
  - **4대 엔진 라이브 점검 도구**: `scripts/verify-engines.mjs` 신설(개인 계정명 비노출 기본값).
- **검증**
  - 독립 읽기 전용 교차 감사(`r1-cross-audit`)에서 High 8건 + Medium 5건(게이트 실행 신뢰 경계/자손 누수/DLP 정밀화, Pi scope 실경로 전달, `checkpoints` blob SHA 옵션 인젝션·scratch index 심링크, 관측기 민감정보 저장, 공개 문서 개인 경로 제거 등)을 적출해 전량 수정 및 회귀 테스트 8건 추가.
  - `npx tsc --noEmit`: 통과 (`0 errors`).
  - `npm run build` (`build:electron` + `build:web`): 통과 (`dist-electron/main.cjs`, `pi-worker.mjs` 포함).
  - `npm test`: **562 / 562 통과** (`0 fail`, 63 suites, 기존 534 → +28 신규 테스트).
  - `node scripts/verify-engines.mjs`: 4대 엔진 바이너리/인증/SDK/툴 팩토리 전원 PASS (`agy 1.6.4` 23모델 · `codex-cli 0.177.3` · `claude 2.1.353`/SDK `0.3.346` · `pi 1.10.0` 5/5 팩토리). 단, 외부 CLI 구독 결제/쿼타 상태는 로컬 설정 검사와 별개로 실제 추론 턴에서 확인 필요.
  - `node scripts/traj-report.mjs --days 7`: 정상 동작 확인.
  - 미확인: `oppi v2` 4종 적용 후 실제 GPT-6.3-Astra TB-2.1 9문제 + held-out 통과율·비용 변화, 제제이야 단독 30분 GUI 운용 RSS 실측.
- **남은 과제**
  - Sprint 2: `pi-harness-lab`에서 `oppi v2` 4종 + `toolGate`의 회귀 9문제 + 독립(held-out) 실측(퇴행 1건이라도 나오면 기각) 및 `/Applications/제제이야.app` 단독 30분 Cutover 실측.
  - Sprint 3: Wave 3 `t3code` UI/UX 이식 + 실패 신호 기반 동적 승격(`Switchyard`)·독립 반박 리뷰어 + 실전 바운티 파일럿.
- **근거**　[`PROJECT_MAP.md`](PROJECT_MAP.md), [`tests/claude-codex-2gb-parity.test.ts`](tests/claude-codex-2gb-parity.test.ts), [`tests/shadow-checkpoints.test.ts`](tests/shadow-checkpoints.test.ts), [`tests/harness-gate-oppi-traj.test.ts`](tests/harness-gate-oppi-traj.test.ts), [`scripts/verify-engines.mjs`](scripts/verify-engines.mjs), [`scripts/traj-report.mjs`](scripts/traj-report.mjs).
