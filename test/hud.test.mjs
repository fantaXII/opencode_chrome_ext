// 실행: node --test test/hud.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  createV2EventAdapter,
  v2ContextUsageToHud,
  v2UsageLimitsToHud,
  v1MessagesToHudContext,
} from '../lib/opencode-v2.mjs';

const require = createRequire(import.meta.url);
const {
  formatCompactTokens,
  formatUsd,
  formatResetCountdown,
  formatResetAbsolute,
  computeContextMetrics,
  meterLevel,
  selectBudgetForModel,
} = require('../sidepanel/hud-state.js');

test('formatCompactTokens: 0, 미만, k, 100k+, M', () => {
  assert.equal(formatCompactTokens(0), '0');
  assert.equal(formatCompactTokens(-5), '0');
  assert.equal(formatCompactTokens(742), '742');
  assert.equal(formatCompactTokens(7146), '7.1k');
  assert.equal(formatCompactTokens(128400), '128k');
  assert.equal(formatCompactTokens(1000000), '1.0M');
  assert.equal(formatCompactTokens(1048576), '1.0M');
});

test('formatUsd: 0, 소액 4자리, 1 미만 3자리, 1 이상 2자리', () => {
  assert.equal(formatUsd(0), '$0.00');
  assert.equal(formatUsd(null), '$0.00');
  assert.equal(formatUsd(0.0042), '$0.0042');
  assert.equal(formatUsd(0.05579), '$0.056');
  assert.equal(formatUsd(1.239), '$1.24');
});

test('formatResetCountdown: 만료·분·시간·일 (ko/en, compact/full)', () => {
  const now = 1_700_000_000_000;
  assert.equal(formatResetCountdown(null, now), '');
  assert.equal(formatResetCountdown(now - 1000, now, { lang: 'ko' }), '곧');
  assert.equal(formatResetCountdown(now - 1000, now, { lang: 'en' }), 'now');
  assert.equal(formatResetCountdown(now + 14 * 60_000, now, { lang: 'ko', compact: true }), '14분');
  assert.equal(formatResetCountdown(now + 14 * 60_000, now, { lang: 'en', compact: true }), '14m');
  assert.equal(formatResetCountdown(now + (2 * 60 + 15) * 60_000, now, { lang: 'ko', compact: true }), '2시간15분');
  assert.equal(formatResetCountdown(now + (2 * 60 + 15) * 60_000, now, { lang: 'en', compact: true }), '2h15m');
  assert.equal(formatResetCountdown(now + (2 * 60 + 15) * 60_000, now, { lang: 'en', compact: false }), '2h 15m');
  assert.equal(formatResetCountdown(now + 3 * 60 * 60_000, now, { lang: 'ko', compact: true }), '3시간');
  assert.equal(formatResetCountdown(now + (3 * 24 + 4) * 3_600_000, now, { lang: 'ko', compact: true }), '3일4시간');
  assert.equal(formatResetCountdown(now + (3 * 24 + 4) * 3_600_000, now, { lang: 'en', compact: true }), '3d4h');
  assert.equal(formatResetCountdown(now + 2 * 24 * 3_600_000, now, { lang: 'en', compact: true }), '2d');
});

test('formatResetAbsolute: ko/en 포맷 및 무효 입력 처리', () => {
  assert.equal(formatResetAbsolute(0), '');
  const ko = formatResetAbsolute(1797255600000, { lang: 'ko' });
  const en = formatResetAbsolute(1797255600000, { lang: 'en' });
  assert.match(ko, /^\d{2}\/\d{2}\([일월화수목금토]\) \d{2}:\d{2}$/);
  assert.match(en, /^[A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2}$/);
});

test('computeContextMetrics: measured/estimatedTotal, fallbackLimit, 경고/위험 임계치, 캐시 적중률', () => {
  const m1 = computeContextMetrics({
    measured: 7146,
    estimatedTotal: 7898,
    limit: 1000000,
    compactionTrigger: 850000,
    cache: { last: { input: 106, cacheRead: 7040, cacheWrite: 0 } },
    sessionCost: 0.05
  });
  assert.equal(m1.used, 7146);
  assert.equal(m1.limit, 1000000);
  assert.equal(m1.level, 'normal');
  assert.equal(m1.cacheHitPercent, 99);
  assert.equal(m1.sessionCost, 0.05);

  const mWarn = computeContextMetrics({ measured: 730000, limit: 1000000, compactionTrigger: 850000 });
  assert.equal(mWarn.level, 'warn');

  const mDanger = computeContextMetrics({ measured: 860000, limit: 1000000, compactionTrigger: 850000 });
  assert.equal(mDanger.level, 'danger');

  const mFb = computeContextMetrics({ measured: 0, estimatedTotal: 4000, limit: 0 }, 200000);
  assert.equal(mFb.used, 4000);
  assert.equal(mFb.limit, 200000);
  assert.equal(Math.round(mFb.percent), 2);
});

test('meterLevel & selectBudgetForModel: 임계치 및 모델별 예산 선택', () => {
  assert.equal(meterLevel(null), 'normal');
  assert.equal(meterLevel({ percent: 50, limited: false }), 'normal');
  assert.equal(meterLevel({ percent: 82, limited: false }), 'warn');
  assert.equal(meterLevel({ percent: 96, limited: false }), 'danger');
  assert.equal(meterLevel({ percent: 10, limited: true }), 'danger');

  const budgets = [
    { id: 'b_all', limit: 100, spent: 10, coverage: 'all', per: 'set', models: [], resetsAt: 1000 },
    {
      id: 'b_mod', limit: 20, spent: 18, coverage: 'models', per: 'model',
      models: [{ providerID: 'opencode', modelID: 'm1', name: 'M1', spent: 15 }],
      resetsAt: 2000
    }
  ];
  const picked = selectBudgetForModel(budgets, { providerId: 'opencode', modelName: 'm1' });
  assert.equal(picked.budget.id, 'b_mod');
  assert.equal(picked.spent, 15);
  assert.equal(picked.left, 5);
  assert.equal(selectBudgetForModel([], null), null);
});

test('v2ContextUsageToHud & v2UsageLimitsToHud: 2.5.1 실측 스키마 정규화', () => {
  const ctx = v2ContextUsageToHud({
    data: {
      sessionID: 'ses_1',
      compacted: false,
      compactionCount: 1,
      estimatedTotal: 7898,
      window: { measured: 7146, limit: 1000000, compactionTrigger: 850000, reserve: 150000, lastOutput: 2, lastReasoning: 1 },
      cache: { last: { input: 106, cacheRead: 7040, cacheWrite: 0 }, session: { input: 7205, cacheRead: 7040, cacheWrite: 0 }, misses: 0 },
      steps: [
        { seq: 5, input: 7099, output: 11, reasoning: 30, cacheRead: 0, cacheWrite: 0 },
        { seq: 15, input: 106, output: 2, reasoning: 1, cacheRead: 7040, cacheWrite: 0 }
      ]
    }
  });
  assert.equal(ctx.measured, 7146);
  assert.equal(ctx.compactionCount, 1);
  assert.deepEqual(ctx.sessionTokens, { input: 7205, output: 13, reasoning: 31, cache: { read: 7040, write: 0 } });

  assert.equal(v2UsageLimitsToHud({ location: { directory: '/w' }, data: null }), null);
  const lim = v2UsageLimitsToHud({
    data: {
      workspace: { id: 'ws', name: 'Team', usageURL: 'https://opencode.ai/console' },
      go: { rolling: { percent: 25, limited: false, resetsAt: 100 }, weekly: { percent: 10, limited: false, resetsAt: 200 }, monthly: { percent: 5, limited: false, resetsAt: 300 } },
      budgets: []
    }
  });
  assert.equal(lim.workspace.name, 'Team');
  assert.equal(lim.go.rolling.percent, 25);
});

test('v1MessagesToHudContext & createV2EventAdapter session.usage 변환', () => {
  const v1 = v1MessagesToHudContext([
    { info: { role: 'user' } },
    { info: { role: 'assistant', cost: 0.01, providerID: 'p', modelID: 'm', tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 200, write: 10 } } } },
    { info: { role: 'assistant', cost: 0.02, providerID: 'p', modelID: 'm', tokens: { input: 50, output: 10, reasoning: 0, cache: { read: 300, write: 0 } } } }
  ]);
  assert.equal(v1.measured, 350);
  assert.equal(v1.sessionCost, 0.03);
  assert.deepEqual(v1.sessionTokens, { input: 150, output: 30, reasoning: 5, cache: { read: 500, write: 10 } });

  const a = createV2EventAdapter();
  const [stepEvt] = a.translate({
    type: 'session.step.ended',
    data: { sessionID: 's1', tokens: { input: 10, output: 2, reasoning: 1, cache: { read: 20, write: 0 } }, cost: 0.001 }
  });
  assert.equal(stepEvt.type, 'session.usage');
  assert.equal(stepEvt.properties.stepTokens.input, 10);

  const [updEvt] = a.translate({
    type: 'session.usage.updated',
    data: { sessionID: 's1', tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 200, write: 0 } }, cost: 0.012 }
  });
  assert.equal(updEvt.type, 'session.usage');
  assert.equal(updEvt.properties.sessionCost, 0.012);
});
