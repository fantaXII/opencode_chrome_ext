# WSL OpenCode ↔ Chrome Extension 연동 가능성 및 Web Store 심사 검토

- 작성일: 2026-12-30
- 기준 버전: `v2.31.1`
- 관련 파일: `manifest.json`, `background.js`, `native-host/host.js`, `lib/quick-actions.mjs`, `PRIVACY.md`

---

## 1. 배경 및 검토 질문

WSL 터미널에서 실행 중인 OpenCode(TUI/CLI)가 설치된 `opencode_chrome_ext`를 활용해 다음 작업을 수행할 수 있는지 검토한다.

1. **기존 결과 재활용**: 크롬 확장에서 이미 요약·번역·시각화해 둔 내용을 WSL OpenCode에서 가져올 수 있는가?
2. **원격 기능 실행**: WSL OpenCode가 특정 페이지를 열고 크롬 확장의 기능(본문 읽기, 요약, 번역, 시각화 등)을 트리거해 결과를 받아올 수 있는가?
3. **세션 공유 여부**: 크롬 확장이 별도 `opencode serve` 서버를 띄우기 때문에 세션 공유가 안 되는 것 아닌가?
4. **Web Store 심사 영향**: 2번(WSL → 크롬 확장 원격 호출)을 구현할 경우 Chrome Web Store 심사를 통과하기 어려운가?

---

## 2. 한눈에 보는 결론

| 시나리오 | 현재 가능 여부 | 핵심 이유 |
|---|---|---|
| **1. 크롬 확장에서 이미 요약·번역·시각화해 둔 내용 가져오기** | **가능** *(일부 예외 있음)* | 서버 프로세스는 별도로 떠도 **같은 WSL + 같은 메이저 버전이면 세션 DB를 공유**함 |
| **2. WSL OpenCode가 페이지를 열고 크롬 확장 기능을 원격 실행해 결과 받기** | **현재 구조로는 불가** | 통신이 **Chrome → Native Host → OpenCode** 단방향이라 WSL에서 확장을 호출할 진입점이 없음 |
| **3. 2번 기능 추가 시 Chrome Web Store 심사** | **조건부 통과 가능** | 원격 코드 실행 차단, 읽기 전용 고정 액션, 기본 OFF Opt-in, 기존 권한 유지, `PRIVACY.md` 갱신 필요 |

---

## 3. 별도 서버와 세션 DB 공유 구조

크롬 확장은 터미널 TUI 작업을 방해하지 않도록 **확장 전용 `opencode serve` 프로세스**를 별도 포트(`4096`~`4105` 중 빈 포트)와 무작위 비밀번호(`OPENCODE_SERVER_PASSWORD`)로 따로 띄운다(`native-host/host.js`, `background.js`).

그러나 **서버 프로세스가 2개여도 세션 DB는 공유**된다(1.19.4 실측).

### 세션 DB가 공유되지 않는 예외
1. **실행 환경 불일치**: 크롬 확장은 Windows native OpenCode를 쓰고 터미널은 WSL OpenCode를 쓰는 경우 DB 위치가 달라 공유되지 않는다. → 확장 설정(⚙)에서 실행 환경을 `WSL`로 맞추면 해결된다.
2. **메이저 버전 불일치**: OpenCode `1.x`와 `2.x`는 세션 DB를 공유하지 않는다(`2.x` 첫 실행 시 1회 복사만 수행).

---

## 4. 시나리오 1: 이미 요약·번역·시각화해 둔 내용 가져오기

크롬 확장의 빠른 실행 버튼(`요약`, `핵심 3줄`, `번역`, 일반 `시각화`)은 현재 탭의 본문(`<page-content>`)을 추출해 프롬프트와 함께 OpenCode 세션 메시지로 전송하고, 모델이 마크다운/Mermaid 코드로 응답하는 구조다(`lib/quick-actions.mjs`).

### 가져올 수 있는 것
- 확장에서 생성한 요약·핵심 3줄·번역 텍스트
- 일반 시각화 응답에 포함된 Mermaid 다이어그램 원문 코드 및 슬라이드 마크다운
- 확장이 브라우저에서 추출해 전송한 페이지 본문(`<page-content>...</page-content>`)

위 데이터는 모두 **OpenCode 세션 기록(DB)에 그대로 저장**되므로, 같은 WSL 환경·같은 버전의 WSL OpenCode에서 해당 세션을 이어 열거나 다른 세션을 조회하는 도구/스킬/CLI/로컬 DB 조회를 통해 읽어올 수 있다.

### 가져올 수 없는 예외
1. **JIRA 이슈 관계도(1-A)** (`background.js` `jiraGraphs`):
   - JIRA 이슈 페이지에서 `시각화`를 누르면 OpenCode 서버·AI를 거치지 않고 브라우저 안에서 JIRA API를 직접 호출해 그래프를 만든 뒤 `chrome.storage.session.jiraGraphs`에만 저장한다.
   - OpenCode 세션 DB에는 기록되지 않으므로 WSL OpenCode에서 읽을 수 없다.
   - *확장 아이디어*: 필요 시 JIRA 그래프 JSON/Mermaid 요약을 OpenCode 세션 메시지나 로컬 파일로 함께 내보내는 옵션을 추가할 수 있다.
2. **렌더링된 SVG/PNG 이미지 자체**:
   - 세션 DB에는 Mermaid 소스 코드만 남으며, 실제 SVG/PNG 렌더링은 사이드패널 브라우저 내부에서 수행된다.

---

## 5. 시나리오 2: WSL OpenCode에서 크롬 확장 원격 호출

### 현재 불가능한 이유
- **단방향 통신 구조**: `sidepanel.js` → `background.js` → `chrome.runtime.sendNativeMessage` → `native-host/host.js` → `opencode serve` 단방향으로만 동작한다.
- **일회성 Native Host**: `native-host/host.js`는 Chrome에서 메시지를 보낼 때마다 새로 실행됐다가 응답 후 종료되며, 상시 대기하는 서버/데몬이 아니다.
- **외부 진입점 부재**: `manifest.json`에 `externally_connectable`이 없고, `background.js`에 `chrome.runtime.connectNative` 지속 연결이나 로컬 WebSocket 클라이언트가 없다.

### 크롬 확장을 거칠 때의 실질적 가치
- 로그인 없이 접근 가능한 공개 웹페이지는 WSL OpenCode가 직접 `webfetch` 등으로 읽어 요약·번역·Mermaid 시각화를 수행하면 된다(어차피 생성 자체는 동일한 OpenCode 모델이 담당).
- 크롬 확장을 거칠 때만 얻는 고유 가치는 **크롬에 로그인된 쿠키가 필요한 사내망·인증 페이지의 Readability 본문 추출**과 **브라우저 인증 기반 JIRA API 조회**다.

### 구현 시 아키텍처 방향
- 확장(`background.js`)이 `chrome.runtime.connectNative`로 상시 Native Host(또는 인증된 로컬 브릿지)와 연결을 유지한다.
- WSL OpenCode에는 이 브릿지와 통신하는 **MCP 서버**를 등록해 제한된 읽기 전용 도구를 노출한다.
  - 예: `read_active_tab()`, `open_and_read_page(url)`, `get_jira_graph(url)`
- 사용자 클릭 제스처 없이 백그라운드에서 페이지를 읽으려면 확장에 `<all_urls>`(또는 해당 사이트) 호스트 권한이 사전에 허용되어 있어야 한다.

---

## 6. 시나리오 2의 Chrome Web Store 심사 검토

원격 브릿지 기능 자체가 원천 금지되는 것은 아니며(유사한 AI/MCP 브라우저 브릿지 확장들이 스토어에 등록되어 있음), **설계에 따라 즉시 거절과 수동 심사 후 통과가 갈린다.**

### 6.1 현재 확장의 유리한 점
`manifest.json`에는 이미 다음 권한이 선언되어 있다.
- `nativeMessaging`, `tabs`, `scripting`
- `optional_host_permissions: ["<all_urls>"]`

따라서 `debugger` 권한을 추가하거나 `<all_urls>`를 필수 `host_permissions`로 격상하지 않고도 읽기 전용 브릿지 구현이 가능하다. (`debugger` 권한이나 필수 `<all_urls>` 추가 시 심사 강도와 거절 위험이 크게 높아진다.)

### 6.2 심사에서 걸리는 4가지 핵심 리스크와 대응 설계

| 위험 요소 | 거절되는 설계 (지양) | 통과 가능한 설계 (권장) |
|---|---|---|
| **1. 원격 코드 실행 (최고 위험)** | WSL/MCP에서 임의의 JS 문자열·셀렉터 스크립트를 전달받아 `executeScript`로 실행 | **확장에 내장된 고정 액션만 허용** (`read_page_readability`, `get_jira_graph`, `get_active_tab` 등). 외부 코드 문자열 전달 금지 |
| **2. 동의 없는 백그라운드 스크래핑** | 설치만으로 WSL에서 숨겨진 탭을 열어 로그인된 페이지 본문을 무단 수집 | **⚙ 설정 기본값 OFF (명시적 Opt-in)**, `<all_urls>`는 선택 권한 유지, 요청 수행 시 알림·배지 또는 도메인 승인 UI 제공 |
| **3. 개인정보처리방침 불일치** | `PRIVACY.md`의 *"메시지를 보내는 순간에 활성 탭에서만 읽습니다"* 문구를 수정하지 않음 | `PRIVACY.md`와 Web Store 대시보드 권한 사유에 *"사용자가 활성화한 경우 로컬 OpenCode CLI 요청으로 페이지를 읽을 수 있음"*을 명시 |
| **4. 단일 목적(Single Purpose) & 로컬 보안** | 범용 브라우저 RPA/자동 클릭 도구로 확장하거나 무인증 로컬 HTTP/WS 포트 개방 | **"로컬 OpenCode 에이전트와 브라우저 페이지 연동"** 범위로 한정(읽기 전용), `nativeMessaging`(`connectNative`) + 로컬 토큰 인증 사용 |

### 6.3 현실적인 심사 영향 및 고려 사항
- **수동 심사 전환**: `nativeMessaging` + `scripting` + 선택적 `<all_urls>`에 외부 트리거가 결합되면 자동 승인 대신 **수동 심사(수일~1~2주)**로 전환될 가능성이 높다.
- **시연 자료 준비**: 심사관이 Native Host 연동을 직접 재현하기 어려우므로, Opt-in 설정 화면과 실제 동작을 담은 짧은 설명·스크린캐스트를 심사 노트에 첨부하는 것이 안전하다.
- **MV3 Service Worker 수명**: `connectNative` 포트가 유휴 상태나 크롬 정책으로 끊어질 수 있으므로 재연결 로직이 필요하다.

---

## 7. 권장 단계별 전략

1. **1단계 (Web Store 심사 리스크 0)**:
   - 확장 런타임을 WSL로 통일해 세션 DB를 공유하고, WSL OpenCode 쪽 스킬/MCP로 기존 크롬 확장 세션의 요약·번역·시각화 결과를 조회한다. (크롬 확장 코드 및 스토어 제출물 변경 없음)
2. **2단계 (정식 원격 읽기 기능 도입 시)**:
   - **읽기 전용 고정 액션 + 기본 OFF Opt-in + 권한 추가 없음 + `PRIVACY.md` 갱신** 원칙으로 MCP 브릿지를 구현해 Web Store 심사 통과 가능성을 확보한다.
