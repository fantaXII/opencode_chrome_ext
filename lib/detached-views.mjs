// Side Panel 분리 보기(새 탭 / 팝업 창) 상태 관리 — 순수 함수 모듈 (v3.0).
// - viewTabId 단일 키 구조: 분리 화면은 원본 탭에 종속되며, 새 탭과 팝업은 띄우는 위치만 다르다.
// - 창 ID는 탭 드래그 시 낡으므로 저장하지 않고 포커스 시 tabs.get(viewTabId).windowId를 읽는다.

export const DEFAULT_POPUP_BOUNDS = Object.freeze({ width: 920, height: 820 });
export const MIN_POPUP_WIDTH = 480;
export const MIN_POPUP_HEIGHT = 520;
export const MAX_POPUP_WIDTH = 3840;
export const MAX_POPUP_HEIGHT = 2160;

/**
 * URL이 이 확장의 사이드패널/분리 뷰 문서인지 판별한다.
 * @param {string} url
 * @param {string} [extensionId]
 */
export function isExtensionViewUrl(url, extensionId = '') {
  if (typeof url !== 'string' || !url) return false;
  if (extensionId) {
    return url.startsWith(`chrome-extension://${extensionId}/sidepanel/sidepanel.html`);
  }
  return /^chrome-extension:\/\/[^/]+\/sidepanel\/sidepanel\.html(?:[?#]|$)/.test(url);
}

/**
 * 팝업 창 크기/좌표를 안전한 값으로 정규화한다.
 * @param {object|null|undefined} raw
 */
export function sanitizePopupBounds(raw) {
  const clamp = (v, min, max, fallback) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.round(Math.min(max, Math.max(min, n)));
  };
  const width = clamp(raw?.width, MIN_POPUP_WIDTH, MAX_POPUP_WIDTH, DEFAULT_POPUP_BOUNDS.width);
  const height = clamp(raw?.height, MIN_POPUP_HEIGHT, MAX_POPUP_HEIGHT, DEFAULT_POPUP_BOUNDS.height);
  const out = { width, height };
  const left = Number(raw?.left);
  const top = Number(raw?.top);
  if (Number.isFinite(left) && left >= -3840 && left <= 7680 &&
      Number.isFinite(top) && top >= -2160 && top <= 4320) {
    out.left = Math.round(left);
    out.top = Math.round(top);
  }
  return out;
}

/** 새 상태 컨테이너를 만든다. */
export function createDetachedViewsState() {
  return { views: new Map() };
}

function normalizeEntry(entry) {
  if (!entry || typeof entry.viewTabId !== 'number') return null;
  const kind = entry.kind === 'popup' ? 'popup' : 'tab';
  const sourceClosed = Boolean(entry.sourceClosed) || typeof entry.sourceTabId !== 'number';
  return {
    viewTabId: entry.viewTabId,
    kind,
    sourceTabId: sourceClosed ? null : entry.sourceTabId,
    sourceClosed,
    sessionId: typeof entry.sessionId === 'string' && entry.sessionId ? entry.sessionId : null,
    sourceTitle: typeof entry.sourceTitle === 'string' ? entry.sourceTitle : '',
    sourceUrl: typeof entry.sourceUrl === 'string' ? entry.sourceUrl : ''
  };
}

/** storage.session 저장용 직렬화: [[viewTabId, entry], ...] */
export function serialize(state) {
  const entries = [];
  if (state?.views instanceof Map) {
    for (const [k, v] of state.views) {
      if (typeof k === 'number' && v && typeof v === 'object') {
        entries.push([k, { ...v }]);
      }
    }
  }
  return entries;
}

/** storage.session에서 복원 */
export function deserialize(raw) {
  const state = createDetachedViewsState();
  const pairs = Array.isArray(raw) ? raw : (Array.isArray(raw?.views) ? raw.views : []);
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length !== 2) continue;
    const [viewTabId, entry] = pair;
    if (typeof viewTabId !== 'number' || !entry || typeof entry !== 'object') continue;
    const norm = normalizeEntry({ ...entry, viewTabId });
    if (norm) state.views.set(viewTabId, norm);
  }
  return state;
}

/** viewTabId로 조회 */
export function getView(state, viewTabId) {
  return typeof viewTabId === 'number' ? (state.views.get(viewTabId) || null) : null;
}

/** 살아 있는 원본 탭 ID로 조회 */
export function findBySourceTabId(state, sourceTabId, { excludeViewTabId = null } = {}) {
  if (typeof sourceTabId !== 'number') return null;
  for (const v of state.views.values()) {
    if (v.viewTabId === excludeViewTabId) continue;
    if (!v.sourceClosed && v.sourceTabId === sourceTabId) return v;
  }
  return null;
}

/** 세션 ID로 조회 */
export function findBySessionId(state, sessionId, { excludeViewTabId = null } = {}) {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  for (const v of state.views.values()) {
    if (v.viewTabId === excludeViewTabId) continue;
    if (v.sessionId === sessionId) return v;
  }
  return null;
}

/**
 * 뷰 등록·갱신.
 * 불변식 1(살아 있는 sourceTabId 최대 1개)과 불변식 2(sessionId 최대 1개)를 유지한다.
 * 같은 viewTabId의 재등록은 중복이 아니다.
 */
export function upsertView(state, entry) {
  const norm = normalizeEntry(entry);
  if (!norm) return null;
  for (const [id, v] of state.views) {
    if (id === norm.viewTabId) continue;
    if (!norm.sourceClosed && norm.sourceTabId != null && !v.sourceClosed && v.sourceTabId === norm.sourceTabId) {
      state.views.delete(id);
      continue;
    }
    if (norm.sessionId && v.sessionId === norm.sessionId) {
      state.views.delete(id);
    }
  }
  state.views.set(norm.viewTabId, norm);
  return norm;
}

/** 새 탭 ↔ 팝업 전환 시 이전 항목 삭제와 새 항목 추가를 한 번에 수행한다. */
export function replaceView(state, oldViewTabId, entry) {
  if (typeof oldViewTabId === 'number') state.views.delete(oldViewTabId);
  return upsertView(state, entry);
}

/** 분리 화면 제거 후 이전 항목 반환 */
export function removeView(state, viewTabId) {
  const existing = typeof viewTabId === 'number' ? (state.views.get(viewTabId) || null) : null;
  if (existing) state.views.delete(viewTabId);
  return existing;
}

/** 원본 탭이 닫혔을 때 sourceClosed=true, sourceTabId=null 로 전환 */
export function markSourceClosed(state, sourceTabId) {
  if (typeof sourceTabId !== 'number') return [];
  const affected = [];
  for (const v of state.views.values()) {
    if (!v.sourceClosed && v.sourceTabId === sourceTabId) {
      v.sourceClosed = true;
      v.sourceTabId = null;
      affected.push(v);
    }
  }
  return affected;
}

/**
 * Chrome 탭 프리렌더 등으로 탭 ID가 교체될 때(tabs.onReplaced)
 * viewTabId와 sourceTabId를 새 탭 ID로 함께 이전한다.
 */
export function rekeyTab(state, removedTabId, addedTabId) {
  if (typeof removedTabId !== 'number' || typeof addedTabId !== 'number' || removedTabId === addedTabId) {
    return { viewRekeyed: false, sourceRekeyed: false };
  }
  let viewRekeyed = false;
  let sourceRekeyed = false;
  const self = state.views.get(removedTabId);
  if (self) {
    state.views.delete(removedTabId);
    self.viewTabId = addedTabId;
    state.views.set(addedTabId, self);
    viewRekeyed = true;
  }
  for (const v of state.views.values()) {
    if (!v.sourceClosed && v.sourceTabId === removedTabId) {
      v.sourceTabId = addedTabId;
      sourceRekeyed = true;
    }
  }
  return { viewRekeyed, sourceRekeyed };
}

/** 등록된 분리 화면의 sessionId 갱신 */
export function updateViewSession(state, { viewTabId = null, oldSessionId = null, newSessionId }) {
  if (!newSessionId) return null;
  let target = typeof viewTabId === 'number' ? state.views.get(viewTabId) : null;
  if (!target && oldSessionId) target = findBySessionId(state, oldSessionId);
  if (!target) return null;
  target.sessionId = newSessionId;
  return target;
}

/** 원본 페이지 제목/URL 갱신 */
export function updateSourceMeta(state, sourceTabId, { title, url }) {
  if (typeof sourceTabId !== 'number') return [];
  const updated = [];
  for (const v of state.views.values()) {
    if (!v.sourceClosed && v.sourceTabId === sourceTabId) {
      if (typeof title === 'string') v.sourceTitle = title;
      if (typeof url === 'string') v.sourceUrl = url;
      updated.push(v);
    }
  }
  return updated;
}

/** 등록된 팝업 개수(새 팝업 위치 오프셋 계산용) */
export function countPopups(state) {
  let n = 0;
  for (const v of state.views.values()) {
    if (v.kind === 'popup') n++;
  }
  return n;
}
