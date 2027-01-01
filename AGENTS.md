# AGENTS.md

이 저장소에서 작업하는 AI 에이전트(Antigravity/`agy` 포함)의 기본 지침입니다.
상세 아키텍처·프로토콜·구현 세부사항의 기준 문서는 **[CLAUDE.md](CLAUDE.md)**입니다.

> **필독**: 코드 설계나 수정을 시작하기 전에 작업 대상 영역에 해당하는 `CLAUDE.md` 섹션을 반드시 읽고 기존 설계 의도와 제약을 확인하세요. (규칙 파일 크기 제한 때문에 전체 세부 내용은 `CLAUDE.md`에만 유지합니다.)

## Chrome Web Store 심사 사전 검토 (설계 시 필수)

기능을 추가하거나 수정할 때는 설계 단계에서 **Chrome Web Store 심사 정책(MV3)**에 문제가 될 소지가 없는지 먼저 고민한다. 특히 아래 항목에 해당하거나 조금이라도 걱정되는 부분이 있으면 **구현 전에 사용자에게 먼저 물어보고 방향을 확인**한다.

- **권한 확대**: `permissions`·`host_permissions`·`optional_host_permissions` 추가/변경, 상시 콘텐츠 스크립트 도입 등 최소 권한 원칙에 어긋날 수 있는 변경
- **원격 코드·보안(CSP)**: 외부 스크립트/리소스 로드, `eval`/`new Function`/인라인 스크립트, CSP 완화, 모델 응답·웹페이지 등 신뢰할 수 없는 입력의 DOM 렌더링
- **데이터 수집·전송 및 개인정보**: 페이지 본문·URL·인증 정보 등의 수집·전송 범위 변경, 사용자 명시적 동작/동의 없는 읽기·전송 (`PRIVACY.md` 및 스토어 개인정보 공시와의 일치 여부 포함)
- **단일 목적·투명성**: 확장의 단일 목적에서 벗어나는 동작, 사용자 인지 없는 백그라운드 요청·페이지 변조, 심사자가 의도를 파악하기 어려운 코드 구조

## Commands

```bash
yarn install        # 의존성 설치
yarn build          # dist/ 폴더에 빌드 + .zip 생성 (prebuild가 dist 삭제)
yarn test           # Node 내장 러너 단위/통합 테스트 실행
yarn release        # release-it으로 버전 범프 + GitHub Release 생성
```

- **릴리스 주의**: `release-it`에 **`--no-npm`을 붙이지 말 것.** 이 프로젝트는 `package.json`이 버전의 기준이다(`--no-npm`은 `package.json` 버전 범프까지 막는다). publish는 `.release-it.json`의 `npm.publish: false`로 이미 꺼져 있으므로 `yarn release` 또는 `yarn release-it --ci`를 사용한다.

## Architecture Overview

```
sidepanel.js  ──chrome.runtime.sendMessage──▶  background.js (Service Worker)
                                                      │
                              chrome.runtime.sendNativeMessage
                                                      │
                                                native-host/host.js (Node.js)
                                                      │
                                               spawn opencode serve
                                                      │
                                          OpenCode Server (localhost:4096~4105)
```

영역별 상세 문서(`CLAUDE.md`):
- Service Worker·v1/v2 지원·서버 인증·SSE: `CLAUDE.md` → `### background.js (Service Worker)` / `### OpenCode REST API` / `### 서버 재시작 (2단계)`
- 사이드패널 UI·탭 전환·입력 기록·자동 스크롤: `CLAUDE.md` → `### sidepanel/sidepanel.js`
- Native Host·WSL/Windows 탐색·프록시·폴더 검증: `CLAUDE.md` → `### native-host/host.js`
- 페이지 컨텍스트·빠른 실행·보안: `CLAUDE.md` → `### 페이지 컨텍스트 / 렌더링 보안 (Web Store 심사 관련)`
- Mermaid/슬라이드·JIRA 시각화: `CLAUDE.md` → `### 시각화 (Mermaid·슬라이드)` / `### JIRA 이슈 관계도 + 내용 시각화 (Phase 1)`
- 권한/질문·스트림 복구·대기 메시지·하위 에이전트: `CLAUDE.md` → `### 권한/질문 요청 (permission.asked / question.asked)`

## Key Constraints

- **빌드 파이프라인 없음**: Webpack/Vite 미사용. `scripts/build.js`는 지정 파일 복사 + zip만 수행하므로 소스 파일을 직접 수정한다.
- **테스트**: 프레임워크 없이 Node 내장 러너(`yarn test`)만 사용한다. `test/helpers/background-harness.mjs`가 `background.js`의 일부 상수(`const NAME = 값;` 형태)와 타임아웃을 소스 치환하므로 해당 선언 형태를 바꾸면 하네스도 함께 수정한다.
- **보안 및 렌더링**:
  - 상시 콘텐츠 스크립트를 두지 않는다. 본문 읽기는 사용자 설정/명시적 동작 + `optional_host_permissions` 하에 실행 시점에만 수행한다.
  - 모델 응답·웹페이지 텍스트는 신뢰할 수 없는 입력이다. 마크다운은 반드시 `renderMarkdown()`(marked → DOMPurify)을 거치고, `marked.parse` 결과를 `innerHTML`에 직접 넣지 않는다.
  - 전송 데이터 범위가 바뀌면 `PRIVACY.md`도 함께 업데이트한다.
- **서버·세션·인증 불변식**:
  - 확장이 직접 띄운 서버(`managed`)만 관리·재시작 대상으로 삼는다.
  - 모든 OpenCode 서버 HTTP 요청은 `fetch` 대신 `ocFetch`를 사용해 Basic Auth를 유지한다.
  - opencode 1.x(v1)·2.x(v2) 차이는 `background.js`와 `lib/opencode-v2.mjs`에서 흡수한다(사이드패널은 버전 차이를 모른다).
  - 세션은 지우지 않는다(`DELETE /session` 미사용). 작업 디렉터리는 세션별(`getSessionDirectory`)로 전달한다.
- **SW 종료 대응 (MV3)**: Service Worker는 30초 idle 시 종료될 수 있으므로, 응답 대기는 keepalive + `storage.session.pendingPrompts` 기반 복구 경로를 유지한다.
- **Windows 전용 Native Host**: `native-host/`는 Windows 레지스트리 등록이 필요하며 WSL에서는 개발만 가능하다. `lib/host-version.mjs`의 `MIN_HOST_VERSION`은 `scripts/sync-host-version.js`가 자동 관리하므로 수동 수정하지 않는다. `native-host/manifest.json`의 `allowed_origins`는 Web Store 확장 ID로 고정되어 있다.
- **i18n**: `manifest.json` 문자열은 `_locales/{ko,en}/messages.json`, 사이드패널 UI 문자열은 `sidepanel/i18n.js`(한국어 원문 키 → `EN` 사전)로 관리한다. 새 UI 문구 추가 시 한국어 원문과 `EN` 번역을 함께 넣는다.
- **문서 동기화**: 아키텍처나 핵심 제약을 바꾸면 `CLAUDE.md`를 갱신하고, 최상위 제약이 바뀌면 이 `AGENTS.md`도 함께 맞춘다.
