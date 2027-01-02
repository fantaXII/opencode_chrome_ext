// Git 히스토리·변경사항·Diff 뷰어 및 상단 Git ↔ Chat 전환 제어.
// - 순수 그래프/Diff 파싱 로직은 lib/git-graph.mjs에 두고 여기서는 DOM 렌더링과 상태만 관리한다.
// - 커밋 메시지·작성자·파일명·diff는 신뢰할 수 없는 입력이므로 DOM에 textContent로만 넣는다.
(function (global) {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const PAGE_SIZE = 50;
  const LANE_WIDTH = 13;
  const ROW_HEIGHT = 48;
  const MAX_VISIBLE_LANES = 6;
  const LANE_COLORS = [
    '#6D5DF6', // accent purple
    '#2E8B57', // green
    '#E07A2F', // orange
    '#2B7DE9', // blue
    '#D63B7E', // magenta
    '#1698A8', // teal
    '#C4961A', // gold
    '#8E5BE8', // violet
  ];

  const GIT_ICON_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="8" r="3"/><path d="M6 9v6M18 11c0 4-3 5-12 5"/></svg>';
  const GIT_CHIP_ICON_SVG = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="8" r="3"/><path d="M6 9v6M18 11c0 4-3 5-12 5"/></svg>';
  const CHAT_ICON_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>';

  let lib = null;
  const ready = import('../lib/git-graph.mjs').then((m) => { lib = m; return m; });
  ready.catch((e) => console.error('git-graph.mjs 로드 실패:', e));

  let deps = {
    sendMessage: async () => ({}),
    getSessionId: () => null,
    getWorkingDir: () => '',
    getLang: () => 'ko',
    openChatWithDraft: () => {},
    openFolderPicker: () => {},
    browseFolder: () => {},
    toast: () => {},
    beforeToggle: () => {},
    saveScrollTop: () => 0,
    restoreScrollTop: () => {},
    isConnected: () => true,
  };

  let dom = null;
  let state = {
    isGit: false,
    unsupported: false,
    active: false,
    directory: '',
    root: '',
    branch: '',
    detached: false,
    branches: [],
    selectedBranch: '',
    allBranches: false,
    searchQuery: '',
    searchedQuery: null, // 마지막으로 끝난 검색(reset)의 검색어
    checkError: null, // { errorCode, error, safeDirectoryHint }
    statusData: null,
    changesCollapsed: false,
    commits: [],
    hasMore: false,
    isEmpty: false,
    loadingList: false,
    loadingMore: false,
    selectedItem: null, // { type: 'commit', hash } | { type: 'working', mode, filePath, origPath, status }
    detailData: null,
    detailLoading: false,
    workingDiffEntry: null, // 현재 열려 있는 working 파일 Diff 캐시(창 전환 시 재사용)
    expandedDiffKey: null, // commit detail 안에서 펼쳐진 파일 key
    diffCache: new Map(), // key -> { loading?, diff?, binary?, truncated?, error? }
    chatActivity: null, // null | 'complete' | 'attention'
    savedChatScrollTop: 0,
  };

  let checkSeq = 0;
  let loadSeq = 0;
  let detailSeq = 0;
  let searchTimer = null;
  let searchPending = false; // 입력 후 디바운스 대기 중
  let pendingRestore = null; // 분리·복귀·전환 시 Git 화면 상태를 이어받기 위한 대기 스냅샷(메타 폴백)
  let hydratedDirectory = null; // 직전 핸드오프 스냅샷으로 이미 복원한 저장소 경로(같은 폴더 checkWorkspace 재조회 생략)
  let guidePopoverOpen = false;

  function sameGitDir(a, b) {
    const norm = (s) => String(s || '').trim().replace(/[\\/]+$/, '').toLowerCase();
    const na = norm(a);
    const nb = norm(b);
    return Boolean(na && nb && na === nb);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function svgEl(tag, attrs = {}) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, String(v));
    }
    return node;
  }

  function laneColor(colorIndex) {
    return LANE_COLORS[Math.abs(colorIndex || 0) % LANE_COLORS.length];
  }

  function splitFilePath(filePath) {
    const norm = String(filePath || '').replace(/\\/g, '/');
    const idx = norm.lastIndexOf('/');
    if (idx === -1) return { name: norm, dir: '' };
    return { name: norm.slice(idx + 1), dir: norm.slice(0, idx) };
  }

  function statusBadgeLabel(code) {
    const c = String(code || '').toUpperCase();
    if (c === '?' || c === 'A') return c === '?' ? 'U' : 'A';
    if (c === 'D') return 'D';
    if (c === 'R') return 'R';
    if (c === 'C') return 'C';
    if (c === 'U') return '!';
    return 'M';
  }

  function statusBadgeClass(code) {
    const c = String(code || '').toUpperCase();
    if (c === 'A' || c === '?') return 'status-add';
    if (c === 'D') return 'status-del';
    if (c === 'R' || c === 'C') return 'status-ren';
    if (c === 'U') return 'status-conf';
    return 'status-mod';
  }

  function bindDom() {
    const appContainer = document.querySelector('.app-container');
    const toggleWrapper = document.getElementById('git-toggle-wrapper');
    const toggleBtn = document.getElementById('git-toggle-btn');
    const toggleIcon = document.getElementById('git-toggle-icon');
    const toggleLabel = document.getElementById('git-toggle-label');
    const chatDot = document.getElementById('git-chat-dot');
    const guidePopover = document.getElementById('git-guide-popover');
    const branchChip = document.getElementById('working-folder-git-chip');
    const view = document.getElementById('git-view');
    const branchSelect = document.getElementById('git-branch-select');
    const allBtn = document.getElementById('git-all-btn');
    const refreshBtn = document.getElementById('git-refresh-btn');
    const searchInput = document.getElementById('git-search-input');
    const searchAiRow = document.getElementById('git-search-ai-row');
    const searchCount = document.getElementById('git-search-count');
    const searchAiBtn = document.getElementById('git-search-ai-btn');
    const repoPathEl = document.getElementById('git-repo-path');
    const errorBox = document.getElementById('git-error-box');
    const changesSection = document.getElementById('git-changes-section');
    const commitsSection = document.getElementById('git-commits-section');
    const commitsCount = document.getElementById('git-commits-count');
    const commitsList = document.getElementById('git-commits-list');
    const loadMoreBtn = document.getElementById('git-load-more-btn');
    const detailPane = document.getElementById('git-detail-pane');

    if (!toggleBtn || !view) return null;

    toggleBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggle();
    });
    if (branchChip) {
      branchChip.addEventListener('click', (e) => {
        e.stopPropagation();
        if (state.isGit) open();
      });
    }
    document.addEventListener('click', (e) => {
      if (guidePopoverOpen && !toggleWrapper?.contains(e.target)) {
        closeGuidePopover();
      }
    });
    refreshBtn.addEventListener('click', () => refreshAll());
    allBtn.addEventListener('click', () => {
      state.allBranches = !state.allBranches;
      updateToolbarState();
      loadHistory({ reset: true });
    });
    branchSelect.addEventListener('change', () => {
      state.selectedBranch = branchSelect.value;
      state.allBranches = false;
      updateToolbarState();
      loadHistory({ reset: true });
    });
    searchInput.addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchPending = true;
      renderSearchAiRow();
      searchTimer = setTimeout(() => {
        const next = searchInput.value.trim();
        if (next === state.searchQuery) { searchPending = false; renderSearchAiRow(); return; }
        state.searchQuery = next;
        loadHistory({ reset: true });
      }, 280);
    });
    searchInput.addEventListener('keydown', async (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (e.isComposing) return;
        const ctrl = e.ctrlKey || e.metaKey;
        const decide = () => lib ? lib.decideSearchEnter({
          input: searchInput.value,
          searchedQuery: state.searchedQuery,
          resultCount: state.commits.length,
          pending: searchPending || state.loadingList,
          ctrl,
        }) : 'search';
        await ready;
        const first = decide();
        if (first === 'none') return;
        if (first === 'ai') { askAiForSearch(); return; }
        // 'search' 또는 'wait-then-decide': 현재 입력으로 즉시 검색한다.
        clearTimeout(searchTimer);
        const q = searchInput.value.trim();
        state.searchQuery = q;
        await loadHistory({ reset: true });
        // 늦게 온 응답·입력 변경과 꼬이지 않게 현재 입력에 대한 결과일 때만 판단한다.
        if (first === 'wait-then-decide' && searchInput.value.trim() === q && state.searchedQuery === q && state.commits.length === 0) {
          askAiForSearch();
        }
      } else if (e.key === 'Escape' && searchInput.value) {
        e.stopPropagation();
        clearTimeout(searchTimer);
        searchInput.value = '';
        state.searchQuery = '';
        loadHistory({ reset: true });
      }
    });
    searchAiBtn.addEventListener('click', () => askAiForSearch());
    loadMoreBtn.addEventListener('click', () => loadHistory({ reset: false }));

    return {
      appContainer, toggleWrapper, toggleBtn, toggleIcon, toggleLabel, chatDot,
      guidePopover, branchChip,
      view, branchSelect, allBtn, refreshBtn, searchInput, searchAiRow, searchCount, searchAiBtn, repoPathEl,
      errorBox, changesSection, commitsSection, commitsCount, commitsList,
      loadMoreBtn, detailPane
    };
  }

  function renderGuidePopover() {
    if (!dom?.guidePopover) return;
    dom.guidePopover.replaceChildren();

    const title = el('div', 'git-guide-title');
    const iconWrap = el('span', 'git-toggle-icon');
    iconWrap.innerHTML = GIT_ICON_SVG;
    title.append(iconWrap, el('span', '', t('Git 히스토리 · AI 리뷰')));

    const desc = el(
      'p',
      'git-guide-desc',
      t('현재 작업 폴더는 Git 저장소가 아닙니다. Git 저장소 폴더를 선택하면 커밋 그래프, 변경사항 Diff, AI 코드 리뷰를 바로 볼 수 있습니다.')
    );

    const actions = el('div', 'git-guide-actions');
    const selectBtn = el('button', 'git-guide-btn primary', t('작업 폴더 선택'));
    selectBtn.type = 'button';
    selectBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeGuidePopover();
      deps.openFolderPicker();
    });

    const browseBtn = el('button', 'git-guide-btn', t('폴더 찾아보기…'));
    browseBtn.type = 'button';
    browseBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeGuidePopover();
      deps.browseFolder();
    });

    actions.append(selectBtn, browseBtn);
    dom.guidePopover.append(title, desc, actions);
  }

  function openGuidePopover() {
    if (!dom?.guidePopover || state.unsupported) return;
    deps.beforeToggle();
    renderGuidePopover();
    guidePopoverOpen = true;
    dom.guidePopover.classList.remove('hidden');
    dom.toggleBtn.setAttribute('aria-expanded', 'true');
  }

  function closeGuidePopover() {
    if (!guidePopoverOpen) return;
    guidePopoverOpen = false;
    dom?.guidePopover?.classList.add('hidden');
    dom?.toggleBtn?.setAttribute('aria-expanded', 'false');
  }

  function updateBranchChip() {
    if (!dom?.branchChip) return;
    if (!state.isGit || state.unsupported) {
      dom.branchChip.classList.add('hidden');
      dom.branchChip.replaceChildren();
      return;
    }
    const branchText = state.branch || 'HEAD';
    dom.branchChip.innerHTML = GIT_CHIP_ICON_SVG;
    dom.branchChip.appendChild(el('span', 'working-folder-git-chip-name', branchText));
    const label = t('Git 히스토리 보기 ({branch})', { branch: branchText });
    dom.branchChip.title = label;
    dom.branchChip.setAttribute('aria-label', label);
    dom.branchChip.classList.remove('hidden');
  }

  function updateToggleButton() {
    if (!dom) return;
    // 구버전 Native Host(미지원)일 때만 숨기고, 일반 비-Git 폴더에서도 버튼을 노출해 발견성을 높인다.
    dom.toggleWrapper.classList.toggle('hidden', state.unsupported);
    dom.toggleBtn.classList.toggle('is-git-active', state.active);
    dom.toggleBtn.classList.toggle('is-git-unavailable', !state.isGit && !state.active);
    dom.toggleIcon.innerHTML = state.active ? CHAT_ICON_SVG : GIT_ICON_SVG;
    dom.toggleLabel.textContent = state.active ? 'Chat' : 'Git';
    const label = state.active
      ? t('채팅으로 돌아가기')
      : (state.isGit ? t('Git 히스토리 보기') : t('Git 저장소 폴더를 선택하면 히스토리·Diff·AI 리뷰를 볼 수 있습니다'));
    dom.toggleBtn.title = label;
    dom.toggleBtn.setAttribute('aria-label', label);
    dom.toggleBtn.setAttribute('aria-pressed', String(state.active));
    if (state.isGit || state.active) closeGuidePopover();
    updateChatDot();
    updateBranchChip();
  }

  function updateChatDot() {
    if (!dom) return;
    const show = state.active && !!state.chatActivity;
    dom.chatDot.classList.toggle('hidden', !show);
    dom.chatDot.classList.toggle('attention', state.chatActivity === 'attention');
  }

  function updateToolbarState() {
    if (!dom) return;
    dom.allBtn.classList.toggle('active', state.allBranches);
    dom.allBtn.setAttribute('aria-pressed', String(state.allBranches));
    dom.branchSelect.disabled = state.allBranches || state.branches.length === 0;

    // 브랜치 드롭다운 옵션 갱신
    const currentSelection = state.selectedBranch || state.branch || '';
    dom.branchSelect.replaceChildren();
    if (state.branches.length > 0) {
      for (const b of state.branches) {
        const opt = document.createElement('option');
        opt.value = b.name;
        opt.textContent = b.current ? `${b.name} (HEAD)` : b.name;
        if (b.name === currentSelection) opt.selected = true;
        dom.branchSelect.appendChild(opt);
      }
    } else {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = state.detached
        ? `HEAD (${state.branch || 'detached'})`
        : (state.branch || 'HEAD');
      dom.branchSelect.appendChild(opt);
    }

    const displayPath = state.root || state.directory || '';
    dom.repoPathEl.textContent = displayPath ? (displayPath.replace(/\\/g, '/').split('/').filter(Boolean).pop() || displayPath) : '';
    dom.repoPathEl.title = displayPath;
  }

  function setDetailVisible(visible) {
    if (!dom) return;
    dom.view.classList.toggle('has-detail', visible);
    dom.detailPane.classList.toggle('hidden', !visible);
  }

  function clearDetail() {
    state.selectedItem = null;
    state.detailData = null;
    state.detailLoading = false;
    state.workingDiffEntry = null;
    state.expandedDiffKey = null;
    setDetailVisible(false);
    if (dom) dom.detailPane.replaceChildren();
    highlightSelectedRow();
  }

  function highlightSelectedRow() {
    if (!dom) return;
    const selHash = state.selectedItem?.type === 'commit' ? state.selectedItem.hash : null;
    dom.commitsList.querySelectorAll('.git-commit-row').forEach((row) => {
      row.classList.toggle('selected', !!selHash && row.dataset.hash === selHash);
    });
    const selWorkKey = state.selectedItem?.type === 'working'
      ? `${state.selectedItem.mode}:${state.selectedItem.filePath}` : null;
    dom.changesSection.querySelectorAll('.git-file-row').forEach((row) => {
      row.classList.toggle('selected', !!selWorkKey && row.dataset.workKey === selWorkKey);
    });
  }

  function renderErrorBox(info) {
    if (!dom) return;
    if (!info) {
      dom.errorBox.classList.add('hidden');
      dom.errorBox.replaceChildren();
      return;
    }
    dom.errorBox.classList.remove('hidden');
    dom.errorBox.replaceChildren();

    const msg = el('div', 'git-error-msg', t(info.error || 'Git 정보를 불러오지 못했습니다.'));
    dom.errorBox.appendChild(msg);

    if (info.errorCode === 'safe-directory') {
      const desc = el('div', 'git-error-desc', t('폴더 소유자가 달라 Git이 접근을 차단했습니다. 터미널에서 아래 명령을 실행한 뒤 새로고침하세요.'));
      dom.errorBox.appendChild(desc);
      const hintCmd = info.safeDirectoryHint || `git config --global --add safe.directory ${state.directory || '.'}`;
      const cmdRow = el('div', 'git-error-cmd-row');
      const code = el('code', 'git-error-cmd', hintCmd);
      const copyBtn = el('button', 'git-mini-btn', t('복사'));
      copyBtn.type = 'button';
      copyBtn.addEventListener('click', () => {
        navigator.clipboard?.writeText(hintCmd).then(
          () => deps.toast(t('명령을 복사했습니다.')),
          () => deps.toast(t('복사에 실패했습니다.'))
        );
      });
      cmdRow.append(code, copyBtn);
      dom.errorBox.appendChild(cmdRow);
    }
  }

  function renderChangesSection() {
    if (!dom) return;
    const st = state.statusData;
    const staged = st?.staged || [];
    const unstaged = st?.unstaged || [];
    const untracked = st?.untracked || [];
    const total = staged.length + unstaged.length + untracked.length;

    if (!st || total === 0) {
      dom.changesSection.classList.add('hidden');
      dom.changesSection.replaceChildren();
      return;
    }

    dom.changesSection.classList.remove('hidden');
    dom.changesSection.replaceChildren();

    const header = el('div', 'git-section-header git-changes-header');
    const toggleTrigger = el('button', 'git-collapse-btn');
    toggleTrigger.type = 'button';
    toggleTrigger.setAttribute('aria-expanded', String(!state.changesCollapsed));
    const chevron = el('span', 'git-chevron' + (state.changesCollapsed ? ' collapsed' : ''), '▾');
    const title = el('span', 'git-section-title', t('변경사항'));
    const badge = el('span', 'git-section-count', String(total));
    toggleTrigger.append(chevron, title, badge);
    toggleTrigger.addEventListener('click', () => {
      state.changesCollapsed = !state.changesCollapsed;
      renderChangesSection();
    });

    const reviewBtn = el('button', 'git-ask-btn', t('💬 AI 리뷰 요청'));
    reviewBtn.type = 'button';
    reviewBtn.title = t('변경사항 리뷰를 채팅 입력창에 채웁니다');
    reviewBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const draft = lib ? lib.buildChangesReviewDraft(st, deps.getLang()) : '';
      close();
      deps.openChatWithDraft(draft);
    });

    header.append(toggleTrigger, reviewBtn);
    dom.changesSection.appendChild(header);

    if (state.changesCollapsed) return;

    const body = el('div', 'git-changes-body');
    const groups = [
      { key: 'staged', label: t('스테이지됨'), items: staged },
      { key: 'unstaged', label: t('수정됨'), items: unstaged },
      { key: 'untracked', label: t('추적 안 됨'), items: untracked },
    ];

    for (const g of groups) {
      if (g.items.length === 0) continue;
      const groupTitle = el('div', 'git-changes-group-title', `${g.label} (${g.items.length})`);
      body.appendChild(groupTitle);
      for (const file of g.items) {
        const row = el('button', 'git-file-row');
        row.type = 'button';
        row.dataset.workKey = `${g.key}:${file.path}`;
        const badgeEl = el('span', `git-status-badge ${statusBadgeClass(file.status)}`, statusBadgeLabel(file.status));
        const { name, dir } = splitFilePath(file.path);
        const nameWrap = el('span', 'git-file-name-wrap');
        nameWrap.appendChild(el('span', 'git-file-name', name));
        if (dir) nameWrap.appendChild(el('span', 'git-file-dir', dir));
        row.title = file.origPath ? `${file.origPath} → ${file.path}` : file.path;
        row.append(badgeEl, nameWrap);
        row.addEventListener('click', () => openWorkingFileDiff(g.key, file));
        body.appendChild(row);
      }
    }

    if (st.truncated) {
      body.appendChild(el('div', 'git-truncated-note', t('변경 파일이 많아 일부만 표시했습니다.')));
    }
    dom.changesSection.appendChild(body);
    highlightSelectedRow();
  }

  function buildGraphSvg(rowLayout, globalMaxLanes) {
    const visibleLanes = Math.min(Math.max(globalMaxLanes, rowLayout.lanesCount, 1), MAX_VISIBLE_LANES);
    const width = visibleLanes * LANE_WIDTH + 8;
    const midY = ROW_HEIGHT / 2;
    const xOf = (lane) => 6 + Math.min(lane, MAX_VISIBLE_LANES - 1) * LANE_WIDTH + LANE_WIDTH / 2;

    const svg = svgEl('svg', {
      class: 'git-graph-svg',
      width,
      height: ROW_HEIGHT,
      viewBox: `0 0 ${width} ${ROW_HEIGHT}`,
      'aria-hidden': 'true'
    });

    // 통과 세로선
    for (const pt of rowLayout.passThrough) {
      const x = xOf(pt.lane);
      svg.appendChild(svgEl('line', {
        x1: x, y1: 0, x2: x, y2: ROW_HEIGHT,
        stroke: laneColor(pt.colorIndex),
        'stroke-width': 2,
        'stroke-linecap': 'round'
      }));
    }

    // 위에서 들어오는 선
    for (const e of rowLayout.inEdges) {
      const x1 = xOf(e.fromLane);
      const x2 = xOf(e.toLane);
      const color = laneColor(e.colorIndex);
      if (x1 === x2) {
        svg.appendChild(svgEl('line', {
          x1, y1: 0, x2, y2: midY,
          stroke: color, 'stroke-width': 2
        }));
      } else {
        svg.appendChild(svgEl('path', {
          d: `M ${x1} 0 C ${x1} ${midY * 0.6}, ${x2} ${midY * 0.4}, ${x2} ${midY}`,
          fill: 'none', stroke: color, 'stroke-width': 2
        }));
      }
    }

    // 아래로 나가는 선
    for (const e of rowLayout.outEdges) {
      const x1 = xOf(e.fromLane);
      const x2 = xOf(e.toLane);
      const color = laneColor(e.colorIndex);
      if (x1 === x2) {
        svg.appendChild(svgEl('line', {
          x1, y1: midY, x2, y2: ROW_HEIGHT,
          stroke: color, 'stroke-width': 2
        }));
      } else {
        svg.appendChild(svgEl('path', {
          d: `M ${x1} ${midY} C ${x1} ${midY + (ROW_HEIGHT - midY) * 0.6}, ${x2} ${midY + (ROW_HEIGHT - midY) * 0.4}, ${x2} ${ROW_HEIGHT}`,
          fill: 'none', stroke: color, 'stroke-width': 2
        }));
      }
    }

    // 커밋 노드
    const cx = xOf(rowLayout.lane);
    const nodeColor = laneColor(rowLayout.colorIndex);
    if (rowLayout.isMerge) {
      svg.appendChild(svgEl('circle', {
        cx, cy: midY, r: 4.5,
        fill: 'var(--bg-secondary)',
        stroke: nodeColor,
        'stroke-width': 2.2
      }));
    } else {
      svg.appendChild(svgEl('circle', {
        cx, cy: midY, r: 3.8,
        fill: nodeColor,
        stroke: 'var(--bg-secondary)',
        'stroke-width': 1.5
      }));
    }

    return svg;
  }

  function appendRefBadges(container, refs) {
    if (!Array.isArray(refs) || refs.length === 0) return;
    for (const r of refs) {
      const cls = r.current ? 'git-ref-badge ref-head'
        : r.type === 'tag' ? 'git-ref-badge ref-tag'
        : r.type === 'remote' ? 'git-ref-badge ref-remote'
        : 'git-ref-badge ref-branch';
      container.appendChild(el('span', cls, r.name));
    }
  }

  function renderCommitsList() {
    renderSearchAiRow();
    if (!dom) return;
    dom.commitsList.replaceChildren();
    dom.commitsCount.textContent = state.commits.length > 0
      ? `${state.commits.length}${state.hasMore ? '+' : ''}`
      : '';

    if (state.loadingList && state.commits.length === 0) {
      dom.commitsList.appendChild(el('div', 'git-empty-state', t('Git 히스토리를 불러오는 중...')));
      dom.loadMoreBtn.classList.add('hidden');
      return;
    }

    if (state.commits.length === 0) {
      if (state.searchQuery) {
        const box = el('div', 'git-empty-state git-search-empty');
        box.appendChild(el('div', 'git-search-empty-msg', t('글자가 일치하는 커밋이 없습니다')));
        const card = el('button', 'git-search-ai-card');
        card.type = 'button';
        card.appendChild(el('span', 'git-search-ai-label', t('✨ AI에게 찾기')));
        card.appendChild(el('kbd', 'git-search-ai-hint', 'Enter ↵'));
        card.addEventListener('click', () => askAiForSearch());
        box.appendChild(card);
        const scope = state.allBranches ? t('전체') : (state.selectedBranch || state.branch || t('전체'));
        box.appendChild(el('div', 'git-search-empty-note', t('범위: {scope} · 초안만 채움(자동 전송 안 함)', { scope })));
        dom.commitsList.appendChild(box);
        dom.loadMoreBtn.classList.add('hidden');
        return;
      }
      const emptyMsg = state.isEmpty ? t('아직 커밋이 없습니다.') : t('표시할 커밋이 없습니다.');
      dom.commitsList.appendChild(el('div', 'git-empty-state', emptyMsg));
      dom.loadMoreBtn.classList.add('hidden');
      return;
    }

    const graph = lib ? lib.computeCommitGraph(state.commits) : { rows: [], maxLanes: 1 };
    const lang = deps.getLang();
    const nowMs = Date.now();
    const frag = document.createDocumentFragment();

    state.commits.forEach((c, idx) => {
      const row = el('button', 'git-commit-row');
      row.type = 'button';
      row.setAttribute('role', 'listitem');
      row.dataset.hash = c.hash;

      const graphCell = el('div', 'git-commit-graph');
      if (graph.rows[idx]) {
        graphCell.appendChild(buildGraphSvg(graph.rows[idx], graph.maxLanes));
      }

      const info = el('div', 'git-commit-info');
      const top = el('div', 'git-commit-top');
      appendRefBadges(top, c.refs);
      const subjectEl = el('span', 'git-commit-subject', c.subject || t('(커밋 메시지 없음)'));
      top.appendChild(subjectEl);

      const meta = el('div', 'git-commit-meta');
      meta.appendChild(el('span', 'git-commit-hash', c.shortHash));
      if (c.author) meta.appendChild(el('span', 'git-commit-author', c.author));
      if (c.timestamp) {
        const rel = lib ? lib.formatRelativeTime(c.timestamp, nowMs, lang) : '';
        if (rel) meta.appendChild(el('span', 'git-commit-time', rel));
      }

      info.append(top, meta);
      row.append(graphCell, info);
      row.title = `${c.shortHash} — ${c.subject}\n${c.author}`;
      row.addEventListener('click', () => openCommitDetail(c.hash));
      frag.appendChild(row);
    });

    dom.commitsList.appendChild(frag);
    dom.loadMoreBtn.classList.toggle('hidden', !state.hasMore);
    dom.loadMoreBtn.disabled = state.loadingMore;
    dom.loadMoreBtn.textContent = state.loadingMore ? t('불러오는 중...') : t('더 보기');
    highlightSelectedRow();
  }

  function renderDiffContent(container, diffEntry) {
    container.replaceChildren();
    if (!diffEntry || diffEntry.loading) {
      container.appendChild(el('div', 'git-empty-state', t('Diff를 불러오는 중...')));
      return;
    }
    if (diffEntry.error) {
      container.appendChild(el('div', 'git-error-msg', t(diffEntry.error)));
      return;
    }
    if (diffEntry.binary) {
      container.appendChild(el('div', 'git-empty-state', t('바이너리 파일은 Diff를 표시할 수 없습니다.')));
      return;
    }
    const parsed = lib ? lib.parseUnifiedDiff(diffEntry.diff || '') : { hunks: [] };
    if (parsed.hunks.length === 0) {
      container.appendChild(el('div', 'git-empty-state', t('표시할 변경 내용이 없습니다.')));
      return;
    }

    const table = el('div', 'git-diff-view');
    for (const hunk of parsed.hunks) {
      table.appendChild(el('div', 'git-diff-hunk', hunk.header));
      for (const line of hunk.lines) {
        const row = el('div', `git-diff-line diff-${line.type}`);
        row.appendChild(el('span', 'git-diff-ln', line.oldLine ?? ''));
        row.appendChild(el('span', 'git-diff-ln', line.newLine ?? ''));
        const marker = line.type === 'add' ? '+' : line.type === 'del' ? '-' : (line.type === 'meta' ? '' : ' ');
        row.appendChild(el('span', 'git-diff-sign', marker));
        row.appendChild(el('span', 'git-diff-code', line.text));
        table.appendChild(row);
      }
    }
    container.appendChild(table);
    if (diffEntry.truncated) {
      container.appendChild(el('div', 'git-truncated-note', t('Diff가 커서 일부만 표시했습니다.')));
    }
  }

  async function fetchDiff(cacheKey, params) {
    if (state.diffCache.has(cacheKey) && !state.diffCache.get(cacheKey).loading) {
      return state.diffCache.get(cacheKey);
    }
    state.diffCache.set(cacheKey, { loading: true });
    const res = await deps.sendMessage('git-diff', {
      sessionId: deps.getSessionId(),
      directory: state.directory,
      ...params
    });
    const entry = res?.status === 'success'
      ? { diff: res.diff || '', binary: !!res.binary, truncated: !!res.truncated }
      : { error: res?.error || 'Diff를 불러오지 못했습니다.' };
    state.diffCache.set(cacheKey, entry);
    return entry;
  }

  function renderCommitDetailPane() {
    if (!dom) return;
    dom.detailPane.replaceChildren();
    setDetailVisible(true);

    const topBar = el('div', 'git-detail-topbar');
    const backBtn = el('button', 'git-back-btn', t('← 목록'));
    backBtn.type = 'button';
    backBtn.addEventListener('click', () => clearDetail());
    topBar.appendChild(backBtn);

    if (state.detailData?.commit) {
      const askBtn = el('button', 'git-ask-btn', t('💬 질문하기'));
      askBtn.type = 'button';
      askBtn.title = t('이 커밋에 대한 질문을 채팅 입력창에 채웁니다');
      askBtn.addEventListener('click', () => {
        const draft = lib ? lib.buildCommitQuestionDraft(state.detailData.commit, deps.getLang()) : '';
        close();
        deps.openChatWithDraft(draft);
      });
      topBar.appendChild(askBtn);
    }
    dom.detailPane.appendChild(topBar);

    if (state.detailLoading) {
      dom.detailPane.appendChild(el('div', 'git-empty-state', t('커밋 상세를 불러오는 중...')));
      return;
    }

    if (!state.detailData || state.detailData.error) {
      dom.detailPane.appendChild(el('div', 'git-error-msg', t(state.detailData?.error || '커밋 정보를 불러오지 못했습니다.')));
      return;
    }

    const { commit, files, filesTruncated } = state.detailData;
    const scrollWrap = el('div', 'git-detail-scroll');

    const card = el('div', 'git-detail-card');
    if (commit.refs?.length) {
      const refsRow = el('div', 'git-detail-refs');
      appendRefBadges(refsRow, commit.refs);
      card.appendChild(refsRow);
    }
    card.appendChild(el('div', 'git-detail-subject', commit.subject || t('(커밋 메시지 없음)')));
    if (commit.body) {
      card.appendChild(el('pre', 'git-detail-body', commit.body));
    }

    const metaGrid = el('div', 'git-detail-meta');
    const hashRow = el('div', 'git-detail-meta-row');
    hashRow.appendChild(el('span', 'git-detail-meta-label', t('커밋')));
    const hashBtn = el('button', 'git-hash-copy-btn', commit.hash);
    hashBtn.type = 'button';
    hashBtn.title = t('해시 복사');
    hashBtn.addEventListener('click', () => {
      navigator.clipboard?.writeText(commit.hash).then(
        () => deps.toast(t('커밋 해시를 복사했습니다.')),
        () => {}
      );
    });
    hashRow.appendChild(hashBtn);
    metaGrid.appendChild(hashRow);

    const authorRow = el('div', 'git-detail-meta-row');
    authorRow.appendChild(el('span', 'git-detail-meta-label', t('작성자')));
    authorRow.appendChild(el('span', 'git-detail-meta-val', commit.email ? `${commit.author} <${commit.email}>` : commit.author));
    metaGrid.appendChild(authorRow);

    if (commit.timestamp) {
      const dateRow = el('div', 'git-detail-meta-row');
      dateRow.appendChild(el('span', 'git-detail-meta-label', t('일시')));
      dateRow.appendChild(el('span', 'git-detail-meta-val', new Date(commit.timestamp * 1000).toLocaleString()));
      metaGrid.appendChild(dateRow);
    }

    if (commit.parents?.length) {
      const parentRow = el('div', 'git-detail-meta-row');
      parentRow.appendChild(el('span', 'git-detail-meta-label', t('부모')));
      const parentsWrap = el('span', 'git-detail-parents');
      for (const ph of commit.parents) {
        const pb = el('button', 'git-parent-link', ph.slice(0, 7));
        pb.type = 'button';
        pb.title = ph;
        pb.addEventListener('click', () => openCommitDetail(ph));
        parentsWrap.appendChild(pb);
      }
      parentRow.appendChild(parentsWrap);
      metaGrid.appendChild(parentRow);
    }

    card.appendChild(metaGrid);
    scrollWrap.appendChild(card);

    // 변경 파일 목록
    const filesHeader = el('div', 'git-section-header git-detail-files-header');
    filesHeader.appendChild(el('span', 'git-section-title', t('변경된 파일')));
    filesHeader.appendChild(el('span', 'git-section-count', String(files.length)));
    scrollWrap.appendChild(filesHeader);

    const filesList = el('div', 'git-detail-files');
    if (files.length === 0) {
      filesList.appendChild(el('div', 'git-empty-state', t('변경된 파일이 없습니다.')));
    } else {
      for (const f of files) {
        const diffKey = `commit:${commit.hash}:${f.path}`;
        const isExpanded = state.expandedDiffKey === diffKey;

        const itemWrap = el('div', 'git-detail-file-item');
        const row = el('button', 'git-file-row' + (isExpanded ? ' expanded' : ''));
        row.type = 'button';
        row.setAttribute('aria-expanded', String(isExpanded));

        const badgeEl = el('span', `git-status-badge ${statusBadgeClass(f.status)}`, statusBadgeLabel(f.status));
        const { name, dir } = splitFilePath(f.path);
        const nameWrap = el('span', 'git-file-name-wrap');
        nameWrap.appendChild(el('span', 'git-file-name', name));
        if (dir) nameWrap.appendChild(el('span', 'git-file-dir', dir));
        row.title = f.origPath ? `${f.origPath} → ${f.path}` : f.path;

        const statsWrap = el('span', 'git-file-stats');
        if (f.binary) {
          statsWrap.appendChild(el('span', 'git-stat-bin', 'BIN'));
        } else {
          if (f.additions > 0) statsWrap.appendChild(el('span', 'git-stat-add', `+${f.additions}`));
          if (f.deletions > 0) statsWrap.appendChild(el('span', 'git-stat-del', `-${f.deletions}`));
        }

        row.append(badgeEl, nameWrap, statsWrap);
        const diffBox = el('div', 'git-inline-diff' + (isExpanded ? '' : ' hidden'));

        row.addEventListener('click', async () => {
          if (state.expandedDiffKey === diffKey) {
            state.expandedDiffKey = null;
            renderCommitDetailPane();
            return;
          }
          state.expandedDiffKey = diffKey;
          renderCommitDetailPane();
          const entry = await fetchDiff(diffKey, {
            mode: 'commit',
            hash: commit.hash,
            filePath: f.path,
            origPath: f.origPath
          });
          if (state.selectedItem?.type === 'commit' && state.selectedItem.hash === commit.hash && state.expandedDiffKey === diffKey) {
            renderCommitDetailPane();
          }
        });

        itemWrap.appendChild(row);
        if (isExpanded) {
          renderDiffContent(diffBox, state.diffCache.get(diffKey));
        }
        itemWrap.appendChild(diffBox);
        filesList.appendChild(itemWrap);
      }
    }

    if (filesTruncated) {
      filesList.appendChild(el('div', 'git-truncated-note', t('변경 파일이 많아 일부만 표시했습니다.')));
    }

    scrollWrap.appendChild(filesList);
    dom.detailPane.appendChild(scrollWrap);
  }

  async function openCommitDetail(hash, { restoreExpandedDiffKey = null } = {}) {
    const seq = ++detailSeq;
    state.selectedItem = { type: 'commit', hash };
    state.detailLoading = true;
    state.detailData = null;
    state.expandedDiffKey = null;
    highlightSelectedRow();
    renderCommitDetailPane();

    const res = await deps.sendMessage('git-commit-detail', {
      sessionId: deps.getSessionId(),
      directory: state.directory,
      hash
    });
    if (seq !== detailSeq) return;
    state.detailLoading = false;
    state.detailData = res?.status === 'success'
      ? { commit: res.commit, files: res.files || [], filesTruncated: !!res.filesTruncated }
      : { error: res?.error || '커밋 정보를 불러오지 못했습니다.' };

    let diffFileToLoad = null;
    if (restoreExpandedDiffKey && state.detailData?.commit && Array.isArray(state.detailData.files)) {
      const matched = state.detailData.files.find((f) => `commit:${state.detailData.commit.hash}:${f.path}` === restoreExpandedDiffKey);
      if (matched) {
        state.expandedDiffKey = restoreExpandedDiffKey;
        diffFileToLoad = matched;
      }
    }
    renderCommitDetailPane();

    if (diffFileToLoad) {
      await fetchDiff(restoreExpandedDiffKey, {
        mode: 'commit',
        hash: state.detailData.commit.hash,
        filePath: diffFileToLoad.path,
        origPath: diffFileToLoad.origPath
      });
      if (seq === detailSeq && state.selectedItem?.type === 'commit' && state.selectedItem.hash === hash && state.expandedDiffKey === restoreExpandedDiffKey) {
        renderCommitDetailPane();
      }
    }
  }

  function renderWorkingDetailPane(mode, file, diffEntry) {
    if (!dom) return;
    setDetailVisible(true);
    dom.detailPane.replaceChildren();

    const topBar = el('div', 'git-detail-topbar');
    const backBtn = el('button', 'git-back-btn', t('← 목록'));
    backBtn.type = 'button';
    backBtn.addEventListener('click', () => clearDetail());

    const reviewBtn = el('button', 'git-ask-btn', t('💬 AI 리뷰 요청'));
    reviewBtn.type = 'button';
    reviewBtn.addEventListener('click', () => {
      const lang = deps.getLang();
      const draft = lang === 'en'
        ? `Please review the current uncommitted changes in \`${file.path}\`.`
        : `현재 커밋되지 않은 \`${file.path}\` 파일의 변경사항을 리뷰해줘.`;
      close();
      deps.openChatWithDraft(draft);
    });

    topBar.append(backBtn, reviewBtn);
    dom.detailPane.appendChild(topBar);

    const scrollWrap = el('div', 'git-detail-scroll');
    const head = el('div', 'git-working-diff-head');
    const modeLabel = mode === 'staged' ? t('스테이지됨') : mode === 'untracked' ? t('추적 안 됨') : t('수정됨');
    head.appendChild(el('span', `git-status-badge ${statusBadgeClass(file.status)}`, statusBadgeLabel(file.status)));
    head.appendChild(el('span', 'git-working-diff-path', file.origPath ? `${file.origPath} → ${file.path}` : file.path));
    head.appendChild(el('span', 'git-working-diff-mode', modeLabel));
    scrollWrap.appendChild(head);

    const diffContainer = el('div', 'git-working-diff-body');
    renderDiffContent(diffContainer, diffEntry);
    scrollWrap.appendChild(diffContainer);
    dom.detailPane.appendChild(scrollWrap);
  }

  async function openWorkingFileDiff(mode, file) {
    const seq = ++detailSeq;
    state.selectedItem = { type: 'working', mode, filePath: file.path, origPath: file.origPath, status: file.status };
    state.detailData = null;
    state.detailLoading = false;
    state.workingDiffEntry = { loading: true };
    highlightSelectedRow();

    const cacheKey = `work:${mode}:${file.path}:${Date.now()}`;
    renderWorkingDetailPane(mode, file, state.workingDiffEntry);
    const entry = await fetchDiff(cacheKey, { mode, filePath: file.path, origPath: file.origPath });
    if (seq !== detailSeq) return;
    state.workingDiffEntry = entry;
    renderWorkingDetailPane(mode, file, entry);
  }

  async function loadStatus() {
    const res = await deps.sendMessage('git-status', {
      sessionId: deps.getSessionId(),
      directory: state.directory
    });
    if (res?.status === 'success') {
      state.statusData = res;
      if (res.branch) state.branch = res.branch;
      state.detached = !!res.detached;
      updateBranchChip();
    } else {
      state.statusData = null;
    }
    renderChangesSection();
  }

  function renderSearchAiRow() {
    if (!dom?.searchAiRow) return;
    const q = dom.searchInput.value.trim();
    // 결과 0건이면 목록 가운데 카드가 버튼 역할을 하므로 고정 줄은 카운트만 보여 준다(버튼은 항상 유지).
    dom.searchAiRow.classList.toggle('hidden', !q);
    if (!q) return;
    const settled = !searchPending && !state.loadingList && state.searchedQuery === q;
    let text = t('검색 중...');
    if (settled) {
      const n = state.commits.length;
      text = state.hasMore ? t('글자 일치 {n}건+', { n }) : t('글자 일치 {n}건', { n });
    }
    dom.searchCount.textContent = text;
  }

  async function askAiForSearch() {
    const q = dom?.searchInput.value.trim();
    if (!q) return;
    await ready;
    if (!lib) return;
    const hashes = state.searchedQuery === q ? state.commits.map((c) => c.shortHash || c.hash) : [];
    const scope = state.allBranches ? '' : (state.selectedBranch || state.branch || '');
    const draft = lib.buildHistorySearchDraft({ query: q, scope, hashes, lang: deps.getLang() });
    close();
    deps.openChatWithDraft(draft);
  }

  async function loadHistory({ reset = true } = {}) {
    await ready;
    const seq = ++loadSeq;
    const requestedQuery = state.searchQuery;
    if (reset) {
      searchPending = false;
      state.loadingList = true;
      state.commits = [];
      state.hasMore = false;
      state.isEmpty = false;
      renderCommitsList();
    } else {
      state.loadingMore = true;
      renderCommitsList();
    }

    const res = await deps.sendMessage('git-log', {
      sessionId: deps.getSessionId(),
      directory: state.directory,
      limit: PAGE_SIZE,
      skip: reset ? 0 : state.commits.length,
      all: state.allBranches,
      branch: state.allBranches ? '' : state.selectedBranch,
      query: state.searchQuery,
      includeBranches: reset
    });
    if (seq !== loadSeq) return;

    state.loadingList = false;
    state.loadingMore = false;

    if (res?.status !== 'success') {
      renderErrorBox(res);
      renderCommitsList();
      return;
    }

    renderErrorBox(null);
    if (Array.isArray(res.branches)) {
      state.branches = res.branches;
      if (!state.selectedBranch) {
        const cur = res.branches.find((b) => b.current);
        if (cur) state.branch = cur.name;
      }
      updateToolbarState();
    }
    state.isEmpty = !!res.isEmpty;
    state.hasMore = !!res.hasMore;
    if (reset) state.searchedQuery = requestedQuery;
    state.commits = reset ? (res.commits || []) : [...state.commits, ...(res.commits || [])];
    renderCommitsList();
  }

  async function refreshAll() {
    if (!state.isGit) return;
    state.diffCache.clear();
    if (state.checkError) {
      await checkWorkspace({ sessionId: deps.getSessionId(), directory: state.directory, force: true });
      if (state.checkError) {
        renderErrorBox(state.checkError);
        return;
      }
    }
    updateToolbarState();
    await Promise.all([loadStatus(), loadHistory({ reset: true })]);
  }

  function open() {
    if (!dom || !state.isGit || state.active) return;
    closeGuidePopover();
    deps.beforeToggle();
    state.savedChatScrollTop = deps.saveScrollTop();
    state.active = true;
    state.chatActivity = null;
    dom.appContainer.classList.add('git-mode-active');
    dom.view.classList.remove('hidden');
    updateToggleButton();
    if (state.checkError) {
      renderErrorBox(state.checkError);
      dom.changesSection.classList.add('hidden');
      dom.commitsList.replaceChildren();
    } else {
      refreshAll();
    }
  }

  function close() {
    pendingRestore = null;
    hydratedDirectory = null;
    closeGuidePopover();
    if (!dom || !state.active) return;
    state.active = false;
    state.chatActivity = null;
    dom.appContainer.classList.remove('git-mode-active');
    dom.view.classList.add('hidden');
    updateToggleButton();
    deps.restoreScrollTop(state.savedChatScrollTop);
  }

  function toggle() {
    if (state.active) {
      close();
    } else if (state.isGit) {
      open();
    } else if (guidePopoverOpen) {
      closeGuidePopover();
    } else {
      openGuidePopover();
    }
  }

  function openOrGuide() {
    if (state.unsupported) {
      deps.toast(t('Native Host를 최신 버전으로 업데이트하면 Git 히스토리를 볼 수 있습니다.'));
      return;
    }
    if (state.isGit) {
      open();
    } else {
      openGuidePopover();
    }
  }

  /**
   * 현재 Git 화면 상태 스냅샷을 반환한다(채팅 화면이면 null).
   * 분리·복귀·전환 시 viewDraft에 함께 실어 원래 보던 Git 화면을 그대로 복원하는 데 쓴다.
   */
  function captureViewState() {
    if (!state.active) return null;
    return {
      active: true,
      selectedBranch: state.selectedBranch || '',
      allBranches: Boolean(state.allBranches),
      searchQuery: state.searchQuery || '',
      changesCollapsed: Boolean(state.changesCollapsed),
      selectedItem: state.selectedItem ? { ...state.selectedItem } : null,
      expandedDiffKey: state.expandedDiffKey || null,
    };
  }

  /**
   * 이미 메모리에 불러와 둔 Git 화면 데이터 전체 스냅샷(창 분리·복귀·전환 시 재조회 생략용).
   * diffCache는 메모리 보호를 위해 최대 30개·2MB까지만 담는다.
   */
  function captureDataSnapshot() {
    if (!state.active || !state.isGit || state.loadingList) return null;
    const diffEntries = [];
    let totalBytes = 0;
    const MAX_DIFF_ENTRIES = 30;
    const MAX_DIFF_BYTES = 2 * 1024 * 1024;
    for (const [key, val] of state.diffCache) {
      if (!val || val.loading) continue;
      if (diffEntries.length >= MAX_DIFF_ENTRIES) break;
      const size = typeof val.diff === 'string' ? val.diff.length : 0;
      if (totalBytes + size > MAX_DIFF_BYTES) continue;
      totalBytes += size;
      diffEntries.push([key, { ...val }]);
    }
    return {
      active: true,
      isGit: true,
      directory: state.directory,
      root: state.root,
      branch: state.branch,
      detached: state.detached,
      branches: Array.isArray(state.branches) ? state.branches.map((b) => ({ ...b })) : [],
      selectedBranch: state.selectedBranch || '',
      allBranches: Boolean(state.allBranches),
      searchQuery: state.searchQuery || '',
      checkError: state.checkError ? { ...state.checkError } : null,
      statusData: state.statusData || null,
      changesCollapsed: Boolean(state.changesCollapsed),
      commits: Array.isArray(state.commits) ? state.commits.slice() : [],
      hasMore: Boolean(state.hasMore),
      isEmpty: Boolean(state.isEmpty),
      selectedItem: state.selectedItem ? { ...state.selectedItem } : null,
      detailData: (!state.detailLoading && state.detailData) ? state.detailData : null,
      workingDiffEntry: (state.workingDiffEntry && !state.workingDiffEntry.loading) ? { ...state.workingDiffEntry } : null,
      expandedDiffKey: state.expandedDiffKey || null,
      diffCache: diffEntries,
    };
  }

  /**
   * 이전 창에서 넘겨받은 Git 데이터 스냅샷으로 git 재조회 없이 즉시 화면을 복원한다.
   */
  async function restoreFromSnapshot(snapshot) {
    if (!dom || !snapshot || snapshot.active !== true || !snapshot.isGit) return false;
    pendingRestore = null;
    hydratedDirectory = snapshot.directory || snapshot.root || '';
    deps.beforeToggle();

    state.isGit = true;
    state.directory = snapshot.directory || '';
    state.root = snapshot.root || '';
    state.branch = snapshot.branch || '';
    state.detached = Boolean(snapshot.detached);
    state.branches = Array.isArray(snapshot.branches) ? snapshot.branches.slice() : [];
    state.selectedBranch = typeof snapshot.selectedBranch === 'string' ? snapshot.selectedBranch : '';
    state.allBranches = Boolean(snapshot.allBranches);
    state.searchQuery = typeof snapshot.searchQuery === 'string' ? snapshot.searchQuery : '';
    state.checkError = snapshot.checkError || null;
    state.statusData = snapshot.statusData || null;
    state.changesCollapsed = Boolean(snapshot.changesCollapsed);
    state.commits = Array.isArray(snapshot.commits) ? snapshot.commits.slice() : [];
    state.hasMore = Boolean(snapshot.hasMore);
    state.isEmpty = Boolean(snapshot.isEmpty);
    state.loadingList = false;
    state.loadingMore = false;
    state.selectedItem = snapshot.selectedItem ? { ...snapshot.selectedItem } : null;
    state.detailData = snapshot.detailData || null;
    state.detailLoading = false;
    state.workingDiffEntry = snapshot.workingDiffEntry || null;
    state.expandedDiffKey = snapshot.expandedDiffKey || null;
    state.diffCache = new Map(Array.isArray(snapshot.diffCache) ? snapshot.diffCache : []);

    if (dom.searchInput) dom.searchInput.value = state.searchQuery;
    if (!state.active) {
      state.savedChatScrollTop = deps.saveScrollTop();
      state.active = true;
      state.chatActivity = null;
      dom.appContainer.classList.add('git-mode-active');
      dom.view.classList.remove('hidden');
    }
    updateToggleButton();
    updateToolbarState();

    // lib/git-graph.mjs 로드 완료를 기다린 뒤(보통 1~2ms) 그래프·변경사항·상세를 git 호출 없이 즉시 렌더
    await ready;
    if (!state.active) return true; // 그 사이 사용자가 Chat으로 전환함

    if (state.checkError) {
      renderErrorBox(state.checkError);
      dom.changesSection.classList.add('hidden');
      dom.commitsList.replaceChildren();
      return true;
    }

    renderErrorBox(null);
    renderChangesSection();
    renderCommitsList();

    const item = state.selectedItem;
    if (item?.type === 'commit' && item.hash) {
      if (state.detailData) {
        renderCommitDetailPane();
        // 펼쳐둔 파일 Diff가 캐시 상한으로 빠졌을 때만 단건 보충 조회
        if (state.expandedDiffKey && !state.diffCache.has(state.expandedDiffKey) && state.detailData?.commit) {
          const matched = (state.detailData.files || []).find(
            (f) => `commit:${state.detailData.commit.hash}:${f.path}` === state.expandedDiffKey
          );
          if (matched) {
            const key = state.expandedDiffKey;
            await fetchDiff(key, {
              mode: 'commit',
              hash: state.detailData.commit.hash,
              filePath: matched.path,
              origPath: matched.origPath
            });
            if (state.active && state.selectedItem?.type === 'commit' && state.selectedItem.hash === item.hash && state.expandedDiffKey === key) {
              renderCommitDetailPane();
            }
          }
        }
      } else {
        openCommitDetail(item.hash, { restoreExpandedDiffKey: state.expandedDiffKey });
      }
    } else if (item?.type === 'working' && item.filePath) {
      const fileObj = { path: item.filePath, origPath: item.origPath, status: item.status || 'M' };
      if (state.workingDiffEntry) {
        renderWorkingDetailPane(item.mode, fileObj, state.workingDiffEntry);
      } else {
        openWorkingFileDiff(item.mode, fileObj);
      }
    } else {
      setDetailVisible(false);
    }
    return true;
  }

  function applyPendingRestoreNow(snapshot) {
    if (!dom || !snapshot || !state.isGit) return;
    deps.beforeToggle();
    state.selectedBranch = typeof snapshot.selectedBranch === 'string' ? snapshot.selectedBranch : '';
    state.allBranches = Boolean(snapshot.allBranches);
    state.searchQuery = typeof snapshot.searchQuery === 'string' ? snapshot.searchQuery : '';
    state.changesCollapsed = Boolean(snapshot.changesCollapsed);
    if (dom.searchInput) dom.searchInput.value = state.searchQuery;

    if (!state.active) {
      state.savedChatScrollTop = deps.saveScrollTop();
      state.active = true;
      state.chatActivity = null;
      dom.appContainer.classList.add('git-mode-active');
      dom.view.classList.remove('hidden');
    }
    updateToggleButton();
    updateToolbarState();

    if (state.checkError) {
      renderErrorBox(state.checkError);
      dom.changesSection.classList.add('hidden');
      dom.commitsList.replaceChildren();
      return;
    }

    refreshAll();
    const item = snapshot.selectedItem;
    if (item?.type === 'commit' && item.hash) {
      openCommitDetail(item.hash, { restoreExpandedDiffKey: snapshot.expandedDiffKey || null });
    } else if (item?.type === 'working' && item.filePath) {
      openWorkingFileDiff(item.mode, {
        path: item.filePath,
        origPath: item.origPath,
        status: item.status || 'M'
      });
    }
  }

  /**
   * 분리·복귀 직후 Git 화면을 복원하도록 예약한다.
   * 채팅 화면 깜빡임을 막기 위해 Git 컨테이너를 먼저 표시하고, 세션의 git-check가 끝나면 데이터를 채운다.
   */
  function scheduleRestore(snapshot) {
    if (!snapshot || snapshot.active !== true) return;
    pendingRestore = snapshot;
    state.selectedBranch = typeof snapshot.selectedBranch === 'string' ? snapshot.selectedBranch : '';
    state.allBranches = Boolean(snapshot.allBranches);
    state.searchQuery = typeof snapshot.searchQuery === 'string' ? snapshot.searchQuery : '';
    state.changesCollapsed = Boolean(snapshot.changesCollapsed);
    if (dom?.searchInput) dom.searchInput.value = state.searchQuery;

    if (state.isGit) {
      const snap = pendingRestore;
      pendingRestore = null;
      applyPendingRestoreNow(snap);
      return;
    }
    if (dom && !state.active) {
      state.active = true;
      state.chatActivity = null;
      dom.appContainer.classList.add('git-mode-active');
      dom.view.classList.remove('hidden');
      updateToggleButton();
      updateToolbarState();
    }
  }

  /**
   * 현재 작업 폴더가 Git 저장소인지 확인하고 상단 Git 버튼과 상태를 갱신한다.
   * fromSession: 세션 폴더가 확정된 뒤의 호출인지 여부(임시 기본 폴더 조회 단계에서는 pendingRestore를 소비하지 않는다).
   */
  async function checkWorkspace({ sessionId = null, directory = '', force = false, fromSession = false } = {}) {
    // 방금 핸드오프 스냅샷으로 복원한 직후의 초기화 흐름에서는 같은 저장소라면 git-check 자체를 생략한다.
    if (!force && hydratedDirectory !== null) {
      if (!fromSession) return;
      const expected = hydratedDirectory;
      hydratedDirectory = null;
      const targetDir = directory || deps.getWorkingDir() || '';
      if (!targetDir || sameGitDir(targetDir, expected) || sameGitDir(targetDir, state.root)) {
        return;
      }
    }

    const seq = ++checkSeq;
    const prevDir = state.directory;
    const res = await deps.sendMessage('git-check', {
      sessionId: sessionId || deps.getSessionId(),
      directory: directory || deps.getWorkingDir()
    });
    if (seq !== checkSeq) return;

    // 세션 폴더 확정 전의 임시 조회에서는 pendingRestore를 조기 소비하거나 Git 화면을 닫지 않는다.
    if (pendingRestore && !fromSession) return;

    const isGit = !!res?.isGit;
    const resolvedDir = res?.directory || directory || '';
    state.unsupported = res?.unsupported === true;
    state.isGit = isGit;
    state.directory = resolvedDir;
    state.root = res?.root || '';
    state.branch = res?.branch || '';
    state.detached = !!res?.detached;
    state.checkError = res?.errorCode === 'safe-directory'
      ? { errorCode: res.errorCode, error: res.error, safeDirectoryHint: res.safeDirectoryHint }
      : null;

    if (!isGit) {
      pendingRestore = null;
      state.branches = [];
      state.selectedBranch = '';
      state.commits = [];
      state.statusData = null;
      clearDetail();
      if (state.active) close();
      updateToggleButton();
      return;
    }

    if (pendingRestore) {
      const snap = pendingRestore;
      pendingRestore = null;
      state.diffCache.clear();
      clearDetail();
      applyPendingRestoreNow(snap);
      return;
    }

    const dirChanged = prevDir && resolvedDir && prevDir !== resolvedDir;
    if (dirChanged || force) {
      state.selectedBranch = '';
      state.allBranches = false;
      state.searchQuery = '';
      if (dom?.searchInput) dom.searchInput.value = '';
      state.diffCache.clear();
      clearDetail();
    }

    updateToggleButton();
    updateToolbarState();
    if (state.active && (dirChanged || force)) {
      if (state.checkError) {
        renderErrorBox(state.checkError);
        dom?.changesSection.classList.add('hidden');
        dom?.commitsList.replaceChildren();
      } else {
        refreshAll();
      }
    }
  }

  function notifyChatActivity(kind) {
    if (!state.active) return;
    // attention(권한/질문)이 complete보다 우선순위가 높다
    if (state.chatActivity === 'attention' && kind !== 'attention') return;
    state.chatActivity = kind;
    updateChatDot();
  }

  function handleEscape() {
    if (guidePopoverOpen) {
      closeGuidePopover();
      return true;
    }
    if (!state.active) return false;
    if (state.selectedItem) {
      clearDetail();
      return true;
    }
    close();
    return true;
  }

  function resetForDisconnected() {
    state.isGit = false;
    state.checkError = null;
    closeGuidePopover();
    clearDetail();
    if (state.active) close();
    updateToggleButton();
  }

  function refreshLanguage() {
    updateToggleButton();
    if (guidePopoverOpen) renderGuidePopover();
    if (!state.active) return;
    if (state.checkError) renderErrorBox(state.checkError);
    renderChangesSection();
    renderCommitsList();
    if (state.selectedItem?.type === 'commit') renderCommitDetailPane();
    else if (state.selectedItem?.type === 'working' && state.workingDiffEntry) {
      renderWorkingDetailPane(state.selectedItem.mode, {
        path: state.selectedItem.filePath,
        origPath: state.selectedItem.origPath,
        status: state.selectedItem.status || 'M'
      }, state.workingDiffEntry);
    }
  }

  function init(nextDeps) {
    deps = { ...deps, ...nextDeps };
    dom = bindDom();
    updateToggleButton();
  }

  global.GitUI = {
    init,
    checkWorkspace,
    open,
    openOrGuide,
    close,
    closeGuidePopover,
    toggle,
    isActive: () => state.active,
    isGuideOpen: () => guidePopoverOpen,
    captureViewState,
    captureDataSnapshot,
    restoreFromSnapshot,
    scheduleRestore,
    notifyChatActivity,
    handleEscape,
    resetForDisconnected,
    refreshLanguage,
    refreshAll,
  };
})(window);
