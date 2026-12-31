# 시각화 개선 계획: JIRA 관계도 + markmap 마인드맵

- 작성: 2026-12-30, 검토·개정: 2026-12-30(2차: Mermaid 11.17.2 실측 반영), 상태: **1-A 구현 완료 · 내용 시각화 확장: [`visualize_jira_content_spec.md`](./visualize_jira_content_spec.md)**
- 대상 JIRA: **사내 Server/Data Center** (Cloud는 범위 밖)
- 관련 문서: `visualize_quick_action_design.md`(현재 구현)
- 참조: [markmap](https://github.com/markmap/markmap)(대안 검토), [jira-dependency-graph](https://github.com/zarifpour/jira-dependency-graph) (둘 다 MIT)
- 화면 그림은 예상 동작이다. 이슈 번호와 내용은 모두 예시다.

## 1. 요약

[📊 시각화] 버튼은 하나로 두고, 열린 페이지에 따라 결과를 다르게 만든다.

| | JIRA 이슈 | 일반 웹페이지 |
|---|---|---|
| 결과 | 이슈 관계도 | 접고 펼치는 마인드맵 |
| 데이터 | JIRA REST API | AI가 쓴 마크다운 개요 |
| 그리기 | 기존 Mermaid + 목록 보기 | 자체 순수 SVG 마인드맵 (1순위) / markmap (대안) |
| AI 전송 | 관계도는 없음. 관계가 없거나 조회에 실패하면 본문 | 페이지 본문(지금과 같음) |

좁은 사이드패널(360~420px) 가독성과 무번들러(zero-bundler) 확장 구조를 고려해 마인드맵은 자체 순수 SVG 트리를 1순위로 두고, JIRA 관계도는 Mermaid 그래프와 구조화 목록 보기를 함께 제공한다. 슬라이드는 자동으로 고르지 않는다. 사용자가 직접 골랐을 때만 만든다.

### 지금 텍스트 슬라이드가 나오는 이유

1. 프롬프트가 "관점이 3개 이상이면 슬라이드"라고 지시하고, 슬라이드는 불릿만으로도 채울 수 있다(`sidepanel/sidepanel.js`의 `VISUALIZE_PROMPT`).
2. AI에 가는 것은 화면의 본문 텍스트뿐이다(`background.js`의 `readPageContentInTab`). 연결된 이슈 너머의 관계는 입력에 없으므로 프롬프트만 고쳐서는 관계도가 나오지 않는다.

## 2. 예상 동작

### 2.1 버튼을 눌렀을 때

```text
                     [📊 시각화] 클릭
                            │
                  JIRA 이슈 페이지인가?
                            │
              ┌─────예──────┴─────아니오────┐
              ▼                             ▼
     JIRA REST API 조회            페이지 본문을 AI에 전송
     (열린 탭의 로그인 사용)                │
              │                             ▼
       조회 결과는?                AI가 형식을 고름
              │                             │
     ┌────────┴─────────┐          ┌────────┴────────┐
     ▼                  ▼          ▼                 ▼
 관계 있음     관계 없음·실패   개념·설명·긴 글   절차·호출·수치
     │                  │          │                 │
     ▼                  ▼          ▼                 ▼
  관계도         안내 한 줄 +   마인드맵         다이어그램
 (AI 안 씀)      AI로 자동 정리 (자체 SVG)       (Mermaid)
```

"관계 없음"과 "실패"에서는 이유를 한 줄로 알리고, 다시 누를 필요 없이 이슈 본문을 AI로 정리한다(2026-12-30 결정: 사내 LLM만 사용). 본문 전송은 지금의 시각화 버튼과 같은 동작이다.

### 2.2 JIRA 이슈: 사이드패널

```text
┌──────────────────────────────────────────────────────┐
│ PAY-120 결제 모듈 교체                   [📊 시각화] │
├──────────────────────────────────────────────────────┤
│ 이슈 관계도 · PAY-120   4개 이슈 · 2단계             │
│ [그래프 | 목록]        [확대] [내보내기 ▾] [↻]       │
│                                                      │
│                                  ┌────────────────┐  │
│                      ┌─ blocks ─▶│ APP-45         │  │
│ ┌────────┐   ╔═══════╧═╗         │ 앱 결제 화면   │  │
│ │ PAY-98 ├──▶║ PAY-120 ║         └────────────────┘  │
│ │ 완료   │   ║ 진행 중 ║         ┌────────────────┐  │
│ └────────┘   ╚═══════╤═╝         │ PAY-121        │  │
│   blocks             └ 하위작업 ▶│ 단위 테스트    │  │
│                                  └────────────────┘  │
│                                                      │
│ 이 이슈를 막는 이슈: 없음 (PAY-98 완료)              │
│ 이 이슈가 막는 이슈: APP-45                          │
└──────────────────────────────────────────────────────┘

[목록]을 눌렀을 때 (이슈가 15개를 넘으면 처음부터 목록)

┌──────────────────────────────────────────────────────┐
│ 이 이슈를 막는 이슈                                  │
│   PAY-98   API 규격 확정                    [완료]   │
│ 이 이슈가 막는 이슈                                  │
│   APP-45   앱 결제 화면                     [할 일]  │
│ 하위 작업                                            │
│   PAY-121  단위 테스트                    [진행 중]  │
└──────────────────────────────────────────────────────┘
```

- 기본 방향은 왼쪽 → 오른쪽(`LR`)이다. 자식이 8개일 때 폭이 `TD` 1,960px, `LR` 440px로, 좁은 패널에서 `TD`는 읽을 수 없다(11.17.2 실측). `LR`도 49개면 높이가 5,000px을 넘으므로 15개를 넘으면 목록을 먼저 보여 준다.
- 상태별 색: 할 일 = 흰색, 진행 중 = 노랑, 완료 = 초록. 지금 보는 이슈는 굵은 테두리, 에픽은 보라 테두리. 라이트/다크 테마별로 배경(`fill`)·테두리(`stroke`)·글자색(`color`)을 함께 지정한다.
- "막는/막힌 이슈"는 글로도 보여 준다. 그래프를 확대하지 않아도 핵심을 알 수 있다.
- 1-B에서 카드 아래에 [관계 더 펼치기] [완료 숨기기] [세로/가로] [AI로 분석]을 더한다.

### 2.3 노드를 눌렀을 때

```text
  ┌──────────────────┐
  │ APP-45  [할 일]  │
  │ 앱 결제 화면     │
  └────────┬─────────┘
           │ 클릭
           ▼
  ┌────────────────────────────┐
  │ APP-45 앱 결제 화면        │
  │ 작업 · 할 일 · 우선 높음   │
  ├────────────────────────────┤
  │ ↗ 새 탭에서 이슈 열기      │
  │ ⊕ 여기서 더 펼치기         │
  └────────────────────────────┘
```

- 1-A: 노드나 목록의 행을 누르면 바로 새 탭에서 이슈를 연다. "더 펼치기"가 생기는 1-B부터 위 메뉴를 띄운다.
- 그래프의 빈 곳을 누르면 지금처럼 확대 창이 열린다. **확대 창에서는 노드를 누르면 이슈를 열기만 한다.** 펼치기·숨기기는 카드에서만 한다. 확대 창은 SVG 문자열을 복사해 넣어 이벤트가 사라지므로 클릭은 확대 창 컨테이너에서 위임으로 받는다.

### 2.4 관계가 없거나 조회에 실패했을 때

```text
┌──────────────────────────────────────────────────────┐
│ 연결된 이슈가 없어 이슈 내용을 정리합니다.           │
│ (마인드맵 그리는 중…)                                │
└──────────────────────────────────────────────────────┘

┌──────────────────────────────────────────────────────┐
│ ⚠ 연결된 이슈를 읽지 못해 이슈 내용을 정리합니다.    │
│   (JIRA 로그인 만료)              [관계도 다시 시도] │
│ (마인드맵 그리는 중…)                                │
└──────────────────────────────────────────────────────┘
```

사이트 읽기 권한을 거부하면 AI에 보내지 않고 안내와 [권한 다시 요청]을 보여 준다. 로그인이 필요한 JIRA는 제목·URL만 보내도 쓸 만한 답이 나오기 어렵다. 일반 페이지의 정책(제목·URL만 보냄)은 바꾸지 않는다.

### 2.5 [완료 숨기기] (1-B)

이미 끝난 이슈를 관계도에서 감춰 남은 일만 보는 버튼이다. JIRA의 이슈는 바뀌지 않으며, 다시 누르면 돌아온다.

```text
      전체 보기                       완료 숨기기

  PAY-98 [완료]
        │
        ▼
  PAY-120 [진행 중]               PAY-120 [진행 중]
     ├──▶ APP-45  [할 일]            ├──▶ APP-45  [할 일]
     ├──▶ PAY-121 [완료]             └──▶ PAY-122 [진행 중]
     ├──▶ PAY-122 [진행 중]
     └──▶ PAY-123 [완료]             완료 3개 숨김 [모두 보기]
```

- 이슈가 20개 이하면 모두 보이고, 넘으면 숨긴 상태로 시작한다.
- 지금 보는 이슈는 항상 남긴다. 완료 이슈는 **시작 이슈와 미완료 이슈들 사이의 경로(경유/브릿지)에 놓인 것만 남기고** 리프·고립 완료 이슈를 숨긴다. 경유로 남은 완료 이슈는 점선·흐린 색으로 구분 표시해 관계가 끊겨 보이지 않으면서 완료 상태도 바로 알아볼 수 있게 한다.

### 2.6 일반 웹페이지: 마인드맵

처음에는 2단계까지만 펼친다. ○는 접힌 가지, ●는 펼친 가지다.

```text
┌──────────────────────────────────────────────────────┐
│ 마인드맵   [확대] [모두 펼치기] [개요] [내보내기 ▾]  │
│                                                      │
│                    ┌─ 개념 ────────○                 │
│                    │                                 │
│                    │              ┌─ 요구사항        │
│  쿠버네티스 배포 ●─┼─ 설치 ──────●┼─ 클러스터 생성   │
│                    │              └─ 노드 추가 ──○   │
│                    │                                 │
│                    ├─ 배포 전략 ──○                  │
│                    │                                 │
│                    └─ 문제 해결 ──○                  │
│                                                      │
├──────────────────────────────────────────────────────┤
│ 다른 형식으로: [다이어그램] [슬라이드]               │
└──────────────────────────────────────────────────────┘

   "배포 전략 ○" 클릭
            │
            ▼
                    ┌─ 롤링 업데이트
   배포 전략 ●──────┼─ 블루/그린
                    └─ 카나리
```

- 스트리밍 중 `<!-- mindmap -->` 구간이 열리면 불릿 원문이 노출됐다가 마인드맵으로 튀는 깜빡임을 막기 위해 해당 구간을 **"마인드맵 그리는 중…" 플레이스홀더**로 표시하고, 응답 확정 시점에 렌더한다.
- [개요]는 AI가 쓴 마크다운 원문을 보여 준다.
- "다른 형식으로"는 같은 대화에 **`skipPageContext: true`**로 이어서 요청한다. 현재 탭 본문을 다시 읽거나 붙이지 않으므로, 나중에 대화를 복원하거나 다른 페이지로 이동한 뒤 눌러도 이전 대화 문맥 기준으로 변환한다.

### 2.7 내보내기

```text
 [그래프 | 목록]  [확대]  [내보내기 ▾]
                         ┌──────────────────┐
                         │ 이미지 복사      │
                         │ PNG로 저장       │
                         │ SVG로 저장       │
                         │ 텍스트로 복사    │
                         │ Mermaid 코드     │
                         └──────────────────┘
```

| 항목 | 내용 | JIRA 관계도 | 일반 Mermaid | 마인드맵(2단계) |
|---|---|---|---|---|
| 이미지 복사 | PNG를 클립보드에 넣는다 | O | O | O |
| PNG·SVG로 저장 | 기존 `VizUI.saveDiagram` | O | O | O |
| 텍스트로 복사 | JIRA는 이슈 표, 마인드맵은 마크다운 개요 | O | - | O |
| Mermaid 코드 | 코드를 복사한다 | O | O | - |

- 기존 Mermaid 위젯의 [복사] [SVG] [PNG]도 이 메뉴로 합친다. [코드](코드 보기)는 남긴다. 확대 창의 버튼은 그대로 둔다.
- 화면에 보이는 상태 그대로 내보낸다. JIRA 카드가 목록 보기여도 이미지는 그래프로 만든다.
- Mermaid SVG의 글자는 `foreignObject`(HTML)라 PowerPoint·Illustrator 등에서 빠질 수 있다. 그런 곳에는 PNG를 쓴다(README에 적는다). PNG는 긴 변 8,192px 상한이 있다.
- 이미지 복사에 실패하면 "PNG로 저장"을 권하는 토스트를 띄운다.
- PDF·PPTX·슬라이드 전체 저장은 하지 않는다.

## 3. JIRA 관계도 설계

### 3.1 데이터 흐름

```text
 sidepanel.js              background.js              JIRA 탭 (사내망)
      │                          │                          │
      │ 클릭, 사이트 권한 요청   │                          │
      ├─ get-jira-graph ────────▶│                          │
      │  (tabId, sessionId)      ├─ executeScript ─────────▶│
      │                          │                          ├─ GET /rest/api/2/…
      │                          │                          │  (같은 사이트 요청)
      │                          │◀──────── 필요한 필드만 ──┤
      │                          │ 관계 정리, 세션별 보관   │
      │◀── 그래프 데이터(JSON) ──┤                          │
      │                          │                          │
      │ Mermaid 코드·목록 생성   │                          │
      │ 기존 렌더러로 그림       │                          │

      opencode 서버와 AI로는 보내지 않는다.
```

`lib/jira-graph.mjs`(순수 함수)를 양쪽이 함께 쓴다. background는 정적으로 import하고, 일반 스크립트인 `sidepanel.js`/`jira-ui.js`는 `import('../lib/jira-graph.mjs')`로 읽는다. Mermaid 코드는 사이드패널이 만든다. 테마·방향·숨기기를 바꿀 때마다 background를 거치지 않기 위해서다.

JIRA 탭 안에서 같은 사이트(`same-origin`)로 요청하므로 브라우저 로그인을 그대로 쓴다. `background.js` 직접 fetch 대안과 비교하면 사내 SSO·쿠키 파티셔닝·프록시·Origin/Referer 정책에 강하고, DOM `ajs-*` 메타 판별도 한 번의 주입으로 같이 끝낼 수 있다. API 토큰을 입력받거나 저장하지 않으며 읽기(`GET`)만 쓴다.

- 주입 함수 내부에 `AbortController`를 두어 20초 전체 타임아웃 시 남은 fetch를 명시적으로 취소한다.
- **`canSendPreset()` 분리**: JIRA 조회 자체는 OpenCode 서버 연결 없이도 동작한다. 다만 관계도를 세션별로 보관하므로 **세션은 있어야 한다**(연결 중이거나 세션이 없으면 지금처럼 안내한다). 응답 스트리밍 중(`isLoading`)이면 카드 위치 충돌을 막기 위해 안내하고, 서버 연결(`canSendPreset()`)은 AI 폴백 또는 `[AI로 분석]` 시점에만 확인한다.
- `chrome.permissions.request`는 클릭 핸들러에서 `await` 전에 즉시 호출해 사용자 제스처를 유지한다.

- **조회 중 탭·세션 전환**: 클릭 시점의 `tabId`·`sessionId`·URL을 기억한다. 결과는 그 세션에 보관하고, 화면이 여전히 그 세션일 때만 그린다. 조회가 끝나기 전에 탭이 바뀌었으면 AI 폴백도 보내지 않는다. 같은 세션에서 겹친 요청은 무시한다.

### 3.2 JIRA 페이지 판별

- 주소에서 이슈 키를 찾는다: `/browse/KEY-1`, `/projects/KEY/issues/KEY-1`, `?selectedIssue=KEY-1`.
- 키 모양만 보고 정하지 않는다. 권한을 받은 뒤 페이지에서 JIRA 표시(`ajs-*` meta)를 확인하고, JIRA가 아니면 일반 웹페이지로 처리한다.
- **API base URL 계산**: `/browse/` 문자열 분할 대신 페이지의 **`<meta name="ajs-context-path">`**(예: `""` 또는 `"/jira"`)와 `location.origin`을 조합한다. 하위 경로·`/projects/KEY/issues/KEY-1`·`/secure/RapidBoard.jspa?selectedIssue=KEY-1` 모두 일관되게 동작한다(메타가 없을 때만 `/browse/` 앞부분 분할로 폴백). `ajs-base-url`은 리버스 프록시 뒤에서 `http://`로 어긋날 수 있으므로 `location.origin + contextPath`를 우선한다.

### 3.3 조회

| 단계 | 요청 |
|---|---|
| 계층·에픽 필드 찾기 | `GET /rest/api/2/field` (사이트별로 세션 동안 기억) |
| 시작 이슈 | `GET /rest/api/2/issue/{key}?fields=summary,status,issuetype,priority,issuelinks,subtasks,parent,<에픽·상위 필드>` |
| 2단계 이후 배치 조회 | `GET /rest/api/2/search?jql=key in (…)&fields=…&maxResults=50&validateQuery=false` |
| 에픽의 하위 이슈 | `GET /rest/api/2/search?jql=cf[<에픽필드 숫자id>] = KEY` |

- **필드 탐색**: `GET /rest/api/2/field`에서 `Epic Link`(`com.pyxis.greenhopper.jira:gh-epic-link`)뿐 아니라 `Epic Name`(`com.pyxis.greenhopper.jira:gh-epic-label`), Advanced Roadmaps의 `Parent Link`(`com.atlassian.jpo:jpo-custom-field-parent`)도 함께 찾는다.
- **1단계 호출 절감**: 시작 이슈 `GET /rest/api/2/issue/{key}` 응답의 `issuelinks[].outwardIssue|inwardIssue`, `subtasks[]`, `parent`에 이미 `summary`, `status`, `issuetype`, `priority`가 포함되어 있으므로 **1단계 노드의 기본 정보는 추가 조회 없이 바로 사용**한다. 2단계로 확장할 때만 배치 `search`를 호출한다(기본 2단계 그래프 = `field`(캐시) + `issue`(1회) + `search`(1회)).
- **배치 조회와 400 폴백**: `validateQuery=false`를 붙여 권한 없는 이슈·삭제된 이슈가 섞여도 400 전체 실패를 막는다(요청 키 − 응답 키 차집합 = 볼 수 없는 이슈). GET URL 길이 제한을 피하려고 키는 **20~25개 단위**로 나눠 요청한다. 그래도 400을 주는 구버전·설정에서만 하나씩(동시 4개까지) 폴백 조회한다(`GET` 전용 원칙 유지).
- **로케일 무관 JQL·에픽 판별**: `"Epic Link" = KEY` 대신 동적으로 찾은 커스텀 필드 ID로 **`cf[<id>] = KEY`**를 써서 한국어("에픽 링크")/영어 JIRA 모두에서 동작하게 한다. 에픽 여부도 `'Epic'` 고정 문자열 대신 `issuetype.name`(`/^(epic|에픽)$/i`) 및 `Epic Name` 필드 값 유무 등으로 판별한다.
- **SSO 로그인 만료 감지**: HTTP `401`/`403`, `res.redirected`, JSON이 아닌 응답(로그인 HTML 200)을 로그인 만료로 본다. SSO가 **다른 도메인**이면 리다이렉트가 CORS로 막혀 `fetch`가 예외를 던지므로, 예외는 "로그인 만료 또는 네트워크 오류"로 안내한다.
- 상한: 기본 2단계, 이슈 50개, 요청 30회, 전체 20초. 넘으면 그때까지의 결과를 그리고 `+ N개 더`로 표시한다. 참조 저장소에는 단계 제한이 없어 큰 프로젝트에서 끝없이 넓어질 수 있다.
- 에픽의 하위 이슈는 **시작 이슈가 에픽일 때** 또는 사용자가 에픽 노드를 펼칠 때만 읽는다. 항상 읽으면 관계없는 형제 이슈로 가득 찬다.
- 볼 수 없는 이슈는 키만 회색으로 표시한다.

### 3.4 그래프로 바꾸기 (`lib/jira-graph.mjs`, 순수 함수)

| 대안 | 장점 | 한계 | 결정 |
|---|---|---|---|
| **Mermaid flowchart + 목록 보기** | 기존 렌더러·확대 모달·SVG/PNG·코드 복사 재사용, 좁은 패널 가독성 보완 | 복잡한 그래프 배치는 자동 엔진에 의존 | **채택** |
| Mermaid 단독 | 구현 최소 | 이슈 15~50개에서 좁은 패널로 보기 어려움 | 비채택 |
| 전용 그래프 라이브러리(Cytoscape/ELK/vis-network) | 상호작용·레이아웃 자유도 높음 | 번들 과다(무번들러 구조에 부적합), Mermaid 코드 복사 불가 | 비채택 |

- 링크 방향을 `outward` 기준으로 통일한다. A와 B 양쪽에 같은 링크가 나오므로 링크 `id`로 중복을 없앤다. 순환은 이미 본 키로 막는다.
- 선: 차단 = 빨강, 하위 작업 = 파랑, 에픽 = 주황, 그 밖 = 회색 점선. 차단은 링크 종류 이름 `block`/`차단`으로 찾는다. 사내 이름이 다르면 추가한다(§6). **`linkStyle` 인덱스는 완료 숨기기 등 필터링 후 최종 출력되는 간선 순서대로 0부터 매긴다.**
- **다크 모드 & `htmlLabels: true` 대응**: `sidepanel.js`가 `htmlLabels: true`와 OS 테마 전환을 쓰므로, `lib/jira-graph.mjs`는 `theme: 'light' | 'dark'` 인자를 받아 `fill`·`stroke`·`color`를 모두 명시한 `classDef`를 생성한다. `mermaidColorScheme` 변경 시 JIRA 카드도 새 테마로 재생성한다.
- **방향 선택**: 기본은 `LR`이다(§2.2 실측). 1-B에서 `TD` 전환을 더한다.
- "막는 이슈"는 완료되지 않은 것만 센다.
- **이슈 제목 이스케이프**: 먼저 30자에서 자르고, 그다음 `&`, `<`, `>`, `"`, `#`, `;`, `` ` ``, `\`를 `#<문자 코드>;`로 바꾼다(줄바꿈은 공백으로). 순서를 바꾸면 변환된 문자가 중간에 잘려 `#34`가 화면에 보인다. 이 방식은 11.17.2에서 원문 그대로 표시되는 것을 확인했다. **이슈 제목은 신뢰할 수 없는 입력**이다.
- 노드 id는 이슈 키 대신 `n0`, `n1`을 쓴다. Mermaid의 `click` 문법은 쓰지 않고 확장이 직접 처리한다. 11.17.2의 노드 id는 `mmd_1-flowchart-n0-0` 꼴이고 노드에 `data-id`가 없으므로(실측) `/(?:^|-)flowchart-(n\d+)-\d+$/`로 찾는다. 이슈 주소는 형식을 검사한 키로만 만든다.

### 3.5 화면 유지와 AI 분석

- 관계도는 opencode 대화 기록에 없으므로 탭을 바꾸면 사라진다. 오류 문구(`sessionNotices`)와 같은 방식으로 `storage.session`에 두고 같은 자리에 다시 그린다. 브라우저를 닫으면 지워진다.
- `storage.session`(10MB 한도)에는 렌더된 SVG 문자열을 넣지 않고 **경량 그래프 JSON만** 저장하며, 세션당 최대 5개·전체 30개(LRU) 상한을 둔다.
- `sidepanel.js`의 `loadAndRenderHistory`가 빈 대화(`messages.length === 0 && notices.length === 0 && !stream`)일 때 빈 화면으로 덮어쓰지 않도록 보관된 JIRA 관계도 유무를 함께 확인한다.
- [AI로 분석]은 그래프에 보이는 키·제목·상태·관계를 텍스트로 보낸다. 설명과 댓글은 보내지 않으며, 반드시 **`skipPageContext: true`**로 전송해 이슈 페이지 본문·댓글이 중복 첨부되지 않게 한다.
- 응답을 받는 중(`isLoading`)에 관계도를 누르면 "응답이 끝난 뒤 다시 시도하세요"로 안내한다.

## 4. 마인드맵 설계

### 4.1 AI 출력

기존 슬라이드 표시와 같은 방식이다. 이전 실측에서 코드 펜스보다 이 방식이 안정적이었다(펜스 2/2 실패, 표시 5/5 성공).

```text
<!-- mindmap -->
# 쿠버네티스 배포
## 설치
- 요구사항
- 클러스터 생성
## 배포 전략
- 롤링 업데이트
<!-- /mindmap -->
```

- 깊이 4단계, 가지 60개 안팎, 항목은 짧은 구절로 쓰게 한다.
- `<!-- mindmap -->` … `<!-- /mindmap -->` 구간 파싱은 `sidepanel/viz-parse.js`의 기존 `scanLines`를 공유해 코드 펜스 안 주석을 무시한다.
- 닫는 표시가 없으면 응답 끝까지로 본다. 가지가 2개 미만이면 일반 텍스트로 보여 준다.
- 2단계 도입 시 `VISUALIZE_PROMPT`에서 개념·계층 정리의 출력을 Mermaid `mindmap` 대신 `<!-- mindmap -->`으로 교체해 중복 선택을 없앤다.
- 기존 Mermaid 실측은 원문 그대로 10/14, 보정 후 13/14가 그려졌다. 개요는 문법이 단순해 실패가 줄 것으로 기대하지만 **아직 재지 않았다**.

### 4.2 렌더러 대안 비교 및 선택

이 저장소에는 프론트엔드 번들러가 없다(`scripts/build.js`가 `sidepanel/` 파일을 그대로 복사). 이미 번들된 `mermaid.min.js`(3.57MB)를 감안하면, 무거운 외부 뷰어를 새로 들여와 별도 번들 파이프라인을 유지하는 비용이 크다.

| 대안 | 의존성·크기 | 번들러·라이선스 | XSS·CSP·SVG/PNG 수출 | 한계 | 권고 |
|---|---|---|---|---|---|
| **자체 순수 SVG 마인드맵** (`sidepanel/mindmap-ui.js`) | 0개, ~10~15KB | 불필요 (즉시 로드) | `<foreignObject>` 없음, `textContent`로 원천 차단, CSP 위반 0건, `VizUI.saveDiagram`·`#mermaid-modal` 그대로 재사용, 다크 테마 자연 대응 | 노드 안 리치 마크다운·인라인 드래그 팬/애니메이션 제외 | **1순위 (권장)** |
| **markmap** (`@markmap/view` 1.2.1) | 358KB(gzip 122KB, 뷰만 esbuild로 묶어 실측) | 별도 번들·라이선스 고지 필요 | `foreignObject`는 쓰지 않음(패키지 코드 확인). CSP·저장·다크 테마는 재지 않음 | 리치 마크다운·인라인 줌/팬이 필요할 때 유리 | **2순위 (대안)** |
| **기존 Mermaid `mindmap`** | 추가 0KB | 불필요 | 기존 소독·모달 재사용 | 접기/펼치기 불가 | **3순위 (폴백)** |

**1순위(자체 순수 SVG) 설계 요지**
- **레이아웃**: 후위 순회 DFS 기반 우측 확장형 트리(서브트리 높이 합산 + 3차 베지어 곡선). 순수 함수로 분리해 Node 테스트로 검증한다.
- **폭 계산**: Canvas 2D `measureText`로 글자 폭을 계산해 숨은 탭·비표시 DOM에서도 정확하게 배치한다.
- **그리기**: 순수 SVG `<rect>`/`<text>`/`<tspan>`/`<path>`/`<circle>`만 사용하며 HTML 삽입 경로를 두지 않는다. 기존 확대 모달(`#mermaid-modal`)은 보기 전용으로 쓰고(접기/펼치기는 카드에서만) `VizUI.saveDiagram`으로 SVG/PNG를 저장한다.
- **적합성**: 짧은 구절 개요가 목적이므로 노드 안 표·이미지·복잡한 HTML이나 인라인 드래그 팬/D3 애니메이션은 제외한다.

**참고: 2순위(`markmap`)를 채택할 경우의 버전 비교** (npm, 2026-12-30 확인)

| | `markmap-view` 0.18.13 (deprecated) | `@markmap/view` 1.x (현재) |
|---|---|---|
| 의존성 | `d3` 7, `@babel/runtime` | `d3-zoom`, `d3-selection`, `flatbush`, `lowlight`, `hast-util-*`, `@markmap/core`, `@markmap/render` |
| 장점 | 레거시 구조 단순 | 현재 개발·유지되는 스코프 패키지 |
| 우려 | 공식적으로 deprecated 안내됨 | 별도 번들 작업 필요, 크기가 기준(300KB)을 넘음 |

채택 시 `markmap-lib`(katex, prismjs, highlight.js 포함)는 빼고 뷰 레이어만 번들하며, CSP 위반 0건·외부 요청 0건·추가 크기 300KB 이하·SVG/PNG 저장·다크 테마를 모두 통과하지 못하면 1순위(자체 SVG) 또는 Mermaid `mindmap`을 유지한다.

## 5. 변경할 파일

| 파일 | 내용 | 단계 |
|---|---|---|
| `lib/jira-graph.mjs` (신규) | 주소 판별, 관계 정리, Mermaid 코드·목록·텍스트 표 생성 | 1-A |
| `background.js` | `get-jira-graph`, 탭 안 조회 함수, 경량 그래프 보관, `get-session-history` 반환 추가 | 1-A |
| `sidepanel/jira-ui.js` (신규) | 관계도 카드(`[그래프 \| 목록]`), 이슈 열기, 안내 | 1-A |
| `sidepanel/viz-ui.js` | [내보내기] 메뉴, 이미지 복사 | 1-A |
| `sidepanel/sidepanel.js` | 버튼 분기, 관계도 복원, 테마 전환 시 재생성, 슬라이드 자동 선택 제거, 확대 창 노드 클릭 | 1-A |
| 위 파일들 | 더 펼치기, 완료 숨기기, 방향 전환, AI로 분석, 다른 형식으로 | 1-B |
| `sidepanel/viz-parse.js`, `viz-ui.js` | `<!-- mindmap -->` 구간 해석(`scanLines` 공유), 스트리밍 플레이스홀더, 위젯 연동 | 2 |
| `sidepanel/mindmap-ui.js` (신규) | 자체 순수 SVG 마인드맵 렌더·접기/펼치기 (순수 레이아웃은 `viz-parse.js` 또는 `lib/mindmap-layout.mjs`에 분리) | 2 |
| `sidepanel.html`, `styles.css`, `i18n.js` | 스크립트, 스타일, 영어 번역 | 1-A, 1-B, 2 |
| `PRIVACY.md`, `README.md`, `CLAUDE.md` | 동작 설명 | 1-A, 1-B, 2 |
| `test/jira-graph.test.mjs`, `test/mindmap.test.mjs` (신규) 등 | §7 | 1-A, 1-B, 2 |

- 2순위 `markmap` 대안을 선택하는 경우에만 번들 파일(`sidepanel/markmap*.js`)과 라이선스 파일이 추가된다.
- `manifest.json`의 권한은 늘리지 않는다. 지금처럼 버튼을 누를 때 그 사이트만 요청한다.
- `PRIVACY.md`에는 "JIRA에서 시각화를 누르면 연결된 이슈의 키·제목·상태·유형·우선순위·상위/하위·링크 관계를 읽어 브라우저의 세션 저장소에 둔다(브라우저를 닫으면 지워짐). 브라우저 안에서만 쓰고, [AI로 분석](1-B)을 누를 때만 보낸다. 연결된 이슈가 없거나 읽지 못하면 이슈 페이지의 본문을 보낸다"를 적는다. 지금 방침은 활성 탭의 본문만 설명한다.
- Native Host는 바뀌지 않는다.

## 6. 사내 JIRA에서 확인할 것

공식 문서만으로 확정하지 못한 항목이다. 1-A는 다를 수 있다고 보고 방어적으로 구현하고, **사내 JIRA 확인 전에는 실제 동작을 보장하지 않는다.** 1-B는 확인한 뒤 시작한다.

| 항목 | 다르면 |
|---|---|
| 로그인한 탭에서 REST 조회가 되는가 | 1단계 방식 자체를 다시 정한다 |
| JIRA 버전, 하위 경로, `ajs-context-path` 메타 | API base URL 계산 방식 조정 |
| SSO 리다이렉트(비-JSON 200 HTML 응답) | 로그인 만료 판별 조건 조정 |
| 상태 분류(`statusCategory`) 키 | 상태 색 규칙 조정 |
| 링크 종류 이름 | 차단으로 볼 이름 추가 |
| `Epic Link`·`Epic Name`·`Parent Link` 필드 id | 없는 필드는 생략하고 그린다 |
| `cf[<id>] = KEY` JQL 동작 | 에픽 하위 조회 방식 조정 |
| `validateQuery=false` 지원 및 볼 수 없는 이슈 혼합 묶음 조회 | 개별 조회(동시 4개) 폴백 |
| 요청 횟수 제한 | 동시 조회 수를 줄인다 |

`cfEpicJql`은 지금 이슈가 에픽이 아니면 400일 수 있으므로 에픽에서도 한 번 돌려 본다. `fetch-error`는 SSO 리다이렉트나 네트워크 오류다.

점검 방법: 연결된 이슈가 있는 JIRA 이슈를 열고 `F12` → Console에 붙여 넣는다. 읽기만 하며 이슈 제목·내용·쿠키는 출력하지 않는다. 링크 종류 이름은 출력되므로 공유 전에 확인한다.

```js
(async () => {
  const url = new URL(location.href);
  const keyMatch =
    url.pathname.match(/\/browse\/([A-Z][A-Z0-9_]*-\d+)/) ||
    url.pathname.match(/\/projects\/[^/]+\/issues\/([A-Z][A-Z0-9_]*-\d+)/);
  const key = keyMatch ? keyMatch[1] : url.searchParams.get('selectedIssue');
  if (!key || !/^[A-Z][A-Z0-9_]*-\d+$/.test(key)) {
    return console.log('이슈 키가 있는 JIRA 이슈 주소에서 실행하세요');
  }
  const metaCtx = document.querySelector('meta[name="ajs-context-path"]')?.getAttribute('content');
  const fallbackBase = (location.href.match(/^(.*)\/browse\//) || [])[1] || location.origin;
  const base = typeof metaCtx === 'string'
    ? location.origin + metaCtx.replace(/\/+$/, '')
    : fallbackBase.replace(/\/+$/, '');
  const get = async (path) => {
    let r;
    try {
      r = await fetch(base + path, { headers: { Accept: 'application/json' } });
    } catch (e) {
      return { status: 'fetch-error', redirected: null, contentType: String(e.message), body: null };
    }
    const contentType = r.headers.get('content-type') || '';
    const isJson = /application\/json/i.test(contentType);
    return {
      status: r.status,
      redirected: r.redirected,
      contentType,
      body: isJson ? await r.json().catch(() => null) : null,
    };
  };
  const info = await get('/rest/api/2/serverInfo');
  const fields = await get('/rest/api/2/field');
  const issue = await get(`/rest/api/2/issue/${key}?fields=status,issuelinks,subtasks,parent`);
  const f = issue.body?.fields || {};
  const links = f.issuelinks || [];
  const linked = links[0]?.outwardIssue || links[0]?.inwardIssue;
  const missingJql = encodeURIComponent(`key in (${key}, ${key.split('-')[0]}-99999999)`);
  const batchDefault = await get(`/rest/api/2/search?fields=status&jql=${missingJql}`);
  const batchValidateFalse = await get(`/rest/api/2/search?fields=status&validateQuery=false&jql=${missingJql}`);
  const fieldList = Array.isArray(fields.body) ? fields.body : [];
  const findFields = (re, nameRe) => fieldList
    .filter((x) => re.test(x.schema?.custom || '') || (nameRe && nameRe.test(x.name || '')))
    .map((x) => ({ id: x.id, customId: x.schema?.customId ?? null, custom: x.schema?.custom || null }));
  const epicLinkFields = findFields(/gh-epic-link/, /^epic link$/i);
  const epicLabelFields = findFields(/gh-epic-label/, /^epic name$/i);
  const parentLinkFields = findFields(/jpo-custom-field-parent/, /^parent link$/i);
  const epicCustomId = epicLinkFields[0]?.customId || (epicLinkFields[0]?.id?.match(/(\d+)$/) || [])[1];
  const cfJql = epicCustomId
    ? await get(`/rest/api/2/search?fields=status&maxResults=1&jql=${encodeURIComponent(`cf[${epicCustomId}] = ${key}`)}`)
    : null;
  const pickHttp = (r) => ({ status: r.status, redirected: r.redirected, contentType: r.contentType });
  console.log(JSON.stringify({
    metaContextPath: metaCtx ?? null,
    hasSubPath: new URL(base).pathname !== '/' && new URL(base).pathname !== '',
    http: {
      info: pickHttp(info),
      field: pickHttp(fields),
      issue: pickHttp(issue),
      batchDefault: pickHttp(batchDefault),
      batchValidateFalse: pickHttp(batchValidateFalse),
      cfEpicJql: cfJql ? pickHttp(cfJql) : null,
    },
    version: info.body?.version,
    deployment: info.body?.deploymentType,
    statusCategory: f.status?.statusCategory?.key,
    linkTypes: [...new Set(links.map((l) => l.type?.name))],
    linkedIssueFields: Object.keys(linked?.fields || {}),
    subtasks: (f.subtasks || []).length,
    epicLinkFields,
    epicLabelFields,
    parentLinkFields,
  }, null, 2));
})();
```

## 7. 단계와 완료 기준

```text
 1-A              점검             1-B              2단계            3단계(선택)
┌─────────────┐  ┌────────────┐  ┌─────────────┐  ┌─────────────┐  ┌────────────┐
│조회·관계도  │  │사내 JIRA   │  │더 펼치기    │  │자체 SVG     │  │보드·검색   │
│목록·내보내기│─▶│실제 동작   │─▶│완료 숨기기  │─▶│마인드맵     │─▶│에픽 전체   │
│슬라이드 제거│  │(§6)        │  │AI로 분석    │  │             │  │            │
└─────────────┘  └────────────┘  └─────────────┘  └─────────────┘  └────────────┘
```

**1-A**
- [ ] 연결된 이슈가 있는 JIRA 이슈에서 AI 요청 없이 `LR` 관계도가 나오고, 15개를 넘으면 목록이 먼저 나온다.
- [ ] 노드·목록 행·확대 창 노드를 누르면 새 탭에서 이슈가 열린다. 새로고침이 된다.
- [ ] [내보내기]의 이미지 복사, PNG·SVG 저장, 텍스트 복사, Mermaid 코드가 된다. 일반 Mermaid 위젯에도 적용된다.
- [ ] 라이트/다크 전환 시 관계도 색이 새 테마로 바뀐다.
- [ ] 관계 없음, 로그인 만료(예외 포함), 시간 초과에서 이유를 알리고 이슈 내용을 AI로 정리한다. 권한 거부는 안내와 [권한 다시 요청]만 보인다.
- [ ] JIRA가 아닌 사이트의 `/browse/ABC-1` 주소는 일반 웹페이지로 처리한다.
- [ ] 관계도만 있는 대화에서도 탭을 바꿨다 돌아오면 관계도가 남는다(세션당 5개·전체 30개).
- [ ] 조회 중 탭을 바꾸면 다른 탭의 대화에 그리거나 보내지 않는다.
- [ ] 일반 페이지에서 슬라이드가 저절로 나오지 않는다. 긴 글은 Mermaid `mindmap`을 쓴다.
- [ ] 테스트: 주소 판별(하위 경로·`/projects/…`·`?selectedIssue=`), 링크 방향·중복·순환, `linkStyle` 인덱스, 이슈 상한, 묶음 조회 400 폴백, 에픽 조회, 비-JSON·예외, 제목 자르기와 이스케이프, 잘못된 키, 필드 없음, 노드 id 역참조, 보관 상한과 복원.

**1-B** (사내 JIRA 확인 후)
- [ ] 더 펼치기, 완료 숨기기(경유 이슈 유지·점선), `TD` 전환이 된다.
- [ ] [AI로 분석]과 "다른 형식으로"(슬라이드 포함)가 `skipPageContext: true`로 전송된다.

**2단계**
- [ ] 긴 설명 글에서 자체 순수 SVG 마인드맵이 접고 펼쳐지며, 모두 펼치기/접기·확대 모달 연동·SVG/PNG 저장·다크 테마·숨은 탭 렌더가 된다.
- [ ] 스트리밍 중 `<!-- mindmap -->` 구간이 플레이스홀더로 표시되어 원문 깜빡임이 없고, 대화를 다시 열어도 그려진다.
- [ ] 절차·호출 순서·수치 페이지는 지금처럼 다이어그램으로 나온다.
- [ ] 테스트: 닫히지 않은 표시, 빈 개요, 건너뛴 제목 단계, 코드 펜스 안 주석 무시(`scanLines`), 항목 속 HTML·스크립트(순수 SVG `textContent` 확인), 다크 테마, Canvas 폭 계산/줄바꿈.
- [ ] 실제 쓰는 모델로 페이지 10개를 돌려 형식 선택과 렌더 성공률을 기록한다.

**3단계**는 앞 단계를 써 본 뒤 결정한다.

## 8. 하지 않을 것

- JIRA Cloud, JIRA 수정(상태 변경·댓글), API 토큰 저장
- 이슈 설명·댓글을 읽어 숨은 관계를 추측하기 *(※ 2026-12-31 후속 스펙 [`visualize_jira_content_spec.md`](./visualize_jira_content_spec.md)에서 2단계 IPC `get-jira-content`로 **시작 이슈** 본문·댓글·이력 기반 내용 다중 다이어그램 시각화를 추가. 관계도 그래프 자체는 기존처럼 메타데이터만 사용)*
- 외부 렌더링 서비스 사용(참조 저장소는 Google 차트 서버로 이미지를 만든다)

## 9. 결정 사항 (2026-12-30)

| # | 질문 | 결정 |
|---|---|---|
| 1 | 관계도 기본 단계 | 2단계 |
| 2 | 완료된 이슈 | 20개 이하면 표시, 넘으면 숨긴 상태로 시작(1-B) |
| 3 | 다른 프로젝트의 이슈 | 포함 |
| 4 | 관계가 없거나 조회에 실패했을 때 | AI로 자동 정리 |
| 5 | 마인드맵 렌더러 | 자체 순수 SVG |
| 6 | 좁은 패널 보조 보기 | `[그래프 \| 목록]` 포함, 15개 초과면 목록 먼저. 방향은 `LR` 기본 |
| 7 | JIRA에서 권한 거부 | 안내 + [권한 다시 요청] |
| 8 | 1단계 범위 | 1-A와 1-B로 나눔 |
| 9 | 확대 창에서 조작 | 관계도는 이슈 열기만, 마인드맵은 보기만 |
| 10 | 내보내기 | 메뉴 하나로 묶고 이미지·텍스트 복사 추가 |
