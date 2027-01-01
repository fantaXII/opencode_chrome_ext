// 실행: node --test test/detached-flow.test.mjs
// 분리 보기(새 탭 / 팝업 창) v3.0 background.js 통합 흐름·회귀 테스트.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startMockOpencode } from './helpers/mock-opencode.mjs';
import { loadBackground, waitFor } from './helpers/background-harness.mjs';

test('콜드 스타트: 복원 전 아이콘 클릭 시 상태가 지워지지 않고, 복원 뒤 패널을 닫고 분리 화면으로 포커스한다', async (t) => {
  const server = await startMockOpencode();
  const bg = await loadBackground({
    port: server.port,
    deferSessionGet: true,
    local: { selectedModel: { providerID: 'mock', modelID: 'model' } },
    session: {
      bootId: 'boot-cold',
      tabSessions: [[10, 'ses_cold']],
      activeTabs: [],
      detachedViews: [[901, {
        viewTabId: 901,
        kind: 'tab',
        sourceTabId: 10,
        sourceClosed: false,
        sessionId: 'ses_cold',
        sourceTitle: 'Saved Tab',
        sourceUrl: 'https://saved.test'
      }]]
    },
    tabsMap: {
      10: { id: 10, windowId: 1, title: 'Saved Tab', url: 'https://saved.test', active: true },
      901: { id: 901, windowId: 2, title: 'OpenCode · Saved Tab', url: 'chrome-extension://test-extension/sidepanel/sidepanel.html?mode=tab', active: false }
    }
  });
  t.after(async () => { bg.cleanup(); await server.close(); });

  bg.clickAction({ id: 10, title: 'Saved Tab', url: 'https://saved.test' });
  assert.equal(bg.sessionStorage.detachedViews.length, 1, '복원 전 빈 상태로 덮어쓰지 않는다');

  bg.releaseSessionGet();

  await waitFor(() => bg.sidePanelCalls.some((o) => o.tabId === 10 && o.enabled === false), 1500, 'cold start panel closed');
  await waitFor(() => bg.focusCalls.some((c) => c.kind === 'tab' && c.id === 901 && c.props.active === true), 1500, 'focused view tab');
  await waitFor(() => bg.focusCalls.some((c) => c.kind === 'window' && c.id === 2 && c.props.focused === true), 1500, 'focused latest windowId');
  assert.equal(bg.internals.activeTabs.has(10), false);
});

test('콜드 스타트: storage.session 읽기가 실패해도 stateLoaded가 끝나고 메시지 처리가 멈추지 않는다', async (t) => {
  const server = await startMockOpencode();
  const bg = await loadBackground({
    port: server.port,
    failInitialSessionGet: true,
    local: { selectedModel: { providerID: 'mock', modelID: 'model' } }
  });
  t.after(async () => { bg.cleanup(); await server.close(); });

  const s = await bg.send({ action: 'get-tab-session', tabId: 10, title: 'T' });
  assert.equal(s.success, true);
});

test('분리: 동시 2회 요청은 viewOps로 직렬화되어 1개만 생기고, 서로 다른 원본은 팝업 2개가 공존하며, 생성 실패 시 패널·초안을 보존한다', async (t) => {
  const server = await startMockOpencode();
  const bg = await loadBackground({
    port: server.port,
    local: { selectedModel: { providerID: 'mock', modelID: 'model' } },
    tabsMap: {
      10: { id: 10, windowId: 1, index: 0, title: 'Tab 10', url: 'https://t10.test', active: true },
      20: { id: 20, windowId: 1, index: 1, title: 'Tab 20', url: 'https://t20.test', active: false }
    }
  });
  t.after(async () => { bg.cleanup(); await server.close(); });

  const s10 = await bg.send({ action: 'get-tab-session', tabId: 10, title: 'Tab 10' });
  const s20 = await bg.send({ action: 'get-tab-session', tabId: 20, title: 'Tab 20' });

  // 동시에 두 번 detach-view 요청 → 하나는 생성, 하나는 focusedExisting: true
  const [r1, r2] = await Promise.all([
    bg.send({ action: 'detach-view', targetMode: 'popup', sourceTabId: 10, sessionId: s10.sessionId, sourceTitle: 'Tab 10', sourceUrl: 'https://t10.test', draft: { text: 'hello', attachments: ['/a.txt'], agentName: 'plan' } }),
    bg.send({ action: 'detach-view', targetMode: 'popup', sourceTabId: 10, sessionId: s10.sessionId, sourceTitle: 'Tab 10', sourceUrl: 'https://t10.test' })
  ]);
  assert.equal(r1.success, true);
  assert.equal(r1.focusedExisting, false);
  assert.equal(r2.success, true);
  assert.equal(r2.focusedExisting, true);
  assert.equal(r2.viewTabId, r1.viewTabId);

  // 초안은 register-detached-view에서 한 번만 소비된다
  const boot = bg.sessionStorage.bootId;
  const reg1 = await bg.send({ action: 'register-detached-view', mode: 'popup', sourceTabId: 10, sessionId: s10.sessionId, boot }, { tab: { id: r1.viewTabId } });
  assert.deepEqual(reg1.draft, { text: 'hello', attachments: ['/a.txt'], agentName: 'plan' });
  const regAgain = await bg.send({ action: 'register-detached-view', mode: 'popup', sourceTabId: 10, sessionId: s10.sessionId, boot }, { tab: { id: r1.viewTabId } });
  assert.equal(regAgain.draft, undefined, '초안은 한 번만 전달된다');

  // 서로 다른 원본 탭 20도 별도 팝업으로 공존
  const p2 = await bg.send({ action: 'detach-view', targetMode: 'popup', sourceTabId: 20, sessionId: s20.sessionId, sourceTitle: 'Tab 20', sourceUrl: 'https://t20.test' });
  assert.equal(p2.success, true);
  assert.notEqual(p2.viewTabId, r1.viewTabId);
  assert.equal(bg.internals.detachedViews.views.size, 2);

  // 팝업 생성 실패(시크릿 창 등) 시 초안을 지우고 기존 패널 상태 유지
  const bgFail = await loadBackground({
    port: server.port,
    failWindowCreate: true,
    local: { selectedModel: { providerID: 'mock', modelID: 'model' } },
    tabsMap: { 30: { id: 30, windowId: 1, title: 'Incognito', url: 'https://x.test', active: true } }
  });
  t.after(() => bgFail.cleanup());
  bgFail.internals.activeTabs.add(30);
  const s30 = await bgFail.send({ action: 'get-tab-session', tabId: 30, title: 'Incognito' });
  const failed = await bgFail.send({ action: 'detach-view', targetMode: 'popup', sourceTabId: 30, sessionId: s30.sessionId, draft: { text: 'keep', attachments: [], agentName: null } });
  assert.equal(failed.success, false);
  assert.equal(bgFail.internals.activeTabs.has(30), true, '실패 시 패널을 닫지 않는다');
  assert.equal(bgFail.sessionStorage.viewDrafts?.[s30.sessionId], undefined, '실패 시 초안 정리');
});

test('전환(새 탭 ↔ 팝업): 자기 자신은 중복 제외 + replaceView 원자 교체 + 실패 시 이전 화면 유지', async (t) => {
  const server = await startMockOpencode();
  const bg = await loadBackground({
    port: server.port,
    local: { selectedModel: { providerID: 'mock', modelID: 'model' } },
    tabsMap: { 10: { id: 10, windowId: 1, index: 0, title: 'Doc', url: 'https://doc.test', active: true } }
  });
  t.after(async () => { bg.cleanup(); await server.close(); });

  const s = await bg.send({ action: 'get-tab-session', tabId: 10, title: 'Doc' });
  const tabView = await bg.send({ action: 'detach-view', targetMode: 'tab', sourceTabId: 10, sessionId: s.sessionId, sourceTitle: 'Doc', sourceUrl: 'https://doc.test' });
  assert.equal(tabView.success, true);

  // 새 탭 → 팝업 전환
  const popView = await bg.send({
    action: 'detach-view',
    targetMode: 'popup',
    sourceTabId: 10,
    sessionId: s.sessionId,
    draft: { text: 'switched draft', attachments: [], agentName: null }
  }, { tab: { id: tabView.viewTabId } });
  assert.equal(popView.success, true);
  assert.equal(popView.focusedExisting, false);
  assert.notEqual(popView.viewTabId, tabView.viewTabId);
  assert.equal(bg.internals.detachedViews.views.has(tabView.viewTabId), false);
  assert.equal(bg.internals.detachedViews.views.get(popView.viewTabId)?.kind, 'popup');
  assert.equal(bg.tabsStore.has(tabView.viewTabId), false, '이전 화면은 background가 닫는다');
});

test('등록과 세션 확인: 서버 꺼져도 등록 성공, boot 불일치 시 원본 미조회, 복제 탭 차단, probeSession 404/네트워크 구분', async (t) => {
  // 서버가 없는 포트로 로드 → register-detached-view는 서버 없이도 성공해야 한다
  const bgOffline = await loadBackground({
    port: 1,
    local: { selectedModel: { providerID: 'mock', modelID: 'model' } },
    tabsMap: {
      42: { id: 42, windowId: 1, title: 'Secret Mail', url: 'https://mail.corp.test', active: true }
    }
  });
  t.after(() => bgOffline.cleanup());

  const regMismatch = await bgOffline.send({
    action: 'register-detached-view',
    mode: 'tab',
    sourceTabId: 42,
    sessionId: 'ses_old',
    boot: 'different-boot'
  }, { tab: { id: 950 } });
  assert.equal(regMismatch.success, true);
  assert.equal(regMismatch.entry.sourceClosed, true);
  assert.equal(regMismatch.entry.sourceTabId, null);
  assert.equal(regMismatch.entry.sourceUrl, '');

  // 서버가 꺼진 상태에서 ensure-detached-session → unknown(세션 유지, 새 세션 미생성)
  const offlineProbe = await bgOffline.send({ action: 'ensure-detached-session' }, { tab: { id: 950 } });
  assert.equal(offlineProbe.success, true);
  assert.equal(offlineProbe.status, 'unknown');
  assert.equal(offlineProbe.sessionId, 'ses_old');

  // 서버 켜진 상태에서 404(gone) → recreated + 복제 탭 duplicate 확인
  const server = await startMockOpencode();
  const bg = await loadBackground({
    port: server.port,
    local: { selectedModel: { providerID: 'mock', modelID: 'model' } },
    tabsMap: { 10: { id: 10, windowId: 1, title: 'PR', url: 'https://gh.test/1', active: true } }
  });
  t.after(async () => { bg.cleanup(); await server.close(); });

  const s = await bg.send({ action: 'get-tab-session', tabId: 10, title: 'PR' });
  const det = await bg.send({ action: 'detach-view', targetMode: 'tab', sourceTabId: 10, sessionId: s.sessionId });
  const boot = bg.sessionStorage.bootId;

  // 복제 탭 등록 시도 → duplicate: true
  const dup = await bg.send({ action: 'register-detached-view', mode: 'tab', sourceTabId: 10, sessionId: s.sessionId, boot }, { tab: { id: 999 } });
  assert.equal(dup.success, false);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.existingViewTabId, det.viewTabId);

  // 없는 세션(404)으로 등록된 화면에서 ensure-detached-session → recreated
  server.state.missingSessions.add('ses_does_not_exist');
  const regMissing = await bg.send({ action: 'register-detached-view', mode: 'tab', sourceTabId: null, sessionId: 'ses_does_not_exist', boot }, { tab: { id: 998 } });
  assert.equal(regMissing.success, true);
  const ensured = await bg.send({ action: 'ensure-detached-session' }, { tab: { id: 998 } });
  assert.equal(ensured.success, true);
  assert.equal(ensured.status, 'recreated');
  assert.notEqual(ensured.sessionId, 'ses_does_not_exist');

  // 500 오류(unknown)는 기존 세션을 폐기하지 않고 유지한다
  server.state.sessionErrorStatus['ses_temp_err'] = 500;
  await bg.send({ action: 'register-detached-view', mode: 'tab', sourceTabId: null, sessionId: 'ses_temp_err', boot }, { tab: { id: 997 } });
  const ensuredErr = await bg.send({ action: 'ensure-detached-session' }, { tab: { id: 997 } });
  assert.equal(ensuredErr.success, true);
  assert.equal(ensuredErr.status, 'unknown');
  assert.equal(ensuredErr.sessionId, 'ses_temp_err');
});

test('복귀(redock-commit / redock-rollback): 커밋 뒤 탭 활성화가 패널을 닫지 않고, 초안이 get-tab-session으로 전달되며, 롤백 시 원복된다', async (t) => {
  const server = await startMockOpencode();
  const bg = await loadBackground({
    port: server.port,
    local: { selectedModel: { providerID: 'mock', modelID: 'model' } },
    tabsMap: { 10: { id: 10, windowId: 1, title: 'Doc', url: 'https://doc.test', active: true } }
  });
  t.after(async () => { bg.cleanup(); await server.close(); });

  const s = await bg.send({ action: 'get-tab-session', tabId: 10, title: 'Doc' });
  const det = await bg.send({ action: 'detach-view', targetMode: 'popup', sourceTabId: 10, sessionId: s.sessionId });

  const commit = await bg.send({ action: 'redock-commit', draft: { text: 'back to panel', attachments: [], agentName: 'build' } }, { tab: { id: det.viewTabId } });
  assert.equal(commit.success, true);
  assert.equal(commit.targetTabId, 10);
  assert.equal(bg.internals.activeTabs.has(10), true);
  assert.equal(bg.internals.detachedViews.views.size, 0);

  // 커밋 직후 tabs.onActivated가 와도 ?panelTab=10으로 enabled: true 유지
  bg.sidePanelCalls.length = 0;
  bg.activateTab({ tabId: 10, windowId: 1 });
  await waitFor(() => bg.sidePanelCalls.some((o) => o.tabId === 10 && o.enabled === true && o.path === 'sidepanel/sidepanel.html?panelTab=10'), 1000, 'panel kept enabled with panelTab');

  // 롤백 시 항목·배지·activeTabs·초안 모두 원복
  bg.badgeCalls.length = 0;
  await bg.send({ action: 'redock-rollback' }, { tab: { id: det.viewTabId } });
  assert.equal(bg.internals.activeTabs.has(10), false);
  assert.equal(bg.internals.detachedViews.views.get(det.viewTabId)?.kind, 'popup');
  assert.equal(bg.sessionStorage.viewDrafts?.[s.sessionId], undefined, '롤백 시 초안 삭제');
  assert.ok(bg.badgeCalls.some((b) => b.op === 'badgeText' && b.tabId === 10 && b.text === '↗'));

  // 다시 커밋 후 패널의 get-tab-session이 draft를 1회 소비
  await bg.send({ action: 'redock-commit', draft: { text: 'back again', attachments: [], agentName: null } }, { tab: { id: det.viewTabId } });
  const tabSes = await bg.send({ action: 'get-tab-session', tabId: 10, title: 'Doc' });
  assert.deepEqual(tabSes.draft, { text: 'back again', attachments: [], agentName: null });
});

test('세션 충돌·페이지 정보 격리·탭 이벤트(원본 닫힘/이동/onReplaced/분리 화면 다른 주소 이동)', async (t) => {
  const server = await startMockOpencode();
  const bg = await loadBackground({
    port: server.port,
    local: { selectedModel: { providerID: 'mock', modelID: 'model' }, pageContext: 'basic' },
    tabsMap: {
      10: { id: 10, windowId: 1, title: 'Tab A', url: 'https://a.test', active: true },
      20: { id: 20, windowId: 1, title: 'Tab B', url: 'https://b.test', active: false },
      30: { id: 30, windowId: 1, title: 'Tab C', url: 'https://c.test', active: false }
    },
    tabsQuery: async () => [{ id: 30, windowId: 1, title: 'Tab C', url: 'https://c.test', active: true }]
  });
  t.after(async () => { bg.cleanup(); await server.close(); });

  const sA = await bg.send({ action: 'get-tab-session', tabId: 10, title: 'Tab A' });
  const sB = await bg.send({ action: 'get-tab-session', tabId: 20, title: 'Tab B' });
  bg.internals.activeTabs.add(20); // X로 닫힌 패널이라고 가정해도 activeTabs에 남을 수 있다

  const detA = await bg.send({ action: 'detach-view', targetMode: 'tab', sourceTabId: 10, sessionId: sA.sessionId, sourceTitle: 'Tab A', sourceUrl: 'https://a.test' });

  // 1) 다른 분리 화면의 세션 선택 → error 없이 conflict 반환
  const swConflict = await bg.send({ action: 'switch-session', sessionId: sA.sessionId, tabId: 30 });
  assert.equal(swConflict.success, false);
  assert.equal(swConflict.error, undefined, 'conflict 응답에는 error를 넣지 않는다');
  assert.deepEqual(swConflict.conflict, { viewTabId: detA.viewTabId });

  // 2) activeTabs에 남아 있는 사이드패널 탭(20)의 세션 선택 → 허용
  const swPanelOk = await bg.send({ action: 'switch-session', sessionId: sB.sessionId, tabId: 30 });
  assert.equal(swPanelOk.success, true);

  // 3) 원본 탭 이동 시 배지 재적용 + page-changed 전송
  bg.badgeCalls.length = 0;
  bg.sent.length = 0;
  bg.updateTab(10, { status: 'complete' }, { id: 10, title: 'Tab A2', url: 'https://a.test/2' });
  await waitFor(() => bg.badgeCalls.some((b) => b.op === 'badgeText' && b.tabId === 10 && b.text === '↗'), 1000, 'badge reapplied');
  await waitFor(() => bg.sent.some((m) => m.action === 'page-changed' && m.tabId === 10), 1000, 'page-changed sent');

  // 4) tabs.onReplaced: 원본 탭 ID 10 → 110 으로 키 이전 + 배지 재적용
  bg.badgeCalls.length = 0;
  bg.replaceTab(110, 10);
  await waitFor(() => bg.internals.detachedViews.views.get(detA.viewTabId)?.sourceTabId === 110, 1000, 'sourceTabId rekeyed');
  assert.ok(bg.badgeCalls.some((b) => b.op === 'badgeText' && b.tabId === 110 && b.text === '↗'));

  // 5) 원본 탭(110) 닫힘 → abort 미호출 + source-tab-closed + tabId: null은 활성 탭(Tab C)으로 폴백 금지
  bg.sent.length = 0;
  bg.closeTab(110);
  await waitFor(() => bg.sent.some((m) => m.action === 'source-tab-closed' && m.targetViewTabId === detA.viewTabId), 1000, 'source-tab-closed');
  assert.equal(server.state.aborts.length, 0);

  const isolated = await bg.send({ action: 'get-tab-info', tabId: null }, { tab: { id: detA.viewTabId } });
  assert.equal(isolated.url, '');
  assert.equal(isolated.title, '');

  // 6) 분리 화면이 다른 주소(https://google.com)로 이동하면 닫힌 것과 같이 정리
  bg.updateTab(detA.viewTabId, { url: 'https://google.com' }, { id: detA.viewTabId, url: 'https://google.com' });
  await waitFor(() => !bg.internals.detachedViews.views.has(detA.viewTabId), 1000, 'navigated view cleaned up');
});

test('팝업 분리 포커스: focused:true로 만들고 패널 닫힘·등록 직후 팝업을 앞으로 올리며, F5 재등록에는 포커스를 재요청하지 않는다', async (t) => {
  const server = await startMockOpencode();
  const bg = await loadBackground({
    port: server.port,
    local: { selectedModel: { providerID: 'mock', modelID: 'model' } },
    tabsMap: { 10: { id: 10, windowId: 1, index: 0, title: 'Doc', url: 'https://doc.test', active: true } }
  });
  t.after(async () => { bg.cleanup(); await server.close(); });

  const s = await bg.send({ action: 'get-tab-session', tabId: 10, title: 'Doc' });
  bg.focusCalls.length = 0;

  const det = await bg.send({
    action: 'detach-view',
    targetMode: 'popup',
    sourceTabId: 10,
    sessionId: s.sessionId,
    sourceTitle: 'Doc',
    sourceUrl: 'https://doc.test'
  });
  assert.equal(det.success, true);

  const viewTab = bg.tabsStore.get(det.viewTabId);
  assert.ok(viewTab, '팝업 탭이 생성되어야 한다');
  const win = bg.windowsStore.get(viewTab.windowId);
  assert.equal(win.focused, true, 'windows.create에 focused: true가 전달되어야 한다');
  assert.ok(
    bg.focusCalls.some((c) => c.kind === 'window' && c.id === viewTab.windowId && c.props.focused === true),
    '원본 패널 비활성화 뒤 팝업 창을 앞으로 올린다'
  );

  // 문서 로드 후 첫 register-detached-view에서 한 번 더 포커스 보강
  bg.focusCalls.length = 0;
  const boot = bg.sessionStorage.bootId;
  const reg1 = await bg.send(
    { action: 'register-detached-view', mode: 'popup', sourceTabId: 10, sessionId: s.sessionId, boot },
    { tab: { id: det.viewTabId, windowId: viewTab.windowId } }
  );
  assert.equal(reg1.success, true);
  assert.equal(
    bg.focusCalls.filter((c) => c.kind === 'window' && c.id === viewTab.windowId && c.props.focused === true).length,
    1,
    '첫 등록 시점에 팝업 창을 한 번 더 앞으로 올린다'
  );

  // 이후 F5 재등록에는 불필요한 포커스 호출을 하지 않는다
  bg.focusCalls.length = 0;
  const reg2 = await bg.send(
    { action: 'register-detached-view', mode: 'popup', sourceTabId: 10, sessionId: s.sessionId, boot },
    { tab: { id: det.viewTabId, windowId: viewTab.windowId } }
  );
  assert.equal(reg2.success, true);
  assert.equal(bg.focusCalls.length, 0, '재등록 시에는 포커스를 다시 빼앗지 않는다');
});

test('분리/복귀 재연결 방지: 이미 연결된 서버는 get-server-state와 init-server Fast Path로 즉시 재사용하고, force:true일 때만 재확인한다', async (t) => {
  const server = await startMockOpencode();
  const bg = await loadBackground({
    port: server.port,
    local: { selectedModel: { providerID: 'mock', modelID: 'model' } }
  });
  t.after(async () => { bg.cleanup(); await server.close(); });

  const first = await bg.send({ action: 'init-server' });
  assert.equal(first.success, true);
  assert.equal(first.port, server.port);
  // 중복 checkServerHealth 제거: 최초 연결에서도 같은 포트 health 체크를 두 번 연달아 치지 않는다
  assert.equal(server.state.healthChecks, 1, '최초 연결 시 중복 health 체크가 없어야 한다');

  const st = await bg.send({ action: 'get-server-state' });
  assert.equal(st.available, true);
  assert.equal(st.port, server.port);
  assert.equal(st.apiVersion, 'v1');
  assert.equal(st.restarting, false);

  // 분리/복귀 직후 새 문서가 init-server를 다시 호출해도 추가 health 체크 없이 즉시 반환
  const second = await bg.send({ action: 'init-server' });
  assert.equal(second.success, true);
  assert.equal(second.port, server.port);
  assert.equal(server.state.healthChecks, 1, 'Fast Path에서는 health 체크를 다시 하지 않는다');

  // 사용자가 "재연결"을 누른 경우(force: true)에는 실제로 서버 상태를 다시 확인한다
  const forced = await bg.send({ action: 'init-server', force: true });
  assert.equal(forced.success, true);
  assert.equal(server.state.healthChecks, 2, 'force: true일 때는 서버 health를 다시 확인한다');
});

test('Git 화면 상태 초안 전달: 입력 글과 Git 뷰 상태(커밋·파일 Diff·필터)가 분리/복귀에서 함께 전달되고 잘못된 값은 정제된다', async (t) => {
  const server = await startMockOpencode();
  const bg = await loadBackground({
    port: server.port,
    local: { selectedModel: { providerID: 'mock', modelID: 'model' } },
    tabsMap: { 10: { id: 10, windowId: 1, index: 0, title: 'Repo', url: 'https://repo.test', active: true } }
  });
  t.after(async () => { bg.cleanup(); await server.close(); });

  const s = await bg.send({ action: 'get-tab-session', tabId: 10, title: 'Repo' });
  const det = await bg.send({
    action: 'detach-view',
    targetMode: 'popup',
    sourceTabId: 10,
    sessionId: s.sessionId,
    draft: {
      text: '이 커밋 설명해줘',
      attachments: ['/a.txt'],
      agentName: 'plan',
      gitView: {
        active: true,
        selectedBranch: 'main',
        allBranches: false,
        searchQuery: 'fix',
        changesCollapsed: true,
        selectedItem: { type: 'commit', hash: 'a1b2c3d4' },
        expandedDiffKey: 'commit:a1b2c3d4:src/app.js'
      }
    }
  });
  assert.equal(det.success, true);

  const boot = bg.sessionStorage.bootId;
  const reg = await bg.send(
    { action: 'register-detached-view', mode: 'popup', sourceTabId: 10, sessionId: s.sessionId, boot },
    { tab: { id: det.viewTabId } }
  );
  assert.deepEqual(reg.draft, {
    text: '이 커밋 설명해줘',
    attachments: ['/a.txt'],
    agentName: 'plan',
    gitView: {
      active: true,
      selectedBranch: 'main',
      allBranches: false,
      searchQuery: 'fix',
      changesCollapsed: true,
      selectedItem: { type: 'commit', hash: 'a1b2c3d4' },
      expandedDiffKey: 'commit:a1b2c3d4:src/app.js'
    }
  });

  // 입력 글이 비어 있어도 Git 화면만 열려 있으면 redock-commit이 gitView를 보존해 전달하고, 잘못된 커밋 해시는 null로 정제한다
  const commit = await bg.send({
    action: 'redock-commit',
    draft: {
      text: '',
      attachments: [],
      agentName: null,
      gitView: {
        active: true,
        selectedBranch: '',
        allBranches: true,
        searchQuery: '',
        changesCollapsed: false,
        selectedItem: { type: 'commit', hash: 'not-a-hex-hash!' },
        expandedDiffKey: null
      }
    }
  }, { tab: { id: det.viewTabId } });
  assert.equal(commit.success, true);

  const tabSes = await bg.send({ action: 'get-tab-session', tabId: 10, title: 'Repo' });
  assert.deepEqual(tabSes.draft, {
    text: '',
    attachments: [],
    agentName: null,
    gitView: {
      active: true,
      selectedBranch: '',
      allBranches: true,
      searchQuery: '',
      changesCollapsed: false,
      selectedItem: null,
      expandedDiffKey: null
    }
  });
});

test('Git 데이터 스냅샷 핸드오프: 이미 불러온 Git 데이터를 분리·복귀 시 1회 소비로 재사용하고, 실패·롤백 시 정리한다', async (t) => {
  const server = await startMockOpencode();
  const bg = await loadBackground({
    port: server.port,
    local: { selectedModel: { providerID: 'mock', modelID: 'model' } },
    tabsMap: { 10: { id: 10, windowId: 1, index: 0, title: 'Repo', url: 'https://repo.test', active: true } }
  });
  t.after(async () => { bg.cleanup(); await server.close(); });

  const s = await bg.send({ action: 'get-tab-session', tabId: 10, title: 'Repo' });
  const sampleSnapshot = {
    active: true,
    isGit: true,
    directory: '/repo',
    root: '/repo',
    branch: 'main',
    commits: [{ hash: 'a1b2c3d4', subject: 'init', parents: [] }],
    statusData: { staged: [], unstaged: [], untracked: [] },
    diffCache: [['commit:a1b2c3d4:a.js', { diff: '+hello' }]]
  };

  // 1) detach-view → register-detached-view 에서 1회 소비
  const det = await bg.send({
    action: 'detach-view',
    targetMode: 'popup',
    sourceTabId: 10,
    sessionId: s.sessionId,
    gitSnapshot: sampleSnapshot
  });
  assert.equal(det.success, true);

  const boot = bg.sessionStorage.bootId;
  const reg1 = await bg.send(
    { action: 'register-detached-view', mode: 'popup', sourceTabId: 10, sessionId: s.sessionId, boot },
    { tab: { id: det.viewTabId } }
  );
  assert.deepEqual(reg1.gitSnapshot, sampleSnapshot, '이미 로드된 Git 스냅샷이 그대로 전달된다');

  const reg2 = await bg.send(
    { action: 'register-detached-view', mode: 'popup', sourceTabId: 10, sessionId: s.sessionId, boot },
    { tab: { id: det.viewTabId } }
  );
  assert.equal(reg2.gitSnapshot, undefined, '스냅샷은 1회만 소비된다');

  // 2) redock-commit → redock-rollback 시 스냅샷 삭제
  await bg.send({ action: 'redock-commit', gitSnapshot: sampleSnapshot }, { tab: { id: det.viewTabId } });
  await bg.send({ action: 'redock-rollback' }, { tab: { id: det.viewTabId } });
  await bg.send({ action: 'redock-commit' }, { tab: { id: det.viewTabId } });
  const afterRollback = await bg.send({ action: 'get-tab-session', tabId: 10, title: 'Repo' });
  assert.equal(afterRollback.gitSnapshot, undefined, '롤백된 스냅샷은 남아 있지 않다');

  // 3) 다시 분리 후 정상 복귀 시 get-tab-session으로 전달 (mermaidCache도 함께 검증)
  const sampleMermaid = [
    ['default\0flowchart TD\nA-->B', { svg: '<svg viewBox="0 0 100 100"><g/></svg>', theme: 'default' }],
    ['bad\0entry', { svg: 'not-an-svg', theme: 'default' }]
  ];
  const expectedMermaid = [
    ['default\0flowchart TD\nA-->B', { svg: '<svg viewBox="0 0 100 100"><g/></svg>', theme: 'default' }]
  ];
  const det2 = await bg.send({
    action: 'detach-view',
    targetMode: 'tab',
    sourceTabId: 10,
    sessionId: s.sessionId,
    mermaidCache: sampleMermaid
  });
  const regMermaid = await bg.send(
    { action: 'register-detached-view', mode: 'tab', sourceTabId: 10, sessionId: s.sessionId, boot },
    { tab: { id: det2.viewTabId } }
  );
  assert.deepEqual(regMermaid.mermaidCache, expectedMermaid, '유효한 Mermaid SVG 캐시만 1회 소비로 전달된다');

  await bg.send({
    action: 'redock-commit',
    gitSnapshot: sampleSnapshot,
    mermaidCache: sampleMermaid
  }, { tab: { id: det2.viewTabId } });
  const redocked = await bg.send({ action: 'get-tab-session', tabId: 10, title: 'Repo' });
  assert.deepEqual(redocked.gitSnapshot, sampleSnapshot, '복귀 시에도 Git 스냅샷을 재사용한다');
  assert.deepEqual(redocked.mermaidCache, expectedMermaid, '복귀 시에도 Mermaid SVG 캐시를 재사용한다');
});
