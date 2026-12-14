// 순수 Mermaid 추출·정화 헬퍼 (ES 모듈, DOM 의존 없음).
// sidepanel/mermaid-utils.js 와 동일한 규칙을 유지한다.

const MERMAID_DIAGRAM_RE = /^(?:flowchart(?:-[\w-]+)?|graph|sequenceDiagram|classDiagram(?:-v2)?|stateDiagram(?:-v2)?|erDiagram|gantt|pie|gitGraph|mindmap|timeline|journey|quadrantChart|requirementDiagram|C4(?:Context|Container|Component|Dynamic|Deployment)|sankey-beta|xychart-beta|block-beta|packet-beta|kanban|architecture-beta|radar-beta|treemap-beta|zenuml)\b/i;

const DIAGRAM_TOOL_NAME_RE = /(^|[_./:-])(explain_?)?diagram|mermaid/i;
const MERMAID_FENCE_RE = /```mermaid\s*\r?\n([\s\S]*?)```/i;
const GENERIC_FENCE_RE = /^```(?:[\w-]+)?\s*\r?\n([\s\S]*?)\r?\n?```$/;
const CANDIDATE_KEYS = [
  'mermaid', 'diagram', 'source', 'code', 'definition',
  'content', 'graph', 'dsl', 'spec', 'chart', 'syntax'
];

export function isDiagramToolName(name) {
  return DIAGRAM_TOOL_NAME_RE.test(String(name || ''));
}

export function stripMermaidFence(str) {
  if (typeof str !== 'string') return '';
  const trimmed = str.trim();
  const m = GENERIC_FENCE_RE.exec(trimmed);
  return m ? m[1].trim() : trimmed;
}

export function looksLikeMermaid(str) {
  if (typeof str !== 'string') return false;
  let s = str.replace(/^\uFEFF/, '').trim();
  if (!s) return false;

  // 선택적 YAML 프론트매터(---\n...\n---) 건너뛰기
  if (/^---\r?\n/.test(s)) {
    const end = s.search(/\r?\n---(?:\r?\n|$)/);
    if (end !== -1) {
      s = s.slice(end).replace(/^\r?\n---(?:\r?\n|$)/, '').trim();
    }
  }

  // 선행 빈 줄 및 %% 주석(%%{init: ...}%% 포함) 건너뛰기
  const lines = s.split(/\r?\n/);
  let inInitBlock = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (inInitBlock) {
      if (line.includes('}%%')) inInitBlock = false;
      continue;
    }
    if (line.startsWith('%%{') && !line.includes('}%%')) {
      inInitBlock = true;
      continue;
    }
    if (line.startsWith('%%')) continue;
    return MERMAID_DIAGRAM_RE.test(line);
  }
  return false;
}

function extractFromString(raw, depth = 0) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';

  const fenced = MERMAID_FENCE_RE.exec(trimmed);
  if (fenced && fenced[1] && fenced[1].trim()) {
    return fenced[1].trim();
  }

  const stripped = stripMermaidFence(trimmed);
  if (looksLikeMermaid(stripped)) return stripped;

  if (depth < 2 && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
    try {
      const parsed = JSON.parse(trimmed);
      return extractFromValue(parsed, depth + 1);
    } catch { /* JSON 아님 */ }
  }
  return '';
}

function extractFromValue(val, depth = 0) {
  if (val == null || depth > 4) return '';
  if (typeof val === 'string') return extractFromString(val, depth);
  if (Array.isArray(val)) {
    for (const item of val) {
      if (item && typeof item === 'object' && item.type === 'text' && typeof item.text === 'string') {
        const hit = extractFromString(item.text, depth + 1);
        if (hit) return hit;
      } else {
        const hit = extractFromValue(item, depth + 1);
        if (hit) return hit;
      }
    }
    return '';
  }
  if (typeof val === 'object') {
    for (const key of CANDIDATE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(val, key)) {
        const hit = extractFromValue(val[key], depth + 1);
        if (hit) return hit;
      }
    }
    if (val.data !== undefined) {
      const hit = extractFromValue(val.data, depth + 1);
      if (hit) return hit;
    }
  }
  return '';
}

function isMermaidHint(val) {
  return typeof val === 'string' && /mermaid/i.test(val);
}

export function extractMermaidFromTool({ tool, title, input, output, metadata } = {}) {
  const hint = isMermaidHint(input?.format)
    || isMermaidHint(input?.syntax)
    || isMermaidHint(metadata?.format)
    || isMermaidHint(metadata?.kind)
    || (typeof metadata?.kind === 'string' && metadata.kind.toLowerCase() === 'diagram');

  if (!isDiagramToolName(tool) && !hint) return null;

  const source = extractFromValue(metadata)
    || extractFromValue(input)
    || extractFromValue(output);

  if (!source) return null;

  const rawTitle = title || metadata?.title || input?.title || input?.name || input?.caption || '';
  return {
    source,
    title: typeof rawTitle === 'string' ? rawTitle.trim() : '',
  };
}

export function sanitizeMermaidSvgCss(svgHtml) {
  if (typeof svgHtml !== 'string') return '';
  // @import 및 외부 리소스 url(...) 제거, 로컬 마커 참조 url(#...)만 유지
  return svgHtml
    .replace(/@import\b[^;]*(;|$)/gi, '')
    .replace(/url\(\s*(['"]?)([^)'"]*)\1\s*\)/gi, (match, quote, target) => {
      const clean = String(target || '').trim();
      if (clean.startsWith('#')) return match;
      return 'none';
    });
}
