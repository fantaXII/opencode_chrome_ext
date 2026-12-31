// 실행: node --test test/jira-graph.test.mjs
// JIRA 이슈 관계도: lib/jira-graph.mjs(순수 함수), background의 get-jira-graph·보관·복원, 탭 안 조회 함수(fetchJiraInTab).
// 사내 JIRA 응답은 확인하지 못했다 — 아래 모양은 Server/Data Center REST 문서 기준의 가짜 데이터다.
// 탭 안 조회 함수는 executeScript 스텁이 받은 함수를 vm의 빈 전역에서 실행한다(바깥 스코프를 참조하면 실패한다).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  parseIssueKeyFromUrl, issueUrl, buildJiraGraph, buildMermaid, escapeLabel, nodeIndexFromSvgId,
  buildList, blockingSummary, buildTextTable, hasRelations, levelsOf,
} from '../lib/jira-graph.mjs';
import { startMockOpencode } from './helpers/mock-opencode.mjs';
import { startMockOpencodeV2 } from './helpers/mock-opencode-v2.mjs';
import { loadBackground, waitFor } from './helpers/background-harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = 'https://jira.example.com/jira';
const FIELDS = { epicLink: 'customfield_10001', epicName: 'customfield_10002', parentLink: 'customfield_10003' };

const brief = (key, { summary = `제목 ${key}`, category = 'new', type = '작업', status = '할 일' } = {}) => ({
  key,
  fields: { summary, status: { name: status, statusCategory: { key: category } }, issuetype: { name: type }, priority: { name: '보통' } },
});
const BLOCKS = { name: 'Blocks', outward: 'blocks', inward: 'is blocked by' };
const RELATES = { name: 'Relates', outward: 'relates to', inward: 'relates to' };
const out = (id, other, type = BLOCKS) => ({ id, type, outwardIssue: brief(other) });
const inw = (id, other, type = BLOCKS) => ({ id, type, inwardIssue: brief(other) });
const issue = (key, extra = {}, opts) => ({ key, fields: { ...brief(key, opts).fields, ...extra } });
const graphOf = (issues, extra = {}) => buildJiraGraph({ key: issues[0].key, base: BASE, fieldIds: FIELDS, issues, ...extra });
const keys = (graph) => graph.nodes.map((n) => n.key);
const edgesByKey = (graph) => graph.edges.map((e) => `${graph.nodes[e.from].key}>${graph.nodes[e.to].key}:${e.kind}`);

// ---- 순수 함수 ----

test('주소 판별: /browse, 하위 경로, /projects/K/issues, ?selectedIssue=, 잘못된 키', () => {
  assert.equal(parseIssueKeyFromUrl('https://j.example.com/browse/PAY-120'), 'PAY-120');
  assert.equal(parseIssueKeyFromUrl('https://j.example.com/jira/browse/PAY-120?focusedCommentId=1#c'), 'PAY-120');
  assert.equal(parseIssueKeyFromUrl('http://j.example.com/browse/AB_2-7/'), 'AB_2-7');
  assert.equal(parseIssueKeyFromUrl('https://j.example.com/projects/PAY/issues/PAY-1?filter=x'), 'PAY-1');
  assert.equal(parseIssueKeyFromUrl('https://j.example.com/secure/RapidBoard.jspa?rapidView=1&selectedIssue=PAY-9'), 'PAY-9');
  for (const url of [
    'https://j.example.com/browse/PAY',
    'https://j.example.com/browse/pay-1',
    'https://j.example.com/browse/PAY-1x',
    'https://j.example.com/?selectedIssue=PAY-1%22%20OR%201',
    'https://j.example.com/projects/PAY/issues/',
    'file:///browse/PAY-1',
    'chrome://browse/PAY-1',
    'not a url',
    '',
    undefined,
  ]) assert.equal(parseIssueKeyFromUrl(url), null, String(url));
});

test('이슈 주소는 검사한 키와 http(s) base로만 만든다', () => {
  assert.equal(issueUrl(BASE, 'PAY-1'), 'https://jira.example.com/jira/browse/PAY-1');
  assert.equal(issueUrl('https://j.example.com', 'PAY-1'), 'https://j.example.com/browse/PAY-1');
  assert.equal(issueUrl(BASE, '../../x'), null);
  assert.equal(issueUrl('javascript:alert(1)', 'PAY-1'), null);
});

test('링크 방향은 outward 기준이고, 양쪽 이슈에 나온 같은 링크는 하나다', () => {
  const graph = graphOf([
    issue('A-1', { issuelinks: [out('10', 'A-2'), inw('11', 'A-3')], subtasks: [brief('A-4')] }),
    issue('A-2', { issuelinks: [inw('10', 'A-1')] }),
    issue('A-3', { issuelinks: [out('11', 'A-1')] }),
    issue('A-4', { parent: brief('A-1') }),
  ]);
  assert.deepEqual(keys(graph), ['A-1', 'A-2', 'A-3', 'A-4']);
  assert.deepEqual(edgesByKey(graph), ['A-1>A-2:blocks', 'A-3>A-1:blocks', 'A-1>A-4:subtask']);
  assert.equal(graph.edges[0].label, 'blocks');
});

test('순환해도 끝나고, 2단계까지만 펼친다', () => {
  const graph = graphOf([
    issue('A-1', { issuelinks: [out('1', 'A-2')] }),
    issue('A-2', { issuelinks: [out('2', 'A-3'), inw('1', 'A-1')] }),
    issue('A-3', { issuelinks: [out('3', 'A-1'), out('4', 'A-9')] }), // 2단계: 펼치지 않는다
  ]);
  assert.deepEqual(keys(graph), ['A-1', 'A-2', 'A-3']);
  assert.equal(levelsOf(graph), 2);
  assert.deepEqual(edgesByKey(graph), ['A-1>A-2:blocks', 'A-2>A-3:blocks']);

  const loop = graphOf([
    issue('A-1', { issuelinks: [out('1', 'A-2'), inw('3', 'A-3')] }),
    issue('A-2', { issuelinks: [out('2', 'A-3')] }),
    issue('A-3', { issuelinks: [out('3', 'A-1')] }),
  ]);
  assert.deepEqual(edgesByKey(loop), ['A-1>A-2:blocks', 'A-3>A-1:blocks', 'A-2>A-3:blocks']);
});

test('이슈는 50개까지, 넘는 것은 +N으로 센다(에픽에서 못 읽은 수 포함)', () => {
  const links = Array.from({ length: 60 }, (_, i) => out(String(i), `B-${i + 1}`, RELATES));
  const graph = graphOf([issue('A-1', { issuelinks: links })]);
  assert.equal(graph.nodes.length, 50);
  assert.equal(graph.edges.length, 49);
  assert.equal(graph.more, 11);
  assert.ok(graph.edges.every((e) => e.from < 50 && e.to < 50));
  assert.equal(graphOf([issue('A-1', { issuelinks: links })], { epicMore: 5 }).more, 16);
});

test('에픽: 하위 이슈는 에픽 → 이슈, Epic Link만 있으면 에픽 → 이슈로 잇는다', () => {
  const epic = issue('E-1', { customfield_10002: '결제' }, { type: '에픽' });
  const child = issue('E-2', { customfield_10001: 'E-1' });
  const fromEpic = graphOf([epic, child], { epicChildren: [child] });
  assert.deepEqual(edgesByKey(fromEpic), ['E-1>E-2:epic']);
  assert.equal(fromEpic.nodes[0].epic, true);
  const fromChild = graphOf([child, epic]);
  assert.deepEqual(edgesByKey(fromChild), ['E-1>E-2:epic']);
  assert.equal(fromChild.nodes[1].epic, true);
  // Parent Link 값의 모양(문자열 / {data:{key}})
  for (const value of ['E-1', { data: { key: 'E-1' } }, { key: 'E-1' }]) {
    assert.deepEqual(edgesByKey(graphOf([issue('E-3', { customfield_10003: value })])), ['E-1>E-3:epic']);
  }
});

test('필드가 없거나 모양이 달라도 예외 없이 그린다(에픽 필드·statusCategory·요약 없음)', () => {
  const graph = buildJiraGraph({
    key: 'A-1', base: BASE, fieldIds: {},
    issues: [
      { key: 'A-1', fields: { summary: 'x', status: { name: '열림' }, issuelinks: [null, {}, { type: null, outwardIssue: { key: 'A-2' } }, { outwardIssue: { key: '../x' } }], subtasks: 'oops', customfield_10001: 'E-1' } },
      null,
      { key: 'bad key' },
    ],
    unseen: ['A-2'],
  });
  assert.deepEqual(keys(graph), ['A-1', 'A-2']);
  assert.equal(graph.nodes[0].category, null);
  assert.deepEqual([graph.nodes[1].unknown, graph.nodes[1].hidden], [true, true]);
  const code = buildMermaid(graph);
  assert.match(code, /class n0 todo/);
  assert.match(code, /class n1 unknown/);
  assert.equal(hasRelations(buildJiraGraph({})), false);
  assert.equal(hasRelations(buildJiraGraph(null)), false);
});

test('linkStyle 번호는 출력한 간선 순서와 맞고, 색은 종류별·테마별이다', () => {
  const graph = graphOf([
    issue('A-1', { issuelinks: [out('1', 'A-2', RELATES), out('2', 'A-3')], subtasks: [brief('A-4')], customfield_10001: 'A-5' }),
  ]);
  const code = buildMermaid(graph, { theme: 'light', labels: { subtask: '하위 작업', epic: '에픽' } });
  const edges = code.split('\n').filter((l) => /-->|-\.->/.test(l));
  assert.deepEqual(edges, [
    '  n0 -.->|"relates to"| n1',
    '  n0 -->|"blocks"| n2',
    '  n0 -->|"하위 작업"| n3',
    '  n4 -->|"에픽"| n0',
  ]);
  const styles = code.split('\n').filter((l) => l.includes('linkStyle'));
  assert.deepEqual(styles.map((l) => l.match(/linkStyle (\d+) stroke:(#\w+)/).slice(1)), [
    ['0', '#868e96'], ['1', '#d6336c'], ['2', '#1c7ed6'], ['3', '#e8590c'],
  ]);
  assert.match(styles[0], /stroke-dasharray/);
  assert.ok(code.startsWith('flowchart LR\n'));
  for (const theme of ['light', 'dark']) {
    const defs = buildMermaid(graph, { theme }).split('\n').filter((l) => l.includes('classDef'));
    assert.equal(defs.length, 4);
    for (const def of defs) assert.match(def, /fill:#\w+,stroke:#\w+,color:#\w+/);
  }
  assert.notEqual(buildMermaid(graph, { theme: 'dark' }), buildMermaid(graph, { theme: 'light' }));
});

test('제목은 30자에서 먼저 자르고 그다음 바꾼다(29~31번째 따옴표)', () => {
  const pad = (n) => 'a'.repeat(n);
  assert.equal(escapeLabel(`${pad(28)}"zzz`), `${pad(28)}#34;z…`); // 29번째
  assert.equal(escapeLabel(`${pad(29)}"zzz`), `${pad(29)}#34;…`);  // 30번째: 변환 결과가 잘리지 않는다
  assert.equal(escapeLabel(`${pad(30)}"zzz`), `${pad(30)}…`);      // 31번째: 잘려 나간다
  assert.equal(escapeLabel(pad(30)), pad(30));
  assert.equal(escapeLabel('$$x$$'), '$\u200b$x$\u200b$'); // 수식으로 해석되지 않게
  assert.equal(escapeLabel('😀'.repeat(31)), `${'😀'.repeat(30)}…`); // 서로게이트 쌍을 쪼개지 않는다
});

test('꺾쇠·따옴표·역슬래시·줄바꿈 제목은 노드 한 줄 안에 그대로 남지 않는다', () => {
  assert.equal(escapeLabel('<b>&"#;`\\'), '#60;b#62;#38;#34;#35;#59;#96;#92;');
  const evil = 'a\nclick n0 "x"\r\n<img src=x>\\';
  const graph = graphOf([issue('A-1', { issuelinks: [out('1', 'A-2', { name: 'x', outward: 'y"|\nz' })] }, { summary: evil })]);
  const code = buildMermaid(graph);
  const node = code.split('\n').find((l) => l.startsWith('  n0['));
  assert.equal(node, '  n0["A-1<br/>a click n0 #34;x#34; #60;img src=x#62;#92;<br/>할 일"]');
  assert.ok(!code.split('\n').some((l) => l.trim().startsWith('click')));
  assert.ok(code.includes('-.->|"y#34;#124; z"|'));
});

test('SVG 노드 id에서 노드 번호를 되찾는다', () => {
  assert.equal(nodeIndexFromSvgId('mmd_1-flowchart-n0-0'), 0);
  assert.equal(nodeIndexFromSvgId('flowchart-n12-34'), 12);
  for (const id of ['mmd_1', 'mmd_1-flowchart-A-0', 'xflowchart-n0-0', 'mmd_1-flowchart-n0-0-label', '', undefined]) {
    assert.equal(nodeIndexFromSvgId(id), null, String(id));
  }
});

test('목록·막는 이슈 요약·텍스트 표', () => {
  const graph = graphOf([
    issue('P-120', {
      issuelinks: [
        { id: '1', type: BLOCKS, inwardIssue: brief('P-98', { category: 'done', status: '완료' }) },
        out('2', 'APP-45'),
        out('3', 'R-1', RELATES),
      ],
      subtasks: [brief('P-121', { summary: '단위 | 테스트' })],
    }),
    issue('APP-45', { issuelinks: [out('4', 'Z-1')] }),
  ], { epicMore: 2 });
  assert.deepEqual(buildList(graph).map((s) => [s.id, s.items.map((i) => i.key)]), [
    ['blockedBy', ['P-98']], ['blocks', ['APP-45']], ['subtasks', ['P-121']], ['links', ['R-1']], ['others', ['Z-1']],
  ]);
  assert.deepEqual(blockingSummary(graph), {
    blockedBy: { open: [], done: ['P-98'] }, // 완료된 것은 "막는 이슈"로 세지 않는다
    blocks: { open: ['APP-45'], done: [] },
  });
  const table = buildTextTable(graph).split('\n');
  assert.equal(table[0], '| 구분 | 키 | 제목 | 상태 |');
  assert.equal(table[2], '| 지금 보는 이슈 | P-120 | 제목 P-120 | 할 일 |');
  assert.equal(table[3], '| 이 이슈를 막는 이슈 | P-98 | 제목 P-98 | 완료 |');
  assert.ok(table.includes('| 하위 작업 | P-121 | 단위 \\| 테스트 | 할 일 |'));
  assert.equal(table.at(-1), '+ 2개 더');
});

test('VISUALIZE_PROMPT(ko·en)는 슬라이드를 고르게 하지 않고 긴 글은 주제별 다중 다이어그램으로 나눈다', () => {
  const src = fs.readFileSync(path.join(ROOT, 'sidepanel', 'sidepanel.js'), 'utf8');
  const start = src.indexOf('  const VISUALIZE_PROMPT = {');
  const end = src.indexOf('  const TITLE_PROMPT_CHARS', start);
  assert.ok(start !== -1 && end > start);
  const prompt = new Function(`${src.slice(start, end)}\nreturn VISUALIZE_PROMPT;`)();
  for (const lang of ['ko', 'en']) assert.doesNotMatch(prompt[lang], /slides|슬라이드/i, lang);
  assert.match(prompt.ko, /2~5개의 ```mermaid 코드 블록/);
  assert.match(prompt.en, /2 to 5 ```mermaid code blocks/);
  assert.match(prompt.ko, /주제별 블록으로 나눕니다/);
  assert.match(prompt.en, /split it into topic-based blocks/);
});

// ---- background: 조회 요청·보관·복원 ----

const TAB = { id: 7, url: 'https://jira.example.com/jira/browse/A-1', title: 'A-1' };

const okData = (extra = {}) => ({
  ok: true, key: 'A-1', base: BASE, fieldIds: FIELDS, fieldsFound: true,
  issues: [issue('A-1', { issuelinks: [out('1', 'A-2')] })], epicChildren: [], epicMore: 0, unseen: [], partial: null, ...extra,
});

async function setup({ v2 = false, result = () => okData() } = {}) {
  const server = v2 ? await startMockOpencodeV2() : await startMockOpencode();
  const calls = [];
  const scripting = {
    executeScript: async (opts) => {
      calls.push(opts);
      const value = result(opts);
      if (value instanceof Error) throw value;
      return [{ result: value }];
    },
  };
  const bg = await loadBackground({
    port: server.port,
    local: { managedServerPort: server.port, workingDirectory: '/work', selectedModel: { providerID: 'mock', modelID: 'model' } },
    nativeMessage: v2 ? () => ({ status: 'success', managed: true }) : null,
    tabsQuery: async () => [TAB],
    scripting,
  });
  const get = (extra = {}) => bg.send({ action: 'get-jira-graph', tabId: TAB.id, sessionId: 'ses_x', url: TAB.url, ...extra });
  return { server, bg, calls, get, done: async () => { bg.cleanup(); await server.close(); } };
}

test('get-jira-graph: 탭 안에서 조회해 그래프를 만들고 세션에 보관한다. 서버·AI에는 보내지 않는다', async (t) => {
  const { server, bg, calls, get, done } = await setup();
  t.after(done);
  const res = await get();
  assert.equal(res.success, true);
  assert.deepEqual(keys(res.entry.graph), ['A-1', 'A-2']);
  assert.equal(calls[0].target.tabId, TAB.id);
  assert.equal(calls[0].args[0], 'A-1');
  assert.deepEqual(calls[0].args[1], { timeoutMs: 20000, maxRequests: 30, maxIssues: 50, batchKeys: 20 });
  assert.equal(bg.sessionStorage.jiraGraphs.length, 1);
  assert.ok(!JSON.stringify(bg.sessionStorage.jiraGraphs).includes('<svg'));
  assert.equal(server.state.prompts.length, 0);
  // 필드 id는 base별로 기억해 다음 조회에 넘긴다
  await get();
  assert.deepEqual(calls[1].args[2], { [BASE]: FIELDS });
});

test('새로고침은 같은 항목을 바꾸고, 다른 사이트의 탭에서는 조회하지 않는다', async (t) => {
  let summary = 'A-2';
  const { bg, calls, get, done } = await setup({ result: () => okData({ issues: [issue('A-1', { issuelinks: [out('1', summary)] })] }) });
  t.after(done);
  const first = await get();
  summary = 'A-3';
  // 같은 JIRA의 다른 이슈를 보고 있어도 카드의 이슈를 다시 읽는다
  const res = await get({ replaceId: first.entry.id, url: 'https://jira.example.com/jira/browse/Z-9' });
  assert.equal(res.success, true);
  assert.equal(res.entry.id, first.entry.id);
  assert.equal(calls[1].args[0], 'A-1');
  assert.deepEqual(keys(res.entry.graph), ['A-1', 'A-3']);
  assert.equal(bg.sessionStorage.jiraGraphs.length, 1);
  assert.deepEqual(await get({ replaceId: first.entry.id, url: 'https://other.example.com/browse/A-1' }), { success: false, reason: 'other-site' });
  assert.equal(calls.length, 2);
});

test('not-jira·관계 없음·오류 종류를 그대로 전달하고 보관하지 않는다', async (t) => {
  let data = { ok: false, reason: 'not-jira' };
  const { bg, calls, get, done } = await setup({ result: () => data });
  t.after(done);
  assert.deepEqual(await get(), { success: false, reason: 'not-jira' });
  for (const reason of ['auth', 'timeout', 'not-found', 'http']) {
    data = { ok: false, reason };
    assert.deepEqual(await get(), { success: false, reason });
  }
  data = okData({ issues: [issue('A-1')] });
  assert.deepEqual(await get(), { success: false, reason: 'no-relations' });
  data = okData({ issues: [issue('A-1')], partial: 'timeout' });
  assert.deepEqual(await get(), { success: false, reason: 'timeout' }, '못 읽어서 비었으면 "관계 없음"이 아니다');
  data = new Error('Cannot access contents of the page');
  assert.deepEqual(await get(), { success: false, reason: 'inject' });
  const before = calls.length;
  assert.deepEqual(await get({ url: 'https://example.com/' }), { success: false, reason: 'not-jira' });
  assert.equal(calls.length, before, '이슈 주소가 아니면 탭을 건드리지 않는다');
  assert.equal(bg.sessionStorage.jiraGraphs, undefined);
});

test('같은 세션의 겹친 요청은 busy', async (t) => {
  const { get, done } = await setup();
  t.after(done);
  const [a, b] = await Promise.all([get(), get()]);
  assert.deepEqual([a.success, b.reason], [true, 'busy']);
});

test('보관은 세션당 5개, 전체 30개(오래된 것부터 버린다)', async (t) => {
  const { bg, get, done } = await setup();
  t.after(done);
  const made = [];
  for (let i = 0; i < 6; i++) made.push((await get()).entry.id);
  assert.deepEqual(bg.sessionStorage.jiraGraphs.map((g) => g.id), made.slice(1));
  for (let s = 0; s < 6; s++) {
    for (let i = 0; i < 5; i++) await get({ sessionId: `ses_${s}` });
  }
  const stored = bg.sessionStorage.jiraGraphs;
  assert.equal(stored.length, 30);
  assert.ok(!stored.some((g) => g.sessionId === 'ses_x'), '가장 오래된 세션 것이 먼저 빠진다');
});

test('get-session-history(v1)는 그 세션의 관계도를 만든 위치와 함께 돌려준다', async (t) => {
  const { server, bg, get, done } = await setup();
  t.after(done);
  const sid = (await bg.send({ action: 'create-session', tabId: TAB.id })).sessionId;
  const first = await get({ sessionId: sid });
  assert.deepEqual([first.entry.afterId, first.entry.atStart], [null, true], '빈 대화에서 만든 것은 맨 앞');
  server.state.messages[sid] = [{ info: { id: 'msg_1', role: 'user' }, parts: [{ type: 'text', text: 'hi' }] }];
  const second = await get({ sessionId: sid });
  assert.deepEqual([second.entry.afterId, second.entry.atStart], ['msg_1', false]);
  const history = await bg.send({ action: 'get-session-history', sessionId: sid });
  assert.equal(history.success, true);
  assert.deepEqual(history.jiraGraphs.map((g) => g.id), [first.entry.id, second.entry.id]);
  assert.deepEqual(keys(history.jiraGraphs[0].graph), ['A-1', 'A-2']);
});

test('get-session-history(v2)도 관계도를 돌려준다', async (t) => {
  const { bg, get, done } = await setup({ v2: true });
  t.after(done);
  assert.equal((await bg.send({ action: 'init-server' })).apiVersion, 'v2');
  const sid = (await bg.send({ action: 'create-session', tabId: TAB.id })).sessionId;
  const made = await get({ sessionId: sid });
  assert.equal(made.success, true);
  const history = await bg.send({ action: 'get-session-history', sessionId: sid });
  assert.equal(history.success, true);
  assert.deepEqual(history.jiraGraphs.map((g) => g.id), [made.entry.id]);
});

// ---- 탭 안 조회 함수 ----

/** background가 executeScript에 넘긴 함수를 꺼내 가짜 document·location·fetch만 있는 전역에서 실행한다. */
async function loadTabFunction(t) {
  const { calls, get, done } = await setup();
  t.after(done);
  await get();
  await waitFor(() => calls.length > 0, 3000, 'executeScript');
  return calls[0].func.toString();
}

const json = (body, { status = 200, contentType = 'application/json;charset=UTF-8', redirected = false } = {}) => ({
  status,
  ok: status >= 200 && status < 300,
  redirected,
  headers: { get: () => contentType },
  json: async () => body,
});

const FIELD_LIST = [
  { id: 'customfield_10001', name: '에픽 링크', schema: { custom: 'com.pyxis.greenhopper.jira:gh-epic-link' } },
  { id: 'customfield_10002', name: '에픽 이름', schema: { custom: 'com.pyxis.greenhopper.jira:gh-epic-label' } },
];

/** handler(path, url) → 응답. /rest/api/2/field는 따로 주지 않으면 FIELD_LIST. */
async function runInTab(source, handler, { jira = true, context = '/jira', startKey = 'A-1', limits = {}, cache = {} } = {}) {
  const requests = [];
  const sandbox = {
    document: {
      querySelector: (selector) => {
        if (selector === 'meta[name^="ajs-"]') return jira ? {} : null;
        if (selector === 'meta[name="ajs-context-path"]') return context === null ? null : { getAttribute: () => context };
        return null;
      },
    },
    location: { origin: 'https://jira.example.com', pathname: `/jira/browse/${startKey}` },
    AbortController, setTimeout, clearTimeout, encodeURIComponent,
    fetch: async (url, init) => {
      requests.push({ url, init });
      const u = new URL(url);
      return handler(u.pathname.replace(/^\/jira/, ''), u, init);
    },
  };
  const all = { timeoutMs: 20000, maxRequests: 30, maxIssues: 50, batchKeys: 20, ...limits };
  const fn = vm.runInNewContext(`(${source})`, sandbox);
  const result = await fn(startKey, all, cache);
  return { result: JSON.parse(JSON.stringify(result)), requests };
}

const jqlKeys = (u) => [...u.searchParams.get('jql').matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const relates = (count, prefix = 'B') => Array.from({ length: count }, (_, i) => out(String(i), `${prefix}-${i + 1}`, RELATES));

test('탭 조회: field → 시작 이슈 → 1단계 묶음 조회, GET만 같은 사이트의 context path로', async (t) => {
  const source = await loadTabFunction(t);
  const { result, requests } = await runInTab(source, (p, u) => {
    if (p === '/rest/api/2/field') return json(FIELD_LIST);
    if (p === '/rest/api/2/issue/A-1') return json(issue('A-1', { issuelinks: relates(25), customfield_10001: 'E-1' }));
    return json({ issues: jqlKeys(u).map((key) => issue(key)) });
  });
  assert.equal(result.ok, true);
  assert.equal(result.base, BASE);
  assert.deepEqual(result.fieldIds, { epicLink: 'customfield_10001', epicName: 'customfield_10002', parentLink: null });
  assert.equal(requests.length, 4, 'field, issue, 26개를 20+6으로');
  for (const r of requests) {
    assert.equal(r.init.method, 'GET');
    assert.ok(r.url.startsWith(`${BASE}/rest/api/2/`), r.url);
    assert.ok(r.init.signal);
  }
  assert.ok(requests[2].url.includes('validateQuery=false'));
  assert.deepEqual(jqlKeys(new URL(requests[2].url)).length, 20);
  assert.equal(result.issues.length, 27);
  assert.equal(result.partial, null);

  // 기억해 둔 필드 id가 있으면 field를 다시 묻지 않는다
  const cached = await runInTab(source, () => json(issue('A-1')), { cache: { [BASE]: FIELDS } });
  assert.deepEqual(cached.requests.map((r) => new URL(r.url).pathname), ['/jira/rest/api/2/issue/A-1']);
});

test('탭 조회: 시작 이슈가 에픽이면 cf[id]로 하위 이슈를 읽는다', async (t) => {
  const source = await loadTabFunction(t);
  const { result, requests } = await runInTab(source, (p, u) => {
    if (p === '/rest/api/2/field') return json(FIELD_LIST);
    if (p === '/rest/api/2/issue/A-1') return json(issue('A-1', { customfield_10002: '결제' }, { type: 'Epic' }));
    assert.equal(u.searchParams.get('jql'), 'cf[10001] = "A-1"');
    return json({ total: 60, issues: [issue('C-1'), issue('C-2')] });
  });
  assert.equal(requests.length, 3);
  assert.equal(result.epicMore, 58);
  const graph = buildJiraGraph(result);
  assert.deepEqual(edgesByKey(graph), ['A-1>C-1:epic', 'A-1>C-2:epic']);
  assert.equal(graph.more, 58);
});

test('탭 조회: 요약이 없는 2단계(에픽 키만)는 한 번 더 읽는다', async (t) => {
  const source = await loadTabFunction(t);
  const { result, requests } = await runInTab(source, (p, u) => {
    if (p === '/rest/api/2/issue/A-1') return json(issue('A-1', { issuelinks: [out('1', 'A-2')] }));
    const wanted = jqlKeys(u);
    return json({ issues: wanted.map((key) => issue(key, key === 'A-2' ? { customfield_10001: 'E-9' } : {})) });
  }, { cache: { [BASE]: FIELDS } });
  assert.equal(requests.length, 3);
  assert.deepEqual(jqlKeys(new URL(requests[2].url)), ['E-9']);
  assert.equal(buildJiraGraph(result).nodes.find((n) => n.key === 'E-9').summary, '제목 E-9');
});

test('탭 조회: 묶음 조회가 400이면 하나씩(동시 4개까지), 볼 수 없는 것은 unseen', async (t) => {
  const source = await loadTabFunction(t);
  let active = 0;
  let peak = 0;
  const { result, requests } = await runInTab(source, async (p) => {
    if (p === '/rest/api/2/issue/A-1') return json(issue('A-1', { issuelinks: relates(9) }));
    if (p === '/rest/api/2/search') return json({ errorMessages: ['x'] }, { status: 400 });
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 10));
    active--;
    const key = p.split('/').pop();
    return key === 'B-3' ? json({}, { status: 404 }) : json(issue(key));
  }, { cache: { [BASE]: FIELDS } });
  assert.equal(result.ok, true);
  assert.equal(requests.length, 11);
  assert.equal(peak, 4);
  assert.deepEqual(result.unseen, ['B-3']);
  assert.equal(result.partial, null);
  assert.equal(result.issues.length, 9);
});

test('탭 조회: 요청은 30회를 넘지 않고, 그때까지의 결과를 돌려준다', async (t) => {
  const source = await loadTabFunction(t);
  const { result, requests } = await runInTab(source, (p) => {
    if (p === '/rest/api/2/issue/A-1') return json(issue('A-1', { issuelinks: relates(45) }));
    if (p === '/rest/api/2/search') return json({}, { status: 400 });
    return json(issue(p.split('/').pop()));
  });
  assert.equal(requests.length, 30);
  assert.equal(result.ok, true);
  assert.equal(result.partial, 'budget');
});

test('탭 조회: 401·403·리다이렉트·200 HTML·fetch 예외는 auth, 404는 not-found, 그 밖은 http', async (t) => {
  const source = await loadTabFunction(t);
  const cases = [
    [() => json({}, { status: 401 }), 'auth'],
    [() => json({}, { status: 403 }), 'auth'],
    [() => json({}, { redirected: true }), 'auth'],
    [() => json('<html>', { contentType: 'text/html' }), 'auth'],
    [() => { throw new TypeError('Failed to fetch'); }, 'auth'],
    [() => json({}, { status: 404 }), 'not-found'],
    [() => json({}, { status: 500 }), 'http'],
    [() => json({}), 'http'],
  ];
  for (const [respond, reason] of cases) {
    // 시작 이슈에서 실패(필드 id는 기억해 둔 상태)
    const a = await runInTab(source, respond, { cache: { [BASE]: FIELDS } });
    assert.equal(a.result.ok, false);
    assert.equal(a.result.reason, reason);
  }
  // 첫 요청(field)부터 로그인이 만료된 경우
  const b = await runInTab(source, () => json({}, { status: 401 }));
  assert.deepEqual([b.result.reason, b.requests.length], ['auth', 1]);
  // field만 실패하면 에픽 필드 없이 계속한다
  const c = await runInTab(source, (p) => (p === '/rest/api/2/field' ? json({}, { status: 500 }) : json(issue('A-1'))));
  assert.deepEqual([c.result.ok, c.result.fieldsFound], [true, false]);
});

test('탭 조회: 시간이 초과되면 진행 중인 요청을 abort한다', async (t) => {
  const source = await loadTabFunction(t);
  let aborted = 0;
  const hang = (p, u, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => { aborted++; reject(new Error('aborted')); });
  });
  const a = await runInTab(source, hang, { limits: { timeoutMs: 30 } });
  assert.deepEqual([a.result.ok, a.result.reason, aborted], [false, 'timeout', 1]);
  // 시작 이슈를 읽은 뒤의 시간 초과는 그때까지의 결과를 돌려준다
  const b = await runInTab(source, (p, u, init) => (p === '/rest/api/2/issue/A-1'
    ? json(issue('A-1', { issuelinks: relates(2) }))
    : hang(p, u, init)), { limits: { timeoutMs: 30 }, cache: { [BASE]: FIELDS } });
  assert.deepEqual([b.result.ok, b.result.partial], [true, 'timeout']);
  assert.equal(buildJiraGraph(b.result).edges.length, 2);
});

test('탭 조회: JIRA가 아니면 요청하지 않는다. context path가 다른 호스트를 가리키면 쓰지 않는다', async (t) => {
  const source = await loadTabFunction(t);
  const a = await runInTab(source, () => json({}), { jira: false });
  assert.deepEqual([a.result, a.requests.length], [{ ok: false, reason: 'not-jira' }, 0]);
  for (const context of ['@evil.example', '//evil.example', '.evil.example', ':8443']) {
    const b = await runInTab(source, () => json({}, { status: 404 }), { context, cache: { 'https://jira.example.com': FIELDS } });
    assert.equal(new URL(b.requests[0].url).host, 'jira.example.com', context);
  }
  // meta가 없으면 /browse/ 앞부분
  const c = await runInTab(source, () => json({}, { status: 404 }), { context: null, cache: { [BASE]: FIELDS } });
  assert.ok(c.requests[0].url.startsWith(`${BASE}/rest/api/2/issue/A-1?`));
});

// ---- JIRA 내용 시각화 (Phase 1: 2단계 IPC, 프롬프트, 저장 순서) ----

test('JIRA_VISUALIZE_PROMPT(ko·en): 인젝션 경계·Mermaid 11.17.2 규칙 포함 및 VISUALIZE_PROMPT 슬라이스 무영향', () => {
  const src = fs.readFileSync(path.join(ROOT, 'sidepanel', 'sidepanel.js'), 'utf8');
  const start = src.indexOf('  const JIRA_VISUALIZE_PROMPT = {');
  const end = src.indexOf('  const BUILTIN_QUICK_ACTIONS', start);
  assert.ok(start !== -1 && end > start);
  const prompt = new Function(`${src.slice(start, end)}\nreturn JIRA_VISUALIZE_PROMPT;`)();
  for (const lang of ['ko', 'en']) {
    assert.match(prompt[lang], /<page-content>/);
    assert.match(prompt[lang], /sequenceDiagram/);
    assert.match(prompt[lang], /timeline/);
    assert.match(prompt[lang], /\$\$/);
    assert.match(prompt[lang], /YYYY-MM-DD/);
  }
});

test('새로고침(↻)은 같은 위치의 카드 순서를 유지하고, 관계 없음 조기 return은 lastMessagePosition을 부르지 않는다', async (t) => {
  const server = await startMockOpencode();
  let v = 1;
  const bg = await loadBackground({
    port: server.port,
    local: { managedServerPort: server.port, workingDirectory: '/work', selectedModel: { providerID: 'mock', modelID: 'model' } },
    tabsQuery: async () => [TAB],
    scripting: {
      executeScript: async () => [{ result: okData({ issues: [issue('A-1', { issuelinks: [out('1', `A-${v + 1}`)] })] }) }],
    },
  });
  t.after(() => { bg.cleanup(); return server.close(); });
  const sid = (await bg.send({ action: 'create-session', tabId: TAB.id })).sessionId;
  const first = await bg.send({ action: 'get-jira-graph', tabId: TAB.id, sessionId: sid, url: TAB.url });
  v = 2;
  const second = await bg.send({ action: 'get-jira-graph', tabId: TAB.id, sessionId: sid, url: TAB.url });
  v = 3;
  const refreshed = await bg.send({ action: 'get-jira-graph', tabId: TAB.id, sessionId: sid, url: TAB.url, replaceId: first.entry.id });
  assert.equal(refreshed.success, true);
  assert.deepEqual(bg.sessionStorage.jiraGraphs.map((g) => g.id), [first.entry.id, second.entry.id], '앞 카드 새로고침 후에도 순서 유지');
  assert.deepEqual(keys(bg.sessionStorage.jiraGraphs[0].graph), ['A-1', 'A-4']);
});

test('get-jira-graph(v2)는 limit=10으로 경량 위치 조회를 하고, 관계 없으면 조회하지 않는다', async (t) => {
  const { server, bg, get, done } = await setup({ v2: true });
  t.after(done);
  assert.equal((await bg.send({ action: 'init-server' })).apiVersion, 'v2');
  const sid = (await bg.send({ action: 'create-session', tabId: TAB.id })).sessionId;
  server.state.messages[sid] = [
    { id: 'u1', type: 'user', text: 'first' },
    { id: 'u2', type: 'user', text: 'second' },
  ];
  const res = await get({ sessionId: sid });
  assert.equal(res.success, true);
  assert.equal(res.entry.afterId, 'u2');
  assert.equal(res.entry.atStart, false);
});

test('get-jira-content 및 fetchJiraContentInTab: changelog 타임아웃 폴백·댓글 asc 추가 조회·desc 무조회·selectedText', async (t) => {
  const server = await startMockOpencode();
  const captured = [];
  const bg = await loadBackground({
    port: server.port,
    local: { managedServerPort: server.port, workingDirectory: '/work', selectedModel: { providerID: 'mock', modelID: 'model' } },
    tabsQuery: async () => [TAB],
    scripting: {
      executeScript: async (opts) => {
        captured.push(opts);
        return [{
          result: {
            ok: true,
            base: BASE,
            selectedText: 'ERR line 42',
            issue: {
              key: 'A-1',
              changelog: [{ created: '2026-12-10T00:00:00Z', author: 'Kim', field: 'status', from: '할 일', to: '진행 중' }],
              fields: {
                summary: '결제 오류',
                status: { name: '진행 중' },
                description: '결제 실패 원인 분석 본문',
                comment: { total: 1, comments: [{ id: '1', created: '2026-12-10T01:00:00Z', author: { displayName: 'Lee' }, body: '확인했습니다' }] },
              },
            },
          },
        }];
      },
    },
  });
  t.after(() => { bg.cleanup(); return server.close(); });
  const contentRes = await bg.send({ action: 'get-jira-content', tabId: TAB.id, url: TAB.url });
  assert.equal(contentRes.success, true);
  assert.equal(contentRes.jiraContext.title, 'A-1 결제 오류');
  assert.equal(contentRes.jiraContext.selectedText, 'ERR line 42');
  assert.equal(contentRes.jiraContext.hasMeaningfulContent, true);
  assert.equal(contentRes.jiraContext.stats.source, 'jira-rest');
  assert.equal(contentRes.jiraContext.stats.changelogCount, 1);

  const fnSource = captured[0].func.toString();
  const runContent = async (handler, { jira = true, sel = '선택 텍스트', limits = {} } = {}) => {
    const requests = [];
    const sandbox = {
      document: {
        querySelector: (selector) => {
          if (selector === 'meta[name^="ajs-"]') return jira ? {} : null;
          if (selector === 'meta[name="ajs-context-path"]') return { getAttribute: () => '/jira' };
          return null;
        },
      },
      location: { origin: 'https://jira.example.com', pathname: '/jira/browse/A-1' },
      window: { getSelection: () => ({ toString: () => sel }) },
      AbortController, setTimeout, clearTimeout, Date,
      fetch: async (url, init) => {
        requests.push({ url, init });
        const u = new URL(url);
        return handler(u.pathname.replace(/^\/jira/, ''), u, init);
      },
    };
    const fn = vm.runInNewContext(`(${fnSource})`, sandbox);
    const result = await fn('A-1', { timeoutMs: 20000, changelogTimeoutMs: 50, ...limits });
    return { result: JSON.parse(JSON.stringify(result)), requests };
  };

  // expand=changelog 타임아웃 시 changelog 없이 1회 재시도
  let firstCall = true;
  const fallback = await runContent((p, u, init) => {
    if (firstCall) {
      firstCall = false;
      assert.equal(u.searchParams.get('expand'), 'changelog');
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
    }
    assert.equal(u.searchParams.get('expand'), null);
    return json({
      key: 'A-1',
      fields: {
        summary: '복구됨',
        description: '본문',
        comment: { total: 1, comments: [] },
      },
    });
  });
  assert.equal(fallback.result.ok, true);
  assert.equal(fallback.requests.length, 2);
  assert.equal(fallback.result.issue.fields.summary, '복구됨');
  assert.equal(fallback.result.selectedText, '선택 텍스트');

  // 댓글 asc + total > length → 끝 구간 1회 추가 조회 후 id 중복 제거·정렬
  const asc = await runContent((p) => {
    if (p.endsWith('/comment')) {
      return json({
        comments: [
          { id: '2', created: '2026-12-02T00:00:00Z', author: { displayName: 'B' }, body: '중복' },
          { id: '30', created: '2026-12-30T00:00:00Z', author: { displayName: 'Z' }, body: '최신' },
        ],
      });
    }
    return json({
      key: 'A-1',
      fields: {
        summary: '긴 댓글',
        comment: {
          total: 30,
          comments: [
            { id: '1', created: '2026-12-01T00:00:00Z', author: { displayName: 'A' }, body: '첫번째' },
            { id: '2', created: '2026-12-02T00:00:00Z', author: { displayName: 'B' }, body: '두번째' },
          ],
        },
      },
    });
  });
  assert.equal(asc.requests.length, 2);
  assert.ok(asc.requests[1].url.includes('/comment?startAt=10&maxResults=20'));
  assert.equal(asc.result.issue.fields.comment.total, 30);
  assert.equal(asc.result.issue.fields.comment.comments.at(-1).id, '30');

  // 댓글 desc → 앞쪽이 이미 최신이므로 추가 조회 없음
  const desc = await runContent(() => json({
    key: 'A-1',
    fields: {
      summary: '역순 댓글',
      comment: {
        total: 30,
        comments: [
          { id: '30', created: '2026-12-30T00:00:00Z', author: { displayName: 'Z' }, body: '최신' },
          { id: '29', created: '2026-12-29T00:00:00Z', author: { displayName: 'Y' }, body: '직전' },
        ],
      },
    },
  }));
  assert.equal(desc.requests.length, 1);

  // not-jira / auth / not-found
  assert.deepEqual((await runContent(() => json({}), { jira: false })).result, { ok: false, reason: 'not-jira' });
  assert.equal((await runContent(() => json({}, { status: 401 }))).result.reason, 'auth');
  assert.equal((await runContent(() => json({}, { status: 404 }))).result.reason, 'not-found');
});
