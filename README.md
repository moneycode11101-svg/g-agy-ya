<div align="center">
  <img src="assets/icon.png" alt="제제이야 (g-agy-ya)" width="92" />
  <h1>제제이야 · g-agy-ya</h1>
  <p><strong>Antigravity · Claude Code · Codex · Pi — 네 에이전트를 한 팀으로 묶는 오픈소스 데스크톱 워크스페이스</strong></p>
  <p>
    파일 기반 워크플로우 라우팅, 다중 계정 격리, 세션 X-Ray, 무한 분할 워크스페이스까지.<br />
    텔레메트리 없이 내 Mac에서 로컬로 실행합니다.
  </p>
  <p>
    <a href="https://github.com/moneycode11101-svg/g-agy-ya/releases/tag/v0.4.0"><img src="https://img.shields.io/badge/version-v0.4.0-6554c0?style=flat-square" alt="v0.4.0" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-2563eb?style=flat-square" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/telemetry-none-16a34a?style=flat-square" alt="Zero telemetry" />
    <img src="https://img.shields.io/badge/tests-485%20passing-0f766e?style=flat-square" alt="485 tests passing" />
  </p>
  <p>
    <a href="README.en.md">English</a> ·
    <a href="#quick-start">빠른 시작</a> ·
    <a href="#workflow-hub">Workflow Hub</a> ·
    <a href="#pi-and-accounts">4대 엔진 &amp; Pi</a> ·
    <a href="#session-xray">세션 X-Ray</a> ·
    <a href="CHANGELOG.md">변경 이력</a>
  </p>
</div>

<br />

<img src="docs/demos/split-workspace.gif" alt="에이전트 채팅, 브라우저, 터미널을 무한 분할로 배치한 제제이야 워크스페이스" width="100%" />

<br />

## 한눈에 보기

| 영역 | 무엇이 다른가 |
| --- | --- |
| **Workflow Hub (`⌘⇧L`)** | `~/.gemini/config/workflows/*.md` 실파일로 팀 규칙·작업 폴더·모델 폴백 체인을 정의하고 채팅마다 즉시 전환 |
| **4대 엔진 + 다중 계정** | **Antigravity · Claude Code · Codex · Pi**를 한 창에서 병렬 실행. Codex `CODEX_HOME` 격리 & Pi 키체인 암호화 |
| **읽기 전용 리드 & 협업** | 직접 수정·셸을 차단하는 **오케스트레이터 네온(읽기전용)**과 8종 내장 워커 + 커스텀 에이전트 ID 라우팅 |
| **세션 X-Ray & 복구** | 우측 플랫 X-Ray 패널에서 시스템 프롬프트·컨텍스트 와플·워커 `.runs` 로그를 실시간 추적, 자동 압축·한도 재개 |
| **조용한 무한 분할 & 익스텐션** | ActivityRail + 2단 컴포저 + 내장 브라우저·PTY 터미널·Git Diff·아티팩트 + **익스텐션 허브 (`⌘⇧P`)** |

---

<a id="quick-start"></a>

## 빠른 시작

Node.js **22 이상**(Pi 사용 시 **22.19 이상**)과 내장 터미널용 `python3`, 그리고 사용할 에이전트 CLI를 하나 이상 준비하세요.

```bash
git clone https://github.com/moneycode11101-svg/g-agy-ya.git
cd g-agy-ya
npm install && npm start
```

| 엔진 | 설치 / 인증 방식 |
| --- | --- |
| **Antigravity** | `agy` (공식 로그인 사용) |
| **Claude Code** | `npm install -g @anthropic-ai/claude-code` |
| **OpenAI Codex** | `npm install -g @openai/codex` (프로필별 `CODEX_HOME` 자동 격리) |
| **Pi SDK (1.10.0)** | `npm install -g @earendil-works/pi-coding-agent` (앱 내 ChatGPT 구독 직접 연결) |

<details>
<summary><strong>계정 격리 · 전송 대기열 · Pi 로컬 미디어 설정 안내</strong></summary>

#### 다중 계정과 탭 격리
- 사이드바 하단 **계정 관리**에서 엔진·프로필·작업 폴더·전송 방식을 설정합니다. 프로필 이름은 영문/숫자로 시작해 `-`, `_` 포함 최대 32자까지 지정할 수 있습니다.
- **Codex**는 관리 계정마다 `~/.codex-workers/<이름>`을 별도 `CODEX_HOME`으로 격리합니다. 기존 기본 경로 세션도 그대로 열립니다.
- **Pi**는 앱 안에서 ChatGPT 구독으로 직접 로그인하며, 인증 정보는 OS 키체인으로 암호화하고 대화 기록은 계정별 디렉터리에 분리 저장합니다. (다른 로그인이 `1455` 포트를 점유 중이면 먼저 완료하세요.)
- 새 탭마다 입력창 위에서 계정을 고를 수 있으며, 첫 메시지를 보내면 해당 탭에 계정이 고정됩니다. 같은 저장소를 병렬 편집할 때는 Git 워크트리 사용을 권장합니다.

#### 대기열과 전송 키
- **대기열** 모드에서는 응답이 끝날 때마다 메시지를 하나씩 순차 전송합니다.
- 응답 생성 중에도 `⌘Enter`(기본 전송 키가 `⌘Enter`이면 `⌘⇧Enter`)로 즉시 대기열에 넣을 수 있습니다. 초안과 대기열은 현재 앱 세션 동안 유지됩니다.

#### Pi 로컬 영상·음성 분석 (`mm-pi-media`)
- 선택 확장 `mm-pi-media`를 `pi install /path/to/mm/pi-media`로 설치하고 `ffmpeg` / `ffprobe`를 준비하면 **계정 관리 → 보안과 도구**에서 상태를 확인할 수 있습니다.
- 작업 폴더 안의 영상을 첨부하면 `video_read`가 프레임을 추출하고 `audio_read`가 원음을 전달해 립싱크·타임라인 분석을 수행합니다. 긴 영상은 시간 구간을 지정해 요청하세요.

</details>

---

<a id="workflow-hub"></a>

## 1. Workflow Hub — 파일 기반 멀티에이전트 팀 (`⌘⇧L`)

<img src="docs/demos/multi-model.gif" alt="멀티모델 선택과 에이전트 간 협업 위임" width="100%" />

프롬프트와 모델 조합을 매번 수동으로 맞추지 않고, **`WORKFLOW.md` 파일 하나**로 팀 전체의 작업 방식과 라우팅을 선언합니다.

- **실파일 CRUD & 즉시 전환** — `~/.gemini/config/workflows/*.md`에 YAML 프론트매터(`cwd`, `addDirs`, `mode`, 슬롯별 모델 체인)와 실행 규칙 본문을 저장하고, 좌측 워크플로우 패널이나 채팅 컴포저에서 한 번에 전환합니다.
- **역할별 라우팅 + 모델 폴백 체인** — `Lead`, `Web Search`, `Explore`, `Maintainer` 슬롯과 8종 내장 워커(**Worker · Heavy Worker · Reviewer · Advisor · Security · Front Worker · Computer Use · Media**) 및 사용자 정의 커스텀 에이전트 ID마다 우선순위 모델 체인을 지정합니다. 체인은 `quotaRouter`와 연결되어 쿨다운·한도 도달 시 다음 모델로 자동 폴백합니다.
- **읽기 전용 Neon 오케스트레이터** — `오케스트레이터 네온 · 읽기전용` (Medium / High / XHigh)은 직접 파일 수정과 셸 실행을 차단하는 코디네이터 가드를 적용해, 리드가 계획·검증·위임에만 집중하도록 분리합니다.
- **협업 모드 & 벤치마크 (`⌘⇧O`)** — **단독 / 효율 / 성능** 모드와 대안 가설 병렬 탐색(**Moonshot**), 14개 조합 내장 벤치마크·파레토 맵·실시간 워커 제어, 프로젝트 스크립트·진입점 자동 전파를 제공합니다.

---

<a id="pi-and-accounts"></a>

## 2. 4대 엔진 통합과 Pi 실전 하네스

단순 CLI 래퍼가 아니라, 긴 실전 코딩·리서치·멀티모달 작업에서 토큰과 실패 비용을 줄이도록 하네스 레벨까지 통합했습니다.

- **9종 작업 전문 모드 (Pi Specialties)** — `design`, `stem`, `neural`, `twin`, `harness`, `coding`, `media`, `writing`, `marketing` 작업별 검증 절차만 선택적으로 주입해 불필요한 지시문 낭비를 줄입니다.
- **프롬프트 캐시 & 온디맨드 도구 로딩** — 턴과 워커 재시작 사이 도구 선언과 요청 프리픽스를 유지해 캐시 적중률을 보호합니다. 시작 시 필수 읽기·탐색 도구만 올리고 편집·스킬·미디어 도구는 필요할 때 로드합니다.
- **대형 출력·빌드·스트림 내구성** — 대용량 결과 페이징, 긴 에러 로그 자동 접기(링커 경고·노트 필터링 포함), 격리된 빌드 캐시, 이벤트 기반 백그라운드 잡, 무응답 스트림 자동 복구, 인라인 권한 승인 바를 기본 지원합니다.

---

<a id="session-xray"></a>

## 3. 세션 X-Ray · Token Band · 맥락 복구

<img src="docs/demos/token-band.gif" alt="실시간 Token Band와 통합 사용 한도 보드" width="100%" />

- **세션 X-Ray (우측 플랫 패널)** — 현재 대화의 기록된 시스템 프롬프트·섹션·도구 목록, **컨텍스트 와플 모달**, 위임 드롭다운, 그리고 워크플로우 워커 실행 이력(`.runs` JSONL)을 한눈에 검사합니다.
- **조용한 Token Band & 통합 한도 보드 (`⌘⇧U`)** — 2단 컴포저 위의 1줄 Token Band를 눌러 컨텍스트 점유율·캐시 적중률·생성 속도(`tok/s`)·압축 상태를 확인합니다. 한도 보드에서 프로바이더·계정별 5시간/주간 잔여량을 비교하고 20% 이하 경고와 한도 초기화 후 자동 재개를 활용하세요.
- **맥락 보존 & 앱-CLI 양방향 동기화** — 자동/유휴 압축과 컨텍스트 초과 복구를 지원하며, 재개 실패를 빈 세션으로 숨기지 않습니다. CLI와 앱 간 최신 대화 기록과 사용량을 동기화하고, Antigravity 작업 로그 폭증과 불필요한 SSD 쓰기도 감시·완화합니다.

---

## 4. 조용한 무한 분할 워크스페이스 & 익스텐션 허브 (`⌘⇧P`)

<img src="docs/demos/plugin-philosophy.gif" alt="UI X-Ray와 플러그인 기반 확장 구조" width="100%" />

- **ActivityRail + 2-Layer UI** — 좌측 활동 막대(`대화` · `워크플로우` · `익스텐션`), 프로젝트별 세션 그룹핑, 오케 계층 트리, 보더리스 패널과 자동 숨김 스크롤바로 시선 분산을 줄였습니다.
- **한 창에서 작성부터 리뷰까지** — 채팅·내장 브라우저(요소/콘솔 첨부)·PTY 터미널·Git Diff(워크트리 & 줄별 코멘트)·아티팩트 뷰어·인라인 Generative UI·세션 간 피어 메시징과 `/btw` 빠른 질문을 무한 분할과 탭 도킹으로 배치합니다.
- **익스텐션 허브 (`⌘⇧P`) & UI X-Ray** — 내장 기능, 로컬 핫리로드 플러그인, 어댑터별 MCP 커넥터를 한곳에서 관리합니다. [샘플 플러그인](examples/sample-focus-timer)으로 직접 확장할 수 있으며, [Korean Pack](bundled-plugins/korean-pack) · [Token Band](bundled-plugins/token-band) · [Generative UI](bundled-plugins/generative-ui)를 기본 제공합니다.

---

## v0.4.0 · 2026-12-21

**71개 커밋**이 반영된 통합 릴리스: `WORKFLOW.md` 기반 Workflow Hub · 읽기 전용 Neon 오케스트레이터 · Pi 구독 격리 & 9종 전문 하네스 · 세션 X-Ray & 컨텍스트 와플 모달 · ActivityRail & 익스텐션 허브 · 2-Layer 조용한 UI 개편. 자동화 테스트 **328 → 485개 (63 suites)**.

[전체 변경 이력 보기 →](CHANGELOG.md)

<details>
<summary><strong>macOS 단축키</strong></summary>

| 단축키 | 동작 |
| --- | --- |
| `⌘N` / `⌘W` / `⌘⇧W` | 새 채팅 / 현재 탭 닫기 / 현재 분할 창의 비고정 탭 모두 닫기 |
| `⌘D` / `⌘⇧D` | 오른쪽으로 분할 / 아래로 분할 |
| `⌘T` / `⌘⇧T` / `⌘⇧G` | 내장 브라우저 / PTY 터미널 / Git Diff |
| `⌘⇧L` / `⌘⇧O` | Workflow Hub / 멀티모델 협업 대시보드 |
| `⌘⇧U` / `⌘⇧P` | 통합 한도 보드 / 익스텐션 허브 |
| `⌘K` / `⌘B` / `⌘,` / `⌘⇧N` | 커맨드 팔레트 / 좌측 사이드바 / 설정 / 새 프로젝트 |

</details>

<details>
<summary><strong>개발 · 테스트 · 업데이트</strong></summary>

Electron · React 19 · TypeScript · Vite · Zustand 기반입니다.

```bash
npm run dev              # 개발 모드 실행
npm run build            # Electron + 웹 프로덕션 빌드
npm test                 # 485개 자동화 테스트 실행
npm run install:plugins  # 번들 플러그인 재설치
```

Git으로 클론한 환경에서는 상단 업데이트 배지(`app-updater`)로 최신 릴리스를 내려받고 빌드·재시작까지 한 번에 진행할 수 있습니다. 터미널에서 직접 업데이트하려면:

```bash
git pull --ff-only && npm install && npm start
```

</details>

## 프라이버시 & 라이선스

앱 자체의 사용량 추적이나 자체 서버를 통한 대화 중계는 전혀 없습니다. 프롬프트와 첨부는 사용자가 연결한 모델 제공자(Google · Anthropic · OpenAI)로만 전달되며, 업데이트 확인 시에만 GitHub Releases API에 접속합니다.

독립 오픈소스 프로젝트이며 Google, Anthropic, OpenAI의 공식 앱이 아닙니다. [MIT License](LICENSE)

유용하게 쓰고 계신다면 GitHub **Star**로 응원해 주세요. 버그 제보와 기능 제안은 [Issues](https://github.com/moneycode11101-svg/g-agy-ya/issues)에서 언제든 환영합니다.
