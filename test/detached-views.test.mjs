import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_POPUP_BOUNDS,
  MIN_POPUP_WIDTH,
  MIN_POPUP_HEIGHT,
  isExtensionViewUrl,
  sanitizePopupBounds,
  createDetachedViewsState,
  serialize,
  deserialize,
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
} from '../lib/detached-views.mjs';

test('isExtensionViewUrl: 확장 사이드패널 URL과 일반 웹 URL을 정확히 구분한다', () => {
  assert.equal(isExtensionViewUrl('chrome-extension://abc123/sidepanel/sidepanel.html?mode=tab', 'abc123'), true);
  assert.equal(isExtensionViewUrl('chrome-extension://abc123/sidepanel/sidepanel.html', 'abc123'), true);
  assert.equal(isExtensionViewUrl('chrome-extension://other/sidepanel/sidepanel.html', 'abc123'), false);
  assert.equal(isExtensionViewUrl('chrome-extension://abc123/sidepanel/sidepanel.html?mode=popup'), true);
  assert.equal(isExtensionViewUrl('https://github.com/org/repo'), false);
  assert.equal(isExtensionViewUrl(''), false);
});

test('sanitizePopupBounds: 크기 하한·기본값·유효 좌표 경계를 강제한다', () => {
  assert.deepEqual(sanitizePopupBounds(null), DEFAULT_POPUP_BOUNDS);
  assert.deepEqual(sanitizePopupBounds({ width: 100, height: 200 }), {
    width: MIN_POPUP_WIDTH,
    height: MIN_POPUP_HEIGHT
  });
  assert.deepEqual(sanitizePopupBounds({ width: 1000.4, height: 780.6, left: 120.2, top: 80.7 }), {
    width: 1000,
    height: 781,
    left: 120,
    top: 81
  });
  const outOfRange = sanitizePopupBounds({ width: 900, height: 800, left: 99999, top: -99999 });
  assert.equal(outOfRange.width, 900);
  assert.equal(outOfRange.height, 800);
  assert.equal('left' in outOfRange, false);
  assert.equal('top' in outOfRange, false);
});

test('불변식: 서로 다른 원본 탭은 팝업·새 탭 모두 공존하고, 같은 원본 탭·세션은 최대 1개만 유지된다', () => {
  const state = createDetachedViewsState();
  upsertView(state, { viewTabId: 101, kind: 'popup', sourceTabId: 10, sessionId: 'ses_1', sourceTitle: 'PR 1', sourceUrl: 'https://a.test/1' });
  upsertView(state, { viewTabId: 102, kind: 'popup', sourceTabId: 20, sessionId: 'ses_2', sourceTitle: 'PR 2', sourceUrl: 'https://a.test/2' });
  assert.equal(state.views.size, 2);
  assert.equal(countPopups(state), 2, '서로 다른 원본 탭의 팝업 2개가 공존한다');

  // 같은 viewTabId 재등록은 중복이 아니다
  upsertView(state, { viewTabId: 101, kind: 'popup', sourceTabId: 10, sessionId: 'ses_1', sourceTitle: 'PR 1 updated', sourceUrl: 'https://a.test/1' });
  assert.equal(state.views.size, 2);
  assert.equal(getView(state, 101)?.sourceTitle, 'PR 1 updated');

  // 같은 sourceTabId(10)를 새 viewTabId(103)에 등록하면 구 항목(101)은 제거된다
  upsertView(state, { viewTabId: 103, kind: 'tab', sourceTabId: 10, sessionId: 'ses_1', sourceTitle: 'PR 1', sourceUrl: 'https://a.test/1' });
  assert.equal(getView(state, 101), null);
  assert.equal(findBySourceTabId(state, 10)?.viewTabId, 103);

  // replaceView로 원자 교체 (103 → 104)
  replaceView(state, 103, { viewTabId: 104, kind: 'popup', sourceTabId: 10, sessionId: 'ses_1', sourceTitle: 'PR 1', sourceUrl: 'https://a.test/1' });
  assert.equal(getView(state, 103), null);
  assert.equal(getView(state, 104)?.kind, 'popup');
});

test('markSourceClosed와 rekeyTab, 직렬화/역직렬화 왕복이 정확하다', () => {
  const state = createDetachedViewsState();
  upsertView(state, { viewTabId: 101, kind: 'tab', sourceTabId: 10, sessionId: 'ses_1', sourceTitle: 'Jira', sourceUrl: 'https://jira.test/1' });
  upsertView(state, { viewTabId: 201, kind: 'popup', sourceTabId: 20, sessionId: 'ses_2', sourceTitle: 'Docs', sourceUrl: 'https://docs.test' });

  // rekeyTab: 원본 탭과 분리 화면 탭 모두 새 ID로 이전
  const r1 = rekeyTab(state, 10, 11);
  assert.deepEqual(r1, { viewRekeyed: false, sourceRekeyed: true });
  assert.equal(findBySourceTabId(state, 11)?.viewTabId, 101);

  const r2 = rekeyTab(state, 201, 202);
  assert.deepEqual(r2, { viewRekeyed: true, sourceRekeyed: false });
  assert.equal(getView(state, 201), null);
  assert.equal(getView(state, 202)?.sourceTabId, 20);

  // 원본 닫힘 시 키는 유지하고 sourceClosed=true, sourceTabId=null
  const closed = markSourceClosed(state, 11);
  assert.equal(closed.length, 1);
  assert.equal(getView(state, 101)?.sourceClosed, true);
  assert.equal(getView(state, 101)?.sourceTabId, null);
  assert.equal(findBySessionId(state, 'ses_1')?.viewTabId, 101);

  updateSourceMeta(state, 20, { title: 'Docs v2', url: 'https://docs.test/v2' });
  updateViewSession(state, { viewTabId: 202, newSessionId: 'ses_2b' });

  const restored = deserialize(serialize(state));
  assert.equal(getView(restored, 101)?.sourceClosed, true);
  assert.equal(getView(restored, 202)?.sessionId, 'ses_2b');
  assert.equal(getView(restored, 202)?.sourceTitle, 'Docs v2');
  assert.equal('viewWindowId' in getView(restored, 202), false, '창 ID는 저장하지 않는다');

  removeView(restored, 101);
  assert.equal(restored.views.size, 1);
});
