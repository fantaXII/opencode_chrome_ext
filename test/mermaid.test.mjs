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
const { createBlocks, upsertToolPart } = require('../sidepanel/block-state.js');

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
