// 순수 Mermaid 추출·정화 헬퍼 — DOM 의존 없음.
// 브라우저에서는 <script src="mermaid-utils.js"></script>로 로드해 전역 함수로 쓰고,
// Node 테스트에서는 module.exports로 동일 함수를 그대로 가져와 검증한다.
// lib/mermaid-extract.mjs 와 동일한 규칙을 유지한다.

const MERMAID_DIAGRAM_RE = /^(?:flowchart(?:-[\w-]+)?|graph|sequenceDiagram|classDiagram(?:-v2)?|stateDiagram(?:-v2)?|erDiagram|gantt|pie|gitGraph|mindmap|timeline|journey|quadrantChart|requirementDiagram|C4(?:Context|Container|Component|Dynamic|Deployment)|sankey-beta|xychart-beta|block-beta|packet-beta|kanban|architecture-beta|radar-beta|treemap-beta|zenuml)\b/i;

const DIAGRAM_TOOL_NAME_RE = /(^|[_./:-])(explain_?)?diagram|mermaid/i;
const MERMAID_FENCE_RE = /```mermaid\s*\r?\n([\s\S]*?)```/i;
const GENERIC_FENCE_RE = /^```(?:[\w-]+)?\s*\r?\n([\s\S]*?)\r?\n?```$/;
const MERMAID_CANDIDATE_KEYS = [
  'mermaid', 'diagram', 'source', 'code', 'definition',
  'content', 'graph', 'dsl', 'spec', 'chart', 'syntax'
];

function isDiagramToolName(name) {
  return DIAGRAM_TOOL_NAME_RE.test(String(name || ''));
}

function stripMermaidFence(str) {
  if (typeof str !== 'string') return '';
  const trimmed = str.trim();
  const m = GENERIC_FENCE_RE.exec(trimmed);
  return m ? m[1].trim() : trimmed;
}

/**
 * CommonMark 펜스 코드 블록 규칙에 따라 마크다운 문자열의 mermaid 펜스를 스캔한다.
 * 스트리밍 중 닫히지 않은 펜스({ closed: false })와 닫힌 펜스({ closed: true })를 구분한다.
 */
function scanMermaidFences(markdown) {
  const lines = String(markdown || '').split(/\r?\n/);
  const result = [];
  let openFence = null;

  for (const line of lines) {
    if (!openFence) {
      const m = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
      if (!m) continue;
      const fence = m[1];
      const info = m[2] || '';
      // CommonMark: 백틱 펜스의 info string에는 백틱을 포함할 수 없다.
      if (fence[0] === '`' && info.includes('`')) continue;
      const lang = info.trim().split(/[\s{]/)[0].toLowerCase();
      openFence = {
        char: fence[0],
        len: fence.length,
        isMermaid: lang === 'mermaid',
        lines: [],
      };
      continue;
    }

    const closeRe = new RegExp(`^ {0,3}${openFence.char}{${openFence.len},}[ \\t]*$`);
    if (closeRe.test(line)) {
      if (openFence.isMermaid) {
        result.push({ closed: true, source: openFence.lines.join('\n').trim() });
      }
      openFence = null;
    } else if (openFence.isMermaid) {
      openFence.lines.push(line);
    }
  }

  if (openFence && openFence.isMermaid) {
    result.push({ closed: false, source: openFence.lines.join('\n').trim() });
  }
  return result;
}

function looksLikeMermaid(str) {
  if (typeof str !== 'string') return false;
  let s = str.replace(/^\uFEFF/, '').trim();
  if (!s) return false;

  if (/^---\r?\n/.test(s)) {
    const end = s.search(/\r?\n---(?:\r?\n|$)/);
    if (end !== -1) {
      s = s.slice(end).replace(/^\r?\n---(?:\r?\n|$)/, '').trim();
    }
  }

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

function _mmdExtractFromString(raw, depth = 0) {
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
      return _mmdExtractFromValue(parsed, depth + 1);
    } catch { /* JSON 아님 */ }
  }
  return '';
}

function _mmdExtractFromValue(val, depth = 0) {
  if (val == null || depth > 4) return '';
  if (typeof val === 'string') return _mmdExtractFromString(val, depth);
  if (Array.isArray(val)) {
    for (const item of val) {
      if (item && typeof item === 'object' && item.type === 'text' && typeof item.text === 'string') {
        const hit = _mmdExtractFromString(item.text, depth + 1);
        if (hit) return hit;
      } else {
        const hit = _mmdExtractFromValue(item, depth + 1);
        if (hit) return hit;
      }
    }
    return '';
  }
  if (typeof val === 'object') {
    for (const key of MERMAID_CANDIDATE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(val, key)) {
        const hit = _mmdExtractFromValue(val[key], depth + 1);
        if (hit) return hit;
      }
    }
    if (val.data !== undefined) {
      const hit = _mmdExtractFromValue(val.data, depth + 1);
      if (hit) return hit;
    }
  }
  return '';
}

function _mmdIsHint(val) {
  return typeof val === 'string' && /mermaid/i.test(val);
}

function extractMermaidFromTool({ tool, title, input, output, metadata } = {}) {
  const hint = _mmdIsHint(input?.format)
    || _mmdIsHint(input?.syntax)
    || _mmdIsHint(metadata?.format)
    || _mmdIsHint(metadata?.kind)
    || (typeof metadata?.kind === 'string' && metadata.kind.toLowerCase() === 'diagram');

  if (!isDiagramToolName(tool) && !hint) return null;

  const source = _mmdExtractFromValue(metadata)
    || _mmdExtractFromValue(input)
    || _mmdExtractFromValue(output);

  if (!source) return null;

  const rawTitle = title || metadata?.title || input?.title || input?.name || input?.caption || '';
  return {
    source,
    title: typeof rawTitle === 'string' ? rawTitle.trim() : '',
  };
}

function sanitizeMermaidSvgCss(svgHtml) {
  if (typeof svgHtml !== 'string') return '';
  return svgHtml
    .replace(/@import\b[^;]*(;|$)/gi, '')
    .replace(/url\(\s*(['"]?)([^)'"]*)\1\s*\)/gi, (match, quote, target) => {
      const clean = String(target || '').trim();
      if (clean.startsWith('#')) return match;
      return 'none';
    });
}

const MERMAID_SVG_SANITIZE_CONFIG = {
  USE_PROFILES: { svg: true, svgFilters: true },
  ADD_TAGS: [
    'foreignObject', 'div', 'span', 'p', 'br', 'b', 'i', 'em', 'strong',
    'ul', 'ol', 'li', 'code', 'pre', 'sub', 'sup', 's', 'del', 'u', 'small', 'hr'
  ],
  ADD_ATTR: [
    'xmlns', 'xmlns:xlink', 'dominant-baseline', 'text-anchor',
    'marker-end', 'marker-start', 'marker-mid', 'viewBox', 'preserveAspectRatio'
  ],
  FORBID_TAGS: [
    'script', 'iframe', 'object', 'embed', 'form', 'input', 'button',
    'textarea', 'select', 'img', 'image', 'audio', 'video', 'link',
    'meta', 'base', 'use', 'math', 'noscript', 'noembed', 'noframes',
    'template', 'annotation-xml'
  ],
  FORBID_ATTR: [
    'onerror', 'onload', 'onclick', 'onmouseover', 'onfocus',
    'formaction', 'action', 'ping', 'srcset', 'xlink:href'
  ],
  // DOMPurify 3.x는 키를 소문자로 조회한다(mXSS 방어를 위해 기본값에는 annotation-xml만 포함).
  HTML_INTEGRATION_POINTS: { foreignobject: true },
};

function _isInsideForeignObject(node) {
  let p = node && node.parentNode;
  while (p) {
    if (String(p.tagName || '').toLowerCase() === 'foreignobject') return true;
    p = p.parentNode;
  }
  return false;
}

/**
 * Mermaid SVG 전용 DOMPurify 정화 함수를 생성한다.
 * 전역 DOMPurify 싱글턴의 HTML_INTEGRATION_POINTS 상태를 오염시키지 않도록
 * 팩토리 호출로 분리된 인스턴스를 사용한다.
 */
function createMermaidSvgSanitizer(domPurify, win) {
  if (!domPurify) return () => '';
  const purifier = typeof domPurify === 'function' ? domPurify(win) : domPurify;
  if (purifier && typeof purifier.addHook === 'function') {
    purifier.addHook('afterSanitizeElements', (node) => {
      if (!node || node.nodeType !== 1) return;
      const tag = String(node.tagName || '').toLowerCase();
      if ((tag === 'style' || tag === 'title' || tag === 'desc' || tag === 'svg') && _isInsideForeignObject(node)) {
        if (node.parentNode && typeof node.parentNode.removeChild === 'function') {
          node.parentNode.removeChild(node);
        }
      }
    });
    purifier.addHook('afterSanitizeAttributes', (node) => {
      if (!node || String(node.tagName || '').toUpperCase() !== 'A') return;
      const href = node.getAttribute('href') || '';
      if (/^(https?:|mailto:)/i.test(href)) {
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer');
        node.setAttribute('title', href);
      } else {
        node.removeAttribute('href');
      }
    });
  }
  return function sanitizeMermaidSvg(svgStr) {
    const cssCleaned = sanitizeMermaidSvgCss(svgStr || '');
    if (!purifier || typeof purifier.sanitize !== 'function') return '';
    return purifier.sanitize(cssCleaned, MERMAID_SVG_SANITIZE_CONFIG);
  };
}

if (typeof module !== 'undefined') {
  module.exports = {
    isDiagramToolName,
    stripMermaidFence,
    scanMermaidFences,
    looksLikeMermaid,
    extractMermaidFromTool,
    sanitizeMermaidSvgCss,
    MERMAID_SVG_SANITIZE_CONFIG,
    createMermaidSvgSanitizer,
  };
}
