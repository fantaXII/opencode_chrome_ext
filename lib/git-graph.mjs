// Git 히스토리 뷰어용 순수 함수 모듈 (DOM 비의존, Node 테스트 및 사이드패널 공용).
// 커밋 그래프 레일 계산, unified diff 파싱, 상대 시간 포맷, 채팅 초안 생성을 담당한다.

export const GRAPH_COLOR_COUNT = 8;

/**
 * 토폴로지 정렬된 커밋 배열로부터 VS Code 스타일 브랜치 그래프 레이아웃을 계산한다.
 * @param {Array<{ hash: string, parents?: string[] }>} commits
 * @returns {{ rows: Array<object>, maxLanes: number }}
 */
export function computeCommitGraph(commits) {
  if (!Array.isArray(commits) || commits.length === 0) {
    return { rows: [], maxLanes: 1 };
  }

  /** @type {Array<{ hash: string, colorIndex: number } | null>} */
  const lanes = [];
  let nextColor = 0;
  let globalMaxLanes = 1;
  const rows = [];

  const allocLane = (hash, preferredColor = null) => {
    const colorIndex = preferredColor !== null ? preferredColor : (nextColor++ % GRAPH_COLOR_COUNT);
    const freeIdx = lanes.indexOf(null);
    if (freeIdx !== -1) {
      lanes[freeIdx] = { hash, colorIndex };
      return { lane: freeIdx, colorIndex };
    }
    lanes.push({ hash, colorIndex });
    return { lane: lanes.length - 1, colorIndex };
  };

  for (const commit of commits) {
    const hash = commit.hash;
    const parents = Array.isArray(commit.parents) ? commit.parents.filter(Boolean) : [];

    // 이 커밋을 기다리던 모든 레일을 찾는다.
    const matching = [];
    for (let i = 0; i < lanes.length; i++) {
      if (lanes[i] && lanes[i].hash === hash) matching.push(i);
    }

    const inEdges = [];
    const outEdges = [];
    const passThrough = [];

    let myLane;
    let myColor;
    if (matching.length > 0) {
      myLane = matching[0];
      myColor = lanes[myLane].colorIndex;
      // 주 레일은 위에서 곧장 내려오고, 나머지 중복 레일은 myLane으로 합류한다.
      inEdges.push({ fromLane: myLane, toLane: myLane, colorIndex: myColor });
      for (let k = 1; k < matching.length; k++) {
        const idx = matching[k];
        inEdges.push({ fromLane: idx, toLane: myLane, colorIndex: lanes[idx].colorIndex });
        lanes[idx] = null;
      }
    } else {
      const allocated = allocLane(hash);
      myLane = allocated.lane;
      myColor = allocated.colorIndex;
    }

    // 이 커밋과 무관하게 통과하는 활성 레일
    for (let i = 0; i < lanes.length; i++) {
      if (i !== myLane && lanes[i]) {
        passThrough.push({ lane: i, colorIndex: lanes[i].colorIndex });
      }
    }

    // 부모 커밋으로 나가는 선 연결
    if (parents.length === 0) {
      lanes[myLane] = null;
    } else {
      const firstParent = parents[0];
      const existingFirst = lanes.findIndex((s, i) => i !== myLane && s && s.hash === firstParent);
      if (existingFirst !== -1) {
        // 첫 번째 부모가 이미 다른 레일에 예약돼 있으면 그 레일로 합류하고 내 레일을 비운다.
        outEdges.push({ fromLane: myLane, toLane: existingFirst, colorIndex: myColor });
        lanes[myLane] = null;
      } else {
        lanes[myLane] = { hash: firstParent, colorIndex: myColor };
        outEdges.push({ fromLane: myLane, toLane: myLane, colorIndex: myColor });
      }

      // 머지 커밋의 추가 부모들
      for (let p = 1; p < parents.length; p++) {
        const parentHash = parents[p];
        const existingIdx = lanes.findIndex((s) => s && s.hash === parentHash);
        if (existingIdx !== -1) {
          outEdges.push({ fromLane: myLane, toLane: existingIdx, colorIndex: lanes[existingIdx].colorIndex });
        } else {
          const allocated = allocLane(parentHash);
          outEdges.push({ fromLane: myLane, toLane: allocated.lane, colorIndex: allocated.colorIndex });
        }
      }
    }

    // 이 행에서 실제로 그려지는 최대 레일 인덱스
    let rowMax = myLane;
    for (const pt of passThrough) if (pt.lane > rowMax) rowMax = pt.lane;
    for (const e of inEdges) {
      if (e.fromLane > rowMax) rowMax = e.fromLane;
      if (e.toLane > rowMax) rowMax = e.toLane;
    }
    for (const e of outEdges) {
      if (e.fromLane > rowMax) rowMax = e.fromLane;
      if (e.toLane > rowMax) rowMax = e.toLane;
    }
    const lanesCount = rowMax + 1;
    if (lanesCount > globalMaxLanes) globalMaxLanes = lanesCount;

    // 뒤쪽 빈 레일 정리
    while (lanes.length > 0 && lanes[lanes.length - 1] === null) {
      lanes.pop();
    }

    rows.push({
      hash,
      lane: myLane,
      colorIndex: myColor,
      lanesCount,
      passThrough,
      inEdges,
      outEdges,
      isMerge: parents.length > 1
    });
  }

  return { rows, maxLanes: globalMaxLanes };
}

/**
 * unified diff 텍스트를 hunk 및 줄 번호 정보로 파싱한다.
 * 신뢰할 수 없는 원문을 해석만 하며 HTML을 만들지 않는다.
 * @param {string} diffText
 * @returns {{ hunks: Array<{ header: string, lines: Array<{ type: string, oldLine: number|null, newLine: number|null, text: string }> }>, additions: number, deletions: number }}
 */
export function parseUnifiedDiff(diffText) {
  const result = { hunks: [], additions: 0, deletions: 0 };
  if (!diffText || typeof diffText !== 'string') return result;

  const rawLines = diffText.replace(/\r\n/g, '\n').split('\n');
  // 마지막 빈 줄 제거(trailing newline)
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();

  let currentHunk = null;
  let oldNum = 0;
  let newNum = 0;

  const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

  for (const line of rawLines) {
    const hm = line.match(HUNK_RE);
    if (hm) {
      oldNum = parseInt(hm[1], 10);
      newNum = parseInt(hm[3], 10);
      currentHunk = { header: line, lines: [] };
      result.hunks.push(currentHunk);
      continue;
    }

    if (!currentHunk) {
      // diff --git / index / --- / +++ 헤더는 건너뛴다
      continue;
    }

    if (line.startsWith('+')) {
      result.additions++;
      currentHunk.lines.push({ type: 'add', oldLine: null, newLine: newNum++, text: line.slice(1) });
    } else if (line.startsWith('-')) {
      result.deletions++;
      currentHunk.lines.push({ type: 'del', oldLine: oldNum++, newLine: null, text: line.slice(1) });
    } else if (line.startsWith(' ')) {
      currentHunk.lines.push({ type: 'ctx', oldLine: oldNum++, newLine: newNum++, text: line.slice(1) });
    } else if (line.startsWith('\\')) {
      currentHunk.lines.push({ type: 'meta', oldLine: null, newLine: null, text: line });
    } else {
      currentHunk.lines.push({ type: 'ctx', oldLine: oldNum++, newLine: newNum++, text: line });
    }
  }

  return result;
}

/**
 * Unix 타임스탬프(초)를 상대 시간 문자열로 변환한다.
 * @param {number} unixSec
 * @param {number} [nowMs]
 * @param {'ko'|'en'} [lang]
 * @returns {string}
 */
export function formatRelativeTime(unixSec, nowMs = Date.now(), lang = 'ko') {
  if (!Number.isFinite(unixSec) || unixSec <= 0) return '';
  const diffSec = Math.max(0, Math.floor(nowMs / 1000 - unixSec));
  const en = lang === 'en';

  if (diffSec < 60) return en ? 'just now' : '방금 전';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return en ? `${mins}m ago` : `${mins}분 전`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return en ? `${hours}h ago` : `${hours}시간 전`;
  const days = Math.floor(hours / 24);
  if (days < 30) return en ? `${days}d ago` : `${days}일 전`;

  const d = new Date(unixSec * 1000);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Git 화면 검색어를 AI에게 넘길 때 입력창에 채울 초안 문구(자동 전송 없음).
 * scope: 브랜치 이름, 비우면 모든 브랜치. hashes: 글자 검색으로 찾은 커밋 해시(최대 20개 표시).
 */
export const HISTORY_SEARCH_MAX_HASHES = 20;
export const HISTORY_SEARCH_MAX_QUERY = 200;

export function buildHistorySearchDraft({ query, scope = '', hashes = [], lang = 'ko' } = {}) {
  const q = String(query || '').trim().slice(0, HISTORY_SEARCH_MAX_QUERY);
  const list = (Array.isArray(hashes) ? hashes : [])
    .map((h) => String(h || '').slice(0, 7))
    .filter(Boolean)
    .slice(0, HISTORY_SEARCH_MAX_HASHES);
  const en = lang === 'en';
  const where = scope
    ? (en ? `branch "${scope}"` : `"${scope}" 브랜치`)
    : (en ? 'all branches' : '모든 브랜치');
  const lines = en
    ? [
        `Find the commits in this repository's git history (${where}) that match the question below, using \`git log\` etc. Tell me each commit's hash, subject, and what it changed.`,
        ''
      ]
    : [
        `이 저장소의 ${where} 커밋 기록에서 아래 질문에 해당하는 커밋을 \`git log\` 등으로 찾아 해시·제목·무엇을 바꿨는지 알려줘.`,
        ''
      ];
  if (list.length > 0) {
    lines.push(en
      ? `Found by text search: ${list.join(', ')} — also tell me about related commits this missed because of different wording.`
      : `글자 검색으로 찾은 것: ${list.join(', ')} — 이 밖에 표현이 달라 빠진 관련 커밋도 알려줘.`);
    lines.push('');
  }
  lines.push(en ? `Question: ${q}` : `질문: ${q}`);
  return lines.join('\n');
}

/**
 * 검색창 Enter / Ctrl+Enter / 버튼 동작 판단(순수 함수).
 * state: { input(현재 입력), searchedQuery(마지막으로 끝난 검색어 또는 null), resultCount, pending(검색 진행·디바운스 대기 중) }
 * 반환: 'ai' | 'search' | 'wait-then-decide' | 'none'
 */
export function decideSearchEnter({ input = '', searchedQuery = null, resultCount = 0, pending = false, ctrl = false, composing = false } = {}) {
  const q = String(input).trim();
  if (composing || !q) return 'none';
  if (ctrl) return 'ai';
  if (pending || searchedQuery !== q) return 'wait-then-decide';
  return resultCount === 0 ? 'ai' : 'search';
}

/**
 * 커밋 상세에서 "채팅에 질문하기" 클릭 시 입력창에 채울 초안 문구.
 */
export function buildCommitQuestionDraft(commit, lang = 'ko') {
  const shortHash = String(commit?.shortHash || commit?.hash || '').slice(0, 12);
  const subject = String(commit?.subject || '').trim();
  if (lang === 'en') {
    return subject
      ? `Regarding commit ${shortHash} ("${subject}"): `
      : `Regarding commit ${shortHash}: `;
  }
  return subject
    ? `커밋 ${shortHash} ("${subject}") 관련해서 `
    : `커밋 ${shortHash} 관련해서 `;
}

/**
 * 변경사항(Working Tree) 섹션에서 "변경사항 리뷰 요청" 클릭 시 입력창에 채울 초안 문구.
 */
export function buildChangesReviewDraft(status, lang = 'ko') {
  const staged = status?.staged?.length || 0;
  const unstaged = status?.unstaged?.length || 0;
  const untracked = status?.untracked?.length || 0;
  const total = staged + unstaged + untracked;
  const branch = status?.branch || '';

  if (lang === 'en') {
    const scope = branch ? ` on branch "${branch}"` : '';
    return total > 0
      ? `Please review the current uncommitted git changes (${total} file${total > 1 ? 's' : ''}${scope}) and highlight any bugs or improvements.`
      : `Please review the current git working tree${scope}.`;
  }
  const scope = branch ? ` (${branch} 브랜치)` : '';
  return total > 0
    ? `현재 커밋되지 않은 변경사항 ${total}개 파일${scope}을 리뷰하고, 버그나 개선할 점이 있으면 알려줘.`
    : `현재 작업 폴더의 git 변경사항${scope}을 리뷰해줘.`;
}
