/**
 * Positions list and close position.
 */
import { formatMoney, formatTimeWithTz } from './utils.js';

/** Totals for Trade Overview (notional at entry + net if closed at current prices). */
export function summarizeOpenPositionsForOverview(state, currentEpic) {
  var closed = state.recentlyClosedDealIds || {};
  var positions = (state.currentPositions || []).filter(function (p) {
    return p && p.dealId && !closed[p.dealId];
  });
  if (positions.length === 0) {
    return { count: 0, positionValue: null, netIfClosed: null, currency: '', mixedCurrency: false };
  }
  var liveBid = state.currentBid;
  var liveOffer = state.currentOffer;
  var hasLivePrices =
    currentEpic &&
    liveBid != null &&
    !isNaN(liveBid) &&
    liveOffer != null &&
    !isNaN(liveOffer);
  var totalValue = 0;
  var totalNet = 0;
  var valueCount = 0;
  var netCount = 0;
  var currency = '';
  var mixedCurrency = false;
  positions.forEach(function (pos) {
    var cs = pos.contractSize != null && pos.contractSize > 0 ? pos.contractSize : 1;
    var cur = pos.currency || '';
    if (currency && cur && cur !== currency) mixedCurrency = true;
    if (!currency && cur) currency = cur;
    if (pos.size != null && pos.level != null) {
      totalValue += pos.size * pos.level * cs;
      valueCount++;
    }
    var bid = pos.bid;
    var offer = pos.offer;
    if (hasLivePrices && pos.epic === currentEpic) {
      bid = liveBid;
      offer = liveOffer;
    } else {
      bid = typeof bid === 'number' ? bid : parseFloat(bid);
      offer = typeof offer === 'number' ? offer : parseFloat(offer);
    }
    if (pos.size != null && pos.level != null && !isNaN(bid) && !isNaN(offer)) {
      var net =
        pos.direction === 'BUY'
          ? (bid - pos.level) * pos.size * cs
          : (pos.level - offer) * pos.size * cs;
      totalNet += net;
      netCount++;
    }
  });
  return {
    count: positions.length,
    positionValue: valueCount > 0 ? totalValue : null,
    netIfClosed: netCount > 0 ? totalNet : null,
    currency: currency,
    mixedCurrency: mixedCurrency
  };
}

function openOverviewDirectionClass(dir) {
  if (dir === 'BUY') return 'buy';
  if (dir === 'SELL') return 'sell';
  return null;
}

function formatOverviewPositionLine(pos) {
  var dir = (pos.direction || '').toUpperCase();
  if (dir !== 'BUY' && dir !== 'SELL') dir = 'Open';
  var size = pos.size != null ? String(pos.size) : '?';
  var lvl = pos.level != null && !isNaN(pos.level) ? Number(pos.level).toFixed(2) : '—';
  return dir + ' ' + size + ' @ ' + lvl;
}

/**
 * Open position / pending deal for Overview (direction + size @ level).
 * @param {object} state
 * @param {string} [epic]
 */
export function describeOpenTradesForOverview(state, epic) {
  var closed = state.recentlyClosedDealIds || {};
  var positions = (state.currentPositions || []).filter(function (p) {
    return p && p.dealId && !closed[p.dealId] && (!epic || !p.epic || p.epic === epic);
  });
  var orders = (state.currentWorkingOrders || []).filter(function (o) {
    return o && (!epic || !o.epic || o.epic === epic);
  });

  if (positions.length === 1 && orders.length === 0) {
    var one = positions[0];
    var oneDir = (one.direction || '').toUpperCase();
    var line = formatOverviewPositionLine(one);
    return {
      hasOpen: true,
      direction: oneDir === 'BUY' || oneDir === 'SELL' ? oneDir : null,
      directionClass: openOverviewDirectionClass(oneDir),
      primaryValue: oneDir === 'BUY' || oneDir === 'SELL' ? oneDir : 'Open',
      detailLine: line.replace(/^(BUY|SELL|Open)\s/, ''),
      contextText: line
    };
  }

  if (positions.length > 0) {
    var lines = positions.map(formatOverviewPositionLine);
    var dirs = [];
    positions.forEach(function (p) {
      var d = (p.direction || '').toUpperCase();
      if ((d === 'BUY' || d === 'SELL') && dirs.indexOf(d) < 0) dirs.push(d);
    });
    var primary = String(positions.length) + ' open';
    if (orders.length) primary += ' · ' + orders.length + ' order' + (orders.length !== 1 ? 's' : '');
    return {
      hasOpen: true,
      direction: dirs.length === 1 ? dirs[0] : null,
      directionClass: dirs.length === 1 ? openOverviewDirectionClass(dirs[0]) : null,
      primaryValue: primary,
      detailLine: lines.join(' · '),
      contextText: lines.join(' · ')
    };
  }

  if (orders.length > 0) {
    var orderLabel = orders.length + ' order' + (orders.length !== 1 ? 's' : '');
    return {
      hasOpen: true,
      direction: null,
      directionClass: null,
      primaryValue: orderLabel,
      detailLine: 'Working orders only',
      contextText: orderLabel
    };
  }

  var pendingEpic = state.pendingRulesPositionEpic;
  var pendingForEpic =
    state.rulesDealPending ||
    state.dealInProgress ||
    (pendingEpic && (!epic || pendingEpic === epic));
  if (pendingForEpic) {
    var pendDir = state.dealJustPlaced && state.dealJustPlaced.direction;
    pendDir = pendDir ? String(pendDir).toUpperCase() : null;
    if (pendDir !== 'BUY' && pendDir !== 'SELL') pendDir = null;
    return {
      hasOpen: true,
      pending: true,
      direction: pendDir,
      directionClass: pendDir ? openOverviewDirectionClass(pendDir) : 'pending',
      primaryValue: pendDir || '…',
      detailLine: 'Deal in progress — syncing position',
      contextText: pendDir ? 'Opening ' + pendDir + '…' : 'Opening position…'
    };
  }

  return { hasOpen: false };
}

function dispatchPositionsOverviewChanged() {
  if (typeof window !== 'undefined' && window.dispatchEvent) {
    window.dispatchEvent(new CustomEvent('tiddeli:positions-overview-changed'));
  }
}

export function initPositions(socket, state, showDealMessage, clearDealMessage, log) {
  var positionsList = document.getElementById('positionsList');
  var positionsEmpty = document.getElementById('positionsEmpty');
  var epicSelect = document.getElementById('epicSelect');

  function resolveInstrumentName(epic) {
    if (!epicSelect) return epic;
    for (var i = 0; i < epicSelect.options.length; i++) {
      if (epicSelect.options[i].value === epic) return epicSelect.options[i].text || epic;
    }
    return epic;
  }

  function getCurrentEpic() {
    return (epicSelect && epicSelect.value) || state.savedEpic || '';
  }

  function resolveBidOffer(pos, currentEpic, liveBid, liveOffer, hasLivePrices) {
    if (hasLivePrices && pos.epic === currentEpic) {
      return { bid: liveBid, offer: liveOffer, live: true };
    }
    var bid = typeof pos.bid === 'number' ? pos.bid : parseFloat(pos.bid);
    var offer = typeof pos.offer === 'number' ? pos.offer : parseFloat(pos.offer);
    if (isNaN(bid) || isNaN(offer)) return { bid: null, offer: null, live: false };
    return { bid: bid, offer: offer, live: false };
  }

  function formatPrice(val) {
    if (val == null || isNaN(val)) return '—';
    return val >= 1000 || val <= -1000
      ? val.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      : String(val);
  }

  function parseLocalTimeHHMM(hhmm) {
    if (!hhmm || !String(hhmm).trim()) return null;
    var parts = String(hhmm).trim().split(':');
    if (parts.length < 2) return null;
    var h = parseInt(parts[0], 10);
    var min = parseInt(parts[1], 10);
    if (isNaN(h) || isNaN(min) || h < 0 || h > 23 || min < 0 || min > 59) return null;
    return h * 60 + min;
  }

  /** Next occurrence of local HH:MM as ISO (same logic as rules engine deal closeAt). */
  function nextLocalTimeIso(hhmm, nowMs) {
    var fcMin = parseLocalTimeHHMM(hhmm);
    if (fcMin == null) return null;
    var d = new Date(nowMs);
    var nowMin = d.getHours() * 60 + d.getMinutes();
    var target = new Date(d);
    target.setSeconds(0, 0);
    target.setMilliseconds(0);
    if (nowMin >= fcMin) target.setDate(target.getDate() + 1);
    target.setHours(Math.floor(fcMin / 60), fcMin % 60, 0, 0);
    return target.toISOString();
  }

  function resolveScheduledClose(pos) {
    var dealId = pos.dealId;
    if (dealId && state.scheduledCloseByDealId[dealId]) return state.scheduledCloseByDealId[dealId];
    if (pos.closeAt) {
      var src = dealId && state.rulesPlacedDealIds[dealId] ? 'rules' : 'deal';
      return { iso: pos.closeAt, source: src };
    }
    if (dealId && state.rulesPlacedDealIds[dealId] && state.rulesForcedCloseTime) {
      var iso = nextLocalTimeIso(state.rulesForcedCloseTime, Date.now());
      if (iso) return { iso: iso, source: 'rules' };
    }
    return null;
  }

  function findDynamicStopLoss(dealId) {
    var dslList = state.dynamicStopLossStatus || [];
    for (var di = 0; di < dslList.length; di++) {
      if (dslList[di].dealId === dealId) return dslList[di];
    }
    return null;
  }

  /** IG stopLevel, or DSL lastStopLevel when IG omits it on the positions poll. */
  function resolveStopLossLevel(pos) {
    if (pos.stopLevel != null && !isNaN(pos.stopLevel)) return pos.stopLevel;
    var dsl = findDynamicStopLoss(pos.dealId);
    if (dsl && dsl.lastStopLevel != null && !isNaN(dsl.lastStopLevel)) return dsl.lastStopLevel;
    return null;
  }

  function buildDynamicStopLossRows(dealId, currency) {
    var dsl = findDynamicStopLoss(dealId);
    if (!dsl) return '';
    var cur = currency || '';
    var triggerStr = dsl.triggerProfit != null && !isNaN(dsl.triggerProfit)
      ? formatMoney(dsl.triggerProfit, cur)
      : '—';
    var trailGapVal = null;
    if (
      dsl.triggerProfit != null &&
      dsl.lockProfit != null &&
      !isNaN(dsl.triggerProfit) &&
      !isNaN(dsl.lockProfit)
    ) {
      var gapNum = dsl.triggerProfit - dsl.lockProfit;
      if (gapNum > 0) trailGapVal = gapNum;
    }
    var trailGapStr =
      trailGapVal != null ? formatMoney(trailGapVal, cur) : '—';
    var stepStr = dsl.minStepProfit != null && !isNaN(dsl.minStepProfit) && dsl.minStepProfit > 0
      ? formatMoney(dsl.minStepProfit, cur)
      : '—';
    var highestLockStr = dsl.highestLockApplied > 0
      ? formatMoney(dsl.highestLockApplied, cur)
      : '—';
    var lastStopStr = dsl.lastStopLevel != null && !isNaN(dsl.lastStopLevel) ? formatPrice(dsl.lastStopLevel) : '—';
    var statusStr = dsl.lastMessage || 'Active';
    return (
      '<dt class="text-slate-500" data-tooltip="Profit before trailing starts (same as Trade rules)">DSL trigger</dt><dd class="font-mono text-amber-400/90">' + triggerStr + '</dd>' +
      '<dt class="text-slate-500" data-tooltip="How far open profit may fall behind peak once trailing is active (same as Trade trail gap)">DSL trail gap</dt><dd class="font-mono text-amber-400/90">' + trailGapStr + '</dd>' +
      '<dt class="text-slate-500" data-tooltip="Minimum profit step before stop is amended again on IG">DSL min step</dt><dd class="font-mono text-amber-400/90">' + stepStr + '</dd>' +
      '<dt class="text-slate-500" data-tooltip="Highest locked profit applied so far">DSL lock applied</dt><dd class="font-mono text-amber-400/90">' + highestLockStr + '</dd>' +
      '<dt class="text-slate-500" data-tooltip="Last stop level sent to IG">DSL stop level</dt><dd class="font-mono text-amber-400/90">' + lastStopStr + '</dd>' +
      '<dt class="text-slate-500" data-tooltip="App is trailing stop on IG (no take profit)">DSL status</dt><dd class="font-mono text-amber-400/90 text-[10px]">' + statusStr + '</dd>'
    );
  }

  function renderPositions(positions) {
    if (!positionsList || !positionsEmpty) return;
    var currentEpic = getCurrentEpic();
    var liveBid = state.currentBid;
    var liveOffer = state.currentOffer;
    var hasLivePrices = currentEpic && liveBid != null && !isNaN(liveBid) && liveOffer != null && !isNaN(liveOffer);
    positionsList.innerHTML = '';
    if (!positions || positions.length === 0) {
      var empty = document.createElement('p');
      empty.id = 'positionsEmpty';
      empty.className = 'text-slate-500 text-xs';
      empty.textContent = 'No open positions';
      positionsList.appendChild(empty);
      return;
    }
    positions.forEach(function (pos) {
      var card = document.createElement('div');
      card.className = 'rounded-lg bg-slate-800 border border-slate-700 p-2 space-y-1';
      card.setAttribute('data-deal-id', pos.dealId || '');
      var dirClass = pos.direction === 'BUY' ? 'text-emerald-500' : 'text-red-500';
      var name = pos.instrumentName || resolveInstrumentName(pos.epic) || pos.epic || '—';
      var contractSize = pos.contractSize != null && pos.contractSize > 0 ? pos.contractSize : 1;
      var posValue = (pos.size != null && pos.level != null) ? pos.size * pos.level * contractSize : null;
      var posValueStr = posValue != null ? formatMoney(posValue, pos.currency || '') : '—';
      var prices = resolveBidOffer(pos, currentEpic, liveBid, liveOffer, hasLivePrices);
      var buyStr = formatPrice(prices.offer);
      var sellStr = formatPrice(prices.bid);
      var priceLiveClass = prices.live ? ' text-emerald-400/90' : '';
      var netIfClosed = null;
      if (pos.size != null && pos.level != null && contractSize > 0 && prices.bid != null && prices.offer != null) {
        if (pos.direction === 'BUY') {
          netIfClosed = (prices.bid - pos.level) * pos.size * contractSize;
        } else {
          netIfClosed = (pos.level - prices.offer) * pos.size * contractSize;
        }
      }
      var netStr = netIfClosed != null ? formatMoney(netIfClosed, pos.currency || '') : '—';
      var netClass = netIfClosed != null ? (netIfClosed >= 0 ? 'text-emerald-500' : 'text-red-500') : 'text-slate-300';
      var sched = resolveScheduledClose(pos);
      var hasScheduledClose = !!sched;
      var openedAtStr = formatTimeWithTz(pos.createdAt);
      var scheduledCloseStrTz = sched ? formatTimeWithTz(sched.iso) : '—';
      var schedLabel = sched && sched.source === 'rules' ? 'Forced close' : 'Scheduled close';
      var schedTip = sched && sched.source === 'rules'
        ? 'Rules engine will flatten this position at this time (app must be running)'
        : 'App will auto-close at this time (app must be running)';
      var scheduledCloseRow = '<dt class="text-slate-500" data-tooltip="' + schedTip + '">' + schedLabel + '</dt><dd class="font-mono text-slate-400">' + scheduledCloseStrTz + '</dd>';
      var dslRows = buildDynamicStopLossRows(pos.dealId, pos.currency || '');
      var stopLevel = resolveStopLossLevel(pos);
      var stopLossTip = findDynamicStopLoss(pos.dealId) && (pos.stopLevel == null || isNaN(pos.stopLevel))
        ? 'Stop level from dynamic stop loss (IG positions poll had no stopLevel)'
        : 'Stop loss level on IG';
      var cancelSchedBtn = hasScheduledClose
        ? '<button type="button" class="mt-1 w-full px-2 py-1 rounded bg-amber-600/80 hover:bg-amber-600 text-white text-xs font-medium transition-colors cancel-scheduled-close" data-deal-id="' + (pos.dealId || '') + '">Cancel scheduled close</button>'
        : '';
      card.innerHTML =
        '<div class="flex items-center justify-between gap-2">' +
        '<span class="font-mono text-slate-200 truncate" title="' + (pos.epic || '') + '">' + name + '</span>' +
        '<span class="font-mono ' + dirClass + ' text-xs shrink-0">' + (pos.direction || '') + '</span>' +
        '</div>' +
        '<dl class="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-xs">' +
        '<dt class="text-slate-500">Size</dt><dd class="font-mono text-slate-300">' + (pos.size != null ? pos.size : '—') + '</dd>' +
        '<dt class="text-slate-500">Entry</dt><dd class="font-mono text-slate-300">' + (pos.level != null ? pos.level : '—') + '</dd>' +
        '<dt class="text-slate-500" data-tooltip="Current ask — price to buy (live when streaming this epic)">Buy</dt><dd class="font-mono text-slate-300' + priceLiveClass + '" data-buy-value>' + buyStr + '</dd>' +
        '<dt class="text-slate-500" data-tooltip="Current bid — price to sell (live when streaming this epic)">Sell</dt><dd class="font-mono text-slate-300' + priceLiveClass + '" data-sell-value>' + sellStr + '</dd>' +
        '<dt class="text-slate-500" data-tooltip="When position was opened (local time)">Opened at</dt><dd class="font-mono text-slate-400 text-xs">' + openedAtStr + '</dd>' +
        '<dt class="text-slate-500 font-medium" data-tooltip="Net gain/loss if closed at current price">Net if closed</dt><dd class="font-mono text-sm font-semibold ' + netClass + '" data-net-value>' + netStr + '</dd>' +
        '<dt class="text-slate-500">Take profit</dt><dd class="font-mono text-slate-400">' + (pos.limitLevel != null ? pos.limitLevel : '—') + '</dd>' +
        '<dt class="text-slate-500" data-tooltip="' + stopLossTip + '">Stop loss</dt><dd class="font-mono text-slate-400">' + (stopLevel != null ? formatPrice(stopLevel) : '—') + '</dd>' +
        dslRows +
        scheduledCloseRow +
        '<dt class="text-slate-500 text-[11px]">Position value</dt><dd class="font-mono text-[11px] text-slate-500">' + posValueStr + '</dd>' +
        '</dl>' +
        cancelSchedBtn +
        '<button type="button" class="mt-1 w-full px-2 py-1 rounded bg-red-600/80 hover:bg-red-600 text-white text-xs font-medium transition-colors" data-deal-id="' + (pos.dealId || '') + '" data-epic="' + (pos.epic || '') + '" data-expiry="' + (pos.expiry || '-') + '" data-direction="' + (pos.direction || '') + '" data-size="' + (pos.size != null ? pos.size : 0) + '">Close position</button>';
      positionsList.appendChild(card);
    });
    positionsList.querySelectorAll('button[data-deal-id]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var dealId = btn.getAttribute('data-deal-id');
        if (btn.classList.contains('cancel-scheduled-close')) {
          if (dealId) {
            btn.disabled = true;
            socket.emit('cancelScheduledClose', dealId);
          }
          return;
        }
        var epic = btn.getAttribute('data-epic');
        var expiry = btn.getAttribute('data-expiry');
        var direction = btn.getAttribute('data-direction');
        var size = parseFloat(btn.getAttribute('data-size') || '0');
        if (epic && expiry && direction && !isNaN(size) && size > 0) {
          btn.disabled = true;
          socket.emit('closePosition', { dealId: dealId, epic: epic, expiry: expiry, direction: direction, size: size });
        }
      });
    });
  }

  function syncScheduledClosesFromServer(list) {
    var map = Object.create(null);
    (list || []).forEach(function (s) {
      if (!s || !s.dealId || s.closeAt == null) return;
      map[s.dealId] = {
        iso: new Date(s.closeAt).toISOString(),
        source: s.source || 'deal'
      };
    });
    state.scheduledCloseByDealId = map;
  }

  socket.on('scheduled_closes', function (list) {
    syncScheduledClosesFromServer(list);
    var filtered = (state.currentPositions || []).filter(function (p) { return !state.recentlyClosedDealIds[p.dealId]; });
    if (filtered.length > 0) renderPositions(filtered);
  });

  if (typeof window !== 'undefined') {
    window.addEventListener('tiddeli:rules-schedule-changed', function () {
      var filtered = (state.currentPositions || []).filter(function (p) { return !state.recentlyClosedDealIds[p.dealId]; });
      if (filtered.length > 0) renderPositions(filtered);
    });
  }

  socket.on('positions', function (positions) {
    state.currentPositions = positions || [];
    var filtered = state.currentPositions.filter(function (p) { return !state.recentlyClosedDealIds[p.dealId]; });
    renderPositions(filtered);
    dispatchPositionsOverviewChanged();
  });

  socket.on('dynamic_stop_loss_status', function (list) {
    state.dynamicStopLossStatus = Array.isArray(list) ? list : [];
    var filtered = (state.currentPositions || []).filter(function (p) { return !state.recentlyClosedDealIds[p.dealId]; });
    if (filtered.length > 0) renderPositions(filtered);
  });

  function updateLivePriceFields() {
    if (!positionsList) return;
    var currentEpic = getCurrentEpic();
    var liveBid = state.currentBid;
    var liveOffer = state.currentOffer;
    var hasLivePrices = currentEpic && liveBid != null && !isNaN(liveBid) && liveOffer != null && !isNaN(liveOffer);
    var filtered = (state.currentPositions || []).filter(function (p) { return !state.recentlyClosedDealIds[p.dealId]; });
    filtered.forEach(function (pos) {
      var prices = resolveBidOffer(pos, currentEpic, liveBid, liveOffer, hasLivePrices);
      var card = positionsList.querySelector('[data-deal-id="' + (pos.dealId || '') + '"]');
      if (!card) return;
      var buyEl = card.querySelector('[data-buy-value]');
      var sellEl = card.querySelector('[data-sell-value]');
      var netEl = card.querySelector('[data-net-value]');
      if (buyEl) {
        buyEl.textContent = formatPrice(prices.offer);
        buyEl.className = 'font-mono text-slate-300' + (prices.live ? ' text-emerald-400/90' : '');
      }
      if (sellEl) {
        sellEl.textContent = formatPrice(prices.bid);
        sellEl.className = 'font-mono text-slate-300' + (prices.live ? ' text-emerald-400/90' : '');
      }
      if (!netEl) return;
      var contractSize = pos.contractSize != null && pos.contractSize > 0 ? pos.contractSize : 1;
      var netIfClosed = null;
      if (pos.size != null && pos.level != null && contractSize > 0 && prices.bid != null && prices.offer != null) {
        if (pos.direction === 'BUY') {
          netIfClosed = (prices.bid - pos.level) * pos.size * contractSize;
        } else {
          netIfClosed = (pos.level - prices.offer) * pos.size * contractSize;
        }
      }
      var netStr = netIfClosed != null ? formatMoney(netIfClosed, pos.currency || '') : '—';
      var netClass = netIfClosed != null ? (netIfClosed >= 0 ? 'text-emerald-500' : 'text-red-500') : 'text-slate-300';
      netEl.textContent = netStr;
      netEl.className = 'font-mono text-sm font-semibold ' + netClass;
    });
    dispatchPositionsOverviewChanged();
  }

  socket.on('price_update', function () {
    if (!state.currentPositions || state.currentPositions.length === 0) return;
    updateLivePriceFields();
  });

  socket.on('disconnect', function () {
    state.currentPositions = [];
    renderPositions([]);
    dispatchPositionsOverviewChanged();
  });

  socket.on('position_closed', function (data) {
    clearDealMessage();
    var dealId = data && data.dealId;
    if (dealId) {
      delete state.scheduledCloseByDealId[dealId];
      delete state.rulesPlacedDealIds[dealId];
      state.recentlyClosedDealIds[dealId] = true;
      state.currentPositions = state.currentPositions.filter(function (p) { return p.dealId !== dealId; });
      renderPositions(state.currentPositions);
      dispatchPositionsOverviewChanged();
      setTimeout(function () { delete state.recentlyClosedDealIds[dealId]; }, 60000);
    }
  });

  socket.on('close_position_error', function (msg) {
    showDealMessage(msg || 'Close failed');
    log('Close position error: ' + msg);
    socket.emit('getPositions');
  });
}
