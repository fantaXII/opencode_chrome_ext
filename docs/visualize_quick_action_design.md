# [📊 시각화] 빠른 실행 버튼 설계

> **최종 구현은 v2.29.2의 기존 렌더러(mermaid 11.17.2)에 추가하는 방식이다** (2026-12-28).
> 이 문서는 렌더러가 없다고 보고 쓴 설계다. 아래 차이가 본문보다 우선하고, 채택하지 않은 절은 "채택하지 않음"으로 표시했다.
>
> | 절 | 달라진 점 |
> |---|---|
> | §0·§8 버전 | mermaid 13.0.0 대신 **11.17.2**(이미 번들). `htmlLabels:true`라 `foreignObject` 라벨을 쓴다 |
> | §8 렌더·소독 | Shadow DOM·렌더 큐·전용 소독 대신 기존 위젯(`createMermaidWidget`, `createMermaidSvgSanitizer`, 렌더 캐시). 스트리밍 중 바로 그리고 도구 카드도 그린다 |
> | §8 테마 | "다크에서도 라이트" 대신 기존 다크 테마와 테마 전환 |
> | §8 디렉티브 | 지우지 않는다. `initialize`의 `secure`에 `themeCSS`를 더해 막는다(정상 `theme` 디렉티브는 동작). 11.17.2에서 `themeCSS`의 `@keyframes`가 패널 문서에 전역 적용되는 것을 확인했다. `fontFamily`·`altFontFamily`·`themeVariables`로는 바뀌지 않았다 |
> | §8 크게 보기 | `<dialog>` 대신 다이어그램은 기존 확대 모달, 슬라이드는 그 아래 층의 고정 전체 화면. 토스트를 옮기지 않는다 |
> | §8 저장 | 배경은 렌더 당시 테마(라이트 흰색, 다크는 위젯 배경색). 위젯 헤더와 확대 모달에 버튼 |
> | §8 오류 | 기존 오류 상자(원본 코드 표시)에 오류 첫 3줄과 버튼을 더한다 |
> | §8 슬라이드 | 숨은 장도 함께 그린다(렌더 캐시 사용) |
> | §10 파일 | `visuals.js`는 없다. `viz-parse.js`(순수 함수) + `viz-ui.js`(캐러셀·저장), 나머지는 `sidepanel.js`. `mermaid.LICENSE.txt`는 11.17.2 기준(SHA-256 `581ed7d74bd9048d0e3a91363927d72ef22942d7722546b27f7cc29e35390eb8`) |
> | §12 결정 1 | 13.0.0 → 기존 11.17.2 유지 |

범위: 빠른 실행 기본 버튼 [📊 시각화], Mermaid 렌더링, 슬라이드 캐러셀. 임의 HTML/SVG 실행과 CSP 완화는 하지 않는다(강화만 한다). 리뷰는 `visualize_quick_action_design_review.md`, 반영 여부는 §14.

## 0. 요약

- mermaid **13.0.0**의 `dist/mermaid.min.js`를 `sidepanel/`에 번들하고 처음 필요할 때만 로드한다(§12 결정 1).
- 다이어그램은 SVG 전용 DOMPurify 설정으로 소독해 **다이어그램마다 Shadow DOM**에 넣는다. 다크 모드에서도 라이트 테마 + 흰 카드다.
- 소독에는 `ADD_ATTR:['dominant-baseline']`이 필요하다. 없으면 xychart·quadrantChart 글자 위치가 어긋난다(§13).
- manifest CSP는 `style-src 'self' 'unsafe-inline'; font-src 'self'`를 **더해 강화**한다.
- 모델 출력은 자주 깨진다. 원문을 먼저 렌더하고 **실패했을 때만 전처리(`\"`, `\n` 되돌리기)해 한 번 더** 렌더하며, 그래도 실패하면 오류 화면과 "고쳐서 다시 그리기"를 보여 준다(§12 결정 2).
- 슬라이드는 코드 펜스가 아니라 `<!-- slides -->` … `<!-- /slides -->` 표시로 감싼다.
- 긴 사용자 말풍선은 일반 규칙으로 접는다(§12 결정 3).
- 상위 모델 재측정은 하지 않고 먼저 구현해 실사용으로 조정한다(§12 결정 4).

## 1. 실측 환경

- Chromium(Playwright 1134) `--headless=new`에 압축 해제 확장을 로드했다. 확장 페이지 CSP는 현재 `manifest.json`과 같은 문자열이다.
- §2~§6은 1차 실측, §13은 리뷰 뒤의 추가 실측(A~E)이다. §13의 결과가 앞 절과 다르면 §13이 맞다.
- DOMPurify는 저장소의 `sidepanel/purify.min.js`(3.2.6).
- 모델: `opencode run --pure`(1.19.4), `zai/glm-4.5-flash`, `zai/glm-4.7-flash`.
- 스크립트: `.herdr-flow/work/dev-team2/viz-measure/`(`mm/` 렌더·보안, `q/` 프롬프트·샘플·파서). scratchpad 절대 경로가 박혀 있어 다시 돌리려면 경로를 바꿔야 한다. 모델 원문 출력은 보존하지 않았다.

## 2. 실측 1 — 버전·크기·라이선스·CSP

| | 11.17.2 | 13.0.0 (latest) |
|---|---|---|
| `mermaid.min.js` | 3,572,661 B | 2,661,855 B |
| gzip -9 | 975,709 B | 936,883 B |
| `eval(` / `new Function` | 0 / 0 | 0 / 0 |
| `Function(` 문자열 | 26 (`callFunction` 같은 메서드 이름, lodash의 `Function("return this")` 대체 경로) | 0 |
| 확장 페이지 CSP 위반 | 0건 | 0건 |
| 렌더 중 외부 요청 | 0건 | 0건 |
| 라이선스 | MIT | MIT + `THIRD_PARTY_NOTICES`(d3-sankey BSD-3 등) |

- CSP가 실제로 적용된 상태였다. 테스트 도구의 문자열 평가가 `EvalError … 'unsafe-eval' is not an allowed source`로 막혔다.
- 2026-12-27 기준 npm `latest`는 13.0.0이다(12.x는 12.4.1, 11.x는 11.17.2). 작업 지시의 "최신 v11"과 다르므로 둘 다 쟀다.
- 전역 이름은 `globalThis.mermaid`. `<script src>` 태그로 로드한다. `mermaid.version`은 노출되지 않았다(null).
- 렌더 시간: 첫 렌더 0.6~2.1초, 두 번째부터 0.04~0.64초, JS 힙 10~13MB. 스크립트 로드 시간은 0.9초(13, 1회)~17.8초(11, 1회)로 편차가 커서 근거로 쓰지 않는다. 실제 Windows Chrome에서 다시 재야 한다.

## 3. 실측 2 — 다이어그램 종류

두 버전 모두 렌더 성공: flowchart, sequence, mindmap, timeline, block-beta, architecture-beta, xychart-beta, quadrantChart, pie, sankey-beta, kanban, state, er, class, gantt, journey, gitGraph, radar, treemap.

- **xychart의 한글 축 항목은 따옴표가 필요하다.** `x-axis [1월, 2월]`은 두 버전 모두 실패, `["1월","2월"]`은 성공.
  - 13.0.0 오류: ``Error at line 3, column 12: Unexpected character `월`; quote the text to use it``
  - 11.17.2 오류: `Lexical error on line 3. Unrecognized text.`
- **architecture-beta 아이콘**: 내장 `cloud`/`database`/`server`/`disk`는 `<image>` 0개, 외부 요청 0건. iconify 팩은 `registerIconPacks`로 등록해야 하며 등록하지 않는다.
- 문법 오류 시 `render()`는 예외를 던진다. **11.17.2는 `body`에 `div#d<id>`를 남기고, 13.0.0은 남기지 않았다.** `parse(code, {suppressErrors:true})`는 `false`를 돌려준다.
- 헤드리스 리눅스에 한글 글꼴이 없어 스크린샷의 한글은 빈 네모였다. 텍스트 보존은 DOM 문자열로 확인했다.

## 4. 실측 3 — DOMPurify

`USE_PROFILES:{svg:true, svgFilters:true}`로 소독한 뒤 라벨 문자열이 남았는지 확인했다.

| 조건 | 결과 |
|---|---|
| 11.17.2 기본(htmlLabels) | **깨짐.** flowchart 0/3, mindmap·er·class·kanban 0/2, state 1/2 |
| 11.17.2 기본 + `html:true`, `ADD_TAGS:['foreignObject']` | `foreignObject` 태그는 남지만 라벨은 여전히 소실 |
| 11.17.2 `htmlLabels:false` | 손실 없음 |
| 13.0.0 기본 / `htmlLabels:false` | 손실 없음(`foreignObject` 0개) |

- 채택: `htmlLabels:false`(최상위와 `flowchart` 모두). 소독 설정 전체는 §8. 위 표는 라벨 **문자열**만 본 것이라 속성 손실은 잡지 못했다(§13 C).
- 11.17.2의 journey는 `htmlLabels:false`여도 `foreignObject` 3개가 나오지만 확인한 글자는 남았다.
- 기존 `MD_SANITIZE_CONFIG`는 `svg`·`style`을 금지한다. 이 설정은 바꾸지 않고 SVG 전용 설정을 따로 둔다.
- XSS 시도(`<img onerror>`, `<script>`, `click A href "javascript:…"`), `securityLevel:'strict'`:
  - 13.0.0: `img`·`script`·`on*` 속성·`a` 0개. `onerror` 문자열은 이스케이프된 `tspan` 글자로만 남았다.
  - 11.17.2: `foreignObject` 라벨 안에 `img` 1개와 `a` 1개가 남았다(`on*` 속성·`script`·`javascript:` 없음). DOMPurify를 2차 방어로 유지해야 하는 이유다.

## 5. 실측 4 — PNG 저장

SVG → `data:image/svg+xml` → `<img>` → canvas(2배) → `toDataURL`.

- 메타 charset을 넣은 뒤의 실행에서 4개 조합 × 성공한 전 종류가 로드·내보내기 성공, **tainted 0건**. `foreignObject`가 있는 11.17.2 기본 출력도 포함한다.
- 첫 실행(테스트 페이지에 `<meta charset>` 없음)에서는 일부가 `img load error`였다. 원인은 따로 분리하지 않았다.
- `data:` URL을 써야 한다. CSP `img-src 'self' data:`라 `blob:` 이미지는 막힌다. `blob:` + `foreignObject`의 taint는 재지 않았다.
- 구현: `viewBox`에서 `width`/`height`를 채우고, 흰 배경을 칠한 뒤 그린다. 파일 저장은 `<a download>`.

## 6. 실측 5 — 모델 품질

샘플 5개(절차·구조·연대기·수치·긴 기술문서)를 직접 작성했다. 외부 페이지는 쓰지 않았다.

### 사용하지 못한 모델
`zai/glm-4.7`(설정 기본값: 잔액 부족), `opencode/*`(키 만료 또는 모델 없음), `google/*`(크레딧 소진), `aihubmix/*`(키 비활성), `openrouter/*:free`(시간 초과·서버 오류). 따라서 **아래 수치는 GLM flash 2종의 것이며 표본이 작다.** 확장의 실제 전송 경로(페이지 머리말 포함)가 아니라 `opencode run`으로 보냈다.

### 문법 (mermaid 13.0.0으로 검증)

| 프롬프트 | 원문 통과 | 전처리 후 | 주된 실패 |
|---|---|---|---|
| v1 (flash 4.5) | 2/4 | 2/4 | `architecture-beta`를 골라 문법을 지어냄 |
| v2 (flash 4.5) | 6/8 | 8/8 | `\"` 이스케이프 |
| v2 (flash 4.7) | 1/3 | 2/3 | `\"`, 따옴표 짝 |
| v3 (flash 4.5) | 1/3 | 2/3 | `\"`, 라벨 속 따옴표 |
| v3 슬라이드 (flash 4.7) | 2/2 | 2/2 | — |
| **v4 (flash 4.5 + 4.7)** | **10/14** | **13/14** | `\"` |

전처리 = `\"` → `"`, `\n` → `<br/>`.

### 형식 선택과 형식 계약
- 적절했던 것: 절차→flowchart, 연대기→timeline, 구조→flowchart(v2부터), 수치→xychart·pie.
- 긴 기술문서는 "슬라이드" 규칙이 있어도 대부분 flowchart 하나로 답했다.
- 수치 문서는 다이어그램을 여러 개 냈다(v2: 4개, v4: 슬라이드 6장). 여러 블록을 모두 그려야 한다.
- **코드 펜스 방식(````` ````slides `````)은 2/2 실패**했다. 닫는 펜스 길이가 다르거나 3개 백틱으로 열어 중첩이 깨졌다.
- **`<!-- slides -->` 표시 방식은 5/5 여닫기 성공**(영어 프롬프트 §13 E에서도 2/2). 다만 `---`를 빠뜨리거나 `##`만 써서 1장이 되는 응답이 있었다(v4s 1건). → `---`와 `# 제목`으로 나누고, 1장뿐이면 `## `로 다시 나눈다.
- v4에서 mermaid 펜스를 아예 빠뜨린 응답 1건(9건 중). 이 경우는 일반 텍스트로 보인다.

## 7. 실측 6 — 코드 연결 지점

| 지점 | 내용 |
|---|---|
| `updateBlockElement` | 텍스트 블록을 `renderMarkdown`으로 다시 씀. `raw`가 같으면 건너뜀 |
| `blockRenderScheduler` | 프레임마다 위를 호출. 여기서는 그리지 않는다 |
| `enhanceCodeBlocks` | 확정 시점에만 불림: `addBotMessage`(기록 복원 포함), `splitActiveMessage`, `handleTurnStart`, `message-complete` 정상·오류 경로 |
| `loadAndRenderHistory` → `addBotMessage` | 기록 다시 그림도 같은 경로 |
| `restoreActiveStream` | 진행 중 텍스트는 완료될 때까지 코드로 보임 |
| `runQuickAction` → `requestPageAccess` → `sendPresetPrompt` | `readPage`는 기존 기본 버튼과 같은 경로. 추가 작업 없음 |

- **훅: 확정 시점의 `enhanceCodeBlocks` 호출을 `finalizeMessageContent(container)`로 바꾼다**(§8). 완료 뒤에만 그린다.
- 컨테이너는 두 모양이다. `addBotMessage`는 컨테이너 자체가 `[data-raw]`이고, 스트리밍 경로의 `.message-blocks`는 자식 `.text-block`이 `[data-raw]`를 갖는다.
- `cancelMessage`는 지금 `renderBlocks`만 부른다.
- 비동기 렌더 중 대화가 지워질 수 있다(§8의 `isConnected` 확인).
- **기존 사용자에게는 새 기본 버튼이 맨 앞에 붙는다.** `normalizeQuickActions`가 빠진 기본 버튼을 `[...missing, ...out]`으로 앞에 놓기 때문이다. 삽입 규칙은 §8 "빠른 실행 버튼". `test/quick-actions.test.mjs`의 순서 기대값도 바뀐다.
- 버튼 프롬프트가 사용자 말풍선·↑ 기록에 그대로 보인다. v4는 2,000자 안팎이다. 긴 말풍선 접기로 해결한다(§8, §12 결정 3).

## 8. 설계

### 확정 시점 처리: `finalizeMessageContent(container)`
`addBotMessage`(기록 복원 포함), `splitActiveMessage`, `handleTurnStart`, `message-complete`(정상·오류)에서 부른다. 순서는 다음과 같다.

1. `[data-raw]` 텍스트 요소별 슬라이드 분할. 구간이 있으면 `before`/슬라이드/`after`를 각각 `renderMarkdown`해 **그 요소 안에** 넣는다. `.text-block` 요소와 `dataset.raw`는 바꾸지 않는다(`updateBlockElement`가 `raw` 비교로 재파싱을 건너뛰어야 한다).
2. `enhanceCodeBlocks`(기존 함수). mermaid 펜스는 기존 위젯으로 바꾼다.

- 멱등: 처리한 텍스트 요소에 `data-finalized`를 둔다.
- `cancelMessage`는 캐러셀로 바꾸지 않는다. 닫히지 않은 mermaid 플레이스홀더만 코드 블록(복사 머리말, 오류 상자·다시 그리기 없음)으로 되돌린다. 닫힌 펜스의 그림은 그대로다.
- 닫히지 않은 mermaid 펜스는 기존 렌더러가 그리기를 시도한다. "고쳐서 다시 그리기"만 두지 않는다.
- 슬라이드로 바뀌면 높이가 크게 줄므로 전환 뒤 `scrollToBottom()`(따라가기 상태 존중).

### 로드와 렌더 큐 — 채택하지 않음(기존 렌더러 사용)
- `loadMermaid()`: `<script src=chrome.runtime.getURL('sidepanel/mermaid.min.js')>`를 한 번만 넣는 single-flight Promise. 전역 이름은 `mermaid`. 실패하면 캐시를 비우고 코드는 그대로 둔다.
- script 순서: `viz-parse.js`(전역 `VizParse`) → `visuals.js`(전역 `Visuals`) → `sidepanel.js`. 두 모듈은 `module.exports`도 둔다.
- `initialize({startOnLoad:false, securityLevel:'strict', htmlLabels:false, flowchart:{htmlLabels:false}, suppressErrorRendering:true, theme:'default'})`. 시스템이 다크여도 `default`다. `maxEdges`는 기본값을 유지한다. 코드 50,000자 초과는 그리지 않는다.
- 하나씩 렌더하고 항목 사이에 `setTimeout(0)`. **렌더 시작 전과 삽입 전**에 `isConnected`를 확인해 버려진 항목은 건너뛴다.
- 대기 중에는 "다이어그램 그리는 중…"을 보여 준다. id는 `viz-m-<순번>`.
- `render(id, code, box)`의 `box`는 `all:initial`인 화면 밖 `div`다(패널 CSS가 크기 측정에 섞이지 않게). 끝나면 지운다.
- `IntersectionObserver`는 쓰지 않는다. 슬라이드의 다이어그램만 그 장을 처음 볼 때 그린다.

### 렌더와 소독 — 채택하지 않음(기존 렌더러 사용)
1. CRLF 정규화 → `%%{…}%%` 디렉티브와 맨 앞 YAML frontmatter 제거(더 바뀌지 않을 때까지 반복).
2. **원문 코드**로 `render`. 실패하면 전처리한 코드가 다를 때만 새 id로 한 번 더. 둘 다 실패하면(달라지지 않으면 첫 실패에서) 오류 화면.
3. 소독:
   ```js
   DOMPurify.sanitize(svg, {
     USE_PROFILES: { svg: true, svgFilters: true },
     FORBID_TAGS: ['a','foreignObject','image','use','script','iframe','object','embed',
                   'animate','animateMotion','animateTransform','set'],
     ADD_ATTR: ['dominant-baseline'],
     RETURN_DOM_FRAGMENT: true,
   })
   ```
   이어서 `<style>` 텍스트와 속성값의 `@import`, `#`으로 시작하지 않는 `url()`을 없애고, `#`이 아닌 `href`/`xlink:href`를 지운다. `use`는 실제 출력에 없어 허용 예외를 두지 않는다.
4. `<pre>` 자리에 `figure.mermaid-figure`를 넣고 그 안의 호스트에 **Shadow root**를 붙인다. 내부 스타일: `:host{all:initial;display:block;background:#fff;padding:8px;border-radius:8px} svg{display:block;max-width:100%;height:auto}`. 소독에서 `role`이 지워지므로 호스트에 `role="img"`와 `aria-label`(다이어그램 종류)을 둔다.
5. 원문 코드는 `figure`의 `data-code`에 둔다. [그림/코드] 토글과 복사 대상은 **원문**이다(전처리한 코드가 아니다).

기존 `MD_SANITIZE_CONFIG`와 전역 DOMPurify 훅은 바꾸지 않는다.

### CSP
`extension_pages`에 `style-src 'self' 'unsafe-inline'; font-src 'self'`를 더한다. `script-src 'self'` 등 기존 지시문은 그대로다(§13 C·패널 확인).

### 슬라이드 규약

```
<!-- slides -->
# 제목
- 불릿
---
# 제목
```mermaid
…
```
<!-- /slides -->
```

- 입력은 CRLF를 LF로 바꾼다.
- 표시는 펜스 **밖**의 단독 줄만 인정한다. `---`·`# `도 펜스 밖에서만 나눈다.
- 닫는 펜스는 여는 펜스와 따로 검사한다: `/^ {0,3}(`{3,}|~{3,})\s*$/`이고 문자 종류가 같고 길이가 같거나 길어야 한다.
- 나눈 결과가 1장이면 `## `로 다시 나눈다. 그래도 1장이면 일반 마크다운.
- 닫는 표시가 없으면 끝까지를 슬라이드로 본다.
- **첫 구간만** 지원한다. 두 번째 구간부터는 `after`의 일반 마크다운이다.

### 캐러셀 UI
- 카드 하나에 한 장. 아래에 [‹] `2 / 6` [›] [⤢ 크게 보기].
- 첫 장에서 [‹], 마지막 장에서 [›]를 비활성화한다(순환 없음).
- ←/→ 키는 카드에 포커스가 있을 때만.
- `role="region"`, `aria-roledescription="carousel"`, 쪽 번호에 `aria-live="polite"`, 버튼에 `aria-label`.
- 긴 장은 카드 안에서 스크롤.

### 긴 사용자 말풍선 접기
- 모든 사용자 말풍선에 같은 규칙. 새 전송·기록 다시 그림·대기 메시지가 모두 `addUserMessage`를 거친다.
- 접는 조건: 6줄 초과 또는 300자 초과(초깃값, 미실측). `viz-parse.js`의 `shouldCollapse(text)`로 판단한다. 숨은 패널에서는 높이를 잴 수 없다.
- 접으면 앞 4줄(`line-clamp`, `pre-wrap`과의 동작은 구현 때 확인)과 [더 보기], 펼치면 [접기]. 버튼에 `aria-expanded`.
- 버튼은 사용자 말풍선의 보라 배경 위에 있으므로 글자색 `--on-accent` + 밑줄로 대비를 확보한다.
- 글은 `.user-text`로 감싸 그것만 접는다. 첨부 목록과 `page-read-badge`·`queue-badge`는 접지 않는다.
- `data-prompt`와 입력 기록(↑/↓)은 **원문 유지**. 다른 빠른 실행 버튼과 같고, 기록 복원 뒤에는 내장 프롬프트를 구분할 방법이 없다.

### 크게 보기·저장
- 다이어그램은 기존 확대 모달을 쓴다. 슬라이드는 모달 아래 층(z-index 900)의 고정 전체 화면이다(`<dialog>`는 채택하지 않음).
- 줌·이동은 기존 모달 동작 그대로다(25~400%·맞춤·드래그는 채택하지 않음).
- Esc는 맨 위 층 하나만 닫는다(capture 핸들러). 슬라이드는 배경 클릭으로도 닫고 연 버튼에 포커스를 돌린다.
- PNG: `DOMParser`/DOM에서 `viewBox` 기준으로 `width`·`height`·`xmlns`를 **덮어쓰고** `XMLSerializer`로 직렬화 → `data:` URL → canvas. 배율 `min(2, 8192 / 긴 변)`. 0.5 미만이어도 저장하고 "그림이 너무 길어 PNG 글자가 작습니다. SVG로 저장하세요." 토스트를 띄운다. 배경은 렌더 당시 테마.
- SVG: 같은 직렬화 결과(배경 `rect` 포함)를 저장한다.
- 파일명 `diagram-YYYYMMDD-HHmmss.svg/.png`. 실패하면 `showToast`.

### 오류와 "고쳐서 다시 그리기"
- 원문과 전처리 렌더가 모두 실패하면 원래 코드 블록(복사 버튼 부착), **원문 렌더의** 오류 첫 3줄(`textContent`), [고쳐서 다시 그리기].
- 누르면 버튼을 비활성화하고 같은 세션에 보낸다. 응답 중이면 대기 메시지.
- `send-message`/`queue-message`에 `skipPageContext: true`를 주면 background는 제목·URL을 포함해 **페이지 정보를 전혀 붙이지 않는다**(전역 `full`, 세션별 full보다 우선). 사이드패널의 대기 큐 항목(`local` 재전송 포함)도 이 값을 보존한다.
- 코드는 코드 속 가장 긴 백틱 연속보다 긴 백틱 펜스(최소 3)로 감싼다.
- 원문 코드가 10,000자를 넘으면 버튼 대신 "코드가 길어 자동 수정 요청을 할 수 없습니다" 안내.
- 자동 재시도는 하지 않는다. 프롬프트는 §9.

### 빠른 실행 버튼
- `BUILTIN_QUICK_ACTIONS.visualize`: `label`, `tooltip`("현재 페이지를 다이어그램이나 슬라이드로 시각화합니다."), `prompt: {ko, en}`. 시각화·수정 프롬프트는 `i18n.js`의 키로 쓰지 않고 코드에서 UI 언어로 고른다. label·tooltip은 `t()`.
- `btn.title`: 기본 버튼은 `tooltip`(없는 기존 3개는 지금처럼 프롬프트), 그 밖의 버튼은 프롬프트 앞 120자 + `…`. 뒤의 "우클릭" 안내는 그대로.
- `normalizeQuickActions`: 빠진 기본 버튼은 `BUILTIN_QUICK_ACTION_IDS` 순서상 **바로 앞 기본 버튼의 뒤**에 넣고, 그것이 목록에 없으면 맨 앞에 넣는다. ID 순서대로 처리한다.

## 9. 프롬프트

아래 시각화 프롬프트는 측정한 판(한국어 v4, 영어 1판)에서 **두 곳만 고친 것**이고, 고친 뒤에는 모델로 재지 않았다: sequenceDiagram 참여자 이름의 따옴표 제거(따옴표가 화면에 보였다), `<br/>`는 flowchart·sequenceDiagram·mindmap에서만 허용(mermaid 11.17.2는 다른 종류의 제목·항목에서 글자 그대로 보여 준다). 두 언어 모두 "페이지와 같은 언어로" 쓴다.

### 시각화 — 한국어

~~~~text
이 페이지의 내용을 시각화해 주세요. 도구는 쓰지 말고 바로 답하세요.

## 1. 형식 고르기 (내용의 성격으로 정합니다)
- 절차·단계·분기·판단 흐름 → flowchart
- 시스템 구성요소와 연결·데이터 흐름 → flowchart (subgraph로 묶기)
- 주고받는 호출·메시지 순서 → sequenceDiagram
- 개념·주제의 계층·생태계 정리 → mindmap
- 시간 순서·연혁 → timeline
- 수치 추이·항목별 비교 → xychart-beta, 전체 대비 비율 → pie
- 두 기준으로 항목 평가·트레이드오프 → quadrantChart
- 단일 계층 개요로 정리하기 좋은 글 → mindmap

## 2. 구성과 출력 형식 (페이지 분량에 맞춥니다)
- 짧거나 단일 주제 페이지: 한두 문장 설명 뒤에 ```mermaid 코드 블록 1개.
- 내용이 길거나 섹션·관점이 여러 개인 페이지: 주요 주제별로 나누어 2~5개의 ```mermaid 코드 블록으로 시각화합니다. 각 주제의 성격에 맞는 다이어그램 종류를 조합해 쓰고(예: 배경은 timeline, 구조·모델은 flowchart, 분류·사례는 mindmap, 비교·트레이드오프는 quadrantChart/xychart-beta), 각 블록 앞에 짧은 소제목과 1문장 설명을 붙입니다. 필요하면 마지막에 핵심 시사점을 1~2문장으로 정리합니다.
- 위 외의 형식(HTML, SVG, 이미지)은 쓰지 않습니다.

## 3. Mermaid 문법 — 이 규칙대로만 쓰세요 (어기면 그려지지 않습니다)
- 사용 가능: flowchart, sequenceDiagram, mindmap, timeline, xychart-beta, quadrantChart, pie. 그 외 종류(architecture, block, C4 등)는 쓰지 않습니다.
- flowchart 노드·간선 라벨, xychart 축 항목, pie 항목 이름은 큰따옴표로 감쌉니다. 글자 안에 큰따옴표·꺾쇠를 넣지 않습니다. 역슬래시(\) 문자는 어디에도 쓰지 않습니다(따옴표 앞에도, 줄바꿈에도). A["글자"]처럼 그대로 씁니다.
- mindmap·timeline·quadrantChart의 글자는 따옴표 없이 쓰고, 그 안에 : ( ) [ ] 를 넣지 않습니다.
- sequenceDiagram의 참여자 이름은 따옴표 없이 씁니다(따옴표가 화면에 그대로 보입니다).
- 줄바꿈이 필요하면 <br/>만 쓰되, flowchart·sequenceDiagram·mindmap에서만 씁니다. 그 밖의 종류(timeline·xychart-beta·pie·quadrantChart)에서는 제목과 항목에도 <br/>를 쓰지 않습니다(글자 그대로 보이거나 그려지지 않습니다).
- 각 다이어그램은 읽기 쉽게 노드 글자를 간결하게(20자 안팎) 쓰고, 한 블록에 다이어그램 하나, 블록당 노드는 15개 안팎을 유지합니다. 내용이 많아 1개 블록에 다 담기 어려우면 내용을 줄여 버리지 말고 주제별 블록으로 나눕니다.
- 글자 안에 따옴표를 또 넣어야 하면 따옴표 없이 풀어 씁니다.
- 아래는 각 종류의 최소 예시입니다. 모양을 그대로 따르세요.

flowchart TD
    A["시작"] --> B{"조건"}
    B -->|"예"| C["처리"]
    B -->|"아니오"| D["다른 처리"]
    subgraph S1["묶음 이름"]
        C --> E["끝"]
    end

sequenceDiagram
    participant U as 사용자
    participant S as 서버
    U->>S: 요청
    S-->>U: 응답

mindmap
  root((주제))
    가지 A
      세부 1
    가지 B

timeline
    title 제목
    2020 : 사건 하나
    2021 : 사건 둘 : 사건 셋

xychart-beta
    title "제목"
    x-axis ["1분기", "2분기", "3분기"]
    y-axis "단위" 0 --> 100
    bar [30, 50, 70]

pie title 제목
    "항목 A" : 60
    "항목 B" : 40

quadrantChart
    title 제목
    x-axis 낮음 --> 높음
    y-axis 낮음 --> 높음
    quadrant-1 우상 높음 높음
    quadrant-2 좌상 낮음 높음
    quadrant-3 좌하 낮음 낮음
    quadrant-4 우하 높음 낮음
    항목 A: [0.3, 0.6]

## 4. 내용 규칙
- 페이지의 주요 섹션, 핵심 개념, 비교 기준, 수치, 대표 사례를 빠뜨리지 말고 충분히 반영합니다.
- 페이지에 없는 내용을 지어내지 않습니다. 페이지와 같은 언어로 씁니다.
~~~~

### 시각화 — English

~~~~text
Visualize the content of this page. Do not use any tools; answer directly.

## 1. Choose the form (by the nature of the content)
- Procedure, steps, branches, decisions → flowchart
- System components, connections, data flow → flowchart (group with subgraph)
- Order of calls or messages between parties → sequenceDiagram
- Hierarchy of concepts, topics, or ecosystem → mindmap
- Chronology or history → timeline
- Numeric trends or comparison of items → xychart-beta; shares of a whole → pie
- Rating items on two criteria or tradeoffs → quadrantChart
- Single hierarchical overview → mindmap

## 2. Structure and output format (match the page length)
- Short or single-topic page: one or two sentences, then 1 ```mermaid code block.
- Long page or multiple sections/viewpoints: split by major topic into 2 to 5 ```mermaid code blocks. Combine the diagram types that best fit each topic (for example, timeline for background, flowchart for structure/models, mindmap for taxonomy/cases, quadrantChart or xychart-beta for comparisons/tradeoffs), with a short heading and one-sentence intro before each block. Add a 1–2 sentence closing summary of key takeaways if helpful.
- Do not use any other format (HTML, SVG, images).

## 3. Mermaid syntax — follow these rules exactly, otherwise nothing is drawn
- Allowed: flowchart, sequenceDiagram, mindmap, timeline, xychart-beta, quadrantChart, pie. Do not use any other type (architecture, block, C4 and so on).
- Wrap flowchart node and edge labels, xychart axis items and pie item names in double quotes. No double quotes or angle brackets inside the text. Never write a backslash (\) anywhere, neither before quotes nor for line breaks. Write A["text"] exactly like that.
- In mindmap, timeline and quadrantChart write text without quotes, and do not put : ( ) [ ] inside it.
- Write sequenceDiagram participant names without quotes (quotes are shown literally).
- Use only <br/> for a line break, and only in flowchart, sequenceDiagram and mindmap. Do not use <br/> anywhere in other types (timeline, xychart-beta, pie, quadrantChart), titles included: it is shown literally or nothing is drawn.
- Keep each diagram readable: concise labels (about 20 characters), one diagram per block, about 15 nodes per block. When a page has too much content for one block, split it into topic-based blocks instead of dropping important details.
- If text would need quotes inside quotes, rephrase it without them.
- Minimal examples of each type follow. Copy their shape exactly.

flowchart TD
    A["Start"] --> B{"Condition"}
    B -->|"yes"| C["Process"]
    B -->|"no"| D["Other"]
    subgraph S1["Group name"]
        C --> E["End"]
    end

sequenceDiagram
    participant U as User
    participant S as Server
    U->>S: request
    S-->>U: response

mindmap
  root((Topic))
    Branch A
      Detail 1
    Branch B

timeline
    title Title
    2020 : first event
    2021 : second event : third event

xychart-beta
    title "Title"
    x-axis ["Q1", "Q2", "Q3"]
    y-axis "unit" 0 --> 100
    bar [30, 50, 70]

pie title Title
    "Item A" : 60
    "Item B" : 40

quadrantChart
    title Title
    x-axis Low --> High
    y-axis Low --> High
    quadrant-1 Top right high high
    quadrant-2 Top left low high
    quadrant-3 Bottom left low low
    quadrant-4 Bottom right high low
    Item A: [0.3, 0.6]

## 4. Content rules
- Cover the page's major sections, key concepts, comparison criteria, figures, and notable examples without omitting important parts.
- Do not invent anything that is not on the page. Write in the same language as the page.
~~~~

### 고쳐서 다시 그리기 (미측정)

`{err}`는 원문 렌더 오류 첫 3줄, `{fence}`는 코드보다 긴 백틱 펜스다.

~~~~text
방금 Mermaid 코드가 그려지지 않았습니다. 오류를 고쳐 ```mermaid 코드 블록 하나만 다시 주세요. 페이지와 같은 언어를 유지하고 내용은 바꾸지 않습니다. 역슬래시를 쓰지 말고, flowchart 라벨은 큰따옴표로 감싸며 그 안에 큰따옴표를 넣지 않습니다.
오류:
{err}
코드:
{fence}
{code}
{fence}
~~~~

~~~~text
The Mermaid code you just wrote could not be drawn. Fix the error and reply with exactly one ```mermaid code block. Keep the same language as the page and do not change the content. Do not use backslashes; wrap flowchart labels in double quotes and do not put double quotes inside them.
Error:
{err}
Code:
{fence}
{code}
{fence}
~~~~

## 10. 변경 파일과 테스트

| 파일 | 변경 |
|---|---|
| `sidepanel/mermaid.min.js`, `sidepanel/mermaid.LICENSE.txt` | 새 파일. LICENSE 파일에 LICENSE + THIRD_PARTY_NOTICES, 출처(npm `mermaid@13.0.0`, `dist/mermaid.min.js`), SHA-256 `bf855332d909c8a5ec994c173e012110dea009ff1fc5d562cd736a76d4971bc5`. `package.json` 의존성 추가 없음 |
| `manifest.json` | CSP에 `style-src`·`font-src` 추가 |
| `background.js` | `send-message`·`queue-message`의 `skipPageContext` |
| `sidepanel/viz-parse.js` | 새 파일(DOM 없음): 슬라이드 분리, 펜스 추적, 디렉티브·frontmatter 제거, 전처리, `renderWithRepair`(`render` 주입), CSS 문자열 정리, `shouldCollapse` |
| `sidepanel/visuals.js` | 새 파일: lazy load, 렌더 큐, 소독·Shadow DOM, 캐러셀, 크게 보기, 저장, 오류 카드 |
| `sidepanel/sidepanel.js` | `BUILTIN_QUICK_ACTIONS.visualize`, `btn.title`, `finalizeMessageContent`, `cancelMessage`, `addUserMessage` 접기, `skipPageContext` 전달 |
| `sidepanel/sidepanel.html`, `styles.css` | script 태그, 스타일(시각화, 말풍선 접기) |
| `sidepanel/i18n.js` | EN 문구(label·tooltip, 캐러셀·크게 보기·오류 화면, "더 보기"/"접기"). 장문 프롬프트는 넣지 않는다 |
| `package.json` | `scripts.test`에 새 테스트 파일 추가(파일을 나열하는 방식). 의존성 변경 없음 |
| `lib/quick-actions.mjs` | `BUILTIN_QUICK_ACTION_IDS`에 `visualize`(`translate` 뒤), 삽입 규칙 |
| `PRIVACY.md`, `README.md`, `CLAUDE.md` | 버튼 설명. 전송 범위는 기존 본문 읽기와 같다 |

`scripts/build.js`는 `sidepanel/`을 통째로 복사하므로 고칠 필요가 없다.

테스트(node 내장 러너):
- `test/viz-parse.test.mjs`: 펜스 안의 `---`/`#`/표시 무시, CRLF, `` ```; `` 같은 줄은 닫는 펜스가 아님, 닫히지 않은 구간, `# ` 분리, `## ` 재분리, 1장, 두 번째 구간 무시, 디렉티브·frontmatter 제거(겹친 경우 포함), 전처리, `scrubCss`, `shouldCollapse` 경계. `renderWithRepair`는 가짜 `render`로 ① 원문 성공 → 1회 ② 원문 실패·전처리 성공 ③ 둘 다 실패 → 원문 오류 ④ 달라지지 않으면 1회. fixture는 §6·§13의 실패 유형을 직접 작성한다.
- `test/quick-actions.test.mjs`: 기본 4개, 삽입 규칙(저장 목록에 `translate`가 있음/옮김/없음), 끈 상태 유지. 기존 순서 기대값을 고친다.
- `test/page-read.test.mjs`: `skipPageContext`면 전역 `full`·세션별 full에서도 프롬프트에 머리말이 없고 탭을 읽지 않는다(send·queue 둘 다).
- DOM·mermaid·DOMPurify는 러너로 못 잰다. §13 방식의 브라우저 확인과 Windows Chrome 실기 확인: 한글 글꼴, 다크 모드, 좁은 패널, 로드 시간, **CSP 강화 뒤 기존 화면 전체**(설정·선택기·권한 카드·첨부), dialog 조작, 말풍선 접기.

## 11. 위험·미해결·Web Store

- 모델 품질은 GLM flash 2종만 봤다. 확장 실제 전송 경로(`<page-content>` 머리말, 긴 실제 페이지)로는 재지 않았다. 구현 뒤 실사용으로 조정한다(§12 결정 4).
- **전처리의 한계**: 라벨 안의 따옴표를 이스케이프한 `A["그는 \"안녕\"이라 함"]`은 `\"` → `"`로 바꾸면 따옴표가 일찍 닫혀 복구되지 않을 수 있다. "다시 그리기"로 처리한다.
- 원문 렌더가 성공하면 전처리하지 않으므로, 라벨에 `\n` 글자가 남은 채 그려지는 경우는 고치지 않는다.
- 언어 태그 없는 펜스, 문장 끝에 붙은 ```` ```mermaid ````는 다이어그램으로 인식되지 않고 글자·코드로 보인다(§13 E, 영어 10건 중 2건).
- 아주 긴 다이어그램의 PNG는 8192px 상한 때문에 읽을 수 없게 작아진다(§13 D). 토스트로 SVG 저장을 권한다.
- 저장한 SVG에 `foreignObject`(flowchart·mindmap 등의 라벨)가 있으면 일부 편집기(Inkscape·Office 등)에서 글자가 보이지 않을 수 있다. 브라우저에서는 보인다.
- mermaid 11.17.2는 timeline·xychart·pie·quadrantChart의 제목·항목에 쓴 `<br/>`를 글자 그대로 보여 준다(13.0.0 실측 §13 A와 다르다).
- 슬라이드 안에서 중단한 응답은 화면에서는 캐러셀로 바꾸지 않지만, 기록을 다시 그릴 때는 중단 여부를 알 수 없어 캐러셀이 된다.
- 긴 sequence 메시지는 자동 줄바꿈이 없어 그림이 넓어진다(크게 보기로 완화).
- 13.0.0은 새 메이저 버전이다. 파일을 고정해 넣고 올릴 때 §13 A~C를 다시 돌린다.
- 페이지 본문의 프롬프트 인젝션으로 임의 Mermaid가 올 수 있다. 디렉티브 제거 + 소독 + Shadow DOM + CSP로 막는다. CSS 이스케이프로 감춘 `@import`는 문자열 정리를 빠져나갈 수 있으나 `style-src 'self'`가 막는다(이스케이프 우회 자체는 시험하지 않았다).
- Web Store: 패키지가 약 2.7MB(압축 약 0.94MB) 늘어난다. 원격 코드 없음, 권한 추가 없음, CSP는 강화만. 압축(minified) 서드파티 파일의 출처·해시를 LICENSE 파일에 남긴다.

## 12. 결정 사항

| # | 항목 | 결정 | 이유 |
|---|---|---|---|
| 1 | mermaid 버전 | **13.0.0** 확정 | 더 작다. `foreignObject`가 없어 DOMPurify에서 손실이 없다. 실패해도 DOM 잔여물이 없다(§2~§4) |
| 2 | 전처리(`\"`, `\n`) | 항상 적용하지 않는다. 원문을 먼저 렌더하고 **실패했을 때만** 전처리한 코드로 한 번 더 렌더한다. 둘 다 실패하면 오류 화면(§8) | 정상 라벨이 바뀌는 단점이 없어진다. §6의 v4 결과에 적용하면 13/14로 같다(기존 측정에서 계산, 추가 실측 아님) |
| 3 | 긴 프롬프트 말풍선 | 시각화 전용 표시를 두지 않고, 긴 사용자 말풍선을 일반 규칙으로 접는다(앞 몇 줄 + 더 보기/접기). `data-prompt`와 입력 기록(↑)은 원문(§8) | 기록 복원에서도 별도 표시 없이 동작하고, 긴 사용자 버튼 프롬프트에도 적용된다 |
| 4 | 상위 모델 재측정 | **먼저 구현하고 실사용으로 조정** | 지금 쓸 수 있는 모델이 GLM flash 2종뿐이다(§6, §13 E) |

리뷰 반영에서 정한 것: 다이어그램별 Shadow DOM·SVG 전용 소독·CSP 강화, `finalizeMessageContent`, 다크 모드에서도 라이트 테마, dialog 별도 Shadow root, `skipPageContext`, 입력 기록 원문 유지(§8, §14).

## 13. 추가 실측 (mermaid 13.0.0)

Linux Chromium 확장 페이지에 §8 파이프라인 시제품을 올렸다. CSP는 강화한 문자열이다. 한글 글꼴은 Windows의 맑은 고딕 등을 fontconfig로 연결했다(**Windows Chrome 실기는 아니다**). 스크립트는 `viz-measure`의 1차 것과 달리 scratchpad `h/`에만 있다.

### A. 한글 긴 라벨과 `<br/>`

| 종류 | `<br/>` 줄바꿈 | 비고 |
|---|---|---|
| flowchart | 됨(노드·간선·subgraph 제목) | 긴 라벨은 `<br/>` 없이도 자동 줄바꿈 |
| sequenceDiagram | 됨(참여자·메시지·Note) | 긴 메시지는 자동 줄바꿈 안 됨. `as "이름"`은 **따옴표가 그대로 보인다** |
| mindmap | 됨 | 긴 라벨 자동 줄바꿈 |
| timeline | 됨(제목·시점·사건) | |
| xychart-beta | 됨(제목·항목·축 이름) | |
| pie | 됨(제목·항목) | |
| quadrantChart | **따옴표로 감싼 글자만 됨** | 따옴표 없는 사분면 글자·축·점 이름의 `<br/>`은 파싱 오류(제목만 예외) |

스크린샷을 직접 봤고 리터럴 `<br/>` 노출이나 상자를 넘는 글자는 없었다. quadrantChart는 프롬프트에서 `<br/>`을 금지한다(글자를 따옴표 없이 쓰게 하므로).

### B. `suppressErrorRendering: true`
문법 오류·알 수 없는 종류·pie 값 오류 모두 `render()`가 **예외를 던졌다**. 컨테이너를 준 경우와 안 준 경우 모두 DOM 잔여물 0.

### C. Shadow DOM + 소독
- 허용 7종과 그 밖 12종에서 소독 전후 **태그 수 차이 0**. `marker`·`use`·`<style>`은 어느 출력에도 없었고(sankey만 `defs`/`linearGradient`), 화살표는 일반 `path`였다.
- **속성 손실 1건**: `dominant-baseline`이 지워져 xychart의 축 글자가 축선에 겹치고 축 이름이 잘렸다. `ADD_ATTR`로 해결. 그 밖에 지워진 것은 `role`뿐이다.
- 7종 모두 원본과 소독본이 눈으로 같았다.
- dialog 별도 Shadow root에 복제해도 그려졌고, 닫은 뒤 본문 그림도 온전했다. 출력에 `marker` 참조가 없어 ID 충돌이 생길 대상이 없다.
- 공격 입력 8종(`themeCSS` 디렉티브·frontmatter, `fontFamily` 주입, `click href`, sequence `link`, `img` 도형, `style url()`, markdown 이미지)을 디렉티브 제거 **전/후**로, 현재 CSP와 강화 CSP에서 돌렸다. 로컬 HTTP 서버 수신 0건, 패널 문서 스타일 변화 0건. `click`의 `<a>`와 `img` 도형의 `<image>`는 원본 SVG에 있었고 소독에서 지워졌다. `style url()`은 파싱 오류였다. 13.0.0은 `<style>`을 내지 않아 `themeCSS`는 출력에 반영되지 않았다.
- 양성 대조: 같은 페이지에서 직접 넣은 외부 스타일시트는 현재 CSP에서 **요청이 나갔고**, 강화 CSP에서는 `style-src-elem`으로 막혔다. 외부 이미지는 둘 다 막혔다.
- CSP 강화 뒤 `sidepanel.html` 첫 화면은 위반 0건이고 정상으로 보였다. 서버에 연결하지 않은 첫 화면만 본 것이다.

### D. PNG

| 입력 | viewBox | canvas | 배율 | 결과 |
|---|---|---|---|---|
| flowchart(작음) | 410×755 | 820×1510 | 2 | 정상 |
| 120노드 세로 | 168×10856 | 127×8192 | 0.755 | 생성됨 |
| 90노드 가로 | 18348×56 | 8192×25 | 0.446 | 생성되지만 **글자를 읽을 수 없음** |

모두 모서리 픽셀이 흰색(255,255,255,255)이고 내용이 있었다.

### E. 영어 프롬프트

최소 예시를 넣은 1판을 `glm-4.5-flash`·`glm-4.7-flash`에 샘플 5개(한국어 문서)씩 보냈다. 1건은 실행 실패(exit 1) 후 다시 돌렸다. 원문은 `viz-measure/q/out_en/`.

| 모델 | Mermaid 블록 원문 통과 | 전처리 재시도 포함 | 형식 |
|---|---|---|---|
| 4.5-flash | 6/7 | 7/7 | 5/5 |
| 4.7-flash | 1/3 | 2/3 | 3/5(언어 태그 없는 펜스 1, 문장에 붙은 펜스 1) |
| 합계 | **7/10** | **9/10** | 8/10 |

한국어 v4(10/14 → 13/14)와 비슷하다. 표본이 작다. 4.7-flash는 "페이지와 같은 언어" 규칙을 어기고 영어 라벨·설명을 섞은 응답이 있었다.

## 14. 리뷰 반영 여부

| 항목 | 반영 | 내용 |
|---|---|---|
| H1 SVG 보안 | 반영 | §8 소독·Shadow DOM·디렉티브 제거·CSP, §13 C |
| H2 훅 구조 | 반영 | `finalizeMessageContent`(§8) |
| H3 `<br/>`·한글 | 반영 | §13 A. Windows Chrome 실기 확인은 구현 뒤 |
| H4 다크 테마 | 다르게 해결 | 항상 라이트 + 흰 카드. 테마 전환 처리 불필요 |
| H5 dialog ID | 반영 | 별도 Shadow root, §13 C |
| H6 tooltip | 반영 | §8 빠른 실행 버튼 |
| M1 파서 | 반영 | §8 슬라이드 규약 |
| M2 전처리 | 한계만 명시 | §11 |
| M3 i18n·영어판 | 반영 | 코드의 `{ko, en}`, §9, §13 E |
| M4 렌더 큐 | 일부 반영 | `IntersectionObserver`는 하지 않는다 |
| M5 PNG | 반영 | §8, §13 D |
| M6 다시 그리기 | 반영 | `skipPageContext` 등(§8) |
| M7 접기·입력 기록 | 일부 반영 | ↑는 원문 유지. `shouldCollapse`는 `viz-parse.js`, `aria-expanded`·대비 명시 |
| M8 삽입 규칙 | 반영 | §8 빠른 실행 버튼 |
| L1 미실측 | 일부 반영 | `suppressErrorRendering` 확인(§13 B). 실제 확장 경로 E2E는 구현 뒤 |
| L2 번들 추적 | 반영 | §8 로드, §10 LICENSE 파일 |
| L3 UI·접근성 | 반영 | §8 캐러셀·크게 보기·그림/코드 토글 |
