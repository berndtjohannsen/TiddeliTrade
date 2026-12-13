/**
 * Probes – price statistics at configurable short/medium/long periods.
 * In-market samples only (TRADEABLE live, IG dealing schedule for backfill/backtest).
 */
import {
  analyzeProbeCoverage,
  formatProbeLookbackStatus,
  isProbeEligibleSample,
  probeFilterOptsFromState
} from './probeSamples.js';
import {
  drawLiveProbeChart,
  drawChartCrosshair,
  prepareChartCanvas,
  nearestSampleIndex
} from './priceChartCore.js';
import { formatTimeWithTz } from './utils.js';

const MAX_SAMPLES = 100000;
const SAMPLE_INTERVAL_MS = 1000;
var lastSampleTs = 0;

export function initProbes(socket, state, log) {
  state.priceHistory = state.priceHistory || [];
  var shortInput = document.getElementById('probeShortPeriod');
  var mediumInput = document.getElementById('probeMediumPeriod');
  var longInput = document.getElementById('probeLongPeriod');
  var periodInputsWrap = document.getElementById('probesPeriodInputs');
  var sessionStopBtn = null;
  var longStatusEl = document.getElementById('probeLongStatus');
  var mediumStatusEl = document.getElementById('probeMediumStatus');
  var shortStatusEl = document.getElementById('probeShortStatus');
  var STOP_PROBE_TOOLTIP_DEFAULT = 'Stop price stream and probes';
  var STOP_PROBE_TOOLTIP_LOCKED = 'Stop rules trading first — probing cannot be stopped while rules are active';
  var shortTrend = document.getElementById('probeShortTrend');
  var shortMin = document.getElementById('probeShortMin');
  var shortMax = document.getElementById('probeShortMax');
  var shortAvg = document.getElementById('probeShortAvg');
  var shortRange = document.getElementById('probeShortRange');
  var shortStdDev = document.getElementById('probeShortStdDev');
  var shortSpread = document.getElementById('probeShortSpread');
  var shortPeriodStartBuy = document.getElementById('probeShortPeriodStartBuy');
  var shortPeriodStartSell = document.getElementById('probeShortPeriodStartSell');
  var shortSamples = document.getElementById('probeShortSamples');
  var mediumTrend = document.getElementById('probeMediumTrend');
  var mediumMin = document.getElementById('probeMediumMin');
  var mediumMax = document.getElementById('probeMediumMax');
  var mediumAvg = document.getElementById('probeMediumAvg');
  var mediumRange = document.getElementById('probeMediumRange');
  var mediumStdDev = document.getElementById('probeMediumStdDev');
  var mediumSpread = document.getElementById('probeMediumSpread');
  var mediumPeriodStartBuy = document.getElementById('probeMediumPeriodStartBuy');
  var mediumPeriodStartSell = document.getElementById('probeMediumPeriodStartSell');
  var mediumSamples = document.getElementById('probeMediumSamples');
  var longTrend = document.getElementById('probeLongTrend');
  var longMin = document.getElementById('probeLongMin');
  var longMax = document.getElementById('probeLongMax');
  var longAvg = document.getElementById('probeLongAvg');
  var longRange = document.getElementById('probeLongRange');
  var longStdDev = document.getElementById('probeLongStdDev');
  var longSpread = document.getElementById('probeLongSpread');
  var longPeriodStartBuy = document.getElementById('probeLongPeriodStartBuy');
  var longPeriodStartSell = document.getElementById('probeLongPeriodStartSell');
  var longSamples = document.getElementById('probeLongSamples');

  function getPeriods() {
    var short = parseInt(shortInput && shortInput.value, 10);
    var medium = parseInt(mediumInput && mediumInput.value, 10);
    var long = parseInt(longInput && longInput.value, 10);
    var shortMin = isNaN(short) || short < 1 ? 5 : Math.min(short, 1440);
    var mediumMin = isNaN(medium) || medium < 1 ? 60 : Math.min(Math.max(medium, 1), 10080);
    var longMin = (isNaN(long) || long < 1 ? 24 : Math.min(long, 720)) * 60;
    if (longMin <= mediumMin) longMin = Math.min(mediumMin * 24, 720 * 60);
    return { short: shortMin, medium: mediumMin, long: longMin };
  }

  function computeStats(samples) {
    if (!samples || samples.length === 0) {
      return { min: null, max: null, range: null, avg: null, stdDev: null, avgSpread: null, count: 0 };
    }
    var min = samples[0].mid;
    var max = samples[0].mid;
    var sum = 0;
    var spreadSum = 0;
    for (var i = 0; i < samples.length; i++) {
      var m = samples[i].mid;
      if (m < min) min = m;
      if (m > max) max = m;
      sum += m;
      spreadSum += samples[i].spread || 0;
    }
    var avg = sum / samples.length;
    var sqDiffSum = 0;
    for (var j = 0; j < samples.length; j++) {
      var d = samples[j].mid - avg;
      sqDiffSum += d * d;
    }
    var stdDev = samples.length > 1 ? Math.sqrt(sqDiffSum / (samples.length - 1)) : 0;
    return {
      min: min,
      max: max,
      range: max - min,
      avg: avg,
      stdDev: stdDev,
      avgSpread: spreadSum / samples.length,
      count: samples.length
    };
  }

  /** Bid/offer at the oldest eligible sample in the probe window. */
  function computePeriodStart(samples) {
    if (!samples || samples.length === 0) {
      return { periodStartBuy: null, periodStartSell: null };
    }
    var first = samples[0];
    var spread = first.spread || 0;
    return {
      periodStartBuy: first.mid + spread / 2,
      periodStartSell: first.mid - spread / 2
    };
  }

  function formatVal(v) {
    if (v == null || (typeof v === 'number' && isNaN(v))) return '—';
    return typeof v === 'number' ? v.toFixed(2) : String(v);
  }

  var FLAT_THRESHOLD_PCT = 0.005;
  var lastShortTrend = { dir: 'flat', pct: null, text: '—' };
  var lastMediumTrend = { dir: 'flat', pct: null, text: '—' };
  var lastLongTrend = { dir: 'flat', pct: null, text: '—' };
  function computeTrend(samples) {
    if (!samples || samples.length < 2) return null;
    var first = samples[0].mid;
    var last = samples[samples.length - 1].mid;
    if (first <= 0 || isNaN(first) || isNaN(last)) return null;
    var pct = ((last - first) / first) * 100;
    var dir = Math.abs(pct) < FLAT_THRESHOLD_PCT ? 'flat' : (pct > 0 ? 'up' : 'down');
    var arrow = dir === 'up' ? '↑' : dir === 'down' ? '↓' : '→';
    var sign = pct > 0 ? '+' : '';
    var text = arrow + ' ' + sign + pct.toFixed(2) + '%';
    return { dir: dir, pct: pct, text: text };
  }

  function setTrend(el, trend, lastValid) {
    if (!el) return;
    var t = trend || lastValid;
    el.textContent = t.text;
    el.className = 'font-mono text-xs';
    if (t.dir === 'up') el.classList.add('text-emerald-500');
    else if (t.dir === 'down') el.classList.add('text-red-500');
    else el.classList.add('text-slate-500');
  }

  var streamCanvas = document.getElementById('probeStreamCanvas');
  var streamCanvasOverlay = document.getElementById('probeStreamCanvasOverlay');
  var streamCanvasWrap = document.getElementById('probeStreamCanvasWrap');
  var streamMeta = document.getElementById('probeStreamMeta');
  var streamHoverBar = document.getElementById('probeStreamHoverBar');
  var streamHint = document.getElementById('probeStreamDiagramHint');
  var overviewProbesDetail = document.getElementById('tradeOverviewProbesDetail');
  var streamChartState = {
    layout: null,
    samples: [],
    probeSeries: null,
    probeMs: null,
    hoverIdx: null
  };
  var streamResizeObserver = null;
  var MAX_CHART_TRADE_MARKERS = 200;

  /** Map transaction log row to a chart marker. */
  function chartMarkerFromTransaction(tx) {
    if (!tx) return null;
    var isOpen = tx.type === 'open';
    var tsRaw = isOpen ? (tx.openedAt || tx.timestamp) : (tx.timestamp || tx.openedAt);
    if (!tsRaw) return null;
    var ts = Date.parse(tsRaw);
    if (isNaN(ts)) return null;
    // Late "open" log rows can carry a write-time stamp — avoid pushing the axis into the future.
    var nowMs = Date.now();
    if (ts > nowMs + 120000) ts = nowMs;
    var price = isOpen ? tx.entry : tx.exit;
    if (price == null || isNaN(Number(price))) return null;
    return {
      ts: ts,
      price: Number(price),
      kind: isOpen ? 'open' : 'close',
      direction: tx.direction,
      epic: tx.epic,
      dealId: tx.dealId
    };
  }

  /** Open marker from IG position (covers reconnect before deals-log open row). */
  function chartMarkerFromPosition(pos) {
    if (!pos || !pos.dealId) return null;
    var epic = (state.savedEpic || state.currentEpic || '').trim();
    if (epic && pos.epic && pos.epic !== epic) return null;
    var ts = Date.parse(pos.createdAt || '');
    if (isNaN(ts)) ts = Date.now();
    var entry = pos.level != null ? Number(pos.level) : NaN;
    if (isNaN(entry)) return null;
    return {
      ts: ts,
      price: entry,
      kind: 'open',
      direction: pos.direction,
      epic: pos.epic,
      dealId: pos.dealId
    };
  }

  function syncOpenMarkersFromPositions(positions) {
    if (!positions || !positions.length) return;
    for (var pi = 0; pi < positions.length; pi++) {
      var pm = chartMarkerFromPosition(positions[pi]);
      if (pm) addChartTradeMarker(pm);
    }
  }

  function markersForCurrentEpic() {
    var epic = (state.savedEpic || state.currentEpic || '').trim();
    return (state.liveChartTradeMarkers || []).filter(function (m) {
      return !m.epic || !epic || m.epic === epic;
    });
  }

  function addChartTradeMarker(marker) {
    if (!marker || marker.ts == null || marker.price == null) return;
    var epic = (marker.epic || '').trim();
    var cur = (state.savedEpic || state.currentEpic || '').trim();
    if (epic && cur && epic !== cur) return;
    if (!state.liveChartTradeMarkers) state.liveChartTradeMarkers = [];
    if (marker.dealId) {
      for (var i = 0; i < state.liveChartTradeMarkers.length; i++) {
        var prev = state.liveChartTradeMarkers[i];
        if (prev.dealId === marker.dealId && prev.kind === marker.kind) return;
      }
    }
    state.liveChartTradeMarkers.push(marker);
    if (state.liveChartTradeMarkers.length > MAX_CHART_TRADE_MARKERS) {
      state.liveChartTradeMarkers = state.liveChartTradeMarkers.slice(-MAX_CHART_TRADE_MARKERS);
    }
    render();
  }

  function loadChartMarkersFromTransactions() {
    fetch('/api/transactions')
      .then(function (r) { return r.json(); })
      .then(function (list) {
        if (!Array.isArray(list)) return;
        var epic = (state.savedEpic || state.currentEpic || '').trim();
        var seen = Object.create(null);
        var markers = [];
        for (var i = 0; i < list.length; i++) {
          var m = chartMarkerFromTransaction(list[i]);
          if (!m) continue;
          if (epic && m.epic && m.epic !== epic) continue;
          var key = (m.dealId || '') + ':' + m.kind + ':' + m.ts;
          if (seen[key]) continue;
          seen[key] = true;
          markers.push(m);
        }
        state.liveChartTradeMarkers = markers.slice(-MAX_CHART_TRADE_MARKERS);
        render();
      })
      .catch(function () { /* ignore */ });
  }

  function streamWrapSize() {
    if (!streamCanvasWrap) return { w: 0, h: 0 };
    var rect = streamCanvasWrap.getBoundingClientRect();
    return { w: Math.max(0, Math.floor(rect.width)), h: Math.max(0, Math.floor(rect.height)) };
  }

  /** Last server seed merged — chart fallback when priceHistory lags probe stats after reconnect. */
  var chartSeedCache = [];

  var chartRepaintScheduled = false;
  var streamWallClockTimer = null;
  /** Keep the Now line and probe bands aligned with wall clock between IG ticks. */
  function startStreamWallClockRepaint() {
    if (streamWallClockTimer) return;
    streamWallClockTimer = setInterval(function () {
      if (document.hidden || !streamCanvas) return;
      if (!streamChartState.samples || streamChartState.samples.length < 2) return;
      scheduleChartRepaint();
    }, 1000);
  }

  /** Repaint after layout (panel shown, reconnect) — avoids 0×0 canvas when Trade was hidden. */
  function scheduleChartRepaint() {
    if (chartRepaintScheduled) return;
    chartRepaintScheduled = true;
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        chartRepaintScheduled = false;
        render();
      });
    });
  }

  function activeProbeEpic() {
    return (state.savedEpic || state.currentEpic || '').trim();
  }

  function probePayloadEpicMatches(payloadEpic) {
    if (!payloadEpic) return true;
    var active = activeProbeEpic();
    return !active || payloadEpic === active;
  }

  /** Chart line samples (probe panels may use server stats while history catches up). */
  function selectChartLongSamples(history, now, longMs, filterOpts) {
    function inLongWindow(s) {
      return s && s.ts >= now - longMs && s.ts <= now;
    }
    var strict = history.filter(function (s) {
      return inLongWindow(s) && isProbeEligibleSample(s, filterOpts);
    });
    if (strict.length >= 2) return strict;
    var relaxed = history.filter(function (s) {
      return inLongWindow(s) && s.mid != null && !isNaN(Number(s.mid));
    });
    if (relaxed.length >= 2) return relaxed;
    if (chartSeedCache.length >= 2) {
      var fromSeed = chartSeedCache.filter(function (s) {
        return inLongWindow(s) && s.mid != null && !isNaN(Number(s.mid));
      });
      if (fromSeed.length >= 2) return fromSeed;
    }
    return strict;
  }

  function formatProbePeriodMinutes(minutes) {
    if (minutes >= 1440 && minutes % 1440 === 0) return minutes / 1440 + 'd';
    if (minutes >= 60 && minutes % 60 === 0) return minutes / 60 + 'h';
    return minutes + 'm';
  }

  function probeMsFromPeriods(p) {
    return {
      short: p.short * 60 * 1000,
      medium: p.medium * 60 * 1000,
      long: p.long * 60 * 1000,
      shortMin: p.short,
      mediumMin: p.medium,
      longMin: p.long
    };
  }

  function updateStreamHoverBar(idx) {
    if (!streamHoverBar) return;
    var samples = streamChartState.samples;
    var probeMs = streamChartState.probeMs;
    var series = streamChartState.probeSeries;
    if (idx == null || idx < 0 || !samples || !samples[idx]) {
      streamHoverBar.classList.add('hidden');
      streamHoverBar.textContent = '';
      return;
    }
    var s = samples[idx];
    var parts = [formatTimeWithTz(new Date(s.ts).toISOString()), 'Mid ' + Number(s.mid).toFixed(2)];
    if (s.bid != null && s.offer != null) {
      parts.push('Buy ' + Number(s.offer).toFixed(2));
      parts.push('Sell ' + Number(s.bid).toFixed(2));
    }
    if (series && probeMs) {
      if (series.short[idx] != null) parts.push('S(' + probeMs.shortMin + 'm) ' + series.short[idx].toFixed(2));
      if (series.medium[idx] != null) parts.push('M(' + probeMs.mediumMin + 'm) ' + series.medium[idx].toFixed(2));
      if (series.long[idx] != null) parts.push('L(' + formatProbePeriodMinutes(probeMs.longMin) + ') ' + series.long[idx].toFixed(2));
    }
    streamHoverBar.textContent = parts.join('  ·  ');
    streamHoverBar.classList.remove('hidden');
  }

  function clearStreamCrosshair() {
    if (!streamCanvasOverlay || !streamCanvasWrap) return;
    var size = streamWrapSize();
    if (size.w > 0 && size.h > 0) prepareChartCanvas(streamCanvasOverlay, size.w, size.h, false);
  }

  function onStreamChartMouseMove(e) {
    var layout = streamChartState.layout;
    var samples = streamChartState.samples;
    if (!layout || !samples.length || !streamCanvasOverlay) return;
    var rect = streamCanvasOverlay.getBoundingClientRect();
    var x = e.clientX - rect.left;
    var y = e.clientY - rect.top;
    var plotRight = layout.padL + layout.plotW;
    var plotBottom = layout.padT + layout.plotH;
    if (x < layout.padL || x > plotRight || y < layout.padT || y > plotBottom) {
      if (streamChartState.hoverIdx != null) {
        streamChartState.hoverIdx = null;
        updateStreamHoverBar(null);
        clearStreamCrosshair();
      }
      return;
    }
    var ts = layout.t0 + ((x - layout.padL) / layout.plotW) * layout.tSpan;
    var idx = nearestSampleIndex(samples, ts);
    if (streamChartState.hoverIdx === idx) return;
    streamChartState.hoverIdx = idx;
    updateStreamHoverBar(idx);
    drawChartCrosshair(streamCanvasOverlay, layout, samples[idx]);
  }

  function onStreamChartMouseLeave() {
    streamChartState.hoverIdx = null;
    updateStreamHoverBar(null);
    clearStreamCrosshair();
  }

  function paintStreamChart(p, longSamp, shortStats, mediumStats, longStats, shortT, mediumT, longT) {
    if (!streamCanvas || !streamCanvasWrap) return;
    var now = Date.now();
    var probeMs = probeMsFromPeriods(p);
    var bid = state.currentBid;
    var offer = state.currentOffer;
    var statusText = 'Waiting for chart data — see Overview for stream status.';

    if (streamMeta) {
      var bidStr = bid != null && !isNaN(bid) ? formatVal(bid) : '—';
      var offerStr = offer != null && !isNaN(offer) ? formatVal(offer) : '—';
      var tradeLegend =
        ' &nbsp;|&nbsp; <span class="text-emerald-500" title="Deal opened (BUY)">▲</span>/<span class="text-red-500" title="Deal opened (SELL)">▼</span> open' +
        ' &nbsp; <span class="text-amber-400" title="Deal closed">◆</span> close';
      streamMeta.innerHTML =
        '<span class="text-slate-500">Buy / Sell</span> ' + offerStr + ' / ' + bidStr + tradeLegend;
    }

    var size = streamWrapSize();
    var result = drawLiveProbeChart(streamCanvas, {
      width: size.w,
      height: size.h,
      samples: longSamp,
      probeMs: probeMs,
      refTs: now,
      probeStats: { short: shortStats, medium: mediumStats, long: longStats },
      statusText: statusText,
      tradeMarkers: markersForCurrentEpic()
    });
    streamChartState.layout = result.layout;
    streamChartState.samples = result.samples;
    streamChartState.probeSeries = result.probeSeries;
    streamChartState.probeMs = probeMs;
    if (streamChartState.hoverIdx != null) {
      var hi = streamChartState.hoverIdx;
      if (hi >= result.samples.length) {
        streamChartState.hoverIdx = null;
        updateStreamHoverBar(null);
        clearStreamCrosshair();
      } else {
        updateStreamHoverBar(hi);
        drawChartCrosshair(streamCanvasOverlay, result.layout, result.samples[hi]);
      }
    }
  }

  function updateStreamDiagram(p, shortSamp, mediumSamp, longSamp, shortStats, mediumStats, longStats, shortT, mediumT, longT) {
    paintStreamChart(p, longSamp, shortStats, mediumStats, longStats, shortT, mediumT, longT);
    if (streamHint) {
      var hasData = longSamp.length >= 2;
      streamHint.classList.toggle('hidden', hasData);
    }
  }

  if (streamCanvasOverlay) {
    streamCanvasOverlay.addEventListener('mousemove', onStreamChartMouseMove);
    streamCanvasOverlay.addEventListener('mouseleave', onStreamChartMouseLeave);
  }
  if (streamCanvasWrap && typeof ResizeObserver !== 'undefined') {
    streamResizeObserver = new ResizeObserver(function () {
      scheduleChartRepaint();
    });
    streamResizeObserver.observe(streamCanvasWrap);
  }

  function setProbeLookbackStatusEl(el, row) {
    if (!el) return;
    var st = formatProbeLookbackStatus(row);
    el.textContent = st.text;
    el.title = st.title || '';
    el.className = 'text-[10px] leading-snug font-mono mb-1 min-h-[1.25rem] ' +
      (st.warn ? 'text-amber-400' : 'text-emerald-500/90');
  }

  function setSampleCountEl(el, row) {
    if (!el || !row) return;
    el.textContent = String(row.count != null ? row.count : 0);
    el.classList.toggle('text-amber-400', row.lowCoverage);
    el.classList.toggle('text-slate-500', !row.lowCoverage);
    var tip = row.fromServer
      ? 'In-market samples on server stream buffer (matches rules engine)'
      : 'In-market samples in lookback (excludes closed/out-of-hours ticks)';
    if (row.expectedCount > 0) {
      tip += '. Expected ~' + row.expectedCount + ' at 1 Hz during open hours';
      if (row.coveragePct != null) tip += ' (' + row.coveragePct + '% coverage)';
    }
    if (row.lowCoverage) tip += '. Sparse — probe stats may be unreliable.';
    el.title = tip;
  }

  /** Server stats after reconnect (or live_probe_stats); chart still uses merged priceHistory. */
  function shouldUseServerProbes() {
    return !!(state.serverProbeSnapshot && state.serverProbeSnapshot.probes);
  }

  function trendFromServerProbe(p) {
    if (!p || p.trendDir == null) return null;
    var dir = p.trendDir;
    var pct = p.trendPct != null ? p.trendPct : 0;
    var arrow = dir === 'up' ? '↑' : dir === 'down' ? '↓' : '→';
    var sign = pct > 0 ? '+' : '';
    return { dir: dir, pct: pct, text: arrow + ' ' + sign + Number(pct).toFixed(2) + '%' };
  }

  /** Overview + panel lookback lines (Short / Medium / Long). */
  function updateTradeOverviewProbes(coverageByProbe) {
    if (!overviewProbesDetail) return;
    var order = [
      { key: 'long', label: 'Long', color: 'rgb(167 139 250 / 0.95)' },
      { key: 'medium', label: 'Medium', color: 'rgb(245 158 11 / 0.95)' },
      { key: 'short', label: 'Short', color: 'rgb(34 211 238 / 0.95)' }
    ];
    var lines = [];
    for (var oi = 0; oi < order.length; oi++) {
      var item = order[oi];
      var row = coverageByProbe[item.key];
      var st = formatProbeLookbackStatus(row);
      lines.push(
        '<span style="color:' + item.color + '">' + item.label + '</span> ' +
          (st.warn ? '<span class="text-amber-400">' : '<span class="text-emerald-500/90">') +
          st.text +
          '</span>'
      );
    }
    overviewProbesDetail.innerHTML = lines.join('<br>');
    overviewProbesDetail.title = state.rulesEngineRunning
      ? 'Server probe coverage (same buffer as rules engine; ≥85% = deals allowed)'
      : 'In-market coverage per probe window (≥85% = ready for rules warmup)';
  }

  function applyServerProbeSnapshot(msg) {
    if (!msg || !msg.probes) return;
    if (msg.epic != null && !probePayloadEpicMatches(msg.epic)) return;
    state.serverProbeSnapshot = { dayStart: msg.dayStart != null ? msg.dayStart : null, probes: msg.probes };
    if (msg.probeCoverage) state.serverProbeCoverage = msg.probeCoverage;
    if (state.serverProbeSnapshot.dayStart != null) state.dayStartBuy = state.serverProbeSnapshot.dayStart;
    scheduleChartRepaint();
  }

  function coverageRowsFromServer(serverCov) {
    if (!serverCov) return null;
    var keys = ['short', 'medium', 'long'];
  var out = {};
    for (var ki = 0; ki < keys.length; ki++) {
      var k = keys[ki];
      var row = serverCov[k];
      if (!row) continue;
      out[k] = {
        probe: k,
        label: k.charAt(0).toUpperCase() + k.slice(1),
        count: row.count,
        expectedCount: row.expectedCount,
        coveragePct: row.coveragePct,
        lowCoverage: row.lowCoverage,
        useServerCoverage: true
      };
    }
    return out;
  }

  function render() {
    var history = state.priceHistory || [];
    var now = Date.now();
    var filterOpts = probeFilterOptsFromState(state);
    var p = getPeriods();
    var shortMs = p.short * 60 * 1000;
    var mediumMs = p.medium * 60 * 1000;
    var longMs = p.long * 60 * 1000;
    var shortSamp = history.filter(function (s) {
      return s.ts >= now - shortMs && s.ts <= now && isProbeEligibleSample(s, filterOpts);
    });
    var mediumSamp = history.filter(function (s) {
      return s.ts >= now - mediumMs && s.ts <= now && isProbeEligibleSample(s, filterOpts);
    });
    var longSamp = history.filter(function (s) {
      return s.ts >= now - longMs && s.ts <= now && isProbeEligibleSample(s, filterOpts);
    });
    var shortStats;
    var mediumStats;
    var longStats;
    var shortPeriodStart;
    var mediumPeriodStart;
    var longPeriodStart;
    var coverageByProbe = {};
    var shortTrendVal;
    var mediumTrendVal;
    var longTrendVal;
    var coverage;

    if (shouldUseServerProbes()) {
      var sp = state.serverProbeSnapshot.probes;
      shortStats = sp.short;
      mediumStats = sp.medium;
      longStats = sp.long;
      shortPeriodStart = {
        periodStartBuy: sp.short.periodStartBuy,
        periodStartSell: sp.short.periodStartSell
      };
      mediumPeriodStart = {
        periodStartBuy: sp.medium.periodStartBuy,
        periodStartSell: sp.medium.periodStartSell
      };
      longPeriodStart = {
        periodStartBuy: sp.long.periodStartBuy,
        periodStartSell: sp.long.periodStartSell
      };
      shortTrendVal = trendFromServerProbe(sp.short);
      mediumTrendVal = trendFromServerProbe(sp.medium);
      longTrendVal = trendFromServerProbe(sp.long);
      var serverCovRows = state.rulesEngineRunning && state.serverProbeCoverage
        ? coverageRowsFromServer(state.serverProbeCoverage)
        : null;
      if (serverCovRows) {
        coverageByProbe = serverCovRows;
      } else {
        coverage = analyzeProbeCoverage(history, now, p.short, p.medium, p.long, filterOpts);
        for (var svi = 0; svi < coverage.rows.length; svi++) {
          coverageByProbe[coverage.rows[svi].probe] = coverage.rows[svi];
        }
      }
    } else {
      shortStats = computeStats(shortSamp);
      mediumStats = computeStats(mediumSamp);
      longStats = computeStats(longSamp);
      shortPeriodStart = computePeriodStart(shortSamp);
      mediumPeriodStart = computePeriodStart(mediumSamp);
      longPeriodStart = computePeriodStart(longSamp);
      coverage = analyzeProbeCoverage(history, now, p.short, p.medium, p.long, filterOpts);
      for (var ci = 0; ci < coverage.rows.length; ci++) {
        coverageByProbe[coverage.rows[ci].probe] = coverage.rows[ci];
      }
      shortTrendVal = computeTrend(shortSamp);
      mediumTrendVal = computeTrend(mediumSamp);
      longTrendVal = computeTrend(longSamp);
    }
    if (shortTrendVal) lastShortTrend = shortTrendVal;
    if (mediumTrendVal) lastMediumTrend = mediumTrendVal;
    if (longTrendVal) lastLongTrend = longTrendVal;

    setTrend(shortTrend, shortTrendVal, lastShortTrend);
    setTrend(mediumTrend, mediumTrendVal, lastMediumTrend);
    setTrend(longTrend, longTrendVal, lastLongTrend);
    if (shortPeriodStartBuy) shortPeriodStartBuy.textContent = formatVal(shortPeriodStart.periodStartBuy);
    if (shortPeriodStartSell) shortPeriodStartSell.textContent = formatVal(shortPeriodStart.periodStartSell);
    if (shortMin) shortMin.textContent = formatVal(shortStats.min);
    if (shortMax) shortMax.textContent = formatVal(shortStats.max);
    if (shortAvg) shortAvg.textContent = formatVal(shortStats.avg);
    if (shortRange) shortRange.textContent = formatVal(shortStats.range);
    if (shortStdDev) shortStdDev.textContent = formatVal(shortStats.stdDev);
    if (shortSpread) shortSpread.textContent = formatVal(shortStats.avgSpread);
    setSampleCountEl(shortSamples, coverageByProbe.short);
    if (mediumPeriodStartBuy) mediumPeriodStartBuy.textContent = formatVal(mediumPeriodStart.periodStartBuy);
    if (mediumPeriodStartSell) mediumPeriodStartSell.textContent = formatVal(mediumPeriodStart.periodStartSell);
    if (mediumMin) mediumMin.textContent = formatVal(mediumStats.min);
    if (mediumMax) mediumMax.textContent = formatVal(mediumStats.max);
    if (mediumAvg) mediumAvg.textContent = formatVal(mediumStats.avg);
    if (mediumRange) mediumRange.textContent = formatVal(mediumStats.range);
    if (mediumStdDev) mediumStdDev.textContent = formatVal(mediumStats.stdDev);
    if (mediumSpread) mediumSpread.textContent = formatVal(mediumStats.avgSpread);
    setSampleCountEl(mediumSamples, coverageByProbe.medium);
    if (longPeriodStartBuy) longPeriodStartBuy.textContent = formatVal(longPeriodStart.periodStartBuy);
    if (longPeriodStartSell) longPeriodStartSell.textContent = formatVal(longPeriodStart.periodStartSell);
    if (longMin) longMin.textContent = formatVal(longStats.min);
    if (longMax) longMax.textContent = formatVal(longStats.max);
    if (longAvg) longAvg.textContent = formatVal(longStats.avg);
    if (longRange) longRange.textContent = formatVal(longStats.range);
    if (longStdDev) longStdDev.textContent = formatVal(longStats.stdDev);
    if (longSpread) longSpread.textContent = formatVal(longStats.avgSpread);
    setSampleCountEl(longSamples, coverageByProbe.long);
    setProbeLookbackStatusEl(longStatusEl, coverageByProbe.long);
    setProbeLookbackStatusEl(mediumStatusEl, coverageByProbe.medium);
    setProbeLookbackStatusEl(shortStatusEl, coverageByProbe.short);
    updateTradeOverviewProbes(coverageByProbe);
    var shortT = shortTrendVal || lastShortTrend;
    var mediumT = mediumTrendVal || lastMediumTrend;
    var longT = longTrendVal || lastLongTrend;
    var chartLongSamp = selectChartLongSamples(history, now, longMs, filterOpts);
    lastProbeValues = {
      short: { min: shortStats.min, max: shortStats.max, avg: shortStats.avg, range: shortStats.range, stdDev: shortStats.stdDev, avgSpread: shortStats.avgSpread, count: shortStats.count, trendDir: shortT.dir, trendPct: shortT.pct, periodStartBuy: shortPeriodStart.periodStartBuy, periodStartSell: shortPeriodStart.periodStartSell },
      medium: { min: mediumStats.min, max: mediumStats.max, avg: mediumStats.avg, range: mediumStats.range, stdDev: mediumStats.stdDev, avgSpread: mediumStats.avgSpread, count: mediumStats.count, trendDir: mediumT.dir, trendPct: mediumT.pct, periodStartBuy: mediumPeriodStart.periodStartBuy, periodStartSell: mediumPeriodStart.periodStartSell },
      long: { min: longStats.min, max: longStats.max, avg: longStats.avg, range: longStats.range, stdDev: longStats.stdDev, avgSpread: longStats.avgSpread, count: longStats.count, trendDir: longT.dir, trendPct: longT.pct, periodStartBuy: longPeriodStart.periodStartBuy, periodStartSell: longPeriodStart.periodStartSell }
    };
    updateStreamDiagram(p, shortSamp, mediumSamp, chartLongSamp, shortStats, mediumStats, longStats, shortT, mediumT, longT);
    if (onProbeUpdateCallback) onProbeUpdateCallback();
  }

  socket.on('connect', function () {
    scheduleChartRepaint();
  });

  socket.on('disconnect', function () {
    state.serverProbeSnapshot = null;
  });

  /** Merge IG/recorded seed points with live history; live bid/offer wins on duplicate timestamps. */
  function mergePriceHistoryFromSeed(incoming) {
    if (!incoming || !incoming.length) return;
    var existing = state.priceHistory || [];
    var map = {};
    function norm(s) {
      var bid = s.bid;
      var offer = s.offer;
      var mid = s.mid;
      if (mid == null && bid != null && offer != null && !isNaN(bid) && !isNaN(offer)) {
        mid = (Number(bid) + Number(offer)) / 2;
      }
      return {
        ts: s.ts,
        mid: mid,
        spread: s.spread || 0,
        marketState: s.marketState != null ? s.marketState : null,
        bid: bid,
        offer: offer
      };
    }
    function add(s) {
      if (!s || s.ts == null) return;
      var k = String(s.ts);
      var next = norm(s);
      var prev = map[k];
      if (!prev) {
        map[k] = next;
        return;
      }
      if (next.bid != null && next.offer != null) map[k] = next;
    }
    for (var i = 0; i < incoming.length; i++) add(incoming[i]);
    for (var j = 0; j < existing.length; j++) add(existing[j]);
    var merged = Object.keys(map).map(function (k) { return map[k]; });
    merged.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
    if (merged.length > MAX_SAMPLES) merged = merged.slice(-MAX_SAMPLES);
    state.priceHistory = merged;
    chartSeedCache = merged.slice(-MAX_SAMPLES);
    scheduleChartRepaint();
    render();
  }

  function addSample(bid, offer, spread, marketState) {
    var bidNum = typeof bid === 'number' ? bid : parseFloat(bid);
    var offerNum = typeof offer === 'number' ? offer : parseFloat(offer);
    var spreadNum = typeof spread === 'number' ? spread : parseFloat(spread);
    if (isNaN(bidNum) || isNaN(offerNum)) return;
    var now = Date.now();
    if (now - lastSampleTs < SAMPLE_INTERVAL_MS) return;
    lastSampleTs = now;
    var mid = (bidNum + offerNum) / 2;
    if (isNaN(spreadNum)) spreadNum = 0;
    state.priceHistory.push({
      ts: now,
      mid: mid,
      spread: spreadNum,
      marketState: marketState != null ? String(marketState) : null
    });
    if (state.priceHistory.length > MAX_SAMPLES) {
      state.priceHistory = state.priceHistory.slice(-MAX_SAMPLES);
    }
    render();
  }

  socket.on('price_update', function (data) {
    if (!data) {
      // Stream stopped — keep today's samples for chart when stream restarts (server re-seeds from DB).
      lastShortTrend = lastMediumTrend = lastLongTrend = { dir: 'flat', pct: null, text: '—' };
      render();
      return;
    }
    addSample(data.bid, data.offer, data.spread, data.marketState);
  });

  socket.on('live_chart_day_seed', function (payload) {
    if (!payload || !Array.isArray(payload.samples)) return;
    if (!probePayloadEpicMatches(payload.epic)) return;
    mergePriceHistoryFromSeed(payload.samples);
  });

  /** Server in-memory probe buffer after tab reload (stream kept running). */
  socket.on('live_stream_probe_seed', function (payload) {
    if (!payload || !Array.isArray(payload.samples)) return;
    if (!probePayloadEpicMatches(payload.epic)) return;
    mergePriceHistoryFromSeed(payload.samples);
  });

  socket.on('transaction_added', function (tx) {
    var marker = chartMarkerFromTransaction(tx);
    if (marker) addChartTradeMarker(marker);
  });

  socket.on('positions', function (positions) {
    syncOpenMarkersFromPositions(positions);
  });

  if (typeof window !== 'undefined') {
    window.addEventListener('tiddeli:transactions-updated', function () {
      loadChartMarkersFromTransactions();
    });
  }

  socket.on('live_probe_stats', applyServerProbeSnapshot);

  socket.on('live_rules_status', function (msg) {
    if (!msg) return;
    if (msg.probeCoverage) state.serverProbeCoverage = msg.probeCoverage;
    if (msg.probes) applyServerProbeSnapshot(msg);
  });

  socket.on('probes_backfill', function (payload) {
    if (!payload || !Array.isArray(payload.samples)) return;
    mergePriceHistoryFromSeed(payload.samples);
    setBackfillLoading(false);
    setBackfillStatus('', false);
  });

  socket.on('probes_backfill_error', function (msg) {
    setBackfillLoading(false);
    setBackfillStatus(msg || 'Backfill failed', true);
  });

  var backfillBtn = document.getElementById('probesBackfillBtn');
  var backfillStatusEl = document.getElementById('probesBackfillStatus');
  var backfillEnabled = true;

  function setBackfillLoading(loading) {
    if (backfillBtn) backfillBtn.disabled = loading || !backfillEnabled;
    if (backfillBtn) backfillBtn.textContent = loading ? 'Backfilling…' : 'Backfill';
  }

  function setBackfillStatus(text, isError) {
    if (!backfillStatusEl) return;
    backfillStatusEl.textContent = text;
    backfillStatusEl.classList.toggle('hidden', !text);
    backfillStatusEl.classList.toggle('text-amber-400', isError && !!text);
    backfillStatusEl.classList.toggle('text-slate-500', !isError && !!text);
  }

  function setBackfillEnabled(enabled) {
    backfillEnabled = !!enabled;
    if (backfillBtn) backfillBtn.disabled = !backfillEnabled;
    if (backfillBtn) backfillBtn.title = backfillEnabled ? 'Fetch historical prices from IG (uses allowance). Disabled when rules engine is running.' : 'Rules engine running – backfill disabled';
  }

  if (backfillBtn) {
    backfillBtn.addEventListener('click', function () {
      if (backfillBtn.disabled) return;
      setBackfillLoading(true);
      setBackfillStatus('', false);
      socket.emit('probes_backfill_request');
    });
  }

  socket.on('epic', function (newEpic) {
    if (newEpic === state.currentEpic) {
      render();
      return;
    }
    var wasSwitching = !!state.currentEpic;
    state.currentEpic = newEpic;
    // Only clear live buffers on a real instrument change — not first epic sync after reload.
    if (wasSwitching) {
      state.priceHistory = [];
      chartSeedCache = [];
      lastShortTrend = lastMediumTrend = lastLongTrend = { dir: 'flat', pct: null, text: '—' };
      setBackfillStatus('Probes cleared (instrument changed). Use Backfill for historical data.', false);
      loadChartMarkersFromTransactions();
    }
    if (newEpic) state.savedEpic = newEpic;
    scheduleChartRepaint();
  });

  function savePeriods() {
    var p = getPeriods();
    fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ui: {
          probesShortPeriod: p.short,
          probesMediumPeriod: p.medium,
          probesLongPeriod: p.long
        }
      })
    }).then(function (r) { return r.json(); }).catch(function () {});
  }

  if (shortInput) shortInput.addEventListener('change', function () { savePeriods(); render(); });
  if (mediumInput) mediumInput.addEventListener('change', function () { savePeriods(); render(); });
  if (longInput) longInput.addEventListener('change', function () { savePeriods(); render(); });

  fetch('/api/config').then(function (r) { return r.json(); }).then(function (cfg) {
    var ui = cfg.ui || {};
    if (shortInput && ui.probesShortPeriod != null) shortInput.value = ui.probesShortPeriod;
    var med = ui.probesMediumPeriod != null ? Math.min(Math.max(ui.probesMediumPeriod, 1), 10080) : 60;
    var lng = ui.probesLongPeriod != null ? Math.round(ui.probesLongPeriod / 60) : 24;
    var medHours = med / 60;
    if (lng <= medHours) lng = Math.min(Math.ceil(medHours) * 24, 720);
    if (mediumInput) mediumInput.value = med;
    if (longInput) longInput.value = lng;
    render();
  }).catch(function () { render(); });

  loadChartMarkersFromTransactions();
  syncOpenMarkersFromPositions(state.currentPositions);
  startStreamWallClockRepaint();

  var onProbeUpdateCallback = null;
  var lastProbeValues = null;

  return {
    setProbesPanelEnabled: function (enabled) {
      var panel = document.getElementById('probesPanel');
      if (panel) panel.classList.toggle('hidden', !enabled);
      if (enabled) scheduleChartRepaint();
    },
    setBackfillEnabled: setBackfillEnabled,
    setProbesSettingsLocked: function (locked) {
      if (shortInput) shortInput.disabled = !!locked;
      if (mediumInput) mediumInput.disabled = !!locked;
      if (longInput) longInput.disabled = !!locked;
      if (periodInputsWrap) periodInputsWrap.classList.toggle('probes-settings-locked', !!locked);
      if (sessionStopBtn) {
        var probing = state.engineStatus === 'running';
        var blocked = !!locked && probing;
        sessionStopBtn.disabled = !probing || blocked;
        sessionStopBtn.setAttribute(
          'data-tooltip',
          blocked ? STOP_PROBE_TOOLTIP_LOCKED : STOP_PROBE_TOOLTIP_DEFAULT
        );
      }
    },
    setOnProbeUpdate: function (fn) {
      onProbeUpdateCallback = fn;
    },
    getProbeValues: function () { return lastProbeValues; },
    /** Coverage rows for short/medium/long (same thresholds as probe warnings). */
    getProbeCoverage: function () {
      var history = state.priceHistory || [];
      var p = getPeriods();
      return analyzeProbeCoverage(
        history,
        Date.now(),
        p.short,
        p.medium,
        p.long,
        probeFilterOptsFromState(state)
      );
    },
    refreshProbes: scheduleChartRepaint
  };
}
