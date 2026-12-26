/** Play a short success chime (e.g. deal placed, closed with profit). */
export function playSuccessSound() {
  try {
    var ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') ctx.resume();
    var play = function (freq, start, duration) {
      var osc = ctx.createOscillator();
      var gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.frequency.value = freq;
      osc.type = 'sine';
      gain.gain.setValueAtTime(0.15, start);
      gain.gain.exponentialRampToValueAtTime(0.01, start + duration);
      osc.start(start);
      osc.stop(start + duration);
    };
    play(523.25, 0, 0.08);
    play(659.25, 0.1, 0.12);
  } catch (_) {}
}

export function formatMoney(val, currency) {
  if (val == null || isNaN(val)) return '—';
  var s = val >= 1000 || val <= -1000 ? val.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : val.toFixed(2);
  return (currency && currency !== '—') ? s + ' ' + currency : s;
}

/** Default IANA zone for rules schedule / forced close (matches server + IG dealing day). */
export const RULES_SCHEDULE_TIMEZONE = 'Europe/London';

/** IANA zone for all user-visible clocks and echoes (CET/CEST). */
export const UI_DISPLAY_TIMEZONE = 'Europe/Stockholm';

/** Header / UI label for server engineStatus (IG login vs live price stream). */
export function formatEngineStatusLabel(status) {
  switch (status) {
    case 'running':
      return 'Live prices';
    case 'connected':
      return 'Logged in';
    case 'connecting':
      return 'Connecting';
    case 'stopped':
      return 'Logged out';
    case 'disconnected':
      return 'Offline';
    case 'ready':
    default:
      return 'Not logged in';
  }
}

/** Tooltip for header status line — internal status names are not shown. */
export function formatEngineStatusTooltip(status) {
  switch (status) {
    case 'running':
      return 'IG session active and live bid/offer stream is running (probes and rules use live prices).';
    case 'connected':
      return 'IG session active — no live stream yet. Open Trade or start probing to stream prices.';
    case 'connecting':
      return 'Logging in to IG…';
    case 'stopped':
      return 'Logged out from IG.';
    case 'disconnected':
      return 'Lost connection to the TiddeliTrade server.';
    case 'ready':
    default:
      return 'Not logged in to IG — connect from Home.';
  }
}

/** IG Lightstreamer marketDelay flag → readable label. */
export function formatMarketDelayLabel(marketDelay) {
  if (marketDelay === '0') return 'Live';
  if (marketDelay === '1') return 'Delayed';
  return marketDelay ? String(marketDelay) : '—';
}

/** Trade overview + Now panel — market state, delay, session close time. */
export function syncTradeOverviewMarketMeta(state) {
  if (!state) return;
  var marketState = state.currentMarketState != null ? state.currentMarketState : '—';
  var delayLabel = formatMarketDelayLabel(state.currentMarketDelay);
  var overviewVal = document.getElementById('tradeOverviewMarketValue');
  var overviewDet = document.getElementById('tradeOverviewMarketDetail');
  if (overviewVal) {
    overviewVal.textContent = marketState;
    var tradeable = marketState === 'TRADEABLE';
    overviewVal.className =
      'trade-session-status-value font-mono text-sm ' +
      (tradeable ? 'trade-session-status-value--running' : 'trade-session-status-value--stopped');
  }
  if (overviewDet) {
    var parts = [];
    if (delayLabel && delayLabel !== '—') parts.push('Prices: ' + delayLabel);
    if (state.defaultCloseAt) {
      var d = new Date(state.defaultCloseAt);
      if (!isNaN(d.getTime())) parts.push('Closes ' + formatTimeWithTz(state.defaultCloseAt));
    } else if (state.is24_7Market) parts.push('24/7 market');
    overviewDet.textContent = parts.length ? parts.join(' · ') : '—';
  }
}

/** Minutes since midnight for a timestamp in an IANA timezone (HH:MM schedule fields). */
export function minutesInTimezone(ts, timeZone) {
  try {
    var parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).formatToParts(new Date(ts));
    var h = parseInt(parts.find(function (p) { return p.type === 'hour'; }).value, 10);
    var min = parseInt(parts.find(function (p) { return p.type === 'minute'; }).value, 10);
    return h * 60 + min;
  } catch (_) {
    return new Date(ts).getHours() * 60 + new Date(ts).getMinutes();
  }
}

/** YYYY-MM-DD calendar day in an IANA timezone. */
export function dateKeyInTimezone(ts, timeZone) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date(ts));
  } catch (_) {
    var d = new Date(ts);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
}

/** HH:MM in a timezone for an ISO instant or ms (for IG default session close → forced-close field). */
export function formatHhMmInTimezone(msOrIso, timeZone) {
  var ts = typeof msOrIso === 'number' ? msOrIso : Date.parse(msOrIso);
  if (isNaN(ts)) return null;
  try {
    var parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).formatToParts(new Date(ts));
    var hh = parts.find(function (p) { return p.type === 'hour'; }).value;
    var mm = parts.find(function (p) { return p.type === 'minute'; }).value;
    return hh + ':' + mm;
  } catch (_) {
    return null;
  }
}

/** User-facing display timezone (fixed CET/CEST for consistent UI labelling). */
export function userDisplayTimezone() {
  return UI_DISPLAY_TIMEZONE;
}

/** @deprecated Use userDisplayTimezone — kept for callers that compared browser zone to market. */
export function userLocalTimezone() {
  return userDisplayTimezone();
}

function parseHhMmToMinutes(hhmm) {
  if (!hhmm || !String(hhmm).trim()) return null;
  var parts = String(hhmm).trim().split(':');
  if (parts.length < 2) return null;
  var h = parseInt(parts[0], 10);
  var min = parseInt(parts[1], 10);
  if (isNaN(h) || isNaN(min) || h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

/** Next wall-clock hit of HH:MM in marketTz on or after nowMs. */
export function nextInstantForMarketHhmm(hhmm, marketTz, nowMs) {
  var targetMin = parseHhMmToMinutes(hhmm);
  if (targetMin == null || !marketTz) return null;
  nowMs = typeof nowMs === 'number' ? nowMs : Date.now();
  var nowMin = minutesInTimezone(nowMs, marketTz);
  var scanStart = nowMs;
  if (nowMin >= targetMin) scanStart += 86400000;
  var end = scanStart + 48 * 3600000;
  for (var t = scanStart; t <= end; t += 60000) {
    if (minutesInTimezone(t, marketTz) === targetMin) return t;
  }
  return null;
}

/** Short label for UI_DISPLAY_TIMEZONE, e.g. "CET" / "CEST". */
export function shortDisplayTimezoneLabel() {
  return shortTimezoneLabel(UI_DISPLAY_TIMEZONE);
}

/**
 * Read-only hint: market HH:MM as Central European time, e.g. "≈ 22:59 (CET)".
 * Empty when the field is blank.
 */
export function formatMarketHhmmLocalEcho(hhmm, marketTz, nowMs) {
  if (!hhmm || !String(hhmm).trim() || !marketTz) return '';
  var displayTz = UI_DISPLAY_TIMEZONE;
  var tzLabel = shortDisplayTimezoneLabel();
  if (marketTz === displayTz) {
    return String(hhmm).trim() + ' (' + tzLabel + ')';
  }
  var t = nextInstantForMarketHhmm(hhmm, marketTz, nowMs != null ? nowMs : Date.now());
  if (t == null) return '';
  var converted = formatHhMmInTimezone(t, displayTz);
  if (!converted) return '';
  return '≈ ' + converted + ' (' + tzLabel + ')';
}

/** Short label for schedule timezone hints, e.g. "UK (BST)". */
export function shortTimezoneLabel(timeZone) {
  try {
    var tzPart = new Intl.DateTimeFormat('en-GB', { timeZone: timeZone, timeZoneName: 'short' })
      .formatToParts(new Date())
      .find(function (p) { return p.type === 'timeZoneName'; });
    var abbr = tzPart ? tzPart.value : '';
    if (timeZone === 'Europe/London') return 'UK' + (abbr ? ' (' + abbr + ')' : ' (London)');
    if (timeZone === 'Europe/Stockholm' || timeZone === 'Europe/Berlin') {
      return abbr || 'CET';
    }
    return abbr || timeZone;
  } catch (_) {
    return timeZone;
  }
}

/** Longer market clock label for banners. */
export function marketClockLabel(timeZone) {
  if (!timeZone) return '—';
  if (timeZone === 'Europe/London') return 'IG dealing · ' + shortTimezoneLabel(timeZone);
  return 'Market · ' + shortTimezoneLabel(timeZone);
}

/** Update read-only local-time echoes next to market-clock time inputs. */
export function updateMarketTimeFieldEchoes(fieldSpecs, marketTz, nowMs) {
  if (!fieldSpecs || !marketTz) return;
  nowMs = nowMs != null ? nowMs : Date.now();
  for (var i = 0; i < fieldSpecs.length; i++) {
    var spec = fieldSpecs[i];
    var input = document.getElementById(spec.inputId);
    var echoEl = document.getElementById(spec.echoId);
    if (!echoEl) continue;
    var val = input && input.value ? input.value : '';
    var echo = formatMarketHhmmLocalEcho(val, marketTz, nowMs);
    if (!echo) {
      echoEl.textContent = '';
      echoEl.classList.add('hidden');
      echoEl.setAttribute('aria-hidden', 'true');
      continue;
    }
    echoEl.textContent = echo;
    echoEl.title = 'Central European Time (' + shortDisplayTimezoneLabel() + ')';
    echoEl.classList.remove('hidden');
    echoEl.setAttribute('aria-hidden', 'false');
  }
}

/** Format ISO instant in UI_DISPLAY_TIMEZONE, e.g. "14:32:15 (CET)" or "27 Jan 14:32:15 (CEST)". */
export function formatTimeWithTz(isoString) {
  if (!isoString) return '—';
  var d = new Date(isoString);
  if (isNaN(d.getTime())) return '—';
  var tz = UI_DISPLAY_TIMEZONE;
  var todayKey = dateKeyInTimezone(Date.now(), tz);
  var dayKey = dateKeyInTimezone(d.getTime(), tz);
  var isToday = dayKey === todayKey;
  var timeStr = d.toLocaleTimeString('en-GB', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  });
  var tzSuffix = ' (' + shortDisplayTimezoneLabel() + ')';
  if (isToday) return timeStr + tzSuffix;
  var dateStr = d.toLocaleDateString('en-GB', { timeZone: tz, day: 'numeric', month: 'short' });
  return dateStr + ' ' + timeStr + tzSuffix;
}

/** Calendar date + time in UI_DISPLAY_TIMEZONE for log lines, e.g. "2026-04-21, 14:32:15 (CET)". */
export function formatLogTimestamp(isoString) {
  if (!isoString) return '—';
  var d = new Date(isoString);
  if (isNaN(d.getTime())) return '—';
  var tz = UI_DISPLAY_TIMEZONE;
  var dateStr = d.toLocaleDateString('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  var timeStr = d.toLocaleTimeString('en-GB', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  });
  return dateStr + ', ' + timeStr + ' (' + shortDisplayTimezoneLabel() + ')';
}

/** Hide the initial startup overlay once Home is ready. */
export function hideAppBootOverlay() {
  var el = document.getElementById('appBootOverlay');
  if (!el || el.classList.contains('app-boot-overlay--hidden')) return;
  el.classList.add('app-boot-overlay--hidden');
  el.setAttribute('aria-busy', 'false');
}

/** In-app confirm dialog (replaces browser confirm). Returns a promise resolving to true/false. */
export function initAppConfirmModal() {
  var modal = document.getElementById('appConfirmModal');
  var titleEl = document.getElementById('appConfirmTitle');
  var messageEl = document.getElementById('appConfirmMessage');
  var okBtn = document.getElementById('appConfirmOk');
  var cancelBtn = document.getElementById('appConfirmCancel');
  var pending = null;

  function hide() {
    if (modal) {
      modal.classList.add('hidden');
      modal.setAttribute('aria-hidden', 'true');
    }
    pending = null;
  }

  function showConfirm(options) {
    options = options || {};
    if (!modal || !titleEl || !messageEl || !okBtn || !cancelBtn) {
      return Promise.resolve(false);
    }
    titleEl.textContent = options.title || 'Confirm';
    messageEl.textContent = options.message || '';
    okBtn.textContent = options.okLabel || 'OK';
    cancelBtn.textContent = options.cancelLabel || 'Cancel';
    modal.classList.remove('hidden');
    modal.setAttribute('aria-hidden', 'false');
    return new Promise(function (resolve) {
      pending = resolve;
    });
  }

  function finish(result) {
    if (pending) pending(result);
    hide();
  }

  if (okBtn) okBtn.addEventListener('click', function () { finish(true); });
  if (cancelBtn) cancelBtn.addEventListener('click', function () { finish(false); });
  if (modal) {
    modal.addEventListener('click', function (e) {
      if (e.target === modal) finish(false);
    });
  }

  return { showConfirm: showConfirm };
}
