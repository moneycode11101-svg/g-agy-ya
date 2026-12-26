# 제제이야 (`g-agy-ya`) · 4대 모델 무결점 통합 & 자체 하네스 강화 기술 지도

**목표**　Antigravity(Gemini)·Codex(GPT)·Claude Code·Pi 4대 엔진을 제제이야 단일 앱에서 **성능·반응속도·작업 연속성 최우선 원칙**으로 100% 이상 없이 운용하고, 그 위에 공용 메타-하네스(결정론 사전 게이트 · `oppi v2` 무충돌 배관 · SQLite 실패 관측 루프 · 동적 승격)를 얹어 자체 하네스(`agent-pi`)와 4대 순정 엔진 모두의 실전 통과율·안정성·비용 효율을 동시 강화한다.

**적용 기술**　Electron 36 + `node:sqlite` (`DatabaseSync`), ACP JSON-RPC (`agy acp`), Codex App-Server JSON-RPC, Claude Agent SDK, Pi SDK 1.10 (`load_tools` 지연 로딩 · `resultPages` · `run_job` · `streamRecovery`), macOS 커널 압박 관측(`kern.memorystatus_vm_pressure_level` 비파괴 신호) · DOM 직접 경과 타이머(`ElapsedTicker`), Shadow Git Checkpoint (scratch index), Deterministic Pre-Execution Tool Gate (`omp` PR `#20216` 패턴), `oppi v2` 배관 4종, SQLite 실패 궤적 관측기 (`traj-analyser` / `metaharness` 경량판), `pi-harness-lab` 오프라인 재생·held-out 교차 검산.

**현재 상태**　Sprint 1 + 메모리·생명주기 정책 전면 개편 + `~/.jagya` (`JAGYA_HOME`) 독립 루트 전환 + **4번째 레일 `하네스` 라이브 노드 맵 · 컴포저 작업 폴더 선택기 · 마크다운 코드블록 복사 버튼 적용 완료** — 633/633 전수 테스트·빌드·독립 교차 감사(P1 7건·P2 10건 전량 수정) 통과.

---

### 개요

제제이야 단일 개발환경 전환, AI 바운티·탑랭커 하네스 분석(29명/91개 공개 레포), `oppi v2`·`oh-my-pi` 게이트 분석, `pi-harness-lab` 실측·재생 연구를 하나의 실행 체계로 통합한다.

핵심 전략은 **2트랙 동시 통합**이다:
- **Track A (4대 모델 100% 무결점 기반)**: `agent-agy` · `agent-codex` · `agent-claude` · `agent-pi`를 공식 앱과 구분되지 않는 프로토콜·세션·Diff·메모리 안정성으로 완성한다.
- **Track B (자체 하네스 `agent-pi` + 공용 메타-하네스 강화)**: Pi를 버리고 백지에서 제2 하네스를 새로 짜는 대신, Pi의 검증된 강점(통과 구간 토큰 −13~17.8% 절감 · 캐시 99.5% · `load_tools` · `run_job` · `resultPages` · `streamRecovery`)을 유지한 채 **안전 게이트(1) → `oppi v2` 배관 4종(2) → 4엔진 공용 SQLite 실패 관측기(3) → 동적 승격·실전 투입(4)**을 모듈식으로 얹는다. 게이트와 실패 관측기는 `agent-core/`에 배치해 Pi뿐 아니라 순정 3대 엔진 전체를 감싸는 **제2의 메타-하네스 레이어**로 작동시킨다.

---

### 큰 그림 — Macro View

```mermaid
flowchart TB
  User["사용자 (제제이야 단일 앱 · UX/연속성 최우선)"] --> UI["Pane Shell<br/>startup-lazy · Webview 수동절전/inert · Chat · Diff"]
  UI --> Core["공용 메타-하네스 레이어 (electron/plugins/agent-core/)"]

  subgraph Core["공용 메타-하네스 (제2 하네스 층)"]
    Gate["1. 결정론 사전 게이트<br/>toolGate (gate: before command · DLP · Scope)<br/>※ 프로젝트 command: 차단, 전역만 허용"]
    Obs["3. 실패 관측기 (node:sqlite)<br/>trajectoryStore + traj-report<br/>3분류: 배관 / 행동·편법 / 과제누수"]
    Route["4. 동적 승격 · 반박 리뷰 (예정)<br/>Switchyard 실패승격 + 독립 반박자"]
  end

  Core --> AGY["agent-agy<br/>agy CLI ACP<br/>Gemini · AGY Claude"]
  Core --> CODEX["agent-codex<br/>codex app-server<br/>GPT 다중 프로필"]
  Core --> CLAUDE["agent-claude<br/>Claude Code / Agent SDK<br/>Claude 모델군"]
  Core --> PI["agent-pi (자체 하네스)<br/>Pi SDK 1.10 + oppi v2 배관 4종<br/>load_tools · resultPages · run_job · recovery"]

  AGY & CODEX & CLAUDE & PI --> Ckpt["Shadow Git Checkpoint<br/>pane-git-diff/checkpoints.ts<br/>scratch index · untracked 5k/256MiB 가드"]
  AGY & CODEX & CLAUDE & PI -.->|"정규화 AgentEvent 스트림"| Obs
  Obs -.->|"배관/행동 실패 상위 원인 추출"| Eval["pi-harness-lab 회귀·held-out 검산<br/>2모델 교차 검증 + 과적합 차단"]
  Eval -.->|"통과분만 승격"| PI
  Eval -.->|"게이트 보강"| Gate
```

---

### 작은 그림 — Micro View

#### Track A · 4대 모델 100% 무결점 기반 (제제이야 단일 개발환경)

| 세부 기능 | 적용 기술 | 구현 위치 | 상태 |
|---|---|---|---|
| **AGY (`agent-agy`) CLI 패리티 & 부팅 직렬화** | `t3code` MIT 이식 + **공유 부팅 게이트(`startupGate`)·단발 프로브 직렬 큐(`agy acp` → `usage` → `models`)** · ACP `initialize` 버전 캐싱 · 기본 유휴 TTL `0`(활성 턴 30분 정지 감지 유지) · `evictedBindings`(64 LRU)/`tabCloseGen`(취소 안전 256) · 미해결 자손 계보 보호 | [`electron/plugins/agent-agy/`](electron/plugins/agent-agy/bridge.ts) (`host.ts`, `acpProtocol.ts`, `acpConfig.ts`, `editLocation.ts`, `turnOutcome.ts`, `sessionFiles.ts`, `childWork.ts`, `processLineage.ts`, `transcript.ts`, `quota.ts`) | 완료 (단위+라이브+부팅 직렬화 실측 PASS) |
| **Codex (`agent-codex`) CLI 패리티** | `t3code` MIT 이식: `optOut` `turn/diff/updated` 유지 + `fileChangePatch`, `model_reasoning_effort` 재개 전달, `CodexSteerReceipts`+`$skill` 가드, `thread/fork`·`revert`, `subAgentActivity`+자식 라우팅, `mcpElicitation`(`url`=`cancel`), **열린 세션 기본 자동 만료 비활성화(`TTL=0`)** | [`electron/plugins/agent-codex/`](electron/plugins/agent-codex/bridge.ts) (`rpcClient.ts`, `steerReceipts.ts`, `threadRevert.ts`, `mcpElicitation.ts`, `fileChangePatch.ts`, `quota.ts`) | 완료 |
| **Claude (`agent-claude`) 패리티** | Claude Agent SDK / CLI: `AskUserQuestion`, live model/effort 전환, **effort→`default` 해제 시 안전 resume 재기동**(`t3code` `ClaudeAdapter.ts:2707`), **열린 세션 기본 자동 만료 비활성화(`TTL=0`)**, `networkWatch` | [`electron/plugins/agent-claude/bridge.ts`](electron/plugins/agent-claude/bridge.ts), [`models.ts`](electron/plugins/agent-claude/models.ts) | 완료 |
| **UX·작업 연속성 최우선 메모리·생명주기 정책** | 고정 RSS 예산·창 숨김 강제 동결·자동 만료 전면 제거; **macOS `sysctl kern.memorystatus_vm_pressure_level >= 4` 비파괴 신호(`kernel:os-memory-critical`)**로 썸네일 캐시만 정리; 웹뷰 `policy: 'manual'`(`startup-lazy`·수동 절전·`invisible`+`inert` 유지); 열린 채팅 자동 퇴출 제거 + 위임 옵저버·지연 RPC·스냅샷 복원 정리 가드; 터미널 죽은 PTY·깨진 파이프만 정리; `ElapsedTicker` DOM 직접 갱신(500ms 전체 재렌더 제거) | [`electron/kernel/index.ts`](electron/kernel/index.ts), [`electron/plugins/macos-system-shell/index.ts`](electron/plugins/macos-system-shell/index.ts), [`src/kernel/client/layoutStore.ts`](src/kernel/client/layoutStore.ts), [`src/plugins/pane-webview/index.tsx`](src/plugins/pane-webview/index.tsx), [`src/plugins/pane-chat/client.tsx`](src/plugins/pane-chat/client.tsx), [`chatStore.ts`](src/plugins/pane-chat/chatStore.ts), [`AttachmentThumbnail.tsx`](src/plugins/pane-chat/AttachmentThumbnail.tsx), [`AssistantTurnView.tsx`](src/plugins/pane-chat/AssistantTurnView.tsx), [`electron/plugins/pane-terminal/index.ts`](electron/plugins/pane-terminal/index.ts) | 완료 (교차 감사·5분 GUI·4엔진 동시 실측 PASS) |
| **`~/.jagya` (`JAGYA_HOME`) 독립 루트 & 무손실 이관** | T3 Code 5분할(`userdata/`·`caches/`·`scratch/`·`worktrees/`·`bin/`) 단일 경로 모듈 + 부팅 최우선 1회 무손실 이관(`VACUUM INTO` SQLite WAL 일관 스냅샷 · 심링크 이탈/자기참조 차단 · Pi 레거시 `.vault` 루트 ID 호환) + 미지정 채팅/터미널/Git/Codex/런처 기본 cwd를 홈(`~`) 대신 `~/.jagya/scratch`로 격리 + `shell-environment-cache.json` & `~/.jagya/bin/rg` 자동 연결(깨진 링크 자가 복구) | [`electron/plugins/shared/jagyaPaths.mjs`](electron/plugins/shared/jagyaPaths.mjs), [`jagyaMigration.ts`](electron/plugins/shared/jagyaMigration.ts), [`shellPath.ts`](electron/plugins/shared/shellPath.ts), [`electron/main.ts`](electron/main.ts), [`electron/kernel/`](electron/kernel/configStore.ts), [`agent-pi/accounts.ts`](electron/plugins/agent-pi/accounts.ts), [`pane-launcher/index.tsx`](src/plugins/pane-launcher/index.tsx) | 완료 (교차 감사 P1 6·P2 4 전량 수정, 613/613 PASS) |
| **Shadow Git Checkpoint 백엔드** | `t3code` MIT 이식: `<gitCommonDir>/agy-checkpoint-indexes/` 전용 scratch index(심링크·비정규 파일 방어), `resolveCleanHead`, 커밋 객체 타입 강제 검증(`^{commit}`), untracked `5,000`파일/`256 MiB` 가드(staged 신규 파일 보존), `diffCheckpoints`, `listAuthoredPaths`, 비동기 워크트리 삭제/`Previous worktree` 조회 | [`electron/plugins/pane-git-diff/checkpoints.ts`](electron/plugins/pane-git-diff/checkpoints.ts), [`worktrees.ts`](electron/plugins/pane-git-diff/worktrees.ts), [`index.ts`](electron/plugins/pane-git-diff/index.ts) | 완료 (Sprint 1) |
| **4번째 레일 `하네스` 라이브 노드 맵 & UI 편의 패치** | 좌측 4번째 레일 `하네스` 신설(`순정 Pi` 6노드 직결 ↔ `커스텀` 12노드 파이프라인 SVG 그래프, `~/.jagya/userdata/harness.json` 영속화·심링크 방어·워커 실배선, SQLite 읽기 전용 7일 통계/최신 20건 로그 인스펙터) + 컴포저 하단 툴바 작업 폴더 선택기(Portal 팝오버·최근 8개 영속화·대화 시작 후 잠금) + 마크다운 코드블록 sticky 원클릭 복사(XSS 화이트리스트 유지·중첩 백틱 원문 보존) | [`electron/plugins/agent-pi/harnessConfig.ts`](electron/plugins/agent-pi/harnessConfig.ts), [`src/plugins/harness-hub/`](src/plugins/harness-hub/HarnessDetailPane.tsx), [`src/components/ActivityRail.tsx`](src/components/ActivityRail.tsx), [`src/plugins/pane-chat/WorkspaceFolderPopover.tsx`](src/plugins/pane-chat/WorkspaceFolderPopover.tsx), [`sanitizeMarkdown.ts`](src/plugins/pane-chat/sanitizeMarkdown.ts), [`AssistantTurnView.tsx`](src/plugins/pane-chat/AssistantTurnView.tsx) | 완료 (교차 감사 P1 7·P2 10 전량 수정, 633/633 PASS) |
| **4대 엔진 라이브 헬스체크** | 설치된 `agy` / `codex` / `claude` / `pi` 바이너리·인증·SDK·툴 팩토리 비파괴 점검 | [`scripts/verify-engines.mjs`](scripts/verify-engines.mjs) | 완료 (Sprint 1) |
| **Wave 3 앱급 UI/UX (후속)** | `@pierre/diffs` (`highlights` WASM, 2워커·24 MB), `TimelineWorkGroup`, 컴포저 1트리거 2열 팝오버, 3선택 워크트리 UI, 1,500ms 타이핑 가드, `threadStatus` + Dock 배지 *(DOM 경과 타이머 `ElapsedTicker`는 선행 반영 완료)* | `src/plugins/pane-chat/`, `src/plugins/pane-git-diff/`, `src/plugins/sidebar-workspace/` | 대기 (Sprint 2~3) |

#### Track B · 자체 하네스(`agent-pi`) + 공용 메타-하네스 강화

| 세부 기능 | 적용 기술 | 구현 위치 | 상태 |
|---|---|---|---|
| **Step 1 · 결정론 사전 게이트 (`gate: before` + `command:`)** | `omp` PR `#20216` 패턴: 툴 호출 직전 신뢰된 전역 디렉터리에서 실행, JSON stdin → exit 0 허용 / non-zero 차단 + 프로세스 그룹 타임아웃 종료. **프로젝트 로컬 `command:` 원천 차단(전역 규칙 폴더만 허용)** + 내장 DLP(현대 토큰·파이프라인 단위 판정·`.env.example` 예외) + Scope Whitelist (`worker.mjs` 실경로 연동) | [`electron/plugins/agent-core/toolGate.mjs`](electron/plugins/agent-core/toolGate.mjs), [`electron/plugins/agent-pi/worker.mjs`](electron/plugins/agent-pi/worker.mjs) | 완료 (Sprint 1 + 감사 하드닝) |
| **Step 2 · `oppi v2` 무충돌 배관 4종** | ① `edit` 성공 시 `compactDiff`(800자, `+`줄+전후1줄) + 실패 시 `closestMatch`(예산 제한·다중 실패·공백무시·탭 `→`·미변경 명시) ② `\r` 진행률 압축(`collapseCarriageReturns` → `resultPages`+`bash` `changedLines`+`run_job`, 파일 `read` 원문 보존) ③ `bash` 기본 타임아웃 300초 + `run_job` 힌트(macOS 호환) ④ `read` 이미지 경로명 + `write` 줄/바이트 수 | [`electron/plugins/agent-pi/oppiPlumbing.mjs`](electron/plugins/agent-pi/oppiPlumbing.mjs), [`worker.mjs`](electron/plugins/agent-pi/worker.mjs), [`resultPages.mjs`](electron/plugins/agent-pi/resultPages.mjs), [`runtimeTools.mjs`](electron/plugins/agent-pi/runtimeTools.mjs) | 완료 (Sprint 1 + 감사 하드닝) |
| **Step 3 · 4엔진 공용 SQLite 실패 관측기** | Electron 내장 `node:sqlite` WAL 저장소 + DB 경계 민감정보 마스킹 + 4엔진 정규화 `AgentEvent` 구독(커널 자동 부착) + 실패 3분류(`plumbing` / `behavior` / `unknown`) + `post_edit_rereads` 추적 + `scripts/traj-report.mjs` CLI 집계 | [`electron/plugins/agent-core/trajectoryStore.ts`](electron/plugins/agent-core/trajectoryStore.ts), [`trajectoryObserver.ts`](electron/plugins/agent-core/trajectoryObserver.ts), [`electron/kernel/index.ts`](electron/kernel/index.ts), [`scripts/traj-report.mjs`](scripts/traj-report.mjs) | 완료 (Sprint 1 + 감사 하드닝) |
| **Step 2-b · `pi-harness-lab` held-out 실측 검산** | TB-2.1 회귀 9문제 + 새 독립(held-out) 문제에서 통과율·정답당 토큰 동시 측정 (퇴행 1건이라도 나오면 기각) | `pi-harness-lab` (별도 공개 연구 저장소) | 대기 (Sprint 2) |
| **Step 4 · 멀티프로바이더 Pi · 동적 승격 · 독립 반박자 · 실전 투입** | 고정 역할극 금지 → 동일 어댑터 계약 + `Switchyard`식 실패 신호 기반 `Fast↔Strong` 승격 + 읽기 전용 독립 반박자(`fp-check` / `adversarial-review`) + 자동 채점 아레나·보안 감사 파일럿 | `electron/plugins/agent-orchestrator/`, `electron/plugins/agent-pi/catalog.mjs` | 설계 완료 (Sprint 2~3) |

---

### 선행 과제 — Prerequisites

1. **설치된 4대 CLI/SDK 정상 동작**:
   - `agy` CLI, `codex` CLI (`app-server`), `claude` CLI + `@anthropic-ai/claude-agent-sdk`, `pi` CLI (`@earendil-works/pi-coding-agent` 1.10+).
   - **준비 판정 기준**: `node scripts/verify-engines.mjs`로 4대 엔진 바이너리·인증·SDK·툴 팩토리 상태 확인.
2. **테스트 및 빌드 무결성**:
   - `npx tsc --noEmit && npm run build && npm test` 전원 통과.

---

### 후행 과제 — Downstream

1. **실전 4앱 퇴역 Cutover & 다일(multi-day) 장기 실사용 검증**: 타 데스크톱 앱 종료 후 제제이야 단독 일상 운용에서 다일 경과 시 `phys_footprint` 안정성과 체감 반응성 검증.
2. **`pi-harness-lab` A/B 실측 검증**: Sprint 1의 `oppi v2` 배관 4종 + `toolGate`를 회귀 9문제 + 새 독립 문제에서 순정 Codex CLI / 기존 Pi와 비교 실측 (통과율 격차 해소 + 토큰 우위 유지 확인).
3. **Wave 3 앱급 UI/UX (`t3code`)**: `@pierre/diffs`(2워커·24 MB), `tickTextContent`, 컴포저 2열 팝오버, 3선택 워크트리 UI, 1,500ms 타이핑 가드, `threadStatus` + Dock 배지.
4. **멀티프로바이더 Pi & 실전 바운티/아레나 파일럿**:
   - `agent-pi` 프로바이더 확장(현재 `openai-codex` 단독 → 타 프로바이더 확장 검토).
   - 자동 채점 AI 레드팀·감사 파일럿(`Gray Swan Arena` / `Huntr 2.0` → `0DIN` / `Sherlock`) 실패 로그를 `trajectories.sqlite`에 축적해 3분류 관측 플라이휠 가동.

---

### 실행 과제 — Action Items

- [x] 흩어진 단일 개발환경·바운티/하네스 리서치·`pi-harness-lab` 연구 통합 및 `PROJECT_MAP.md` / `DEVLOG.md` 정본 수립
- [x] **Sprint 1-A**: 2 GB 현실 메모리 예산 완화 + `<webview>` `inert`/안정 ID 정렬 + `pane-terminal` 64 KB/dead-PTY 정리 + `agent-claude` effort 해제 재기동 수정
- [x] **Sprint 1-B**: Shadow Git Checkpoint 백엔드 (`pane-git-diff/checkpoints.ts`) + 비동기 워크트리 삭제/`Previous worktree` 탐색
- [x] **Sprint 1-C**: 결정론 사전 게이트(`agent-core/toolGate.mjs`) + `agent-pi` `oppi v2` 배관 4종(`oppiPlumbing.mjs`) + 4엔진 공용 SQLite 실패 관측기(`trajectoryStore.ts` + `trajectoryObserver.ts` + `traj-report.mjs`)
- [x] **Sprint 1-D**: 독립 읽기 전용 교차 감사(High 8건 + Medium 5건) 전면 수정 + `tsc` · `npm run build` · 전수 테스트 · `verify-engines.mjs` 검증
- [x] **메모리·생명주기 정책 전면 개편**: macOS `phys_footprint` 정밀 실측 → 고정 RSS 예산·자동 만료·창 숨김 강제 동결 전면 제거 + macOS 임계 압박 비파괴 대응 + `agy` 부팅 프로브 직렬화·Map 누수/종료 생명주기 보완·`ElapsedTicker` DOM 갱신 + 독립 교차 감사(H3/M4/L3) 수정 + 5분 GUI·4대 엔진 동시 실측
- [x] **`~/.jagya` (`JAGYA_HOME`) 독립 루트 전환**: 흩어진 `.gemini/antigravity/agy-desk*` 11종 + Electron `userData`를 T3 Code식 5분할(`userdata/`·`caches/`·`scratch/`·`worktrees/`·`bin/`)로 통합, 1회 무손실 이관(`VACUUM INTO` WAL 스냅샷 · Pi `.vault` 호환 · 심링크/자기참조 차단), 홈(`~`) 기본 cwd 추방(`~/.jagya/scratch`), `shell-environment-cache.json` + `~/.jagya/bin/rg` 자동 주입, 독립 감사 P1 6·P2 4 전량 수정 및 613/613 검증
- [x] **4번째 레일 `하네스` 라이브 노드 맵 & 채팅 UI 패치**: 순정/커스텀 실시간 전환 노드 그래프·워커 실배선·읽기 전용 SQLite 통계 + 컴포저 작업 폴더 선택기(시안 3) + 마크다운 코드블록 원클릭 복사 버튼 구현, 독립 교차 감사(P1 7·P2 10) 전량 수정 및 633/633 검증
- [ ] **Sprint 2**: `pi-harness-lab` A/B 실측(회귀 9문제 + held-out) 및 제제이야 단독 다일 실전 Cutover
- [ ] **Sprint 3**: Wave 3 `t3code` UI/UX 이식 + 동적 승격(`Switchyard`)/독립 반박자 + 실전 파일럿

---

### 검증 및 근거 — Evidence

- **단위·통합·실측 검증**: `npx tsc --noEmit`, `npm run build`, `npm test` (**633/633 PASS**), `node scripts/verify-engines.mjs`, `node scripts/traj-report.mjs`, macOS `phys_footprint`/`vmmap` 기반 5분 GUI 장시간 운용 및 4대 엔진 동시 상주 실측 기록은 [`DEVLOG.md`](DEVLOG.md) 참조.
- **미확인 / 다음 검증 대상**:
  - `oppi v2` 4종 적용 후 실제 GPT-6.3-Astra TB-2.1 9문제 + held-out 통과율·비용 변화는 Sprint 2 실측 전까지 미확정.
  - 5분 제어 운용(`302 MB phys_fp` 안정)과 기존 18.5시간 상주 실측(`430.6 MB phys_fp`)을 확인했으나, 수일 이상 연속 운용 및 무거운 멀티 SPA 웹뷰 장시간 누적은 일상 실사용에서 추가 관찰 필요.
  - 외부 CLI 구독 결제·권한 상태는 `verify-engines.mjs`의 로컬 바이너리/설정 검사와 별개로 실제 API 턴 실행 시 확인 필요.

---

### 기술 자산 — Reusable Assets

| 기술 자산 | 역할 | 의존성 | 재사용 가능 영역 |
|---|---|---|---|
| [`electron/plugins/agent-core/toolGate.mjs`](electron/plugins/agent-core/toolGate.mjs) | 툴 실행 직전 토큰 0원 결정론 차단(`command:` + DLP + Scope) | Node 22+ `child_process`, 전역 규칙 폴더(`~/.jagya/userdata/gates/`) | `agent-pi` 적용 완료 · `agent-agy`/`codex`/`claude` 승인 훅 및 바운티 실행기 후보 |
| [`electron/plugins/shared/jagyaPaths.mjs`](electron/plugins/shared/jagyaPaths.mjs) + [`jagyaMigration.ts`](electron/plugins/shared/jagyaMigration.ts) | `JAGYA_HOME`(`~/.jagya`) 단일 경로 계약 · 1회 무손실 이관(`VACUUM INTO` WAL 스냅샷 · 심링크/자기참조 차단) · `bin/rg` 자동 연결 | 순수 Node 22+ (`node:sqlite`, `node:fs`) | 제제이야 전체 코어·플러그인·테스트·E2E 프로필 격리 |
| [`electron/plugins/agent-pi/oppiPlumbing.mjs`](electron/plugins/agent-pi/oppiPlumbing.mjs) | `edit` `compactDiff`/`closestMatch`, `\r` 압축, `bash` 300s 타임아웃, `read`/`write` 메타 | 순수 ESM, 외부 패키지 0개 | `agent-pi` 적용 완료 · 자체 제2 하네스 CLI 코어 후보 |
| [`electron/plugins/agent-core/trajectoryStore.ts`](electron/plugins/agent-core/trajectoryStore.ts) | 4대 엔진 공통 실패 궤적 SQLite 수집·민감정보 마스킹·3분류 분석 | Electron 36 / Node 22+ 내장 `node:sqlite` | 제제이야 전체 엔진 적용 완료 · `pi-harness-lab`/바운티 환류 루프 |
| [`electron/plugins/pane-git-diff/checkpoints.ts`](electron/plugins/pane-git-diff/checkpoints.ts) | 작업 트리 비오염 턴별 Shadow Git Checkpoint·Diff | `git` CLI, `<gitCommonDir>/agy-checkpoint-indexes/` | 4대 엔진 공통 턴 Diff · 롤백 · 바운티 PoC 격리 검증 |
| [`electron/plugins/agent-core/networkWatch.ts`](electron/plugins/agent-core/networkWatch.ts) | 네트워크 변경·슬립 시 끊긴 유휴 세션 정리 | Node `os.networkInterfaces()` | 4대 엔진 공통 (검증됨) |
| [`electron/plugins/agent-pi/{resultPages,runtimeTools,streamRecovery}.mjs`](electron/plugins/agent-pi/resultPages.mjs) | 12 KB 페이징·에러 요약·비동기 `run_job`·무중복 스트림 복구 | Pi SDK 1.10 / 순수 Node | `agent-pi` 핵심 자산 (검증됨) |

---

### 핵심 설계 결정

1. **Pi 폐기·백지 재작성 대신 「`agent-pi` 강화 + `agent-core` 공용 메타-하네스 분리」 채택**
   - *이유*: 기존 실측상 Pi는 통과 구간에서 토큰 −13~17.8%·캐시 99.5% 우위와 `load_tools`/`run_job`/`resultPages`/`streamRecovery` 자산을 보유. 약점은 고난도 9문제의 배관·검증 격차(−7.1%p). 반면 `oh-my-pi`를 통째 이식하면 31툴 풀탑재로 토큰 급증·평균 통과율 하락. 따라서 **Pi 코어에 `oppi v2` 알맹이 4종만 선별 이식**하고, **결정론 Gate(`omp` PR `#20216`)와 실패 관측기(`traj-analyser`)는 `agent-core/`로 분리**해 Pi와 순정 3대 엔진 모두가 공유하는 제2 메타-하네스 층으로 키운다.
   - *재검토 조건*: Sprint 2 held-out 실측에서 `agent-pi`가 `oppi v2` + `toolGate` 적용 후에도 순정 CLI 대비 통과율 격차가 4%p 이상 남거나, 멀티프로바이더 확장 시 Pi SDK 제약이 발목을 잡으면 독립 메타-하네스 런타임 분리를 재검토한다.
2. **임의의 고정 메모리 예산(600 MB / 2 GB) 폐기 → 「성능·반응속도·작업 연속성 최우선 + 실측 기반 누수·중복 제거」로 전환**
   - *이유*: macOS `footprint`/`vmmap` 정밀 실측 결과, Electron `workingSetSize`/단순 `RSS` 합산은 공유 `Electron Framework __TEXT`를 프로세스마다 중복 계상해 실제 물리 메모리(`phys_footprint`)를 1.7×~3.5× 과대 계상하고 있었다(예: 제제이야 GUI + 4대 엔진 + 터미널 동시 상주 시 합산 `RSS 1,139 MB`이나 실제 `phys_footprint 571.9 MB`, 기존 18.5시간 실사용 앱 `430.6 MB`). 임의 숫자에 맞춘 RSS 워치독·창 숨김 강제 동결·자동 세션 만료는 체감 연속성만 해치므로 전면 제거하고, ① macOS OS 임계 압박(`level >= 4`) 비파괴 신호(썸네일 캐시만 정리), ② `startup-lazy`·수동 절전·명시적 종료 생명주기·죽은 프로세스 정리, ③ 실제 확인된 `agy` 부팅 중복 스파이크·Map 누수·500ms 재렌더 제거에 집중한다.
   - *재검토 조건*: 실제 일상 다일 운용에서 macOS 메모리 압박(`level >= 2`)이 제제이야 단일 원인으로 반복 발생하거나 특정 컴포넌트의 `phys_footprint`가 비정상적으로 단조 증가할 때만 실측 근거를 바탕으로 해당 지점을 pin-point 최적화한다.
3. **고정 역할극 대신 「동일 어댑터 계약 + 결정론 게이트 + 실패 관측 기반 점진 진화」 채택**
   - *이유*: 프론티어 모델도 1~3% 코딩 편법이 잔존하고 단일 벤치 과최적화 시 타 모델 토큰 폭증 위험이 큼. 따라서 **안전·검증 바닥(1) → 배관 교정(2) → 관측 루프(3) → 동적 승격·실전 투입(4)** 순서를 엄격히 지킨다.
4. **프로젝트 로컬 규칙의 `command:` 실행 원천 차단 + 전역 게이트 신뢰 경계 고정**
   - *이유*: 공개 바운티 이슈의 상당수가 에이전트 탈취 함정이므로, `command:` 게이트는 사용자 전역 경로에서만 로드하고 신뢰된 전역 디렉터리에서 실행하며 프로젝트 `cwd`는 JSON stdin으로만 전달한다.
