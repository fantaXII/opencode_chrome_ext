// JIRA 이슈 관계도 카드([그래프 | 목록]), 이슈 열기, 안내 줄.
// 데이터는 background의 get-jira-graph, 코드·목록·표는 lib/jira-graph.mjs(순수 함수)가 만든다.
// 이슈 제목·상태는 신뢰할 수 없는 입력이므로 DOM에는 textContent로만 넣는다.
(function (global) {
  // sidepanel.js가 init()으로 넣는다
  let deps = { renderMermaidInto: null, openModal: null, getTheme: () => 'default', openUrl: () => {}, refresh: () => {} };
  let lib = null;
  // 클릭 핸들러에서 await 없이 주소를 판별해야 하므로(permissions.request) 미리 읽어 둔다
  const ready = import('../lib/jira-graph.mjs').then((m) => { lib = m; return m; });
  ready.catch((e) => console.error('jira-graph.mjs 로드 실패:', e));

  const init = (next) => { deps = { ...deps, ...next }; };

  /** JIRA 이슈 후보 주소면 이슈 키. 실제 JIRA인지는 조회할 때 확인한다. */
  const issueKeyOf = (url) => (lib ? lib.parseIssueKeyFromUrl(url) : null);

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(label, onClick, { className = 'mermaid-btn', title = '' } = {}) {
    const b = el('button', className, label);
    b.type = 'button';
    if (title) { b.title = title; b.setAttribute('aria-label', title); }
    b.addEventListener('click', (e) => { e.stopPropagation(); onClick(b); });
    return b;
  }

  const sectionLabels = () => ({
    self: t('지금 보는 이슈'),
    blockedBy: t('이 이슈를 막는 이슈'),
    blocks: t('이 이슈가 막는 이슈'),
    parent: t('상위 이슈'),
    subtasks: t('하위 작업'),
    children: t('에픽의 하위 이슈'),
    links: t('그 밖의 연결'),
    others: t('2단계 이슈'),
  });

  const themeName = () => (deps.getTheme() === 'dark' ? 'dark' : 'light');
  const codeOf = (graph) => lib.buildMermaid(graph, { theme: themeName(), labels: { subtask: t('하위 작업'), epic: t('에픽') } });

  function openIssue(graph, key) {
    const url = lib.issueUrl(graph.base, key);
    if (url) deps.openUrl(url);
  }

  // SVG 안에서 누른 곳이 노드면 그 이슈를 연다. 확대 창의 클릭 위임에도 쓴다.
  function openNodeAt(graph, target, root) {
    for (let node = target; node && node !== root; node = node.parentNode) {
      const index = lib.nodeIndexFromSvgId(node.id);
      if (index === null || !graph.nodes[index]) continue;
      openIssue(graph, graph.nodes[index].key);
      return true;
    }
    return false;
  }

  function drawGraph(card) {
    const { graph } = card._jira;
    const viewport = card.querySelector('.jira-viewport');
    const error = card.querySelector('.mermaid-error');
    error.classList.add('hidden');
    card._jira.code = codeOf(graph);
    const code = card._jira.code;
    deps.renderMermaidInto(viewport, code, {
      onError: () => {
        if (card._jira.code !== code) return;
        error.classList.remove('hidden');
        showView(card, 'list');
      },
    });
  }

  function showView(card, view) {
    card.querySelector('.jira-viewport').classList.toggle('hidden', view !== 'graph');
    card.querySelector('.jira-list').classList.toggle('hidden', view !== 'list');
    for (const tab of card.querySelectorAll('.jira-tab')) tab.setAttribute('aria-pressed', String(tab.dataset.view === view));
  }

  function buildListView(graph) {
    const box = el('div', 'jira-list hidden');
    const labels = sectionLabels();
    for (const section of lib.buildList(graph)) {
      box.appendChild(el('div', 'jira-section', labels[section.id]));
      for (const item of section.items) {
        const row = button('', () => openIssue(graph, item.key), { className: 'jira-row', title: '' });
        row.append(el('span', 'jira-key', item.key), el('span', 'jira-summary', item.summary));
        if (item.status) row.appendChild(el('span', `jira-status ${item.category || ''}`, item.status));
        row.title = [item.key, item.summary, item.type, item.status, item.priority, item.relation].filter(Boolean).join(' · ');
        box.appendChild(row);
      }
    }
    return box;
  }

  function buildSummary(graph) {
    const box = el('div', 'jira-blocking');
    const { blockedBy, blocks } = lib.blockingSummary(graph);
    const line = (label, { open, done }) => {
      let text = open.length ? open.join(', ') : t('없음');
      if (!open.length && done.length) text += ` (${t('{keys} 완료', { keys: done.join(', ') })})`;
      box.appendChild(el('div', '', `${label}: ${text}`));
    };
    line(t('이 이슈를 막는 이슈'), blockedBy);
    line(t('이 이슈가 막는 이슈'), blocks);
    return box;
  }

  const PARTIAL_TEXT = {
    timeout: '시간이 초과되어 일부만 읽었습니다.',
    budget: '요청 상한에 닿아 일부만 읽었습니다.',
    auth: '로그인 만료 또는 네트워크 오류로 일부만 읽었습니다.',
    http: 'JIRA 오류로 일부만 읽었습니다.',
  };

  /** 보관 항목({ id, graph })으로 카드를 만든다. */
  function createCard(entry) {
    const { graph } = entry;
    const card = el('div', 'message jira-card');
    card.dataset.jiraId = entry.id;
    card._jira = { graph, code: '' };

    const head = el('div', 'jira-head');
    head.appendChild(el('span', 'jira-title', t('이슈 관계도 · {key}', { key: graph.key })));
    head.appendChild(el('span', 'jira-count', t('{n}개 이슈 · {levels}단계', { n: graph.nodes.length, levels: lib.levelsOf(graph) })));

    const bar = el('div', 'jira-bar');
    for (const [view, label] of [['graph', t('그래프')], ['list', t('목록')]]) {
      const tab = button(label, () => showView(card, view), { className: 'mermaid-btn jira-tab' });
      tab.dataset.view = view;
      bar.appendChild(tab);
    }
    const viewport = el('div', 'mermaid-viewport jira-viewport');
    viewport.appendChild(el('span', 'mermaid-loading', t('다이어그램 그리는 중…')));
    const open = () => {
      if (!viewport.dataset.renderedSvg) return;
      deps.openModal(viewport.dataset.renderedSvg, card._jira.code, graph.key, viewport.dataset.renderedBg,
        (target, root) => openNodeAt(graph, target, root));
    };
    viewport.addEventListener('click', (e) => { if (!openNodeAt(graph, e.target, viewport)) open(); });
    bar.appendChild(button(t('확대'), open, { title: t('확대 보기') }));
    bar.appendChild(VizUI.exportButton({
      getSvg: () => (viewport.dataset.renderedSvg ? viewport.querySelector('svg') : null),
      getBackground: () => viewport.dataset.renderedBg,
      getCode: () => card._jira.code,
      getText: () => lib.buildTextTable(graph, {
        sections: sectionLabels(),
        header: [t('구분'), t('키'), t('제목'), t('상태')],
        more: (n) => t('+ {n}개 더', { n }),
      }),
    }));
    bar.appendChild(button('↻', (b) => deps.refresh(card, entry, b), { title: t('새로고침') }));

    const error = el('div', 'mermaid-error hidden', t('관계도를 그릴 수 없어 목록을 표시합니다.'));
    card.append(head, bar, viewport, buildListView(graph), error);
    if (graph.more > 0) card.appendChild(el('div', 'jira-note', t('+ {n}개 더', { n: graph.more })));
    if (graph.partial && PARTIAL_TEXT[graph.partial]) card.appendChild(el('div', 'jira-note', t(PARTIAL_TEXT[graph.partial])));
    card.appendChild(buildSummary(graph));
    showView(card, graph.nodes.length > lib.JIRA_LIST_FIRST_OVER ? 'list' : 'graph');
    drawGraph(card);
    return card;
  }

  /** 테마가 바뀌면 classDef 색이 달라지므로 새 코드로 다시 그린다. */
  function refreshTheme() {
    for (const card of document.querySelectorAll('.jira-card')) drawGraph(card);
  }

  /** 안내 한 줄(과 버튼). */
  function createNotice(text, action = null) {
    const note = el('div', 'message jira-notice');
    note.appendChild(el('span', '', text));
    if (action) note.appendChild(button(action.label, action.run, { className: 'jira-notice-btn' }));
    return note;
  }

  global.JiraUI = { init, ready, issueKeyOf, createCard, createNotice, refreshTheme };
})(window);
