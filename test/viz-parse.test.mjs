// 실행: node --test test/viz-parse.test.mjs
// 시각화 순수 함수(sidepanel/viz-parse.js): 슬라이드 분리, 전처리, 원문 우선 렌더, 수정 요청 프롬프트, 접기 판단.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const V = createRequire(import.meta.url)('../sidepanel/viz-parse.js');
const slides = (body, close = '<!-- /slides -->') => `<!-- slides -->\n${body}\n${close}`;

test('parseSlides: ---와 # 제목에서 나누고 앞뒤 글은 그대로 둔다', () => {
  const r = V.parseSlides(`앞\n${slides('# 하나\n- a\n---\n# 둘\n- b\n# 셋\n- c')}\n뒤`);
  assert.deepEqual(r, { before: '앞', slides: ['# 하나\n- a', '# 둘\n- b', '# 셋\n- c'], after: '뒤' });
});

test('parseSlides: 펜스 안의 ---·#·표시는 나누지 않는다', () => {
  const fence = '```mermaid\n---\ntitle: x\n---\n# 주석 아님\n<!-- /slides -->\n```';
  const r = V.parseSlides(slides(`# 하나\n${fence}\n---\n# 둘`));
  assert.deepEqual(r.slides, [`# 하나\n${fence}`, '# 둘']);
  assert.equal(V.parseSlides('```\n<!-- slides -->\n# a\n---\n# b\n```'), null);
});

test('parseSlides: CRLF, 닫는 표시 없음, ## 재분리, 1장, 두 번째 구간', () => {
  assert.deepEqual(V.parseSlides('<!-- slides -->\r\n# a\r\n---\r\n# b\r\n<!-- /slides -->').slides, ['# a', '# b']);
  assert.deepEqual(V.parseSlides('<!-- slides -->\n# a\n---\n# b\n끝').slides, ['# a', '# b\n끝']);
  assert.deepEqual(V.parseSlides(slides('# 제목\n## 하나\nx\n## 둘\ny')).slides, ['# 제목', '## 하나\nx', '## 둘\ny']);
  assert.equal(V.parseSlides(slides('# 하나뿐\n- a')), null);
  assert.equal(V.parseSlides('표시 없음\n---\n# a'), null);
  const second = slides('# c\n---\n# d');
  const r = V.parseSlides(`${slides('# a\n---\n# b')}\n${second}`);
  assert.deepEqual(r.slides, ['# a', '# b']);
  assert.equal(r.after, second);
});

async function run(code, ok) {
  const calls = [];
  const result = await V.renderWithRepair(code, async (src) => {
    calls.push(src);
    if (!ok(src)) throw new Error(`fail ${calls.length}`);
    return `svg:${src}`;
  }).then((svg) => ({ svg }), (error) => ({ error: error.message }));
  return { ...result, calls };
}

test('renderWithRepair: 원문 우선, 실패하고 달라질 때만 전처리해 한 번 더, 오류는 원문 것', async () => {
  const escaped = 'flowchart TD\n  A[\\"가\\"] --> B["나\\n다"]';
  assert.equal((await run(escaped, () => true)).calls.length, 1);
  const fixed = await run(escaped, (s) => !s.includes('\\'));
  assert.equal(fixed.calls.length, 2);
  assert.equal(fixed.svg, 'svg:flowchart TD\n  A["가"] --> B["나<br/>다"]');
  const both = await run(escaped, () => false);
  assert.deepEqual([both.calls.length, both.error], [2, 'fail 1']);
  const same = await run('flowchart TD\n  A -->', () => false);
  assert.deepEqual([same.calls.length, same.error], [1, 'fail 1']);
});

test('fenceFor: 코드 속 가장 긴 백틱보다 길게', () => {
  assert.equal(V.fenceFor('A'), '```');
  assert.equal(V.fenceFor('A["```x```"]'), '````');
  assert.equal(V.fenceFor('`````'), '``````');
});

test('shouldCollapse: 6줄 초과 또는 300자 초과', () => {
  assert.equal(V.shouldCollapse('a\n'.repeat(5) + 'a'), false);
  assert.equal(V.shouldCollapse('a\n'.repeat(6) + 'a'), true);
  assert.equal(V.shouldCollapse('가'.repeat(300)), false);
  assert.equal(V.shouldCollapse('가'.repeat(301)), true);
  assert.equal(V.shouldCollapse('📊'.repeat(300)), false);
});

test('buildFixPrompt: UI 언어, 오류·코드를 그대로 넣고 펜스는 코드보다 길게', () => {
  const code = 'flowchart TD\n  A["```x``` {err} $&"] -->';
  const ko = V.buildFixPrompt('ko', 'Parse error', code);
  assert.match(ko, /^방금 Mermaid 코드가/);
  assert.ok(ko.includes(`오류:\nParse error\n코드:\n\`\`\`\`\n${code}\n\`\`\`\``));
  assert.match(V.buildFixPrompt('en', 'x', 'y'), /^The Mermaid code/);
  assert.match(V.buildFixPrompt('fr', 'x', 'y'), /^방금/);
});
