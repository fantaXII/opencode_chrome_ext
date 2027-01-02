import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeCommitGraph,
  parseUnifiedDiff,
  formatRelativeTime,
  buildCommitQuestionDraft,
  buildChangesReviewDraft,
  buildHistorySearchDraft,
  decideSearchEnter
} from '../lib/git-graph.mjs';

test('computeCommitGraph: 빈 입력은 빈 rows와 maxLanes=1', () => {
  assert.deepEqual(computeCommitGraph([]), { rows: [], maxLanes: 1 });
});

test('computeCommitGraph: 직선 히스토리는 단일 레일(0)로 연결된다', () => {
  const commits = [
    { hash: 'c3', parents: ['c2'] },
    { hash: 'c2', parents: ['c1'] },
    { hash: 'c1', parents: [] },
  ];
  const { rows, maxLanes } = computeCommitGraph(commits);
  assert.equal(maxLanes, 1);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].lane, 0);
  assert.equal(rows[0].inEdges.length, 0);
  assert.equal(rows[0].outEdges.length, 1);
  assert.equal(rows[1].lane, 0);
  assert.equal(rows[1].inEdges.length, 1);
  assert.equal(rows[1].outEdges.length, 1);
  assert.equal(rows[2].lane, 0);
  assert.equal(rows[2].outEdges.length, 0);
});

test('computeCommitGraph: 브랜치 분기 및 머지 커밋은 다중 레일과 합류 엣지를 만든다', () => {
  // m1(merge of f1 and b2) -> b2 -> b1, f1 -> b1
  const commits = [
    { hash: 'm1', parents: ['b2', 'f1'] },
    { hash: 'f1', parents: ['b1'] },
    { hash: 'b2', parents: ['b1'] },
    { hash: 'b1', parents: [] },
  ];
  const { rows, maxLanes } = computeCommitGraph(commits);
  assert.equal(maxLanes, 2);
  assert.equal(rows[0].isMerge, true);
  assert.equal(rows[0].lane, 0);
  assert.equal(rows[0].outEdges.length, 2);
  assert.equal(rows[0].outEdges[0].toLane, 0);
  assert.equal(rows[0].outEdges[1].toLane, 1);

  // f1은 레일 1에서 b1으로 내려가고 레일 0(b2)는 통과한다
  assert.equal(rows[1].lane, 1);
  assert.ok(rows[1].passThrough.some((pt) => pt.lane === 0));

  // b2는 레일 0에서 b1(이미 레일 1에 예약됨)으로 합류한다
  assert.equal(rows[2].lane, 0);
  assert.equal(rows[2].outEdges[0].toLane, 1);

  // b1은 루트 커밋이라 outEdges 없음
  assert.equal(rows[3].outEdges.length, 0);
});

test('parseUnifiedDiff: hunk, 줄 번호, +/- 통계를 정확히 파싱한다', () => {
  const raw = [
    'diff --git a/app.js b/app.js',
    'index 111..222 100644',
    '--- a/app.js',
    '+++ b/app.js',
    '@@ -10,4 +10,5 @@ function greet() {',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    '+const c = 4;',
    ' return a + b;',
    '\\ No newline at end of file',
    ''
  ].join('\n');

  const parsed = parseUnifiedDiff(raw);
  assert.equal(parsed.hunks.length, 1);
  assert.equal(parsed.additions, 2);
  assert.equal(parsed.deletions, 1);

  const lines = parsed.hunks[0].lines;
  assert.equal(lines.length, 6);
  assert.deepEqual(lines[0], { type: 'ctx', oldLine: 10, newLine: 10, text: 'const a = 1;' });
  assert.deepEqual(lines[1], { type: 'del', oldLine: 11, newLine: null, text: 'const b = 2;' });
  assert.deepEqual(lines[2], { type: 'add', oldLine: null, newLine: 11, text: 'const b = 3;' });
  assert.deepEqual(lines[3], { type: 'add', oldLine: null, newLine: 12, text: 'const c = 4;' });
  assert.deepEqual(lines[4], { type: 'ctx', oldLine: 12, newLine: 13, text: 'return a + b;' });
  assert.deepEqual(lines[5], { type: 'meta', oldLine: null, newLine: null, text: '\\ No newline at end of file' });
});

test('formatRelativeTime: ko/en 상대 시간 및 30일 이후 YYYY-MM-DD 형식', () => {
  const now = Date.UTC(2027, 0, 10, 12, 0, 0);
  assert.equal(formatRelativeTime(now / 1000 - 20, now, 'ko'), '방금 전');
  assert.equal(formatRelativeTime(now / 1000 - 20, now, 'en'), 'just now');
  assert.equal(formatRelativeTime(now / 1000 - 300, now, 'ko'), '5분 전');
  assert.equal(formatRelativeTime(now / 1000 - 300, now, 'en'), '5m ago');
  assert.equal(formatRelativeTime(now / 1000 - 7200, now, 'ko'), '2시간 전');
  assert.equal(formatRelativeTime(now / 1000 - 7200, now, 'en'), '2h ago');
  assert.equal(formatRelativeTime(now / 1000 - 86400 * 3, now, 'ko'), '3일 전');
  assert.equal(formatRelativeTime(now / 1000 - 86400 * 3, now, 'en'), '3d ago');
  assert.match(formatRelativeTime(now / 1000 - 86400 * 45, now, 'ko'), /^\d{4}-\d{2}-\d{2}$/);
});

test('buildCommitQuestionDraft / buildChangesReviewDraft: ko/en 초안 생성', () => {
  const c = { shortHash: 'abc1234', subject: 'fix: handle null' };
  assert.ok(buildCommitQuestionDraft(c, 'ko').includes('abc1234'));
  assert.ok(buildCommitQuestionDraft(c, 'ko').includes('fix: handle null'));
  assert.ok(buildCommitQuestionDraft(c, 'en').includes('Regarding commit abc1234'));

  const st = { branch: 'main', staged: [{ path: 'a.js' }], unstaged: [{ path: 'b.js' }], untracked: [] };
  assert.ok(buildChangesReviewDraft(st, 'ko').includes('2개 파일'));
  assert.ok(buildChangesReviewDraft(st, 'ko').includes('main'));
  assert.ok(buildChangesReviewDraft(st, 'en').includes('2 files'));
  assert.ok(buildChangesReviewDraft(st, 'en').includes('main'));
});

test('buildHistorySearchDraft: 결과 있음/없음, 20개 상한, ko/en, 브랜치/전체', () => {
  const hashes = Array.from({ length: 25 }, (_, i) => `abcdef${i}`.padEnd(7, '0') + 'ffff');
  const ko = buildHistorySearchDraft({ query: '로그인 버그', scope: 'main', hashes, lang: 'ko' });
  assert.ok(ko.includes('"main" 브랜치'));
  assert.ok(ko.includes('질문: 로그인 버그'));
  assert.ok(ko.includes('글자 검색으로 찾은 것:'));
  assert.equal(ko.split('글자 검색으로 찾은 것: ')[1].split(' — ')[0].split(', ').length, 20);
  const none = buildHistorySearchDraft({ query: 'x', scope: '', hashes: [], lang: 'ko' });
  assert.ok(none.includes('모든 브랜치'));
  assert.ok(!none.includes('글자 검색으로 찾은 것'));
  const en = buildHistorySearchDraft({ query: 'login bug', scope: 'dev', hashes: ['1234567abc'], lang: 'en' });
  assert.ok(en.includes('branch "dev"'));
  assert.ok(en.includes('Found by text search: 1234567 '));
  assert.ok(en.includes('Question: login bug'));
  assert.ok(buildHistorySearchDraft({ query: 'q', lang: 'en' }).includes('all branches'));
  assert.ok(buildHistorySearchDraft({ query: 'a'.repeat(300) }).length < 400);
});

test('decideSearchEnter: Enter/Ctrl+Enter 판단', () => {
  const base = { input: 'foo', searchedQuery: 'foo', resultCount: 0, pending: false };
  assert.equal(decideSearchEnter(base), 'ai');
  assert.equal(decideSearchEnter({ ...base, resultCount: 3 }), 'search');
  assert.equal(decideSearchEnter({ ...base, resultCount: 3, ctrl: true }), 'ai');
  assert.equal(decideSearchEnter({ ...base, pending: true }), 'wait-then-decide');
  assert.equal(decideSearchEnter({ ...base, searchedQuery: 'fo' }), 'wait-then-decide');
  assert.equal(decideSearchEnter({ ...base, composing: true }), 'none');
  assert.equal(decideSearchEnter({ ...base, input: '  ' }), 'none');
});

test('decideSearchEnter: 경계 — 빈 입력·조합 중·Ctrl 조합, 검색 전 상태', () => {
  const base = { input: 'foo', searchedQuery: 'foo', resultCount: 0, pending: false };
  // 빈 입력/공백은 Ctrl이어도 아무 일도 하지 않는다
  assert.equal(decideSearchEnter({ ...base, input: '', ctrl: true }), 'none');
  assert.equal(decideSearchEnter({ ...base, input: '   ', ctrl: true }), 'none');
  // 조합 중에는 Ctrl이어도 무시
  assert.equal(decideSearchEnter({ ...base, composing: true, ctrl: true }), 'none');
  // 아직 한 번도 검색하지 않은 상태(searchedQuery null)는 끝날 때까지 기다린다
  assert.equal(decideSearchEnter({ ...base, searchedQuery: null }), 'wait-then-decide');
  // 앞뒤 공백은 검색어와 같은 것으로 본다
  assert.equal(decideSearchEnter({ ...base, input: '  foo  ', resultCount: 2 }), 'search');
  // 진행 중이면 Ctrl 없이도 AI가 아니라 대기 후 판단
  assert.equal(decideSearchEnter({ ...base, pending: true, resultCount: 0 }), 'wait-then-decide');
});

test('buildHistorySearchDraft: 해시 7자 자르기·빈 항목 제외·질문 200자 자르기', () => {
  const draft = buildHistorySearchDraft({
    query: 'b'.repeat(250),
    hashes: ['abcdef1234567890', '', null, 'ab12cd3'],
    lang: 'ko'
  });
  assert.ok(draft.includes('글자 검색으로 찾은 것: abcdef1, ab12cd3 '), draft);
  assert.ok(!draft.includes('abcdef12'));
  assert.ok(draft.includes(`질문: ${'b'.repeat(200)}`));
  assert.ok(!draft.includes('b'.repeat(201)));
  // 해시가 모두 비면 "찾은 것" 줄도 없다
  const empty = buildHistorySearchDraft({ query: 'q', hashes: ['', null], lang: 'en' });
  assert.ok(!empty.includes('Found by text search'));
  assert.ok(empty.endsWith('Question: q'));
});
