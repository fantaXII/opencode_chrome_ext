// 실행: node --test test/jira-context.test.mjs
// JIRA 내용 컨텍스트 빌더(lib/jira-context.mjs): Wiki Markup 정리, 절삭, changelog 필터, 댓글 선택, 예산 Hard Cap, override 검증.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  JIRA_CONTEXT_MAX_CHARS,
  cleanJiraText,
  truncateMiddle,
  extractChangelogEntries,
  selectComments,
  buildJiraContext,
  validatePageContentOverride,
} from '../lib/jira-context.mjs';
import { buildJiraGraph } from '../lib/jira-graph.mjs';

test('cleanJiraText: Wiki Markup 정리 및 동적 백틱 코드 펜스', () => {
  const raw = [
    'h2. 증상 요약',
    '{color:red}타임아웃 발생{color}',
    '{panel:title=로그 정보}요청 실패{panel}',
    '{expand:title=상세}펼친 내용{expand}',
    '!error-shot.png|thumbnail!',
    '참고: [API 문서|https://wiki.example.com/api] 및 [~hong]',
    '||필드||값||',
    '{code:java}',
    'String s = "```nested```";',
    '{code}',
    '{noformat}plain text{noformat}',
  ].join('\r\n');
  const cleaned = cleanJiraText(raw);
  assert.ok(cleaned.includes('## 증상 요약'));
  assert.ok(cleaned.includes('타임아웃 발생'));
  assert.ok(!cleaned.includes('{color'));
  assert.ok(cleaned.includes('[로그 정보]\n요청 실패'));
  assert.ok(cleaned.includes('[상세]\n펼친 내용'));
  assert.ok(cleaned.includes('[첨부 이미지: error-shot.png]'));
  assert.ok(cleaned.includes('API 문서 (https://wiki.example.com/api)'));
  assert.ok(cleaned.includes('@hong'));
  assert.ok(cleaned.includes('| 필드 | 값 |'));
  assert.ok(cleaned.includes('````java\nString s = "```nested```";\n````'), '내부 ```와 충돌하지 않는 동적 백틱 길이');
  assert.ok(cleaned.includes('```\nplain text\n```'));
});

test('truncateMiddle: 상한 이하 유지, 초과 시 앞 70% + 중략 + 뒤 30%', () => {
  assert.deepEqual(truncateMiddle('짧은 글', 100), { text: '짧은 글', truncated: false });
  const src = `${'A'.repeat(500)}${'M'.repeat(500)}${'Z'.repeat(500)}`;
  const cut = truncateMiddle(src, 200);
  assert.equal(cut.truncated, true);
  assert.ok(cut.text.length <= 200);
  assert.ok(cut.text.startsWith('A'));
  assert.ok(cut.text.endsWith('Z'));
  assert.match(cut.text, /중략 \d+자/);
});

test('extractChangelogEntries: status/resolution/assignee만 필터하고 20건 상한 시 최초+최신 유지', () => {
  const histories = [
    { created: '2026-12-01T01:00:00Z', author: { displayName: '김' }, items: [{ field: 'description', fromString: 'a', toString: 'b' }] },
    { created: '2026-12-01T02:00:00Z', author: { displayName: '김' }, items: [{ field: 'status', fromString: '할 일', toString: '분석 중' }] },
    ...Array.from({ length: 24 }, (_, i) => ({
      created: `2026-12-${String(i + 2).padStart(2, '0')}T00:00:00Z`,
      author: { displayName: `U${i}` },
      items: [{ field: i % 2 === 0 ? 'assignee' : 'resolution', fromString: 'x', toString: `y${i}` }],
    })),
  ];
  const entries = extractChangelogEntries({ histories }, 20);
  assert.equal(entries.length, 20);
  assert.equal(entries[0].field, 'status');
  assert.equal(entries[0].to, '분석 중', '최초 추적 전이 유지');
  assert.equal(entries.at(-1).to, 'y23', '가장 최신 전이 유지');
  assert.ok(entries.every((e) => e.field !== 'description'));
});

test('selectComments: id 중복 제거, created 오름차순 정렬, 최초 2개 + 최신 우선 보존', () => {
  const comments = [
    { id: '3', created: '2026-12-03T00:00:00Z', author: { displayName: 'C' }, body: '세번째 '.repeat(30) },
    { id: '1', created: '2026-12-01T00:00:00Z', author: { displayName: 'A' }, body: '초기 분석 1' },
    { id: '1', created: '2026-12-01T00:00:00Z', author: { displayName: 'A' }, body: '초기 분석 1(중복 갱신)' },
    { id: '2', created: '2026-12-02T00:00:00Z', author: { displayName: 'B' }, body: '초기 분석 2' },
    { id: '4', created: '2026-12-04T00:00:00Z', author: { displayName: 'D' }, body: '중간 '.repeat(40) },
    { id: '5', created: '2026-12-05T00:00:00Z', author: { displayName: 'E' }, body: '최신 결론' },
  ];
  const res = selectComments(comments, { maxChars: 220, keepFirst: 2 });
  assert.equal(res.total, 5, 'id 중복 제거 후 5개');
  assert.ok(res.included >= 3 && res.included < 5);
  assert.equal(res.truncated, true);
  assert.ok(res.text.includes('초기 분석 1(중복 갱신)'));
  assert.ok(res.text.includes('초기 분석 2'));
  assert.ok(res.text.includes('최신 결론'));
  assert.match(res.text, /중간 댓글 \d+개 생략/);
});

test('buildJiraContext: Hard Cap 보장, 이웃 메타만 포함, hasMeaningfulContent 판정', () => {
  const graph = buildJiraGraph({
    key: 'PAY-120',
    base: 'https://jira.example.com/jira',
    fieldIds: {},
    issues: [
      {
        key: 'PAY-120',
        fields: {
          summary: '결제 타임아웃',
          status: { name: '진행 중', statusCategory: { key: 'indeterminate' } },
          issuelinks: [{
            id: '1',
            type: { name: 'Blocks', outward: 'blocks' },
            inwardIssue: {
              key: 'PAY-98',
              fields: {
                summary: 'PG 규격 변경',
                status: { name: '완료', statusCategory: { key: 'done' } },
                description: '이 이웃 본문은 기본 정책상 포함되면 안 된다 SECRET_NEIGHBOR_DESC',
              },
            },
          }],
        },
      },
    ],
  });
  const ctx = buildJiraContext({
    issue: {
      key: 'PAY-120',
      changelog: [{ created: '2026-12-10T00:00:00Z', author: 'Kim', field: 'status', from: '할 일', to: '진행 중' }],
      fields: {
        summary: '결제\n타임아웃',
        status: { name: '진행 중' },
        description: '본문 '.repeat(12000),
        comment: {
          total: 30,
          comments: Array.from({ length: 25 }, (_, i) => ({
            id: String(i + 1),
            created: `2026-12-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z`,
            author: { displayName: `U${i}` },
            body: `댓글 ${i + 1} ` + '내용'.repeat(400),
          })),
        },
      },
    },
    graph,
    base: 'https://jira.example.com/jira',
    selectedText: '선택 로그',
  });
  assert.ok(ctx.text.length <= JIRA_CONTEXT_MAX_CHARS, `len=${ctx.text.length}`);
  assert.equal(ctx.title, 'PAY-120 결제 타임아웃', '개행 제거');
  assert.equal(ctx.url, 'https://jira.example.com/jira/browse/PAY-120');
  assert.equal(ctx.selectedText, '선택 로그');
  assert.equal(ctx.truncated, true);
  assert.equal(ctx.hasMeaningfulContent, true);
  assert.ok(ctx.text.includes('PAY-98'));
  assert.ok(ctx.text.includes('PG 규격 변경'));
  assert.ok(!ctx.text.includes('SECRET_NEIGHBOR_DESC'), '1단계 이웃 본문 미포함');
  assert.equal(ctx.stats.source, 'jira-rest');
  assert.equal(ctx.stats.hasDescription, true);
  assert.equal(ctx.stats.linkedIssues, 1);
  assert.equal(ctx.stats.changelogCount, 1);
  assert.equal(ctx.stats.commentsTotal, 30);

  // 본문/댓글/이력/연결 이슈가 모두 없으면 hasMeaningfulContent = false
  const empty = buildJiraContext({
    issue: { key: 'PAY-1', fields: { summary: '빈 티켓', status: { name: '할 일' } } },
    base: 'https://jira.example.com/jira',
  });
  assert.equal(empty.hasMeaningfulContent, false);
  assert.ok(empty.text.includes('PAY-1'));
});

test('validatePageContentOverride: URL/CR-LF/길이/stats 화이트리스트 검증', () => {
  const valid = validatePageContentOverride({
    url: 'https://jira.example.com/jira/browse/PAY-120',
    title: `PAY-120\n${'제목'.repeat(300)}`,
    text: '컨텍스트 본문',
    selectedText: '선택',
    truncated: true,
    stats: { source: 'jira-rest', hasDescription: true, commentsIncluded: 3.9, commentsTotal: -1, linkedIssues: 2, changelogCount: 1, extraEvil: 'drop' },
  });
  assert.ok(valid);
  assert.ok(!valid.title.includes('\n'));
  assert.equal(valid.title.length, 500);
  assert.deepEqual(valid.stats, {
    source: 'jira-rest',
    hasDescription: true,
    commentsIncluded: 3,
    commentsTotal: 0,
    linkedIssues: 2,
    changelogCount: 1,
  });

  // 거부 케이스
  assert.equal(validatePageContentOverride(null), null);
  assert.equal(validatePageContentOverride({ url: '', text: 'x' }), null, 'URL 누락 거부');
  assert.equal(validatePageContentOverride({ url: 'javascript:alert(1)', text: 'x' }), null, '비-http URL 거부');
  assert.equal(validatePageContentOverride({ url: 'https://j.example.com/browse/A-1\nInjected', text: 'x' }), null, 'CR/LF URL 거부');
  assert.equal(validatePageContentOverride({ url: 'https://j.example.com/browse/A-1', text: '' }), null, '빈 본문 거부');
  assert.equal(validatePageContentOverride({ url: 'https://j.example.com/browse/A-1', text: 'a'.repeat(JIRA_CONTEXT_MAX_CHARS + 1) }), null, '상한 초과 거부');
});
