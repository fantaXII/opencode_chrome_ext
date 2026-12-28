// 시각화용 순수 함수 — DOM 의존 없음. sidepanel.js·viz-ui.js가 window.VizParse로 쓰고 test/viz-parse.test.mjs가 검사한다.
// Mermaid 펜스 판별·SVG 소독은 mermaid-utils.js에 있다.
(function (global) {
  const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
  const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/;
  const SLIDES_OPEN = /^\s*<!--\s*slides\s*-->\s*$/i;
  const SLIDES_CLOSE = /^\s*<!--\s*\/slides\s*-->\s*$/i;

  const normalizeNewlines = (text) => String(text || '').replace(/\r\n?/g, '\n');

  /** 줄마다 코드 펜스 안인지 표시한다. */
  function scanLines(text) {
    let open = null;
    return normalizeNewlines(text).split('\n').map((line) => {
      if (open) {
        const close = FENCE_CLOSE.exec(line);
        if (close && close[1][0] === open.ch && close[1].length >= open.len) open = null;
        return { line, inFence: true };
      }
      const m = FENCE_OPEN.exec(line);
      if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
        open = { ch: m[1][0], len: m[1].length };
        return { line, inFence: true };
      }
      return { line, inFence: false };
    });
  }

  function splitAt(lines, isBoundary, dropBoundary) {
    const out = [];
    let cur = [];
    const push = () => {
      const chunk = cur.map((l) => l.line).join('\n').trim();
      if (chunk) out.push(chunk);
      cur = [];
    };
    for (const l of lines) {
      if (!l.inFence && isBoundary(l.line)) {
        push();
        if (dropBoundary(l.line)) continue;
      }
      cur.push(l);
    }
    push();
    return out;
  }

  const isRule = (line) => /^\s*-{3,}\s*$/.test(line);

  /**
   * <!-- slides --> … <!-- /slides --> 첫 구간을 장으로 나눈다. 구간이 없거나 1장이면 null.
   * `---`와 `# 제목`에서 나누고, 1장뿐이면 `## `로 다시 나눈다. 닫는 표시가 없으면 끝까지 슬라이드다.
   * @returns {{before:string, slides:string[], after:string}|null}
   */
  function parseSlides(text) {
    const lines = scanLines(text);
    const start = lines.findIndex((l) => !l.inFence && SLIDES_OPEN.test(l.line));
    if (start < 0) return null;
    let end = lines.findIndex((l, i) => i > start && !l.inFence && SLIDES_CLOSE.test(l.line));
    if (end < 0) end = lines.length;
    const body = lines.slice(start + 1, end);
    let slides = splitAt(body, (s) => isRule(s) || /^# \S/.test(s), isRule);
    if (slides.length === 1) slides = splitAt(body, (s) => isRule(s) || /^## \S/.test(s), isRule);
    if (slides.length < 2) return null;
    const join = (part) => part.map((l) => l.line).join('\n');
    return { before: join(lines.slice(0, start)), slides, after: join(lines.slice(end + 1)) };
  }

  /** 모델이 JSON처럼 이스케이프하는 버릇을 되돌린다. 원문 렌더가 실패했을 때만 쓴다. */
  const repairMermaid = (code) => code.replace(/\\"/g, '"').replace(/\\n/g, '<br/>');

  /**
   * 원문을 먼저 그리고, 실패하면 보정 결과가 다를 때만 한 번 더 그린다. 둘 다 실패하면 원문의 오류를 던진다.
   * @param {string} code
   * @param {(src:string)=>Promise<any>} render
   */
  async function renderWithRepair(code, render) {
    try {
      return await render(code);
    } catch (first) {
      const fixed = repairMermaid(code);
      if (fixed === code) throw first;
      try {
        return await render(fixed);
      } catch {
        throw first;
      }
    }
  }

  /** code를 감쌀 백틱 펜스: 코드 속 가장 긴 백틱 연속보다 길게(최소 3). */
  function fenceFor(code) {
    const longest = (String(code).match(/`+/g) || []).reduce((n, s) => Math.max(n, s.length), 0);
    return '`'.repeat(Math.max(3, longest + 1));
  }

  const COLLAPSE_LINES = 6;
  const COLLAPSE_CHARS = 300;

  /** 긴 사용자 말풍선을 접을지. 숨은 패널에서는 높이를 잴 수 없어 글자로 판단한다. */
  function shouldCollapse(text) {
    const s = normalizeNewlines(text);
    return s.split('\n').length > COLLAPSE_LINES || [...s].length > COLLAPSE_CHARS;
  }

  const MAX_FIX_CHARS = 10000;
  const FIX_PROMPT = {
    ko: `방금 Mermaid 코드가 그려지지 않았습니다. 오류를 고쳐 \`\`\`mermaid 코드 블록 하나만 다시 주세요. 페이지와 같은 언어를 유지하고 내용은 바꾸지 않습니다. 역슬래시를 쓰지 말고, flowchart 라벨은 큰따옴표로 감싸며 그 안에 큰따옴표를 넣지 않습니다.
오류:
{err}
코드:
{fence}
{code}
{fence}`,
    en: `The Mermaid code you just wrote could not be drawn. Fix the error and reply with exactly one \`\`\`mermaid code block. Keep the same language as the page and do not change the content. Do not use backslashes; wrap flowchart labels in double quotes and do not put double quotes inside them.
Error:
{err}
Code:
{fence}
{code}
{fence}`,
  };

  /** "고쳐서 다시 그리기"로 보내는 프롬프트. 펜스는 코드 속 백틱보다 길게 잡는다. */
  function buildFixPrompt(lang, error, code) {
    const values = { err: error, fence: fenceFor(code), code: code.replace(/\n+$/, '') };
    return (FIX_PROMPT[lang] || FIX_PROMPT.ko).replace(/\{(err|fence|code)\}/g, (_, k) => values[k]);
  }

  const api = {
    normalizeNewlines, parseSlides, repairMermaid, renderWithRepair, fenceFor, shouldCollapse,
    buildFixPrompt, MAX_FIX_CHARS,
  };
  global.VizParse = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
