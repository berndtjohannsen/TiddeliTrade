/**
 * Dynamic stop loss UI: separate BUY/SELL rules engines; manual deal + order share one setting.
 * User sets trigger + trail gap; config/API still stores lock profit (lock = trigger − gap).
 */

/** @typedef {'buy'|'sell'|'manual'} DynamicSlScope */

var RULES_BUY = {
  ch: 'tradingRulesDynamicTp',
  trig: 'tradingRulesDynamicTpTrigger',
  gap: 'tradingRulesDynamicTpTrailGap',
  fields: 'tradingRulesDynamicTpFields',
  status: 'tradingRulesDynamicTpStatus',
  tp: 'rulesBuyTp'
};

var RULES_SELL = {
  ch: 'tradingRulesSellDynamicTp',
  trig: 'tradingRulesSellDynamicTpTrigger',
  gap: 'tradingRulesSellDynamicTpTrailGap',
  fields: 'tradingRulesSellDynamicTpFields',
  status: 'tradingRulesSellDynamicTpStatus',
  tp: 'rulesSellTp'
};

var MANUAL = {
  ch: 'dealDynamicStopLoss',
  trig: 'dealDynamicStopLossTrigger',
  gap: 'dealDynamicStopLossTrailGap',
  fields: 'dealDynamicStopLossFields',
  status: 'dealDynamicStopLossStatus',
  tp: 'dealTakeProfit'
};

var ORDER = {
  ch: 'orderDynamicStopLoss',
  trig: 'orderDynamicStopLossTrigger',
  gap: 'orderDynamicStopLossTrailGap',
  fields: 'orderDynamicStopLossFields',
  status: 'orderDynamicStopLossStatus',
  tp: 'orderTakeProfit'
};

function scopeUi(scope) {
  if (scope === 'sell') return RULES_SELL;
  if (scope === 'manual') return MANUAL;
  if (scope === 'order') return ORDER;
  return RULES_BUY;
}

function parsePositiveNum(raw) {
  if (raw == null || raw === '') return null;
  var n = typeof raw === 'number' ? raw : parseFloat(String(raw).trim());
  return !isNaN(n) && n > 0 ? n : null;
}

function formatDslAmount(n) {
  if (n == null || isNaN(n)) return '';
  if (Math.abs(n - Math.round(n)) < 1e-9) return String(Math.round(n));
  var rounded = Math.round(n * 100) / 100;
  return String(rounded);
}

/** Stored lock profit from trigger + trail gap strings in the UI. */
export function lockProfitFromTriggerAndTrailGap(triggerStr, trailGapStr) {
  var t = parsePositiveNum(triggerStr);
  var g = parsePositiveNum(trailGapStr);
  if (t == null || g == null) return '';
  if (g >= t) return '';
  return formatDslAmount(t - g);
}

/** Trail gap for display from stored trigger and lock. */
export function trailGapFromTriggerAndLock(trigger, lock) {
  var t = parsePositiveNum(trigger);
  var l = parsePositiveNum(lock);
  if (t == null || l == null) return '';
  var g = t - l;
  return g > 0 ? formatDslAmount(g) : '';
}

/** @param {DynamicSlScope|'order'} [scope] */
export function isDynamicTpEnabled(scope) {
  if (scope === 'order') {
    var och = document.getElementById(ORDER.ch);
    return !!(och && och.checked);
  }
  if (scope === 'manual') {
    var mch = document.getElementById(MANUAL.ch);
    return !!(mch && mch.checked);
  }
  if (scope === 'sell') {
    var sch = document.getElementById(RULES_SELL.ch);
    return !!(sch && sch.checked);
  }
  if (scope === 'buy') {
    var bch = document.getElementById(RULES_BUY.ch);
    return !!(bch && bch.checked);
  }
  return isDynamicTpEnabled('buy') || isDynamicTpEnabled('sell') || isDynamicTpEnabled('manual');
}

/** Rules deal: use BUY/SELL scope from direction. */
export function isDynamicTpEnabledForDirection(direction) {
  return isDynamicTpEnabled(direction === 'SELL' ? 'sell' : 'buy');
}

function readScopeValues(ui) {
  var ch = document.getElementById(ui.ch);
  var trig = document.getElementById(ui.trig);
  var gapEl = document.getElementById(ui.gap);
  var trigger = trig && trig.value.trim() ? trig.value.trim() : '';
  var trailGap = gapEl && gapEl.value.trim() ? gapEl.value.trim() : '';
  var lock = lockProfitFromTriggerAndTrailGap(trigger, trailGap);
  return {
    enabled: !!(ch && ch.checked),
    trigger: trigger,
    trailGap: trailGap,
  };
}

export function readDynamicSlScope(scope) {
  var v = readScopeValues(scopeUi(scope === 'sell' ? 'sell' : scope === 'manual' ? 'manual' : scope === 'order' ? 'order' : 'buy'));
  return {
    enabled: v.enabled,
    trigger: v.trigger,
    trailGap: v.trailGap,
    lock: lockProfitFromTriggerAndTrailGap(v.trigger, v.trailGap)
  };
}

var DSL_CONFIG_WARN_ID = {
  buy: 'tradingRulesDynamicTpConfigWarn',
  sell: 'tradingRulesSellDynamicTpConfigWarn',
  manual: 'dealDynamicStopLossConfigWarn',
  order: 'orderDynamicStopLossConfigWarn'
};

function dynamicSlConfigLabel(scope) {
  if (scope === 'sell') return 'SELL';
  if (scope === 'manual') return 'Manual deal';
  if (scope === 'order') return 'Order';
  return 'BUY';
}

/** Human-readable issue when DSL is enabled but trigger/trail gap are incomplete. */
export function getDynamicSlScopeConfigIssue(scope) {
  var v = readDynamicSlScope(scope);
  if (!v.enabled) return null;
  var label = dynamicSlConfigLabel(scope);
  var t = parsePositiveNum(v.trigger);
  var g = parsePositiveNum(v.trailGap);
  if (t == null) {
    return label + ' dynamic stop loss: enter trigger profit.';
  }
  if (g == null) {
    return label + ' dynamic stop loss: enter trail gap (required for trailing).';
  }
  if (g >= t) {
    return label + ' dynamic stop loss: trail gap must be less than trigger profit.';
  }
  if (!v.lock) {
    return label + ' dynamic stop loss: fix trigger and trail gap.';
  }
  return null;
}

/** BUY + SELL rules DSL issues (for backtest / engine start). */
export function getRulesDynamicSlConfigIssues() {
  var issues = [];
  var buyMsg = getDynamicSlScopeConfigIssue('buy');
  var sellMsg = getDynamicSlScopeConfigIssue('sell');
  if (buyMsg) issues.push(buyMsg);
  if (sellMsg) issues.push(sellMsg);
  return issues;
}

export function getRulesDynamicSlConfigError() {
  var issues = getRulesDynamicSlConfigIssues();
  return issues.length > 0 ? issues.join(' ') : null;
}

function updateDynamicSlConfigWarning(scope) {
  var warnId = DSL_CONFIG_WARN_ID[scope];
  if (!warnId) return;
  var el = document.getElementById(warnId);
  if (!el) return;
  var issue = getDynamicSlScopeConfigIssue(scope);
  var ui = scopeUi(scope);
  var gapEl = document.getElementById(ui.gap);
  var trigEl = document.getElementById(ui.trig);
  if (issue) {
    el.textContent = issue;
    el.classList.remove('hidden');
    var v = readDynamicSlScope(scope);
    var t = parsePositiveNum(v.trigger);
    var g = parsePositiveNum(v.trailGap);
    if (trigEl) {
      if (t == null) trigEl.classList.add('border-amber-500/80');
      else trigEl.classList.remove('border-amber-500/80');
    }
    if (gapEl) {
      if (g == null || (t != null && g >= t)) gapEl.classList.add('border-amber-500/80');
      else gapEl.classList.remove('border-amber-500/80');
    }
  } else {
    el.textContent = '';
    el.classList.add('hidden');
    if (gapEl) gapEl.classList.remove('border-amber-500/80');
    if (trigEl) trigEl.classList.remove('border-amber-500/80');
  }
}

function updateAllDynamicSlConfigWarnings() {
  updateDynamicSlConfigWarning('buy');
  updateDynamicSlConfigWarning('sell');
  updateDynamicSlConfigWarning('manual');
  updateDynamicSlConfigWarning('order');
}

/** Apply BUY/SELL dynamic SL checkbox + fields without touching manual/order. */
export function writeRulesDynamicSlScope(scope, enabled, trigger, lock) {
  writeScopeValues(scopeUi(scope === 'sell' ? 'sell' : 'buy'), enabled, trigger, lock);
}

/**
 * @param {DynamicSlScope|'order'} scope
 * @param {{ preserveTrailGap?: boolean, trailGap?: string }} [opts]
 * preserveTrailGap: keep gap field while trigger/gap are mid-edit (lock not yet valid).
 */
function writeScopeValues(ui, enabled, trigger, lock, opts) {
  opts = opts || {};
  var ch = document.getElementById(ui.ch);
  var trig = document.getElementById(ui.trig);
  var gapEl = document.getElementById(ui.gap);
  if (ch) ch.checked = enabled;
  if (trig && trigger != null) trig.value = trigger === '' ? '' : String(trigger);
  if (gapEl) {
    if (opts.trailGap != null && String(opts.trailGap).trim() !== '') {
      gapEl.value = String(opts.trailGap).trim();
    } else if (lock != null && lock !== '' && trigger != null && String(trigger).trim() !== '') {
      var derived = trailGapFromTriggerAndLock(trigger, lock);
      gapEl.value = derived;
    } else if (!opts.preserveTrailGap) {
      gapEl.value = '';
    }
  }
}

/** @param {DynamicSlScope|'order'} scope */
function applyScopeUiState(scope) {
  var ui = scopeUi(scope);
  var on = isDynamicTpEnabled(scope);
  var fields = document.getElementById(ui.fields);
  if (fields) fields.classList.toggle('hidden', !on);
  var tp = document.getElementById(ui.tp);
  if (tp) {
    tp.disabled = on;
    tp.classList.toggle('opacity-50', on);
    tp.classList.toggle('cursor-not-allowed', on);
  }
}

export function applyDynamicTpUiState() {
  applyScopeUiState('buy');
  applyScopeUiState('sell');
  applyScopeUiState('manual');
  applyScopeUiState('order');
  updateAllDynamicSlConfigWarnings();
}

/** Warnings only — does not rewrite trigger/trail fields (avoids clearing trail gap while typing). */
export function onDynamicSlFieldsEdited(scope) {
  var key =
    scope === 'sell' ? 'sell' : scope === 'order' ? 'order' : scope === 'manual' ? 'manual' : 'buy';
  updateDynamicSlConfigWarning(key);
}

/** @param {'deal'|'rules'|'rules-sell'|'order'} source */
export function syncDynamicTpUi(source) {
  var fromUi =
    source === 'rules-sell'
      ? RULES_SELL
      : source === 'rules'
        ? RULES_BUY
        : source === 'order'
          ? ORDER
          : MANUAL;
  var v = readScopeValues(fromUi);
  var lock = lockProfitFromTriggerAndTrailGap(v.trigger, v.trailGap);
  if (source === 'deal' || source === 'order') {
    var mirrorOpts = { preserveTrailGap: true, trailGap: v.trailGap };
    writeScopeValues(MANUAL, v.enabled, v.trigger, lock, mirrorOpts);
    writeScopeValues(ORDER, v.enabled, v.trigger, lock, mirrorOpts);
  }
  applyDynamicTpUiState();
}

export function updateDynamicTpStatusDisplay(state) {
  var list = (state && state.dynamicStopLossStatus) || [];
  var text =
    list.length === 0
      ? ''
      : list
          .map(function (s) {
            return (s.dealId || '') + ': ' + (s.lastMessage || '—');
          })
          .join(' · ');
  [RULES_BUY.status, RULES_SELL.status, MANUAL.status, ORDER.status].forEach(function (id) {
    var el = document.getElementById(id);
    if (!el) return;
    if (text) {
      el.classList.remove('hidden');
      el.textContent = text;
    } else {
      el.classList.add('hidden');
      el.textContent = '';
    }
  });
}

function legacyDsl(inst, ui) {
  return {
    enabled:
      inst.dealDynamicStopLossEnabled === true ||
      (inst.dealDynamicStopLossEnabled == null && ui.dealDynamicStopLossEnabled === true),
    trigger: inst.dealDynamicStopLossTrigger != null ? inst.dealDynamicStopLossTrigger : ui.dealDynamicStopLossTrigger,
    lock: inst.dealDynamicStopLossLock != null ? inst.dealDynamicStopLossLock : ui.dealDynamicStopLossLock
  };
}

export function applyDynamicTpFromConfig(inst, ui) {
  var leg = legacyDsl(inst, ui);
  var buyEnabled =
    inst.rulesDynamicStopLossEnabledBuy != null
      ? inst.rulesDynamicStopLossEnabledBuy === true
      : leg.enabled;
  var sellEnabled =
    inst.rulesDynamicStopLossEnabledSell != null
      ? inst.rulesDynamicStopLossEnabledSell === true
      : leg.enabled;
  var buyTrig =
    inst.rulesDynamicStopLossTriggerBuy != null ? inst.rulesDynamicStopLossTriggerBuy : leg.trigger;
  var buyLock = inst.rulesDynamicStopLossLockBuy != null ? inst.rulesDynamicStopLossLockBuy : leg.lock;
  var sellTrig =
    inst.rulesDynamicStopLossTriggerSell != null ? inst.rulesDynamicStopLossTriggerSell : leg.trigger;
  var sellLock = inst.rulesDynamicStopLossLockSell != null ? inst.rulesDynamicStopLossLockSell : leg.lock;
  var manualEnabled = inst.dealDynamicStopLossEnabled != null ? inst.dealDynamicStopLossEnabled === true : leg.enabled;
  var manualTrig = inst.dealDynamicStopLossTrigger != null ? inst.dealDynamicStopLossTrigger : leg.trigger;
  var manualLock = inst.dealDynamicStopLossLock != null ? inst.dealDynamicStopLossLock : leg.lock;

  writeScopeValues(RULES_BUY, buyEnabled, buyTrig != null ? String(buyTrig) : '', buyLock);
  writeScopeValues(RULES_SELL, sellEnabled, sellTrig != null ? String(sellTrig) : '', sellLock);
  writeScopeValues(MANUAL, manualEnabled, manualTrig != null ? String(manualTrig) : '', manualLock);
  writeScopeValues(ORDER, manualEnabled, manualTrig != null ? String(manualTrig) : '', manualLock);
  applyDynamicTpUiState();
}

function payloadFromScope(ui) {
  var v = readScopeValues(ui);
  var lock = lockProfitFromTriggerAndTrailGap(v.trigger, v.trailGap);
  return { enabled: v.enabled, trigger: v.trigger || null, lock: lock || null };
}

export function rulesBuyDynamicTpConfigPayload() {
  var v = payloadFromScope(RULES_BUY);
  return {
    rulesDynamicStopLossEnabledBuy: v.enabled,
    rulesDynamicStopLossTriggerBuy: v.trigger,
    rulesDynamicStopLossLockBuy: v.lock
  };
}

export function rulesSellDynamicTpConfigPayload() {
  var v = payloadFromScope(RULES_SELL);
  return {
    rulesDynamicStopLossEnabledSell: v.enabled,
    rulesDynamicStopLossTriggerSell: v.trigger,
    rulesDynamicStopLossLockSell: v.lock
  };
}

export function manualDynamicTpConfigPayload() {
  var v = payloadFromScope(MANUAL);
  return {
    dealDynamicStopLossEnabled: v.enabled,
    dealDynamicStopLossTrigger: v.trigger,
    dealDynamicStopLossLock: v.lock
  };
}

/** @deprecated use scoped payloads */
export function dynamicTpConfigPayload() {
  return Object.assign(rulesBuyDynamicTpConfigPayload(), rulesSellDynamicTpConfigPayload(), manualDynamicTpConfigPayload());
}