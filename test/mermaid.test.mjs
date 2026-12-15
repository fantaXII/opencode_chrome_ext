// 실행: node --test test/mermaid.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  isDiagramToolName,
  stripMermaidFence,
  looksLikeMermaid,
  extractMermaidFromTool,
  sanitizeMermaidSvgCss,
} from '../lib/mermaid-extract.mjs';
import { flattenV2History } from '../lib/opencode-v2.mjs';
import { routeMessagePartUpdated } from '../lib/part-router.mjs';

const require = createRequire(import.meta.url);
const panelUtils = require('../sidepanel/mermaid-utils.js');
const createDOMPurify = require('../sidepanel/purify.min.js');
const { createBlocks, upsertToolPart } = require('../sidepanel/block-state.js');

// DOMPurify 3.2.6 실제 동작(네임스페이스 · HTML_INTEGRATION_POINTS · NodeIterator)을
// Node 환경에서 검증하기 위한 최소 HTML5 네임스페이스 인식 DOM 심.
function createHtml5DomWindow() {
  const HTML_NS = 'http://www.w3.org/1999/xhtml';
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const MATH_NS = 'http://www.w3.org/1998/Math/MathML';
  const VOID_HTML = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
  const RAW_TEXT_TAGS = new Set(['script', 'style', 'title', 'textarea', 'noscript', 'noembed', 'noframes']);

  const NodeFilter = {
    SHOW_ALL: -1,
    SHOW_ELEMENT: 0x1,
    SHOW_TEXT: 0x4,
    SHOW_PROCESSING_INSTRUCTION: 0x40,
    SHOW_COMMENT: 0x80,
    SHOW_CDATA_SECTION: 0x8,
  };

  class NamedNodeMap {
    constructor(owner) {
      this._owner = owner;
      this._items = [];
    }
    get length() {
      return this._items.length;
    }
    _syncIndices() {
      for (let i = 0; i < this._items.length; i++) this[i] = this._items[i];
      for (let i = this._items.length; i in this; i++) delete this[i];
    }
    _findIndex(name) {
      const lower = String(name).toLowerCase();
      return this._items.findIndex((a) => a.name.toLowerCase() === lower);
    }
    _set(name, value, namespaceURI = null) {
      const idx = this._findIndex(name);
      const attr = { name, value: String(value), namespaceURI };
      if (idx >= 0) this._items[idx] = attr;
      else this._items.push(attr);
      this._syncIndices();
    }
    _remove(name) {
      const idx = this._findIndex(name);
      if (idx >= 0) {
        this._items.splice(idx, 1);
        this._syncIndices();
      }
    }
    _get(name) {
      const idx = this._findIndex(name);
      return idx >= 0 ? this._items[idx] : null;
    }
    [Symbol.iterator]() {
      return this._items[Symbol.iterator]();
    }
  }

  class Node {
    constructor(nodeType, ownerDocument) {
      this.nodeType = nodeType;
      this.ownerDocument = ownerDocument || null;
      this._parentNode = null;
      this._childNodes = [];
    }
    get parentNode() {
      return this._parentNode;
    }
    get childNodes() {
      return this._childNodes;
    }
    get firstChild() {
      return this._childNodes[0] || null;
    }
    get firstElementChild() {
      return this._childNodes.find((c) => c.nodeType === 1) || null;
    }
    get nextSibling() {
      if (!this._parentNode) return null;
      const list = this._parentNode._childNodes;
      const idx = list.indexOf(this);
      return idx >= 0 && idx + 1 < list.length ? list[idx + 1] : null;
    }
    hasChildNodes() {
      return this._childNodes.length > 0;
    }
    appendChild(child) {
      return this.insertBefore(child, null);
    }
    insertBefore(newNode, refNode) {
      if (newNode.nodeType === 11) {
        const kids = [...newNode._childNodes];
        for (const k of kids) this.insertBefore(k, refNode);
        return newNode;
      }
      if (newNode._parentNode) newNode._parentNode.removeChild(newNode);
      newNode._parentNode = this;
      if (this.ownerDocument) _setOwnerDoc(newNode, this.ownerDocument);
      if (refNode) {
        const idx = this._childNodes.indexOf(refNode);
        if (idx >= 0) {
          this._childNodes.splice(idx, 0, newNode);
          return newNode;
        }
      }
      this._childNodes.push(newNode);
      return newNode;
    }
    removeChild(child) {
      const idx = this._childNodes.indexOf(child);
      if (idx < 0) return child;
      const doc = this.ownerDocument || (this.nodeType === 9 ? this : null);
      if (doc && doc._iterators) {
        for (const it of doc._iterators) it._preRemove(child);
      }
      this._childNodes.splice(idx, 1);
      child._parentNode = null;
      return child;
    }
    remove() {
      if (this._parentNode) this._parentNode.removeChild(this);
    }
    cloneNode(deep = false) {
      return _cloneNode(this, deep, this.ownerDocument);
    }
  }

  function _setOwnerDoc(node, doc) {
    node.ownerDocument = doc;
    for (const c of node._childNodes) _setOwnerDoc(c, doc);
  }

  function _cloneNode(node, deep, doc) {
    let copy;
    if (node.nodeType === 1) {
      copy = new Element(node.tagName, node.namespaceURI, doc);
      for (const a of node.attributes._items) {
        copy.attributes._set(a.name, a.value, a.namespaceURI);
      }
    } else if (node.nodeType === 3) {
      copy = new Text(node.data, doc);
    } else if (node.nodeType === 8) {
      copy = new Comment(node.data, doc);
    } else if (node.nodeType === 11) {
      copy = new DocumentFragment(doc);
    } else {
      copy = new Node(node.nodeType, doc);
    }
    if (deep) {
      for (const c of node._childNodes) copy.appendChild(_cloneNode(c, true, doc));
    }
    return copy;
  }

  class Text extends Node {
    constructor(data, ownerDocument) {
      super(3, ownerDocument);
      this.nodeName = '#text';
      this.data = String(data ?? '');
    }
    get textContent() {
      return this.data;
    }
    set textContent(v) {
      this.data = String(v ?? '');
    }
  }

  class Comment extends Node {
    constructor(data, ownerDocument) {
      super(8, ownerDocument);
      this.nodeName = '#comment';
      this.data = String(data ?? '');
    }
    get textContent() {
      return this.data;
    }
    set textContent(v) {
      this.data = String(v ?? '');
    }
  }

  class DocumentFragment extends Node {
    constructor(ownerDocument) {
      super(11, ownerDocument);
      this.nodeName = '#document-fragment';
    }
  }

  function _escapeText(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function _escapeAttr(s) {
    return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  }
  function _serializeNode(node) {
    if (node.nodeType === 3) return _escapeText(node.data);
    if (node.nodeType === 8) return `<!--${node.data}-->`;
    if (node.nodeType !== 1) return '';
    const tag = node.namespaceURI === HTML_NS ? node.tagName.toLowerCase() : node.tagName;
    const attrs = node.attributes._items
      .map((a) => ` ${a.name}="${_escapeAttr(a.value)}"`)
      .join('');
    if (node.namespaceURI === HTML_NS && VOID_HTML.has(tag)) {
      return `<${tag}${attrs}>`;
    }
    const inner = node._childNodes.map(_serializeNode).join('');
    return `<${tag}${attrs}>${inner}</${tag}>`;
  }

  class Element extends Node {
    constructor(tagName, namespaceURI, ownerDocument) {
      super(1, ownerDocument);
      this.namespaceURI = namespaceURI || HTML_NS;
      this.tagName = this.namespaceURI === HTML_NS ? String(tagName).toUpperCase() : String(tagName);
      this.nodeName = this.tagName;
      this.attributes = new NamedNodeMap(this);
    }
    get textContent() {
      return this._childNodes.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this._childNodes = [];
      if (v !== '' && v != null) this.appendChild(new Text(String(v), this.ownerDocument));
    }
    get innerHTML() {
      return this._childNodes.map(_serializeNode).join('');
    }
    set innerHTML(html) {
      this._childNodes = [];
      const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
      const body = doc.body;
      for (const child of [...body._childNodes]) {
        this.appendChild(child);
      }
    }
    getAttribute(name) {
      const a = this.attributes._get(name);
      return a ? a.value : null;
    }
    setAttribute(name, value) {
      this.attributes._set(name, value, null);
    }
    setAttributeNS(ns, name, value) {
      this.attributes._set(name, value, ns);
    }
    removeAttribute(name) {
      this.attributes._remove(name);
    }
    getAttributeNode(name) {
      return this.attributes._get(name);
    }
    hasAttribute(name) {
      return Boolean(this.attributes._get(name));
    }
  }

  class HTMLFormElement extends Element {
    constructor(ownerDocument) {
      super('FORM', HTML_NS, ownerDocument);
    }
  }

  function _decodeEntities(str) {
    return str
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, '&');
  }

  function _parseAttributes(raw, el) {
    const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let m;
    while ((m = attrRe.exec(raw)) !== null) {
      const name = m[1];
      const val = m[2] ?? m[3] ?? m[4] ?? '';
      el.setAttribute(name, _decodeEntities(val));
    }
  }

  function _parseHtml5Into(doc, html) {
    const htmlEl = new Element('HTML', HTML_NS, doc);
    const headEl = new Element('HEAD', HTML_NS, doc);
    const bodyEl = new Element('BODY', HTML_NS, doc);
    htmlEl.appendChild(headEl);
    htmlEl.appendChild(bodyEl);
    doc._childNodes = [htmlEl];
    htmlEl._parentNode = doc;
    doc.documentElement = htmlEl;
    doc.body = bodyEl;

    const stack = [{ el: bodyEl, ns: HTML_NS }];
    let pos = 0;
    const len = html.length;

    while (pos < len) {
      const lt = html.indexOf('<', pos);
      if (lt < 0) {
        const txt = html.slice(pos);
        if (txt) stack[stack.length - 1].el.appendChild(new Text(_decodeEntities(txt), doc));
        break;
      }
      if (lt > pos) {
        const txt = html.slice(pos, lt);
        stack[stack.length - 1].el.appendChild(new Text(_decodeEntities(txt), doc));
      }

      if (html.startsWith('<!--', lt)) {
        const end = html.indexOf('-->', lt + 4);
        if (end < 0) {
          stack[stack.length - 1].el.appendChild(new Comment(html.slice(lt + 4), doc));
          break;
        }
        stack[stack.length - 1].el.appendChild(new Comment(html.slice(lt + 4, end), doc));
        pos = end + 3;
        continue;
      }

      if (html.startsWith('</', lt)) {
        const gt = html.indexOf('>', lt + 2);
        if (gt < 0) break;
        const closeName = html.slice(lt + 2, gt).trim().toLowerCase();
        for (let i = stack.length - 1; i >= 1; i--) {
          if (stack[i].el.tagName.toLowerCase() === closeName) {
            stack.length = i;
            break;
          }
        }
        pos = gt + 1;
        continue;
      }

      const tagMatch = /^<([a-zA-Z][\w:-]*)((?:\s+[^<>]*?)?)(\/?)>/.exec(html.slice(lt));
      if (!tagMatch) {
        stack[stack.length - 1].el.appendChild(new Text('<', doc));
        pos = lt + 1;
        continue;
      }

      const rawName = tagMatch[1];
      const lowerName = rawName.toLowerCase();
      const rawAttrs = tagMatch[2] || '';
      const selfClosing = tagMatch[3] === '/';
      pos = lt + tagMatch[0].length;

      if (lowerName === 'html' || lowerName === 'head' || lowerName === 'body') {
        continue;
      }

      const parent = stack[stack.length - 1];
      let ns = parent.ns;
      let tagName = rawName;
      if (lowerName === 'svg') {
        ns = SVG_NS;
        tagName = 'svg';
      } else if (lowerName === 'math') {
        ns = MATH_NS;
        tagName = 'math';
      } else if (parent.ns === SVG_NS && lowerName === 'foreignobject') {
        ns = SVG_NS;
        tagName = 'foreignObject';
      } else if (parent.ns === SVG_NS && parent.el.tagName.toLowerCase() === 'foreignobject') {
        ns = HTML_NS;
      } else if (parent.ns === SVG_NS) {
        ns = SVG_NS;
      }

      const el = lowerName === 'form' && ns === HTML_NS
        ? new HTMLFormElement(doc)
        : new Element(tagName, ns, doc);
      if (rawAttrs.trim()) _parseAttributes(rawAttrs, el);
      parent.el.appendChild(el);

      if (RAW_TEXT_TAGS.has(lowerName) && !selfClosing) {
        const closeRe = new RegExp(`</${lowerName}\\s*>`, 'i');
        const m = closeRe.exec(html.slice(pos));
        if (m) {
          el.appendChild(new Text(html.slice(pos, pos + m.index), doc));
          pos += m.index + m[0].length;
        } else {
          el.appendChild(new Text(html.slice(pos), doc));
          pos = len;
        }
        continue;
      }

      const isVoid = ns === HTML_NS && VOID_HTML.has(lowerName);
      if (!isVoid && !(selfClosing && ns !== HTML_NS)) {
        stack.push({ el, ns });
      }
    }
  }

  function _matchesFilter(node, whatToShow) {
    if (whatToShow === NodeFilter.SHOW_ALL) return true;
    const bit = 1 << (node.nodeType - 1);
    return (whatToShow & bit) !== 0;
  }

  function _contains(ancestor, node) {
    let cur = node;
    while (cur) {
      if (cur === ancestor) return true;
      cur = cur._parentNode;
    }
    return false;
  }

  function _nextInTree(node, root) {
    if (node._childNodes.length > 0) return node._childNodes[0];
    let cur = node;
    while (cur && cur !== root) {
      if (cur.nextSibling) return cur.nextSibling;
      cur = cur._parentNode;
    }
    return null;
  }

  function _followingSkippingSubtree(node, root) {
    let cur = node;
    while (cur && cur !== root) {
      if (cur.nextSibling) return cur.nextSibling;
      cur = cur._parentNode;
    }
    return null;
  }

  function _prevInTree(node, root) {
    if (node === root) return null;
    if (node._parentNode) {
      const siblings = node._parentNode._childNodes;
      const idx = siblings.indexOf(node);
      if (idx > 0) {
        let prev = siblings[idx - 1];
        while (prev._childNodes.length > 0) prev = prev._childNodes[prev._childNodes.length - 1];
        return prev;
      }
      return node._parentNode;
    }
    return null;
  }

  class NodeIterator {
    constructor(root, whatToShow) {
      this.root = root;
      this.whatToShow = whatToShow;
      this.referenceNode = root;
      this.pointerBeforeReferenceNode = true;
    }
    _preRemove(toBeRemoved) {
      if (toBeRemoved === this.root || !_contains(toBeRemoved, this.referenceNode)) return;
      if (this.pointerBeforeReferenceNode) {
        const next = _followingSkippingSubtree(toBeRemoved, this.root);
        if (next) {
          this.referenceNode = next;
        } else {
          this.referenceNode = _prevInTree(toBeRemoved, this.root) || this.root;
          this.pointerBeforeReferenceNode = false;
        }
      } else {
        this.referenceNode = _prevInTree(toBeRemoved, this.root) || this.root;
      }
    }
    nextNode() {
      let node = this.referenceNode;
      let before = this.pointerBeforeReferenceNode;
      while (node) {
        if (!before) {
          node = _nextInTree(node, this.root);
        }
        before = false;
        if (!node) return null;
        if (_matchesFilter(node, this.whatToShow)) {
          this.referenceNode = node;
          this.pointerBeforeReferenceNode = false;
          return node;
        }
      }
      return null;
    }
  }

  class Document extends Node {
    constructor() {
      super(9, null);
      this.nodeName = '#document';
      this.documentElement = null;
      this.body = null;
      this._iterators = new Set();
      this.implementation = {
        createHTMLDocument: () => {
          const d = new Document();
          _parseHtml5Into(d, '');
          return d;
        },
      };
    }
    createElement(tag) {
      return new Element(tag, HTML_NS, this);
    }
    createTextNode(text) {
      return new Text(text, this);
    }
    createDocumentFragment() {
      return new DocumentFragment(this);
    }
    createNodeIterator(root, whatToShow) {
      const it = new NodeIterator(root, whatToShow);
      this._iterators.add(it);
      return it;
    }
    getElementsByTagName(name) {
      const target = String(name).toLowerCase();
      const out = [];
      const walk = (n) => {
        if (n.nodeType === 1 && n.tagName.toLowerCase() === target) out.push(n);
        for (const c of n._childNodes) walk(c);
      };
      walk(this);
      return out;
    }
    importNode(node, deep) {
      return _cloneNode(node, deep, this);
    }
  }

  class DOMParser {
    parseFromString(str) {
      const doc = new Document();
      _parseHtml5Into(doc, String(str || ''));
      return doc;
    }
  }

  const document = new Document();
  _parseHtml5Into(document, '');
  return {
    document,
    DocumentFragment,
    Node,
    Element,
    NodeFilter,
    NamedNodeMap,
    HTMLFormElement,
    DOMParser,
  };
}

test('isDiagramToolName: 다이어그램/Mermaid 도구만 매칭하고 일반 도구는 제외한다', () => {
  for (const name of ['explain_diagram', 'explain-diagram', 'mermaid_diagram', 'render_diagram', 'mcp__mermaid__render', 'diagram']) {
    assert.equal(isDiagramToolName(name), true, name);
    assert.equal(panelUtils.isDiagramToolName(name), true, name);
  }
  for (const name of ['read', 'write', 'edit', 'bash', 'shell', 'grep', 'glob', 'webfetch', 'websearch', 'subagent', 'task', 'question', '']) {
    assert.equal(isDiagramToolName(name), false, name);
    assert.equal(panelUtils.isDiagramToolName(name), false, name);
  }
});

test('looksLikeMermaid & stripMermaidFence: 다양한 Mermaid 문법, 프론트매터, init 주석 처리', () => {
  assert.equal(looksLikeMermaid('flowchart TD\n  A --> B'), true);
  assert.equal(looksLikeMermaid('sequenceDiagram\n  Alice->>Bob: Hi'), true);
  assert.equal(looksLikeMermaid('---\ntitle: Auth\n---\nstateDiagram-v2\n  [*] --> Idle'), true);
  assert.equal(looksLikeMermaid('%%{init: {"theme": "dark"}}%%\nerDiagram\n  USER ||--o{ ORDER : places'), true);
  assert.equal(looksLikeMermaid('Hello, here is a plain sentence.'), false);

  const stripped = stripMermaidFence('```mermaid\ngraph LR\n  A --> B\n```');
  assert.equal(stripped, 'graph LR\n  A --> B');
  assert.equal(panelUtils.looksLikeMermaid(stripped), true);
});

test('extractMermaidFromTool: explain_diagram의 input/output/metadata/JSON/MCP 배열 및 2000자 초과 보존', () => {
  // 1. input.diagram + title
  const fromInput = extractMermaidFromTool({
    tool: 'explain_diagram',
    input: { title: 'Login Flow', diagram: 'flowchart TD\n  Start --> End' },
    output: 'Rendered diagram'
  });
  assert.deepEqual(fromInput, { source: 'flowchart TD\n  Start --> End', title: 'Login Flow' });
  assert.deepEqual(panelUtils.extractMermaidFromTool({
    tool: 'explain_diagram',
    input: { title: 'Login Flow', diagram: 'flowchart TD\n  Start --> End' },
    output: 'Rendered diagram'
  }), fromInput);

  // 2. output fenced mermaid
  const fromFenced = extractMermaidFromTool({
    tool: 'explain_diagram',
    output: 'Explanation:\n```mermaid\nsequenceDiagram\n  U->>S: Req\n```\nDone.'
  });
  assert.deepEqual(fromFenced, { source: 'sequenceDiagram\n  U->>S: Req', title: '' });

  // 3. metadata priority over output
  const fromMeta = extractMermaidFromTool({
    tool: 'explain_diagram',
    metadata: { title: 'Schema', source: 'erDiagram\n  A ||--o{ B : has' },
    output: 'ok'
  });
  assert.deepEqual(fromMeta, { source: 'erDiagram\n  A ||--o{ B : has', title: 'Schema' });

  // 4. JSON string output & MCP array output
  const fromJson = extractMermaidFromTool({
    tool: 'explain_diagram',
    output: JSON.stringify({ mermaid: 'graph LR\n  X --> Y' })
  });
  assert.deepEqual(fromJson, { source: 'graph LR\n  X --> Y', title: '' });

  const fromArray = extractMermaidFromTool({
    tool: 'mcp__mermaid__render',
    output: [{ type: 'text', text: '```mermaid\npie\n  "A": 60\n  "B": 40\n```' }]
  });
  assert.deepEqual(fromArray, { source: 'pie\n  "A": 60\n  "B": 40', title: '' });

  // 5. 2,000자 초과 다이어그램도 잘리지 않는다
  const nodes = Array.from({ length: 120 }, (_, i) => `  N${i}[Node ${i} Description] --> N${i + 1}`).join('\n');
  const bigDiagram = `flowchart TD\n${nodes}`;
  assert.ok(bigDiagram.length > 2500);
  const fromBig = extractMermaidFromTool({ tool: 'explain_diagram', input: { code: bigDiagram } });
  assert.equal(fromBig.source.length, bigDiagram.length);

  // 6. 일반 도구 오탐 차단 vs 명시적 format 힌트 허용
  assert.equal(extractMermaidFromTool({
    tool: 'read',
    input: { filePath: 'README.md' },
    output: '```mermaid\nflowchart TD\n  A --> B\n```'
  }), null);
  assert.deepEqual(extractMermaidFromTool({
    tool: 'custom_render',
    input: { format: 'mermaid', content: 'graph TD\n  A --> B' }
  }), { source: 'graph TD\n  A --> B', title: '' });
});

test('sanitizeMermaidSvgCss: 원격 url/@import 제거, 로컬 마커 url(#...) 유지', () => {
  const dirty = `<svg><style>@import url("https://evil.com/x.css"); .a{background:url(https://evil.com/leak); marker-end:url(#arrow);}</style><path style="fill:url('//evil.com/y');marker-start:url('#start')"/></svg>`;
  const clean = sanitizeMermaidSvgCss(dirty);
  assert.ok(!clean.includes('https://evil.com'), clean);
  assert.ok(!clean.includes('//evil.com'), clean);
  assert.ok(!clean.includes('@import'), clean);
  assert.ok(clean.includes('url(#arrow)'), clean);
  assert.ok(clean.includes("url('#start')"), clean);
  assert.equal(panelUtils.sanitizeMermaidSvgCss(dirty), clean);
});

test('flattenV2History: explain_diagram 도구에서 diagrams를 추출하고 일반 도구는 그대로 둔다', () => {
  const hist = flattenV2History([
    { id: 'u1', type: 'user', text: 'draw flow' },
    {
      id: 'a1',
      type: 'assistant',
      content: [
        {
          type: 'tool',
          name: 'explain_diagram',
          state: {
            status: 'completed',
            input: { title: 'System Flow', diagram: 'flowchart LR\n  Client --> Server' },
            content: [{ type: 'text', text: 'ok' }]
          }
        }
      ]
    },
    {
      id: 'a2',
      type: 'assistant',
      content: [
        { type: 'tool', name: 'read', state: { status: 'completed', input: { path: 'a.md' }, content: [{ type: 'text', text: '```mermaid\ngraph TD\nA-->B\n```' }] } },
        { type: 'text', text: 'Done' }
      ]
    }
  ]);

  assert.equal(hist[1].text, '');
  assert.deepEqual(hist[1].diagrams, [{ tool: 'explain_diagram', title: 'System Flow', source: 'flowchart LR\n  Client --> Server' }]);
  assert.equal('diagrams' in hist[2], false);
  assert.equal(hist[2].text, 'Done');
});

test('part-router & block-state: metadata 전달 및 보존', () => {
  const st = { partTypes: new Map() };
  const routed = routeMessagePartUpdated(st, {
    id: 't1',
    type: 'tool',
    messageID: 'm1',
    tool: 'explain_diagram',
    state: {
      status: 'completed',
      input: { title: 'Arch' },
      output: 'ok',
      metadata: { mermaid: 'flowchart TD\nA-->B' }
    }
  }, 'm1');
  assert.deepEqual(routed.part.metadata, { mermaid: 'flowchart TD\nA-->B' });

  const blocks = createBlocks();
  upsertToolPart(blocks, routed.part);
  assert.deepEqual(blocks[0].metadata, { mermaid: 'flowchart TD\nA-->B' });
});

test('createMermaidSvgSanitizer: DOMPurify 3.2.6에서 foreignObject 라벨 보존, 재정화 멱등성, 보안 방어 및 인스턴스 격리 검증', () => {
  const fakeWin = createHtml5DomWindow();
  const basePurify = createDOMPurify(fakeWin);
  assert.equal(basePurify.isSupported, true);

  const mermaidSvg = [
    '<svg id="mmd_1" width="100%" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120">',
    '<style>@import url("https://evil.com/x.css"); #mmd_1 .node rect{fill:#ececff;marker-end:url(#arrow);}</style>',
    '<g class="node"><rect width="120" height="40"/><g class="label"><foreignObject width="100" height="24">',
    '<div xmlns="http://www.w3.org/1999/xhtml"><span class="nodeLabel"><p>로그인 요청<br><b>강조</b> <code>cmd</code></p></span></div>',
    '</foreignObject></g></g>',
    '<g class="edgeLabel"><foreignObject width="60" height="20">',
    '<div xmlns="http://www.w3.org/1999/xhtml"><span class="edgeLabel">성공</span></div>',
    '</foreignObject></g>',
    '</svg>',
  ].join('');

  // 1. 기존 버그 재현: HTML_INTEGRATION_POINTS 없이 정화하면 foreignObject 내부 XHTML 라벨이 제거된다.
  const brokenPurify = createDOMPurify(fakeWin);
  const brokenConfig = { ...panelUtils.MERMAID_SVG_SANITIZE_CONFIG };
  delete brokenConfig.HTML_INTEGRATION_POINTS;
  const brokenOut = brokenPurify.sanitize(mermaidSvg, brokenConfig);
  assert.ok(!brokenOut.includes('<div'), brokenOut);
  assert.ok(!brokenOut.includes('<span'), brokenOut);
  assert.ok(!brokenOut.includes('<p>'), brokenOut);

  // 2. 수정 후: createMermaidSvgSanitizer가 노드/엣지 라벨과 스타일을 보존한다.
  const sanitizeMermaidSvg = panelUtils.createMermaidSvgSanitizer(createDOMPurify, fakeWin);
  const firstPass = sanitizeMermaidSvg(mermaidSvg);
  assert.ok(firstPass.includes('<foreignObject'), firstPass);
  assert.ok(firstPass.includes('<div xmlns="http://www.w3.org/1999/xhtml">'), firstPass);
  assert.ok(firstPass.includes('<span class="nodeLabel">'), firstPass);
  assert.ok(firstPass.includes('<p>로그인 요청<br><b>강조</b> <code>cmd</code></p>'), firstPass);
  assert.ok(firstPass.includes('<span class="edgeLabel">성공</span>'), firstPass);
  assert.ok(firstPass.includes('url(#arrow)'), firstPass);
  assert.ok(!firstPass.includes('https://evil.com'), firstPass);
  assert.ok(!firstPass.includes('@import'), firstPass);

  // 확대 모달 등에서 재정화해도 라벨이 유지된다(멱등성).
  const secondPass = sanitizeMermaidSvg(firstPass);
  assert.ok(secondPass.includes('<p>로그인 요청<br><b>강조</b> <code>cmd</code></p>'), secondPass);
  assert.ok(secondPass.includes('<span class="edgeLabel">성공</span>'), secondPass);

  // 3. 보안 방어: 위험 태그/속성, foreignObject 내부 mXSS 가젯(style/title/desc/중첩 svg/math), 위험 링크 차단
  const maliciousSvg = [
    '<svg xmlns="http://www.w3.org/2000/svg">',
    '<title>다이어그램 제목</title><desc>설명</desc>',
    '<foreignObject width="100" height="40">',
    '<div xmlns="http://www.w3.org/1999/xhtml" onclick="alert(1)">',
    '<script>alert(1)</script>',
    '<img src="x" onerror="alert(1)">',
    '<style>body{display:none}</style>',
    '<title>xss</title>',
    '<desc>xss</desc>',
    '<svg><rect width="10" height="10"/></svg>',
    '<math><mtext>x</mtext></math>',
    '<a href="javascript:alert(1)">bad</a>',
    '<a href="https://example.com">ok</a>',
    '<span>안전 텍스트</span>',
    '</div>',
    '</foreignObject>',
    '</svg>',
  ].join('');
  const safeOut = sanitizeMermaidSvg(maliciousSvg);
  assert.ok(safeOut.includes('<title>다이어그램 제목</title>'), safeOut);
  assert.ok(safeOut.includes('<desc>설명</desc>'), safeOut);
  assert.ok(safeOut.includes('<span>안전 텍스트</span>'), safeOut);
  assert.ok(!safeOut.includes('<script'), safeOut);
  assert.ok(!safeOut.includes('<img'), safeOut);
  assert.ok(!safeOut.includes('onclick'), safeOut);
  assert.ok(!safeOut.includes('onerror'), safeOut);
  assert.ok(!safeOut.includes('body{display:none}'), safeOut);
  assert.ok(!safeOut.includes('<title>xss</title>'), safeOut);
  assert.ok(!safeOut.includes('<desc>xss</desc>'), safeOut);
  assert.ok(!safeOut.includes('<rect'), safeOut);
  assert.ok(!safeOut.includes('<math'), safeOut);
  assert.ok(!safeOut.includes('javascript:'), safeOut);
  assert.ok(safeOut.includes('href="https://example.com"'), safeOut);
  assert.ok(safeOut.includes('target="_blank"'), safeOut);
  assert.ok(safeOut.includes('rel="noopener noreferrer"'), safeOut);

  // 4. 인스턴스 격리: 전역 DOMPurify 인스턴스(함수형 팩토리 겸 싱글턴)를 넘겨도 원본 인스턴스가 foreignobject 허용 상태로 오염되지 않는다.
  const globalPurify = createDOMPurify(fakeWin);
  const isolatedSanitize = panelUtils.createMermaidSvgSanitizer(globalPurify, fakeWin);
  isolatedSanitize(mermaidSvg);
  const globalOut = globalPurify.sanitize('<svg><foreignObject><div>leak</div></foreignObject></svg>', {
    USE_PROFILES: { svg: true },
    ADD_TAGS: ['foreignObject', 'div'],
  });
  assert.ok(!globalOut.includes('<div'), globalOut);
});

test('scanMermaidFences: 스트리밍 중 열림/닫힘 판별, 복수 블록, 중첩 코드 펜스 및 ~~~ 펜스 처리', () => {
  const { scanMermaidFences } = panelUtils;

  // 1. 아직 닫히지 않은 스트리밍 블록
  assert.deepEqual(
    scanMermaidFences('설명 중...\n```mermaid\nflowchart TD\n  A --> B'),
    [{ closed: false, source: 'flowchart TD\n  A --> B' }]
  );

  // 2. 닫힌 블록 뒤에 후속 텍스트가 이어지는 경우
  assert.deepEqual(
    scanMermaidFences('```mermaid\nflowchart TD\n  A --> B\n```\n이후 설명이 스트리밍 중'),
    [{ closed: true, source: 'flowchart TD\n  A --> B' }]
  );

  // 3. 복수 블록: 첫 번째는 닫히고 두 번째는 작성 중인 경우
  assert.deepEqual(
    scanMermaidFences([
      '```mermaid',
      'graph LR',
      '  A --> B',
      '```',
      '중간 설명',
      '```mermaid',
      'sequenceDiagram',
      '  U->>S: 요청',
    ].join('\n')),
    [
      { closed: true, source: 'graph LR\n  A --> B' },
      { closed: false, source: 'sequenceDiagram\n  U->>S: 요청' },
    ]
  );

  // 4. 다른 코드 펜스(markdown/js 등) 내부의 ```mermaid 예시는 무시한다
  assert.deepEqual(
    scanMermaidFences([
      '````markdown',
      '```mermaid',
      'graph TD',
      '  Ignored --> Node',
      '```',
      '````',
      '```mermaid',
      'pie',
      '  "A": 1',
      '```',
    ].join('\n')),
    [{ closed: true, source: 'pie\n  "A": 1' }]
  );

  // 5. ~~~ 펜스 및 4개 백틱 펜스 지원
  assert.deepEqual(
    scanMermaidFences('~~~mermaid\nstateDiagram-v2\n  [*] --> Ready\n~~~\n````mermaid\ngraph TD\n  X --> Y\n````'),
    [
      { closed: true, source: 'stateDiagram-v2\n  [*] --> Ready' },
      { closed: true, source: 'graph TD\n  X --> Y' },
    ]
  );

  // 6. CommonMark: 백틱 펜스 info string에 백틱이 포함된 경우 무시한다
  assert.deepEqual(
    scanMermaidFences('```mermaid`invalid\nA --> B\n```'),
    []
  );
});
