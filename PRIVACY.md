# Privacy Policy / 개인정보처리방침

**Last updated / 최종 수정일: 2027-01-01**

---

## English

**OpenCode Chrome Extension** is a side-panel client for [OpenCode](https://opencode.ai), an AI coding agent that runs on your own computer. The extension itself has no server, and the developer does not receive, collect, or store any of your data.

### What data the extension handles

| Data | When | Where it goes |
|------|------|---------------|
| Messages you type, files you attach (file paths) | When you send a message | The OpenCode server on your computer (`127.0.0.1`) |
| Current tab's (or, in a detached tab/popup view, the linked source tab's) **title and URL** | When you send a message (default setting "Title & URL") | Same as above |
| Current tab's (or linked source tab's) **page content** (main text extracted from the page as shown in your browser, up to 50,000 characters) and **selected text** | Only when (a) you choose "Title, URL, content & selection" in ⚙ Settings, (b) you click a quick action button on the page bubble (e.g. "Summary", "Visualize") that is set to send page content, or (c) you choose "Read this time" / "Keep for this session" after the server failed to fetch the page — **and** you granted page access (for that site or all sites) | Same as above |
| On a JIRA (Server/Data Center) issue page: (1) the **keys, titles, status, type, priority, parent/child and link relations** of the issue and the issues connected to it, and (2) the current issue's **description, comments, status/resolution/assignee change history, and selected text** (read-only with your browser login) | When you click "Visualize" (or ↻ on the graph, which only refreshes the graph) and have granted page access for that site — even if **Page context** is set to "Do not send", clicking the button is treated as an explicit request | Graph metadata is kept in `chrome.storage.session` (cleared when the browser closes) and rendered locally. To visualize the issue content (causality, message flow, progress, and summary), the current issue's description, comments, change history, selected text, and the linked issues' **metadata only** (key, relation, title, status — not linked issues' descriptions) are sent to your local OpenCode server (and stored in its session history on disk) and forwarded to your configured AI model provider. If the REST call fails, the issue page's content is sent instead as in the row above |
| Settings (model, working folder, language, runtime, proxy, quick action buttons you created), debug log | Stored on your device | `chrome.storage` in your browser, and a local log file of the native host |
| Local server password (a random value the native host generates each time it starts the OpenCode server, so that only this extension can connect to it) | Created when the server starts | Your browser's session storage (`chrome.storage.session`, cleared when the browser closes) and a file on your computer (`%LOCALAPPDATA%\OpenCodeChrome\server.json`). Sent only to the OpenCode server on your computer (`127.0.0.1`) |
| Unsent draft (text, attached file paths, selected agent) while moving a chat between Side Panel, a detached tab, and a popup window | Temporarily while transferring the view (deleted immediately after the destination view loads) | Your browser's session storage (`chrome.storage.session`, cleared when the browser closes); not sent externally |

### Data sent to third parties

OpenCode forwards your messages, including any page title/URL/content attached as above, to the **AI model provider you configured in OpenCode** (e.g. Anthropic, OpenAI, a company-internal gateway) to generate responses. That transfer is made by OpenCode under your own account and is governed by that provider's privacy policy. The extension does not send data to any other server.

When a diagram in a response cannot be drawn and you click "Fix and redraw", the extension sends only the diagram code and the error message — no page title, URL or content. Diagrams are drawn entirely inside your browser.

You can turn off page information entirely by choosing "Do not send" for **Page context** in ⚙ Settings.

### What the extension does not do

- No analytics, tracking, advertising, or telemetry.
- Data is not sold, and is not used for any purpose other than the chat feature you are using.
- Page content is read only at the moment you send a message, only from the active tab (or, in a detached tab/popup window, the linked source tab shown in the top bar), and only if you enabled it or clicked a button that sends it. The extension does not monitor your browsing in the background.

### Native messaging host

The optional Windows native host (installed separately) only starts/stops the local OpenCode server (with a random password it generates), opens folder/file pickers, reads its own log file, and performs read-only local Git history/status/diff inspection for your chosen working folder. It does not send any data to the internet or access remote Git credentials. Its installer may download Node.js from the official site (nodejs.org) if Node.js is not already installed.

---

## 한국어

**OpenCode Chrome Extension**은 사용자 PC에서 실행되는 AI 코딩 에이전트 [OpenCode](https://opencode.ai)를 사이드패널에서 사용하기 위한 클라이언트입니다. 확장 프로그램 자체에는 서버가 없으며, 개발자는 사용자 데이터를 수신·수집·보관하지 않습니다.

### 확장 프로그램이 다루는 데이터

| 데이터 | 시점 | 전달 위치 |
|--------|------|-----------|
| 입력한 메시지, 첨부한 파일(경로) | 메시지를 보낼 때 | 사용자 PC의 OpenCode 서버(`127.0.0.1`) |
| 현재 탭(또는 분리된 새 탭·팝업 상단에 표시된 원본 탭)의 **제목·URL** | 메시지를 보낼 때 (기본 설정 "제목·URL") | 위와 같음 |
| 현재 탭(또는 연결된 원본 탭)의 **페이지 내용**(브라우저에 보이는 페이지에서 추출한 본문, 최대 50,000자)과 **선택한 텍스트** | (가) ⚙ 설정에서 "제목·URL·본문·선택 텍스트"를 골랐거나, (나) 페이지 말풍선의 빠른 실행 버튼(예: "요약", "시각화") 중 본문을 함께 보내도록 된 버튼을 눌렀거나, (다) 서버가 페이지를 가져오지 못했을 때 "이번만 읽기"/"이 세션에서 계속"을 고른 경우로서, **페이지 읽기 권한(그 사이트 또는 모든 사이트)을 허용한 경우에만** | 위와 같음 |
| JIRA(Server/Data Center) 이슈 페이지에서 (1) 그 이슈와 연결된 이슈의 **키·제목·상태·유형·우선순위·상위/하위·링크 관계**, (2) 현재 이슈의 **본문·댓글·상태/해결/담당자 변경 이력·선택한 텍스트**(브라우저 로그인으로 읽기만 함) | 그 사이트의 페이지 읽기 권한을 허용하고 "시각화"(또는 관계도만 다시 읽는 ↻)를 눌렀을 때 — ⚙ **페이지 컨텍스트**가 "보내지 않음"이어도 버튼 클릭을 명시적 요청으로 간주합니다 | 관계도 그래프 데이터는 브라우저의 세션 저장소(`chrome.storage.session`, 브라우저를 닫으면 지워짐)에 두고 로컬에서 그립니다. 내용 시각화(인과관계·메시지 흐름·경과·요약)를 위해 **현재 이슈의 본문·댓글·변경 이력·선택 텍스트와 연결된 이슈의 메타데이터**(키·관계·제목·상태 — 연결된 이슈의 본문은 보내지 않음)를 사용자 PC의 OpenCode 서버(로컬 세션 기록에 저장)와 설정된 AI 모델 제공자에게 보냅니다. REST 조회가 실패하면 위 "페이지 내용"처럼 이슈 페이지의 본문을 대신 보냅니다 |
| 설정값(모델, 작업 폴더, 언어, 실행 환경, 프록시, 직접 만든 빠른 실행 버튼), 디버그 로그 | 기기에 저장 | 브라우저의 `chrome.storage`, Native Host의 로컬 로그 파일 |
| 로컬 서버 비밀번호(이 확장만 서버에 접속할 수 있도록 Native Host가 OpenCode 서버를 띄울 때마다 새로 만드는 무작위 값) | 서버를 시작할 때 생성 | 브라우저의 세션 저장소(`chrome.storage.session`, 브라우저를 닫으면 지워짐)와 PC의 파일(`%LOCALAPPDATA%\OpenCodeChrome\server.json`). 사용자 PC의 OpenCode 서버(`127.0.0.1`)로만 전송 |
| 사이드패널·새 탭·팝업 창 사이로 화면을 옮기는 동안 작성 중인 입력(텍스트·첨부 파일 경로·선택한 에이전트) | 화면을 옮길 때 잠시 보관 (대상 화면이 열리면 즉시 삭제) | 브라우저의 세션 저장소(`chrome.storage.session`, 브라우저를 닫으면 지워짐). 외부로 전송하지 않음 |

### 제3자에게 전달되는 데이터

OpenCode는 응답을 생성하기 위해 메시지(위와 같이 첨부된 페이지 제목·URL·내용 포함)를 **사용자가 OpenCode에 설정한 AI 모델 제공자**(예: Anthropic, OpenAI, 사내 게이트웨이)에게 전송합니다. 이 전송은 사용자 본인의 계정으로 OpenCode가 수행하며, 해당 제공자의 개인정보처리방침이 적용됩니다. 확장 프로그램은 그 밖의 어떤 서버로도 데이터를 보내지 않습니다.

응답의 다이어그램이 그려지지 않아 "고쳐서 다시 그리기"를 누르면 다이어그램 코드와 오류 문구만 보내며, 페이지 제목·URL·본문은 붙이지 않습니다. 다이어그램은 브라우저 안에서만 그립니다.

⚙ 설정의 **페이지 컨텍스트**를 "보내지 않음"으로 바꾸면 페이지 정보를 전혀 보내지 않습니다.

### 하지 않는 것

- 분석, 추적, 광고, 원격 측정(telemetry)을 사용하지 않습니다.
- 데이터를 판매하지 않으며, 사용 중인 채팅 기능 외의 목적으로 사용하지 않습니다.
- 페이지 내용은 사용자가 켰거나 본문을 보내는 버튼을 누른 경우에만, 메시지를 보내는 순간에, 활성 탭(또는 분리된 새 탭·팝업 상단에 표시된 연결 원본 탭)에서만 읽습니다. 백그라운드에서 브라우징을 감시하지 않습니다.

### Native Messaging Host

별도로 설치하는 Windows용 Native Host는 로컬 OpenCode 서버 시작(무작위 비밀번호 생성 포함)·종료, 폴더/파일 선택 창 열기, 자체 로그 파일 읽기, 그리고 선택한 작업 폴더의 읽기 전용 로컬 Git 이력·변경사항·Diff 조회만 수행하며 인터넷으로 데이터를 보내거나 원격 Git 로그인 정보에 접근하지 않습니다. 인스톨러는 Node.js가 설치되어 있지 않으면 공식 사이트(nodejs.org)에서 내려받을 수 있습니다.

---

## Contact / 문의

GitHub Issues: https://github.com/fantaXII/opencode_chrome_ext/issues
