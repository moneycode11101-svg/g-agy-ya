---
name: generative-ui
description: 제제이야 채팅창 인라인(<agent-embed>)과 우측 아티팩트 패인에서 직접 클릭·드래그·조작 가능한 인터랙티브 HTML 목업, 위젯, 다이어그램, 데이터 시각화를 렌더링한다. 사용자가 "인터랙티브 UI", "목업부터", "직접 눌러보게", "시각화/시뮬레이터"를 요청할 때 사용한다.
---

# Generative UI (제제이야 내장 인터랙티브 HTML 렌더링)

제제이야는 순정 반중력앱과 동일한 샌드박스 `iframe` 엔진으로 자체 완결형 `.html` 아티팩트를 **채팅 인라인** 또는 **우측 단독 패인**에서 라이브로 렌더링한다.

## 1. 기본 흐름
1. 자체 완결형 `.html` 파일(인라인 CSS/JS 또는 아래 허용 Tailwind 스크립트)을 아티팩트/스크래치 경로에 작성한다.
2. **채팅 인라인 임베드**: 응답 본문에 아래 태그를 넣으면 채팅창 안에 직접 조작 가능한 라이브 위젯이 렌더링된다.
   ```html
   <agent-embed src="file:///절대경로/mockup.html"></agent-embed>
   ```
3. **단독 패인 열기**: 일반 마크다운 링크 `[mockup.html](file:///절대경로/mockup.html)`을 함께 제공하면 클릭 시 우측 아티팩트 패인에서 전체 높이의 라이브 인터랙티브 미리보기(`미리보기 | 원본`)로 열린다.

## 2. CSP 및 스타일 제약
- **허용 스크립트**: 인라인 `<script>`와 Tailwind 런타임(`<script src="https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js"></script>`)만 허용되며, 외부 CDN·`fetch`·WebSocket·중첩 `iframe`은 차단된다.
- **자동 주입 테마 변수**: 호스트가 `--background`, `--content`, `--card`, `--sidebar`, `--card-border`, `--border`, `--foreground`, `--muted-foreground`, `--primary`, `--primary-foreground`, `--secondary`, `--accent`, `--link`, `--success`, `--warning`, `--error`, `--chart-1`~`--chart-6`을 자동 주입하고 라이트/다크 전환 시 `window`에 `themechange` 이벤트를 보낸다.
- **높이 규칙**: 인라인 임베드는 좁은 폭 최대 450px, 넓은 폭 최대 800px에 자동 리사이즈된다(초과 시 펼치기 / 우측 패인 열기 버튼 제공). 최상위 컨테이너에 `100vh`·`h-screen`을 쓰지 않는다.
