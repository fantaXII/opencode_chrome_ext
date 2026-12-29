// JIRA(Server/Data Center) 이슈 관계도의 순수 함수. background.js(정적 import)와 사이드패널(import())이 함께 쓴다.
// 설계: docs/visualize_jira_markmap_plan.md §3. 탭 안의 REST 조회는 background.js의 fetchJiraInTab이 한다.
// 응답의 필드는 없거나 모양이 다를 수 있다(사내 JIRA 미확인) — 어떤 입력에도 예외 없이 처리한다.

export const JIRA_MAX_ISSUES = 50;
export const JIRA_LIST_FIRST_OVER = 15; // 이보다 이슈가 많으면 목록을 먼저 보여 준다
export const JIRA_TITLE_CHARS = 30;

const KEY_RE = /^[A-Z][A-Z0-9_]*-\d+$/;

export const isIssueKey = (key) => typeof key === 'string' && KEY_RE.test(key);

// ---- 주소 ----

/** 주소의 이슈 키(/browse/K-1, /projects/K/issues/K-1, ?selectedIssue=K-1). 없으면 null. */
export function parseIssueKeyFromUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const m = u.pathname.match(/\/browse\/([^/]+)\/?$/) || u.pathname.match(/\/projects\/[^/]+\/issues\/([^/]+)\/?$/);
  if (m && isIssueKey(m[1])) return m[1];
  const selected = u.searchParams.get('selectedIssue');
  return isIssueKey(selected) ? selected : null;
}

/** 조회한 base와 형식을 검사한 키로만 이슈 주소를 만든다. 아니면 null. */
export function issueUrl(base, key) {
  if (!isIssueKey(key)) return null;
  try {
    const u = new URL(base);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}/browse/${key}`;
  } catch {
    return null;
  }
}

// ---- 응답 정리 ----

const str = (v) => (typeof v === 'string' ? v : '');
const list = (v) => (Array.isArray(v) ? v : []);

const CATEGORIES = ['new', 'indeterminate', 'done'];

/** 이슈 응답(또는 링크·하위 작업에 딸려 온 요약)에서 화면에 쓰는 값만 꺼낸다. 필드가 하나도 없으면 null. */
function issueInfo(raw, fieldIds = {}) {
  const f = raw?.fields;
  if (!f || typeof f !== 'object') return null;
  if (!f.summary && !f.status && !f.issuetype) return null;
  const category = str(f.status?.statusCategory?.key);
  const type = str(f.issuetype?.name);
  const epicName = fieldIds.epicName ? f[fieldIds.epicName] : null;
  return {
    summary: str(f.summary),
    status: str(f.status?.name),
    category: CATEGORIES.includes(category) ? category : null,
    type,
    priority: str(f.priority?.name),
    epic: /^(epic|에픽)$/i.test(type) || !!epicName,
  };
}

/** Epic Link는 키 문자열, Parent Link는 문자열 또는 {key} / {data:{key}} 모양일 수 있다. */
function fieldKey(value) {
  const key = typeof value === 'string' ? value : value?.key || value?.data?.key;
  return isIssueKey(key) ? key : null;
}

/**
 * 한 이슈에서 이어지는 관계. from → to는 outward 기준이다(A blocks B면 A → B, 상위 → 하위).
 * id는 양쪽 이슈에 같은 관계가 나와도 하나로 합치기 위한 값이다.
 * background.js의 fetchJiraInTab이 같은 순서(링크 → 하위 작업 → 상위 → 에픽 → Parent Link)로 다음 조회 대상을 정한다.
 */
function relationsOf(raw, fieldIds = {}) {
  const self = raw?.key;
  const f = raw?.fields;
  const out = [];
  if (!isIssueKey(self) || !f) return out;
  const add = (other, from, to, kind, label, id, brief) => {
    if (!isIssueKey(other) || other === self) return;
    out.push({ other, from, to, kind, label, id, brief });
  };
  for (const link of list(f.issuelinks)) {
    const name = str(link?.type?.name);
    const label = str(link?.type?.outward) || name;
    const kind = /block|차단/i.test(name) ? 'blocks' : 'link';
    const out_ = link?.outwardIssue;
    const in_ = link?.inwardIssue;
    const other = out_ || in_;
    const from = out_ ? self : other?.key;
    const to = out_ ? other?.key : self;
    add(other?.key, from, to, kind, label, link?.id ? `link:${link.id}` : `link:${name}|${from}|${to}`, other);
  }
  for (const sub of list(f.subtasks)) add(sub?.key, self, sub?.key, 'subtask', '', `sub:${self}|${sub?.key}`, sub);
  const parent = f.parent?.key;
  add(parent, parent, self, 'subtask', '', `sub:${parent}|${self}`, f.parent);
  for (const field of [fieldIds.epicLink, fieldIds.parentLink]) {
    const key = field ? fieldKey(f[field]) : null;
    if (key) add(key, key, self, 'epic', '', `epic:${key}|${self}`, null);
  }
  return out;
}

/**
 * 탭 안 조회 결과를 그래프 JSON으로 바꾼다. 시작 이슈에서 2단계까지, 이슈 maxIssues개까지.
 * @param {{ key, base, fieldIds, issues: object[], epicChildren?: object[], epicMore?: number, unseen?: string[], partial?: string|null }} data
 * @returns {{ key, base, nodes: object[], edges: object[], more: number, partial: string|null }}
 *   edges의 from·to는 nodes의 인덱스다. 시작 이슈는 nodes[0].
 */
export function buildJiraGraph(data, { maxIssues = JIRA_MAX_ISSUES } = {}) {
  const fieldIds = data?.fieldIds || {};
  const full = new Map();
  for (const raw of list(data?.issues)) {
    if (isIssueKey(raw?.key)) full.set(raw.key, raw);
  }
  const startKey = data?.key;
  const briefs = new Map();
  const order = [startKey];
  const level = new Map([[startKey, 0]]);
  const overflow = new Set();
  const relations = [];

  const visit = (key, lvl) => {
    if (level.has(key)) return;
    if (order.length >= maxIssues) {
      overflow.add(key);
      return;
    }
    level.set(key, lvl);
    order.push(key);
  };

  const epicChildren = list(data?.epicChildren).filter((c) => isIssueKey(c?.key) && c.key !== startKey);
  // order는 도는 동안 늘어난다(너비 우선). 0·1단계만 펼친다.
  for (let i = 0; i < order.length; i++) {
    const key = order[i];
    const lvl = level.get(key);
    if (lvl >= 2) break;
    const found = relationsOf(full.get(key), fieldIds);
    if (lvl === 0) {
      for (const child of epicChildren) {
        found.push({ other: child.key, from: startKey, to: child.key, kind: 'epic', label: '', id: `epic:${startKey}|${child.key}`, brief: child });
      }
    }
    for (const r of found) {
      if (r.brief && !briefs.has(r.other)) briefs.set(r.other, r.brief);
      visit(r.other, lvl + 1);
      relations.push(r);
    }
  }

  const unseen = new Set(list(data?.unseen));
  const nodes = order.map((key) => {
    const info = issueInfo(full.get(key), fieldIds) || issueInfo(briefs.get(key), fieldIds);
    return info
      ? { key, level: level.get(key), ...info }
      : { key, level: level.get(key), summary: '', status: '', category: null, type: '', priority: '', epic: false, hidden: unseen.has(key), unknown: true };
  });
  const index = new Map(order.map((key, i) => [key, i]));
  const seen = new Set();
  const edges = [];
  for (const r of relations) {
    const from = index.get(r.from);
    const to = index.get(r.to);
    if (from === undefined || to === undefined || seen.has(r.id)) continue;
    seen.add(r.id);
    edges.push({ from, to, kind: r.kind, label: r.label });
  }
  return {
    key: startKey,
    base: str(data?.base),
    nodes,
    edges,
    more: overflow.size + (Number(data?.epicMore) > 0 ? Number(data.epicMore) : 0),
    partial: data?.partial || null,
  };
}

export const hasRelations = (graph) => list(graph?.edges).length > 0;

export const levelsOf = (graph) => Math.max(0, ...list(graph?.nodes).map((n) => n.level || 0));

// ---- Mermaid ----

/** 30자에서 먼저 자르고 그다음 바꾼다(순서를 바꾸면 #34; 가 중간에 잘려 화면에 보인다). */
export function escapeLabel(text, max = JIRA_TITLE_CHARS) {
  const chars = Array.from(String(text ?? '').replace(/\s+/g, ' ').trim());
  const cut = chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
  // |는 간선 라벨의 끝으로 읽히는 것을 막는다. $$…$$는 mermaid가 수식으로 그려 제목이 사라지므로(11.17.2 실측)
  // 폭 없는 문자로 끊는다(#36;로 바꿔도 되돌린 뒤 해석한다).
  return cut.replace(/\$(?=\$)/g, '$\u200b').replace(/[&<>"#;`\\|]/g, (c) => `#${c.charCodeAt(0)};`);
}

const THEMES = {
  light: {
    node: {
      todo: 'fill:#ffffff,stroke:#8a8798,color:#22202e',
      doing: 'fill:#fff3bf,stroke:#c99700,color:#3d2f00',
      done: 'fill:#d3f9d8,stroke:#2b8a3e,color:#14401f',
      unknown: 'fill:#e9e8ee,stroke:#a5a2b0,color:#55526a',
    },
    edge: { blocks: '#d6336c', subtask: '#1c7ed6', epic: '#e8590c', link: '#868e96' },
    epic: '#7048e8',
  },
  dark: {
    node: {
      todo: 'fill:#2c2a3a,stroke:#8a86a6,color:#eceaf5',
      doing: 'fill:#4a3d00,stroke:#e8b923,color:#fff3bf',
      done: 'fill:#163d22,stroke:#51cf66,color:#d3f9d8',
      unknown: 'fill:#24222f,stroke:#55526a,color:#9995ac',
    },
    edge: { blocks: '#ff6b8f', subtask: '#4dabf7', epic: '#ff922b', link: '#8a86a6' },
    epic: '#b197fc',
  },
};

const CATEGORY_CLASS = { new: 'todo', indeterminate: 'doing', done: 'done' };

/**
 * @param {object} graph
 * @param {{ theme?: 'light'|'dark', direction?: 'LR'|'TD', labels?: { subtask: string, epic: string } }} opts
 */
export function buildMermaid(graph, { theme = 'light', direction = 'LR', labels = { subtask: '하위 작업', epic: '에픽' } } = {}) {
  const colors = THEMES[theme] || THEMES.light;
  const lines = [`flowchart ${direction}`];
  graph.nodes.forEach((n, i) => {
    const parts = [n.key];
    if (n.summary) parts.push(escapeLabel(n.summary));
    if (n.status) parts.push(escapeLabel(n.status));
    lines.push(`  n${i}["${parts.join('<br/>')}"]`);
  });
  for (const e of graph.edges) {
    const label = e.kind === 'subtask' ? labels.subtask : e.kind === 'epic' ? labels.epic : e.label;
    const arrow = e.kind === 'link' ? '-.->' : '-->';
    lines.push(`  n${e.from} ${arrow}${label ? `|"${escapeLabel(label)}"|` : ''} n${e.to}`);
  }
  for (const [name, style] of Object.entries(colors.node)) lines.push(`  classDef ${name} ${style}`);
  graph.nodes.forEach((n, i) => lines.push(`  class n${i} ${n.unknown ? 'unknown' : CATEGORY_CLASS[n.category] || 'todo'}`));
  graph.nodes.forEach((n, i) => {
    const style = [];
    if (n.epic) style.push(`stroke:${colors.epic}`);
    if (i === 0) style.push('stroke-width:4px');
    else if (n.epic) style.push('stroke-width:2px');
    if (style.length) lines.push(`  style n${i} ${style.join(',')}`);
  });
  // linkStyle 번호는 위에서 출력한 간선 순서다
  graph.edges.forEach((e, i) => {
    const dash = e.kind === 'link' ? ',stroke-dasharray:4 3' : '';
    lines.push(`  linkStyle ${i} stroke:${colors.edge[e.kind] || colors.edge.link},stroke-width:1.5px${dash}`);
  });
  return lines.join('\n');
}

/** 렌더된 SVG의 노드 id(mmd_1-flowchart-n0-0)에서 nodes의 인덱스를 되찾는다. 노드가 아니면 null. */
export function nodeIndexFromSvgId(id) {
  const m = /(?:^|-)flowchart-n(\d+)-\d+$/.exec(String(id || ''));
  return m ? Number(m[1]) : null;
}

// ---- 목록·요약·텍스트 ----

// 시작 이슈와 직접 이어진 관계의 묶음. 순서가 화면·표의 순서다.
export const LIST_SECTIONS = ['blockedBy', 'blocks', 'parent', 'subtasks', 'children', 'links', 'others'];

export const DEFAULT_SECTION_LABELS = {
  self: '지금 보는 이슈',
  blockedBy: '이 이슈를 막는 이슈',
  blocks: '이 이슈가 막는 이슈',
  parent: '상위 이슈',
  subtasks: '하위 작업',
  children: '에픽의 하위 이슈',
  links: '그 밖의 연결',
  others: '2단계 이슈',
};

function sectionOf(edge) {
  const outgoing = edge.from === 0;
  if (edge.kind === 'blocks') return outgoing ? 'blocks' : 'blockedBy';
  if (edge.kind === 'subtask') return outgoing ? 'subtasks' : 'parent';
  if (edge.kind === 'epic') return outgoing ? 'children' : 'parent';
  return 'links';
}

/** [{ id, items: [{ ...node, relation }] }] — 비어 있는 묶음은 뺀다. 이슈는 처음 해당하는 묶음에 한 번만 나온다. */
export function buildList(graph) {
  const bySection = new Map(LIST_SECTIONS.map((id) => [id, []]));
  const placed = new Set([0]);
  for (const id of LIST_SECTIONS) {
    for (const e of graph.edges) {
      if (e.from !== 0 && e.to !== 0) continue;
      const other = e.from === 0 ? e.to : e.from;
      if (placed.has(other) || sectionOf(e) !== id) continue;
      placed.add(other);
      bySection.get(id).push({ ...graph.nodes[other], relation: e.label });
    }
  }
  graph.nodes.forEach((node, i) => {
    if (!placed.has(i)) bySection.get('others').push({ ...node, relation: '' });
  });
  return LIST_SECTIONS.map((id) => ({ id, items: bySection.get(id) })).filter((s) => s.items.length > 0);
}

/** 이 이슈를 막는/이 이슈가 막는 이슈. open은 완료되지 않은 것만, done은 완료된 것. */
export function blockingSummary(graph) {
  const collect = (pick) => {
    const keys = new Set();
    for (const e of graph.edges) {
      if (e.kind !== 'blocks') continue;
      const other = pick(e);
      if (other !== null) keys.add(other);
    }
    const nodes = [...keys].map((i) => graph.nodes[i]);
    return {
      open: nodes.filter((n) => n.category !== 'done').map((n) => n.key),
      done: nodes.filter((n) => n.category === 'done').map((n) => n.key),
    };
  };
  return {
    blockedBy: collect((e) => (e.to === 0 ? e.from : null)),
    blocks: collect((e) => (e.from === 0 ? e.to : null)),
  };
}

const cell = (text) => String(text ?? '').replace(/\s+/g, ' ').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').trim();

/** "텍스트로 복사"용 마크다운 표. */
export function buildTextTable(graph, { sections = DEFAULT_SECTION_LABELS, header = ['구분', '키', '제목', '상태'], more = (n) => `+ ${n}개 더` } = {}) {
  const row = (values) => `| ${values.map(cell).join(' | ')} |`;
  const lines = [row(header), row(header.map(() => '---'))];
  const start = graph.nodes[0];
  lines.push(row([sections.self, start.key, start.summary, start.status]));
  for (const section of buildList(graph)) {
    for (const item of section.items) lines.push(row([sections[section.id], item.key, item.summary, item.status]));
  }
  if (graph.more > 0) lines.push('', more(graph.more));
  return lines.join('\n');
}
