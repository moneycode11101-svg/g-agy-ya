# 제제이야 (`g-agy-ya`) 개발일지

> 프로젝트 전체 구조·목표·기술 자산은 [`PROJECT_MAP.md`](PROJECT_MAP.md) 참조.

---

## 2026-12-26 · 4번째 레일 `하네스` 라이브 노드 맵 + 컴포저 작업 폴더 선택기 + 마크다운 코드블록 원클릭 복사

- **목적**　순정 Pi 1.10 코어 위에 부착된 커스텀 하네스 레이어를 블랙박스 없이 한눈에 파악·제어할 수 있도록 좌측 4번째 레일 **`하네스`** 라이브 노드 맵을 신설하고, 채팅 컴포저의 작업 폴더 선택기(하단 툴바 통합형) 및 마크다운 코드블록·응답 원클릭 복사 기능을 동시 적용했다.
- **변화**
  - **4번째 레일 `하네스` 백엔드·워커 실배선 (`electron/plugins/agent-pi/harnessConfig.ts`, `host.ts`, `bridge.ts`, `worker.mjs`, `agent-core/trajectoryStore.ts`)**:
    - `~/.jagya/userdata/harness.json` 원자적 저장·복구 및 `assertNoSymlinkEscape`/비일반파일 심링크 방어 구현.
    - `harness:snapshot` / `harness:update` RPC와 `harness:updated` 버스 이벤트 추가. 스냅샷 조회는 SQLite 읽기 전용 연결(`{ readOnly: true }`)과 `events_created_id` 복합 인덱스로 DB 파일 미생성·고속 조회 보장.
    - `bridge.ts` → `worker.mjs` 실배선으로 `raw` 모드 및 개별 모듈(`router`, `mcpProxy`, `toolGate`, `oppiPlumbing`, `resultPages`) ON/OFF를 다음 턴부터 실제 반영(`trajectoryStore` 표시 토글은 세션 캐시 키에서 제외, `raw`/`mcpProxy: false` 시 호스트 오케스트레이터 주입·`modeInstructions`도 일관 차단, Custom `router: false` 시 `modeTools` 유지).
  - **하네스 라이브 노드 맵 UI (`src/plugins/harness-hub/`, `ActivityRail.tsx`, `App.tsx`, `shellNavStore.ts`, `plugin-studio/index.tsx`)**:
    - 좌측 레일 4번째 `하네스` 최초 클릭 시 사이드바와 메인 노드 맵 탭 동시 오픈, `순정`(6노드 직결: `Prompt → Pi 1.10 Core → read/edit/write/bash`) ↔ `커스텀`(12노드 5단 파이프라인 + SVG 베지어 곡선 + 비활성 `BYPASS` 점선) 실시간 전환 및 하단 슬림 인스펙터(파일명·토글·래퍼 칩·실제 SQLite 개입 로그) 구현.
  - **컴포저 작업 폴더 선택기 (`src/plugins/pane-chat/WorkspaceFolderPopover.tsx`, `ChatPaneView.tsx`)**:
    - `+` 버튼과 모델 선택기 사이에 Portal 기반 폴더 드롭다운 통합(최근 폴더 최대 8개 영속화·열린 탭 병합·OS 네이티브 다이얼로그·임시 작업공간 복귀, 세션별 최초 1회 자동 복원으로 재마운트 덮어쓰기 방지, 대화 시작 후 `locked` 읽기 전용 잠금 및 `chat:prefill-prompt` 잠금 가드).
  - **마크다운 코드블록 & 응답 복사 (`src/plugins/pane-chat/sanitizeMarkdown.ts`, `AssistantTurnView.tsx`, `pane-artifact/index.tsx`, `src/index.css`)**:
    - `ALLOWED_TAGS`에 `<button>`을 열지 않고 순수 단일 텍스트 `<code>`만 포함한 `<pre>`에만 신뢰 헤더(`.md-code-block` / `.md-code-header` sticky) 생성, 중첩 백틱 원문 무손실 복사, 세대 번호 기반 실패 초기화·연타 타이머 정리, 라이트/다크 WCAG AA 대비 확보.
- **검증**
  - **독립 읽기 전용 교차 감사(`r1-harness-audit`, `r2-chat-ui-audit`)**: P0 0건 · P1 7건(심링크 검증, `modeTools` 소실, MCP 비활성 시 오케스트레이터 주입, Raw 클릭 시 전역 모드 변경, 탭 재마운트 임시 작업공간 덮어쓰기, 혼합 HTML `<pre>` 복사 불일치, `prefill-prompt` 잠금 우회) + 핵심 P2 10건 전량 수정 및 회귀 테스트 추가.
  - `npx tsc --noEmit`: 통과 (`0 errors`).
  - `npm run build` (`build:electron` + `build:web`, `HarnessDetailPane` 청크 포함): 통과.
  - `npm test`: **633 / 633 통과** (`0 fail`, 63 suites; 신규 `harness-hub.test.ts`, `composer-folder-picker.test.ts`, `markdown-codeblock-copy.test.ts` 포함).
  - `node scripts/verify-engines.mjs`: 4/4 PASS (`agent-agy`, `agent-codex`, `agent-claude`, `agent-pi 1.10.0 sdk=true factories=5/5 workerBuilt=true`).
  - 미확인: Electron 앱 재실행 후 실제 화면에서의 좁은 분할 패인/다크모드 시각 검증은 사용자 재기동 시 확인.
- **근거**　[`PROJECT_MAP.md`](PROJECT_MAP.md), [`tests/harness-hub.test.ts`](tests/harness-hub.test.ts), [`tests/composer-folder-picker.test.ts`](tests/composer-folder-picker.test.ts), [`tests/markdown-codeblock-copy.test.ts`](tests/markdown-codeblock-copy.test.ts).

---

## 2026-12-26 · `~/.jagya` (`JAGYA_HOME`) 독립 루트 전환: `.gemini` 기생 탈피 · 1회 무손실 이관 · `scratch` 기본 cwd · `bin/rg` & 셸 환경 캐시

- **목적**　제제이야 자체 설정·캐시·DB·게이트가 `~/.gemini/antigravity/` 11곳과 `Application Support/agy-desk`에 흩어져 반중력 전역 환경과 경계가 흐려지고, 미지정 새 채팅이 홈(`~`)에서 열려 에이전트가 홈 전체를 과탐색하며, `agy` CLI에 `rg`가 빠져 검색 효율이 떨어지는 구조적 문제를 T3 Code(`~/.t3`) 5분할 아키텍처로 근본 해결했다.
- **변화**
  - **단일 경로 계약 & 1회 무손실 이관 (`electron/plugins/shared/jagyaPaths.{mjs,d.ts,d.mts}`, `jagyaMigration.ts`, `electron/main.ts`)**:
    - `JAGYA_HOME`(기본 `~/.jagya`) 아래 `userdata/`, `caches/`, `scratch/`, `worktrees/`, `bin/` 5분할 구조 도입.
    - 첫 실행 시 `~/.gemini/antigravity/agy-desk*`, `plugin-data/`, `harness-gates/`, `~/.gemini/config/projects/`, Electron `appData/agy-desk`를 **덮어쓰기 금지·원본 보존** 원칙으로 1회 복사 이관 후 `.migrated-v1.json` 원자적 기록(`VACUUM INTO` 기반 SQLite WAL 일관 스냅샷, 상위 심링크 이탈·자기참조 중첩 이관 차단, Linux 사용자 지정 `XDG_CONFIG_HOME` `app.getPath('appData')` 명시 전달).
  - **전역 코어·캐시·하네스·스크립트 경로 전환**:
    - 커널(`configStore.ts`, `kernel/index.ts`, `hostPluginManager.ts`), 캐시(`quotaCache.ts`, `modelCache.ts`), 메타하네스(`trajectoryStore.ts`, `toolGate.mjs`, `agent-pi/worker.mjs`), AGY 부가 파일(`transcript.ts`, `bundledPlugins.ts`, `agent-group.ts`), 스크립트(`install-bundled-plugins.mjs`, `e2e-electron-gui.mjs`)를 모두 동적 `getJagyaPaths()` getter로 전환. 외부 공식 경로(`~/.gemini/antigravity-cli/brain`, `live-quota.json`, `~/.gemini/config/plugins`, `~/.claude`, `~/.codex`)는 그대로 보존.
    - `agent-pi/accounts.ts`: 이관된 기존 Pi `.vault` 계정이 레거시 루트(`~/.gemini/antigravity/plugin-data/agent-pi`) 해시 ID로도 정상 복호화·검증되고 재로그인 시 기존 프로필 ID를 유지하도록 호환 계층 추가.
    - `agent-pi/runtime.ts`, `worker.mjs`: 부모의 절대 `JAGYA_HOME`을 워커 환경에 전달하고, `reserved()`가 보호 루트와 대상의 논리·canonical 경로 및 Windows 구분자까지 일관 차단.
  - **홈(`~`) 기본 cwd 추방 → `~/.jagya/scratch/`**:
    - `ENV_SYNC`로 `jagyaHome`·`scratchDir`를 렌더러에 노출(`src/kernel/shared/types.ts`, `electron/kernel/index.ts`), 미지정 새 채팅·런처·터미널·Git·Codex의 기본 폴백을 `os.homedir()`에서 `~/.jagya/scratch/`로 변경하고 `ChatPaneView`에 `임시 작업공간` 표시 추가.
  - **로그인 셸 환경 캐시 & `~/.jagya/bin/rg` 자동 주입 (`shellPath.ts`, `jagyaMigration.ts`)**:
    - `~/.jagya/bin`을 `discoverUserToolchainPaths()` 최우선에 배치하고, 기존 설치된 `rg`를 `~/.jagya/bin/rg`로 자동 연결(깨진 심링크만 안전 교체)하며 T3식 `shell-environment-cache.json` 비동기 갱신·로드 추가.
- **검증**
  - **독립 읽기 전용 교차 감사(`r1-jagya-audit`)**: P0 0건 · P1 6건(Pi `.vault` 루트 ID 무효화, SQLite WAL 복사 중단 누락, Pi 워커 `JAGYA_HOME` 누락, 심링크 민감경로 우회, 상위 심링크 외부 쓰기/게이트 탈출, 중첩 `JAGYA_HOME` 자기참조 재귀) · P2 4건(깨진 `rg` 링크 미복구, import 시점 정적 경로 상수, 런처 `homeDir` 주입 우회, Linux `XDG_CONFIG_HOME` 이관 누락) 전량 수정 및 회귀 테스트 추가.
  - `npx tsc --noEmit`: 통과 (`0 errors`).
  - `npm run build` (`build:electron` + `build:web`): 통과.
  - `npm test`: **613 / 613 통과** (`0 fail`, 63 suites; 신규 `tests/jagya-home.test.ts`, `tests/jagya-scratch-cwd.test.ts` + Pi/세션 회귀 테스트 포함).
  - 미확인: 현재 실행 중인 기존 `/Applications/제제이야.app`을 종료 후 새 빌드로 재기동해 실제 `~/.jagya/` 첫 이관 부팅을 수행하는 단계는 사용자 재실행 시 자동 확인.
- **근거**　[`PROJECT_MAP.md`](PROJECT_MAP.md), [`electron/plugins/shared/jagyaPaths.mjs`](electron/plugins/shared/jagyaPaths.mjs), [`electron/plugins/shared/jagyaMigration.ts`](electron/plugins/shared/jagyaMigration.ts), [`electron/plugins/shared/shellPath.ts`](electron/plugins/shared/shellPath.ts), [`tests/jagya-home.test.ts`](tests/jagya-home.test.ts), [`tests/jagya-scratch-cwd.test.ts`](tests/jagya-scratch-cwd.test.ts).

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

---

## 2026-12-25 · 메모리·생명주기 정책 전면 개편: 고정 예산·강제 개입 제거, macOS 실측 기반 누수·부팅 스파이크·재렌더 근본 개선

- **목적**　임의의 2 GB 숫자에 맞추려 둔 고정 RSS 워치독·창 숨김 강제 동결·자동 세션 만료가 실제 macOS 물리 메모리(`phys_footprint`)를 1.7×~3.5× 과대 계상하는 `workingSetSize`/`RSS`에 의존해 사용자 경험과 작업 연속성을 훼손하는 문제를 실측으로 규명하고, 성능·반응속도·연속성 최우선 구조로 전환했다.
- **변화**
  - **1순위 · 고정 예산 및 강제 개입 전면 제거 + OS 임계 압박 비파괴 대응**:
    - `electron/kernel/index.ts`: `workingSetSize` RSS 워치독(`1,800 MB`)과 강제 HTTP 캐시 삭제를 제거하고, macOS `/usr/sbin/sysctl -n kern.memorystatus_vm_pressure_level`을 60초(배터리 120초, 절전/잠금 시 중단) 주기로 읽어 OS 임계 압박(`level >= 4`, 120초 쿨다운)일 때만 비파괴 `kernel:os-memory-critical` 이벤트를 발행하도록 교체.
    - `electron/plugins/macos-system-shell/index.ts`: 메뉴바 숨김 120초 뒤 강제 `kernel:memory-pressure` 발행 및 브라우저 캐시 삭제 제거.
    - `src/kernel/shared/types.ts`, `src/plugins/pane-webview/index.tsx`, `src/kernel/client/layoutStore.ts`: 웹뷰에 `'manual'` 절전 정책 도입(`startup-lazy`·수동 `탭 절전`·`keepAlive: 'group'`은 유지하되 시간/LRU/압박 자동 동결은 영구 제외), `startTabSweeper()`의 압박 이벤트 구독 제거, `restoreLayoutSnapshot()` 시 제거된 탭의 `onTabDispose` 호출 보강.
    - `src/plugins/pane-chat/chatStore.ts`, `client.tsx`, `AttachmentThumbnail.tsx`: `refreshActiveChats()`의 자동 `evictInactiveSessions()` 제거(열린 채팅 전원 유지), 썸네일 캐시(160개/48 MiB 상한 유지)는 `kernel:os-memory-critical`에서만 비우도록 전환.
    - `electron/plugins/agent-{agy,claude,codex,pi}/bridge.ts`, `electron/plugins/pane-terminal/index.ts`: 4대 엔진 기본 유휴 TTL을 `0`으로 변경(명시적 TTL 옵션·AGY 30분 활성 턴 정지 감지 `ANTIGRAVITY_IDLE_TIMEOUT_MS`·Pi 마지막 탭 종료 시 러너 회수·조회 전용 러너 30분 정리는 유지)하고, 터미널의 살아있는 15분 유휴 셸 강제 종료를 제거해 확정 종료(`exitCode`/`signalCode`) 및 깨진 파이프(`stdin.destroyed`)만 정리하도록 일원화.
  - **2순위 · 실측 확인된 중복 기동·객체 누수·CPU 낭비 개선**:
    - `electron/plugins/agent-agy/host.ts`, `bridge.ts`: 공유 `startupGate`(8초 상한·dispose 안전) + 단발성 프로브 직렬화 큐(`serializeProbe`) 도입 및 ACP `initialize` 응답의 `agentVersion` 캐싱 + 비동기 중복 제거(`detectVersionAsync`/`inFlightModels`)로 부팅 시 `agy(acp)`·`agy(usage)`·`agy(models)`·`agy --version` 동시 폭주 해소.
    - `electron/plugins/agent-agy/bridge.ts`, `processLineage.ts`: `evictedBindings`(64개 LRU)와 취소 안전 `tabCloseGen`(256개 상한, `openingTabs` 진행 중 키 퇴거 금지) 적용, `processLineage`의 죽은 PGID/SID 정리 시 미해결(`unresolved`) 자손의 마지막 PGID/SID 보존.
    - `src/plugins/pane-chat/client.tsx`, `chatStore.ts`: 위임 워커 옵저버(`delegatedObserver`) 탭 종료 시 워커·승인은 보존하되 렌더러 트랜스크립트 상태를 정리하고 미관측 `orch-child-*` 트랜스크립트 재생성을 차단; `activePromptTokens` 무누수 토큰으로 종료 후 지연 RPC 응답의 세션 재생성 차단.
    - `src/plugins/pane-chat/AssistantTurnView.tsx`: 500ms `setInterval(setNow)` 전체 턴 재렌더를 제거하고 스트리밍 중 DOM `textContent`만 1초 주기로 직접 갱신하는 `ElapsedTicker` 도입.
- **검증**
  - **독립 읽기 전용 교차 감사(`r2-mem-policy-audit`)**: Critical 0 · High 3(부팅 직렬화 렌더러/포커스 우회, `tabCloseGen` 퇴거로 인한 취소 무효화 가능성, 위임 옵저버 렌더러 상태 미정리) · Medium 4(종료 후 지연 RPC 재생성, 미해결 자손 계보, 스냅샷 복원 탭 미정리, 터미널 깨진 파이프 처리) · Low 3 전량 수정 및 회귀 테스트 26건 추가.
  - **빌드 & 전수 테스트**: `npx tsc --noEmit` (`0 errors`), `npm run build` PASS, `npm test` **588 / 588 통과** (`0 fail`, 63 suites), `node scripts/verify-engines.mjs` 4/4 PASS.
  - **실측 전/후 비교 (macOS `footprint --swapped` + `vmmap --summary`, 격리 `--user-data-dir`)**:
    - 부팅 `t=6s`: 개선 전 `519.6 MB phys_fp` → 개선 후 `397.0 MB phys_fp` (**−122.6 MB**). 단발성 프로브 직렬화 반영 후 `0~16s` 추적에서 `agy(acp)` → `agy(usage)` → `agy(models)` 순차 실행 확인(`max_concurrent_agy=2`, 단발성 겹침 **0건**, `agy --version` 미호출).
    - 5분 실제 GUI 장시간 운용: `t=120s` `304.0 MB` → `t=180s` `304.0 MB` → `t=240s` `304.0 MB` → `t=300s` **`302.0 MB phys_fp`** (`RSS 668.2 MB`, `RSS/fp 2.21×`, `macOS_pressure=1`, 3분간 유휴 CPU 누적 `0.36초 ≈ 0.2%`, 누수 징후 0건).
    - 4대 엔진 + 제제이야 GUI + 터미널 동시 상주(90초 유지, 14프로세스): `t+10s` `568.9 MB` → `t+45s` `560.9 MB` → `t+90s` **`571.9 MB phys_fp`** (`RSS 1,139.0 MB`, `RSS/fp 1.99×`; 내장 `agy(acp) 81 MB` · `codex app-server 30 MB` · `claude stream-json 75 MB` · `pi-worker SDK 107 MB` · `pty_helper+zsh 12 MB`), 강제 만료 0건, 정상 종료 후 잔류 프로세스 **0건**(`14 → 0`).
  - **이전 판단에서 달라진 점**: Sprint 1의 "2 GB 현실 예산(1,800 MB RSS 워치독 + 10~20분 유휴 TTL)" 판단을 폐기하고, 실측 근거에 따라 "고정 예산·자동 만료 폐기 + OS 임계 압박 비파괴 대응 + 생명주기·누수 정밀 관리"로 정책을 확정했다.
- **남은 과제**
  - 일상 다일(multi-day) 실사용 및 다수 무거운 SPA 웹뷰 장기 유지 시 `phys_footprint` 추이 관찰.
  - Sprint 2 `pi-harness-lab` 회귀 9문제 + held-out A/B 실측.
- **근거**　[`PROJECT_MAP.md`](PROJECT_MAP.md), [`electron/kernel/index.ts`](electron/kernel/index.ts), [`electron/plugins/agent-agy/host.ts`](electron/plugins/agent-agy/host.ts), [`electron/plugins/agent-agy/bridge.ts`](electron/plugins/agent-agy/bridge.ts), [`electron/plugins/agent-agy/processLineage.ts`](electron/plugins/agent-agy/processLineage.ts), [`electron/plugins/pane-terminal/index.ts`](electron/plugins/pane-terminal/index.ts), [`src/plugins/pane-chat/AssistantTurnView.tsx`](src/plugins/pane-chat/AssistantTurnView.tsx), [`tests/claude-codex-2gb-parity.test.ts`](tests/claude-codex-2gb-parity.test.ts), [`tests/backend-leaks-and-defaults.test.ts`](tests/backend-leaks-and-defaults.test.ts), [`tests/pane-hibernation-memory.test.ts`](tests/pane-hibernation-memory.test.ts), [`tests/ux-continuity-lifecycle.test.ts`](tests/ux-continuity-lifecycle.test.ts).
