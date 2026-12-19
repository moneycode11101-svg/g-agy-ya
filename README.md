<div align="center">
  <img src="assets/icon.png" alt="g-agy-ya" width="96" />
  <h1>제제이야 · g-agy-ya</h1>
  <p><strong>여러 AI 에이전트를 한 팀으로.</strong></p>
  <p>Antigravity · Claude Code · Codex를 한 창에서 협업시키고,<br />
  Pi로 구독 모델을 직접 쓰고 사용 한도까지 관리하는 오픈소스 데스크톱 워크스페이스.</p>
  <a href="CHANGELOG.md"><img src="https://img.shields.io/badge/version-v0.3.0-6554c0?style=flat-square" alt="v0.3.0" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/telemetry-none-16a34a?style=flat-square" alt="No telemetry" />
  <p><a href="README.en.md">English</a> · <a href="#quick-start">빠른 시작</a> · <a href="CHANGELOG.md">변경 이력</a> · <a href="https://github.com/moneycode11101-svg/g-agy-ya/issues">Issues</a></p>
</div>

<img src="docs/demos/split-workspace.gif" alt="에이전트 채팅, 브라우저, 터미널을 자유롭게 분할하는 제제이야" width="100%" />

**멀티모델 병렬 위임 · 쿼타 최적화 · 세션 복구 · 플러그인 기반 무한 분할**

<a id="quick-start"></a>

## 빠른 시작

사용할 엔진 하나와 Node.js 22 이상을 준비하세요. Pi는 Node.js 22.19 이상이 필요합니다. 내장 터미널에는 `python3`가 필요합니다.

```bash
git clone https://github.com/moneycode11101-svg/g-agy-ya.git
cd g-agy-ya
npm install && npm start
```

| 에이전트 | 설치 |
| --- | --- |
| Antigravity | `agy` |
| Claude Code | `npm install -g @anthropic-ai/claude-code` |
| OpenAI Codex | `npm install -g @openai/codex` |
| Pi SDK (1.10.0) | `npm install -g @earendil-works/pi-coding-agent` |

공식 CLI는 각 서비스의 로그인을 사용합니다. Pi는 계정 관리에서 직접 연결한 ChatGPT 구독을 사용합니다.

### 첫 설정과 계정 전환

첫 화면 또는 사이드바 하단 **계정 관리**에서 엔진, 계정, 작업 폴더와 전송 방식을 고르세요. 프로필 이름은 영문이나 숫자로 시작하고 `-`, `_`를 포함해 32자까지 쓸 수 있습니다. **추가 및 로그인**을 누르고 브라우저에서 계정을 직접 확인하세요. 취소한 로그인은 같은 이름으로 다시 시도할 수 있습니다.

- **Codex**는 `~/.codex-workers/<이름>`마다 별도 `CODEX_HOME`을 씁니다. 기존에 프로필 없이 저장한 대화는 원래 기본 경로에서 엽니다.
- **Pi**는 ChatGPT 구독으로 따로 로그인합니다. 앱은 계정별 인증을 운영체제 키체인으로 암호화하고, 대화 기록은 별도 폴더에 저장합니다. 기록에는 질문과 이미지가 남을 수 있습니다. 기존 CLI의 인증 파일을 복사할 필요가 없습니다. 키체인을 쓸 수 없으면 잠금을 풀고 다시 시도하세요. 다른 로그인이 1455 포트를 사용 중이면 먼저 마쳐 주세요.
- **여러 계정**을 동시에 쓸 때는 새 탭마다 입력창 위에서 계정을 고르세요. 첫 전송 후 해당 탭에 계정이 고정됩니다. 같은 파일을 병렬로 편집할 때는 별도 작업 트리를 사용하세요.
- **대기열**을 선택하면 답변이 끝날 때마다 한 메시지씩 보냅니다. 응답 중에는 `⌘Enter`로 항상 대기열에 넣을 수 있습니다. 기본 전송 키가 `⌘Enter`이면 `⌘⇧Enter`를 씁니다. 초안과 대기열은 앱을 종료하면 사라집니다.

### Pi에서 긴 대화와 영상 다루기

입력창의 사용량 표시를 누르면 현재 문맥과 Pi의 자동 압축 기준을 확인할 수 있습니다. `/compact`로 직접 요약할 수도 있습니다. 요약에는 구독 사용량이 들 수 있으며 압축 직후의 문맥은 다음 응답까지 추정치입니다. Pi는 직접 대화를 지원합니다. 셸 명령은 매번 승인을 요청합니다. 승인한 명령에는 운영체제 사용자 권한이 적용됩니다.

Pi는 파일 읽기, 폴더 목록, 파일 찾기와 현재 모드에서 허용하는 셸 또는 텍스트 검색 도구를 처음부터 준비합니다. 편집, 스킬, 미디어 등은 필요할 때 추가합니다. 같은 대화를 다시 열면 현재 모델과 권한에 맞는 도구만 복원합니다. ‘이번만 허용’으로 받은 승인은 다음 작업에 재사용하지 않습니다.

선택 사항인 로컬 `mm-pi-media` 확장은 `pi install /path/to/mm/pi-media`로 설치하고 FFmpeg와 ffprobe를 준비하세요. **계정 관리 → 보안과 도구**에서 설치를 확인할 수 있습니다. 작업 폴더 안의 영상을 첨부하고 GPT-6.3 Astra에 “처음 6초를 4fps로 보고 같은 구간을 들어서 입과 소리가 맞는지 알려 줘”처럼 요청하세요. `video_read`는 표본 프레임을 추출하고 `audio_read`는 원음을 보냅니다. 긴 영상은 구간을 지정하세요.

## 핵심 기능

### 1. 에이전트가 에이전트를 부린다

<img src="docs/demos/multi-model.gif" alt="세 프로바이더의 모델과 추론 강도를 선택하고 나란히 사용" width="100%" />

로컬 MCP 기반 L3 오케스트레이터로 에이전트 간 협업을 제어합니다.

| 모드 | 동작 |
| --- | --- |
| 단독 | 선택한 에이전트가 직접 처리 |
| 효율 | 필요한 작업만 위임 |
| 성능 | 결과의 품질을 우선해 협업 |

**Moonshot**을 켜면 별도의 워커가 대안 가설을 병렬로 탐색합니다. **Quota Optimizer**는 계정별 잔여 한도를 고려해 위임하고, 오케스트레이션 화면(`⌘⇧O`)에서는 14개 조합의 내장 벤치마크·파레토 맵·실행 중인 워커를 확인할 수 있습니다. 사이드바의 오케 계층으로 리드와 워커의 관계, 막힌 작업까지 추적하세요.

### 2. 토큰부터 세션 복구까지

<img src="docs/demos/token-band.gif" alt="실시간 토큰 밴드와 통합 사용 한도 보드" width="100%" />

- **Token Band** — 컨텍스트 사용량, 캐시 적중률, 생성 속도(`tok/s`), 턴·도구별 토큰 증분과 압축 상태를 실시간으로 표시합니다.
- **통합 한도 보드** (`⌘⇧U`) — 세 프로바이더의 5시간·주간 한도를 비교하고 잔여량 20% 이하를 경고합니다.
- **Context Recovery** — 세 프로바이더의 자동·유휴 압축과 컨텍스트 초과 시 복구를 지원합니다. 압축 성공 후 같은 세션에서 작업을 이어가며, 재개 실패를 빈 대화로 숨기지 않습니다.
- **Limit Auto-Resume** — 한도 거절과 초기화 시각이 확인되면 자동 재개를 예약합니다. 앱과 CLI 간 최신 대화 기록도 동기화합니다.

### 3. 코드 작성부터 결과 검토까지 한 창에서

| 기능 | 활용 |
| --- | --- |
| 무한 분할 · 탭 도킹 | 채팅을 옆으로, 브라우저를 아래로. 작업에 맞춰 배치 |
| 브라우저 · PTY 터미널 | 개발 서버 실행, 결과 미리보기, 웹 요소·콘솔 출력을 리뷰에 첨부 |
| Git Diff · 워크트리 | 변경 코드 확인 및 줄 단위 코멘트 |
| 세션 협업 | `start_session`, 피어 메시징, 대화 멘션, 별도 `/btw` 질문 |
| 아티팩트 · Generative UI | 코드·Markdown 미리보기, 이미지 확대, 채팅 안에서 인터랙티브 HTML 실행 |

### 4. 앱 자체가 플러그인 플랫폼

<img src="docs/demos/plugin-philosophy.gif" alt="UI X-Ray로 화면의 플러그인을 확인하고 Plugin Studio에서 전환" width="100%" />

**UI X-Ray** (`⌘⇧X`)로 화면의 각 부분을 어떤 플러그인이 담당하는지 확인하고, **Plugin Studio** (`⌘⇧P`)에서 재시작 없이 켜고 끕니다. [샘플 플러그인](examples/sample-focus-timer)으로 직접 확장할 수도 있습니다.

기본 제공 플러그인: [Korean Pack](bundled-plugins/korean-pack) · [Token Band](bundled-plugins/token-band) · [Generative UI](bundled-plugins/generative-ui)

## v0.3.0 · 2026-12-14

세션 맥락 보존 · 최신 기록 동기화 · 오케스트레이션 계층 · 고정 탭 보호 · Antigravity 로그 폭증 감시 및 디스크 쓰기 완화. 자동화 테스트 **136 → 328개**.

[전체 변경 이력 →](CHANGELOG.md)

<details>
<summary><strong>macOS 단축키</strong></summary>

| 단축키 | 동작 |
| --- | --- |
| `⌘N` / `⌘W` | 새 채팅 / 현재 탭 닫기 |
| `⌘D` / `⌘⇧D` | 오른쪽 / 아래로 분할 |
| `⌘T` / `⌘⇧T` / `⌘⇧G` | 브라우저 / 터미널 / Git Diff |
| `⌘⇧U` / `⌘⇧O` | 한도 보드 / 오케스트레이터 |
| `⌘⇧P` / `⌘⇧X` | Plugin Studio / UI X-Ray |
| `⌘⇧W` | 현재 분할 창의 비고정 탭 모두 닫기 |
| `⌘K` / `⌘B` / `⌘,` / `⌘⇧N` | 커맨드 팔레트 / 사이드바 / 설정 / 새 프로젝트 |

</details>

<details>
<summary><strong>개발 및 업데이트</strong></summary>

Electron · React · TypeScript · Vite 기반입니다.

```bash
npm run dev              # 개발 모드
npm test                 # 자동화 테스트
npm run install:plugins  # 번들 플러그인 재설치
```

Git으로 설치했다면 `app-updater`를 통해 인앱 업데이트를 사용할 수 있습니다. 자동 확인을 끄려면 Plugin Studio에서 해당 플러그인을 비활성화하세요.

</details>

## 프라이버시 & 라이선스

앱 자체의 사용 추적이나 자체 서버를 통한 대화 중계는 없습니다. 모델에 전송하는 프롬프트와 첨부는 해당 서비스에서 처리되며, 업데이트 확인은 GitHub에 접속합니다.

독립적인 오픈소스 프로젝트이며 Google, Anthropic, OpenAI의 공식 앱이 아닙니다. [MIT License](LICENSE)

프로젝트가 유용하다면 GitHub에 Star를 남겨주세요. 버그와 기능 제안은 [Issues](https://github.com/moneycode11101-svg/g-agy-ya/issues)에서 환영합니다.
