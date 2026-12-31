// JIRA(Server/Data Center) 이슈 내용 컨텍스트 빌더 (순수 함수 — DOM / chrome API 의존 없음).
// background.js가 정적 import하여 get-jira-content 응답(pageContentOverride)을 만들고, test/jira-context.test.mjs가 검사한다.
// 사내 JIRA 응답은 필드가 없거나 모양이 다를 수 있다 — 어떤 입력에도 예외 없이 처리한다.
import { buildList, DEFAULT_SECTION_LABELS, issueUrl, isIssueKey } from './jira-graph.mjs';

export const JIRA_CONTEXT_MAX_CHARS = 40000;
export const JIRA_OVERHEAD_RESERVE = 2000;
export const JIRA_META_BUDGET = 600;
export const JIRA_LINKS_BUDGET = 3000;
export const JIRA_DESC_BUDGET = 18000;
export const JIRA_CHANGELOG_BUDGET = 2000;
export const JIRA_SELECTED_MAX_CHARS = 20000;
export const JIRA_TITLE_MAX_CHARS = 500;
export const JIRA_COMMENT_SINGLE_MAX_CHARS = 4000;

const TRACKED_CHANGELOG_FIELDS = new Set(['status', 'resolution', 'assignee']);

const str = (v) => (typeof v === 'string' ? v : '');
const list = (v) => (Array.isArray(v) ? v : []);
const normalizeNewlines = (text) => String(text ?? '').replace(/\r\n?/g, '\n');

/** code를 감쌀 백틱 펜스: 내부 최장 백틱 연속보다 길게(최소 3). */
function fenceFor(code) {
  const longest = (String(code).match(/`+/g) || []).reduce((n, s) => Math.max(n, s.length), 0);
  return '`'.repeat(Math.max(3, longest + 1));
}

function formatDate(raw) {
  const s = str(raw).trim();
  if (!s) return '';
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : s.slice(0, 10);
}

/**
 * 긴 텍스트를 앞 70% + 중략 안내 + 뒤 30%로 절삭한다.
 * @returns {{ text: string, truncated: boolean }}
 */
export function truncateMiddle(text, maxChars) {
  const s = normalizeNewlines(text);
  const limit = Math.max(0, Number(maxChars) || 0);
  if (s.length <= limit) return { text: s, truncated: false };
  if (limit === 0) return { text: '', truncated: true };
  if (limit < 24) return { text: s.slice(0, limit), truncated: true };
  const markerSample = `\n…(중략 ${s.length}자)…\n`;
  const bodyBudget = Math.max(0, limit - markerSample.length);
  const headLen = Math.floor(bodyBudget * 0.7);
  const tailLen = Math.max(0, bodyBudget - headLen);
  const omitted = Math.max(0, s.length - headLen - tailLen);
  const marker = `\n…(중략 ${omitted}자)…\n`;
  const joined = `${s.slice(0, headLen)}${marker}${tailLen > 0 ? s.slice(s.length - tailLen) : ''}`;
  return { text: joined.length <= limit ? joined : joined.slice(0, limit), truncated: true };
}

/**
 * JIRA Wiki Markup을 LLM이 읽기 쉬운 경량 마크다운으로 정리한다.
 * 코드·로그·스택트레이스·메시지 흐름은 보존하고 장식 태그만 제거한다.
 */
export function cleanJiraText(text) {
  if (!text) return '';
  const src = normalizeNewlines(text);
  const codeBlocks = [];
  const stashCode = (body, lang = '') => {
    const cleanBody = String(body ?? '').replace(/^\n+|\n+$/g, '');
    const fence = fenceFor(cleanBody);
    const safeLang = /^[a-zA-Z0-9_+#.-]+$/.test(lang) ? lang : '';
    const token = `\u0000JIRA_CODE_${codeBlocks.length}\u0000`;
    codeBlocks.push(`${fence}${safeLang}\n${cleanBody}\n${fence}`);
    return `\n${token}\n`;
  };

  let out = src
    // {code:java|title=...}...{code}
    .replace(/\{code(?::([^}\n]*))?\}([\s\S]*?)\{code\}/gi, (_, params, body) => {
      const first = str(params).split('|')[0].trim();
      const lang = first && !first.includes('=') ? first : '';
      return stashCode(body, lang);
    })
    // {noformat...}...{noformat}
    .replace(/\{noformat(?::[^}\n]*)?\}([\s\S]*?)\{noformat\}/gi, (_, body) => stashCode(body))
    // {panel:title=...} / {expand:title=...}
    .replace(/\{(?:panel|expand)(?::([^}\n]*))?\}/gi, (_, params) => {
      const m = str(params).match(/(?:^|\|)title=([^|\n]+)/i);
      return m && m[1].trim() ? `[${m[1].trim()}]\n` : '';
    })
    // {color:...}, {color}, {quote}
    .replace(/\{color(?::[^}\n]*)?\}/gi, '')
    .replace(/\{quote\}/gi, '')
    // 첨부 이미지: !image-name.png|thumbnail! → [첨부 이미지: image-name.png]
    .replace(/!([^!\n|]+)(?:\|[^!\n]*)?!/g, (match, name) => {
      const trimmed = name.trim();
      if (!/\.(png|jpe?g|gif|webp|svg|bmp|pdf|mp4|mov|log|txt|zip)$/i.test(trimmed)) return match;
      return `[첨부 이미지: ${trimmed}]`;
    })
    // 링크: [표시텍스트|https://...] → 표시텍스트 (https://...)
    .replace(/\[([^\]\n|]+)\|(https?:\/\/[^\]\n]+)\]/gi, '$1 ($2)')
    .replace(/\[(https?:\/\/[^\]\n]+)\]/gi, '$1')
    // 사용자 멘션: [~username] → @username
    .replace(/\[~([^\s\]\n]+)\]/g, '@$1');

  // 줄 단위 정리: 제목, 표 헤더
  out = out.split('\n').map((line) => {
    const h = line.match(/^h([1-6])\.\s+(.*)$/);
    if (h) return `${'#'.repeat(Number(h[1]))} ${h[2]}`;
    const th = line.match(/^\|\|(.+)\|\|\s*$/);
    if (th) return `| ${th[1].split('||').map((c) => c.trim()).join(' | ')} |`;
    return line.replace(/[ \t\u00a0]+$/g, '');
  }).join('\n');

  // 보관해 둔 코드 펜스 복원
  out = out.replace(/\u0000JIRA_CODE_(\d+)\u0000/g, (_, idx) => codeBlocks[Number(idx)] ?? '');

  return out.replace(/\n{3,}/g, '\n\n').trim();
}

function normalizeChangelogItem(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const field = str(entry.field).toLowerCase();
  if (!TRACKED_CHANGELOG_FIELDS.has(field)) return null;
  return {
    created: str(entry.created),
    author: str(entry.author),
    field,
    from: str(entry.from),
    to: str(entry.to),
  };
}

/**
 * raw JIRA 응답의 changelog.histories 또는 이미 필터링된 배열에서 status/resolution/assignee 전이만 추린다.
 * 오름차순 정렬 후 maxEntries를 넘으면 최초 1건 + 최신 (maxEntries - 1)건을 남긴다.
 */
export function extractChangelogEntries(changelog, maxEntries = 20) {
  const limit = Math.max(1, Number(maxEntries) || 20);
  const rawList = Array.isArray(changelog) ? changelog : list(changelog?.histories);
  const entries = [];
  for (const h of rawList) {
    if (!h || typeof h !== 'object') continue;
    if (Array.isArray(h.items)) {
      const created = str(h.created);
      const author = str(h.author?.displayName || h.author?.name || h.author);
      for (const item of h.items) {
        const normalized = normalizeChangelogItem({
          created,
          author,
          field: item?.field,
          from: item?.fromString ?? item?.from ?? '',
          to: item?.toString ?? item?.to ?? '',
        });
        if (normalized) entries.push(normalized);
      }
    } else {
      const normalized = normalizeChangelogItem(h);
      if (normalized) entries.push(normalized);
    }
  }
  entries.sort((a, b) => (Date.parse(a.created) || 0) - (Date.parse(b.created) || 0));
  if (entries.length <= limit) return entries;
  if (limit === 1) return [entries[entries.length - 1]];
  return [entries[0], ...entries.slice(-(limit - 1))];
}

function formatChangelog(entries, maxChars) {
  if (!entries.length || maxChars <= 0) return { text: '', count: 0, truncated: false };
  const FIELD_LABEL = { status: '상태', resolution: '해결', assignee: '담당자' };
  const lines = [];
  let used = 0;
  let truncated = false;
  for (const e of entries) {
    const date = formatDate(e.created) || '날짜 미상';
    const fieldName = FIELD_LABEL[e.field] || e.field;
    const from = e.from || '없음';
    const to = e.to || '없음';
    const author = e.author ? ` (${e.author})` : '';
    const line = `- ${date} [${fieldName}]: ${from} → ${to}${author}`;
    if (used + line.length + (lines.length ? 1 : 0) > maxChars) {
      truncated = true;
      break;
    }
    lines.push(line);
    used += line.length + (lines.length > 1 ? 1 : 0);
  }
  return { text: lines.join('\n'), count: lines.length, truncated };
}

/**
 * 댓글 목록을 id 중복 제거 → created 오름차순 정렬 → 최초 keepFirst개 + 최신 댓글 역순 채움으로 고른다.
 * @returns {{ text: string, included: number, total: number, truncated: boolean }}
 */
export function selectComments(comments, { maxChars = 14000, keepFirst = 2, reportedTotal = null } = {}) {
  const dedup = new Map();
  let anonIdx = 0;
  for (const c of list(comments)) {
    if (!c || typeof c !== 'object') continue;
    const body = str(c.body);
    if (!body.trim()) continue;
    const key = c.id != null && String(c.id) !== '' ? `id:${c.id}` : `anon:${anonIdx++}`;
    dedup.set(key, {
      id: c.id != null ? String(c.id) : key,
      created: str(c.created),
      author: str(c.author?.displayName || c.author?.name || c.author) || '작성자 미상',
      body,
    });
  }
  const sorted = [...dedup.values()].sort((a, b) => (Date.parse(a.created) || 0) - (Date.parse(b.created) || 0));
  const total = Math.max(sorted.length, Number(reportedTotal) || 0);
  if (!sorted.length || maxChars <= 0) {
    return { text: '', included: 0, total, truncated: total > 0 };
  }

  const formatted = sorted.map((c, idx) => {
    const cleaned = cleanJiraText(c.body);
    const trimmed = truncateMiddle(cleaned, JIRA_COMMENT_SINGLE_MAX_CHARS);
    const date = formatDate(c.created) || '날짜 미상';
    return {
      idx,
      block: `### #${idx + 1} ${c.author} (${date})\n${trimmed.text}`,
      truncated: trimmed.truncated,
    };
  });

  const pickedHead = [];
  const pickedTail = [];
  let used = 0;
  let anyBodyTruncated = false;

  const firstCount = Math.min(keepFirst, formatted.length);
  for (let i = 0; i < firstCount; i++) {
    const item = formatted[i];
    const addLen = item.block.length + (pickedHead.length ? 2 : 0);
    if (used + addLen > maxChars) {
      if (pickedHead.length === 0) {
        const cut = truncateMiddle(item.block, maxChars);
        pickedHead.push({ ...item, block: cut.text });
        used += cut.text.length;
        anyBodyTruncated = true;
      }
      break;
    }
    pickedHead.push(item);
    used += addLen;
    if (item.truncated) anyBodyTruncated = true;
  }

  const omitMarkerReserve = 32;
  const tailStartMin = pickedHead.length;
  for (let i = formatted.length - 1; i >= tailStartMin; i--) {
    const item = formatted[i];
    const gapExists = i > tailStartMin;
    const addLen = item.block.length + 2 + (gapExists && pickedTail.length === 0 ? omitMarkerReserve : 0);
    if (used + addLen > maxChars) break;
    pickedTail.push(item);
    used += item.block.length + 2;
    if (item.truncated) anyBodyTruncated = true;
  }
  pickedTail.reverse();

  const included = pickedHead.length + pickedTail.length;
  const parts = pickedHead.map((p) => p.block);
  if (pickedTail.length > 0) {
    const lastHeadIdx = pickedHead.length ? pickedHead[pickedHead.length - 1].idx : -1;
    const firstTailIdx = pickedTail[0].idx;
    const gap = firstTailIdx - lastHeadIdx - 1;
    if (gap > 0) parts.push(`…(중간 댓글 ${gap}개 생략)…`);
    parts.push(...pickedTail.map((p) => p.block));
  } else if (sorted.length > pickedHead.length) {
    parts.push(`…(이후 댓글 ${sorted.length - pickedHead.length}개 생략)…`);
  }

  const text = parts.join('\n\n');
  return {
    text,
    included,
    total,
    truncated: anyBodyTruncated || included < total,
  };
}

function formatMeta(issue, key) {
  const f = issue?.fields || {};
  const lines = [];
  if (key) lines.push(`- 키: ${key}`);
  const summary = str(f.summary).replace(/\s+/g, ' ').trim();
  if (summary) lines.push(`- 제목: ${summary}`);
  const row1 = [
    f.issuetype?.name && `유형: ${str(f.issuetype.name)}`,
    f.status?.name && `상태: ${str(f.status.name)}`,
    f.resolution?.name ? `해결: ${str(f.resolution.name)}` : '',
    f.priority?.name && `우선순위: ${str(f.priority.name)}`,
  ].filter(Boolean);
  if (row1.length) lines.push(`- ${row1.join(' | ')}`);
  const row2 = [
    f.assignee && `담당자: ${str(f.assignee.displayName || f.assignee.name || f.assignee)}`,
    f.reporter && `보고자: ${str(f.reporter.displayName || f.reporter.name || f.reporter)}`,
  ].filter(Boolean);
  if (row2.length) lines.push(`- ${row2.join(' | ')}`);
  const row3 = [
    formatDate(f.created) && `생성: ${formatDate(f.created)}`,
    formatDate(f.updated) && `수정: ${formatDate(f.updated)}`,
  ].filter(Boolean);
  if (row3.length) lines.push(`- ${row3.join(' | ')}`);
  const labels = list(f.labels).map(str).filter(Boolean);
  const comps = list(f.components).map((c) => str(c?.name || c)).filter(Boolean);
  const row4 = [
    labels.length && `라벨: ${labels.join(', ')}`,
    comps.length && `컴포넌트: ${comps.join(', ')}`,
  ].filter(Boolean);
  if (row4.length) lines.push(`- ${row4.join(' | ')}`);
  return lines.join('\n');
}

/**
 * 1단계 그래프에서 연결 이슈 메타데이터 요약만 만든다(이웃 본문 미포함 — 기본 정책).
 * @returns {{ text: string, count: number, truncated: boolean }}
 */
function formatLinkedIssues(graph, maxChars) {
  if (!graph || !Array.isArray(graph.nodes) || graph.nodes.length <= 1 || maxChars <= 0) {
    return { text: '', count: 0, truncated: false };
  }
  const sections = buildList(graph);
  const lines = [];
  let used = 0;
  let count = 0;
  let truncated = false;
  for (const section of sections) {
    const label = DEFAULT_SECTION_LABELS[section.id] || section.id;
    for (const item of section.items) {
      const status = item.status ? ` (${item.status})` : '';
      const summary = str(item.summary).replace(/\s+/g, ' ').trim();
      const rel = item.relation ? ` / ${item.relation}` : '';
      const line = `- [${label}${rel}] ${item.key}${status}${summary ? ` — ${summary}` : ''}`;
      if (used + line.length + (lines.length ? 1 : 0) > maxChars) {
        truncated = true;
        break;
      }
      lines.push(line);
      used += line.length + (lines.length > 1 ? 1 : 0);
      count++;
    }
    if (truncated) break;
  }
  if (graph.more > 0 && !truncated) {
    const moreLine = `- …(그 외 연결 이슈 ${graph.more}개 더)`;
    if (used + moreLine.length + 1 <= maxChars) lines.push(moreLine);
    else truncated = true;
  }
  return { text: lines.join('\n'), count, truncated };
}

function sanitizeHttpUrl(raw) {
  if (typeof raw !== 'string' || /[\r\n]/.test(raw)) return null;
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

function sanitizeTitle(raw, fallback = '') {
  const s = String(raw ?? fallback).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > JIRA_TITLE_MAX_CHARS ? s.slice(0, JIRA_TITLE_MAX_CHARS) : s;
}

/**
 * 시작 이슈(REST 응답/선필터링 객체)와 1단계 graph 메타데이터로 AI 전달용 컨텍스트를 조립한다.
 */
export function buildJiraContext({
  issue,
  graph = null,
  base = '',
  url = '',
  selectedText = null,
  maxChars = JIRA_CONTEXT_MAX_CHARS,
} = {}) {
  const f = issue?.fields || {};
  const key = isIssueKey(issue?.key) ? issue.key : (isIssueKey(graph?.key) ? graph.key : '');
  const summary = str(f.summary).replace(/\s+/g, ' ').trim();
  const title = sanitizeTitle(key && summary ? `${key} ${summary}` : (key || summary));
  const safeUrl = (key && base ? issueUrl(base, key) : null) || sanitizeHttpUrl(url) || '';

  const usableBudget = Math.max(0, maxChars - JIRA_OVERHEAD_RESERVE);
  let used = 0;
  let truncated = false;

  const metaCut = truncateMiddle(formatMeta(issue, key), Math.min(JIRA_META_BUDGET, usableBudget));
  used += metaCut.text.length;
  if (metaCut.truncated) truncated = true;

  const linksInfo = formatLinkedIssues(graph, Math.min(JIRA_LINKS_BUDGET, Math.max(0, usableBudget - used)));
  used += linksInfo.text.length;
  if (linksInfo.truncated) truncated = true;

  const rawDesc = str(f.description);
  const cleanedDesc = cleanJiraText(rawDesc);
  const descCut = cleanedDesc
    ? truncateMiddle(cleanedDesc, Math.min(JIRA_DESC_BUDGET, Math.max(0, usableBudget - used)))
    : { text: '', truncated: false };
  used += descCut.text.length;
  if (descCut.truncated) truncated = true;

  const rawChangelog = issue?.changelog || f.changelog;
  const changelogEntries = extractChangelogEntries(rawChangelog, 20);
  const changelogInfo = formatChangelog(changelogEntries, Math.min(JIRA_CHANGELOG_BUDGET, Math.max(0, usableBudget - used)));
  used += changelogInfo.text.length;
  if (changelogInfo.truncated) truncated = true;

  const commentBudget = Math.max(0, usableBudget - used);
  const commentObj = f.comment;
  const commentsArr = Array.isArray(commentObj) ? commentObj : list(commentObj?.comments);
  const reportedTotal = typeof commentObj?.total === 'number' ? commentObj.total : null;
  const commentInfo = selectComments(commentsArr, { maxChars: commentBudget, keepFirst: 2, reportedTotal });
  if (commentInfo.truncated) truncated = true;

  const blocks = [];
  if (metaCut.text) blocks.push(`## 이슈 정보\n${metaCut.text}`);
  if (linksInfo.text) blocks.push(`## 연결된 이슈 (관계 맥락)\n${linksInfo.text}`);
  if (descCut.text) blocks.push(`## 본문 (Description)\n${descCut.text}`);
  if (changelogInfo.text) blocks.push(`## 상태·담당자 변경 이력\n${changelogInfo.text}`);
  if (commentInfo.text) {
    const header = commentInfo.total > commentInfo.included
      ? `## 댓글 (총 ${commentInfo.total}개 중 ${commentInfo.included}개 포함)`
      : `## 댓글 (${commentInfo.included}개)`;
    blocks.push(`${header}\n${commentInfo.text}`);
  }

  let text = blocks.join('\n\n').trim();
  if (text.length > maxChars) {
    text = text.slice(0, maxChars);
    truncated = true;
  }

  const cleanSelected = typeof selectedText === 'string' && selectedText.trim()
    ? selectedText.trim().slice(0, JIRA_SELECTED_MAX_CHARS)
    : null;

  const stats = {
    source: 'jira-rest',
    hasDescription: Boolean(rawDesc.trim()),
    commentsIncluded: commentInfo.included,
    commentsTotal: commentInfo.total,
    linkedIssues: linksInfo.count,
    changelogCount: changelogInfo.count,
  };
  const hasMeaningfulContent = stats.hasDescription
    || stats.commentsTotal > 0
    || stats.changelogCount > 0
    || stats.linkedIssues > 0;

  return {
    title,
    url: safeUrl,
    text,
    selectedText: cleanSelected,
    truncated,
    hasMeaningfulContent,
    stats,
  };
}

/**
 * 사이드패널이 send-message/queue-message에 실어 보낸 pageContentOverride를 엄격 검증한다.
 * url이 없거나 잘못됐으면 null을 반환한다(parsePageContext 실패로 40KB 원문이 노출되는 것을 방지).
 */
export function validatePageContentOverride(override, { maxChars = JIRA_CONTEXT_MAX_CHARS, maxSelected = JIRA_SELECTED_MAX_CHARS } = {}) {
  if (!override || typeof override !== 'object') return null;
  if (typeof override.text !== 'string' || !override.text.length || override.text.length > maxChars) return null;
  const url = sanitizeHttpUrl(override.url);
  if (!url) return null;
  const title = sanitizeTitle(override.title);
  const selectedText = typeof override.selectedText === 'string' && override.selectedText.length > 0 && override.selectedText.length <= maxSelected
    ? override.selectedText
    : null;
  const truncated = override.truncated === true;

  let stats = null;
  if (override.stats && typeof override.stats === 'object') {
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
    stats = {
      source: override.stats.source === 'jira-rest' ? 'jira-rest' : 'override',
      hasDescription: override.stats.hasDescription === true,
      commentsIncluded: num(override.stats.commentsIncluded),
      commentsTotal: num(override.stats.commentsTotal),
      linkedIssues: num(override.stats.linkedIssues),
      changelogCount: num(override.stats.changelogCount),
    };
  }

  return { url, title, text: override.text, selectedText, truncated, stats };
}
