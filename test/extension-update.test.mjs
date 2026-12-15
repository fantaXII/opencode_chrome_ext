// 실행: node --test test/extension-update.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadBackground } from './helpers/background-harness.mjs';

const WEBSTORE_UPDATE_URL = 'https://clients2.google.com/service/update2/crx';

test('check-extension-update: update_url이 없는 로컬(압축 해제) 설치본은 requestUpdateCheck를 부르지 않고 unpacked를 반환한다', async () => {
  let called = 0;
  const bg = await loadBackground({
    port: 0,
    manifest: { version: '2.27.0' },
    management: { getSelf: async () => ({ installType: 'normal' }) },
    requestUpdateCheck: async () => { called++; return { status: 'throttled' }; },
  });
  try {
    const res = await bg.send({ action: 'check-extension-update' });
    assert.deepEqual(res, { success: true, status: 'unpacked', version: null });
    assert.equal(called, 0);
  } finally {
    bg.cleanup();
  }
});

test('check-extension-update: management.getSelf().installType === "development"이면 update_url이 있어도 unpacked를 반환한다', async () => {
  let called = 0;
  const bg = await loadBackground({
    port: 0,
    manifest: { version: '2.27.0', update_url: WEBSTORE_UPDATE_URL },
    management: { getSelf: async () => ({ installType: 'development' }) },
    requestUpdateCheck: async () => { called++; return { status: 'throttled' }; },
  });
  try {
    const res = await bg.send({ action: 'check-extension-update' });
    assert.deepEqual(res, { success: true, status: 'unpacked', version: null });
    assert.equal(called, 0);
  } finally {
    bg.cleanup();
  }
});

test('check-extension-update: Web Store 설치본에서 MV3 Promise 반환({ status, version })의 버전을 파싱하고 pendingUpdate에 저장한다', async () => {
  const bg = await loadBackground({
    port: 0,
    manifest: { version: '2.29.0', update_url: WEBSTORE_UPDATE_URL },
    management: { getSelf: async () => ({ installType: 'normal' }) },
    requestUpdateCheck: async () => ({ status: 'update_available', version: '2.30.0' }),
  });
  try {
    const res = await bg.send({ action: 'check-extension-update' });
    assert.deepEqual(res, { success: true, status: 'update_available', version: '2.30.0' });
    assert.deepEqual(bg.localStorage.pendingUpdate, { version: '2.30.0' });
  } finally {
    bg.cleanup();
  }
});

test('check-extension-update: 레거시 형식({ status, details: { version } })도 호환해 파싱·저장한다', async () => {
  const bg = await loadBackground({
    port: 0,
    manifest: { version: '2.29.0', update_url: WEBSTORE_UPDATE_URL },
    management: { getSelf: async () => ({ installType: 'normal' }) },
    requestUpdateCheck: async () => ({ status: 'update_available', details: { version: '2.30.1' } }),
  });
  try {
    const res = await bg.send({ action: 'check-extension-update' });
    assert.deepEqual(res, { success: true, status: 'update_available', version: '2.30.1' });
    assert.deepEqual(bg.localStorage.pendingUpdate, { version: '2.30.1' });
  } finally {
    bg.cleanup();
  }
});

test('check-extension-update: Web Store 설치본에서 throttled 및 no_update는 상태를 그대로 반환하고 pendingUpdate를 저장하지 않는다', async () => {
  let nextStatus = 'throttled';
  const bg = await loadBackground({
    port: 0,
    manifest: { version: '2.29.0', update_url: WEBSTORE_UPDATE_URL },
    management: { getSelf: async () => ({ installType: 'normal' }) },
    requestUpdateCheck: async () => ({ status: nextStatus }),
  });
  try {
    const throttledRes = await bg.send({ action: 'check-extension-update' });
    assert.deepEqual(throttledRes, { success: true, status: 'throttled', version: null });
    assert.equal(bg.localStorage.pendingUpdate, undefined);

    nextStatus = 'no_update';
    const upToDateRes = await bg.send({ action: 'check-extension-update' });
    assert.deepEqual(upToDateRes, { success: true, status: 'no_update', version: null });
    assert.equal(bg.localStorage.pendingUpdate, undefined);
  } finally {
    bg.cleanup();
  }
});
