/**
 * Probe lookback periods — shared by Probes panel, trade profiles, and server config.
 * Live rules read ui.probes*Period; profiles store strategy.probe*Minutes.
 */

/** Read short/medium/long from probe inputs (long returned in minutes). */
export function readProbePeriodsMinutesFromDom() {
  var shortInput = document.getElementById('probeShortPeriod');
  var mediumInput = document.getElementById('probeMediumPeriod');
  var longInput = document.getElementById('probeLongPeriod');
  var short = parseInt(shortInput && shortInput.value, 10);
  var medium = parseInt(mediumInput && mediumInput.value, 10);
  var longHours = parseInt(longInput && longInput.value, 10);
  return normalizeProbePeriodsMinutes(
    isNaN(short) || short < 1 ? 5 : short,
    isNaN(medium) || medium < 1 ? 60 : medium,
    (isNaN(longHours) || longHours < 1 ? 24 : Math.min(longHours, 720)) * 60
  );
}

/** Clamp and enforce long > medium (matches Probes panel). */
export function normalizeProbePeriodsMinutes(shortMin, mediumMin, longMin) {
  var short = Math.min(Math.max(shortMin, 1), 1440);
  var medium = Math.min(Math.max(mediumMin, 1), 10080);
  var longM = Math.min(Math.max(longMin, 1), 720 * 60);
  if (longM <= medium) longM = Math.min(medium * 24, 720 * 60);
  return { short: short, medium: medium, long: longM };
}

/** Set probe inputs from minutes (long field is hours). */
export function applyProbePeriodsMinutesToDom(periods) {
  if (!periods) return;
  var p = normalizeProbePeriodsMinutes(
    periods.short != null ? periods.short : 5,
    periods.medium != null ? periods.medium : 60,
    periods.long != null ? periods.long : 24 * 60
  );
  var shortInput = document.getElementById('probeShortPeriod');
  var mediumInput = document.getElementById('probeMediumPeriod');
  var longInput = document.getElementById('probeLongPeriod');
  if (shortInput) shortInput.value = String(p.short);
  if (mediumInput) mediumInput.value = String(p.medium);
  if (longInput) {
    var longHours = Math.max(1, Math.min(720, Math.round(p.long / 60)));
    var medHours = p.medium / 60;
    if (longHours <= medHours) longHours = Math.min(Math.ceil(medHours) * 24, 720);
    longInput.value = String(longHours);
  }
}

/** Extract probe minutes from a saved profile strategy object. */
export function probePeriodsFromStrategy(strategy) {
  if (!strategy) return null;
  if (
    strategy.probeShortMinutes == null &&
    strategy.probeMediumMinutes == null &&
    strategy.probeLongMinutes == null
  ) {
    return null;
  }
  return normalizeProbePeriodsMinutes(
    strategy.probeShortMinutes != null ? strategy.probeShortMinutes : 5,
    strategy.probeMediumMinutes != null ? strategy.probeMediumMinutes : 60,
    strategy.probeLongMinutes != null ? strategy.probeLongMinutes : 24 * 60
  );
}

/**
 * Push probe periods to server config (live rules engine uses ui.probes*Period).
 * @returns {Promise<object>}
 */
export function persistProbePeriodsToServer(periods) {
  var p = normalizeProbePeriodsMinutes(
    periods.short != null ? periods.short : 5,
    periods.medium != null ? periods.medium : 60,
    periods.long != null ? periods.long : 24 * 60
  );
  return fetch('/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ui: {
        probesShortPeriod: p.short,
        probesMediumPeriod: p.medium,
        probesLongPeriod: p.long
      }
    })
  })
    .then(function (r) {
      return r.json();
    })
    .then(function (cfg) {
      if (typeof window !== 'undefined' && window.dispatchEvent) {
        window.dispatchEvent(
          new CustomEvent('tiddeli:probe-periods-changed', { detail: p })
        );
      }
      return cfg;
    })
    .catch(function () {
      return {};
    });
}

/** Apply saved strategy probes to DOM and server so live matches profile/backtest. */
export function syncLiveProbePeriodsFromStrategy(strategy) {
  var periods = probePeriodsFromStrategy(strategy);
  if (!periods) return Promise.resolve();
  applyProbePeriodsMinutesToDom(periods);
  return persistProbePeriodsToServer(periods);
}