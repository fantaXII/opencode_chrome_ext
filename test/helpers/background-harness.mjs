// 실제 background.js를 Node에서 불러오는 하네스.
// - chrome API는 메모리 스텁으로 대체하고, runtime.onMessage 리스너를 잡아 사이드패널처럼 메시지를 보낸다.
// - 서버 탐색 포트와 타임아웃 상수만 소스 치환으로 바꾼다(로직은 손대지 않는다).
// - 테스트 파일은 병렬로 돌아 부하 중에는 응답이 몇 초씩 밀린다. 벽시계 제한은 넉넉히 둔다(HEALTH_TIMEOUT_MS, WAIT_FLOOR_MS).
// background.js 모듈 상태(sessions, eventSources 등)는 load()마다 새로 만들어진다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let loadSeq = 0;
// health 확인 제한(제품 1.5초). 부하 중 넘기면 '서버 연결 실패'가 되어 테스트가 엉뚱한 곳에서 실패한다.
const HEALTH_TIMEOUT_MS = 20000;
// waitFor는 조건이 차면 바로 돌아오므로 상한이 길어도 통과하는 테스트는 느려지지 않는다.
const WAIT_FLOOR_MS = 20000;

function createStorageArea(initial = {}) {
  const data = { ...initial };
  const pick = (keys) => {
    if (keys == null) return { ...data };
    if (typeof keys === 'string') return keys in data ? { [keys]: data[keys] } : {};
    if (Array.isArray(keys)) return Object.fromEntries(keys.filter((k) => k in data).map((k) => [k, data[k]]));
    return Object.fromEntries(Object.entries(keys).map(([k, d]) => [k, k in data ? data[k] : d]));
  };
  return {
    data,
    get: async (keys) => pick(keys),
    set: async (obj) => { Object.assign(data, obj); },
    remove: async (keys) => { for (const k of [].concat(keys)) delete data[k]; }
  };
}

// 정의하지 않은 API(chrome.contextMenus.create, chrome.tabs.onUpdated.addListener 등)는 아무 일도 하지 않는다.
function noopApi() {
  const fn = () => Promise.resolve(undefined);
  return new Proxy(fn, { get: (t, k) => (k === 'then' ? undefined : noopApi()), apply: () => Promise.resolve(undefined) });
}

function createChromeStub({
  local = {},
  session = {},
  nativeMessage = null,
  tabsQuery = null,
  tabsMap = null,
  scripting = null,
  manifest = null,
  requestUpdateCheck = null,
  management = null,
  deferSessionGet = false,
  failInitialSessionGet = false,
  failWindowCreate = false,
  failTabCreate = false
} = {}) {
  const sent = [];       // background → 사이드패널로 보낸 메시지 (chrome.runtime.sendMessage)
  const sidePanelCalls = []; // chrome.sidePanel.setOptions 호출 인자
  const sidePanelOpens = []; // chrome.sidePanel.open 호출 인자
  const badgeCalls = [];     // chrome.action 배지/타이틀 호출 기록
  const focusCalls = [];     // tabs.update / windows.update 호출 기록
  const tabRemovedListeners = [];
  const tabUpdatedListeners = [];
  const tabActivatedListeners = [];
  const tabReplacedListeners = [];
  const windowRemovedListeners = [];
  const windowBoundsListeners = [];
  const windowFocusListeners = [];
  const actionClickedListeners = [];
  const contextMenuClickedListeners = [];
  const tabsStore = new Map(tabsMap ? Object.entries(tabsMap).map(([k, v]) => [Number(k), { ...v }]) : []);
  const windowsStore = new Map();
  for (const t of tabsStore.values()) {
    if (typeof t.windowId === 'number' && !windowsStore.has(t.windowId)) {
      windowsStore.set(t.windowId, { id: t.windowId, type: t.windowType || 'normal' });
    }
  }
  let nextTabId = 900;
  let nextWindowId = 800;
  let onMessage = null;

  const sessionArea = createStorageArea(session);
  let releaseSessionGet = null;
  if (deferSessionGet) {
    const origGet = sessionArea.get;
    const gate = new Promise((r) => { releaseSessionGet = r; });
    sessionArea.get = async (keys) => {
      await gate;
      return origGet(keys);
    };
  } else if (failInitialSessionGet) {
    const origGet = sessionArea.get;
    let failedOnce = false;
    sessionArea.get = async (keys) => {
      if (!failedOnce && Array.isArray(keys) && keys.includes('detachedViews')) {
        failedOnce = true;
        throw new Error('storage.session unavailable');
      }
      return origGet(keys);
    };
  }

  const runtime = {
    id: 'test-extension',
    lastError: undefined,
    getURL: (p) => `chrome-extension://test-extension/${p.replace(/^\/+/, '')}`,
    getManifest: () => ({ version: '0.0.0', ...(manifest || {}) }),
    getPlatformInfo: async () => ({ os: 'linux' }),
    sendMessage: (msg) => { sent.push({ at: Date.now(), ...msg }); return Promise.resolve(); },
    // 기본은 host 미설치. nativeMessage(msg)를 주면 그 응답을 돌려준다(throw하면 오류).
    sendNativeMessage: async (_host, msg) => {
      if (!nativeMessage) throw new Error('native messaging host not found');
      return nativeMessage(msg);
    },
    onMessage: { addListener: (fn) => { onMessage = fn; } },
    onInstalled: noopApi(), onStartup: noopApi(), onUpdateAvailable: noopApi(),
    requestUpdateCheck: requestUpdateCheck || noopApi(), reload: noopApi()
  };

  const tabsApi = {
    query: tabsQuery || (async (q = {}) => {
      const list = [...tabsStore.values()];
      if (q.windowId != null) return list.filter((t) => t.windowId === q.windowId && (!q.active || t.active));
      return q.active ? list.filter((t) => t.active) : list;
    }),
    get: async (id) => {
      const t = tabsStore.get(id);
      if (!t) throw new Error(`No tab with id: ${id}`);
      return { ...t };
    },
    create: async (opts = {}) => {
      if (failTabCreate) throw new Error('tabs.create blocked');
      const id = ++nextTabId;
      const windowId = opts.windowId ?? 1;
      const t = { id, windowId, url: opts.url || '', title: '', active: opts.active !== false, openerTabId: opts.openerTabId, index: opts.index };
      tabsStore.set(id, t);
      if (!windowsStore.has(windowId)) windowsStore.set(windowId, { id: windowId, type: 'normal' });
      return { ...t };
    },
    update: async (id, props = {}) => {
      const t = tabsStore.get(id);
      if (!t) throw new Error(`No tab with id: ${id}`);
      Object.assign(t, props);
      focusCalls.push({ kind: 'tab', id, props });
      return { ...t };
    },
    remove: async (id) => {
      tabsStore.delete(id);
    },
    onRemoved: { addListener: (fn) => tabRemovedListeners.push(fn) },
    onUpdated: { addListener: (fn) => tabUpdatedListeners.push(fn) },
    onActivated: { addListener: (fn) => tabActivatedListeners.push(fn) },
    onReplaced: { addListener: (fn) => tabReplacedListeners.push(fn) }
  };

  const windowsApi = {
    WINDOW_ID_NONE: -1,
    get: async (id) => {
      const w = windowsStore.get(id);
      if (!w) throw new Error(`No window with id: ${id}`);
      return { ...w };
    },
    create: async (opts = {}) => {
      if (failWindowCreate) throw new Error('windows.create blocked');
      const windowId = ++nextWindowId;
      const tabId = ++nextTabId;
      const tab = { id: tabId, windowId, url: opts.url || '', title: '', active: true };
      const win = { id: windowId, type: opts.type || 'normal', focused: opts.focused, width: opts.width, height: opts.height, left: opts.left, top: opts.top, tabs: [tab] };
      tabsStore.set(tabId, tab);
      windowsStore.set(windowId, win);
      return { ...win, tabs: [{ ...tab }] };
    },
    update: async (id, props = {}) => {
      const w = windowsStore.get(id);
      if (!w) throw new Error(`No window with id: ${id}`);
      Object.assign(w, props);
      focusCalls.push({ kind: 'window', id, props });
      return { ...w };
    },
    remove: async (id) => {
      windowsStore.delete(id);
      for (const [tid, t] of tabsStore) {
        if (t.windowId === id) tabsStore.delete(tid);
      }
    },
    onRemoved: { addListener: (fn) => windowRemovedListeners.push(fn) },
    onBoundsChanged: { addListener: (fn) => windowBoundsListeners.push(fn) },
    onFocusChanged: { addListener: (fn) => windowFocusListeners.push(fn) }
  };

  const actionApi = {
    onClicked: { addListener: (fn) => actionClickedListeners.push(fn) },
    setBadgeText: (o) => { badgeCalls.push({ op: 'badgeText', ...o }); return Promise.resolve(); },
    setBadgeBackgroundColor: (o) => { badgeCalls.push({ op: 'badgeColor', ...o }); return Promise.resolve(); },
    setTitle: (o) => { badgeCalls.push({ op: 'title', ...o }); return Promise.resolve(); }
  };

  const contextMenusApi = {
    create: (_opts, cb) => { if (cb) cb(); },
    removeAll: (cb) => { if (cb) cb(); },
    onClicked: { addListener: (fn) => contextMenuClickedListeners.push(fn) }
  };

  const chrome = new Proxy({
    runtime,
    storage: { local: createStorageArea(local), session: sessionArea, onChanged: noopApi() },
    ...(scripting && { scripting }),
    ...(management && { management }),
    tabs: new Proxy(tabsApi, { get: (t, k) => t[k] ?? noopApi() }),
    windows: new Proxy(windowsApi, { get: (t, k) => t[k] ?? noopApi() }),
    action: new Proxy(actionApi, { get: (t, k) => t[k] ?? noopApi() }),
    contextMenus: new Proxy(contextMenusApi, { get: (t, k) => t[k] ?? noopApi() }),
    sidePanel: new Proxy({
      setOptions: (o) => { sidePanelCalls.push(o); return Promise.resolve(); },
      open: (o) => { sidePanelOpens.push(o); return Promise.resolve(); }
    }, { get: (t, k) => t[k] ?? noopApi() })
  }, { get: (t, k) => t[k] ?? noopApi() });

  return {
    chrome,
    sent,
    sidePanelCalls,
    sidePanelOpens,
    badgeCalls,
    focusCalls,
    tabsStore,
    windowsStore,
    tabRemovedListeners,
    tabUpdatedListeners,
    tabActivatedListeners,
    tabReplacedListeners,
    windowRemovedListeners,
    windowBoundsListeners,
    windowFocusListeners,
    actionClickedListeners,
    contextMenuClickedListeners,
    releaseSessionGet: () => releaseSessionGet?.(),
    getOnMessage: () => onMessage
  };
}

/**
 * @param {object} opts
 * @param {number} opts.port      가짜 opencode 서버 포트 (이 포트만 스캔한다)
 * @param {Record<string, number>} [opts.constants]  `const NAME = 값;` 형태 상수 치환 (예: RESPONSE_TIMEOUT_UNIT_MS)
 * @param {(msg: object) => any} [opts.nativeMessage]  native host 응답 (없으면 host 미설치처럼 동작)
 * @param {() => Promise<object[]>} [opts.tabsQuery]  chrome.tabs.query 대체 (기본: 탭 없음)
 * @param {object} [opts.scripting]  chrome.scripting 대체 (예: { executeScript }) — 페이지 본문 읽기 테스트용
 * @param {object} [opts.session]  chrome.storage.session 초기값 — SW가 다시 뜬 상황(복구할 기록이 남아 있음)을 만든다
 */
export async function loadBackground({ port, constants = {}, local = {}, session = {}, nativeMessage = null, tabsQuery = null, tabsMap = null, scripting = null, manifest = null, requestUpdateCheck = null, management = null, deferSessionGet = false, failInitialSessionGet = false, failWindowCreate = false, failTabCreate = false, sourcePath = path.join(ROOT, 'background.js') }) {
  let src = fs.readFileSync(sourcePath, 'utf8');
  const replace = (re, to, label) => {
    if (!re.test(src)) throw new Error(`harness: background.js에서 ${label}을(를) 찾지 못했다`);
    src = src.replace(re, to);
  };
  replace(/const DEFAULT_PORT = \d+;/, `const DEFAULT_PORT = ${port};`, 'DEFAULT_PORT');
  replace(/const MAX_PORT_CHECK = \d+;/, 'const MAX_PORT_CHECK = 1;', 'MAX_PORT_CHECK');
  replace(/controller\.abort\(\), 1500\);/, `controller.abort(), ${HEALTH_TIMEOUT_MS});`, 'health 확인 제한');
  replace(/probeV2\(ocFetch, port\)/, `probeV2(ocFetch, port, ${HEALTH_TIMEOUT_MS})`, 'v2 확인 제한');
  for (const [name, value] of Object.entries(constants)) {
    replace(new RegExp(`const ${name} = [^;]+;`), `const ${name} = ${value};`, name);
  }
  src = src.replace(/from '\.\/lib\//g, `from '${pathToFileURL(path.join(ROOT, 'lib')).href}/`);
  src += '\nexport const __test = { sessions, eventSources, detachedViews, tabSessions, activeTabs };\n';

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-harness-'));
  const file = path.join(dir, `background.${++loadSeq}.mjs`);
  fs.writeFileSync(file, src);

  const stub = createChromeStub({ local, session, nativeMessage, tabsQuery, tabsMap, scripting, manifest, requestUpdateCheck, management, deferSessionGet, failInitialSessionGet, failWindowCreate, failTabCreate });
  globalThis.chrome = stub.chrome;
  // background.js는 console.log를 많이 남긴다. 테스트 출력이 묻히지 않게 끈다.
  const origLog = console.log;
  console.log = () => {};
  const mod = await import(pathToFileURL(file).href);
  console.log = origLog;

  /** 사이드패널처럼 background에 메시지를 보내고 sendResponse 값을 돌려받는다. */
  function send(message, sender = {}) {
    return new Promise((resolve) => {
      const keep = stub.getOnMessage()(message, { id: 'test-extension', ...sender }, resolve);
      if (keep !== true) resolve(undefined);
    });
  }

  return {
    send,
    sent: stub.sent,
    sidePanelCalls: stub.sidePanelCalls,
    sidePanelOpens: stub.sidePanelOpens,
    badgeCalls: stub.badgeCalls,
    focusCalls: stub.focusCalls,
    tabsStore: stub.tabsStore,
    windowsStore: stub.windowsStore,
    /** 탭이 닫힌 것처럼 chrome.tabs.onRemoved 리스너를 부른다. */
    closeTab: (tabId) => { stub.tabsStore.delete(tabId); for (const fn of stub.tabRemovedListeners) fn(tabId); },
    updateTab: (tabId, changeInfo, tab) => { for (const fn of stub.tabUpdatedListeners) fn(tabId, changeInfo, tab); },
    replaceTab: (addedTabId, removedTabId) => {
      const old = stub.tabsStore.get(removedTabId);
      if (old) { stub.tabsStore.delete(removedTabId); stub.tabsStore.set(addedTabId, { ...old, id: addedTabId }); }
      for (const fn of stub.tabReplacedListeners) fn(addedTabId, removedTabId);
    },
    activateTab: (activeInfo) => { for (const fn of stub.tabActivatedListeners) fn(activeInfo); },
    clickAction: (tab) => { for (const fn of stub.actionClickedListeners) fn(tab); },
    clickContextMenu: (info, tab) => { for (const fn of stub.contextMenuClickedListeners) fn(info, tab); },
    releaseSessionGet: stub.releaseSessionGet,
    sessionStorage: stub.chrome.storage.session.data,
    localStorage: stub.chrome.storage.local.data,
    internals: mod.__test,
    /** 다음 SW 로그를 읽는다 (debugLog는 chrome.storage.local.debugLogs에 쌓인다). */
    logs: () => (stub.chrome.storage.local.data.debugLogs || []).map((e) => `${e.level} ${e.msg}`),
    cleanup: () => {
      for (const c of mod.__test.eventSources.values()) c.abort();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** cond()가 참이 될 때까지 기다린다(최대 timeoutMs와 WAIT_FLOOR_MS 중 큰 값). */
export async function waitFor(cond, timeoutMs = 3000, label = 'condition') {
  const start = Date.now();
  while (Date.now() - start < Math.max(timeoutMs, WAIT_FLOOR_MS)) {
    if (cond()) return;
    await sleep(10);
  }
  throw new Error(`waitFor timeout: ${label}`);
}
