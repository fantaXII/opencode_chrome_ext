// 순수 HUD 상태·포맷 모듈 — DOM 의존 없음.
// 브라우저에서는 <script src="hud-state.js"></script>로 전역 함수로 쓰고,
// Node 테스트에서는 module.exports로 동일 함수를 가져와 검증한다.

function formatCompactTokens(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num < 1000) return String(Math.round(num));
  if (num < 1_000_000) {
    const k = num / 1000;
    if (k >= 100) return `${Math.round(k)}k`;
    return `${k.toFixed(1)}k`;
  }
  const m = num / 1_000_000;
  if (m >= 100) return `${Math.round(m)}M`;
  return `${m.toFixed(1)}M`;
}

function formatUsd(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return '$0.00';
  if (num < 0.01) return `$${num.toFixed(4)}`;
  if (num < 1) return `$${num.toFixed(3)}`;
  return `$${num.toFixed(2)}`;
}

function formatResetCountdown(resetsAtMs, nowMs = Date.now(), { lang = 'ko', compact = false } = {}) {
  const target = Number(resetsAtMs);
  if (!Number.isFinite(target) || target <= 0) return '';
  const diff = target - nowMs;
  if (diff <= 0) return lang === 'en' ? 'now' : '곧';

  const totalMin = Math.max(1, Math.floor(diff / 60_000));
  if (totalMin < 60) {
    return lang === 'en' ? `${totalMin}m` : `${totalMin}분`;
  }
  const sep = compact ? '' : ' ';
  if (totalMin < 24 * 60) {
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    if (lang === 'en') return m > 0 ? `${h}h${sep}${m}m` : `${h}h`;
    return m > 0 ? `${h}시간${sep}${m}분` : `${h}시간`;
  }
  const totalHours = Math.floor(totalMin / 60);
  const d = Math.floor(totalHours / 24);
  const h = totalHours % 24;
  if (lang === 'en') return h > 0 ? `${d}d${sep}${h}h` : `${d}d`;
  return h > 0 ? `${d}일${sep}${h}시간` : `${d}일`;
}

function formatResetAbsolute(resetsAtMs, { lang = 'ko' } = {}) {
  const target = Number(resetsAtMs);
  if (!Number.isFinite(target) || target <= 0) return '';
  const d = new Date(target);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (lang === 'en') {
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return `${months[d.getMonth()]} ${d.getDate()}, ${hh}:${mm}`;
  }
  const days = ['일', '월', '화', '수', '목', '금', '토'];
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return `${mo}/${da}(${days[d.getDay()]}) ${hh}:${mm}`;
}

function computeContextMetrics(ctx, fallbackLimit = 0) {
  const measured = Number(ctx?.measured) || 0;
  const estimated = Number(ctx?.estimatedTotal) || 0;
  const used = measured > 0 ? measured : estimated;
  const ctxLimit = Number(ctx?.limit) || 0;
  const fbLimit = Number(fallbackLimit) || 0;
  const limit = ctxLimit > 0 ? ctxLimit : (fbLimit > 0 ? fbLimit : 0);
  const percent = limit > 0 ? Math.min(100, (used / limit) * 100) : null;
  const compactionTrigger = (Number(ctx?.compactionTrigger) || 0) > 0 ? Number(ctx.compactionTrigger) : null;

  let level = 'normal';
  if (compactionTrigger) {
    if (used >= compactionTrigger) level = 'danger';
    else if (used >= compactionTrigger * 0.85 || (percent !== null && percent >= 75)) level = 'warn';
  } else if (percent !== null) {
    if (percent >= 85) level = 'danger';
    else if (percent >= 70) level = 'warn';
  }

  const last = ctx?.cache?.last || null;
  let cacheHitPercent = null;
  if (last) {
    const inp = Number(last.input) || 0;
    const read = Number(last.cacheRead) || 0;
    const denom = inp + read;
    if (denom > 0) cacheHitPercent = Math.round((read / denom) * 100);
  }

  return {
    used,
    limit,
    percent,
    level,
    compactionTrigger,
    compactionCount: Number(ctx?.compactionCount) || 0,
    compacted: !!ctx?.compacted,
    cacheHitPercent,
    cacheLast: last,
    sessionTokens: ctx?.sessionTokens || null,
    sessionCost: Number(ctx?.sessionCost) || 0,
  };
}

function meterLevel(meter) {
  if (!meter) return 'normal';
  const pct = Number(meter.percent) || 0;
  if (meter.limited || pct >= 95) return 'danger';
  if (pct >= 80) return 'warn';
  return 'normal';
}

function selectBudgetForModel(budgets, model) {
  if (!Array.isArray(budgets) || budgets.length === 0) return null;
  const pid = model?.providerId || model?.providerID || '';
  const mid = model?.modelName || model?.modelID || '';
  const hasModel = !!(pid && mid);

  const matched = hasModel
    ? budgets.filter((b) => {
      if (!b) return false;
      if (b.coverage === 'all') return true;
      return Array.isArray(b.models) && b.models.some((m) => m?.providerID === pid && m?.modelID === mid);
    })
    : [];

  const pool = (matched.length > 0 ? matched : budgets).filter(Boolean);
  if (pool.length === 0) return null;

  let best = null;
  for (const b of pool) {
    let spent = Number(b.spent) || 0;
    if (b.per === 'model' && hasModel && Array.isArray(b.models)) {
      const bm = b.models.find((m) => m?.providerID === pid && m?.modelID === mid);
      if (bm && typeof bm.spent === 'number') spent = bm.spent;
    }
    const limit = Number(b.limit) || 0;
    const left = Math.max(0, limit - spent);
    const percent = limit > 0 ? Math.min(100, (spent / limit) * 100) : 0;
    const limited = limit > 0 ? left <= 0 : false;
    const entry = { budget: b, spent, limit, left, percent, limited, resetsAt: b.resetsAt };
    if (!best || entry.left < best.left) best = entry;
  }
  return best;
}

if (typeof module !== 'undefined') {
  module.exports = {
    formatCompactTokens,
    formatUsd,
    formatResetCountdown,
    formatResetAbsolute,
    computeContextMetrics,
    meterLevel,
    selectBudgetForModel,
  };
}
