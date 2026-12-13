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

/** User browser IANA timezone (for read-only echoes only). */
export function userLocalTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch (_) {
    return '';
  }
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

/**
 * Read-only hint: market HH:MM shown as user's local time, e.g. "≈ 22:59 (CET)".
 * Empty when field blank or market zone equals local zone.
 */
export function formatMarketHhmmLocalEcho(hhmm, marketTz, nowMs) {
  if (!hhmm || !String(hhmm).trim() || !marketTz) return '';
  var localTz = userLocalTimezone();
  if (localTz && localTz === marketTz) return 'same as your clock';
  var t = nextInstantForMarketHhmm(hhmm, marketTz, nowMs != null ? nowMs : Date.now());
  if (t == null) return '';
  try {
    var timeStr = new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
    var tzPart = new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' }).formatToParts(new Date(t))
      .find(function (p) { return p.type === 'timeZoneName'; });
    return '≈ ' + timeStr + (tzPart ? ' (' + tzPart.value + ')' : '') + ' for you';
  } catch (_) {
    return '';
  }
}

/** Short label for schedule timezone hints, e.g. "UK (BST)". */
export function shortTimezoneLabel(timeZone) {
  try {
    var tzPart = new Intl.DateTimeFormat('en-GB', { timeZone: timeZone, timeZoneName: 'short' })
      .formatToParts(new Date())
      .find(function (p) { return p.type === 'timeZoneName'; });
    var abbr = tzPart ? tzPart.value : '';
    if (timeZone === 'Europe/London') return 'UK' + (abbr ? ' (' + abbr + ')' : ' (London)');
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
    echoEl.classList.remove('hidden');
    echoEl.setAttribute('aria-hidden', 'false');
  }
}

/** Format ISO date string as local time with timezone, e.g. "14:32:15 (CET)" or "27 Jan 14:32:15 (CET)" if not today. */
export function formatTimeWithTz(isoString) {
  if (!isoString) return '—';
  var d = new Date(isoString);
  if (isNaN(d.getTime())) return '—';
  var now = new Date();
  var isToday = d.getDate() === now.getDate() && d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear();
  var timeStr = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  var tzPart = new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' }).formatToParts(d).find(function (p) { return p.type === 'timeZoneName'; });
  var tzSuffix = tzPart ? ' (' + tzPart.value + ')' : '';
  return isToday ? timeStr + tzSuffix : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) + ' ' + timeStr + tzSuffix;
}

/** Local calendar date + time + short TZ for debug log lines, e.g. "2026-04-21, 14:32:15 (CET)". */
export function formatLogTimestamp(isoString) {
  if (!isoString) return '—';
  var d = new Date(isoString);
  if (isNaN(d.getTime())) return '—';
  var dateStr = d.toLocaleDateString(undefined, { year: 'numeric', month: '2-digit', day: '2-digit' });
  var timeStr = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  var tzPart = new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' }).formatToParts(d).find(function (p) {
    return p.type === 'timeZoneName';
  });
  var tzSuffix = tzPart ? ' (' + tzPart.value + ')' : '';
  return dateStr + ', ' + timeStr + tzSuffix;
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
