/**
 * OpenCode Chrome Extension - Background Service Worker
 *
 * 주요 기능:
 * - OpenCode 서버 상태 관리
 * - Native Messaging Host 통신
 * - 세션 관리
 * - 메시지 전송 및 SSE 응답 처리
 */

import { createRouterState, routeMessagePartUpdated, routeMessagePartDelta } from './lib/part-router.mjs';
import { MIN_HOST_VERSION } from './lib/host-version.mjs';
import { buildFolderList, pushRecent, folderKey, mergeFavorites, parseFavoritesFile, FAVORITES_EXPORT_TYPE } from './lib/folder-list.mjs';
import { createKeepAlive, createPendingStore, recoverPendingPrompt, sessionStatusInit } from './lib/sw-resilience.mjs';
import { createSubagentTracker } from './lib/subagent-progress.mjs';
import { QUICK_ACTION_LIMITS, normalizeQuickActions, upsertQuickAction, removeQuickAction, setQuickActionEnabled, enableAllBuiltins, moveQuickAction, isQuickActionVisible, hostnameOf, exportQuickActions, parseQuickActionsFile, mergeQuickActions } from './lib/quick-actions.mjs';
import { createPasswordStore, createServerFetch, probeV2 } from './lib/opencode-api.mjs';
import { createV2EventAdapter, v2ActiveToStatusMap, flattenV2History, v2FallbackFromMessages, v2PermissionToAsk, v2FormToAsk, v2FormAnswer, v2List, v2ModelsToProviders, v2DefaultModel, v2AgentsToV1, v2CommandsToV1, v2McpToV1, v2SessionToV1, v2ContextUsageToHud, v2UsageLimitsToHud, v1MessagesToHudContext } from './lib/opencode-v2.mjs';
import { extractMermaidFromTool } from './lib/mermaid-extract.mjs';
import { parseIssueKeyFromUrl, isIssueKey, buildJiraGraph, hasRelations, JIRA_MAX_ISSUES } from './lib/jira-graph.mjs';
import { JIRA_CONTEXT_MAX_CHARS, buildJiraContext, validatePageContentOverride } from './lib/jira-context.mjs';
import {
  DEFAULT_POPUP_BOUNDS,
  isExtensionViewUrl,
  sanitizePopupBounds,
  createDetachedViewsState,
  serialize as serializeDetachedViews,
  deserialize as deserializeDetachedViews,
  getView,
  findBySourceTabId,
  findBySessionId,
  upsertView,
  replaceView,
  removeView,
  markSourceClosed,
  rekeyTab,
  updateViewSession,
  updateSourceMeta,
  countPopups
} from './lib/detached-views.mjs';

// 응답 대기 중 SW가 30초 idle로 종료되면 SSE 스트림·타임아웃이 함께 사라져 UI가 멈춘다.
// → 대기 중에는 주기적으로 확장 API를 호출해 종료를 막고, 그래도 죽으면 재시작 시 복구한다.
const swKeepAlive = createKeepAlive({ ping: () => chrome.runtime.getPlatformInfo() });
const pendingPrompts = createPendingStore(chrome.storage.session);

// 확장이 띄운 서버의 비밀번호(포트별). host가 start/restart 응답과 server-info로 알려 준다.
// 서버 요청은 모두 ocFetch를 거쳐, 비밀번호를 아는 포트에는 Basic Auth 헤더가 붙는다(lib/opencode-api.mjs).
const serverPasswords = createPasswordStore(chrome.storage.session);
const ocFetch = createServerFetch(serverPasswords);

// ============================================
// 상수 정의
// ============================================

const NATIVE_HOST_NAME = 'com.opencode.chrome';
const DEFAULT_PORT = 4096;
const MAX_PORT_CHECK = 10; // 4096 ~ 4105
const SERVER_START_TIMEOUT = 30000; // 30초
const SSE_RECONNECT_DELAY = 2000;
// 응답 제한 시간(무이벤트 N분이면 중단): ⚙ 설정의 chrome.storage.local.responseTimeoutMin. 0 = 없음(기본).
// 느린 사내 LLM은 첫 토큰까지 수 분이 걸릴 수 있어 기본값은 제한 없음이다. 대신 STREAM_QUIET_CHECK_MS마다
// 서버 상태를 확인해 서버가 busy인 동안은 기다리고, idle이면 완료 처리, 서버가 사라지면 오류로 끝낸다.
const RESPONSE_TIMEOUT_CHOICES_MIN = [0, 5, 10, 30];
const RESPONSE_TIMEOUT_UNIT_MS = 60000;     // 설정값(분)의 단위. 테스트 하네스가 짧게 치환한다
const STREAM_ASK_TIMEOUT_MS = 30 * 60 * 1000; // 제한 시간이 켜져 있을 때 권한/질문 응답 대기 중 상한
const STREAM_QUIET_CHECK_MS = 60000;        // 이만큼 조용하면 /session/status로 서버 상태를 확인한다
const STREAM_SERVER_LOST_CHECKS = 3;        // 상태 확인이 연속 이만큼 실패하면 서버가 사라진 것으로 본다
const QUEUE_IDLE_GRACE_MS = 3000;           // 대기 메시지가 남은 채 idle이 오면 이만큼 기다렸다 다시 확인한다
const QUIET_IDLE_SETTLE_MS = 1500;          // 조용한 구간 확인이 idle을 보면 이만큼 기다려 SSE의 마지막 이벤트가 오는지 본다
const PROMPT_SEND_TIMEOUT_MS = 15000;       // prompt_async 요청 자체의 제한
const PAGE_BODY_MAX_CHARS = 50000;          // 브라우저에서 읽어 보내는 페이지 본문 상한
const PAGE_BODY_MIN_CHARS = 200;            // 이보다 짧으면 본문을 읽지 못한 것으로 보고 안내한다

// ============================================
// 디버그 로거 (chrome.storage.local 원형버퍼)
// ============================================

const JIRA_TIMEOUT_MS = 20000;              // JIRA 관계 조회 전체(탭 안의 모든 요청)
const JIRA_CONTENT_TIMEOUT_MS = 20000;      // JIRA 내용 조회 전체(2단계 IPC)
const JIRA_CHANGELOG_TIMEOUT_MS = 5000;     // expand=changelog 개별 타임아웃(초과 시 제외 후 재시도)
const JIRA_MAX_REQUESTS = 30;
const JIRA_BATCH_KEYS = 20;                  // 묶음 조회 한 번의 키 수(GET URL 길이 제한)

const DEBUG_LOG_KEY = 'debugLogs';
const MAX_DEBUG_ENTRIES = 500;

const _debugQueue = [];
let _debugFlushPending = false;

function debugLog(level, message) {
  _debugQueue.push({ ts: new Date().toISOString(), level, msg: String(message) });
  if (_debugFlushPending) return;
  _debugFlushPending = true;
  setTimeout(async () => {
    _debugFlushPending = false;
    const entries = _debugQueue.splice(0);
    try {
      const data = await chrome.storage.local.get(DEBUG_LOG_KEY);
      const logs = data[DEBUG_LOG_KEY] || [];
      logs.push(...entries);
      if (logs.length > MAX_DEBUG_ENTRIES) logs.splice(0, logs.length - MAX_DEBUG_ENTRIES);
      await chrome.storage.local.set({ [DEBUG_LOG_KEY]: logs });
    } catch {}
  }, 0);
}

// ============================================
// 상태 관리
// ============================================

let serverState = {
  port: DEFAULT_PORT,
  available: false,
  version: null,
  checking: false,
  runtime: null, // 'wsl' | 'windows' | null(미확인) - 연결된 서버가 실제로 실행 중인 환경
  apiVersion: null, // 'v1' | 'v2' | null(미연결) - 연결된 서버의 API 버전(checkServerHealth가 판별)
  lastCheckedAt: 0 // 최근 health 확인 시각(ms) — 분리/복귀 시 불필요한 재탐색을 줄이는 Fast Path 기준
};
const SERVER_HEALTH_FRESH_MS = 15000;
let _lastHealthCheck = { port: null, health: null, at: 0 };

let nativeHostMissingFlag = false;
let _probedCwdPort = null; // 이 포트에 대해 이미 refreshServerCwd를 시도했는지 추적

let sessions = new Map();
let tabSessions = new Map(); // tabId → sessionId
let activeTabs = new Set();  // 사용자가 명시적으로 extension을 연 tabId 목록
let tabLastShownInfo = new Map(); // tabId → { title, url } - 패널에 마지막으로 표시된 페이지 정보
let currentActiveTabId = null;     // 현재 사이드패널이 보여주고 있는 탭
let currentSessionId = null;
let eventSources = new Map();
let selectedModel = null; // { providerID, modelID }
const USAGE_LIMITS_TTL_MS = 30_000;
const usageLimitsCache = new Map(); // `${port}|${dir || ''}` -> { limits, fetchedAt }
const sessionUsageCost = new Map(); // sessionId -> number (v2 session.usage.updated)

// 저장된 모델 복원 (SW 재시작 시에도 유지)
chrome.storage.local.get('selectedModel').then(({ selectedModel: saved }) => {
  if (saved) selectedModel = saved;
}).catch(() => {});

// 세션별 오류 안내(응답 시간 초과 등). 사이드패널은 탭 전환·재오픈 때 서버 대화 기록으로 화면을 다시 그리는데,
// 오류 문구는 서버 기록에 없어 사라졌다(다른 탭에 있는 동안 난 오류는 아예 표시되지 않았다).
// → SW가 { afterId: 오류 직전 메시지 id, text }로 보관하고 get-session-history가 함께 돌려준다.
const SESSION_NOTICES_KEY = 'sessionNotices';
const MAX_NOTICES_PER_SESSION = 20;
let sessionNotices = new Map(); // sessionId -> [{ afterId, text, at }]
chrome.storage.session.get(SESSION_NOTICES_KEY).then((data) => {
  if (data?.[SESSION_NOTICES_KEY]) sessionNotices = new Map(data[SESSION_NOTICES_KEY]);
}).catch(() => {});
function persistNotices() {
  chrome.storage.session.set({ [SESSION_NOTICES_KEY]: [...sessionNotices] }).catch(() => {});
}
function addSessionNotice(sessionId, afterId, text) {
  if (!sessionId || !text) return;
  const list = sessionNotices.get(sessionId) || [];
  list.push({ afterId: afterId || null, text, at: Date.now() });
  sessionNotices.set(sessionId, list.slice(-MAX_NOTICES_PER_SESSION));
  persistNotices();
}

// JIRA 관계도. 서버 대화 기록에 없으므로 오류 안내처럼 보관했다가 get-session-history가 함께 돌려준다.
// 항목: { id, sessionId, afterId, atStart, graph }. 배열 순서가 갱신 순서(뒤가 최신)라 상한을 넘으면 앞부터 버린다.
const JIRA_GRAPHS_KEY = 'jiraGraphs';
const MAX_GRAPHS_PER_SESSION = 5;
const MAX_GRAPHS_TOTAL = 30;
const JIRA_FIELDS_KEY = 'jiraFieldCache';    // base → 에픽·상위 필드 id
let jiraGraphs = [];
const jiraGraphsLoaded = chrome.storage.session.get(JIRA_GRAPHS_KEY).then((data) => {
  if (Array.isArray(data?.[JIRA_GRAPHS_KEY])) jiraGraphs = data[JIRA_GRAPHS_KEY];
}).catch(() => {});
const jiraInFlight = new Set();              // 조회 중인 sessionId

async function storeJiraGraph(entry) {
  await jiraGraphsLoaded;
  const idx = jiraGraphs.findIndex((g) => g.id === entry.id);
  if (idx !== -1) jiraGraphs[idx] = entry; // 새로고침(↻)은 제자리 교체해 같은 위치의 카드 순서를 지킨다
  else jiraGraphs.push(entry);
  const mine = jiraGraphs.filter((g) => g.sessionId === entry.sessionId);
  const drop = new Set(mine.slice(0, Math.max(0, mine.length - MAX_GRAPHS_PER_SESSION)));
  jiraGraphs = jiraGraphs.filter((g) => !drop.has(g)).slice(-MAX_GRAPHS_TOTAL);
  await chrome.storage.session.set({ [JIRA_GRAPHS_KEY]: jiraGraphs }).catch((e) => {
    debugLog('WARN', `jira graph not persisted - ${e.message}`);
  });
}

async function jiraGraphsOf(sessionId) {
  await jiraGraphsLoaded;
  return jiraGraphs.filter((g) => g.sessionId === sessionId);
}

// 분리 보기(새 탭 / 팝업 창) 상태, 초안 이동, 브라우저 세션 식별자(bootId)
const DETACHED_VIEWS_KEY = 'detachedViews';
const BOOT_ID_KEY = 'bootId';
const VIEW_DRAFTS_KEY = 'viewDrafts';
const POPUP_BOUNDS_KEY = 'popupBounds';
const DETACHED_BADGE_TEXT = '↗';
const DETACHED_BADGE_COLOR = '#6D5DF6';
const POPUP_CASCADE_OFFSET_PX = 28;
let detachedViews = createDetachedViewsState();
let currentBootId = '';
let stateReady = false;
let persistPending = false;
let popupBoundsTimer = null;
let uiLang = 'ko';
const redockSnapshots = new Map(); // viewTabId -> { entry, prevActive, draftSessionId, snapshotSessionId }
// 방금 분리 생성한 팝업 탭 ID — 원본 사이드패널 닫힘으로 포커스가 원본 창으로 튈 때 등록 시점에 한 번 더 앞으로 올린다.
const pendingPopupFocus = new Set();
// 창 분리·복귀·전환 시 이미 로드한 Git 화면 데이터와 Mermaid SVG 캐시를 재조회/재렌더링 없이
// 즉시 이어받기 위한 단기 메모리 핸드오프(sessionId -> { gitSnapshot, mermaidCache, at })
const VIEW_HANDOFF_TTL_MS = 60_000;
const MAX_VIEW_HANDOFFS = 10;
const viewHandoffs = new Map();

// detach-view / register-detached-view / redock-commit / redock-rollback 동시 요청 직렬화 큐
let viewOps = Promise.resolve();
function enqueueViewOp(fn) {
  const next = viewOps.then(fn, fn);
  viewOps = next.then(() => {}, () => {});
  return next;
}

function panelOptions(tabId) {
  return {
    tabId,
    path: `sidepanel/sidepanel.html?panelTab=${tabId}`,
    enabled: true
  };
}

function generateBootId() {
  try {
    if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID().slice(0, 12);
  } catch {}
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function badgeTitleForLang() {
  return uiLang === 'en' ? 'Switch to open OpenCode view' : '열려 있는 OpenCode 창으로 이동';
}

// SW 재시작 시 탭/세션·분리 뷰 상태를 storage.session에서 복원한다.
// 복원이 끝나기 전(stateReady === false)에 persistState()가 빈 메모리로 storage.session을 덮어쓰는 wipeout을 막는다.
function persistState() {
  if (!stateReady) {
    persistPending = true;
    return;
  }
  chrome.storage.session.set({
    tabSessions: [...tabSessions],
    activeTabs: [...activeTabs],
    tabLastShownInfo: [...tabLastShownInfo],
    currentActiveTabId,
    [DETACHED_VIEWS_KEY]: serializeDetachedViews(detachedViews),
    [BOOT_ID_KEY]: currentBootId
  }).catch(() => {});
}

chrome.storage.local.get('lang').then((v) => {
  uiLang = v?.lang === 'en' ? 'en' : 'ko';
}).catch(() => {});

const stateLoaded = chrome.storage.session.get([
  'tabSessions',
  'activeTabs',
  'tabLastShownInfo',
  'currentActiveTabId',
  DETACHED_VIEWS_KEY,
  BOOT_ID_KEY
]).then((data) => {
  if (data?.tabSessions) tabSessions = new Map(data.tabSessions);
  if (data?.activeTabs) activeTabs = new Set(data.activeTabs);
  if (data?.tabLastShownInfo) tabLastShownInfo = new Map(data.tabLastShownInfo);
  if (data?.currentActiveTabId) currentActiveTabId = data.currentActiveTabId;
  if (data?.[DETACHED_VIEWS_KEY]) detachedViews = deserializeDetachedViews(data[DETACHED_VIEWS_KEY]);
  if (typeof data?.[BOOT_ID_KEY] === 'string' && data[BOOT_ID_KEY]) {
    currentBootId = data[BOOT_ID_KEY];
  } else {
    currentBootId = generateBootId();
    persistPending = true;
  }
  stateReady = true;
  if (persistPending) {
    persistPending = false;
    persistState();
  }

  // Fix 2: 활성 세션이 있으면 SW 재시작 후 서버를 즉시 초기화 (30초 idle timeout으로 SW가 재시작된 경우 빠른 복구)
  if (tabSessions.size > 0 || detachedViews.views.size > 0) {
    debugLog('INFO', `Service Worker restarted with ${tabSessions.size} active session(s), ${detachedViews.views.size} detached view(s), proactively ensuring server...`);
    ensureOpenCodeServer().catch(() => {});
  }
  recoverInterruptedPrompts().catch(() => {});
}).catch(() => {
  // 저장소 읽기에 실패해도 반드시 완료하고 stateReady=true로 열어 메시지가 멈추지 않게 한다.
  if (!currentBootId) currentBootId = generateBootId();
  stateReady = true;
});

function afterStateReady(fn) {
  if (stateReady) return fn();
  return stateLoaded.then(fn);
}

function applyDetachedBadge(tabId) {
  if (typeof tabId !== 'number' || !chrome.action) return;
  try {
    chrome.action.setBadgeText?.({ tabId, text: DETACHED_BADGE_TEXT })?.catch?.(() => {});
    chrome.action.setBadgeBackgroundColor?.({ tabId, color: DETACHED_BADGE_COLOR })?.catch?.(() => {});
    chrome.action.setTitle?.({ tabId, title: badgeTitleForLang() })?.catch?.(() => {});
  } catch {}
}

function clearDetachedBadge(tabId) {
  if (typeof tabId !== 'number' || !chrome.action) return;
  try {
    chrome.action.setBadgeText?.({ tabId, text: '' })?.catch?.(() => {});
    chrome.action.setTitle?.({ tabId, title: '' })?.catch?.(() => {});
  } catch {}
}

function refreshAllDetachedBadgeTitles() {
  for (const v of detachedViews.views.values()) {
    if (!v.sourceClosed && typeof v.sourceTabId === 'number') {
      applyDetachedBadge(v.sourceTabId);
    }
  }
}

function sanitizeGitViewState(raw) {
  if (!raw || typeof raw !== 'object' || raw.active !== true) return null;
  let selectedItem = null;
  const item = raw.selectedItem;
  if (item && typeof item === 'object') {
    if (item.type === 'commit' && typeof item.hash === 'string' && /^[0-9a-f]{4,40}$/i.test(item.hash)) {
      selectedItem = { type: 'commit', hash: item.hash };
    } else if (
      item.type === 'working' &&
      (item.mode === 'staged' || item.mode === 'unstaged' || item.mode === 'untracked') &&
      typeof item.filePath === 'string' && item.filePath
    ) {
      selectedItem = {
        type: 'working',
        mode: item.mode,
        filePath: item.filePath.slice(0, 1024),
        ...(typeof item.origPath === 'string' && item.origPath ? { origPath: item.origPath.slice(0, 1024) } : {}),
        ...(typeof item.status === 'string' && item.status ? { status: item.status.slice(0, 8) } : {})
      };
    }
  }
  return {
    active: true,
    selectedBranch: typeof raw.selectedBranch === 'string' ? raw.selectedBranch.slice(0, 256) : '',
    allBranches: Boolean(raw.allBranches),
    searchQuery: typeof raw.searchQuery === 'string' ? raw.searchQuery.slice(0, 500) : '',
    changesCollapsed: Boolean(raw.changesCollapsed),
    selectedItem,
    expandedDiffKey: typeof raw.expandedDiffKey === 'string' && raw.expandedDiffKey
      ? raw.expandedDiffKey.slice(0, 1200)
      : null
  };
}

function sanitizeDraft(draft) {
  if (!draft || typeof draft !== 'object') return null;
  const text = typeof draft.text === 'string' ? draft.text : '';
  const attachments = Array.isArray(draft.attachments) ? draft.attachments.filter((x) => typeof x === 'string') : [];
  const agentName = typeof draft.agentName === 'string' && draft.agentName ? draft.agentName : null;
  const gitView = sanitizeGitViewState(draft.gitView);
  if (!text && attachments.length === 0 && !agentName && !gitView) return null;
  return gitView ? { text, attachments, agentName, gitView } : { text, attachments, agentName };
}

async function saveViewDraft(sessionId, draft) {
  const clean = sanitizeDraft(draft);
  if (!sessionId || !clean) return false;
  try {
    const store = (await chrome.storage.session.get(VIEW_DRAFTS_KEY))?.[VIEW_DRAFTS_KEY] || {};
    store[sessionId] = clean;
    await chrome.storage.session.set({ [VIEW_DRAFTS_KEY]: store });
    return true;
  } catch {
    return false;
  }
}

async function consumeViewDraft(sessionId) {
  if (!sessionId) return null;
  try {
    const store = (await chrome.storage.session.get(VIEW_DRAFTS_KEY))?.[VIEW_DRAFTS_KEY] || {};
    if (!store[sessionId]) return null;
    const draft = store[sessionId];
    delete store[sessionId];
    await chrome.storage.session.set({ [VIEW_DRAFTS_KEY]: store });
    return draft;
  } catch {
    return null;
  }
}

async function deleteViewDraft(sessionId) {
  if (!sessionId) return;
  try {
    const store = (await chrome.storage.session.get(VIEW_DRAFTS_KEY))?.[VIEW_DRAFTS_KEY] || {};
    if (!(sessionId in store)) return;
    delete store[sessionId];
    await chrome.storage.session.set({ [VIEW_DRAFTS_KEY]: store });
  } catch {}
}

function pruneExpiredViewHandoffs() {
  const now = Date.now();
  for (const [k, v] of viewHandoffs) {
    if (now - v.at > VIEW_HANDOFF_TTL_MS) viewHandoffs.delete(k);
  }
  while (viewHandoffs.size > MAX_VIEW_HANDOFFS) {
    const oldest = viewHandoffs.keys().next().value;
    viewHandoffs.delete(oldest);
  }
}

function sanitizeMermaidCacheHandoff(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out = [];
  let totalBytes = 0;
  const MAX_ENTRIES = 50;
  const MAX_BYTES = 2 * 1024 * 1024;
  for (const pair of raw) {
    if (out.length >= MAX_ENTRIES) break;
    if (!Array.isArray(pair) || pair.length !== 2) continue;
    const [key, val] = pair;
    if (typeof key !== 'string' || !key || !val || typeof val !== 'object') continue;
    if (typeof val.svg !== 'string' || !val.svg.includes('<svg')) continue;
    const size = key.length + val.svg.length;
    if (totalBytes + size > MAX_BYTES) continue;
    totalBytes += size;
    out.push([key, { svg: val.svg, theme: val.theme === 'dark' ? 'dark' : 'default' }]);
  }
  return out.length > 0 ? out : null;
}

function saveViewHandoff(sessionId, { gitSnapshot = null, mermaidCache = null } = {}) {
  if (!sessionId) return false;
  const validGit = (gitSnapshot && typeof gitSnapshot === 'object' && gitSnapshot.active === true && gitSnapshot.isGit)
    ? gitSnapshot
    : null;
  const validMermaid = sanitizeMermaidCacheHandoff(mermaidCache);
  if (!validGit && !validMermaid) return false;
  pruneExpiredViewHandoffs();
  viewHandoffs.delete(sessionId);
  viewHandoffs.set(sessionId, { gitSnapshot: validGit, mermaidCache: validMermaid, at: Date.now() });
  return true;
}

function consumeViewHandoff(sessionId) {
  if (!sessionId) return { gitSnapshot: null, mermaidCache: null };
  const entry = viewHandoffs.get(sessionId);
  if (!entry) return { gitSnapshot: null, mermaidCache: null };
  viewHandoffs.delete(sessionId);
  if (Date.now() - entry.at > VIEW_HANDOFF_TTL_MS) return { gitSnapshot: null, mermaidCache: null };
  return { gitSnapshot: entry.gitSnapshot || null, mermaidCache: entry.mermaidCache || null };
}

function deleteViewHandoff(sessionId) {
  if (sessionId) viewHandoffs.delete(sessionId);
}

function buildDetachedViewUrl(mode, { sourceTabId, sessionId }) {
  const base = chrome.runtime.getURL('sidepanel/sidepanel.html');
  const params = new URLSearchParams();
  params.set('mode', mode === 'popup' ? 'popup' : 'tab');
  if (typeof sourceTabId === 'number') params.set('sourceTabId', String(sourceTabId));
  if (sessionId) params.set('sessionId', sessionId);
  if (currentBootId) params.set('boot', currentBootId);
  return `${base}?${params.toString()}`;
}

async function focusDetachedView(view) {
  if (!view || typeof view.viewTabId !== 'number') return false;
  try {
    // 창 ID는 저장하지 않고 포커스 시점에 최신 windowId를 조회한다(탭 드래그 대응).
    const tab = await chrome.tabs.get(view.viewTabId);
    if (!tab?.id) throw new Error('missing');
    await chrome.tabs.update(tab.id, { active: true });
    if (typeof tab.windowId === 'number' && chrome.windows?.update) {
      await chrome.windows.update(tab.windowId, { focused: true });
    }
    return true;
  } catch {
    const removed = removeView(detachedViews, view.viewTabId);
    if (removed && !removed.sourceClosed && typeof removed.sourceTabId === 'number') {
      clearDetachedBadge(removed.sourceTabId);
    }
    persistState();
    return false;
  }
}

async function isViewTabAlive(view) {
  if (!view || typeof view.viewTabId !== 'number') return false;
  try {
    const tab = await chrome.tabs.get(view.viewTabId);
    return Boolean(tab?.id);
  } catch {
    return false;
  }
}

function savePopupBoundsDebounced(win) {
  if (!win || (win.state && win.state !== 'normal')) return;
  const bounds = sanitizePopupBounds(win);
  clearTimeout(popupBoundsTimer);
  popupBoundsTimer = setTimeout(() => {
    chrome.storage.local.set({ [POPUP_BOUNDS_KEY]: bounds }).catch(() => {});
  }, 500);
}

async function createPopupWindowWithBounds(url, existingPopupCount = 0) {
  let saved = null;
  try {
    saved = (await chrome.storage.local.get(POPUP_BOUNDS_KEY))?.[POPUP_BOUNDS_KEY] || null;
  } catch {}
  const base = sanitizePopupBounds(saved || DEFAULT_POPUP_BOUNDS);
  const cascade = Math.max(0, existingPopupCount % 8) * POPUP_CASCADE_OFFSET_PX;
  const withOffset = { ...base };
  if (typeof withOffset.left === 'number') withOffset.left += cascade;
  if (typeof withOffset.top === 'number') withOffset.top += cascade;
  try {
    return await chrome.windows.create({ type: 'popup', url, focused: true, ...withOffset });
  } catch {
    // 멀티 모니터 분리 등으로 좌표가 거부되면 크기만으로 1회 재시도한다.
    return await chrome.windows.create({ type: 'popup', url, focused: true, width: base.width, height: base.height });
  }
}

function cleanupClosedDetachedView(viewTabId, reason = 'detached-view-closed') {
  const removed = removeView(detachedViews, viewTabId);
  redockSnapshots.delete(viewTabId);
  pendingPopupFocus.delete(viewTabId);
  if (!removed) return false;
  if (!removed.sourceClosed && typeof removed.sourceTabId === 'number') {
    clearDetachedBadge(removed.sourceTabId);
    // 원본 탭이 살아 있으면 tabSessions는 유지(아이콘 클릭으로 이어가기 가능, 응답 계속).
  } else if (removed.sourceClosed && removed.sessionId) {
    // 원본도 닫혔으면 SSE 구독 정리(응답 중이면 서버 중단, 대화 기록은 남김).
    releaseSession(removed.sessionId, reason).catch(() => {});
  }
  persistState();
  return true;
}

/** SW가 응답 도중 종료된 경우: 저장된 pending 세션의 결과를 REST로 회수해 사이드패널에 전달 */
async function recoverInterruptedPrompts() {
  const list = await pendingPrompts.list();
  for (const { sessionId, port, startedAt, directory, timeoutMs = 0 } of list) {
    if (eventSources.has(sessionId)) continue; // 이미 이 SW에서 다시 구독 중
    // 제한 시간이 있으면 그 두 배가 지난 기록은 버린다. 제한이 없으면 서버가 busy인 동안 복구를 기다린다
    // (storage.session은 브라우저를 다시 시작하면 비워진다).
    if (timeoutMs > 0 && Date.now() - startedAt > timeoutMs * 2) { await pendingPrompts.remove(sessionId); continue; }
    debugLog('WARN', `Recovering interrupted prompt after SW restart - sessionId=${sessionId}, port=${port}, ageMs=${Date.now() - startedAt}, timeoutMs=${timeoutMs || 'none'}`);
    swKeepAlive.acquire(`recover:${sessionId}`);
    recoverPendingPrompt({
      sessionId, port, startedAt, directory,
      maxAgeMs: timeoutMs,
      fetchFn: ocFetch,
      // v1 /session/status(프롬프트 폴더 instance) 또는 v2 /api/session/active — 서버 버전에 맞춰 묻는다
      fetchStatus: () => fetchStatusMap(port, directory),
      fetchContent: fetchFallbackContent,
      onBusy: () => {
        chrome.runtime.sendMessage({ action: 'message-part', sessionId, part: { kind: 'heartbeat', state: 'busy', at: Date.now() } }).catch(() => {});
      },
      onComplete: (content, error) => {
        debugLog(error ? 'ERROR' : 'INFO', `Interrupted prompt recovery done - sessionId=${sessionId}, chars=${content?.length || 0}, error=${error || 'none'}`);
        if (error) addSessionNotice(sessionId, null, error);
        chrome.runtime.sendMessage({ action: 'message-complete', sessionId, content, error, recovered: true }).catch(() => {});
      }
    }).catch((e) => {
      debugLog('ERROR', `Interrupted prompt recovery failed - sessionId=${sessionId}, error=${e.message}`);
      chrome.runtime.sendMessage({ action: 'message-complete', sessionId, content: '', error: '응답 복구에 실패했습니다' }).catch(() => {});
    }).finally(() => {
      swKeepAlive.release(`recover:${sessionId}`);
      pendingPrompts.remove(sessionId);
    });
  }
}

debugLog('INFO', `Service Worker started - ${new Date().toISOString()} | extensionId=${chrome.runtime.id}`);

// 탭 닫힐 때 활성 탭·탭-세션·분리 뷰 연결 정리. tabs.onRemoved 하나로 처리한다(windows.onRemoved는 중복).
chrome.tabs.onRemoved.addListener((tabId) => {
  afterStateReady(() => {
    // 1) 닫힌 탭이 분리 화면 자체인 경우
    if (cleanupClosedDetachedView(tabId, 'detached-view-closed')) return;

    // 2) 닫힌 탭이 일반 탭(또는 분리 화면의 원본 탭)인 경우
    activeTabs.delete(tabId);
    tabLastShownInfo.delete(tabId);
    const affectedViews = markSourceClosed(detachedViews, tabId);
    if (affectedViews.length > 0) {
      // 분리 화면이 이 세션을 계속 사용 중이므로 releaseSession / abort를 호출하지 않는다.
      tabSessions.delete(tabId);
      persistState();
      for (const view of affectedViews) {
        chrome.runtime.sendMessage({
          action: 'source-tab-closed',
          targetViewTabId: view.viewTabId,
          sourceTabId: tabId
        }).catch(() => {});
      }
      return;
    }

    const sessionId = tabSessions.get(tabId);
    if (sessionId) {
      releaseSession(sessionId, 'tab-closed').catch(() => {});
      tabSessions.delete(tabId);
    }
    persistState();
  });
});

// 팝업 창 크기/위치 기억 (등록된 팝업이면서 창 상태가 normal일 때만 500ms 디바운스로 저장)
if (chrome.windows?.onBoundsChanged?.addListener) {
  chrome.windows.onBoundsChanged.addListener((win) => {
    if (!stateReady || !win?.id || (win.state && win.state !== 'normal')) return;
    chrome.tabs.query({ windowId: win.id }).then((tabs) => {
      const hasRegisteredPopup = (tabs || []).some((t) => getView(detachedViews, t.id)?.kind === 'popup');
      if (hasRegisteredPopup) savePopupBoundsDebounced(win);
    }).catch(() => {});
  });
}

// ============================================
// 페이지 변경 감지 (사이드패널·분리 화면의 원본 탭에서 URL/title 변경 시 안내)
// ============================================

function notifyPageChangeIfNeeded(tabId, title, url) {
  const last = tabLastShownInfo.get(tabId);
  if (last && last.title === title && last.url === url) return;

  tabLastShownInfo.set(tabId, { title, url });
  persistState();

  if (last) {
    chrome.runtime.sendMessage({ action: 'page-changed', tabId, title, url }).catch(() => {});
  }
}

// 일반 페이지 이동: ① 분리 화면이 다른 주소로 이동하면 닫힌 것과 같이 정리 ② 원본 탭 배지 재적용 및 page-changed
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  afterStateReady(() => {
    const selfView = getView(detachedViews, tabId);
    if (selfView && changeInfo.url && !isExtensionViewUrl(changeInfo.url, chrome.runtime.id)) {
      cleanupClosedDetachedView(tabId, 'detached-view-navigated');
      return;
    }

    const isDetachedSource = Boolean(findBySourceTabId(detachedViews, tabId));
    if ((changeInfo.status === 'loading' || changeInfo.status === 'complete') && isDetachedSource) {
      applyDetachedBadge(tabId);
    }
    if (changeInfo.status !== 'complete') return;
    if (!isDetachedSource && (!activeTabs.has(tabId) || tabId !== currentActiveTabId)) return;
    if (isDetachedSource) {
      updateSourceMeta(detachedViews, tabId, { title: tab?.title || '', url: tab?.url || '' });
      persistState();
    }
    notifyPageChangeIfNeeded(tabId, tab?.title || '', tab?.url || '');
  });
});

// Chrome 프리렌더 등으로 탭 ID가 교체되면 분리 뷰·탭 상태 키를 모두 옮기고 배지를 다시 단다.
if (chrome.tabs?.onReplaced?.addListener) {
  chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
    afterStateReady(() => {
      const { viewRekeyed, sourceRekeyed } = rekeyTab(detachedViews, removedTabId, addedTabId);
      if (tabSessions.has(removedTabId)) {
        tabSessions.set(addedTabId, tabSessions.get(removedTabId));
        tabSessions.delete(removedTabId);
      }
      if (activeTabs.has(removedTabId)) {
        activeTabs.delete(removedTabId);
        activeTabs.add(addedTabId);
      }
      if (tabLastShownInfo.has(removedTabId)) {
        tabLastShownInfo.set(addedTabId, tabLastShownInfo.get(removedTabId));
        tabLastShownInfo.delete(removedTabId);
      }
      if (currentActiveTabId === removedTabId) currentActiveTabId = addedTabId;
      if (sourceRekeyed || findBySourceTabId(detachedViews, addedTabId)) {
        applyDetachedBadge(addedTabId);
      }
      if (viewRekeyed || sourceRekeyed) persistState();
    });
  });
}

// SPA 라우팅 (history.pushState/replaceState 기반 URL 변경)
chrome.webNavigation.onHistoryStateUpdated.addListener((details) => {
  if (details.frameId !== 0) return; // 최상위 프레임만
  afterStateReady(() => {
    const isDetachedSource = Boolean(findBySourceTabId(detachedViews, details.tabId));
    if (!isDetachedSource && (!activeTabs.has(details.tabId) || details.tabId !== currentActiveTabId)) return;
    setTimeout(() => {
      chrome.tabs.get(details.tabId).then((tab) => {
        if (!tab) return;
        const nextTitle = tab.title || '';
        const nextUrl = tab.url || details.url || '';
        if (findBySourceTabId(detachedViews, details.tabId)) {
          updateSourceMeta(detachedViews, details.tabId, { title: nextTitle, url: nextUrl });
          persistState();
        }
        notifyPageChangeIfNeeded(details.tabId, nextTitle, nextUrl);
      }).catch(() => {});
    }, 300);
  });
});

// ============================================
// 서버 상태 관리
// ============================================

/**
 * OpenCode 서버 상태 확인.
 * 결과: { available, version, apiVersion?: 'v1'|'v2', authRequired?: true }
 * 비밀번호를 모르는 포트가 401을 주면 host의 server-info로 비밀번호를 받아 한 번 더 묻는다(recover).
 * 그래도 401이면 다른 프로그램이 비밀번호를 걸고 띄운 서버로 보고 쓰지 않는다.
 */
async function checkServerHealth(port, { recover = true } = {}) {
  console.log(`[checkServerHealth] 포트 ${port} 상태 체크 중...`);
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 1500);
    const response = await ocFetch(`http://127.0.0.1:${port}/global/health`, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal
    });
    clearTimeout(timeoutId);
    console.log(`[checkServerHealth] 포트 ${port} 응답: status=${response.status}, ok=${response.ok}`);
    if (response.ok) {
      const data = await response.json().catch(() => null);
      // 같은 포트를 쓰는 다른 프로그램을 opencode로 오인하지 않도록 응답 형태까지 확인한다.
      if (data?.healthy === true || typeof data?.version === 'string') {
        console.log(`[checkServerHealth] 포트 ${port} 성공 - version=${data.version}`);
        portApiVersions.set(port, 'v1');
        const ok = { available: true, version: data.version, apiVersion: 'v1' };
        _lastHealthCheck = { port, health: ok, at: Date.now() };
        if (serverState.available && serverState.port === port) serverState.lastCheckedAt = _lastHealthCheck.at;
        return ok;
      }
      // opencode 2.x는 API를 /api/ 아래로 옮겼고, 예전 경로에는 웹 UI HTML을 200으로 준다.
      const v2 = await probeV2(ocFetch, port);
      if (v2.v2) {
        if (v2.authorized) {
          portApiVersions.set(port, 'v2');
          const ok = { available: true, version: v2.version, apiVersion: 'v2' };
          _lastHealthCheck = { port, health: ok, at: Date.now() };
          if (serverState.available && serverState.port === port) serverState.lastCheckedAt = _lastHealthCheck.at;
          return ok;
        }
        if (recover && await recoverServerPassword(port)) return checkServerHealth(port, { recover: false });
        logOnce(`auth:${port}`, 'WARN', `checkServerHealth: port ${port} is an opencode 2.x server with an unknown password - skipped`);
        return { available: false, version: null, authRequired: true, apiVersion: 'v2' };
      }
      logOnce(`not-opencode:${port}`, 'WARN', `checkServerHealth: port ${port} answered 200 but is not an opencode server`);
    } else if (response.status === 401) {
      // 비밀번호가 걸린 1.x 서버. 확장이 띄운 서버면 host가 비밀번호를 안다(브라우저를 다시 켜 storage.session이 비었을 때).
      if (recover && await recoverServerPassword(port)) return checkServerHealth(port, { recover: false });
      // 터미널/TUI에서 OPENCODE_SERVER_PASSWORD를 걸고 직접 띄운 서버 — 비밀번호를 모르므로 쓰지 않는다.
      logOnce(`auth:${port}`, 'WARN', `checkServerHealth: port ${port} requires authentication (OPENCODE_SERVER_PASSWORD) with an unknown password - skipped`);
      return { available: false, version: null, authRequired: true };
    }
  } catch (error) {
    console.log(`[checkServerHealth] 포트 ${port} 실패:`, error.message);
  }
  return { available: false, version: null };
}

// 포트별 서버 API 버전('v1'|'v2'). checkServerHealth가 응답하는 서버를 볼 때 기록한다.
// 엔드포인트가 버전마다 다른 요청은 apiFor(port)로 고른다(docs/opencode_v2_support_plan.md).
const portApiVersions = new Map();

/** 포트의 API 버전. 모르면(SW 재시작 직후 복구 등) health로 한 번 확인한다. 판단할 수 없으면 'v1'. */
async function apiFor(port) {
  if (!port) return 'v1';
  if (!portApiVersions.has(port)) await checkServerHealth(port).catch(() => {});
  return portApiVersions.get(port) || 'v1';
}

// opencode 2.x는 뜬 직후 몇 초 동안 모델 카탈로그를 읽는 중이라 /api/model·/api/provider에 빈 목록을,
// /api/command·/api/skill에 일부만 200으로 준다(2.6.4 실측: 시작 후 약 3초간 모델 0개, skill 2개 → 18개).
// 오류가 아니라서 재시작 직후 읽은 사이드패널은 "모델 목록을 불러오지 못했습니다"로 남았다.
// 그래서 /api/model이 채워질 때까지를 카탈로그 준비로 보고, 모델·명령 목록은 그 뒤에 읽는다.
const V2_CATALOG_WAIT_MS = 15000;   // 이만큼 기다려도 비어 있으면 모델이 정말 없는 것으로 본다
const V2_CATALOG_POLL_MS = 500;
const v2CatalogReadyPorts = new Set(); // 카탈로그 준비를 확인한 포트
const v2CatalogWaits = new Map();       // port -> 진행 중인 확인(Promise)

/** 서버를 새로 띄우거나 재시작한 포트는 카탈로그를 다시 확인한다. */
function resetV2Catalog(port) {
  v2CatalogReadyPorts.delete(port);
  v2CatalogWaits.delete(port);
}

/**
 * v2 서버의 카탈로그가 준비될 때까지 기다린 뒤의 /api/model 응답(실패하면 null).
 * 준비를 확인한 포트는 기다리지 않고 바로 읽는다. 겹친 호출은 진행 중인 확인에 합류한다.
 */
function waitForV2Catalog(port) {
  if (v2CatalogReadyPorts.has(port)) return fetchV2ModelsOnce(port);
  let wait = v2CatalogWaits.get(port);
  if (!wait) {
    wait = pollV2Catalog(port).finally(() => { if (v2CatalogWaits.get(port) === wait) v2CatalogWaits.delete(port); });
    v2CatalogWaits.set(port, wait);
  }
  return wait;
}

async function pollV2Catalog(port) {
  const deadline = Date.now() + V2_CATALOG_WAIT_MS;
  let body = null;
  for (let attempt = 1; ; attempt++) {
    body = await fetchV2ModelsOnce(port);
    if (v2List(body).length > 0) {
      v2CatalogReadyPorts.add(port);
      if (attempt > 1) debugLog('INFO', `waitForV2Catalog: model catalog ready on port ${port} after ${attempt} tries`);
      return body;
    }
    if (Date.now() + V2_CATALOG_POLL_MS > deadline) break;
    await new Promise((r) => setTimeout(r, V2_CATALOG_POLL_MS));
  }
  // 응답은 오는데 끝까지 비어 있으면 모델이 정말 없는 것이다 — 다음부터는 기다리지 않는다.
  // 요청 자체가 실패했으면(null) 기억하지 않아 다음 호출이 다시 확인한다.
  if (body) v2CatalogReadyPorts.add(port);
  debugLog('WARN', `waitForV2Catalog: /api/model ${body ? 'still empty' : 'unreachable'} after ${V2_CATALOG_WAIT_MS}ms on port ${port}`);
  return body;
}

/** GET /api/model 한 번. 실패하면 null. */
async function fetchV2ModelsOnce(port) {
  try {
    const r = await ocFetch(`http://127.0.0.1:${port}/api/model`, { signal: AbortSignal.timeout(5000) });
    if (r.ok) return await r.json();
    debugLog('WARN', `REST /api/model failed - status=${r.status}`);
  } catch (error) {
    debugLog('WARN', `REST /api/model error - ${error.message}`);
  }
  return null;
}

// 같은 포트에 host를 계속 부르지 않도록 실패한 복구는 잠시 기억한다(범위 검사는 포트 10개를 매번 훑는다).
const PASSWORD_RECOVER_RETRY_MS = 30000;
const _passwordRecoverFailedAt = new Map();

/**
 * 확장이 띄운 서버의 비밀번호를 host의 server-info로 받아 저장한다. 새로 알게 됐으면 true.
 * host는 server.json의 리스너 pid가 지금 리스너와 같을 때(managed)만 비밀번호를 돌려준다.
 */
async function recoverServerPassword(port) {
  const failedAt = _passwordRecoverFailedAt.get(port);
  if (failedAt && Date.now() - failedAt < PASSWORD_RECOVER_RETRY_MS) return false;
  try {
    const info = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, { action: 'server-info', port });
    const password = info?.status === 'success' && info.managed === true && typeof info.password === 'string' ? info.password : null;
    if (password && password !== serverPasswords.get(port)) {
      serverPasswords.set(port, password);
      _passwordRecoverFailedAt.delete(port);
      debugLog('INFO', `recoverServerPassword: got the password of the extension server on port ${port}`);
      return true;
    }
  } catch (error) {
    console.log(`[recoverServerPassword] ${error.message}`);
  }
  _passwordRecoverFailedAt.set(port, Date.now());
  return false;
}

/** host의 start/restart/server-info 응답에 비밀번호가 있으면 저장한다. */
function rememberServerPassword(port, response) {
  if (port && typeof response?.password === 'string' && response.password) {
    serverPasswords.set(port, response.password);
    _passwordRecoverFailedAt.delete(port);
  }
}

// ============================================
// 비밀번호를 모르는 서버 — 구버전 host가 띄운 opencode 2.x
// ============================================
//
// opencode 2.x는 비밀번호를 env(OPENCODE_SERVER_PASSWORD)로 받지 않으면 실행마다 무작위 비밀번호를 건다.
// host 2.26.0 미만은 start의 auth를 몰라 비밀번호 없이 띄우므로, 확장은 그 서버에 붙을 수 없다(401).
// 기다려도 소용없으므로 방금 띄운 서버를 바로 정리하고 사이드패널에 host 업데이트 안내를 띄운다(init-server의 reason).
// 그대로 두면 다음 연결마다 서버를 새로 띄워 4096, 4097 …에 쌓였다.
const START_FAILURE_COOLDOWN_MS = 30000;
// 마지막 시작 실패 { reason: 'host-outdated', port, at }. 사용자가 시작한 연결(init-server)이 아니면 쿨다운 동안 서버를 다시 띄우지 않는다.
let startFailure = null;
// 마지막 범위 검사에서 비밀번호를 몰라 쓰지 못한 포트(확장이 띄운 것만 새로 띄우기 전에 정리한다)
let lastScanAuthFailedPorts = [];

const _loggedOnce = new Set();
/** 1초마다 도는 대기 루프 등에서 같은 경고가 로그를 덮지 않게 SW 수명 동안 한 번만 남긴다. */
function logOnce(key, level, msg) {
  if (_loggedOnce.has(key)) return;
  _loggedOnce.add(key);
  debugLog(level, msg);
}

/** host로 포트의 서버를 종료한다(쓸 수 없는 확장 서버 정리용). host의 stop은 /global/health 200 기준이라 2.x에도 동작한다. */
async function stopServerOnPort(port, why) {
  try {
    const res = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, { action: 'stop', port });
    debugLog(res?.status === 'success' ? 'INFO' : 'WARN',
      `stopServerOnPort: port=${port}, reason=${why}, status=${res?.status}${res?.error ? `, error=${res.error}` : ''}`);
  } catch (error) {
    debugLog('WARN', `stopServerOnPort: port=${port}, reason=${why} - ${error.message}`);
  }
}

/**
 * 사용 가능한 포트 찾기
 */
/** 4096~4105에서 응답하는 opencode 서버 포트 목록(누가 띄웠는지는 따지지 않는다). */
async function scanHealthyPorts() {
  const ports = Array.from({ length: MAX_PORT_CHECK }, (_, i) => DEFAULT_PORT + i);
  const states = await Promise.all(ports.map((port) => checkServerHealth(port)));
  lastScanAuthFailedPorts = ports.filter((_, i) => states[i].authRequired);
  return ports.filter((_, i) => states[i].available);
}

// ============================================
// 확장 전용 서버
// ============================================
//
// 사이드패널은 확장이 직접 띄운 서버만 쓴다. TUI처럼 "자기 서버를 혼자 쓰기" 위해서다.
// 터미널 TUI·VS Code 등이 띄운 서버(--port 4096 등)에 붙으면 강제 재시작이 그 작업까지
// 죽이므로, 전역 MCP처럼 프로세스 재시작으로만 반영되는 설정을 마음 놓고 반영할 수 없었다.
//
// - 확장이 띄운 서버의 포트는 host의 start/restart 응답으로 알고 chrome.storage.local에 둔다.
// - 브라우저를 다시 켜면 그 포트를 다른 프로그램이 쓰고 있을 수 있으므로, SW가 그 포트에 처음 붙을 때
//   host의 server-info(server.json 기록 pid와 현재 리스너 대조)로 한 번 확인한다. 결과는
//   storage.session에 두어(브라우저 세션 동안 유지) SW가 재시작될 때마다 host를 부르지 않는다.
// - host가 없거나(개발 환경·테스트) 구버전이라 판정하지 못하면 예전처럼 아무 서버에나 붙는다.
const MANAGED_PORT_KEY = 'managedServerPort';
// 지금 연결된 서버가 확장 서버인지: true(기록·확인·직접 띄움) | false(판정 불가로 아무 서버나 고름) | null(미연결)
// false인 서버는 다른 프로그램의 서버일 수 있으므로 하드 재시작이 그 프로세스를 죽이지 않고 새 서버를 띄운다.
let serverIsManaged = null;
const MANAGED_VERIFIED_KEY = 'managedServerVerified';

/** host로 확장이 띄운 서버인지 확인한다: 'managed' | 'unmanaged' | 'unknown'(판정 불가) */
async function checkManagedServer(port) {
  try {
    const info = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, { action: 'server-info', port });
    if (info?.status === 'success' && typeof info.managed === 'boolean') {
      if (info.managed) rememberServerPassword(port, info);
      return info.managed ? 'managed' : 'unmanaged';
    }
    debugLog('WARN', `checkManagedServer: cannot decide - port=${port}, error=${info?.error || '?'}`);
  } catch (error) {
    debugLog('WARN', `checkManagedServer: ${error.message}`);
  }
  return 'unknown';
}

/** 확장이 띄운(또는 확인한) 서버 포트를 기록한다. */
async function rememberManagedServer(port) {
  serverIsManaged = true;
  try {
    await chrome.storage.local.set({ [MANAGED_PORT_KEY]: port });
    await chrome.storage.session.set({ [MANAGED_VERIFIED_KEY]: port });
  } catch {}
}

/** 확인 결과만 지운다(포트가 내려갔을 때). 다시 붙을 때 host로 재확인한다. */
function forgetManagedVerification() {
  chrome.storage.session.remove(MANAGED_VERIFIED_KEY).catch(() => {});
}

/**
 * 사이드패널이 쓸 서버 포트. 확장이 띄운 서버가 없으면 null(→ 호출부가 새로 띄운다).
 * 다른 프로그램이 띄운 서버는 건너뛴다. host가 판정하지 못할 때만 예전처럼 아무 서버나 고른다.
 */
async function findAvailablePort() {
  lastScanAuthFailedPorts = [];
  let stored = null;
  let verified = null;
  try {
    stored = (await chrome.storage.local.get(MANAGED_PORT_KEY))[MANAGED_PORT_KEY] ?? null;
    verified = (await chrome.storage.session.get(MANAGED_VERIFIED_KEY))[MANAGED_VERIFIED_KEY] ?? null;
  } catch {}

  // 1. 기록된 확장 서버
  if (stored && (await checkServerHealth(stored)).available) {
    if (verified === stored) { serverIsManaged = true; return stored; }
    const verdict = await checkManagedServer(stored);
    if (verdict !== 'unmanaged') {
      // unknown(host 없음·구버전)이면 기록을 믿는다.
      chrome.storage.session.set({ [MANAGED_VERIFIED_KEY]: stored }).catch(() => {});
      debugLog('INFO', `findAvailablePort: managed server on port ${stored} (${verdict})`);
      serverIsManaged = true;
      return stored;
    }
    debugLog('WARN', `findAvailablePort: port ${stored} is now used by another opencode server - ignoring`);
    chrome.storage.local.remove(MANAGED_PORT_KEY).catch(() => {});
  }

  // 2. 기록이 없거나 맞지 않음: 범위 안의 서버 중 확장이 띄운 것을 찾는다
  //    (이 기능 이전 버전이 띄운 서버도 server.json 기록이 있어 여기서 이어받는다).
  const healthy = await scanHealthyPorts();
  if (healthy.length === 0) {
    console.log(`[findAvailablePort] 사용 가능한 서버 없음`);
    return null;
  }
  for (const port of healthy) {
    const verdict = await checkManagedServer(port);
    if (verdict === 'managed') {
      await rememberManagedServer(port);
      debugLog('INFO', `findAvailablePort: adopted managed server on port ${port}`);
      return port;
    }
    if (verdict === 'unknown') {
      // 판정할 수 없으면 예전 동작(아무 서버나)으로 돌아간다. 이 포트는 확장 서버로 기록하지 않는다.
      debugLog('WARN', `findAvailablePort: host cannot identify servers - legacy selection among ${JSON.stringify(healthy)}`);
      serverIsManaged = false;
      return pickPreferredServer(healthy);
    }
  }
  debugLog('INFO', `findAvailablePort: ignoring servers not started by the extension ${JSON.stringify(healthy)}`);
  return null;
}

/** (판정 불가 시) 서버가 여러 개면 실행 환경 우선순위에 맞는 것을 고른다. */
async function pickPreferredServer(healthy) {
  if (healthy.length === 1) {
    console.log(`[findAvailablePort] 포트 ${healthy[0]} 발견!`);
    return healthy[0];
  }

  // 서버가 여러 개(WSL + Windows)면 우선순위 설정에 맞는 환경의 서버를 고른다.
  // 'auto'는 WSL 우선. 환경을 못 알아내면 가장 낮은 포트로 fallback.
  const preferred = await getPreferredRuntime();
  const want = preferred === 'windows' ? 'windows' : 'wsl';
  const runtimes = await Promise.all(healthy.map(async (port) => runtimeFromDirectory(await probeServerDirectory(port))));
  const idx = runtimes.indexOf(want);
  const chosen = idx >= 0 ? healthy[idx] : healthy[0];
  debugLog('INFO', `pickPreferredServer: multiple servers ${JSON.stringify(healthy.map((p, i) => ({ port: p, runtime: runtimes[i] })))} - preferred=${preferred}, chosen=${chosen}`);
  return chosen;
}

// "1.2.3" 형식 비교: a<b → -1, a==b → 0, a>b → 1
function compareVersions(a, b) {
  const pa = String(a).split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * 설치된 native host 버전을 MIN_HOST_VERSION(host가 마지막으로 바뀐 릴리스)과 비교한다.
 * 확장 버전과 비교하면 host가 그대로인 릴리스에서도 매번 재설치를 안내하게 된다.
 * state: 'ok' | 'outdated' | 'missing'(host 미설치) | 'unknown'(판단 불가 - 안내하지 않음)
 * get-version이 없는 구버전 host는 'Unknown action'을 돌려주므로 outdated로 본다.
 */
async function checkHostVersion() {
  const required = MIN_HOST_VERSION;
  try {
    const res = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, { action: 'get-version' });
    let result;
    if (res?.status === 'success') {
      result = res.version
        ? { state: compareVersions(res.version, required) < 0 ? 'outdated' : 'ok', hostVersion: res.version }
        : { state: 'unknown', hostVersion: null }; // version.txt 없음(개발 환경)
    } else if (res?.error === 'Unknown action') {
      result = { state: 'outdated', hostVersion: null };
    } else {
      result = { state: 'unknown', hostVersion: null };
    }
    debugLog('INFO', `checkHostVersion: ${JSON.stringify(result)} required=${required}`);
    return { ...result, required };
  } catch (error) {
    const missing = error.message?.includes('native messaging host not found');
    debugLog(missing ? 'WARN' : 'ERROR', `checkHostVersion: ${error.message}`);
    return { state: missing ? 'missing' : 'unknown', hostVersion: null, required };
  }
}

const RUNTIME_PREFERENCES = ['auto', 'wsl', 'windows'];

/** 저장된 실행 환경 우선순위. 'auto'는 Windows 우선(기존 동작). */
async function getPreferredRuntime() {
  try {
    const { preferredRuntime } = await chrome.storage.local.get('preferredRuntime');
    return RUNTIME_PREFERENCES.includes(preferredRuntime) ? preferredRuntime : 'auto';
  } catch {
    return 'auto';
  }
}

const PROXY_KEYS = ['http', 'https', 'noProxy'];

/** 저장된 프록시 설정. 비어 있으면 host가 기존 시스템 환경변수를 그대로 쓴다. */
// 인스톨러가 config.private.json의 proxy를 남겨 둔 proxy.json을 ⚙ 값이 한 번도 저장된 적 없을 때만 가져온다.
// 서버를 띄울 때도 부른다: 인스톨러는 더 이상 사용자 환경변수에 프록시를 쓰지 않으므로, ⚙를 열지 않은
// 사용자도 첫 서버부터 프록시가 적용되게 한다. proxy.json이 없으면 SW가 살아 있는 동안 다시 묻지 않는다.
let _installedProxyChecked = false;
async function importInstalledProxyIfUnset() {
  if (_installedProxyChecked) return false;
  try {
    const { proxy: stored } = await chrome.storage.local.get('proxy');
    if (stored !== undefined) { _installedProxyChecked = true; return false; }
    const res = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, { action: 'get-installed-proxy' });
    _installedProxyChecked = true; // host가 응답했으면(값이 없어도) 확인 끝
    const p = res?.status === 'success' ? res.proxy : null;
    if (p && !validateProxyUrl(p.http) && !validateProxyUrl(p.https)) {
      const next = {};
      for (const k of PROXY_KEYS) next[k] = typeof p[k] === 'string' ? p[k].trim() : '';
      await chrome.storage.local.set({ proxy: next });
      debugLog('INFO', 'Proxy: config.private.json 값을 가져와 저장');
      return true;
    }
  } catch (e) {
    debugLog('WARN', `Proxy: 설치된 proxy 조회 실패 - ${e.message}`);
  }
  return false;
}

async function getProxy() {
  await importInstalledProxyIfUnset();
  const out = { http: '', https: '', noProxy: '' };
  try {
    const { proxy } = await chrome.storage.local.get('proxy');
    for (const k of PROXY_KEYS) out[k] = typeof proxy?.[k] === 'string' ? proxy[k].trim() : '';
  } catch {}
  return out;
}

/** 프록시 주소 검증. 문제가 없으면 null, 있으면 사유 문자열. (http/https/socks5[h] 스킴만 허용) */
function validateProxyUrl(value) {
  if (!value) return null;
  try {
    const u = new URL(value);
    if (!/^(https?|socks5h?):$/.test(u.protocol) || !u.hostname) throw new Error('scheme');
    return null;
  } catch {
    return `'${value.replace(/\/\/[^@/]*@/, '//***@')}' 형식이 올바르지 않습니다 (예: http://host:8080)`;
  }
}

/**
 * Native Messaging Host를 통해 서버 시작
 */
async function startServerWithNativeMessaging(preferredPort = DEFAULT_PORT) {
  const MAX_RETRIES = 3;
  const preferredRuntime = await getPreferredRuntime();
  const proxy = await getProxy();
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    debugLog('INFO', `NativeMsg: attempt ${attempt}/${MAX_RETRIES}, preferredPort=${preferredPort}, preferredRuntime=${preferredRuntime}`);
    console.log(`[startServerWithNativeMessaging] 시도 ${attempt}/${MAX_RETRIES} - preferredPort=${preferredPort}`);
    try {
      const response = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, {
        action: 'start',
        preferredPort: preferredPort,
        preferredRuntime,
        proxy,
        auth: true // 이 확장은 Basic Auth를 붙인다 → host가 실행마다 비밀번호를 건다(예전 확장에는 걸지 않는다)
      });

      console.log(`[startServerWithNativeMessaging] Native Messaging 응답:`, response);
      if (response.status === 'success') {
        debugLog('INFO', `NativeMsg: success, port=${response.port}, isWSL=${response.isWSL}, auth=${!!response.password}`);
        rememberServerPassword(response.port, response);
        console.log(`[startServerWithNativeMessaging] 성공 - port=${response.port}`);
        if (typeof response.isWSL === 'boolean') {
          chrome.storage.local.set({ serverIsWSL: response.isWSL }).catch(() => {});
          serverState.runtime = response.isWSL ? 'wsl' : 'windows';
        }
        return response.port;
      }
      // host.js가 반환한 에러 + 진단 정보 기록
      const diagStr = response.diagnostic ? ` | diagnostic: ${JSON.stringify(response.diagnostic)}` : '';
      debugLog('ERROR', `NativeMsg: host error - ${response.error}${diagStr}`);
      console.error(`[startServerWithNativeMessaging] 실패 - status=${response.status}, error=${response.error}`);
      // diagnostic이 있으면 host가 이미 WSL(콜드 부팅 대기·복구 재시도 포함)·Windows 탐색을 모두 마친 결과다.
      // 바깥에서 2초 간격으로 다시 호출하면 깨진 WSL 인스턴스의 자동 언마운트를 방해하고 대기 시간만 배로 늘린다.
      if (response.diagnostic) return null;
    } catch (error) {
      // Chrome 레벨 Native Messaging 에러 (연결 자체 실패)
      debugLog('ERROR', `NativeMsg: Chrome error attempt ${attempt}/${MAX_RETRIES} - ${error.message}`);
      console.error(`[startServerWithNativeMessaging] 시도 ${attempt} 실패:`, error);
      if (error.message && error.message.includes('native messaging host not found')) {
        nativeHostMissingFlag = true;
        return null;
      }
    }

    if (attempt < MAX_RETRIES) {
      const delay = attempt * 2000;
      debugLog('INFO', `NativeMsg: retrying in ${delay}ms...`);
      console.log(`[startServerWithNativeMessaging] ${delay}ms 후 재시도...`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  debugLog('ERROR', `NativeMsg: all ${MAX_RETRIES} attempts failed`);
  console.error(`[startServerWithNativeMessaging] ${MAX_RETRIES}회 시도 모두 실패`);
  return null;
}

/**
 * 서버가 사용 가능할 때까지 대기
 */
async function waitForServer(expectedPort, timeout = SERVER_START_TIMEOUT) {
  const startTime = Date.now();
  console.log(`[waitForServer] 포트 ${expectedPort} 서버 시작 대기 - timeout=${timeout}ms`);

  // host가 알려준 그 포트만 본다. 범위를 다시 훑으면 다른 프로그램(TUI 등)의 서버를 고를 수 있다.
  while (Date.now() - startTime < timeout) {
    const health = await checkServerHealth(expectedPort);
    if (health.authRequired) {
      // 방금 띄운 서버가 비밀번호를 요구하는데 host가 알려 주지 않았다 = 비밀번호를 모르는 구버전 host가 띄운 2.x.
      // 기다려도 소용없고 쓸 수 없는 서버이므로 바로 정리한다.
      startFailure = { reason: 'host-outdated', port: expectedPort, at: Date.now() };
      debugLog('ERROR', `waitForServer: started server on port ${expectedPort} requires a password the host did not provide (native host older than ${MIN_HOST_VERSION}) - stopping it`);
      await stopServerOnPort(expectedPort, 'auth-unknown');
      return null;
    }
    const port = health.available ? expectedPort : null;
    if (port) {
      console.log(`[waitForServer] 서버 발견! 포트 ${port}`);
      return port;
    }
    console.log(`[waitForServer] 서버 못 찾음. 1초 후 재시도... (경과: ${Date.now() - startTime}ms)`);
    await new Promise(resolve => setTimeout(resolve, 1000));
  }

  console.log(`[waitForServer] 타임아웃 - ${timeout}ms 내 서버 없음`);
  return null;
}

// 진행 중인 ensureOpenCodeServer() 호출을 공유해 레이스 컨디션 방지
let _ensureServerPromise = null;

/**
 * OpenCode 서버 초기화
 */
// userInitiated: 사이드패널을 열거나 "재연결"을 누른 경우(init-server). 서버 시작이 실패한 직후(startFailure)에는
// 이 경우에만 서버를 다시 띄워 본다(사용자가 host를 업데이트했을 수 있다). 그 밖의 호출은 쿨다운 동안 건너뛴다.
async function ensureOpenCodeServer({ userInitiated = false, force = false } = {}) {
  // 하드 재시작 중에는 서버가 잠시 사라진다. 여기서 새 서버를 띄우면 재시작이 띄운 서버와
  // 겹쳐 두 개가 되므로, 재시작이 끝날 때까지 기다렸다가 그 결과를 쓴다.
  if (_hardRestartPromise) {
    debugLog('INFO', 'ensureOpenCodeServer: waiting for hard restart to finish');
    await _hardRestartPromise.catch(() => {});
    return serverState.available ? serverState.port : null;
  }

  // 이미 살아 있는 서버를 방금 확인한 상태(분리 보기 전환·복귀·탭 전환 직후 등)면
  // 포트 탐색/헬스체크를 반복하지 않고 기존 연결을 그대로 재사용한다.
  if (!force && serverState.available && serverState.port &&
      Date.now() - serverState.lastCheckedAt < SERVER_HEALTH_FRESH_MS) {
    if (!selectedModel) await syncModelFromServer(serverState.port).catch(() => {});
    return serverState.port;
  }

  if (_ensureServerPromise) {
    console.log(`[ensureOpenCodeServer] 진행 중인 확인 작업에 합류`);
    return _ensureServerPromise;
  }

  if (serverState.checking) {
    const knownPort = serverState.available ? serverState.port : null;
    console.log(`[ensureOpenCodeServer] 이미 checking 중입니다. 기존 포트 ${knownPort} 반환`);
    return knownPort;
  }

  serverState.checking = true;
  console.log(`[ensureOpenCodeServer] checking=true - 서버 확인 시작`);

  _ensureServerPromise = (async () => {
  try {
    let port = null;

    // 이미 연결 중이던 서버가 있으면 전체 포트 스캔 전에 그 포트만 1회 가볍게 확인한다.
    if (!force && serverState.available && serverState.port) {
      const quick = await checkServerHealth(serverState.port);
      if (quick.available) {
        serverState.version = quick.version;
        serverState.apiVersion = quick.apiVersion || null;
        serverState.lastCheckedAt = Date.now();
        port = serverState.port;
      } else {
        serverState.available = false;
        serverState.lastCheckedAt = 0;
        forgetManagedVerification();
      }
    }

    const existingPort = port || await findAvailablePort();
    if (!port && existingPort) {
      serverState.port = existingPort;
      serverState.available = true;
      const health = (_lastHealthCheck.port === existingPort && Date.now() - _lastHealthCheck.at < 2000 && _lastHealthCheck.health)
        ? _lastHealthCheck.health
        : await checkServerHealth(existingPort);
      serverState.version = health.version;
      serverState.apiVersion = health.apiVersion || null;
      serverState.lastCheckedAt = Date.now();
      debugLog('INFO', `Server: existing server found on port ${existingPort}, version=${health.version}`);
      console.log(`[ensureOpenCodeServer] 기존 OpenCode 서버 발견: 포트 ${existingPort}, version=${health.version}`);
      port = existingPort;
    } else if (!port && !userInitiated && startFailure && Date.now() - startFailure.at < START_FAILURE_COOLDOWN_MS) {
      console.log(`[ensureOpenCodeServer] 서버 시작 실패 직후(${startFailure.reason}) - 서버를 다시 띄우지 않음`);
    } else if (!port) {
      // 확장이 예전에 띄웠지만 비밀번호를 몰라 쓸 수 없는 서버가 남아 있으면 먼저 정리한다(다른 프로그램의 서버는 건드리지 않는다).
      for (const stalePort of lastScanAuthFailedPorts) {
        if ((await checkManagedServer(stalePort)) === 'managed') await stopServerOnPort(stalePort, 'stale-auth-unknown');
      }
      startFailure = null;
      debugLog('INFO', 'Server: no running server, requesting start via NativeMsg...');
      console.log(`[ensureOpenCodeServer] OpenCode 서버 없음, Native Messaging으로 시작 시도...`);
      const startedPort = await startServerWithNativeMessaging();
      console.log(`[ensureOpenCodeServer] Native Messaging 결과: startedPort=${startedPort}`);

      if (startedPort) {
        resetV2Catalog(startedPort);
        port = await waitForServer(startedPort);
        if (port) {
          await rememberManagedServer(port);
          serverState.port = port;
          serverState.available = true;
          const health = (_lastHealthCheck.port === port && Date.now() - _lastHealthCheck.at < 2000 && _lastHealthCheck.health)
            ? _lastHealthCheck.health
            : await checkServerHealth(port);
          serverState.version = health.version;
          serverState.apiVersion = health.apiVersion || null;
          serverState.lastCheckedAt = Date.now();
          console.log(`[ensureOpenCodeServer] OpenCode 서버 시작 완료: 포트 ${port}, version=${health.version}`);
        }
      }
    }

    if (port && !selectedModel) {
      console.log(`[ensureOpenCodeServer] 모델 동기화 시작...`);
      await syncModelFromServer(port);
    }

    // working directory 설정이 실제 서버(WSL/Windows 네이티브) 경로 포맷과
    // 어긋나지 않도록, 서버 연결 확인 즉시(첫 채팅 이전이라도) 실측 cwd를 한 번 조회한다.
    if (port && port !== _probedCwdPort) {
      _probedCwdPort = port;
      refreshServerCwd(port).catch(() => {});
    }

    if (port) {
      console.log(`[ensureOpenCodeServer] 성공 - 포트 ${port} 반환`);
      return port;
    }

    console.error(`[ensureOpenCodeServer] OpenCode 서버 시작 실패`);
    return null;
  } finally {
    serverState.checking = false;
    _ensureServerPromise = null;
    console.log(`[ensureOpenCodeServer] checking=false - 작업 완료`);
  }
  })();

  return _ensureServerPromise;
}

/**
 * 서버 상태Periodic 확인
 */
async function periodicServerCheck() {
  // 하드 재시작 중에는 서버가 일시적으로 사라진다. 이때 자동 복구가 끼어들면
  // 두 번째 서버가 다른 포트에 떠버리므로 재시작이 끝날 때까지 건너뛴다.
  if (_restartInProgress) {
    console.log(`[periodicServerCheck] 재시작 진행 중 - 건너뜀`);
    return;
  }
  console.log(`[periodicServerCheck] 주기 체크 시작 - 현재 serverState.port=${serverState.port}, available=${serverState.available}`);
  // 연결된 서버(확장 서버)만 확인한다. 범위를 훑으면 다른 프로그램이 띄운 서버로 옮겨 붙을 수 있다.
  // 연결되지 않은 상태에서의 연결은 사이드패널 요청(ensureOpenCodeServer)이 맡는다.
  if (!serverState.available || !serverState.port) return;
  const port = (await checkServerHealth(serverState.port)).available ? serverState.port : null;
  if (!port) forgetManagedVerification();
  if (port !== serverState.port) {
    const wasAvailable = serverState.available;
    console.log(`[periodicServerCheck] 서버 포트 변경 감지! ${serverState.port} → ${port}`);
    serverState.port = port;
    serverState.available = !!port;
    serverState.lastCheckedAt = port ? Date.now() : 0;
    console.log(`[periodicServerCheck] 상태 업데이트 완료 - port=${port}, available=${serverState.available}`);

    // Fix 1: 서버가 다운됐으면 즉시 자동 재시작 시도
    if (wasAvailable && !port) {
      debugLog('INFO', 'Server: periodic check detected server went down, attempting auto-restart...');
      ensureOpenCodeServer().catch(() => {});
    } else if (!wasAvailable && port) {
      // Fix 3: 서버 복구도 debugLog로 기록
      debugLog('INFO', `Server: periodic check detected server came up on port ${port}`);
    }
  } else {
    console.log(`[periodicServerCheck] 포트 변경 없음 (${port})`);
  }
}

// Periodic 체크 설정 (chrome.alarms 사용 — setInterval은 MV3 SW 종료 시 소멸)
// SW 재시작마다 create를 호출하면 기존 알람이 리셋되므로 없을 때만 생성
chrome.alarms.get('periodicServerCheck', (existing) => {
  if (!existing) chrome.alarms.create('periodicServerCheck', { periodInMinutes: 1 });
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'periodicServerCheck') periodicServerCheck();
});

// ============================================
// 서버 재시작
// ============================================
//
// 두 단계로 나뉜다.
//
// (A) 소프트 재시작 = POST /global/dispose
//     opencode는 config/MCP/skill/agent를 "Instance" 단위로 캐시하며, dispose는 그
//     Instance만 버린다(프로세스·포트·디스크 세션 유지). 다음 요청에서 Instance가
//     새로 만들어질 때 config를 디스크에서 다시 읽으므로, TUI를 exit 후 재진입한
//     것과 동일한 효과다. MCP/skill/agent를 새로 등록한 경우 이것으로 충분하다.
//     단, 서버가 열려 있는 SSE 스트림을 끊고 'server.instance.disposed'를 내보낸다.
//
// (B) 하드 재시작 = Native Host가 포트 점유 프로세스를 죽이고 다시 spawn
//     서버가 응답하지 않거나 상태가 깨졌을 때 쓴다. 포트가 바뀔 수 있다.

let _restartInProgress = false;
// 하드 재시작이 진행 중이면 그 Promise. ensureOpenCodeServer가 기다리는 데 쓴다.
let _hardRestartPromise = null;

function abortAllEventSources(reason) {
  const sessionIds = [...eventSources.keys()];
  for (const controller of eventSources.values()) {
    try { controller.abort(); } catch {}
  }
  eventSources.clear();
  if (sessionIds.length) {
    debugLog('INFO', `${reason}: aborted ${sessionIds.length} in-flight SSE connection(s)`);
  }
  return sessionIds;
}

// 재시작 직후 서버 상태를 다시 읽어 serverState/모델/cwd 캐시를 맞춘다.
// dispose 후 첫 요청에서 Instance가 재생성되므로, 여기서 미리 워밍업하는 효과도 있다.
async function resyncAfterRestart(port) {
  resetV2Catalog(port);
  const health = await checkServerHealth(port);
  serverState.port = port;
  serverState.available = health.available;
  serverState.version = health.version;
  serverState.apiVersion = health.apiVersion || null;
  serverState.lastCheckedAt = health.available ? Date.now() : 0;
  if (!health.available) return health;

  await syncModelFromServer(port).catch(() => {});
  _probedCwdPort = port;
  refreshServerCwd(port).catch(() => {});
  return health;
}

/**
 * (A) 소프트 재시작 - opencode Instance만 폐기해 설정을 다시 읽게 한다.
 */
async function restartServerInstance(sessionId = null) {
  const port = serverState.port;
  if (!port || !serverState.available) {
    return { success: false, error: '서버에 연결되어 있지 않습니다' };
  }
  if (_restartInProgress) {
    return { success: false, error: '이미 재시작이 진행 중입니다' };
  }

  _restartInProgress = true;
  try {
    const interrupted = abortAllEventSources('restart-instance');
    let response;
    if ((await apiFor(port)) === 'v2') {
      // v2: POST /api/location/reload는 열려 있는 모든 location을 내리고 다시 만든다(OpenAPI 2.3.2 설명 — 1.x dispose와
      // 같다). 대기 중인 권한·form은 취소된다(SW 쪽 보관분은 위 abortAllEventSources가 비운다). 세션 폴더 헤더를 붙여
      // 그 location이 열려 있게 한다. 전역 설정까지 다시 읽는지는 실측하지 못했다(하드 재시작은 확실하다).
      debugLog('INFO', `restart-instance: POST /api/location/reload on port ${port}`);
      response = await ocFetch(`http://127.0.0.1:${port}/api/location/reload`, {
        method: 'POST', headers: await sessionDirectoryHeaders(sessionId || currentSessionId, port)
      });
    } else {
      debugLog('INFO', `restart-instance: POST /global/dispose on port ${port}`);
      response = await ocFetch(`http://127.0.0.1:${port}/global/dispose`, { method: 'POST' });
    }
    if (!response.ok) {
      debugLog('ERROR', `restart-instance: dispose returned ${response.status}`);
      return { success: false, error: `dispose 실패: ${response.status}`, interrupted: interrupted.length };
    }

    const health = await resyncAfterRestart(port);
    debugLog('INFO', `restart-instance: done - port=${port}, healthy=${health.available}, version=${health.version}, interruptedSSE=${interrupted.length}`);

    return health.available
      ? { success: true, mode: 'soft', port, version: health.version, interrupted: interrupted.length }
      : { success: false, error: 'dispose 후 서버가 응답하지 않습니다', interrupted: interrupted.length };
  } catch (error) {
    debugLog('ERROR', `restart-instance: failed - ${error.message}`);
    return { success: false, error: error.message };
  } finally {
    _restartInProgress = false;
  }
}

/**
 * (B) 하드 재시작 - Native Host를 통해 서버 프로세스를 종료하고 다시 시작한다.
 */
async function hardRestartServer(requestedRuntime) {
  if (_restartInProgress) {
    return { success: false, error: '이미 재시작이 진행 중입니다' };
  }

  // 열려 있는 모든 사이드패널(다른 창 포함)이 입력을 막고 "재시작 중"을 표시하도록 알린다.
  const notify = (data) => chrome.runtime.sendMessage({ action: 'server-restart-state', ...data }).catch(() => {});
  const promise = runHardRestart(requestedRuntime);
  _hardRestartPromise = promise;
  notify({ restarting: true });
  let result;
  try {
    result = await promise;
    return result;
  } finally {
    _hardRestartPromise = null;
    notify({ restarting: false, success: !!result?.success, port: result?.port ?? null });
  }
}

async function runHardRestart(requestedRuntime) {
  if (_restartInProgress) {
    return { success: false, error: '이미 재시작이 진행 중입니다' };
  }

  _restartInProgress = true;
  const oldPort = serverState.port;
  try {
    // 서버가 Windows 네이티브인지 WSL인지에 따라 종료 방법이 달라진다. 확실치 않으므로
    // 힌트만 넘기고(host.js가 양쪽 다 시도한다) 실패 판정은 host.js가 포트로 확인한다.
    const { serverIsWSL } = await chrome.storage.local.get('serverIsWSL');
    const preferredRuntime = RUNTIME_PREFERENCES.includes(requestedRuntime)
      ? requestedRuntime
      : await getPreferredRuntime();
    const interrupted = abortAllEventSources('restart-server');
    serverState.available = false;
    serverState.lastCheckedAt = 0;

    debugLog('INFO', `restart-server: requesting native host restart - port=${oldPort}, isWSLHint=${serverIsWSL === true}, preferredRuntime=${preferredRuntime}, interruptedSSE=${interrupted.length}`);

    // 확장 서버인지 확인하지 못한 서버(다른 프로그램의 서버일 수 있음)는 죽이지 않고 새 확장 서버를 띄운다.
    const replaceOnly = serverIsManaged === false;
    if (replaceOnly) debugLog('WARN', `restart-server: port ${oldPort} is not a confirmed extension server - starting a new server instead of killing it`);

    let response;
    try {
      response = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, replaceOnly
        ? { action: 'start', preferredPort: DEFAULT_PORT, preferredRuntime, proxy: await getProxy(), auth: true }
        : {
          action: 'restart',
          port: oldPort,
          isWSL: serverIsWSL === true,
          preferredRuntime,
          proxy: await getProxy(),
          auth: true
        });
    } catch (error) {
      debugLog('ERROR', `restart-server: native messaging error - ${error.message}`);
      const reason = error.message?.includes('native messaging host not found') ? 'native-host-missing' : undefined;
      return { success: false, error: error.message, reason };
    }

    const attemptsStr = response?.attempts ? ` | attempts=${JSON.stringify(response.attempts)}` : '';
    if (response?.status !== 'success') {
      debugLog('ERROR', `restart-server: host error - ${response?.error}${attemptsStr}`);
      return { success: false, error: response?.error || '재시작 실패' };
    }
    if (typeof response.isWSL === 'boolean') {
      chrome.storage.local.set({ serverIsWSL: response.isWSL }).catch(() => {});
      serverState.runtime = response.isWSL ? 'wsl' : 'windows';
    }
    rememberServerPassword(response.port, response);
    // 재시작이 성공한 뒤에만 선택을 저장한다(실패하면 이전 설정이 유지된다).
    if (RUNTIME_PREFERENCES.includes(requestedRuntime)) {
      chrome.storage.local.set({ preferredRuntime: requestedRuntime }).catch(() => {});
    }

    const port = response.port ? await waitForServer(response.port) : null;
    if (!port) {
      serverState.available = false;
      debugLog('ERROR', `restart-server: server not reachable after restart${attemptsStr}`);
      return { success: false, error: '재시작 후 서버를 찾을 수 없습니다' };
    }

    await rememberManagedServer(port);
    const health = await resyncAfterRestart(port);

    // 포트가 바뀌었을 수 있다. 세션 자체는 서버 디스크에 남아 있으므로 유지하고
    // 캐시된 포트만 갱신한다.
    if (port !== oldPort) {
      for (const session of sessions.values()) session.port = port;
    }

    debugLog('INFO', `restart-server: done - oldPort=${oldPort}, newPort=${port}, version=${health.version}${attemptsStr}`);
    return { success: true, mode: 'hard', port, version: health.version, portChanged: port !== oldPort };
  } catch (error) {
    debugLog('ERROR', `restart-server: failed - ${error.message}`);
    return { success: false, error: error.message };
  } finally {
    _restartInProgress = false;
  }
}

/**
 * 새 세션에 쓸 기본 작업 폴더(chrome.storage.local.workingDirectory, 마지막으로 고른 폴더). 비어 있으면 서버 cwd.
 * 이미 있는 세션의 폴더는 getSessionDirectory로 구한다 — opencode는 세션을 만든 폴더에 세션을 고정하고,
 * 다른 x-opencode-directory 헤더로 보내도 원래 폴더에서 실행한다(1.19.5 실측, git/비git 모두).
 */
async function getWorkingDirectory() {
  try {
    const result = await chrome.storage.local.get('workingDirectory');
    return result.workingDirectory || '';
  } catch {
    return '';
  }
}

// 세션별 작업 폴더(서버가 세션 생성 때 고정한 session.directory). sessionId -> directory.
// 탭 A에서 폴더를 바꿔도 탭 B의 세션은 원래 폴더로 동작하므로, 프롬프트·상태 확인·권한 응답은 이 값으로 보낸다.
// (전역 값으로 보내면 상태가 다른 instance에서 조회돼 응답 중인 세션이 idle로 보인다.)
const SESSION_DIRS_KEY = 'sessionDirectories';
let sessionDirectories = new Map();
chrome.storage.session.get(SESSION_DIRS_KEY).then((data) => {
  if (data?.[SESSION_DIRS_KEY]) sessionDirectories = new Map([...data[SESSION_DIRS_KEY], ...sessionDirectories]);
}).catch(() => {});
function persistSessionDirectories() {
  chrome.storage.session.set({ [SESSION_DIRS_KEY]: [...sessionDirectories] }).catch(() => {});
}
function rememberSessionDirectory(sessionId, directory) {
  if (!sessionId || !directory || sessionDirectories.get(sessionId) === directory) return;
  sessionDirectories.set(sessionId, directory);
  persistSessionDirectories();
}
function forgetSessionDirectory(sessionId) {
  if (sessionDirectories.delete(sessionId)) persistSessionDirectories();
}

/** 세션의 작업 폴더. 모르면 GET /session/{id}의 directory로 확인하고, 그것도 안 되면 기본 폴더. */
async function getSessionDirectory(sessionId, port = null) {
  if (!sessionId) return getWorkingDirectory();
  if (sessionDirectories.has(sessionId)) return sessionDirectories.get(sessionId);
  const p = port ?? sessions.get(sessionId)?.port ?? serverState.port;
  if (p) {
    try {
      const v2 = (await apiFor(p)) === 'v2';
      const res = await ocFetch(`http://127.0.0.1:${p}${v2 ? '/api' : ''}/session/${encodeURIComponent(sessionId)}`, { signal: AbortSignal.timeout(3000) });
      if (res.ok) {
        const body = await res.json();
        // v2: { data: { location: { directory } } }
        const directory = v2 ? body?.data?.location?.directory : body?.directory;
        if (directory) {
          rememberSessionDirectory(sessionId, directory);
          return directory;
        }
      }
    } catch (e) {
      debugLog('WARN', `getSessionDirectory: lookup failed - sessionId=${sessionId}, error=${e.message}`);
    }
  }
  return getWorkingDirectory();
}

/** 두 경로가 같은 폴더인지(구분자·끝 슬래시 차이 무시, 드라이브 경로는 대소문자 무시). */
function sameDirectory(a, b) {
  const norm = (p) => {
    const v = (p || '').replace(/\\/g, '/').replace(/\/+$/, '');
    return /^[A-Za-z]:/.test(v) ? v.toLowerCase() : v;
  };
  return norm(a) === norm(b);
}

// 작업 폴더 즐겨찾기·최근·숨김(chrome.storage.local — 확장 업데이트로는 지워지지 않는다). lib/folder-list.mjs 참고.
const FOLDER_FAVORITES_KEY = 'folderFavorites';
const FOLDER_RECENT_KEY = 'folderRecent';
const FOLDER_HIDDEN_KEY = 'folderHidden';

/** 고른 폴더를 최근 목록 맨 앞에 넣고, 숨겨 둔 폴더였으면 숨김을 푼다. */
async function recordRecentFolder(path) {
  try {
    const key = folderKey(path);
    const store = await chrome.storage.local.get([FOLDER_RECENT_KEY, FOLDER_HIDDEN_KEY]);
    await chrome.storage.local.set({
      [FOLDER_RECENT_KEY]: pushRecent(store[FOLDER_RECENT_KEY], path),
      [FOLDER_HIDDEN_KEY]: (store[FOLDER_HIDDEN_KEY] || []).filter(h => folderKey(h) !== key)
    });
  } catch (e) {
    debugLog('WARN', `recordRecentFolder: ${e.message}`);
  }
}

/**
 * 폴더 instance별 목록(MCP·명령·skill·에이전트) 조회용 헤더: 세션의 폴더, 세션이 없으면 새 세션의 기본 폴더.
 * 프로젝트(.opencode/, opencode.json)의 항목은 그 폴더 instance에만 있어서, 헤더 없이 물으면
 * 서버 cwd 폴더 기준 목록이 와서 작업 폴더에 추가한 항목이 보이지 않는다(1.19.4 실측).
 */
async function sessionDirectoryHeaders(sessionId, port) {
  const dir = sessionId ? await getSessionDirectory(sessionId, port) : await getWorkingDirectory();
  const dirHeader = buildDirectoryHeader(dir);
  return dirHeader ? { 'x-opencode-directory': dirHeader } : {};
}

/**
 * x-opencode-directory 헤더 값 생성.
 * HTTP 헤더는 ISO-8859-1만 허용하므로 비-Latin 경로는 URL-encode 필요.
 */
function buildDirectoryHeader(workingDir) {
  if (!workingDir) return null;
  const isLatin = /^[\x00-\xFF]*$/.test(workingDir);
  return isLatin ? workingDir : encodeURIComponent(workingDir);
}

async function getDefaultDirectory() {
  // 1. 실측값 우선: SSE/probe로 확인된 실제 서버 cwd (형식이 확실함)
  try {
    const stored = await chrome.storage.local.get('serverCwd');
    if (stored.serverCwd) return stored.serverCwd;
  } catch {}

  // 2. Native host 추정값 (서버가 WSL인지 Windows 네이티브인지 모르는 상태의 fallback)
  try {
    const response = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, { action: 'get-home-dir' });
    if (response?.directory) return response.directory;
  } catch {}

  return '';
}

function isWindowsDrivePath(p) {
  return /^[A-Za-z]:[\\\/]/.test(p || '');
}

// Windows 경로(C:\...) → WSL 경로(/mnt/c/...) 변환
function toWSLPath(p) {
  if (!p) return '';
  // \\wsl$\<distro>\... 또는 \\wsl.localhost\<distro>\... : WSL 파일시스템을 직접 가리키는 UNC 경로
  const unc = p.match(/^\\\\(?:wsl\$|wsl\.localhost)\\[^\\]+(\\.*)?$/i);
  if (unc) {
    const rest = (unc[1] || '').replace(/\\/g, '/');
    return rest || '/';
  }
  const m = p.match(/^([A-Za-z]):[\\\/](.*)/);
  if (!m) return p.replace(/\\/g, '/');
  const drive = m[1].toLowerCase();
  const rest = m[2].replace(/\\/g, '/').replace(/\/$/, '');
  return `/mnt/${drive}/${rest}`;
}

/**
 * 연결된 opencode 서버가 POSIX(WSL)인지 Windows 네이티브인지 저장된 실측값으로 판별한다.
 * 반환: { serverIsPosix: true | false | null(알 수 없음), source }
 */
async function detectServerIsPosix() {
  let serverIsPosix = null;
  let source = 'unknown';
  try {
    const { serverCwd } = await chrome.storage.local.get('serverCwd');
    if (serverCwd) {
      serverIsPosix = !isWindowsDrivePath(serverCwd);
      source = `serverCwd=${serverCwd}`;
    }
  } catch {}

  if (serverIsPosix === null) {
    try {
      const { serverIsWSL } = await chrome.storage.local.get('serverIsWSL');
      if (typeof serverIsWSL === 'boolean') {
        serverIsPosix = serverIsWSL;
        source = `serverIsWSL=${serverIsWSL}`;
      }
    } catch {}
  }
  return { serverIsPosix, source };
}

/**
 * native host에 작업 디렉터리를 변환·검증시킨다 (host의 resolve-directory).
 * 반환: { checked: false } (host가 구버전이거나 호출 실패 → 검증 생략)
 *     | { checked: true, exists, path, converted, note }
 */
async function resolveDirectoryViaHost(rawPath) {
  const { serverIsPosix } = await detectServerIsPosix();
  const runtime = serverIsPosix === false ? 'windows' : 'wsl';
  try {
    const res = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, {
      action: 'resolve-directory', path: rawPath, runtime
    });
    if (res?.status === 'success' && typeof res.exists === 'boolean') {
      return { checked: true, exists: res.exists, path: res.path, converted: !!res.converted, note: res.note || null };
    }
    debugLog('WARN', `resolve-directory: 검증 생략 - ${res?.error || 'unexpected response'}`);
  } catch (e) {
    debugLog('WARN', `resolve-directory: 검증 생략 - ${e.message}`);
  }
  return { checked: false };
}

/**
 * Git 조회용 작업 디렉터리와 실행 환경(wsl | windows)을 결정한다.
 * 세션별 작업 폴더가 우선이며 없으면 기본 작업 폴더를 사용한다.
 */
async function resolveGitContext(message = {}) {
  let directory = typeof message.directory === 'string' && message.directory.trim() ? message.directory.trim() : '';
  if (!directory && message.sessionId) {
    directory = await getSessionDirectory(message.sessionId);
  }
  if (!directory) {
    directory = await getDefaultDirectory();
  }
  const { serverIsPosix } = await detectServerIsPosix();
  const runtime = serverIsPosix === false ? 'windows' : 'wsl';
  return { directory, runtime };
}

/**
 * Native Host의 읽기 전용 Git 액션을 호출한다.
 * 구버전 host(Unknown action)나 미설치 환경에서는 예외 대신 구조화된 오류 코드를 돌려준다.
 */
async function callNativeGit(action, message = {}, payload = {}) {
  const { directory, runtime } = await resolveGitContext(message);
  if (!directory) {
    return { status: 'success', isGit: false, errorCode: 'no-directory', error: '작업 폴더가 지정되지 않았습니다', directory: '', runtime };
  }
  try {
    const res = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, {
      action,
      directory,
      runtime,
      ...payload
    });
    if (!res) {
      return { status: 'error', errorCode: 'host-unavailable', error: 'Native Host 응답이 없습니다', directory, runtime };
    }
    if (res.error === 'Unknown action') {
      return { status: 'error', errorCode: 'host-outdated', error: 'Native Host 업데이트가 필요합니다', directory, runtime };
    }
    return { ...res, directory, runtime };
  } catch (e) {
    debugLog('WARN', `${action}: native host 호출 실패 - ${e.message}`);
    return { status: 'error', errorCode: 'host-unavailable', error: e.message, directory, runtime };
  }
}

/**
 * 사용자가 지정한 working directory를 "실제 실행 중인 opencode 서버"가 이해하는
 * 경로 포맷으로 정규화한다.
 *
 * host.js는 preferredRuntime 순서(기본 WSL 우선)로 opencode를 찾아 기동하므로 서버가
 * WSL일 수도 Windows일 수도 있다(native-host/host.js findOpenCodePath). 따라서 서버가 항상 WSL이라고 가정하고
 * C:\... 를 /mnt/c/... 로 강제 변환하면, Windows 네이티브로 뜬 서버에는 존재하지
 * 않는 경로를 보내게 되어 working directory 설정이 조용히 무시된다.
 *
 * 판단 우선순위:
 *   1. serverCwd (SSE/probe로 실측한 서버의 실제 cwd 포맷) — 가장 신뢰도 높음
 *   2. serverIsWSL (이번 세션에 native host가 직접 서버를 띄우며 기록한 값)
 *   3. 둘 다 모르면 변환하지 않음
 */
async function normalizeWorkingDirectory(rawPath) {
  if (!rawPath) return '';
  if (!isWindowsDrivePath(rawPath)) {
    return rawPath.replace(/\\/g, '/').replace(/\/$/, '');
  }

  const { serverIsPosix, source } = await detectServerIsPosix();

  if (serverIsPosix === true) {
    const converted = toWSLPath(rawPath);
    debugLog('INFO', `normalizeWorkingDirectory: WSL server (${source}) - ${rawPath} -> ${converted}`);
    return converted;
  }

  // false(Windows 네이티브 확인됨) 또는 null(알 수 없음) — 드라이브 경로 그대로 유지
  const normalized = rawPath.replace(/\\/g, '/').replace(/\/$/, '');
  const level = serverIsPosix === false ? 'INFO' : 'WARN';
  debugLog(level, `normalizeWorkingDirectory: native/unknown server (${source}) - keep drive path, ${rawPath} -> ${normalized}`);
  return normalized;
}

/**
 * /global/event SSE의 첫 이벤트에서 서버의 실제 directory 값을 즉시 한 번 조회한다.
 * 채팅 메시지를 보내기 전(=subscribeToEvents가 아직 안 붙기 전)에도 서버가 실제로
 * 어떤 경로 포맷을 쓰는지 알 수 있도록, 서버 연결이 확인되는 즉시 호출한다.
 */
async function probeServerDirectory(port) {
  if ((await apiFor(port)) === 'v2') {
    // v2: location을 지정하지 않으면 서버 cwd다(2.3.2 실측). SSE에는 서버 cwd가 실리지 않는다.
    try {
      const res = await ocFetch(`http://127.0.0.1:${port}/api/location`, { signal: AbortSignal.timeout(2000) });
      return res.ok ? (await res.json())?.directory || null : null;
    } catch {
      return null;
    }
  }
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 2000);
  try {
    const response = await ocFetch(`http://127.0.0.1:${port}/global/event`, { signal: controller.signal });
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const parts = pending.split('\n\n');
      pending = parts.pop();
      for (const part of parts) {
        for (const line of part.split('\n')) {
          if (!line.startsWith('data:')) continue;
          try {
            const raw = JSON.parse(line.slice(5).trim());
            if (raw.directory) {
              reader.cancel().catch(() => {});
              return raw.directory;
            }
          } catch {}
        }
      }
    }
  } catch {
    // 타임아웃/연결 실패 시 조용히 포기 (fallback은 normalizeWorkingDirectory 쪽에서 처리)
  } finally {
    clearTimeout(timeoutId);
  }
  return null;
}

// 서버가 보고한 cwd 형식으로 실행 환경 추정: C:\... → Windows, /... → WSL
function runtimeFromDirectory(directory) {
  if (!directory) return null;
  if (isWindowsDrivePath(directory)) return 'windows';
  return directory.startsWith('/') ? 'wsl' : null;
}

/**
 * cwd 프로브가 실패하거나 SW가 재시작돼 실행 환경을 모를 때의 폴백.
 * host의 server-info가 포트 리스너가 있는 쪽(windows/wsl)을 알려준다. powershell/wsl.exe를
 * 실행해 느리므로 백그라운드로만 호출하고, 동시에 여러 번 돌지 않게 한다.
 * 프로브 등으로 이미 확정된 값은 덮어쓰지 않는다.
 */
let _runtimeDetect = null;
function detectRuntimeFromHost(port) {
  if (_runtimeDetect) return _runtimeDetect;
  _runtimeDetect = (async () => {
    try {
      const info = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, { action: 'server-info', port });
      const side = info?.status === 'success' ? info.listener?.side : null;
      const runtime = side === 'wsl' || side === 'windows' ? side : null;
      if (!runtime) {
        debugLog('WARN', `detectRuntimeFromHost: listener side unknown - port=${port}`);
        return;
      }
      if (serverState.runtime || serverState.port !== port) return; // 그 사이 확정/변경됨
      serverState.runtime = runtime;
      chrome.storage.local.set({ serverIsWSL: runtime === 'wsl' }).catch(() => {});
      chrome.runtime.sendMessage({ action: 'server-runtime-updated', runtime, apiVersion: serverState.apiVersion || null }).catch(() => {});
      debugLog('INFO', `detectRuntimeFromHost: server runtime detected via host - ${runtime}`);
    } catch (e) {
      debugLog('WARN', `detectRuntimeFromHost: failed - ${e.message}`);
    } finally {
      _runtimeDetect = null;
    }
  })();
  return _runtimeDetect;
}

async function refreshServerCwd(port) {
  const directory = await probeServerDirectory(port);
  if (!directory) {
    debugLog('WARN', `refreshServerCwd: probe failed or timed out - port=${port}`);
    if (!serverState.runtime) detectRuntimeFromHost(port);
    return;
  }
  // 서버가 보고한 cwd 형식으로 실제 실행 환경을 확정한다(C:\ → Windows, / → WSL).
  const runtime = runtimeFromDirectory(directory);
  if (runtime && runtime !== serverState.runtime) {
    serverState.runtime = runtime;
    chrome.storage.local.set({ serverIsWSL: runtime === 'wsl' }).catch(() => {});
    chrome.runtime.sendMessage({ action: 'server-runtime-updated', runtime, apiVersion: serverState.apiVersion || null }).catch(() => {});
    debugLog('INFO', `refreshServerCwd: server runtime detected - ${runtime}`);
  }
  const { serverCwd } = await chrome.storage.local.get('serverCwd');
  if (serverCwd === directory) return;
  await chrome.storage.local.set({ serverCwd: directory }).catch(() => {});
  debugLog('INFO', `refreshServerCwd: server directory probed - ${directory}`);
  chrome.runtime.sendMessage({ action: 'default-directory-updated', directory }).catch(() => {});
}

// ============================================
// 세션 관리
// ============================================

/**
 * UUID 생성
 */
function generateUUID() {
  return 'xxxxxxxxxxxx4xxxyxxxxxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
}

// v2는 모델이 세션별이다(POST /api/session/{id}/model). 세션에 마지막으로 적용한 모델을 기억해 바뀔 때만 보낸다.
const v2SessionModels = new Map(); // sessionId -> 'providerID/modelID'
const v2ModelRef = (m) => ({ id: m.modelID, providerID: m.providerID });
const v2ModelKey = (m) => `${m.providerID}/${m.modelID}`;

/** v2: 선택한 모델을 세션에 적용한다(다를 때만). 실패해도 전송은 서버 기본 모델로 진행한다. */
async function ensureV2SessionModel(port, sessionId) {
  if (!selectedModel || v2SessionModels.get(sessionId) === v2ModelKey(selectedModel)) return;
  try {
    const res = await ocFetch(`http://127.0.0.1:${port}/api/session/${encodeURIComponent(sessionId)}/model`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: v2ModelRef(selectedModel) }),
      signal: AbortSignal.timeout(5000)
    });
    if (res.ok) v2SessionModels.set(sessionId, v2ModelKey(selectedModel));
    else debugLog('WARN', `ensureV2SessionModel: status=${res.status} - sessionId=${sessionId}, model=${v2ModelKey(selectedModel)}`);
  } catch (e) {
    debugLog('WARN', `ensureV2SessionModel: ${e.message} - sessionId=${sessionId}`);
  }
}

/**
 * 새 세션 생성
 */
async function createSession(title = 'New Chat') {
  const port = await ensureOpenCodeServer();
  if (!port) {
    throw new Error('OpenCode 서버 연결 실패');
  }

  try {
    const headers = { 'Content-Type': 'application/json' };
    const workingDir = await getWorkingDirectory();
    const dirHeader = buildDirectoryHeader(workingDir);
    if (dirHeader) {
      headers['x-opencode-directory'] = dirHeader;
      debugLog('INFO', `createSession: x-opencode-directory set - dir=${workingDir}, encoded=${dirHeader !== workingDir}`);
    }

    // v2: 작업 폴더는 location으로 세션에 고정한다(헤더도 동작하지만 생성 시 명시한다). 모델은 세션별이다.
    // 없는 폴더로도 200으로 만들어지므로 폴더 확인은 set-working-directory의 resolve-directory가 맡는다(2.3.2 실측).
    const v2 = (await apiFor(port)) === 'v2';
    const response = await ocFetch(`http://127.0.0.1:${port}${v2 ? '/api' : ''}/session`, {
      method: 'POST',
      headers,
      body: JSON.stringify(v2
        ? { title, ...(workingDir && { location: { directory: workingDir } }), ...(selectedModel && { model: v2ModelRef(selectedModel) }) }
        : { title })
    });

    if (!response.ok) {
      throw new Error(`세션 생성 실패: ${response.status}`);
    }

    const raw = await response.json();
    const sessionData = v2 ? { id: raw?.data?.id, directory: raw?.data?.location?.directory } : raw;
    const sessionId = sessionData.id || sessionData.session?.id;
    if (v2 && sessionId && selectedModel) v2SessionModels.set(sessionId, v2ModelKey(selectedModel));

    if (!sessionId) {
      throw new Error('세션 ID를 찾을 수 없음');
    }

    sessions.set(sessionId, {
      id: sessionId,
      created: Date.now(),
      port: port,
      active: true
    });
    rememberSessionDirectory(sessionId, sessionData.directory || workingDir);

    console.log(`세션 생성 완료: ${sessionId}`);
    return sessionId;
  } catch (error) {
    debugLog('ERROR', `Session create failed - ${error.message}`);
    console.error('세션 생성 오류:', error);
    throw error;
  }
}

/**
 * 탭과의 연결이 끝난 세션을 정리한다(탭 닫기·작업 폴더 변경). TUI처럼 서버의 세션(대화 기록)은 지우지 않으므로
 * /sessions로 이어갈 수 있고, 불러오면 그 세션의 원래 폴더가 적용된다. 응답 중이었다면 중단한다
 * (TUI를 종료하면 진행 중인 작업도 멈춘다. 아무도 보지 않는 응답이 서버에서 계속 돌지 않게).
 */
async function releaseSession(sessionId, reason) {
  if (eventSources.has(sessionId)) {
    stopPromptStream(sessionId);
    const port = sessions.get(sessionId)?.port ?? serverState.port;
    if (port) await abortServerSession(port, sessionId);
  }
  pendingInteractions.delete(sessionId);
  debugLog('INFO', `Session released (${reason}) - sessionId=${sessionId}, kept on server`);
}

/**
 * 프롬프트에 붙일 현재 페이지 정보의 범위 (chrome.storage.local.pageContext)
 *  - 'off'   : 아무것도 붙이지 않음
 *  - 'basic' : 제목·URL (기본값)
 *  - 'full'  : 제목·URL + 브라우저에서 읽은 본문(Readability → main → body, PAGE_BODY_MAX_CHARS까지) + 선택한 텍스트.
 *              페이지를 읽으려면 선택적 호스트 권한(<all_urls> 또는 그 사이트)이 필요하고, 사이드패널에서 사용자가 허용한다.
 * 이 전역 값보다 우선하는 것: 빠른 실행 버튼·"브라우저 기준으로 읽기"의 일회성 읽기(readPage),
 * 세션별 설정 storage.session.sessionPageContext[sessionId](= 'full', webfetch 실패 카드의 "이 세션에서 계속").
 */
const PAGE_CONTEXT_MODES = ['off', 'basic', 'full'];

// 프롬프트 앞에 붙이는 페이지 정보 머리말. sidepanel.js PAGE_CONTEXT_* 패턴과 반드시 같이 고친다.
// 본문·선택 텍스트는 빈 줄을 포함하므로 <page-content>/<selected-text> 태그로 감싸 끝을 표시한다(히스토리 복원 때 벗겨낸다).
const PAGE_CONTEXT_LABELS = {
  ko: { header: '현재 페이지 정보:', title: '제목:', body: '페이지 본문(브라우저에서 읽음):', bodyTruncated: '페이지 본문(브라우저에서 읽음, 앞 {n}자만):', selection: '선택한 텍스트:' },
  en: { header: 'Current page:', title: 'Title:', body: 'Page content (read from the browser):', bodyTruncated: 'Page content (read from the browser, first {n} characters):', selection: 'Selected text:' }
};
const PAGE_SECTION_TAGS = { body: 'page-content', selection: 'selected-text' };

/** 태그로 감쌀 내용에 닫는 태그가 들어 있으면 끝 표시가 어긋나므로 무력화한다. */
function wrapPageSection(tag, label, text) {
  const safe = String(text).replace(/<(\/?)\s*(page-content|selected-text)\b([^>]*)>/gi, '<$1 $2$3>');
  return `${label}\n<${tag}>\n${safe}\n</${tag}>\n\n`;
}

async function getUiLang() {
  try {
    return (await chrome.storage.local.get('lang')).lang === 'en' ? 'en' : 'ko';
  } catch {
    return 'ko';
  }
}
/** 응답 제한 시간(ms). 0이면 제한 없음. */
async function getResponseTimeoutMs() {
  try {
    const { responseTimeoutMin } = await chrome.storage.local.get('responseTimeoutMin');
    const min = Number(responseTimeoutMin);
    return RESPONSE_TIMEOUT_CHOICES_MIN.includes(min) ? min * RESPONSE_TIMEOUT_UNIT_MS : 0;
  } catch {
    return 0;
  }
}
async function getPageContextMode() {
  try {
    const { pageContext } = await chrome.storage.local.get('pageContext');
    return PAGE_CONTEXT_MODES.includes(pageContext) ? pageContext : 'basic';
  } catch {
    return 'basic';
  }
}

/** 세션별 페이지 정보 범위('full'만 둔다). 없으면 null → 전역 설정을 따른다. */
async function getSessionPageContext(sessionId) {
  if (!sessionId) return null;
  try {
    const { sessionPageContext } = await chrome.storage.session.get('sessionPageContext');
    return sessionPageContext?.[sessionId] === 'full' ? 'full' : null;
  } catch {
    return null;
  }
}

// 탭 안에서 실행되는 함수 — 바깥 스코프를 참조할 수 없다(executeScript가 직렬화해 주입).
// 먼저 주입한 lib/Readability.js의 전역 Readability가 같은 isolated world에 있으면 그것으로 본문을 고른다.
function readPageContentInTab(maxChars, minChars) {
  const sel = (window.getSelection()?.toString() || '').trim();
  const BLOCKS = 'p,div,section,article,header,footer,aside,nav,main,h1,h2,h3,h4,h5,h6,li,dt,dd,tr,pre,blockquote,figcaption,table,ul,ol';
  // HTML 조각을 줄바꿈이 살아 있는 텍스트로 바꾼다. DOMParser 문서는 스크립트를 실행하지 않고 이미지도 받지 않는다.
  const htmlToText = (html) => {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    doc.querySelectorAll('script,style,noscript,template').forEach((el) => el.remove());
    doc.querySelectorAll('br').forEach((el) => el.replaceWith('\n'));
    doc.querySelectorAll(BLOCKS).forEach((el) => { el.before('\n'); el.after('\n'); });
    doc.querySelectorAll('h1,h2,h3,h4,h5,h6').forEach((el) => el.prepend('#'.repeat(Number(el.tagName[1])) + ' '));
    doc.querySelectorAll('li').forEach((el) => el.prepend('- '));
    return doc.body ? doc.body.textContent : '';
  };
  const tidy = (text) => String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\u00a0]+/g, ' ')
    .split('\n').map((l) => l.trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  let text = '';
  let source = '';
  try {
    if (typeof Readability === 'function') {
      // Readability는 넘긴 문서를 고치므로 복제본을 넘긴다.
      const article = new Readability(document.cloneNode(true), { charThreshold: minChars }).parse();
      const t = tidy(article?.content ? htmlToText(article.content) : article?.textContent);
      if (t.length >= minChars) { text = t; source = 'readability'; }
    }
  } catch (e) { /* 다음 방법으로 */ }
  if (!text) {
    const main = document.querySelector('main, [role="main"], article');
    const t = tidy(main?.innerText);
    if (t.length >= minChars) { text = t; source = 'main'; }
  }
  if (!text) {
    text = tidy(document.body?.innerText);
    source = 'body';
  }
  const length = text.length;
  const truncated = length > maxChars;
  return {
    text: truncated ? text.slice(0, maxChars) : text,
    source,
    length,
    truncated,
    tooShort: length < minChars,
    selectedText: sel ? sel.slice(0, 20000) : null
  };
}

async function loadQuickActions() {
  try {
    return normalizeQuickActions((await chrome.storage.local.get('quickActions')).quickActions);
  } catch {
    return normalizeQuickActions(undefined);
  }
}

/** 저장하고 모든 사이드패널에 알린다(다른 창·탭의 패널도 버튼을 다시 그린다). */
async function storeQuickActions(list) {
  await chrome.storage.local.set({ quickActions: list });
  chrome.runtime.sendMessage({ action: 'quick-actions-updated' }).catch(() => {});
}

/** 활성 탭에 Readability를 넣고 본문을 읽는다. 권한이 없거나 읽을 수 없는 페이지(chrome://, Web Store 등)면 예외. */
async function readPageContent(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['lib/Readability.js'] });
  } catch (e) {
    // Readability 없이도 main/body로 읽을 수 있으므로 계속한다(권한 문제면 아래 호출도 실패한다).
    debugLog('INFO', `Readability inject failed - ${e.message}`);
  }
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId },
    func: readPageContentInTab,
    args: [PAGE_BODY_MAX_CHARS, PAGE_BODY_MIN_CHARS]
  });
  if (!injection?.result) throw new Error('no result');
  return injection.result;
}

// ============================================
// JIRA 이슈 관계 조회 (설계: docs/visualize_jira_markmap_plan.md §3)
// ============================================

// 탭 안에서 실행되는 함수 — 바깥 스코프를 참조할 수 없다(executeScript가 직렬화해 주입).
// 열린 JIRA 탭의 로그인을 그대로 쓰고 GET만 보낸다. 결과의 정리·그래프화는 lib/jira-graph.mjs가 한다.
async function fetchJiraInTab(startKey, limits, fieldCache) {
  const KEY_RE = /^[A-Z][A-Z0-9_]*-\d+$/;
  if (!document.querySelector('meta[name^="ajs-"]')) return { ok: false, reason: 'not-jira' };

  const meta = document.querySelector('meta[name="ajs-context-path"]')?.getAttribute('content');
  let context = typeof meta === 'string' ? meta : (location.pathname.match(/^(.*?)\/(?:browse|projects)\//)?.[1] || '');
  context = context.replace(/\/+$/, '');
  // origin 뒤에 붙였을 때 다른 호스트가 되는 값(@host, //host 등)은 쓰지 않는다
  if (context && !/^(\/[A-Za-z0-9._~-]+)+$/.test(context)) context = '';
  const base = location.origin + context;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limits.timeoutMs);
  let requests = 0;
  let partial = null; // 시작 이슈를 읽은 뒤의 실패: 'timeout' | 'budget' | 'auth' | 'http'

  const get = async (path) => {
    if (controller.signal.aborted) return { error: 'timeout' };
    if (requests >= limits.maxRequests) return { error: 'budget' };
    requests++;
    try {
      const res = await fetch(base + path, { method: 'GET', headers: { Accept: 'application/json' }, signal: controller.signal });
      if (res.status === 401 || res.status === 403 || res.redirected) return { error: 'auth', status: res.status };
      if (res.status === 404) return { error: 'not-found', status: 404 };
      if (!res.ok) return { error: 'http', status: res.status };
      // JSON이 아닌 200은 SSO 로그인 화면으로 본다
      if (!/json/i.test(res.headers.get('content-type') || '')) return { error: 'auth', status: res.status };
      return { body: await res.json() };
    } catch (e) {
      // SSO가 다른 도메인이면 리다이렉트가 CORS로 막혀 예외가 난다
      return { error: controller.signal.aborted ? 'timeout' : 'auth' };
    }
  };

  try {
    let fieldIds = fieldCache?.[base];
    if (!fieldIds) {
      const res = await get('/rest/api/2/field');
      if (res.error === 'auth' || res.error === 'timeout') return { ok: false, reason: res.error };
      if (Array.isArray(res.body)) {
        const find = (type, name) => {
          const hit = res.body.find((f) => String(f?.schema?.custom || '').endsWith(type))
            || res.body.find((f) => name.test(f?.name || ''));
          return /^customfield_\d+$/.test(hit?.id || '') ? hit.id : null;
        };
        fieldIds = {
          epicLink: find(':gh-epic-link', /^epic link$/i),
          epicName: find(':gh-epic-label', /^epic name$/i),
          parentLink: find(':jpo-custom-field-parent', /^parent link$/i),
        };
      }
    }
    const ids = fieldIds || {};
    const wanted = ['summary', 'status', 'issuetype', 'priority', 'issuelinks', 'subtasks', 'parent',
      ids.epicLink, ids.epicName, ids.parentLink].filter(Boolean);
    const fields = wanted.join(',');
    const pick = (raw) => ({
      key: raw.key,
      fields: Object.fromEntries(wanted.filter((n) => raw.fields?.[n] != null).map((n) => [n, raw.fields[n]])),
    });

    const issues = new Map();
    const unseen = [];
    const fieldKey = (v) => (typeof v === 'string' ? v : v?.key || v?.data?.key);
    // lib/jira-graph.mjs relationsOf와 같은 순서. [키, 요약이 딸려 왔는지]
    const neighbors = (raw) => {
      const f = raw.fields;
      const out = [];
      const add = (key, brief) => { if (KEY_RE.test(key || '') && key !== raw.key) out.push([key, !!brief?.fields]); };
      for (const l of Array.isArray(f.issuelinks) ? f.issuelinks : []) {
        const other = l?.outwardIssue || l?.inwardIssue;
        add(other?.key, other);
      }
      for (const s of Array.isArray(f.subtasks) ? f.subtasks : []) add(s?.key, s);
      add(f.parent?.key, f.parent);
      for (const id of [ids.epicLink, ids.parentLink]) if (id) add(fieldKey(f[id]), null);
      return out;
    };

    const first = await get(`/rest/api/2/issue/${startKey}?fields=${fields}`);
    if (first.error) return { ok: false, reason: first.error, status: first.status };
    if (!first.body?.fields) return { ok: false, reason: 'http' };
    const start = pick({ ...first.body, key: startKey });
    issues.set(startKey, start);

    const fail = (error) => { if (error !== 'not-found' && !partial) partial = error; };
    const single = async (key) => {
      const res = await get(`/rest/api/2/issue/${key}?fields=${fields}`);
      if (res.body?.fields) issues.set(key, pick({ ...res.body, key }));
      else if (res.error === 'not-found') unseen.push(key);
      else fail(res.error);
    };
    const batch = async (keys) => {
      for (let i = 0; i < keys.length; i += limits.batchKeys) {
        const chunk = keys.slice(i, i + limits.batchKeys);
        const jql = encodeURIComponent(`key in (${chunk.map((k) => `"${k}"`).join(',')})`);
        const res = await get(`/rest/api/2/search?jql=${jql}&fields=${fields}&maxResults=50&validateQuery=false`);
        if (res.error === 'http' && res.status === 400) {
          // 권한 없는 이슈가 섞이면 400을 주는 설정 — 하나씩, 동시 4개까지
          const queue = [...chunk];
          await Promise.all(Array.from({ length: 4 }, async () => {
            while (queue.length) await single(queue.shift());
          }));
        } else if (res.error) {
          fail(res.error);
        } else {
          for (const raw of res.body?.issues || []) if (raw?.fields && chunk.includes(raw.key)) issues.set(raw.key, pick(raw));
          unseen.push(...chunk.filter((k) => !issues.has(k)));
        }
      }
    };

    // 시작 이슈가 에픽이면 하위 이슈도 읽는다
    const epicChildren = [];
    let epicMore = 0;
    const isEpic = /^(epic|에픽)$/i.test(start.fields.issuetype?.name || '') || !!(ids.epicName && start.fields[ids.epicName]);
    if (isEpic && ids.epicLink) {
      const jql = encodeURIComponent(`cf[${ids.epicLink.replace(/\D/g, '')}] = "${startKey}"`);
      const res = await get(`/rest/api/2/search?jql=${jql}&fields=${fields}&maxResults=${limits.maxIssues}&validateQuery=false`);
      if (res.error) fail(res.error);
      for (const raw of res.body?.issues || []) {
        if (!raw?.fields || !KEY_RE.test(raw.key) || raw.key === startKey) continue;
        issues.set(raw.key, pick(raw));
        epicChildren.push(pick(raw));
      }
      epicMore = Math.max(0, (Number(res.body?.total) || 0) - (res.body?.issues?.length || 0));
    }

    // 1단계: 상한 안의 이웃만 읽는다
    const seen = new Set([startKey]);
    const take = (keys) => keys.filter(([key]) => {
      if (seen.has(key) || seen.size >= limits.maxIssues) return false;
      seen.add(key);
      return true;
    });
    const level1 = take([...neighbors(start), ...epicChildren.map((c) => [c.key, true])]);
    await batch(level1.map(([key]) => key).filter((key) => !issues.has(key)));

    // 2단계: 펼치지 않는다. 요약이 딸려 오지 않은 것(에픽·상위 키만 있는 것)만 더 읽는다
    const hasBrief = new Map();
    const next = [];
    for (const [key] of level1) {
      if (!issues.has(key)) continue;
      for (const [other, brief] of neighbors(issues.get(key))) {
        next.push([other, brief]);
        if (brief) hasBrief.set(other, true);
      }
    }
    await batch(take(next).map(([key]) => key).filter((key) => !hasBrief.has(key) && !issues.has(key)));

    return {
      ok: true, key: startKey, base, fieldIds: ids, fieldsFound: !!fieldIds,
      issues: [...issues.values()], epicChildren, epicMore, unseen, partial,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 마지막 메시지 id(관계도를 다시 그릴 위치). v2는 최신 소량만 조회하고, 실패 시 null. */
async function lastMessagePosition(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) return { afterId: null, atStart: false };
  try {
    const signal = AbortSignal.timeout(3000);
    if ((await apiFor(session.port)) === 'v2') {
      const res = await ocFetch(`http://127.0.0.1:${session.port}/api/session/${encodeURIComponent(sessionId)}/message?limit=10`, { signal });
      if (!res.ok) return { afterId: null, atStart: false };
      const body = await res.json();
      const page = Array.isArray(body?.data) ? body.data : [];
      if (page.length === 0) return { afterId: null, atStart: true };
      const flat = flattenV2History(page.slice().reverse());
      const last = flat.at(-1);
      return { afterId: last?.id || null, atStart: !last };
    }
    const res = await ocFetch(`http://127.0.0.1:${session.port}/session/${sessionId}/message`, { signal });
    if (!res.ok) return { afterId: null, atStart: false };
    const raw = await res.json();
    const items = (Array.isArray(raw) ? raw : []).filter((m) => m.info?.role === 'user' || m.info?.role === 'assistant');
    const last = items.at(-1);
    return { afterId: last?.info?.id || null, atStart: !last };
  } catch {
    return { afterId: null, atStart: false };
  }
}

/**
 * 탭의 JIRA에서 관계를 읽어 그래프를 만들고 세션에 보관한다.
 * replaceId가 있으면(↻) 그 항목의 이슈를 다시 읽어 같은 자리의 것을 바꾼다. opencode 서버와 AI에는 보내지 않는다.
 * @returns {{ success: true, entry } | { success: false, reason: string }}
 */
async function getJiraGraph({ tabId, sessionId, url, replaceId = null }) {
  if (tabId == null || !sessionId) return { success: false, reason: 'inject' };
  await jiraGraphsLoaded;
  const previous = replaceId ? jiraGraphs.find((g) => g.id === replaceId && g.sessionId === sessionId) : null;
  if (replaceId && !previous) return { success: false, reason: 'gone' };
  let key;
  if (previous) {
    key = previous.graph.key;
    let same = false;
    try { same = new URL(url).origin === new URL(previous.graph.base).origin; } catch { /* 아래에서 거절 */ }
    if (!same) return { success: false, reason: 'other-site' };
  } else {
    key = parseIssueKeyFromUrl(url);
  }
  if (!isIssueKey(key)) return { success: false, reason: 'not-jira' };
  if (jiraInFlight.has(sessionId)) return { success: false, reason: 'busy' };
  jiraInFlight.add(sessionId);
  try {
    const cache = (await chrome.storage.session.get(JIRA_FIELDS_KEY).catch(() => ({})))?.[JIRA_FIELDS_KEY] || {};
    let data;
    try {
      const [injection] = await chrome.scripting.executeScript({
        target: { tabId },
        func: fetchJiraInTab,
        args: [key, { timeoutMs: JIRA_TIMEOUT_MS, maxRequests: JIRA_MAX_REQUESTS, maxIssues: JIRA_MAX_ISSUES, batchKeys: JIRA_BATCH_KEYS }, cache],
      });
      data = injection?.result;
    } catch (e) {
      debugLog('WARN', `jira: inject failed - ${e.message}`);
      return { success: false, reason: 'inject' };
    }
    if (!data?.ok) {
      const reason = data?.reason || 'inject';
      if (reason !== 'not-jira') debugLog('WARN', `jira: ${key} failed - ${reason}${data?.status ? ` (${data.status})` : ''}`);
      return { success: false, reason };
    }
    if (data.fieldsFound) {
      await chrome.storage.session.set({ [JIRA_FIELDS_KEY]: { ...cache, [data.base]: data.fieldIds } }).catch(() => {});
    }
    const graph = buildJiraGraph(data);
    debugLog('INFO', `jira: ${key} - issues=${graph.nodes.length}, edges=${graph.edges.length}, more=${graph.more}, partial=${graph.partial || 'no'}`);
    // 관계를 다 못 읽어 비어 있는 것은 "관계 없음"이 아니라 실패다
    if (!hasRelations(graph)) return { success: false, reason: graph.partial || 'no-relations' };
    const position = previous ? null : await lastMessagePosition(sessionId);
    const entry = previous
      ? { ...previous, graph }
      : { id: generateUUID(), sessionId, ...position, graph };
    await storeJiraGraph(entry);
    return { success: true, entry };
  } catch (e) {
    debugLog('ERROR', `jira: ${key} failed - ${e.message}`);
    return { success: false, reason: 'http' };
  } finally {
    jiraInFlight.delete(sessionId);
  }
}

// 탭 안에서 실행되는 JIRA 내용 조회 함수 — 바깥 스코프를 참조할 수 없다(executeScript가 직렬화해 주입).
// 2단계 IPC(Fast Graph First): 시작 이슈의 본문·댓글·변경 이력·선택 텍스트만 읽어 탭 안에서 선필터링·절삭한다.
async function fetchJiraContentInTab(startKey, limits) {
  const KEY_RE = /^[A-Z][A-Z0-9_]*-\d+$/;
  if (!KEY_RE.test(startKey || '')) return { ok: false, reason: 'not-found' };
  if (!document.querySelector('meta[name^="ajs-"]')) return { ok: false, reason: 'not-jira' };

  const meta = document.querySelector('meta[name="ajs-context-path"]')?.getAttribute('content');
  let context = typeof meta === 'string' ? meta : (location.pathname.match(/^(.*?)\/(?:browse|projects)\//)?.[1] || '');
  context = context.replace(/\/+$/, '');
  if (context && !/^(\/[A-Za-z0-9._~-]+)+$/.test(context)) context = '';
  const base = location.origin + context;

  const deadline = Date.now() + limits.timeoutMs;
  const get = async (path, timeoutMs) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { error: 'timeout' };
    const budget = Math.max(1, Math.min(timeoutMs || remaining, remaining));
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), budget);
    try {
      const res = await fetch(base + path, { method: 'GET', headers: { Accept: 'application/json' }, signal: ctrl.signal });
      if (res.status === 401 || res.status === 403 || res.redirected) return { error: 'auth', status: res.status };
      if (res.status === 404) return { error: 'not-found', status: 404 };
      if (!res.ok) return { error: 'http', status: res.status };
      if (!/json/i.test(res.headers.get('content-type') || '')) return { error: 'auth', status: res.status };
      return { body: await res.json() };
    } catch {
      return { error: ctrl.signal.aborted ? 'timeout' : 'auth' };
    } finally {
      clearTimeout(timer);
    }
  };

  const cutMid = (text, max) => {
    const s = String(text ?? '');
    if (s.length <= max) return s;
    const head = Math.floor((max - 32) * 0.7);
    const tail = Math.max(0, max - 32 - head);
    const omitted = s.length - head - tail;
    return `${s.slice(0, head)}\n…(중략 ${omitted}자)…\n${tail > 0 ? s.slice(s.length - tail) : ''}`;
  };

  const fields = 'summary,status,issuetype,priority,resolution,assignee,reporter,created,updated,labels,components,description,comment';
  let res = await get(`/rest/api/2/issue/${startKey}?fields=${fields}&expand=changelog`, limits.changelogTimeoutMs);
  if (res.error === 'timeout' || res.error === 'http') {
    // expand=changelog가 느리거나 크거나 400/413/500을 주면 changelog 없이 1회 재시도한다
    res = await get(`/rest/api/2/issue/${startKey}?fields=${fields}`, limits.timeoutMs);
  }
  if (res.error) return { ok: false, reason: res.error, status: res.status };
  const raw = res.body;
  if (!raw?.fields) return { ok: false, reason: 'http' };

  const f = raw.fields;
  const tracked = { status: true, resolution: true, assignee: true };
  const histories = Array.isArray(raw.changelog?.histories) ? raw.changelog.histories : [];
  const changes = [];
  for (const h of histories) {
    const items = Array.isArray(h?.items) ? h.items : [];
    const created = typeof h?.created === 'string' ? h.created : '';
    const author = typeof h?.author?.displayName === 'string' ? h.author.displayName : (typeof h?.author?.name === 'string' ? h.author.name : '');
    for (const item of items) {
      const field = typeof item?.field === 'string' ? item.field.toLowerCase() : '';
      if (!tracked[field]) continue;
      changes.push({
        created,
        author,
        field,
        from: typeof item?.fromString === 'string' ? item.fromString : String(item?.from ?? ''),
        to: typeof item?.toString === 'string' ? item.toString : String(item?.to ?? ''),
      });
    }
  }
  changes.sort((a, b) => (Date.parse(a.created) || 0) - (Date.parse(b.created) || 0));
  const changelog = changes.length > 20 ? [changes[0], ...changes.slice(-19)] : changes;

  const commentObj = f.comment && typeof f.comment === 'object' ? f.comment : {};
  const baseComments = Array.isArray(commentObj.comments) ? commentObj.comments : [];
  const reportedTotal = typeof commentObj.total === 'number' ? commentObj.total : baseComments.length;
  let allComments = baseComments;
  // Server/DC 관리 설정에 따라 정렬 방향이 다를 수 있어, 오름차순일 때만 끝(최신) 구간을 1회 추가 조회한다
  if (reportedTotal > baseComments.length && baseComments.length >= 2) {
    const firstTs = Date.parse(baseComments[0]?.created) || 0;
    const lastTs = Date.parse(baseComments[baseComments.length - 1]?.created) || 0;
    if (firstTs <= lastTs) {
      const startAt = Math.max(0, reportedTotal - 20);
      const extra = await get(`/rest/api/2/issue/${startKey}/comment?startAt=${startAt}&maxResults=20`, 5000);
      if (Array.isArray(extra.body?.comments)) allComments = [...baseComments, ...extra.body.comments];
    }
  }
  const byId = new Map();
  let anon = 0;
  for (const c of allComments) {
    if (!c || typeof c !== 'object') continue;
    const id = c.id != null && String(c.id) !== '' ? `id:${c.id}` : `anon:${anon++}`;
    byId.set(id, {
      id: c.id != null ? String(c.id) : id,
      created: typeof c.created === 'string' ? c.created : '',
      author: typeof c.author?.displayName === 'string' ? c.author.displayName : (typeof c.author?.name === 'string' ? c.author.name : ''),
      body: typeof c.body === 'string' ? cutMid(c.body, 4000) : '',
    });
  }
  const sortedComments = [...byId.values()].sort((a, b) => (Date.parse(a.created) || 0) - (Date.parse(b.created) || 0));
  const pickedComments = sortedComments.length > 25
    ? [...sortedComments.slice(0, 2), ...sortedComments.slice(-23)]
    : sortedComments;

  const sel = (typeof window !== 'undefined' ? window.getSelection?.()?.toString() : '') || '';
  const selectedText = sel.trim() ? sel.trim().slice(0, 20000) : null;

  const pickPerson = (p) => (p && typeof p === 'object' ? { displayName: typeof p.displayName === 'string' ? p.displayName : '', name: typeof p.name === 'string' ? p.name : '' } : null);
  return {
    ok: true,
    base,
    selectedText,
    issue: {
      key: startKey,
      changelog,
      fields: {
        summary: typeof f.summary === 'string' ? f.summary : '',
        status: f.status?.name ? { name: String(f.status.name) } : null,
        issuetype: f.issuetype?.name ? { name: String(f.issuetype.name) } : null,
        priority: f.priority?.name ? { name: String(f.priority.name) } : null,
        resolution: f.resolution?.name ? { name: String(f.resolution.name) } : null,
        assignee: pickPerson(f.assignee),
        reporter: pickPerson(f.reporter),
        created: typeof f.created === 'string' ? f.created : '',
        updated: typeof f.updated === 'string' ? f.updated : '',
        labels: Array.isArray(f.labels) ? f.labels.filter((x) => typeof x === 'string') : [],
        components: Array.isArray(f.components) ? f.components.map((c) => (c?.name ? { name: String(c.name) } : null)).filter(Boolean) : [],
        description: typeof f.description === 'string' ? cutMid(f.description, 24000) : '',
        comment: { total: Math.max(reportedTotal, sortedComments.length), comments: pickedComments },
      },
    },
  };
}

/** 2단계 IPC: 시작 이슈의 본문·댓글·변경 이력·선택 텍스트를 읽어 AI 전달용 컨텍스트(일회성)를 만든다. */
async function getJiraContent({ tabId, url, graph = null }) {
  if (tabId == null) return { success: false, reason: 'inject' };
  const key = parseIssueKeyFromUrl(url) || (isIssueKey(graph?.key) ? graph.key : null);
  if (!isIssueKey(key)) return { success: false, reason: 'not-jira' };
  let data;
  try {
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId },
      func: fetchJiraContentInTab,
      args: [key, { timeoutMs: JIRA_CONTENT_TIMEOUT_MS, changelogTimeoutMs: JIRA_CHANGELOG_TIMEOUT_MS }],
    });
    data = injection?.result;
  } catch (e) {
    debugLog('WARN', `jira content: inject failed - ${e.message}`);
    return { success: false, reason: 'inject' };
  }
  if (!data?.ok) {
    const reason = data?.reason || 'inject';
    if (reason !== 'not-jira') debugLog('WARN', `jira content: ${key} failed - ${reason}${data?.status ? ` (${data.status})` : ''}`);
    return { success: false, reason };
  }
  const jiraContext = buildJiraContext({
    issue: data.issue,
    graph,
    base: data.base,
    url,
    selectedText: data.selectedText,
    maxChars: JIRA_CONTEXT_MAX_CHARS,
  });
  debugLog('INFO', `jira content: ${key} - chars=${jiraContext.text.length}, comments=${jiraContext.stats.commentsIncluded}/${jiraContext.stats.commentsTotal}, changelog=${jiraContext.stats.changelogCount}, truncated=${jiraContext.truncated}`);
  return { success: true, jiraContext };
}

/**
 * send-message / queue-message가 붙일 탭 정보를 결정한다.
 * 우선순위: skipPageContext > 유효한 pageContentOverride > getCurrentTabInfo.
 */
async function resolvePromptTabInfo(message) {
  if (message.skipPageContext === true) return {};
  if (message.pageContentOverride) {
    const override = validatePageContentOverride(message.pageContentOverride, { maxChars: JIRA_CONTEXT_MAX_CHARS });
    if (override) {
      return {
        url: override.url,
        title: override.title,
        pageContent: {
          text: override.text,
          truncated: override.truncated,
          selectedText: override.selectedText,
        },
        pageRead: {
          mode: 'full',
          url: override.url,
          status: override.text.length < PAGE_BODY_MIN_CHARS ? 'short' : 'ok',
          chars: override.text.length,
          truncated: override.truncated,
          source: override.stats?.source || 'jira-rest',
          ...(override.stats && { jira: override.stats }),
        },
      };
    }
    debugLog('WARN', 'pageContentOverride rejected by validator');
    return {};
  }
  return getCurrentTabInfo({
    forPrompt: true,
    sessionId: message.sessionId,
    readPage: message.readPage === true,
    tabId: message.tabId
  });
}

/**
 * 현재 탭(또는 명시된 원본 tabId) 정보를 가져오기
 * @param {{ forPrompt?: boolean, sessionId?: string, readPage?: boolean, tabId?: number|null }} opts
 *   forPrompt: pageContext 설정(세션별 설정이 있으면 그것)에 따라 전송할 범위만 담는다.
 *   readPage : 설정과 무관하게 이번 한 번은 본문을 읽는다(빠른 실행 버튼, "브라우저 기준으로 읽기").
 *   tabId    : 숫자면 해당 원본 탭만 조회(실패 시 tabs.query로 폴백하지 않음). null이면 독립 세션이므로 즉시 empty.
 * 반환값의 pageRead = { mode, status: 'ok'|'short'|'failed'|null, chars, truncated, source }는 사이드패널 안내용이다.
 */
async function getCurrentTabInfo({ forPrompt = false, sessionId = null, readPage = false, tabId = undefined } = {}) {
  const empty = { tabId: null, url: '', title: '', favIconUrl: '' };
  try {
    // 명시적 null(원본 탭 닫힌 독립 세션 등)은 절대 다른 활성 탭으로 폴백하지 않는다.
    if (tabId === null) return { ...empty, pageRead: { mode: 'off', status: null } };

    let mode = 'basic';
    if (readPage) mode = 'full';
    else if (forPrompt) mode = (await getSessionPageContext(sessionId)) || await getPageContextMode();
    if (mode === 'off') return { ...empty, pageRead: { mode, status: null } };

    let tab = null;
    if (typeof tabId === 'number') {
      try {
        tab = await chrome.tabs.get(tabId);
      } catch {
        return empty;
      }
    } else {
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
      tab = active || null;
    }
    if (!tab?.id || isExtensionViewUrl(tab.url, chrome.runtime.id)) return empty;

    const result = {
      tabId: tab.id,
      url: tab.url,
      title: tab.title,
      favIconUrl: tab.favIconUrl,
      pageRead: { mode, status: null, url: tab.url }
    };

    if (mode === 'full') {
      try {
        // 호스트 권한(<all_urls> 또는 그 사이트)이 있을 때만 성공한다. chrome://, Web Store 등은 실패 → 제목·URL만 보낸다.
        const content = await readPageContent(tab.id);
        result.pageContent = content;
        result.pageRead = {
          mode,
          url: tab.url,
          status: content.tooShort ? 'short' : 'ok',
          chars: content.text.length,
          truncated: content.truncated,
          source: content.source
        };
        debugLog('INFO', `page content read - source=${content.source}, chars=${content.length}, truncated=${content.truncated}`);
      } catch (e) {
        result.pageRead = { mode, status: 'failed', url: tab.url };
        debugLog('INFO', `page content not read - ${e.message}`);
      }
    }

    return result;
  } catch (error) {
    console.error('getCurrentTabInfo 오류:', error);
    return empty;
  }
}

// ============================================
// 메시지 전송 및 응답 처리
// ============================================

/**
 * 메시지 전송
 */
/** 선택된 모델이 없으면 서버 설정 → 첫 번째 사용 가능 모델 순으로 정한다. */
async function ensureSelectedModel(port) {
  if (selectedModel) return;
  await syncModelFromServer(port);
  if (selectedModel) return;
  const models = await getAvailableModels();
  if (models.length > 0 && models[0].models) {
    const provider = models[0];
    const firstModel = Array.isArray(provider.models)
      ? provider.models[0]
      : Object.values(provider.models)[0];
    if (firstModel) {
      selectedModel = { providerID: provider.id, modelID: firstModel.id || firstModel.name };
      chrome.storage.local.set({ selectedModel });
      debugLog('INFO', `Auto-selected model before send: ${selectedModel.providerID}/${selectedModel.modelID}`);
    }
  }
  if (!selectedModel) {
    throw new Error('사용 가능한 모델이 없습니다. OpenCode에서 AI 제공자 API 키를 설정해 주세요.');
  }
}

/** 프롬프트 요청(헤더·본문)을 만든다. 작업 폴더 헤더와 페이지 정보 머리말을 붙인다. */
async function buildPromptRequest(sessionId, message, tabInfo) {
  const workingDir = await getSessionDirectory(sessionId);
  const headers = { 'Content-Type': 'application/json' };
  const dirHeader = buildDirectoryHeader(workingDir);
  if (dirHeader) {
    headers['x-opencode-directory'] = dirHeader;
    debugLog('INFO', `x-opencode-directory set - dir=${workingDir}, encoded=${dirHeader !== workingDir}, sessionId=${sessionId}`);
  } else {
    debugLog('INFO', `x-opencode-directory not set (no saved working dir) - sessionId=${sessionId}`);
  }
  let fullMessage = message;
  if (tabInfo?.url || tabInfo?.pageContent) {
    // 머리말 언어가 모델의 답변 언어에 영향을 주므로 사이드패널 언어 설정을 따른다.
    // 형식은 sidepanel.js의 stripPageContext()가 히스토리 복원 때 벗겨내는 패턴과 짝이다(양쪽 언어 모두 인식).
    const L = (await getUiLang()) === 'en' ? PAGE_CONTEXT_LABELS.en : PAGE_CONTEXT_LABELS.ko;
    let pageContext = '';
    if (tabInfo.url) {
      pageContext += `
---
${L.header}
- ${L.title} ${tabInfo.title}
- URL: ${tabInfo.url}
`;
    }
    if (tabInfo.pageContent) {
      const content = tabInfo.pageContent;
      if (content.text) {
        const label = content.truncated ? L.bodyTruncated.replace('{n}', String(content.text.length)) : L.body;
        pageContext += wrapPageSection(PAGE_SECTION_TAGS.body, label, content.text);
      }
      if (content.selectedText) {
        pageContext += wrapPageSection(PAGE_SECTION_TAGS.selection, L.selection, content.selectedText);
      }
    }
    fullMessage = pageContext + message;
  }

  const body = JSON.stringify({
    ...(selectedModel && { model: selectedModel }),
    parts: [{ type: 'text', text: fullMessage }]
  });
  return { headers, body, text: fullMessage, dirHeader };
}

/**
 * POST /session/{id}/prompt_async. 서버는 세션이 응답 중이어도 204로 접수하고 큐에 넣는다(opencode 1.19.5 실측).
 * 실패·시간 초과면 throw한다. timedOut 오류에는 err.timedOut = true를 붙인다.
 */
async function postPrompt(port, sessionId, { headers, body, text }) {
  // v2: POST /api/session/{id}/prompt {text, delivery}는 바로 200 + inbox 항목을 돌려준다(비동기, 2.3.2 실측).
  // delivery 기본값 'steer'는 실행 중인 턴에 끼워 넣으므로, 1.x 대기 메시지와 같은 'queue'를 항상 명시한다.
  // 모델은 세션에 둔다(ensureV2SessionModel).
  const v2 = (await apiFor(port)) === 'v2';
  const url = v2
    ? `http://127.0.0.1:${port}/api/session/${encodeURIComponent(sessionId)}/prompt`
    : `http://127.0.0.1:${port}/session/${sessionId}/prompt_async`;
  const payload = v2 ? JSON.stringify({ text, delivery: 'queue' }) : body;
  const promptCtrl = new AbortController();
  const promptTimeout = setTimeout(() => promptCtrl.abort(), PROMPT_SEND_TIMEOUT_MS);
  let promptResponse;
  try {
    promptResponse = await ocFetch(url, { method: 'POST', headers, signal: promptCtrl.signal, body: payload });
  } catch (fetchErr) {
    const timedOut = fetchErr.name === 'AbortError';
    debugLog('ERROR', timedOut
      ? `Prompt fetch timeout (${PROMPT_SEND_TIMEOUT_MS}ms) - sessionId=${sessionId}`
      : `Prompt fetch error - ${fetchErr.message}, sessionId=${sessionId}`);
    if (!timedOut) throw fetchErr;
    const err = new Error(`메시지 전송 시간 초과 (${Math.round(PROMPT_SEND_TIMEOUT_MS / 1000)}s)`);
    err.timedOut = true;
    throw err;
  } finally {
    clearTimeout(promptTimeout);
  }
  if (promptResponse.status !== 204 && promptResponse.status !== 202 && !promptResponse.ok) {
    const text = await promptResponse.text().catch(() => '');
    debugLog('ERROR', `REST /prompt failed - status=${promptResponse.status}, body=${text}, sessionId=${sessionId}`);
    throw new Error(`메시지 전송 실패: ${promptResponse.status} - ${text}`);
  }
  debugLog('INFO', `Prompt sent - sessionId=${sessionId}, status=${promptResponse.status}, model=${selectedModel ? `${selectedModel.providerID}/${selectedModel.modelID}` : 'default'}`);
}

async function sendMessage(sessionId, message, tabInfo, onChunk, onComplete, onPart) {
  const session = sessions.get(sessionId);
  if (!session) {
    throw new Error('세션을 찾을 수 없음');
  }

  const port = await ensureOpenCodeServer();
  if (!port) {
    throw new Error('OpenCode 서버 연결 실패');
  }
  if ((await apiFor(port)) === 'v2') {
    // v2 모델 목록·기본 모델은 4단계에서 옮긴다. 고른 모델이 없으면 서버 기본 모델로 보낸다.
    await ensureV2SessionModel(port, sessionId);
  } else {
    await ensureSelectedModel(port);
  }

  const request = await buildPromptRequest(sessionId, message, tabInfo);
  const idleTimeoutMs = await getResponseTimeoutMs();

  // prompt 전송 전에 SSE 구독을 먼저 연결 (server.connected 또는 5초 타임아웃까지 대기)
  // /global/event 는 연결 시점 이후 이벤트만 전달하므로, prompt 전송이 먼저
  // 이루어지면 응답이 빠른 모델의 경우 message.part.* 이벤트를 놓칠 수 있음
  const subscribeStart = Date.now();
  await subscribeToEvents(sessionId, port, onChunk, onComplete, onPart, { directory: request.dirHeader, idleTimeoutMs });
  debugLog('INFO', `SSE pre-connected before prompt - sessionId=${sessionId}, elapsedMs=${Date.now() - subscribeStart}, responseTimeoutMs=${idleTimeoutMs || 'none'}`);

  try {
    await postPrompt(port, sessionId, request);
  } catch (err) {
    // 사이드패널에는 전송 실패로 알리므로 이 프롬프트의 스트림을 끝낸다. 서버가 느려서 늦게라도 접수했다면
    // 응답이 실패 표시 뒤에 섞여 들어오므로(그리고 사용자가 다시 보낸 프롬프트와 겹치므로) 서버에도 중단을 요청한다(접수 전에 도착하면 효과 없음 — 최선 노력).
    stopPromptStream(sessionId);
    if (err.timedOut) await abortServerSession(port, sessionId);
    throw err;
  }
}

/**
 * 응답 중인 세션에 대기(pending) 메시지를 보낸다. 서버가 큐에 넣었다가 현재 응답이 끝나면 처리하고,
 * 진행 중인 SSE 구독이 그 응답까지 이어서 받는다(turn-start로 사이드패널이 새 말풍선을 연다).
 * 진행 중인 구독이 없으면(직전에 끝남) { queued: false }를 돌려주고, 사이드패널이 일반 전송으로 보낸다.
 */
async function queueMessage(sessionId, message, tabInfo) {
  const stream = eventSources.get(sessionId)?.queue;
  if (!stream) return { queued: false };
  const request = await buildPromptRequest(sessionId, message, tabInfo);
  // 접수 전에 idle이 와도 완료로 처리하지 않도록 먼저 센다
  stream.add();
  try {
    await postPrompt(stream.port, sessionId, request);
  } catch (err) {
    stream.remove();
    throw err;
  }
  debugLog('INFO', `Queued message sent - sessionId=${sessionId}, queued=${stream.outstanding()}`);
  return { queued: true };
}

/** 세션의 응답 스트림 구독(SSE + 무응답 타이머)을 끝낸다. */
function stopPromptStream(sessionId) {
  const ctrl = eventSources.get(sessionId);
  if (!ctrl) return;
  ctrl.abort();
  eventSources.delete(sessionId);
}

/**
 * 서버의 세션 실행을 중단한다 (POST /session/{id}/abort).
 * 로컬 SSE만 끊으면 서버에서는 hang된 tool이 남아 세션이 계속 busy라
 * 이후 프롬프트가 큐에서 대기만 한다. abort는 실행 중 tool을 종료하고 대기 큐도 비운다(실측).
 */
async function abortServerSession(port, sessionId) {
  try {
    // v2: POST /api/session/{id}/interrupt → {interrupted:true}, 이벤트 session.execution.interrupted(실측)
    const v2 = (await apiFor(port)) === 'v2';
    const url = v2
      ? `http://127.0.0.1:${port}/api/session/${encodeURIComponent(sessionId)}/interrupt`
      : `http://127.0.0.1:${port}/session/${sessionId}/abort`;
    const res = await ocFetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(3000)
    });
    debugLog('INFO', `Server session abort - sessionId=${sessionId}, status=${res.status}`);
    return res.ok;
  } catch (e) {
    debugLog('WARN', `Server session abort failed - sessionId=${sessionId}, error=${e.message}`);
    return false;
  }
}

/**
 * 세션의 마지막 assistant 메시지를 REST로 조회해 텍스트 파트를 추출
 * SSE에서 message.part.* 이벤트를 놓쳤을 때 (idle/timeout 시 buffer가 빈 경우) 안전망으로 사용
 */
async function fetchFallbackContent(port, sessionId) {
  try {
    if ((await apiFor(port)) === 'v2') {
      // 기본 정렬이 최신순이다. 마지막 단계(assistant 메시지)만 보면 되므로 최근 몇 개만 읽는다.
      const r = await ocFetch(`http://127.0.0.1:${port}/api/session/${encodeURIComponent(sessionId)}/message?limit=20`);
      if (!r.ok) return { content: '', partTypes: [], lastMessageId: null };
      return v2FallbackFromMessages((await r.json())?.data);
    }
    const res = await ocFetch(`http://127.0.0.1:${port}/session/${sessionId}/message`);
    if (!res.ok) return { content: '', partTypes: [], lastMessageId: null };

    const messages = await res.json();
    const assistantMessages = (messages || []).filter(m => m?.info?.role === 'assistant');
    const last = assistantMessages[assistantMessages.length - 1];
    if (!last) return { content: '', partTypes: [], lastMessageId: null };

    const parts = last.parts || [];
    const partTypes = parts.map(p => p.type);
    // tool이 pending/running으로 남아 있으면 서버가 도구 실행에서 멈춘 것 (실측: state.status)
    const hasUnfinishedTool = parts.some(p => p.type === 'tool' && ['pending', 'running'].includes(p.state?.status));
    const content = parts
      .filter(p => p.type === 'text' && p.text)
      .map(p => p.text)
      .join('');

    const e = last.info?.error;
    const errorMessage = e?.data?.message || e?.message || e?.name || null;
    return { content, partTypes, lastMessageId: last.info?.id || null, errorMessage, hasUnfinishedTool };
  } catch (e) {
    return { content: '', partTypes: [], lastMessageId: null, error: e.message };
  }
}

/**
 * 세션의 전체 대화 내역을 패널 렌더링용 형태로 변환해 반환한다.
 * 실측된 실제 응답 스키마(info.role, parts[].type)를 그대로 사용
 * (docs/session_history_plan.md §2.1).
 */
async function getSessionHistory(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) return { success: false, messages: [], error: 'unknown session' };

  try {
    if ((await apiFor(session.port)) === 'v2') {
      const v2 = await fetchV2History(session.port, sessionId);
      if (!v2.ok) return { success: false, messages: [], error: v2.error };
      const ctrl = eventSources.get(sessionId);
      const stream = ctrl && !ctrl.signal.aborted && ctrl.snapshot ? ctrl.snapshot() : null;
      return { success: true, messages: flattenV2History(v2.messages), notices: sessionNotices.get(sessionId) || [], jiraGraphs: await jiraGraphsOf(sessionId), stream };
    }
    const res = await ocFetch(`http://127.0.0.1:${session.port}/session/${sessionId}/message`);
    if (!res.ok) return { success: false, messages: [], error: `status ${res.status}` };

    const raw = await res.json();
    const messages = (raw || [])
      .filter(m => m.info?.role === 'user' || m.info?.role === 'assistant')
      .map(m => {
        const diagrams = [];
        if (m.info.role === 'assistant') {
          for (const p of m.parts || []) {
            if (p?.type !== 'tool') continue;
            const extracted = extractMermaidFromTool({
              tool: p.tool,
              title: p.state?.title,
              input: p.state?.input,
              output: p.state?.output,
              metadata: p.state?.metadata
            });
            if (extracted) diagrams.push({ tool: p.tool || 'tool', ...extracted });
          }
        }
        return {
          role: m.info.role,
          id: m.info.id,
          parentID: m.info.parentID || null,
          text: (m.parts || [])
            .filter(p => p.type === 'text' && typeof p.text === 'string')
            .map(p => p.text)
            .join(''),
          ...(diagrams.length > 0 && { diagrams })
        };
      });

    const graphs = await jiraGraphsOf(sessionId);

    // 진행 중인 응답이 있으면 사이드패널이 이어 그릴 수 있게 상태를 함께 준다(기록을 읽은 뒤에 찍어 더 최신이다).
    const ctrl = eventSources.get(sessionId);
    const stream = ctrl && !ctrl.signal.aborted && ctrl.snapshot ? ctrl.snapshot() : null;
    return { success: true, messages, notices: sessionNotices.get(sessionId) || [], jiraGraphs: graphs, stream };
  } catch (e) {
    debugLog('ERROR', `getSessionHistory: failed - sessionId=${sessionId}, error=${e.message}`);
    return { success: false, messages: [], error: e.message };
  }
}

// v2 대화 기록은 페이지 단위다({data, cursor:{next}}). 오래된 순으로 끝까지 읽는다(상한을 둬 무한 반복을 막는다).
// 정렬은 첫 요청에만 준다: 커서에 정렬 방향이 들어 있어 cursor와 order를 함께 보내면 400 InvalidCursorError다.
// 마지막 페이지에도 next가 오고, 그 커서로 물으면 빈 목록이 온다(2.3.2 실측).
const V2_HISTORY_PAGE = 200;
const V2_HISTORY_MAX_PAGES = 50;
async function fetchV2History(port, sessionId) {
  const messages = [];
  let cursor = null;
  for (let i = 0; i < V2_HISTORY_MAX_PAGES; i++) {
    const q = new URLSearchParams(cursor ? { cursor, limit: String(V2_HISTORY_PAGE) } : { order: 'asc', limit: String(V2_HISTORY_PAGE) });
    const res = await ocFetch(`http://127.0.0.1:${port}/api/session/${encodeURIComponent(sessionId)}/message?${q}`);
    if (!res.ok) {
      if (i === 0) return { ok: false, error: `status ${res.status}`, messages };
      // 다음 페이지만 실패했으면 읽은 만큼이라도 보여 준다
      debugLog('WARN', `fetchV2History: page ${i + 1} failed (status ${res.status}) - sessionId=${sessionId}, read=${messages.length}`);
      break;
    }
    const body = await res.json();
    const page = Array.isArray(body?.data) ? body.data : [];
    messages.push(...page);
    cursor = body?.cursor?.next || null;
    if (!cursor || page.length === 0) break;
  }
  return { ok: true, messages };
}

// MCP 목록 → 1.x 모양 {<name>: {status, error?}}. v2는 [{name, status:{status, error?}}](OpenAPI 2.3.2).
async function fetchMcpServers(port, headers) {
  try {
    const v2 = (await apiFor(port)) === 'v2';
    const res = await ocFetch(`http://127.0.0.1:${port}${v2 ? '/api/mcp' : '/mcp'}`, { headers, signal: AbortSignal.timeout(5000) });
    if (!res.ok) return { ok: false, servers: {} };
    const body = await res.json();
    return { ok: true, servers: v2 ? v2McpToV1(body) : (body || {}) };
  } catch {
    return { ok: false, servers: {} };
  }
}

// 서버의 root 세션 목록(1.x 모양 {id, parentID, title, directory, time}). 모든 폴더의 세션이 온다.
// v1: GET /session?roots=true&limit=N. v2: GET /api/session은 최신순 {data, cursor} 페이지이고 하위 세션도 섞여 온다 —
// 커서로 넘기며 root만 limit개까지 모은다(하위 에이전트 세션이 많아도 root 수를 채우도록. 페이지 수는 상한을 둔다).
// order를 같이 보내면 400이고 기본이 최신순이라 보내지 않는다. 마지막 페이지에도 next가 온다(실측).
const V2_SESSION_PAGE = 200;
const V2_SESSION_MAX_PAGES = 25;
async function fetchServerSessions(port, { limit = 1000, headers = {} } = {}) {
  if ((await apiFor(port)) !== 'v2') {
    const r = await ocFetch(`http://127.0.0.1:${port}/session?roots=true&limit=${limit}`, { headers, signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error(`세션 목록 조회 실패: ${r.status}`);
    const raw = await r.json();
    return Array.isArray(raw) ? raw : [];
  }
  const out = [];
  let cursor = null;
  for (let i = 0; i < V2_SESSION_MAX_PAGES && out.length < limit; i++) {
    const q = new URLSearchParams({ limit: String(V2_SESSION_PAGE) });
    if (cursor) q.set('cursor', cursor);
    const r = await ocFetch(`http://127.0.0.1:${port}/api/session?${q}`, { headers, signal: AbortSignal.timeout(5000) });
    if (!r.ok) {
      if (i === 0) throw new Error(`세션 목록 조회 실패: ${r.status}`);
      break;
    }
    const body = await r.json();
    const page = v2List(body);
    for (const s of page) if (s?.id && !s.parentID && out.length < limit) out.push(v2SessionToV1(s));
    cursor = body?.cursor?.next || null;
    if (!cursor || page.length === 0) break;
  }
  return out;
}

/**
 * 세션 실행 상태 맵(1.x /session/status 모양: {sid: {type:'busy'|'retry'|…}}, idle 세션은 없음).
 * v1은 폴더 instance별이라 프롬프트를 보낸 폴더(directory)로 묻는다. v2는 GET /api/session/active(전역, running → busy).
 */
async function fetchStatusMap(port, directory, timeoutMs = 5000) {
  try {
    const v2 = (await apiFor(port)) === 'v2';
    const res = v2
      ? await ocFetch(`http://127.0.0.1:${port}/api/session/active`, { signal: AbortSignal.timeout(timeoutMs) })
      : await ocFetch(`http://127.0.0.1:${port}/session/status`, { ...sessionStatusInit(directory), signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { reachable: false };
    const body = await res.json();
    return { reachable: true, map: v2 ? v2ActiveToStatusMap(body?.data) : (body || {}) };
  } catch {
    return { reachable: false };
  }
}

async function fetchUsageLimits(port, directory, { force = false, headers = {} } = {}) {
  if (!port || (await apiFor(port)) !== 'v2') {
    return { limits: null, supported: false };
  }
  const key = `${port}|${directory || ''}`;
  const cached = usageLimitsCache.get(key);
  if (!force && cached && Date.now() - cached.fetchedAt < USAGE_LIMITS_TTL_MS) {
    return { limits: cached.limits, supported: true };
  }
  try {
    const res = await ocFetch(`http://127.0.0.1:${port}/api/experimental/usage/limits`, {
      headers,
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) return { limits: null, supported: true, error: `status ${res.status}` };
    const limits = v2UsageLimitsToHud(await res.json());
    usageLimitsCache.set(key, { limits, fetchedAt: Date.now() });
    return { limits, supported: true };
  } catch (e) {
    return { limits: null, supported: true, error: e.message };
  }
}

async function fetchSessionHud(sessionId, { forceLimits = false } = {}) {
  const session = sessionId ? sessions.get(sessionId) : null;
  const port = session?.port || serverState.port;
  if (!port) return { success: false, error: 'no server' };

  const apiVersion = await apiFor(port);
  const dir = sessionId ? await getSessionDirectory(sessionId, port) : await getWorkingDirectory();
  const dirHeader = buildDirectoryHeader(dir);
  const headers = dirHeader ? { 'x-opencode-directory': dirHeader } : {};

  if (apiVersion === 'v2') {
    const fetchCtx = async () => {
      if (!sessionId) return null;
      try {
        const res = await ocFetch(`http://127.0.0.1:${port}/api/experimental/session/${encodeURIComponent(sessionId)}/context/usage`, {
          headers,
          signal: AbortSignal.timeout(4000)
        });
        if (!res.ok) return null;
        const ctx = v2ContextUsageToHud(await res.json());
        if (ctx && sessionUsageCost.has(sessionId)) {
          ctx.sessionCost = sessionUsageCost.get(sessionId);
        }
        return ctx;
      } catch {
        return null;
      }
    };
    const [context, lim] = await Promise.all([
      fetchCtx(),
      fetchUsageLimits(port, dirHeader || '', { force: forceLimits, headers })
    ]);
    return { success: true, apiVersion, context, limits: lim.limits, limitsSupported: lim.supported, fetchedAt: Date.now() };
  }

  let context = null;
  if (sessionId) {
    try {
      const res = await ocFetch(`http://127.0.0.1:${port}/session/${encodeURIComponent(sessionId)}/message`, {
        headers,
        signal: AbortSignal.timeout(4000)
      });
      if (res.ok) context = v1MessagesToHudContext(await res.json());
    } catch { /* ignore */ }
  }
  return { success: true, apiVersion, context, limits: null, limitsSupported: false, fetchedAt: Date.now() };
}

/**
 * 서버에 세션이 있는지 3가지 상태로 확인한다:
 * - 'ok'      : 200 응답 (세션 존재)
 * - 'gone'    : 404 응답 (세션 확실히 없음)
 * - 'unknown' : 네트워크 오류·5xx·타임아웃 (확인 불가 — 기존 세션 폐기 금지)
 */
async function probeSession(port, sessionId) {
  try {
    const v2 = (await apiFor(port)) === 'v2';
    const res = await ocFetch(`http://127.0.0.1:${port}${v2 ? '/api' : ''}/session/${encodeURIComponent(sessionId)}`);
    if (res.ok) return 'ok';
    if (res.status === 404) return 'gone';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * 세션이 서버에 실제로 아직 존재하는지 가볍게 확인한다.
 * GET /session/{id}는 존재 시 200, 없으면 404를 반환한다(실측 확인).
 */
async function checkSessionExists(port, sessionId) {
  return (await probeSession(port, sessionId)) === 'ok';
}

// 사용자 응답을 기다리는 권한/질문 요청: sessionId -> Map(requestId -> part).
// 사이드패널이 탭 전환·재오픈으로 카드를 잃어도 다시 그릴 수 있게 SW가 보관한다(get-pending-interactions).
const pendingInteractions = new Map();

// v2 form에서 온 질문 카드의 추가 정보(lib/opencode-v2.mjs v2FormToAsk). fields는 응답을 {answer:{key:…}}로
// 만들 때, unsupported는 확장에서 응답할 수 없는 form(사이드패널이 안내 + 건너뛰기만 보인다)에 쓴다.
function v2FormPartFields(p) {
  if (!p?.v2Form) return {};
  return { v2Form: true, title: p.title || '', fields: Array.isArray(p.fields) ? p.fields : [], ...(p.unsupported && { unsupported: true }) };
}

// 서버의 대기 중 권한·질문 목록 → 1.x permission.asked / question.asked properties 모양.
// 목록은 location(작업 폴더)별이라 세션 폴더 헤더로 묻는다(1.x instance, v2 location 모두 — 2.3.2 실측).
async function fetchPendingAsks(port, sessionId) {
  const v2 = (await apiFor(port)) === 'v2';
  const headers = {};
  const dirHeader = buildDirectoryHeader(await getSessionDirectory(sessionId, port));
  if (dirHeader) headers['x-opencode-directory'] = dirHeader;
  const list = async (path) => {
    try {
      const r = await ocFetch(`http://127.0.0.1:${port}${path}`, { headers, signal: AbortSignal.timeout(3000) });
      return r.ok ? v2List(await r.json()) : [];
    } catch { return []; }
  };
  if (!v2) return { permissions: await list('/permission'), questions: await list('/question') };
  return {
    permissions: (await list('/api/permission/request')).map(v2PermissionToAsk).filter(Boolean),
    questions: (await list('/api/form')).map(v2FormToAsk).filter(Boolean)
  };
}

/**
 * SSE 이벤트 구독 (/global/event + Last-Event-ID 재연결)
 * server.connected 수신 시 resolve → 이후 prompt_async 전송
 * 스트림 종료 시 Last-Event-ID로 재연결하여 응답 이벤트 수신
 * directory: 프롬프트를 보낸 x-opencode-directory 값. 세션 상태(/session/status)는 디렉터리 instance별이라
 *            재연결 후 idle 확인·SW 재시작 복구에서 같은 값으로 물어야 한다.
 * idleTimeoutMs: 무이벤트 제한(⚙ 응답 제한 시간). 0이면 시간으로 끊지 않고 서버 상태 확인(checkQuiet)만 한다.
 */
function subscribeToEvents(sessionId, port, onChunk, onComplete, onPart, { directory = null, idleTimeoutMs = 0 } = {}) {
  const existing = eventSources.get(sessionId);
  if (existing) existing.abort();

  const controller = new AbortController();
  eventSources.set(sessionId, controller);

  // 응답 대기 동안 SW 유지 + 재시작 복구용 기록. 모든 종료 경로가 abort()를 거치므로 abort에서 해제한다.
  swKeepAlive.acquire(sessionId);
  pendingPrompts.add(sessionId, port, directory, idleTimeoutMs);
  controller.signal.addEventListener('abort', () => {
    swKeepAlive.release(sessionId);
    pendingPrompts.remove(sessionId);
    pendingInteractions.delete(sessionId);
  }, { once: true });

  return new Promise((resolveConnected) => {
    let resolved = false;
    let buffer = '';
    let completed = false;
    // 청크 순번. 사이드패널이 탭 전환 후 스냅샷(snapshot().text)으로 말풍선을 다시 그릴 때, 스냅샷에 이미 포함된
    // 청크(seq ≤ snapshot.seq)를 걸러 중복을 막는다.
    let chunkSeq = 0;
    const emitChunk = (delta) => onChunk(delta, ++chunkSeq);
    // 완료 콜백에 오류 위치(직전 메시지 id)를 붙인다 → send-message가 오류 안내를 세션에 기록한다.
    const complete = (content, error) => onComplete(content, error, {
      anchorId: assistantMessageId || turnParentId || userMessageIds.at(-1) || null
    });
    let assistantMessageId = null;
    let routerState = createRouterState();
    // 이 프롬프트에 속한 세션들: 본 세션 + task 도구가 만든 하위(subagent) 세션.
    // 하위 세션의 이벤트는 화면에 그리지 않지만, 진행 신호(타임아웃 리셋)와 권한/질문 요청은 처리해야 한다.
    const relatedSessions = new Set([sessionId]);
    // 하위 세션 진행 상황(단계 수·현재 활동)을 task 도구 카드에 붙여 보여 준다. 안 보이면 수 분간 멈춘 것처럼 보인다.
    // v2는 하위 에이전트가 백그라운드로 돈다(도구가 먼저 끝남) — v2는 아래 connect()에서 정해진다.
    const subagents = createSubagentTracker({ rootSessionId: sessionId, background: () => v2 });
    const emitSubagent = (progress) => { if (progress) onPart?.(progress); };
    // 사용자 응답을 기다리는 권한/질문 요청 id. 남아 있는 동안에는 무응답 타임아웃을 걸지 않는다.
    const pendingAsks = new Set();

    // 제공자 재시도(레이트 리밋·과부하) 대기 중이면 다음 시도 시각(epoch ms). 대기 중에는 서버가 이벤트를
    // 보내지 않는데, Retry-After에는 상한이 없어 무응답 제한보다 길 수 있다 → 그 시각까지는 기다려 준다.
    let retryUntil = 0;

    // 대기(pending) 메시지: 응답 중에 queue-message로 보낸 프롬프트. 서버가 큐에 넣었다가 현재 응답 뒤에 처리한다.
    // 처리 시작은 "부모(user 메시지)가 다른 assistant 메시지"로 안다(같은 턴의 여러 단계는 부모가 같다).
    // userMessageIds[0] = 원래 프롬프트, [k] = k번째 대기 메시지(서버가 받은 순서).
    const userMessageIds = [];
    let turnParentId = null;
    let queuedSent = 0;      // 접수 요청한 대기 메시지 수
    let queuedConsumed = 0;  // 서버가 처리를 시작한 대기 메시지 수
    let queueGraceTimer = null;
    let quietSettleTimer = null;
    // 사이드패널이 탭 전환·재오픈 후 진행 중인 응답을 이어 그리기 위한 현재 상태(get-session-history의 stream).
    controller.snapshot = () => ({
      turnParentId,
      text: buffer,
      seq: chunkSeq,
      turnStartedAt,
      lastActivityAt,
      retry: retryUntil && retryUntil > Date.now() ? lastRetry : null,
      queuedConsumed,
      queuedOutstanding: queuedSent - queuedConsumed
    });
    controller.queue = {
      port,
      add() { if (completed || controller.signal.aborted) return false; queuedSent++; return true; },
      remove() { queuedSent = Math.max(queuedConsumed, queuedSent - 1); },
      outstanding: () => queuedSent - queuedConsumed
    };

    let timeoutId = null;
    let lastActivityAt = Date.now();
    let turnStartedAt = Date.now();
    let lastRetry = null; // 사이드패널 복원용 마지막 retry 파트
    // 스트림이 어떤 경로로든 끝나면(cancel-message, 전송 실패, 새 프롬프트가 기존 구독을 대체 등) 타이머도 끝낸다.
    // 안 그러면 남은 타이머가 뒤늦게 "응답 시간 초과"를 보내고 서버 세션을 abort해 다음 프롬프트까지 죽인다.
    controller.signal.addEventListener('abort', () => {
      completed = true;
      clearTimeout(timeoutId);
      clearTimeout(queueGraceTimer);
      clearTimeout(quietSettleTimer);
      clearInterval(quietTimer);
    }, { once: true });
    // 이 구독이 아직 eventSources에 등록된 것일 때만 지운다(새 프롬프트가 대체한 구독을 지우지 않게).
    function detach() {
      if (eventSources.get(sessionId) === controller) eventSources.delete(sessionId);
    }
    function resetTimeout() {
      lastActivityAt = Date.now();
      if (timeoutId) clearTimeout(timeoutId);
      timeoutId = null;
      if (completed || controller.signal.aborted) return;
      // 제한 없음(기본): 시간으로 끊지 않는다. 멈춤 판단은 checkQuiet가 서버 상태로 한다.
      if (!idleTimeoutMs) return;
      // 사용자 응답 대기 중에는 무응답 제한 대신 넉넉한 상한(30분)만 둔다.
      // 카드가 어떤 이유로든 사라져도 세션이 영원히 멈추지 않게 하기 위함.
      const baseMs = pendingAsks.size > 0 ? Math.max(STREAM_ASK_TIMEOUT_MS, idleTimeoutMs) : idleTimeoutMs;
      // 재시도 대기 중이면 "다음 시도 시각 + 기본 제한"까지 연장한다(그 뒤에도 조용하면 정말 멈춘 것).
      const limitMs = retryUntil ? Math.max(baseMs, retryUntil - Date.now() + baseMs) : baseMs;
      timeoutId = setTimeout(async () => {
        if (!completed) {
          controller.abort();
          detach();
          debugLog('ERROR', `SSE timeout (${idleTimeoutMs}ms setting) - sessionId=${sessionId}, assistantMessageId=${assistantMessageId || 'none'}, bufferLength=${buffer.length}`);

          let finalContent = buffer || '';
          let errMsg = '응답 시간 초과 — ⚙ 설정에서 응답 제한 시간을 늘리거나 끌 수 있습니다.';
          if (finalContent.length === 0) {
            debugLog('WARN', `Empty buffer at timeout - falling back to REST /session/${sessionId}/message`);
            const fallback = await fetchFallbackContent(port, sessionId);
            if (fallback.content) {
              debugLog('INFO', `REST fallback recovered ${fallback.content.length} chars - sessionId=${sessionId}, lastMessageId=${fallback.lastMessageId}, partTypes=${JSON.stringify(fallback.partTypes)}`);
              finalContent = fallback.content;
              errMsg = null;
            } else {
              debugLog('INFO', `REST fallback found no text parts - sessionId=${sessionId}, lastMessageId=${fallback.lastMessageId || 'none'}, partTypes=${JSON.stringify(fallback.partTypes)}, unfinishedTool=${!!fallback.hasUnfinishedTool}`);
              if (fallback.hasUnfinishedTool) errMsg = '도구 실행이 멈춰 세션을 중단했습니다. 같은 문제가 반복되면 /new로 새 세션을 시작하거나 ⚙에서 서버를 재시작하세요.';
            }
          }
          // 타임아웃 = 설정한 시간 동안 이벤트 없음. 서버에 busy 세션이 남지 않도록 항상 abort한다
          // (이미 idle인 세션에는 무해). 안 하면 다음 프롬프트가 큐에서 영원히 대기한다.
          await abortServerSession(port, sessionId);
          complete(finalContent, errMsg);
        }
      }, limitMs);
    }
    resetTimeout();

    function resolveOnce() {
      if (!resolved) { resolved = true; resolveConnected(); }
    }

    // session.status retry: 대기 시각을 기록하고 사이드패널에 "재시도 중"을 알린다(하위 세션 것도 포함).
    function noteRetry(st, evtSessionId) {
      const next = Number(st.next);
      retryUntil = Number.isFinite(next) ? next : 0;
      debugLog('WARN', `Session retry - sessionId=${evtSessionId}${evtSessionId !== sessionId ? ` (subagent of ${sessionId})` : ''}, attempt=${st.attempt}, next=${retryUntil ? new Date(retryUntil).toISOString() : 'none'}, message=${st.message || ''}`);
      lastRetry = {
        kind: 'retry',
        attempt: st.attempt,
        message: st.message || '',
        next: retryUntil || null,
        fromSubagent: evtSessionId !== sessionId
      };
      onPart?.(lastRetry);
      resetTimeout();
    }

    // 재시도 후 실제 진행(busy/delta/도구·텍스트 파트)이 보이면 대기 상태를 해제한다.
    // message.updated나 retry 파트는 재시도 대기 중에도 올 수 있어 해제 신호로 쓰지 않는다.
    function clearRetry() {
      if (!retryUntil) return;
      retryUntil = 0;
      onPart?.({ kind: 'retry-cleared' });
    }

    // 응답 완료 처리(session.idle 또는 재연결 후 idle 확인). 텍스트가 비면 REST로 복구한다.
    // 대기 메시지가 아직 처리되지 않았으면 완료하지 않는다: 접수가 idle 직후였다면 서버가 곧 다시 busy가 된다.
    // QUEUE_IDLE_GRACE_MS 뒤에도 idle이면 대기 메시지는 처리되지 않은 것으로 보고 완료한다(사이드패널이 표시).
    async function completeAsIdle(reason, { force = false } = {}) {
      if (completed) return;
      if (!force && queuedSent > queuedConsumed) {
        if (queueGraceTimer) return;
        debugLog('INFO', `Idle with queued messages outstanding (${reason}) - sessionId=${sessionId}, outstanding=${queuedSent - queuedConsumed}`);
        queueGraceTimer = setTimeout(async () => {
          queueGraceTimer = null;
          if (completed || controller.signal.aborted || queuedSent <= queuedConsumed) return;
          const { reachable, status } = await fetchSessionStatus();
          if (completed || controller.signal.aborted || queuedSent <= queuedConsumed) return;
          if (reachable && status && status.type !== 'idle') return; // 대기 메시지 처리 시작 → 이벤트가 이어진다
          debugLog('WARN', `Queued messages not processed - sessionId=${sessionId}, outstanding=${queuedSent - queuedConsumed}`);
          await completeAsIdle(`${reason}+queue-unprocessed`, { force: true });
        }, QUEUE_IDLE_GRACE_MS);
        return;
      }
      completed = true;
      clearTimeout(timeoutId);
      controller.abort();
      detach();
      debugLog('INFO', `Session idle (${reason}) - sessionId=${sessionId}, assistantMessageId=${assistantMessageId || 'none'}, trackedParts=${routerState.partTypes.size}, bufferLength=${buffer.length}`);

      let finalContent = buffer;
      let idleError = null;
      if (buffer.length === 0) {
        debugLog('WARN', `Empty buffer at idle - falling back to REST /session/${sessionId}/message`);
        const fallback = await fetchFallbackContent(port, sessionId);
        if (fallback.content) {
          debugLog('INFO', `REST fallback recovered ${fallback.content.length} chars - sessionId=${sessionId}, lastMessageId=${fallback.lastMessageId}, partTypes=${JSON.stringify(fallback.partTypes)}`);
          finalContent = fallback.content;
        } else {
          debugLog('INFO', `REST fallback found no text parts - sessionId=${sessionId}, lastMessageId=${fallback.lastMessageId || 'none'}, partTypes=${JSON.stringify(fallback.partTypes)}, error=${fallback.errorMessage || 'none'}`);
          if (fallback.partTypes.length === 0) {
            idleError = fallback.errorMessage || '모델이 빈 응답을 반환했습니다. 서버/모델 설정을 확인하거나 /ext-log로 로그를 확인하세요.';
          }
        }
      }
      if (idleError) { complete(null, idleError); return; }
      complete(finalContent);
    }

    // 새 assistant 메시지가 시작됐다. 부모(user 메시지)가 바뀌었으면 대기 메시지의 응답이 시작된 것이다.
    function noteAssistantTurn(parentId) {
      if (!parentId || parentId === turnParentId) return;
      const first = turnParentId === null;
      turnParentId = parentId;
      const idx = userMessageIds.indexOf(parentId);
      // 부모의 user 이벤트를 놓쳤으면 다음 대기 메시지로 본다
      const consumed = Math.min(queuedSent, idx >= 0 ? idx : queuedConsumed + (first ? 0 : 1));
      if (consumed <= queuedConsumed && first) return; // 원래 프롬프트의 응답 시작
      queuedConsumed = Math.max(queuedConsumed, consumed);
      // 첫 응답이 곧바로 대기 메시지에 대한 것(서버가 둘을 한 번에 처리)이면 새 말풍선 없이 배지만 정리한다
      const newBubble = !first;
      if (newBubble) { buffer = ''; turnStartedAt = Date.now(); } // buffer = 현재 턴의 텍스트(완료 시 마지막 말풍선의 REST 폴백 판단에 쓴다)
      debugLog('INFO', `Queued message turn started - sessionId=${sessionId}, parentId=${parentId}, consumed=${queuedConsumed}/${queuedSent}, newBubble=${newBubble}`);
      onPart?.({ kind: 'turn-start', consumed: queuedConsumed, newBubble });
    }

    async function fetchSessionStatus() {
      const r = await fetchStatusMap(port, directory, 5000);
      return r.reachable ? { reachable: true, status: r.map?.[sessionId] || null } : { reachable: false };
    }

    // 이벤트가 STREAM_QUIET_CHECK_MS 이상 없으면 서버에 세션 상태를 묻는다(응답 제한 시간 설정과 무관하게 항상).
    //  - busy/retry: 서버가 아직 일하는 중 → 계속 기다리고 사이드패널에 "서버 처리 중 확인"을 알린다(heartbeat).
    //  - idle: 완료 신호를 놓쳤다 → 완료 처리. 응답이 한 번도 시작되지 않았으면 두 번 연속 확인 뒤 오류로 끝낸다.
    //  - 연결 실패가 STREAM_SERVER_LOST_CHECKS번 이어지면 서버가 사라진 것으로 보고 오류로 끝낸다.
    let quietFails = 0;
    let quietIdleNoAssistant = 0;
    let lastQuietCheckAt = 0;
    let quietChecking = false;
    async function checkQuiet() {
      if (completed || controller.signal.aborted || quietChecking) return;
      const now = Date.now();
      if (now - lastActivityAt < STREAM_QUIET_CHECK_MS || now - lastQuietCheckAt < STREAM_QUIET_CHECK_MS) return;
      quietChecking = true;
      lastQuietCheckAt = now;
      try {
        const { reachable, status } = await fetchSessionStatus();
        if (completed || controller.signal.aborted) return;
        const quietSec = Math.round((Date.now() - lastActivityAt) / 1000);
        if (!reachable) {
          quietFails++;
          debugLog('WARN', `Quiet check: server unreachable (${quietFails}/${STREAM_SERVER_LOST_CHECKS}) - sessionId=${sessionId}, quietSec=${quietSec}`);
          onPart?.({ kind: 'heartbeat', state: 'unreachable', at: Date.now() });
          if (quietFails >= STREAM_SERVER_LOST_CHECKS) {
            finishWithError('서버에 연결할 수 없어 응답 대기를 중단했습니다. ⚙에서 서버를 재시작해 보세요.');
          }
          return;
        }
        quietFails = 0;
        if (status && status.type !== 'idle') {
          quietIdleNoAssistant = 0;
          debugLog('INFO', `Quiet check: server still ${status.type} - sessionId=${sessionId}, quietSec=${quietSec}`);
          onPart?.({ kind: 'heartbeat', state: 'busy', at: Date.now() });
          return;
        }
        if (pendingAsks.size > 0) return; // 사용자 응답 대기 카드가 있으면 건드리지 않는다
        if (assistantMessageId) {
          // 상태 응답이 SSE의 마지막 이벤트(delta·idle)보다 먼저 도착했을 수 있다(서버는 idle로 바꾼 직후, 이벤트는 아직 전송 중).
          // 바로 끝내면 마지막 청크가 잘리므로 짧게 기다려, 그 사이 이벤트가 오면(lastActivityAt 갱신) 계속 받는다.
          if (quietSettleTimer) return;
          const idleSeenAt = Date.now();
          debugLog('WARN', `Quiet check: session idle but no completion event - sessionId=${sessionId}, quietSec=${quietSec}, settling ${QUIET_IDLE_SETTLE_MS}ms`);
          quietSettleTimer = setTimeout(() => {
            quietSettleTimer = null;
            if (completed || controller.signal.aborted) return;
            if (lastActivityAt > idleSeenAt) {
              debugLog('INFO', `Quiet check: events arrived while settling - continue - sessionId=${sessionId}`);
              return;
            }
            completeAsIdle('quiet-check').catch(() => {});
          }, QUIET_IDLE_SETTLE_MS);
          return;
        }
        if (++quietIdleNoAssistant >= 2) {
          debugLog('ERROR', `Quiet check: session idle and response never started - sessionId=${sessionId}, quietSec=${quietSec}`);
          finishWithError('서버가 응답을 시작하지 않았습니다. 다시 보내 보세요. 반복되면 /ext-log로 로그를 확인하세요.');
        }
      } finally {
        quietChecking = false;
      }
    }
    const quietTimer = setInterval(() => { checkQuiet().catch(() => {}); }, Math.max(10, STREAM_QUIET_CHECK_MS / 4));

    function finishWithError(errMsg) {
      if (completed) return;
      completed = true;
      controller.abort();
      detach();
      complete(buffer || null, errMsg);
    }

    function emitAsk(part) {
      if (!pendingInteractions.has(sessionId)) pendingInteractions.set(sessionId, new Map());
      pendingInteractions.get(sessionId).set(part.id, part);
      onPart?.(part);
    }

    // permission.asked / question.asked 와 그 응답 이벤트를 사이드패널로 전달한다. 처리했으면 true.
    // v2의 permission.asked·form.*는 v2Adapter가 같은 1.x 이벤트로 바꿔 넘긴다(form 응답용 fields·unsupported 포함).
    function handleInteractionEvent(evt) {
      const p = evt.properties || {};
      switch (evt.type) {
        case 'permission.asked':
          pendingAsks.add(p.id);
          resetTimeout();
          debugLog('INFO', `Permission asked - sessionId=${p.sessionID}, requestId=${p.id}, permission=${p.permission}`);
          emitAsk({
            kind: 'permission',
            id: p.id,
            sessionID: p.sessionID,
            fromSubagent: p.sessionID !== sessionId,
            permission: p.permission,
            patterns: Array.isArray(p.patterns) ? p.patterns : [],
            always: Array.isArray(p.always) ? p.always : []
          });
          return true;
        case 'question.asked':
          pendingAsks.add(p.id);
          resetTimeout();
          debugLog('INFO', `Question asked - sessionId=${p.sessionID}, requestId=${p.id}, count=${p.questions?.length || 0}`);
          emitAsk({
            kind: 'question',
            id: p.id,
            sessionID: p.sessionID,
            fromSubagent: p.sessionID !== sessionId,
            questions: Array.isArray(p.questions) ? p.questions : [],
            ...v2FormPartFields(p)
          });
          return true;
        case 'permission.replied':
        case 'question.replied':
        case 'question.rejected': {
          const requestId = p.requestID;
          if (!pendingAsks.delete(requestId)) return true; // 다른 프롬프트의 요청
          pendingInteractions.get(sessionId)?.delete(requestId);
          resetTimeout();
          debugLog('INFO', `${evt.type} - requestId=${requestId}, reply=${p.reply || ''}`);
          onPart?.({ kind: 'interaction-resolved', id: requestId, reply: p.reply || (evt.type === 'question.rejected' ? 'reject' : 'answered') });
          return true;
        }
      }
      return false;
    }

    let v2 = false;
    let v2Adapter = null;
    async function connect(lastEventId = '', isReconnect = false) {
      if (completed || controller.signal.aborted) return;
      // catch(네트워크 오류) 경로에서도 마지막으로 받은 이벤트 id로 재연결해야 하므로 try 밖에 둔다.
      let currentId = lastEventId;

      try {
        const headers = { 'Accept': 'text/event-stream', 'Cache-Control': 'no-cache' };
        if (lastEventId) headers['Last-Event-ID'] = lastEventId;

        // v2: GET /api/event. 세션 필터가 없고(모든 세션의 이벤트) Last-Event-ID로 재전송하지 않는다(2.3.2 실측).
        // 이벤트는 v2Adapter가 1.x 모양으로 바꿔 아래 처리를 그대로 탄다. 재연결 후 놓친 완료는 checkIdleAfterReconnect가 본다.
        v2 = (await apiFor(port)) === 'v2';
        if (v2 && !v2Adapter) v2Adapter = createV2EventAdapter();
        const response = await ocFetch(
          `http://127.0.0.1:${port}${v2 ? '/api/event' : '/global/event'}`,
          { headers, signal: controller.signal }
        );

        if (!response.ok) {
          debugLog('ERROR', `SSE connect failed - status=${response.status}, sessionId=${sessionId}`);
          resolveOnce();
          clearTimeout(timeoutId);
          controller.abort();
          detach();
          complete('', `SSE 연결 실패: ${response.status}`);
          return;
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let pending = '';

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          // SSE 규격상 줄바꿈은 \n, \r\n, \r 모두 가능하다. 청크 경계에서 \r\n이 갈리지 않도록 끝의 \r은 남겨 둔다.
          pending += decoder.decode(value, { stream: true });
          const tail = pending.endsWith('\r') ? '\r' : '';
          pending = (tail ? pending.slice(0, -1) : pending).replace(/\r\n?/g, '\n');

          // SSE 이벤트는 빈 줄(\n\n)로 구분
          const parts = pending.split('\n\n');
          pending = parts.pop() + tail;

          for (const part of parts) {
            let sseId = '';
            const dataLines = [];

            for (const line of part.split('\n')) {
              if (line.startsWith('id:')) sseId = line.slice(3).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
            }
            // 여러 줄 data:는 \n으로 이어 붙인다(규격).
            const sseData = dataLines.join('\n').trim();

            if (sseId) currentId = sseId;
            if (!sseData) continue;

            try {
              const raw = JSON.parse(sseData);
              // 1.x /global/event 는 { directory, payload } 래퍼. v2는 { id, type, location, data }를 1.x 이벤트 목록으로 바꾼다.
              const evts = v2 ? v2Adapter.translate(raw) : [raw.payload || raw];
              // id 가 SSE id: 필드 없이 JSON 안에 있을 경우 fallback
              if (!currentId && raw.id) currentId = raw.id;
              // 서버 cwd 를 storage 에 캐시하고 sidepanel 에 즉시 알림 (기본 폴더 표시용). v2 이벤트의 location은 세션 폴더라 쓰지 않는다.
              if (!v2 && raw.directory) {
                chrome.storage.local.get('serverCwd').then(({ serverCwd }) => {
                  if (serverCwd !== raw.directory) {
                    chrome.storage.local.set({ serverCwd: raw.directory }).catch(() => {});
                    chrome.runtime.sendMessage({ action: 'default-directory-updated', directory: raw.directory }).catch(() => {});
                  }
                }).catch(() => {});
              }

              for (const evt of evts) {
              if (evt.type === 'server.connected') {
                debugLog('INFO', `SSE connected - sessionId=${sessionId}${isReconnect ? ' (reconnect)' : ''}`);
                resolveOnce();
                // 끊긴 사이에 session.idle이 지나갔을 수 있다(서버가 Last-Event-ID로 재전송하지 않으면 유실).
                if (isReconnect) checkIdleAfterReconnect();
                continue;
              }

              // 하위(subagent) 세션 추적: task 도구가 만든 세션은 parentID가 관련 세션을 가리킨다.
              if (evt.type === 'session.created' || evt.type === 'session.updated') {
                const sInfo = evt.properties?.info;
                if (sInfo?.id && sInfo.parentID && relatedSessions.has(sInfo.parentID)) {
                  relatedSessions.add(sInfo.id);
                  emitSubagent(subagents.onSessionInfo(sInfo));
                }
              }

              // 세션 ID 필터
              const evtSession = evt.properties?.sessionID
                || evt.properties?.part?.sessionID
                || evt.properties?.info?.sessionID;
              if (evtSession && !relatedSessions.has(evtSession)) continue;

              // 권한/질문 요청은 하위 세션에서 와도 사용자에게 보여야 한다(안 보이면 서버가 영원히 대기).
              if (handleInteractionEvent(evt)) continue;

              if (evtSession && evtSession !== sessionId) {
                // 하위 세션 활동 = 본 세션의 task 도구가 아직 일하는 중
                const childStatus = evt.type === 'session.status' ? evt.properties?.status : null;
                if (childStatus?.type === 'retry') { noteRetry(childStatus, evtSession); continue; }
                if (childStatus?.type === 'busy' || evt.type === 'message.part.delta') clearRetry();
                if (evt.type === 'message.updated') subagents.onChildMessage(evt.properties?.info);
                if (evt.type === 'message.part.updated') emitSubagent(subagents.onChildPart(evt.properties?.part));
                if (evt.type === 'session.idle') emitSubagent(subagents.onChildIdle(evtSession));
                resetTimeout();
                continue;
              }

              switch (evt.type) {
                case 'message.updated': {
                  const info = evt.properties?.info;
                  if (info?.sessionID === sessionId) resetTimeout();
                  if (info?.role === 'user' && info?.sessionID === sessionId && info.id && !userMessageIds.includes(info.id)) {
                    userMessageIds.push(info.id);
                  }
                  if (info?.role === 'assistant' && info?.sessionID === sessionId) {
                    if (info.id !== assistantMessageId) noteAssistantTurn(info.parentID || null);
                    assistantMessageId = info.id;
                    debugLog('INFO', `Assistant message started - sessionId=${sessionId}, messageId=${info.id}, model=${info.providerID || '?'}/${info.modelID || '?'}`);

                    // 현재 선택된 모델 정보 감지 및 저장
                    if (info.modelID && info.providerID) {
                      selectedModel = { providerID: info.providerID, modelID: info.modelID };
                      chrome.storage.local.set({ selectedModel }).catch(() => {});
                      console.log('모델 정보 저장됨:', selectedModel);
                    }
                    if (info.tokens) {
                      onPart?.({ kind: 'usage', sessionID: sessionId, stepTokens: info.tokens, stepCost: typeof info.cost === 'number' ? info.cost : null });
                    }
                  }
                  break;
                }
                case 'session.usage': {
                  const p = evt.properties;
                  if (p?.sessionID === sessionId) {
                    if (typeof p.sessionCost === 'number') sessionUsageCost.set(sessionId, p.sessionCost);
                    onPart?.({ kind: 'usage', ...p });
                  }
                  break;
                }
                case 'message.part.updated': {
                  const part = evt.properties?.part;
                  // 도구 상태 변경(pending→running→completed)도 진행 신호다. 긴 bash 실행 중엔 delta가 없다.
                  if (part?.sessionID === sessionId) {
                    if (part.type !== 'retry') clearRetry();
                    resetTimeout();
                  }
                  const routed = routeMessagePartUpdated(routerState, part, assistantMessageId);
                  if (routed?.action === 'part') {
                    onPart?.(routed.part);
                  } else if (routed?.action === 'debug') {
                    debugLog('INFO', `Non-text part for assistant message - sessionId=${sessionId}, messageId=${assistantMessageId}, partId=${part.id}, partType=${routed.partType}`);
                  }
                  // 카드(routed.part)가 먼저 그려진 뒤에 진행 상황을 붙인다
                  if (part?.sessionID === sessionId) emitSubagent(subagents.onRootPart(part));
                  break;
                }
                case 'message.part.delta': {
                  const routed = routeMessagePartDelta(routerState, evt.properties);
                  if (routed?.action === 'chunk') {
                    clearRetry();
                    buffer += routed.delta;
                    emitChunk(routed.delta);
                    resetTimeout();
                  } else if (routed?.action === 'part') {
                    clearRetry();
                    onPart?.(routed.part);
                    resetTimeout();
                  }
                  break;
                }
                case 'session.idle': {
                  await completeAsIdle('idle');
                  if (completed) return;
                  break; // 대기 메시지가 남아 완료를 미뤘다 → 계속 받는다
                }
                case 'session.status': {
                  // busy/retry = 서버가 아직 처리 중. retry는 제공자 재시도(레이트 리밋 등) 안내를 남긴다.
                  const st = evt.properties?.status;
                  if (st?.type === 'retry') { noteRetry(st, sessionId); break; }
                  if (st?.type === 'busy') { clearRetry(); resetTimeout(); }
                  // session.idle은 deprecated 경로라 status idle도 완료 신호로 받는다(프롬프트 처리를 본 뒤에만).
                  if (st?.type === 'idle' && assistantMessageId && evt.properties?.sessionID === sessionId) {
                    await completeAsIdle('status-idle');
                    if (completed) return;
                  }
                  break;
                }
                case 'server.instance.disposed': {
                  // 소프트 재시작(POST /global/dispose) 시 서버가 SSE 스트림을 끊는다.
                  // 아래 "스트림 정상 종료 → Last-Event-ID 재연결" 경로가 자동으로 다시
                  // 붙으므로 여기서는 진단용 기록만 남긴다. 단, 진행 중이던 프롬프트는
                  // Instance와 함께 사라지므로 응답은 오지 않는다(타임아웃 폴백에 맡긴다).
                  debugLog('INFO', `Server instance disposed - directory=${evt.properties?.directory || '?'}, sessionId=${sessionId}`);
                  break;
                }
                case 'session.error': {
                  completed = true;
                  clearTimeout(timeoutId);
                  controller.abort();
                  detach();
                  const errMsg = evt.properties?.error?.data?.message
                    || evt.properties?.error?.message
                    || evt.properties?.error?.name
                    || '오류가 발생했습니다';
                  debugLog('ERROR', `Session error - sessionId=${sessionId}, error=${errMsg}`);
                  complete(null, errMsg);
                  return;
                }
              }
              } // for (const evt of evts)
            } catch (e) {
              console.error('SSE 파싱 오류:', e, sseData);
              debugLog('ERROR', `SSE parse error - sessionId=${sessionId}, error=${e.message}`);
            }
          }
        }

        // 스트림 정상 종료 → Last-Event-ID 로 재연결
        if (!completed && !controller.signal.aborted) {
          await new Promise(r => setTimeout(r, 500));
          connect(currentId, true);
        }
      } catch (error) {
        if (error.name === 'AbortError') return;
        debugLog('ERROR', `SSE error - ${error.message}, sessionId=${sessionId}`);
        console.error('SSE 오류:', error);
        resolveOnce();
        if (!completed && !controller.signal.aborted) {
          await new Promise(r => setTimeout(r, 2000));
          connect(currentId, true);
        }
      }
    }

    // 재연결 직후 세션이 이미 idle이면(= 끊긴 사이 완료) 완료 처리한다.
    // 사용자 응답 대기 중인 요청이 있으면 서버는 busy이므로 건드리지 않는다.
    async function checkIdleAfterReconnect() {
      try {
        const r = await fetchStatusMap(port, directory, 3000);
        // 어시스턴트 메시지를 아직 못 봤다면 프롬프트가 처리되기 전일 수 있다 → idle을 완료로 보지 않는다(타임아웃 폴백에 맡김).
        if (!r.reachable || completed || !assistantMessageId) return;
        const st = r.map?.[sessionId];
        if (!st || st.type === 'idle') await completeAsIdle('reconnect-check');
      } catch (e) {
        debugLog('WARN', `Idle check after reconnect failed - sessionId=${sessionId}, error=${e.message}`);
      }
    }

    connect();
    // 5초 내 server.connected 없으면 강제 resolve
    setTimeout(resolveOnce, 5000);
  });
}

/**
 * 현재 서버 설정 가져오기
 */
async function getCurrentServerConfig() {
  const port = await ensureOpenCodeServer();
  if (!port) return null;

  try {
    const response = await ocFetch(`http://127.0.0.1:${port}/config`);
    if (response.ok) {
      return await response.json();
    }
  } catch (error) {
    console.error('서버 설정 가져오기 실패:', error);
  }
  return null;
}

/**
 * 모델 목록 가져오기
 */
async function getAvailableModels() {
  const port = await ensureOpenCodeServer();
  if (!port) return [];

  try {
    // v2: 모델 목록(/api/model)을 제공자(/api/provider)별로 묶어 1.x providers[] 모양으로 바꾼다.
    // 서버가 막 떴으면 카탈로그가 찰 때까지 기다린다(waitForV2Catalog). 제공자 이름은 그 뒤에 읽어야 채워져 있다.
    if ((await apiFor(port)) === 'v2') {
      const models = await waitForV2Catalog(port);
      if (!models) return [];
      const pr = await ocFetch(`http://127.0.0.1:${port}/api/provider`, { signal: AbortSignal.timeout(5000) }).catch(() => null);
      return v2ModelsToProviders(models, pr?.ok ? await pr.json().catch(() => null) : null);
    }
    const response = await ocFetch(`http://127.0.0.1:${port}/config/providers`);
    if (response.ok) {
      const data = await response.json();
      return data.providers || [];
    }
    debugLog('WARN', `REST /config/providers failed - status=${response.status}`);
  } catch (error) {
    debugLog('WARN', `REST /config/providers error - ${error.message}`);
    console.error('모델 목록 가져오기 실패:', error);
  }
  return [];
}

/**
 * 모델 변경
 */
async function setModel(providerId, modelName) {
  const port = await ensureOpenCodeServer();
  if (!port) return false;

  try {
    const response = await ocFetch(`http://127.0.0.1:${port}/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: providerId,
        model: modelName
      })
    });
    return response.ok;
  } catch (error) {
    console.error('모델 변경 실패:', error);
    return false;
  }
}

/**
 * 서버의 현재 모델 정보를 동기화
 */
async function syncModelFromServer(port) {
  try {
    // v2: 서버 기본 모델(/api/model/default, 없으면 data null). 모델은 세션별이라 새 세션 생성 때 이 값을 넘긴다.
    if ((await apiFor(port)) === 'v2') {
      const r = await ocFetch(`http://127.0.0.1:${port}/api/model/default`, { signal: AbortSignal.timeout(5000) });
      const model = r.ok ? v2DefaultModel(await r.json()) : null;
      if (model) {
        selectedModel = model;
        chrome.storage.local.set({ selectedModel });
      }
      return;
    }
    const response = await ocFetch(`http://127.0.0.1:${port}/config`);
    if (response.ok) {
      const config = await response.json();
      // config.model은 "providerID/modelID" 형식의 문자열. config.provider는 선택된
      // provider가 아니라 opencode.json에 정의된 커스텀 provider 목록 객체이므로 사용하지 않는다.
      if (typeof config.model === 'string' && config.model.includes('/')) {
        const separatorIndex = config.model.indexOf('/');
        const providerID = config.model.slice(0, separatorIndex);
        const modelID = config.model.slice(separatorIndex + 1);
        selectedModel = { providerID, modelID };
        chrome.storage.local.set({ selectedModel });
        console.log('서버 모델 동기화됨:', selectedModel);
      }
    }
  } catch (error) {
    console.log('서버 모델 동기화 실패:', error);
  }
}

// ============================================
// Chrome 메시징 (Side Panel과 통신)
// ============================================

// 메시지 핸들러
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      await stateLoaded;
      const senderViewTabId = typeof sender?.tab?.id === 'number' ? sender.tab.id : null;
      switch (message.action) {
        case 'init-server':
          const port = await ensureOpenCodeServer({ userInitiated: true, force: Boolean(message.force) });
          if (port && !selectedModel) {
            await syncModelFromServer(port);
            if (!selectedModel) {
              const models = await getAvailableModels();
              if (models.length > 0 && models[0].models) {
                const provider = models[0];
                const firstModel = Array.isArray(provider.models)
                  ? provider.models[0]
                  : Object.values(provider.models)[0];
                if (firstModel) {
                  selectedModel = {
                    providerID: provider.id,
                    modelID: firstModel.id || firstModel.name
                  };
                  chrome.storage.local.set({ selectedModel });
                  console.log('첫 번째 model 자동 선택:', selectedModel);
                }
              }
            }
          }
          const reason = port ? undefined
            : nativeHostMissingFlag ? 'native-host-missing'
            : startFailure ? startFailure.reason
            : undefined;
          nativeHostMissingFlag = false;
          sendResponse({
            success: !!port, available: !!port, port, version: serverState.version, apiVersion: port ? serverState.apiVersion : null, reason,
            ...(reason === 'host-outdated' ? { required: MIN_HOST_VERSION } : {})
          });
          break;

        case 'create-session': {
          const sessionId = await createSession(message.title || 'New Chat');
          currentSessionId = sessionId;
          const view = senderViewTabId != null ? getView(detachedViews, senderViewTabId) : null;
          if (view) {
            updateViewSession(detachedViews, { viewTabId: senderViewTabId, newSessionId: sessionId });
            if (!view.sourceClosed && typeof view.sourceTabId === 'number') {
              tabSessions.set(view.sourceTabId, sessionId);
            }
            persistState();
          } else if (message.tabId) {
            tabSessions.set(message.tabId, sessionId);
            persistState();
          }
          sendResponse({ success: true, sessionId });
          break;
        }

        case 'list-sessions': {
          const port = await ensureOpenCodeServer();
          if (!port) { sendResponse({ success: false, error: 'OpenCode 서버 연결 실패' }); break; }
          const headers = {};
          const dirHeader = buildDirectoryHeader(await getWorkingDirectory());
          if (dirHeader) headers['x-opencode-directory'] = dirHeader;
          // 폴더를 지정하면(폴더 목록의 🕘) 그 폴더의 세션만 보여준다. 기본 목록은 최근 100개뿐이라
          // 오래 안 쓴 폴더의 세션이 빠지므로 넉넉히 받는다(roots: 하위 에이전트 세션은 서버에서 뺀다).
          const filterKey = message.directory ? folderKey(message.directory) : null;
          const listV2 = (await apiFor(port)) === 'v2';
          let raw;
          try {
            if (listV2 || filterKey) {
              raw = await fetchServerSessions(port, { limit: filterKey ? 1000 : 100, headers });
            } else {
              const listRes = await ocFetch(`http://127.0.0.1:${port}/session`, { headers, signal: AbortSignal.timeout(5000) });
              if (!listRes.ok) throw new Error(`세션 목록 조회 실패: ${listRes.status}`);
              raw = await listRes.json();
            }
          } catch (e) {
            sendResponse({ success: false, error: e.message });
            break;
          }
          // 패널을 열 때마다 빈 세션이 만들어지므로, 메시지가 하나라도 있는 세션만 보여준다.
          // (x-opencode-directory 헤더는 목록을 필터링하지 않아 모든 디렉터리의 세션이 온다.)
          const candidates = (Array.isArray(raw) ? raw : [])
            .filter(x => x?.id && !x.parentID) // 서브에이전트 세션 제외
            .filter(x => !filterKey || folderKey(x.directory) === filterKey)
            .sort((a, b) => (b.time?.updated || 0) - (a.time?.updated || 0))
            .slice(0, 60);
          const hasMsg = await Promise.all(candidates.map(async x => {
            try {
              const r = await ocFetch(listV2
                ? `http://127.0.0.1:${port}/api/session/${encodeURIComponent(x.id)}/message?limit=1`
                : `http://127.0.0.1:${port}/session/${x.id}/message?limit=1`, { signal: AbortSignal.timeout(3000) });
              if (!r.ok) return false;
              return v2List(await r.json()).length > 0;
            } catch { return false; }
          }));
          const list = candidates
            .filter((_, i) => hasMsg[i])
            .slice(0, 30)
            .map(x => ({
              id: x.id,
              title: x.title || '',
              updated: x.time?.updated || x.time?.created || 0,
              dir: (x.directory || '').split(/[\\/]/).filter(Boolean).pop() || '',
              directory: x.directory || ''
            }));
          sendResponse({ success: true, sessions: list });
          break;
        }

        case 'switch-session': {
          const port = await ensureOpenCodeServer();
          if (!port) { sendResponse({ success: false, error: 'OpenCode 서버 연결 실패' }); break; }
          const senderView = senderViewTabId != null ? getView(detachedViews, senderViewTabId) : null;
          // 충돌 검사는 분리 화면만 대상으로 한다(activeTabs는 X로 닫아도 남으므로 패널 판정에 쓰지 않는다).
          // 또한 conflict 응답에는 error를 넣지 않아야 sendMessageToBackground가 reject하지 않고 conflict를 전달한다.
          const conflictView = findBySessionId(detachedViews, message.sessionId, { excludeViewTabId: senderViewTabId });
          if (conflictView) {
            if (await isViewTabAlive(conflictView)) {
              sendResponse({ success: false, conflict: { viewTabId: conflictView.viewTabId } });
              break;
            }
            cleanupClosedDetachedView(conflictView.viewTabId, 'stale-conflict');
          }
          if (!(await checkSessionExists(port, message.sessionId))) {
            sendResponse({ success: false, error: '세션을 찾을 수 없습니다' });
            break;
          }
          sessions.set(message.sessionId, { id: message.sessionId, created: Date.now(), port, active: true });
          const effectiveSourceTabId = senderView
            ? (senderView.sourceClosed ? null : senderView.sourceTabId)
            : (typeof message.tabId === 'number' ? message.tabId : null);
          if (senderView) {
            updateViewSession(detachedViews, { viewTabId: senderViewTabId, newSessionId: message.sessionId });
            if (!senderView.sourceClosed && typeof senderView.sourceTabId === 'number') {
              tabSessions.set(senderView.sourceTabId, message.sessionId);
            }
            persistState();
          } else if (message.tabId) {
            tabSessions.set(message.tabId, message.sessionId);
            persistState();
          }
          currentSessionId = message.sessionId;
          debugLog('INFO', `switch-session: tabId=${effectiveSourceTabId ?? 'none'}, viewTabId=${senderViewTabId ?? 'panel'}, sessionId=${message.sessionId}`);
          sendResponse({ success: true, sessionId: message.sessionId });
          break;
        }

        case 'cancel-message': {
          const ctrl = eventSources.get(message.sessionId);
          if (ctrl) {
            ctrl.abort();
            eventSources.delete(message.sessionId);
          }
          // 로컬 SSE만 끊으면 서버 tool이 계속 돌아 세션이 busy로 남는다 → 서버도 중단
          const abortPort = sessions.get(message.sessionId)?.port ?? serverState.port;
          if (abortPort) await abortServerSession(abortPort, message.sessionId);
          sendResponse({ success: true });
          break;
        }

        // 사이드패널이 다시 그릴 때 대기 중인 권한/질문 카드를 복원한다.
        // SW가 재시작돼 메모리가 비었으면 서버의 대기 목록(GET /permission, /question)에서 본 세션 것만 가져온다.
        case 'get-pending-interactions': {
          const sid = message.sessionId;
          const known = pendingInteractions.get(sid);
          if (known?.size) {
            sendResponse({ success: true, items: [...known.values()] });
            break;
          }
          const listPort = sessions.get(sid)?.port ?? serverState.port;
          const items = [];
          if (sid && listPort) {
            const { permissions, questions } = await fetchPendingAsks(listPort, sid);
            for (const p of permissions) {
              if (p?.sessionID !== sid) continue;
              items.push({ kind: 'permission', id: p.id, sessionID: p.sessionID, fromSubagent: false,
                permission: p.permission, patterns: p.patterns || [], always: p.always || [] });
            }
            for (const q of questions) {
              if (q?.sessionID !== sid) continue;
              items.push({ kind: 'question', id: q.id, sessionID: q.sessionID, fromSubagent: false, questions: q.questions || [], ...v2FormPartFields(q) });
            }
          }
          sendResponse({ success: true, items });
          break;
        }

        // 권한/질문 요청에 대한 사용자 응답. 요청은 instance(디렉터리) 단위로 보관되므로 프롬프트와 같은 디렉터리 헤더를 보낸다.
        case 'reply-permission':
        case 'reply-question':
        case 'reject-question': {
          const replyPort = sessions.get(message.sessionId)?.port ?? serverState.port;
          if (!replyPort) throw new Error('OpenCode 서버 연결 실패');
          const rawRequestId = message.requestId || '';
          const requestId = encodeURIComponent(rawRequestId);
          const headers = { 'Content-Type': 'application/json' };
          const dirHeader = buildDirectoryHeader(await getSessionDirectory(message.sessionId, replyPort));
          if (dirHeader) headers['x-opencode-directory'] = dirHeader;
          const post = (path, body, method = 'POST') => ocFetch(`http://127.0.0.1:${replyPort}${path}`, {
            method, headers, ...(body !== undefined && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000)
          });
          const v2 = (await apiFor(replyPort)) === 'v2';

          let res;
          if (v2) {
            // v2는 요청이 세션 아래에 있다. 하위 에이전트의 요청이면 그 하위 세션 id를 써야 하므로 카드의 sessionID를 찾는다.
            // SW가 재시작돼 메모리에 없으면 서버 대기 목록에서 다시 찾는다(form 응답에는 필드 key가 필요하다).
            let part = pendingInteractions.get(message.sessionId)?.get(rawRequestId) || null;
            if (!part && message.action !== 'reply-permission') {
              const { questions } = await fetchPendingAsks(replyPort, message.sessionId);
              part = questions.find((q) => q.id === rawRequestId) || null;
            }
            const reqSession = encodeURIComponent(part?.sessionID || message.requestSessionId || message.sessionId);
            if (message.action === 'reply-permission') {
              const decision = ['once', 'always', 'reject'].includes(message.reply) ? message.reply : 'reject';
              res = await post(`/api/session/${reqSession}/permission/${requestId}/reply`, { decision });
            } else if (message.action === 'reply-question') {
              if (!part?.fields?.length) throw new Error('질문 정보를 찾지 못했습니다');
              res = await post(`/api/session/${reqSession}/form/${requestId}/reply`, { answer: v2FormAnswer(part.fields, message.answers) });
            } else {
              res = await post(`/api/session/${reqSession}/form/${requestId}`, undefined, 'DELETE');
            }
          } else if (message.action === 'reply-permission') {
            const reply = ['once', 'always', 'reject'].includes(message.reply) ? message.reply : 'reject';
            res = await post(`/permission/${requestId}/reply`, { reply });
            // 구버전 opencode는 세션 하위 경로만 있다.
            if (res.status === 404 && message.requestSessionId) {
              res = await post(`/session/${encodeURIComponent(message.requestSessionId)}/permissions/${requestId}`, { response: reply });
            }
          } else if (message.action === 'reply-question') {
            const answers = Array.isArray(message.answers)
              ? message.answers.map(a => (Array.isArray(a) ? a.map(String) : []))
              : [];
            res = await post(`/question/${requestId}/reply`, { answers });
          } else {
            res = await post(`/question/${requestId}/reject`, {});
          }
          const body = res.ok ? '' : await res.text().catch(() => '');
          debugLog(res.ok ? 'INFO' : 'ERROR', `${message.action} - requestId=${message.requestId}, status=${res.status}${body ? `, body=${body.slice(0, 300)}` : ''}`);
          if (!res.ok) throw new Error(`응답 전송 실패: ${res.status}`);
          sendResponse({ success: true });
          break;
        }

        case 'send-message': {
          if (!sessions.has(message.sessionId)) {
            const recoveredPort = await ensureOpenCodeServer();
            if (recoveredPort) {
              sessions.set(message.sessionId, {
                id: message.sessionId,
                port: recoveredPort,
                active: true
              });
            }
          }
          // readPage: 빠른 실행 버튼·"브라우저 기준으로 읽기" — 이번 한 번은 설정과 무관하게 본문을 읽어 보낸다
          // skipPageContext: 다이어그램 수정 요청 등 — 설정·세션별 full·override와 무관하게 페이지 정보를 붙이지 않고 읽지도 않는다
          // pageContentOverride: JIRA REST 등 이미 읽은 구조화 본문(DOM 스크래핑 생략)
          const tabInfo = await resolvePromptTabInfo(message);
          let replacedSessionId = null;

          const doSendMessage = async (sid) => {
            await sendMessage(
              sid,
              message.message,
              tabInfo,
              (chunk, seq) => {
                chrome.runtime.sendMessage({
                  action: 'message-chunk',
                  sessionId: message.sessionId,
                  chunk: chunk,
                  seq
                }).catch(() => {});
              },
              (final, error, meta) => {
                // 오류는 화면을 다시 그려도 남도록 세션에 기록한다(다른 탭에 있는 동안 난 오류도 돌아오면 보인다).
                if (error) addSessionNotice(sid, meta?.anchorId, error);
                chrome.runtime.sendMessage({
                  action: 'message-complete',
                  sessionId: message.sessionId,
                  content: final,
                  error: error,
                  ...(replacedSessionId && { newSessionId: replacedSessionId })
                }).catch(() => {});
              },
              (part) => {
                chrome.runtime.sendMessage({
                  action: 'message-part',
                  sessionId: message.sessionId,
                  part
                }).catch(() => {});
              }
            );
          };

          try {
            await doSendMessage(message.sessionId);
          } catch (err) {
            if (err.message && err.message.includes('400')) {
              const oldCtrl = eventSources.get(message.sessionId);
              if (oldCtrl) { oldCtrl.abort(); eventSources.delete(message.sessionId); }
              sessions.delete(message.sessionId);

              debugLog('INFO', `Session stale (400), recreating - oldSessionId=${message.sessionId}`);
              const newId = await createSession('New Chat');
              replacedSessionId = newId;

              for (const [tabId, sid] of tabSessions) {
                if (sid === message.sessionId) { tabSessions.set(tabId, newId); break; }
              }
              updateViewSession(detachedViews, {
                viewTabId: senderViewTabId,
                oldSessionId: message.sessionId,
                newSessionId: newId
              });
              persistState();

              await doSendMessage(newId);
            } else {
              debugLog('ERROR', `send-message failed (non-400) - ${err.message}, sessionId=${message.sessionId}`);
              throw err;
            }
          }
          sendResponse({ success: true, ...(tabInfo.pageRead && { pageRead: tabInfo.pageRead }) });
          break;
        }

        // 사이드패널의 exit: 이 탭의 패널을 닫고 세션 연결을 끊는다. 서버 세션(대화 기록)은 지우지 않는다
        // (탭을 닫을 때와 다름) → /sessions로 이어갈 수 있고, 다음에 패널을 열면 get-tab-session이 새 세션을 만든다.
        case 'exit-panel': {
          const { tabId, sessionId, viewMode } = message;
          const exitViewTabId = senderViewTabId;
          if (sessionId) {
            stopPromptStream(sessionId); // 응답 중이었다면 사이드패널이 cancel-message로 이미 중단했다
            pendingInteractions.delete(sessionId);
          }
          const removedView = exitViewTabId != null ? removeView(detachedViews, exitViewTabId) : null;
          redockSnapshots.delete(exitViewTabId);
          const effectiveTabId = tabId ?? (removedView && !removedView.sourceClosed ? removedView.sourceTabId : null);
          if (effectiveTabId != null) {
            clearDetachedBadge(effectiveTabId);
            tabSessions.delete(effectiveTabId);
            activeTabs.delete(effectiveTabId);
            tabLastShownInfo.delete(effectiveTabId);
          }
          if (removedView || effectiveTabId != null) persistState();
          debugLog('INFO', `exit-panel: tabId=${effectiveTabId ?? 'none'}, viewTabId=${exitViewTabId ?? 'panel'}, sessionId=${sessionId || 'none'} (session kept on server)`);
          sendResponse({ success: true });
          // 이 탭 전용 패널을 비활성화하면 패널이 닫힌다(탭 전환 때와 같은 방식). 응답을 먼저 보낸 뒤 닫는다.
          if (viewMode !== 'tab' && viewMode !== 'popup' && effectiveTabId != null && chrome.sidePanel) {
            chrome.sidePanel.setOptions({ tabId: effectiveTabId, enabled: false }).catch((e) => {
              debugLog('WARN', `exit-panel: sidePanel.setOptions failed - ${e.message}`);
            });
          }
          break;
        }

        // 응답 중에 보낸 메시지: 진행 중인 구독을 유지한 채 서버 큐에 넣는다(queueMessage 참고).
        case 'queue-message': {
          const tabInfo = await resolvePromptTabInfo(message);
          const result = await queueMessage(message.sessionId, message.message, tabInfo);
          sendResponse({ success: true, ...result, ...(tabInfo.pageRead && { pageRead: tabInfo.pageRead }) });
          break;
        }

        // webfetch 실패 카드의 "이 세션에서 계속": 이 세션은 전역 설정과 무관하게 본문을 읽어 보낸다(브라우저를 닫으면 사라진다).
        case 'set-session-page-context': {
          const { sessionId, mode } = message;
          if (!sessionId) throw new Error('세션이 없습니다.');
          const { sessionPageContext = {} } = await chrome.storage.session.get('sessionPageContext');
          if (mode === 'full') sessionPageContext[sessionId] = 'full';
          else delete sessionPageContext[sessionId];
          await chrome.storage.session.set({ sessionPageContext });
          debugLog('INFO', `set-session-page-context: sessionId=${sessionId}, mode=${mode === 'full' ? 'full' : 'default'}`);
          sendResponse({ success: true });
          break;
        }

        case 'get-session-page-context':
          sendResponse({ success: true, mode: (await getSessionPageContext(message.sessionId)) || null });
          break;

        // 페이지 말풍선의 빠른 실행 버튼 (lib/quick-actions.mjs). url이 있으면 그 페이지에서 보이는 것만 visible로 표시한다.
        case 'get-quick-actions': {
          const list = await loadQuickActions();
          const host = hostnameOf(message.url || '');
          sendResponse({
            success: true,
            actions: list.map((a) => ({ ...a, visible: isQuickActionVisible(a, host) })),
            hiddenBuiltins: list.filter((a) => a.builtin && a.enabled === false).length,
            limits: QUICK_ACTION_LIMITS // 편집 폼의 글자 수 표시·한도(사이드패널은 lib을 불러오지 않는다)
          });
          break;
        }

        case 'save-quick-action': {
          const list = await loadQuickActions();
          const res = upsertQuickAction(list, message.quickAction || {});
          if (!res.ok) {
            sendResponse({ success: false, error: res.error, params: res.params });
            break;
          }
          await storeQuickActions(res.list);
          sendResponse({ success: true, action: res.action });
          break;
        }

        case 'delete-quick-action':
          await storeQuickActions(removeQuickAction(await loadQuickActions(), message.id));
          sendResponse({ success: true });
          break;

        case 'set-quick-action-enabled':
          await storeQuickActions(setQuickActionEnabled(await loadQuickActions(), message.id, message.enabled));
          sendResponse({ success: true });
          break;

        case 'show-all-quick-actions':
          await storeQuickActions(enableAllBuiltins(await loadQuickActions()));
          sendResponse({ success: true });
          break;

        // 빠른 실행 버튼 내보내기/가져오기(⚙). 가져오기는 합치기다(lib/quick-actions.mjs mergeQuickActions).
        case 'export-quick-actions':
          sendResponse({ success: true, data: exportQuickActions(await loadQuickActions()) });
          break;

        case 'import-quick-actions': {
          let incoming;
          try {
            if (typeof message.text !== 'string' || message.text.length > 1_000_000) throw new Error('invalid-format');
            incoming = parseQuickActionsFile(message.text);
          } catch {
            sendResponse({ success: false, error: '빠른 실행 버튼 파일 형식이 올바르지 않습니다' });
            break;
          }
          const { list, added, skipped } = mergeQuickActions(await loadQuickActions(), incoming);
          if (added) await storeQuickActions(list);
          debugLog('INFO', `import-quick-actions: added=${added}, skipped=${skipped}`);
          sendResponse({ success: true, added, skipped, total: list.filter((a) => !a.builtin).length });
          break;
        }

        case 'move-quick-action':
          await storeQuickActions(moveQuickAction(await loadQuickActions(), message.id, message.dir, hostnameOf(message.url || '')));
          sendResponse({ success: true });
          break;

        case 'has-tab-session':
          sendResponse({
            has: tabSessions.has(message.tabId) && !findBySourceTabId(detachedViews, message.tabId)
          });
          break;

        case 'get-tab-session': {
          const tabId = message.tabId;
          const reason = message.reason || 'unknown';
          // 2차 방어선: SW Cold Start 직후 Side Panel이 열렸더라도 이미 분리 화면이 살아 있으면 그쪽 정보를 돌려준다.
          if (tabId) {
            const existingView = findBySourceTabId(detachedViews, tabId);
            if (existingView) {
              const alive = await isViewTabAlive(existingView);
              if (alive) {
                sendResponse({
                  success: true,
                  sessionId: existingView.sessionId,
                  isNew: false,
                  detached: {
                    kind: existingView.kind,
                    viewTabId: existingView.viewTabId
                  }
                });
                break;
              }
              cleanupClosedDetachedView(existingView.viewTabId, 'stale-get-tab-session');
            }
          }
          const existingId = tabId ? tabSessions.get(tabId) : null;
          let hasInSessions = existingId ? sessions.has(existingId) : false;

          if (existingId && !hasInSessions) {
            const port = await ensureOpenCodeServer();
            if (port) {
              const alive = await checkSessionExists(port, existingId);
              if (alive) {
                sessions.set(existingId, { id: existingId, created: Date.now(), port, active: true });
                hasInSessions = true;
                debugLog('INFO', `get-tab-session: recovered orphaned session after SW restart - sessionId=${existingId}`);
              }
            }
          }

          debugLog('INFO', `get-tab-session: reason=${reason}, tabId=${tabId}, existingId=${existingId || 'none'}, hasInSessions=${hasInSessions}`);
          if (existingId && hasInSessions) {
            const draft = await consumeViewDraft(existingId);
            const { gitSnapshot, mermaidCache } = consumeViewHandoff(existingId);
            sendResponse({
              success: true,
              sessionId: existingId,
              isNew: false,
              ...(draft && { draft }),
              ...(gitSnapshot && { gitSnapshot }),
              ...(mermaidCache && { mermaidCache })
            });
          } else {
            debugLog('WARN', `get-tab-session: recreating - reason=${reason}, tabId=${tabId}, discardedSessionId=${existingId || 'none'}, cause=${!existingId ? 'no tabSessions entry' : 'not in sessions map, server confirmed gone'}`);
            const newId = await createSession(message.title || 'New Chat');
            if (tabId) { tabSessions.set(tabId, newId); persistState(); }
            currentSessionId = newId;
            debugLog('INFO', `get-tab-session: recreated - reason=${reason}, tabId=${tabId}, oldSessionId=${existingId || 'none'}, newSessionId=${newId}`);
            sendResponse({ success: true, sessionId: newId, isNew: true });
          }
          break;
        }

        case 'get-jira-graph': {
          sendResponse(await getJiraGraph(message));
          break;
        }

        case 'get-jira-content': {
          sendResponse(await getJiraContent(message));
          break;
        }

        case 'get-session-history': {
          const result = await getSessionHistory(message.sessionId);
          sendResponse(result);
          break;
        }

        // sessionId가 있으면 그 세션의 폴더(탭마다 다를 수 있다), 없으면 새 세션의 기본 폴더.
        // isDefault: 서버 cwd와 같은 폴더(사이드패널이 "기본값"으로 흐리게 표시).
        case 'get-working-directory': {
          if (!message.sessionId) {
            sendResponse({ directory: await getWorkingDirectory() });
            break;
          }
          const directory = await getSessionDirectory(message.sessionId);
          const defaultDirectory = await getDefaultDirectory();
          sendResponse({ directory, isDefault: !directory || sameDirectory(directory, defaultDirectory), defaultDirectory });
          break;
        }

        case 'get-default-directory':
          sendResponse({ directory: await getDefaultDirectory() });
          break;

        case 'set-working-directory': {
          let normalized = await normalizeWorkingDirectory(message.directory || '');
          // 존재하지 않는 경로를 저장하면 opencode가 오류 없이 빈 응답만 돌려주므로,
          // 저장 전에 host로 변환·검증한다. host가 구버전이면 검증을 생략한다.
          if (normalized) {
            const check = await resolveDirectoryViaHost(message.directory || normalized);
            if (check.checked) {
              if (!check.exists) {
                debugLog('WARN', `set-working-directory: 디렉토리 없음 - input=${message.directory}, resolved=${check.path}`);
                sendResponse({ success: false, error: 'dir-not-found', path: check.path || normalized });
                break;
              }
              if (check.converted) {
                debugLog('INFO', `set-working-directory: host 변환 - ${normalized} -> ${check.path}${check.note ? ` (${check.note})` : ''}`);
                normalized = check.path;
              }
            }
          }
          // 바꾼 폴더는 새 세션의 기본값이 된다. 다른 탭의 기존 세션은 원래 폴더로 계속 동작하고,
          // 그 탭에서 새 세션을 시작할 때(/new, exit 후 다시 열기 등)부터 이 폴더가 적용된다.
          await chrome.storage.local.set({ workingDirectory: normalized });
          if (normalized) await recordRecentFolder(normalized);

          // opencode 세션은 생성 시점의 x-opencode-directory 헤더로 디렉토리가
          // 고정되며, 이후 헤더 값을 바꿔도 반영되지 않는다. 따라서 이 탭 세션의 폴더와
          // 다르면, 기존 세션을 버리고 새 세션을 만들어야 새 디렉토리가 적용된다.
          let newSessionId = null;
          const tabId = message.tabId;
          const oldSessionId = message.sessionId || (tabId ? tabSessions.get(tabId) : null);
          const previous = oldSessionId ? await getSessionDirectory(oldSessionId) : '';
          const effective = normalized || await getDefaultDirectory();
          if (oldSessionId && !sameDirectory(effective, previous)) {
            try {
              // 이전 대화는 서버에 남긴다(/sessions로 다시 불러오면 원래 폴더로 이어진다)
              await releaseSession(oldSessionId, 'working-directory-changed');
              newSessionId = await createSession('Chrome Extension Chat');
              const senderView = senderViewTabId != null ? getView(detachedViews, senderViewTabId) : null;
              if (senderView) {
                updateViewSession(detachedViews, { viewTabId: senderViewTabId, oldSessionId, newSessionId });
                if (!senderView.sourceClosed && typeof senderView.sourceTabId === 'number') {
                  tabSessions.set(senderView.sourceTabId, newSessionId);
                }
              } else if (tabId) {
                tabSessions.set(tabId, newSessionId);
              }
              persistState();
              debugLog('INFO', `Working directory changed - session recreated (old=${oldSessionId} @ ${previous}, new=${newSessionId} @ ${effective})`);
            } catch (e) {
              debugLog('ERROR', `Working directory changed but session recreate failed - ${e.message}`);
            }
          }

          sendResponse({ success: true, directory: normalized, newSessionId });
          break;
        }

        // ---- 작업 폴더 즐겨찾기·최근 목록 ----
        case 'get-folder-list': {
          const store = await chrome.storage.local.get([FOLDER_FAVORITES_KEY, FOLDER_RECENT_KEY, FOLDER_HIDDEN_KEY]);
          let serverSessions = [];
          // SW가 다시 떠서 serverState를 잃었어도 서버 기록을 읽도록 연결을 확인한다.
          const port = await ensureOpenCodeServer();
          if (port) {
            try {
              // 기본 목록은 최근 100개라 오래된 폴더가 빠진다. 하위 에이전트 세션은 서버에서 빼고(roots) 넉넉히 받는다.
              serverSessions = await fetchServerSessions(port, { limit: 1000 });
            } catch (e) {
              debugLog('WARN', `get-folder-list: session list failed - ${e.message}`);
            }
          }
          const list = buildFolderList({
            sessions: Array.isArray(serverSessions) ? serverSessions : [],
            recent: store[FOLDER_RECENT_KEY] || [],
            favorites: store[FOLDER_FAVORITES_KEY] || [],
            hidden: store[FOLDER_HIDDEN_KEY] || [],
            runtime: serverState.runtime || null
          });
          sendResponse({ success: true, ...list });
          break;
        }

        case 'set-folder-favorite': {
          const path = String(message.path || '').trim();
          if (!path) { sendResponse({ success: false }); break; }
          const key = folderKey(path);
          const favs = (await chrome.storage.local.get(FOLDER_FAVORITES_KEY))[FOLDER_FAVORITES_KEY] || [];
          const rest = favs.filter(f => folderKey(f.path) !== key);
          const existing = favs.find(f => folderKey(f.path) === key);
          let next = rest;
          if (message.favorite) {
            const name = typeof message.name === 'string' ? message.name.trim().slice(0, 60) : (existing?.name || '');
            const entry = { path: existing?.path || path, name, addedAt: existing?.addedAt || Date.now() };
            // 이미 있으면 자리를 유지(이름만 바꿈), 새로 넣으면 맨 뒤
            next = existing ? favs.map(f => (folderKey(f.path) === key ? entry : f)) : [...favs, entry];
          }
          await chrome.storage.local.set({ [FOLDER_FAVORITES_KEY]: next });
          sendResponse({ success: true });
          break;
        }

        // 즐겨찾기 내보내기/가져오기(⚙). 확장을 삭제하면 storage.local이 지워지므로 백업용이다.
        case 'export-folder-favorites': {
          const favs = (await chrome.storage.local.get(FOLDER_FAVORITES_KEY))[FOLDER_FAVORITES_KEY] || [];
          sendResponse({ success: true, data: { type: FAVORITES_EXPORT_TYPE, version: 1, exportedAt: new Date().toISOString(), favorites: favs } });
          break;
        }

        case 'import-folder-favorites': {
          let incoming;
          try {
            if (typeof message.text !== 'string' || message.text.length > 1_000_000) throw new Error('invalid-format');
            incoming = parseFavoritesFile(message.text);
          } catch {
            sendResponse({ success: false, error: '즐겨찾기 파일 형식이 올바르지 않습니다' });
            break;
          }
          const favs = (await chrome.storage.local.get(FOLDER_FAVORITES_KEY))[FOLDER_FAVORITES_KEY] || [];
          const { merged, added } = mergeFavorites(favs, incoming);
          await chrome.storage.local.set({ [FOLDER_FAVORITES_KEY]: merged });
          debugLog('INFO', `import-folder-favorites: added=${added}, total=${merged.length}`);
          sendResponse({ success: true, added, total: merged.length });
          break;
        }

        // 최근 목록에서 지우기. 최근 목록은 서버 세션 기록에서 만들어지므로 지울 수 없어 숨김으로 기록한다
        // (그 폴더를 다시 고르면 숨김이 풀린다). 세션 자체는 지우지 않는다.
        case 'hide-recent-folder': {
          const key = folderKey(message.path);
          const store = await chrome.storage.local.get([FOLDER_RECENT_KEY, FOLDER_HIDDEN_KEY]);
          const hidden = (store[FOLDER_HIDDEN_KEY] || []).filter(h => folderKey(h) !== key);
          hidden.push(message.path);
          await chrome.storage.local.set({
            [FOLDER_HIDDEN_KEY]: hidden.slice(-200),
            [FOLDER_RECENT_KEY]: (store[FOLDER_RECENT_KEY] || []).filter(r => folderKey(r.path) !== key)
          });
          sendResponse({ success: true });
          break;
        }

        case 'browse-for-folder': {
          try {
            const res = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, { action: 'browse-for-folder' });
            if (res?.directory) {
              // 실제 변환은 sidepanel이 이어서 호출하는 set-working-directory 한 곳에서만 수행
              debugLog('INFO', `browse-for-folder: selected=${res.directory}`);
              sendResponse({ directory: res.directory, warning: res.warning || null });
            } else {
              debugLog('INFO', 'browse-for-folder: cancelled or no directory returned');
              sendResponse({ directory: null });
            }
          } catch (e) {
            debugLog('ERROR', `browse-for-folder: ${e.message}`);
            sendResponse({ directory: null, error: e.message });
          }
          break;
        }

        case 'browse-for-file': {
          try {
            const res = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, { action: 'browse-for-file' });
            if (res?.status === 'error') {
              debugLog('ERROR', `browse-for-file: native host reported error - ${res.error}`);
              sendResponse({ files: [], error: res.error || '파일 선택 실패' });
              break;
            }
            const files = res?.files || [];
            debugLog('INFO', `browse-for-file: selected=${files.length} file(s)`);
            sendResponse({ files, warnings: res?.warnings || [] });
          } catch (e) {
            debugLog('ERROR', `browse-for-file: ${e.message}`);
            sendResponse({ files: [], error: e.message });
          }
          break;
        }

        case 'git-check': {
          const res = await callNativeGit('git-check', message);
          if (res.status !== 'success') {
            sendResponse({ isGit: false, unsupported: res.errorCode === 'host-outdated' || res.errorCode === 'host-unavailable', errorCode: res.errorCode, directory: res.directory || '' });
          } else {
            sendResponse({
              isGit: !!res.isGit,
              root: res.root || '',
              branch: res.branch || '',
              detached: !!res.detached,
              directory: res.directory || '',
              errorCode: res.errorCode || null,
              error: res.error || null,
              safeDirectoryHint: res.safeDirectoryHint || null
            });
          }
          break;
        }

        case 'git-status': {
          const res = await callNativeGit('git-status', message);
          sendResponse(res);
          break;
        }

        case 'git-log': {
          const res = await callNativeGit('git-log', message, {
            limit: message.limit,
            skip: message.skip,
            all: message.all === true,
            query: message.query || '',
            branch: message.branch || '',
            includeBranches: message.includeBranches === true
          });
          sendResponse(res);
          break;
        }

        case 'git-commit-detail': {
          const res = await callNativeGit('git-commit-detail', message, {
            hash: message.hash
          });
          sendResponse(res);
          break;
        }

        case 'git-diff': {
          const res = await callNativeGit('git-diff', message, {
            mode: message.mode,
            hash: message.hash,
            filePath: message.filePath,
            origPath: message.origPath
          });
          sendResponse(res);
          break;
        }

        case 'get-models':
          const models = await getAvailableModels();
          sendResponse({ success: true, models });
          break;

        case 'get-current-model':
          sendResponse({ model: selectedModel });
          break;

        case 'set-model': {
          selectedModel = { providerID: message.providerId, modelID: message.modelName };
          chrome.storage.local.set({ selectedModel }).catch(() => {});
          // v2는 모델이 세션별이다. 지금 세션에도 바로 적용한다(보낼 때도 ensureV2SessionModel이 맞춘다).
          // 새 세션은 createSession이 selectedModel을 model로 넘긴다.
          const modelPort = (message.sessionId && sessions.get(message.sessionId)?.port) || serverState.port;
          if (message.sessionId && modelPort && (await apiFor(modelPort)) === 'v2') await ensureV2SessionModel(modelPort, message.sessionId);
          sendResponse({ success: true });
          break;
        }

        case 'get-hud-status': {
          const hud = await fetchSessionHud(message.sessionId || currentSessionId, { forceLimits: !!message.forceLimits });
          sendResponse(hud);
          break;
        }

        case 'get-usage-limits': {
          const limPort = (message.sessionId && sessions.get(message.sessionId)?.port) || serverState.port;
          if (!limPort) { sendResponse({ limits: null, supported: false }); break; }
          const dir = message.sessionId ? await getSessionDirectory(message.sessionId, limPort) : await getWorkingDirectory();
          const dirHeader = buildDirectoryHeader(dir);
          const lim = await fetchUsageLimits(limPort, dirHeader || '', {
            force: !!message.force,
            headers: dirHeader ? { 'x-opencode-directory': dirHeader } : {}
          });
          sendResponse(lim);
          break;
        }

        case 'get-server-state':
          sendResponse({
            available: serverState.available,
            port: serverState.port,
            version: serverState.version,
            apiVersion: serverState.available ? (serverState.apiVersion || null) : null,
            runtime: serverState.available ? (serverState.runtime || null) : null,
            restarting: Boolean(_hardRestartPromise)
          });
          break;

        case 'get-tab-info':
          const currentTabInfo = await getCurrentTabInfo({ tabId: message.tabId });
          sendResponse(currentTabInfo);
          break;

        case 'get-session':
          const session = sessions.get(message.sessionId);
          sendResponse(session || null);
          break;

        case 'get-commands': {
          const cmdPort = serverState.port;
          if (!cmdPort) { sendResponse({ commands: [] }); break; }
          // skill도 이 목록에 들어 있다. 작업 폴더의 command/skill이 보이도록 세션 폴더로 묻는다.
          const cmdHeaders = await sessionDirectoryHeaders(message.sessionId, cmdPort);
          // v2는 skill이 명령 목록과 따로 있다(/api/skill) — 1.x처럼 한 목록으로 합친다.
          if ((await apiFor(cmdPort)) === 'v2') {
            await waitForV2Catalog(cmdPort); // 서버가 막 떴으면 skill이 일부만 나온다
            const get = (path) => ocFetch(`http://127.0.0.1:${cmdPort}${path}`, { headers: cmdHeaders, signal: AbortSignal.timeout(5000) })
              .then((r) => (r.ok ? r.json() : null)).catch(() => null);
            const [cmds, skills] = await Promise.all([get('/api/command'), get('/api/skill')]);
            sendResponse({ success: true, commands: v2CommandsToV1(cmds, skills) });
            break;
          }
          const cmdRes = await ocFetch(`http://127.0.0.1:${cmdPort}/command`, { headers: cmdHeaders });
          if (!cmdRes.ok) { sendResponse({ commands: [] }); break; }
          const cmdData = await cmdRes.json();
          const commands = Array.isArray(cmdData) ? cmdData : (cmdData.commands || cmdData.items || []);
          sendResponse({ success: true, commands });
          break;
        }

        case 'get-agents': {
          const agentPort = serverState.port;
          if (!agentPort) { sendResponse({ agents: [] }); break; }
          const agentV2 = (await apiFor(agentPort)) === 'v2';
          const agentRes = await ocFetch(`http://127.0.0.1:${agentPort}${agentV2 ? '/api/agent' : '/agent'}`, { headers: await sessionDirectoryHeaders(message.sessionId, agentPort) });
          if (!agentRes.ok) { sendResponse({ agents: [] }); break; }
          const agentData = agentV2 ? v2AgentsToV1(await agentRes.json()) : await agentRes.json();
          const agents = Array.isArray(agentData)
            ? agentData.filter(a => (a.mode === 'primary' || a.mode === 'all') && !a.hidden)
            : [];
          sendResponse({ success: true, agents });
          break;
        }

        case 'set-agent': {
          const agentSessionId = message.sessionId;
          const agentName = message.agentName;
          const agentSetPort = serverState.port;
          if (!agentSetPort) { sendResponse({ error: 'Server not available' }); break; }
          if ((await apiFor(agentSetPort)) === 'v2') {
            // v2: POST /api/session/{id}/agent {agent} → 204
            const r = await ocFetch(`http://127.0.0.1:${agentSetPort}/api/session/${encodeURIComponent(agentSessionId)}/agent`, {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agent: agentName }), signal: AbortSignal.timeout(5000)
            });
            sendResponse({ success: r.ok, agent: r.ok ? agentName : undefined });
            break;
          }
          const agentSetRes = await ocFetch(
            `http://127.0.0.1:${agentSetPort}/session/${agentSessionId}`,
            {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ agent: agentName })
            }
          );
          const agentSetData = await agentSetRes.json();
          sendResponse({ success: agentSetRes.ok, agent: agentSetData.agent });
          break;
        }

        case 'run-command': {
          const runPort = serverState.port || await ensureOpenCodeServer();
          if (!runPort) { sendResponse({ error: 'Server not available' }); break; }
          if (!sessions.has(message.sessionId)) { sendResponse({ error: 'Invalid session' }); break; }
          if ((await apiFor(runPort)) === 'v2') {
            // v2: POST /api/session/{id}/command {name, text, delivery} → 204(비동기). 실행 중 턴에 끼워 넣지 않게 queue.
            const r = await ocFetch(`http://127.0.0.1:${runPort}/api/session/${encodeURIComponent(message.sessionId)}/command`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...(await sessionDirectoryHeaders(message.sessionId, runPort)) },
              body: JSON.stringify({ name: message.commandId, text: typeof message.arguments === 'string' ? message.arguments : '', delivery: 'queue' })
            });
            sendResponse({ success: r.ok, status: r.status });
            break;
          }
          const runRes = await ocFetch(
            `http://127.0.0.1:${runPort}/session/${message.sessionId}/command`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...(await sessionDirectoryHeaders(message.sessionId, runPort)) },
              body: JSON.stringify({ id: message.commandId })
            }
          );
          sendResponse({ success: runRes.ok, status: runRes.status });
          break;
        }

        // MCP는 폴더 instance마다 따로 뜬다(프로젝트 opencode.json의 MCP는 그 폴더에만 있다).
        // 그래서 현재 세션의 폴더(없으면 새 세션의 기본 폴더)로 묻고 켜고 끈다(sessionDirectoryHeaders).
        case 'get-mcp-status': {
          const mcpPort = serverState.port;
          if (!mcpPort) { sendResponse({ success: false, servers: {} }); break; }
          const mcpHeaders = await sessionDirectoryHeaders(message.sessionId, mcpPort);
          const result = await fetchMcpServers(mcpPort, mcpHeaders);
          sendResponse(result.ok ? { success: true, servers: result.servers } : { success: false, servers: {} });
          break;
        }

        case 'toggle-mcp': {
          const togglePort = serverState.port;
          if (!togglePort) { sendResponse({ success: false }); break; }
          const toggleHeaders = await sessionDirectoryHeaders(message.sessionId, togglePort);
          const action = message.connect ? 'connect' : 'disconnect';
          // v2는 experimental 경로다(204). 마이너 버전에서 바뀔 수 있다(docs/opencode_v2_support_plan.md 위험).
          const togglePath = (await apiFor(togglePort)) === 'v2'
            ? `/api/experimental/mcp/${encodeURIComponent(message.name)}/${action}`
            : `/mcp/${encodeURIComponent(message.name)}/${action}`;
          const toggleRes = await ocFetch(`http://127.0.0.1:${togglePort}${togglePath}`, { method: 'POST', headers: toggleHeaders });
          if (!toggleRes.ok) debugLog('WARN', `toggle-mcp: ${togglePath} status=${toggleRes.status}`);
          const { servers } = await fetchMcpServers(togglePort, toggleHeaders);
          sendResponse({ success: toggleRes.ok, servers });
          break;
        }

        // 재시작 전에 다른 탭에서 진행 중인 응답이 있는지 본다. 확장 전용 서버라 진행 중인 응답은
        // 모두 이 SW가 구독 중인 스트림이다(완료·중단되면 eventSources에서 빠진다).
        case 'get-active-streams':
          sendResponse({ success: true, sessionIds: [...eventSources.keys()] });
          break;

        // 소프트 재시작: MCP/skill/agent 등 config 변경을 반영 (프로세스 유지)
        case 'restart-instance': {
          sendResponse(await restartServerInstance(message.sessionId || null));
          break;
        }

        // 하드 재시작: 서버가 응답하지 않거나 상태가 깨졌을 때
        case 'restart-server': {
          sendResponse(await hardRestartServer(message.preferredRuntime));
          break;
        }

        // 설정 화면용: 저장된 우선순위 + 마지막으로 확인된 실행 환경(WSL 여부)
        case 'get-runtime-info': {
          // SW 재시작 등으로 환경을 모르면 host에 물어 확정한다(끝나면 server-runtime-updated로 배지 갱신).
          if (serverState.available && serverState.port && !serverState.runtime) detectRuntimeFromHost(serverState.port);
          const { serverIsWSL } = await chrome.storage.local.get('serverIsWSL');
          sendResponse({
            success: true,
            preferredRuntime: await getPreferredRuntime(),
            serverIsWSL: serverState.runtime
              ? serverState.runtime === 'wsl'
              : (typeof serverIsWSL === 'boolean' ? serverIsWSL : null),
            port: serverState.available ? serverState.port : null,
            apiVersion: serverState.available ? (serverState.apiVersion || null) : null
          });
          break;
        }

        // 설치된 native host가 현재 확장 버전보다 낮은지 확인
        case 'check-host-version': {
          sendResponse(await checkHostVersion());
          break;
        }

        // Web Store에 새 버전이 있는지 Chrome에 확인을 요청한다(받아 두기만 하고 적용은 reload 때).
        // 압축 해제로 로드한 로컬(개발용) 설치본은 update_url이 없거나 installType === 'development'이므로
        // requestUpdateCheck()를 호출해도 throttled가 되므로 먼저 구분해 안내한다.
        case 'check-extension-update': {
          try {
            const manifest = chrome.runtime.getManifest?.() || {};
            let installType = null;
            try {
              const selfInfo = await chrome.management?.getSelf?.();
              installType = selfInfo?.installType || null;
            } catch { /* management 미지원 환경 무시 */ }
            if (installType === 'development' || !manifest.update_url) {
              debugLog('INFO', `check-extension-update: unpacked (installType=${installType || 'unknown'})`);
              sendResponse({ success: true, status: 'unpacked', version: null });
              break;
            }
            const res = await chrome.runtime.requestUpdateCheck();
            const status = res?.status || 'no_update';
            const version = res?.version || res?.details?.version || null;
            if (status === 'update_available' && version) {
              await chrome.storage.local.set({ pendingUpdate: { version } });
            }
            debugLog('INFO', `check-extension-update: ${status} ${version || ''}`);
            sendResponse({ success: true, status, version });
          } catch (error) {
            debugLog('WARN', `check-extension-update: ${error.message}`);
            sendResponse({ success: false, error: error.message });
          }
          break;
        }

        // 받아 둔 새 버전을 적용한다. 응답을 먼저 돌려준 뒤 확장을 다시 로드한다.
        case 'apply-extension-update': {
          sendResponse({ success: true });
          setTimeout(() => chrome.runtime.reload(), 200);
          break;
        }

        // 서버를 재시작하지 않고 우선순위만 저장 (다음 시작부터 적용)
        case 'set-runtime-preference': {
          if (!RUNTIME_PREFERENCES.includes(message.preferredRuntime)) {
            sendResponse({ success: false, error: '잘못된 값입니다' });
            break;
          }
          await chrome.storage.local.set({ preferredRuntime: message.preferredRuntime });
          sendResponse({ success: true });
          break;
        }

        // 프록시 설정 조회
        case 'get-proxy': {
          // 저장된 값이 한 번도 없으면 인스톨러가 남긴 config.private.json의 proxy를 가져와 저장한다.
          const imported = await importInstalledProxyIfUnset();
          sendResponse({ success: true, proxy: await getProxy(), imported });
          break;
        }

        // 프록시 설정만 저장 (서버를 재시작해야 반영된다)
        case 'set-proxy': {
          const next = {};
          for (const k of PROXY_KEYS) next[k] = typeof message.proxy?.[k] === 'string' ? message.proxy[k].trim() : '';
          const bad = validateProxyUrl(next.http) || validateProxyUrl(next.https);
          if (bad) {
            sendResponse({ success: false, error: bad });
            break;
          }
          await chrome.storage.local.set({ proxy: next });
          sendResponse({ success: true });
          break;
        }

        // 프록시 적용(재시작) 전 확인용: 연결된 서버를 확장이 띄웠는지, 진행 중인 작업이 있는지
        case 'get-server-origin': {
          if (!serverState.available) {
            sendResponse({ success: true, connected: false });
            break;
          }
          const result = { success: true, connected: true, port: serverState.port, managed: null, busy: null, proxyEnv: null, proxyEnvSource: null, proxyEnvReason: null };
          try {
            const info = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, { action: 'server-info', port: serverState.port });
            if (info?.status === 'success') {
              result.managed = info.managed === true;
              result.proxyEnv = info.proxyEnv || null;
              result.proxyEnvSource = info.proxyEnvSource || null;
              result.proxyEnvReason = info.proxyEnvReason || null;
            }
          } catch {}
          // 응답 생성 중인 세션만 키로 들어오는 맵 (idle이면 {}). v2는 /api/session/active.
          const status = await fetchStatusMap(serverState.port, null, 3000);
          if (status.reachable) result.busy = Object.keys(status.map).length;
          sendResponse(result);
          break;
        }

        case 'get-debug-logs': {
          const data = await chrome.storage.local.get(DEBUG_LOG_KEY);
          const swLogs = data[DEBUG_LOG_KEY] || [];
          let fileLog = { content: null, path: null };
          try {
            const res = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, { action: 'read-log' });
            if (res?.status === 'success') {
              fileLog.content = res.content;
              fileLog.path = res.path;
            }
          } catch {}
          sendResponse({ success: true, swLogs, fileLog });
          break;
        }

        case 'detach-view': {
          const result = await enqueueViewOp(async () => {
            const targetMode = message.targetMode === 'popup' ? 'popup' : 'tab';
            const senderView = senderViewTabId != null ? getView(detachedViews, senderViewTabId) : null;
            const isSwitch = Boolean(senderView);
            const sourceTabId = isSwitch
              ? (senderView.sourceClosed ? null : senderView.sourceTabId)
              : (typeof message.sourceTabId === 'number' ? message.sourceTabId : null);
            const sessionId = (isSwitch ? senderView.sessionId : null)
              || message.sessionId
              || (sourceTabId != null ? tabSessions.get(sourceTabId) : null);
            if (!sessionId) return { success: false, error: '세션이 없습니다.' };

            let sourceTitle = (isSwitch ? senderView.sourceTitle : '') || (typeof message.sourceTitle === 'string' ? message.sourceTitle : '');
            let sourceUrl = (isSwitch ? senderView.sourceUrl : '') || (typeof message.sourceUrl === 'string' ? message.sourceUrl : '');
            let sourceClosed = sourceTabId == null;
            if (sourceTabId != null) {
              try {
                const srcTab = await chrome.tabs.get(sourceTabId);
                if (srcTab?.id) {
                  sourceTitle = srcTab.title || sourceTitle;
                  sourceUrl = srcTab.url || sourceUrl;
                } else {
                  sourceClosed = true;
                }
              } catch {
                sourceClosed = true;
              }
            }

            // 1) 이미 다른 살아 있는 분리 화면이 같은 원본 탭 또는 세션을 점유 중이면 포커스만 이동
            // (패널에서 분리할 때는 focusedExisting: true로 돌려 초안을 버리지 않게 패널을 닫지 않는다)
            const excludeViewTabId = isSwitch ? senderViewTabId : null;
            const existing = (sourceTabId != null ? findBySourceTabId(detachedViews, sourceTabId, { excludeViewTabId }) : null)
              || findBySessionId(detachedViews, sessionId, { excludeViewTabId });
            if (existing) {
              if (await isViewTabAlive(existing)) {
                await focusDetachedView(existing);
                return { success: true, focusedExisting: true, viewTabId: existing.viewTabId };
              }
              cleanupClosedDetachedView(existing.viewTabId, 'stale-detach');
            }

            // 2) 초안·화면 핸드오프(Git 데이터·Mermaid SVG 캐시) 저장 (생성 실패 시 삭제)
            const savedDraft = await saveViewDraft(sessionId, message.draft);
            const savedHandoff = saveViewHandoff(sessionId, {
              gitSnapshot: message.gitSnapshot,
              mermaidCache: message.mermaidCache
            });

            // 3) 새 탭 또는 팝업 창 생성 (실패 시 패널/이전 화면 유지)
            const url = buildDetachedViewUrl(targetMode, {
              sourceTabId: sourceClosed ? null : sourceTabId,
              sessionId
            });
            let newViewTabId = null;
            let newWindowId = null;
            try {
              if (targetMode === 'popup') {
                const otherPopups = countPopups(detachedViews) - (senderView?.kind === 'popup' ? 1 : 0);
                const win = await createPopupWindowWithBounds(url, Math.max(0, otherPopups));
                newViewTabId = win?.tabs?.[0]?.id ?? null;
                newWindowId = win?.id ?? win?.tabs?.[0]?.windowId ?? null;
              } else {
                const createOpts = { url, active: true };
                if (!sourceClosed && sourceTabId != null) {
                  try {
                    const srcTab = await chrome.tabs.get(sourceTabId);
                    if (srcTab?.windowId != null) createOpts.windowId = srcTab.windowId;
                    if (typeof srcTab?.index === 'number') createOpts.index = srcTab.index + 1;
                    createOpts.openerTabId = sourceTabId;
                  } catch {}
                }
                const createdTab = await chrome.tabs.create(createOpts);
                newViewTabId = createdTab?.id ?? null;
                newWindowId = createdTab?.windowId ?? null;
              }
              if (typeof newViewTabId !== 'number') throw new Error('분리 화면 생성에 실패했습니다.');
            } catch (e) {
              if (savedDraft) await deleteViewDraft(sessionId);
              if (savedHandoff) deleteViewHandoff(sessionId);
              return { success: false, error: e?.message || '분리 화면 생성에 실패했습니다.' };
            }

            // 4) 등록: 전환이면 replaceView로 원자 교체 후 이전 화면을 background가 닫는다
            const entry = {
              viewTabId: newViewTabId,
              kind: targetMode,
              sourceTabId: sourceClosed ? null : sourceTabId,
              sourceClosed,
              sessionId,
              sourceTitle,
              sourceUrl
            };
            if (isSwitch) {
              replaceView(detachedViews, senderViewTabId, entry);
            } else {
              upsertView(detachedViews, entry);
            }

            // 원본 사이드패널 비활성화·이전 분리 탭 제거를 먼저 끝낸 뒤 팝업 창을 앞으로 올린다.
            // (패널/탭이 닫히면서 원본 브라우저 창이 OS 포커스를 되찾아 새 팝업을 덮는 현상 방지)
            if (!sourceClosed && sourceTabId != null) {
              tabSessions.set(sourceTabId, sessionId);
              activeTabs.delete(sourceTabId);
              tabLastShownInfo.set(sourceTabId, { title: sourceTitle, url: sourceUrl });
              applyDetachedBadge(sourceTabId);
              await chrome.sidePanel?.setOptions({ tabId: sourceTabId, enabled: false }).catch(() => {});
            }
            persistState();

            if (isSwitch && senderViewTabId !== newViewTabId) {
              await chrome.tabs.remove(senderViewTabId).catch(() => {});
            }
            if (targetMode === 'popup') {
              pendingPopupFocus.add(newViewTabId);
              if (typeof newWindowId === 'number' && chrome.windows?.update) {
                await chrome.windows.update(newWindowId, { focused: true }).catch(() => {});
              }
            }
            debugLog('INFO', `detach-view: mode=${targetMode}, switch=${isSwitch}, sourceTabId=${sourceTabId ?? 'none'}, viewTabId=${newViewTabId}, sessionId=${sessionId}`);
            return { success: true, focusedExisting: false, viewTabId: newViewTabId };
          });
          sendResponse(result);
          break;
        }

        case 'register-detached-view': {
          // 서버 연결과 완전히 분리: 서버가 꺼져 있어도 출처 바·⤡·초안이 즉시 동작해야 한다.
          const result = await enqueueViewOp(async () => {
            const viewTabId = senderViewTabId;
            if (typeof viewTabId !== 'number') {
              return { success: false, error: '분리 화면 탭 정보를 확인할 수 없습니다.' };
            }
            const kind = message.mode === 'popup' ? 'popup' : 'tab';
            const bootMatches = Boolean(message.boot && currentBootId && message.boot === currentBootId);
            const urlSourceTabId = bootMatches && typeof message.sourceTabId === 'number' ? message.sourceTabId : null;
            const urlSessionId = typeof message.sessionId === 'string' && message.sessionId ? message.sessionId : null;

            // 1) 같은 viewTabId 항목이 이미 있으면(F5, 다시 연결, 직전 선등록) 레지스트리가 URL보다 우선한다.
            const selfExisting = getView(detachedViews, viewTabId);
            if (selfExisting) {
              if (!selfExisting.sourceClosed && typeof selfExisting.sourceTabId === 'number') {
                try {
                  const srcTab = await chrome.tabs.get(selfExisting.sourceTabId);
                  if (srcTab?.id && !isExtensionViewUrl(srcTab.url, chrome.runtime.id)) {
                    selfExisting.sourceTitle = srcTab.title || selfExisting.sourceTitle;
                    selfExisting.sourceUrl = srcTab.url || selfExisting.sourceUrl;
                    tabLastShownInfo.set(srcTab.id, { title: selfExisting.sourceTitle, url: selfExisting.sourceUrl });
                    applyDetachedBadge(srcTab.id);
                  } else {
                    markSourceClosed(detachedViews, selfExisting.sourceTabId);
                  }
                } catch {
                  markSourceClosed(detachedViews, selfExisting.sourceTabId);
                }
                persistState();
              }
              const draft = await consumeViewDraft(selfExisting.sessionId);
              const { gitSnapshot, mermaidCache } = consumeViewHandoff(selfExisting.sessionId);
              // 방금 생성한 팝업이면 문서 로드 시점에 한 번 더 앞으로 올린다(원본 사이드패널 window.close() 이후 포커스 복원 보강).
              if (pendingPopupFocus.delete(viewTabId)) {
                let winId = typeof sender?.tab?.windowId === 'number' ? sender.tab.windowId : null;
                if (winId == null) {
                  try { winId = (await chrome.tabs.get(viewTabId))?.windowId ?? null; } catch {}
                }
                if (typeof winId === 'number' && chrome.windows?.update) {
                  await chrome.windows.update(winId, { focused: true }).catch(() => {});
                }
              }
              return {
                success: true,
                viewTabId,
                entry: { ...selfExisting },
                bootId: currentBootId,
                ...(draft && { draft }),
                ...(gitSnapshot && { gitSnapshot }),
                ...(mermaidCache && { mermaidCache })
              };
            }

            // 2) 다른 살아 있는 화면이 같은 원본 또는 세션을 가짐 (탭 복제)
            const dup = (urlSourceTabId != null ? findBySourceTabId(detachedViews, urlSourceTabId, { excludeViewTabId: viewTabId }) : null)
              || (urlSessionId ? findBySessionId(detachedViews, urlSessionId, { excludeViewTabId: viewTabId }) : null);
            if (dup) {
              if (await isViewTabAlive(dup)) {
                return { success: false, duplicate: true, existingViewTabId: dup.viewTabId };
              }
              cleanupClosedDetachedView(dup.viewTabId, 'stale-duplicate');
            }

            // 3) 항목이 없을 때: boot 불일치 → 원본 탭을 조회하지 않고 독립 세션; boot 일치 → 원본 탭 있으면 재연결
            let sourceTabId = null;
            let sourceTitle = '';
            let sourceUrl = '';
            let sourceClosed = true;
            if (bootMatches && urlSourceTabId != null) {
              try {
                const srcTab = await chrome.tabs.get(urlSourceTabId);
                if (srcTab?.id && !isExtensionViewUrl(srcTab.url, chrome.runtime.id)) {
                  sourceTabId = srcTab.id;
                  sourceTitle = srcTab.title || '';
                  sourceUrl = srcTab.url || '';
                  sourceClosed = false;
                }
              } catch {
                sourceClosed = true;
              }
            }

            const entry = upsertView(detachedViews, {
              viewTabId,
              kind,
              sourceTabId,
              sourceClosed,
              sessionId: urlSessionId,
              sourceTitle,
              sourceUrl
            });

            if (!sourceClosed && sourceTabId != null) {
              if (urlSessionId) tabSessions.set(sourceTabId, urlSessionId);
              if (activeTabs.has(sourceTabId)) {
                activeTabs.delete(sourceTabId);
                chrome.sidePanel?.setOptions({ tabId: sourceTabId, enabled: false }).catch(() => {});
              }
              tabLastShownInfo.set(sourceTabId, { title: sourceTitle, url: sourceUrl });
              applyDetachedBadge(sourceTabId);
            }
            persistState();

            const draft = await consumeViewDraft(entry?.sessionId);
            const { gitSnapshot, mermaidCache } = consumeViewHandoff(entry?.sessionId);
            return {
              success: true,
              viewTabId,
              entry: { ...entry },
              bootId: currentBootId,
              ...(draft && { draft }),
              ...(gitSnapshot && { gitSnapshot }),
              ...(mermaidCache && { mermaidCache })
            };
          });
          sendResponse(result);
          break;
        }

        case 'ensure-detached-session': {
          const view = senderViewTabId != null ? getView(detachedViews, senderViewTabId) : null;
          if (!view) {
            sendResponse({ success: false, error: '등록된 분리 화면이 아닙니다.' });
            break;
          }
          const port = await ensureOpenCodeServer();
          if (!port) {
            sendResponse({ success: true, status: 'unknown', sessionId: view.sessionId });
            break;
          }
          let sid = view.sessionId;
          if (sid) {
            if (sessions.has(sid)) {
              sendResponse({ success: true, status: 'ok', sessionId: sid });
              break;
            }
            const probe = await probeSession(port, sid);
            if (probe === 'ok') {
              sessions.set(sid, { id: sid, created: Date.now(), port, active: true });
              sendResponse({ success: true, status: 'ok', sessionId: sid });
              break;
            }
            if (probe === 'unknown') {
              // 네트워크 오류 등은 세션을 폐기하지 않고 유지한다.
              sendResponse({ success: true, status: 'unknown', sessionId: sid });
              break;
            }
          }
          // gone(404) 또는 sessionId 없음 → 새 세션 생성
          const newId = await createSession(view.sourceTitle || 'New Chat');
          updateViewSession(detachedViews, { viewTabId: senderViewTabId, newSessionId: newId });
          if (!view.sourceClosed && typeof view.sourceTabId === 'number') {
            tabSessions.set(view.sourceTabId, newId);
          }
          persistState();
          sendResponse({ success: true, status: 'recreated', sessionId: newId });
          break;
        }

        case 'focus-source-tab': {
          const view = senderViewTabId != null ? getView(detachedViews, senderViewTabId) : null;
          const sourceTabId = view && !view.sourceClosed ? view.sourceTabId : null;
          if (typeof sourceTabId !== 'number') {
            sendResponse({ success: false, closed: true });
            break;
          }
          try {
            const tab = await chrome.tabs.get(sourceTabId);
            if (!tab?.id) throw new Error('missing');
            await chrome.tabs.update(tab.id, { active: true });
            if (typeof tab.windowId === 'number' && chrome.windows?.update) {
              await chrome.windows.update(tab.windowId, { focused: true });
            }
            sendResponse({ success: true, closed: false });
          } catch {
            const affected = markSourceClosed(detachedViews, sourceTabId);
            if (affected.length) persistState();
            sendResponse({ success: false, closed: true });
          }
          break;
        }

        case 'focus-detached-view': {
          // 등록된 분리 화면만 포커스 허용
          const view = typeof message.viewTabId === 'number' ? getView(detachedViews, message.viewTabId) : null;
          const ok = view ? await focusDetachedView(view) : false;
          sendResponse({ success: ok });
          break;
        }

        case 'redock-commit': {
          const result = await enqueueViewOp(async () => {
            const viewTabId = senderViewTabId;
            const entry = viewTabId != null ? getView(detachedViews, viewTabId) : null;
            if (!entry || entry.sourceClosed || typeof entry.sourceTabId !== 'number') {
              return { success: false, error: '원본 탭이 닫혀 사이드패널로 돌아갈 수 없습니다.' };
            }
            const targetTabId = entry.sourceTabId;
            const prevActive = activeTabs.has(targetTabId);
            const snapshot = { entry: { ...entry }, prevActive, draftSessionId: null, snapshotSessionId: null };

            removeView(detachedViews, viewTabId);
            if (entry.sessionId) {
              tabSessions.set(targetTabId, entry.sessionId);
              if (await saveViewDraft(entry.sessionId, message.draft)) {
                snapshot.draftSessionId = entry.sessionId;
              }
              if (saveViewHandoff(entry.sessionId, { gitSnapshot: message.gitSnapshot, mermaidCache: message.mermaidCache })) {
                snapshot.snapshotSessionId = entry.sessionId;
              }
            }
            activeTabs.add(targetTabId);
            clearDetachedBadge(targetTabId);
            redockSnapshots.set(viewTabId, snapshot);
            persistState();
            return { success: true, targetTabId };
          });
          sendResponse(result);
          break;
        }

        case 'redock-rollback': {
          const result = await enqueueViewOp(async () => {
            const viewTabId = senderViewTabId;
            const snap = viewTabId != null ? redockSnapshots.get(viewTabId) : null;
            if (!snap) return { success: true };
            redockSnapshots.delete(viewTabId);
            upsertView(detachedViews, snap.entry);
            if (snap.draftSessionId) await deleteViewDraft(snap.draftSessionId);
            if (snap.snapshotSessionId) deleteViewHandoff(snap.snapshotSessionId);
            if (!snap.entry.sourceClosed && typeof snap.entry.sourceTabId === 'number') {
              if (!snap.prevActive) activeTabs.delete(snap.entry.sourceTabId);
              applyDetachedBadge(snap.entry.sourceTabId);
              chrome.sidePanel?.setOptions({ tabId: snap.entry.sourceTabId, enabled: false }).catch(() => {});
            }
            persistState();
            return { success: true };
          });
          sendResponse(result);
          break;
        }

        case 'get-session-page-context': {
          const sid = message.sessionId;
          const mode = sid ? await getSessionPageContext(sid) : null;
          sendResponse({ success: true, mode });
          break;
        }

        default:
          sendResponse({ error: 'Unknown action' });
      }
    } catch (error) {
      sendResponse({ error: error.message });
    }
  })();

  return true; // 비동기 응답
});

// ============================================
// 컨텍스트 메뉴 (우클릭 → 선택 텍스트 전송)
// ============================================

// onInstalled / onStartup / 언어 변경이 겹쳐 호출될 수 있다. removeAll→create를 병렬로 돌리면
// removeAll 둘이 먼저 처리된 뒤 create가 두 번 실행되어 "duplicate id" 오류가 나므로 한 번에 하나씩만 실행한다.
let _contextMenuChain = Promise.resolve();

function createContextMenus() {
  _contextMenuChain = _contextMenuChain.then(async () => {
    // 사이드패널 언어 설정(storage.local.lang)을 따른다. 기본은 한국어.
    let lang = 'ko';
    try { lang = (await chrome.storage.local.get('lang')).lang === 'en' ? 'en' : 'ko'; } catch {}
    await new Promise((resolve) => {
      chrome.contextMenus.removeAll(() => {
        void chrome.runtime.lastError;
        chrome.contextMenus.create({
          id: 'send-to-opencode',
          title: lang === 'en' ? 'Send to OpenCode' : 'OpenCode로 보내기',
          contexts: ['selection']
        }, () => {
          // lastError를 읽지 않으면 "Unchecked runtime.lastError"가 콘솔에 남는다.
          const err = chrome.runtime.lastError;
          if (err) debugLog('WARN', `contextMenus.create: ${err.message}`);
          resolve();
        });
      });
    });
  }).catch(() => {});
  return _contextMenuChain;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.lang) {
    uiLang = changes.lang.newValue === 'en' ? 'en' : 'ko';
    createContextMenus();
    refreshAllDetachedBadgeTitles();
  }
});

// Chrome이 Web Store에서 새 버전을 받아 두면 알려준다. 적용(reload)은 사용자가 고른 시점에 한다.
chrome.runtime.onUpdateAvailable.addListener((details) => {
  debugLog('INFO', `onUpdateAvailable: ${details.version}`);
  chrome.storage.local.set({ pendingUpdate: { version: details.version } });
});

// 이미 적용돼 현재 버전 이하가 된 pendingUpdate는 지운다.
(async () => {
  try {
    const { pendingUpdate } = await chrome.storage.local.get('pendingUpdate');
    if (pendingUpdate && compareVersions(pendingUpdate.version, chrome.runtime.getManifest().version) <= 0) {
      await chrome.storage.local.remove('pendingUpdate');
    }
  } catch {}
})();

chrome.runtime.onInstalled.addListener(createContextMenus);
chrome.runtime.onStartup.addListener(createContextMenus);

function markPanelOpened(tab, { reason } = {}) {
  activeTabs.add(tab.id);
  currentActiveTabId = tab.id;
  tabLastShownInfo.set(tab.id, { title: tab.title || '', url: tab.url || '' });
  persistState();
  if (reason) {
    setTimeout(() => {
      chrome.runtime.sendMessage({ action: 'reinit-for-tab', tabId: tab.id, reason }).catch(() => {});
    }, 300);
  } else {
    chrome.runtime.sendMessage({ action: 'reinit-for-tab', tabId: tab.id }).catch(() => {});
  }
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== 'send-to-opencode') return;

  const selectionText = info.selectionText;
  if (!selectionText || !tab?.id) return;
  // 분리 화면 자체 위에서의 우클릭은 무시한다.
  if (isExtensionViewUrl(tab.url, chrome.runtime.id)) return;

  // 이미 분리 화면이 열려 있는 원본 탭이면 그 화면으로 포커스 + 선택 텍스트 전달
  if (stateReady) {
    const view = findBySourceTabId(detachedViews, tab.id);
    if (view) {
      chrome.storage.local.set({ pendingContextText: { tabId: tab.id, text: selectionText } })
        .then(async () => {
          const ok = await focusDetachedView(view);
          if (ok) {
            chrome.runtime.sendMessage({
              action: 'consume-context-text',
              targetViewTabId: view.viewTabId,
              tabId: tab.id
            }).catch(() => {});
          }
        });
      return;
    }
  }

  // user gesture 컨텍스트 안에서 await 없이 동기 호출
  chrome.sidePanel.setOptions(panelOptions(tab.id));
  chrome.sidePanel.open({ tabId: tab.id }).catch((e) => {
    console.error('사이드패널 열기 실패:', e.message);
  });

  if (!stateReady) {
    chrome.storage.local.set({ pendingContextText: { tabId: tab.id, text: selectionText } })
      .then(() => stateLoaded)
      .then(async () => {
        const view = findBySourceTabId(detachedViews, tab.id);
        if (view) {
          chrome.sidePanel.setOptions({ tabId: tab.id, enabled: false }).catch(() => {});
          const ok = await focusDetachedView(view);
          if (ok) {
            chrome.runtime.sendMessage({
              action: 'consume-context-text',
              targetViewTabId: view.viewTabId,
              tabId: tab.id
            }).catch(() => {});
          }
          return;
        }
        markPanelOpened(tab, { reason: 'context-menu' });
      });
    return;
  }

  chrome.storage.local.set({ pendingContextText: { tabId: tab.id, text: selectionText } })
    .then(() => markPanelOpened(tab, { reason: 'context-menu' }));
});

// ============================================
// 사이드패널 이벤트 (탭별 독립 제어)
// ============================================

// 아이콘 클릭 시 해당 탭에만 Panel 활성화
try {
  if (chrome.sidePanel) {
    // 전역 자동 열기 비활성화 — 탭별로 수동 제어
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
    // 전역 기본값: 비활성
    chrome.sidePanel.setOptions({ enabled: false }).catch(() => {});
  }
} catch (e) {}

// async/await 없이 동기 호출 — user gesture 컨텍스트 유지 필수
chrome.action.onClicked.addListener((tab) => {
  if (!tab?.id || isExtensionViewUrl(tab.url, chrome.runtime.id)) return;

  if (stateReady) {
    const view = findBySourceTabId(detachedViews, tab.id);
    if (view) {
      focusDetachedView(view);
      return;
    }
  }

  if (!chrome.sidePanel) return;
  chrome.sidePanel.setOptions(panelOptions(tab.id));
  chrome.sidePanel.open({ tabId: tab.id }).catch((e) => {
    console.error('사이드패널 열기 실패:', e.message);
  });

  if (stateReady) {
    markPanelOpened(tab);
    return;
  }

  // 콜드 스타트 보정: 복원 완료 후 이미 분리된 탭이었다면 패널을 닫고 분리 화면으로 포커스
  stateLoaded.then(() => {
    const view = findBySourceTabId(detachedViews, tab.id);
    if (!view) {
      markPanelOpened(tab);
      return;
    }
    chrome.sidePanel.setOptions({ tabId: tab.id, enabled: false }).catch(() => {});
    focusDetachedView(view);
  });
});

// 탭 전환 시 — 등록된 분리 화면이면 currentActiveTabId를 건드리지 않고 즉시 반환
chrome.tabs.onActivated.addListener(({ tabId }) => {
  afterStateReady(() => {
    if (getView(detachedViews, tabId)) {
      if (chrome.sidePanel) chrome.sidePanel.setOptions({ tabId, enabled: false }).catch(() => {});
      return;
    }

    currentActiveTabId = tabId;
    persistState();

    if (activeTabs.has(tabId)) {
      // 비활성 상태에서 페이지가 바뀌었을 수 있으니 복귀 시점에 비교
      chrome.tabs.get(tabId).then((tab) => {
        if (tab) notifyPageChangeIfNeeded(tabId, tab.title || '', tab.url || '');
      }).catch(() => {});
    }

    if (!chrome.sidePanel) return;
    if (activeTabs.has(tabId) && !findBySourceTabId(detachedViews, tabId)) {
      chrome.sidePanel.setOptions(panelOptions(tabId)).catch(() => {});
    } else {
      chrome.sidePanel.setOptions({ tabId, enabled: false }).catch(() => {});
    }
  });
});

// ============================================
// Native Messaging 연결 테스트
// ============================================

// Native Messaging 호스트 연결 테스트
async function testNativeMessaging() {
  try {
    const response = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, {
      action: 'status'
    });
    console.log('Native Messaging 연결 성공:', response);
    return true;
  } catch (error) {
    console.log('Native Messaging 연결 실패:', error.message);
    return false;
  }
}

console.log('OpenCode Chrome Extension Background Service Worker 로드 완료');