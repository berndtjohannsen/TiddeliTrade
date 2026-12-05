/**
 * Transaction log panel – scrollable list, total, reset. Persisted server-side.
 * Open and close rows with the same deal id share a round-trip # and colour stripe.
 */
import { formatMoney, formatLogTimestamp } from './utils.js';
import { initMainPopoutBridge, registerPopoutOpenHook, wireLogPopoutButtons } from './logPopoutBridge.js';

/** Left-border colours so matching open/close rows are easy to spot. */
var PAIR_BORDER_COLORS = ['#f59e0b', '#38bdf8', '#a78bfa', '#34d399', '#fb7185', '#eab308'];

function escAttr(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;');
}

function shortDealRef(dealId) {
  var d = String(dealId || '').trim();
  if (!d) return '';
  if (d.length <= 10) return d;
  return '…' + d.slice(-8);
}

function txIsOpen(tx) {
  return tx && tx.type === 'open';
}

/**
 * Assign round-trip numbers in log order (oldest deal id first).
 * @param {object[]} transactions chronological (oldest first)
 */
function buildDealPairMeta(transactions) {
  var meta = {};
  var seq = 0;
  for (var i = 0; i < transactions.length; i++) {
    var did = (transactions[i].dealId || '').trim();
    if (!did) continue;
    if (!meta[did]) {
      seq++;
      meta[did] = { seq: seq, ref: shortDealRef(did), hasOpen: false, hasClosed: false };
    }
    if (txIsOpen(transactions[i])) meta[did].hasOpen = true;
    else meta[did].hasClosed = true;
  }
  return meta;
}

function pairBorderStyle(seq) {
  if (!seq) return '';
  var color = PAIR_BORDER_COLORS[(seq - 1) % PAIR_BORDER_COLORS.length];
  return 'border-left: 3px solid ' + color;
}

function closeReasonShort(reason) {
  if (!reason) return '—';
  if (reason === 'dsl') return 'DynSL';
  if (reason === 'sl') return 'SL';
  if (reason === 'tp') return 'TP';
  if (reason === 'forced') return 'Forced';
  if (reason === 'scheduled') return 'Sched';
  if (reason === 'manual') return 'Manual';
  return String(reason);
}

function renderListHeader() {
  return (
    '<div class="flex items-center gap-2 py-1 px-2 text-[10px] uppercase tracking-wide text-slate-600 border-b border-slate-800 sticky top-0 bg-slate-900/95 z-[1]">' +
    '<span class="shrink-0 min-w-[10.5rem]">Time</span>' +
    '<span class="shrink-0 w-9 text-center" title="Same # and stripe = same round-trip">#</span>' +
    '<span class="shrink-0 w-10">Leg</span>' +
    '<span class="shrink-0 w-8"></span>' +
    '<span class="flex-1 min-w-0">Instrument</span>' +
    '<span class="shrink-0">Side</span>' +
    '<span class="shrink-0">Entry → exit</span>' +
    '<span class="shrink-0 w-14 text-center" title="Close reason / deal source">Why</span>' +
    '<span class="shrink-0 ml-auto text-right min-w-[4.5rem]">P/L</span>' +
    '</div>'
  );
}

function renderTransactionRow(tx, dealMeta) {
  var isOpen = txIsOpen(tx);
  var did = (tx.dealId || '').trim();
  var pair = did && dealMeta[did] ? dealMeta[did] : null;
  var time = formatLogTimestamp(tx.timestamp);
  var timeTitle = time;
  if (!isOpen && tx.openedAt) {
    timeTitle = 'Closed: ' + time + ' · Opened: ' + formatLogTimestamp(tx.openedAt);
  } else if (isOpen) {
    timeTitle = 'Opened: ' + time;
  }
  if (pair) {
    timeTitle += ' · Round-trip #' + pair.seq;
    if (did) timeTitle += ' · Deal ' + did;
    if (isOpen && pair.hasClosed) timeTitle += ' (close logged)';
    else if (isOpen && !pair.hasClosed) timeTitle += ' (still open or close not in log)';
    else if (!isOpen && pair.hasOpen) timeTitle += ' (matches open row #' + pair.seq + ')';
    else if (!isOpen && !pair.hasOpen) timeTitle += ' (open not in log)';
  }
  var profileBadge = '';
  if (tx.profile === 'live') {
    profileBadge =
      '<span class="shrink-0 px-1 py-0.5 rounded text-[10px] font-semibold bg-amber-600/90 text-amber-950" title="Live account">LIVE</span>';
  } else if (tx.profile === 'demo') {
    profileBadge =
      '<span class="shrink-0 px-1 py-0.5 rounded text-[10px] font-semibold bg-slate-600/80 text-slate-300" title="Demo account">Demo</span>';
  }
  var name = tx.instrumentName || tx.epic || '—';
  var dirClass = tx.direction === 'BUY' ? 'text-emerald-500' : 'text-red-500';
  var plClass = isOpen ? 'text-amber-400' : tx.profitLoss >= 0 ? 'text-emerald-500' : 'text-red-500';
  var plStr = isOpen ? 'Open' : formatMoney(tx.profitLoss, tx.currency || '');
  var metaParts = [];
  if (tx.source) metaParts.push(tx.source);
  if (!isOpen && tx.closeReason) metaParts.push(closeReasonShort(tx.closeReason));
  var whyStr = metaParts.length ? metaParts.join(' · ') : '—';
  var whyTitle = '';
  if (tx.rulesRunLabel) whyTitle += tx.rulesRunLabel + ' · ';
  if (tx.stopLossLevel != null) whyTitle += 'SL@open ' + tx.stopLossLevel + ' · ';
  if (tx.stopLevelAtClose != null) whyTitle += 'SL@close ' + tx.stopLevelAtClose;
  var entryStr = tx.entry != null ? Number(tx.entry).toFixed(2) : '—';
  var exitStr = tx.exit != null ? Number(tx.exit).toFixed(2) : '—';
  var sizeStr = tx.size != null ? String(tx.size) : '';
  var priceLine = isOpen ? entryStr + ' → —' : entryStr + ' → ' + exitStr;
  var rowBg = isOpen ? 'bg-slate-800/40' : '';
  var borderStyle = pair ? pairBorderStyle(pair.seq) : isOpen ? 'border-left: 2px solid rgb(245 158 11 / 0.5)' : '';
  var pairLabel = pair
    ? '<span class="shrink-0 w-9 text-center text-slate-400 font-semibold" title="' +
      escAttr('Round-trip #' + pair.seq + (pair.ref ? ' · ' + pair.ref : '')) +
      '">#' +
      pair.seq +
      '</span>'
    : '<span class="shrink-0 w-9 text-center text-slate-600" title="No deal id">—</span>';
  var legBadge = isOpen
    ? '<span class="shrink-0 text-[10px] uppercase tracking-wide text-amber-400/90" title="Position opened">Open</span>'
    : '<span class="shrink-0 text-[10px] uppercase tracking-wide text-slate-500" title="Position closed">Close</span>';
  return (
    '<div class="flex items-center gap-2 py-1.5 px-2 border-b border-slate-800/50 last:border-0 text-xs whitespace-nowrap flex-nowrap ' +
    rowBg +
    '" style="' +
    escAttr(borderStyle) +
    '">' +
    '<span class="text-slate-500 shrink-0 min-w-[10.5rem]" title="' +
    escAttr(timeTitle) +
    '">' +
    time +
    '</span>' +
    pairLabel +
    legBadge +
    profileBadge +
    '<span class="text-slate-300 min-w-0 truncate flex-1" title="' +
    escAttr(tx.epic || '') +
    '">' +
    escAttr(name) +
    '</span>' +
    '<span class="' +
    dirClass +
    ' shrink-0">' +
    escAttr(tx.direction || '') +
    (sizeStr ? ' ' + escAttr(sizeStr) : '') +
    '</span>' +
    '<span class="text-slate-500 font-mono shrink-0">' +
    escAttr(priceLine) +
    '</span>' +
    '<span class="text-slate-500 shrink-0 w-14 text-center truncate" title="' +
    escAttr(whyTitle || whyStr) +
    '">' +
    escAttr(whyStr) +
    '</span>' +
    '<span class="' +
    plClass +
    ' shrink-0 font-medium ml-auto text-right min-w-[4.5rem]">' +
    escAttr(plStr) +
    '</span>' +
    '</div>'
  );
}

/** Shared list + total for modal and pop-out (same markup). */
/** Sum realised P/L from closed rows (same logic as deals log footer). */
export function summarizeDealsLogNetPl(transactions) {
  var chronological = Array.isArray(transactions) ? transactions : [];
  var totalsByCur = {};
  var closedCount = 0;
  chronological.forEach(function (tx) {
    if (tx.type === 'open') return;
    closedCount++;
    var c = tx.currency && String(tx.currency).trim() ? String(tx.currency).trim() : '—';
    totalsByCur[c] = (totalsByCur[c] || 0) + (tx.profitLoss || 0);
  });
  var curKeys = Object.keys(totalsByCur);
  var totalText;
  if (curKeys.length === 0) {
    totalText = '—';
  } else if (curKeys.length === 1) {
    totalText = formatMoney(totalsByCur[curKeys[0]], curKeys[0]);
  } else {
    curKeys.sort();
    totalText = curKeys
      .map(function (c) {
        return formatMoney(totalsByCur[c], c);
      })
      .join(' + ');
  }
  var singleTotal = curKeys.length === 1 ? totalsByCur[curKeys[0]] : null;
  var plTone = 'neutral';
  if (curKeys.length === 1 && singleTotal != null) plTone = singleTotal >= 0 ? 'up' : 'down';
  var detail =
    closedCount > 0
      ? closedCount + ' closed' + (closedCount === 1 ? '' : 's') + ' in log'
      : 'Reset log at start of each run';
  return { totalText: totalText, closedCount: closedCount, plTone: plTone, detail: detail };
}

export function buildTransactionLogView(transactions) {
  var chronological = Array.isArray(transactions) ? transactions.slice() : [];
  var dealMeta = buildDealPairMeta(chronological);
  var list = chronological.slice().reverse();
  var listHtml;
  if (list.length === 0) {
    listHtml = '<p class="text-slate-500 text-xs py-2">No transactions</p>';
  } else {
    listHtml =
      renderListHeader() +
      list
        .map(function (tx) {
          return renderTransactionRow(tx, dealMeta);
        })
        .join('');
  }
  var net = summarizeDealsLogNetPl(chronological);
  var totalClass =
    'font-mono font-semibold ' +
    (net.plTone === 'up' ? 'text-emerald-500' : net.plTone === 'down' ? 'text-red-500' : 'text-slate-300');
  return { listHtml: listHtml, totalText: net.totalText, totalClass: totalClass };
}

function notifyTransactionsUpdated(transactions, view) {
  if (typeof window === 'undefined' || !window.dispatchEvent) return;
  var net = summarizeDealsLogNetPl(transactions);
  window.dispatchEvent(
    new CustomEvent('tiddeli:transactions-updated', {
      detail: { transactions: transactions, net: net, view: view }
    })
  );
}

export function initTransactionLog(socket) {
  var listEl = document.getElementById('transactionLogList');
  var totalEl = document.getElementById('transactionLogTotal');
  var resetBtn = document.getElementById('transactionLogReset');
  var openBtn = document.getElementById('openTransactionLogBtn');
  var lastTransactions = [];

  function dealsPopoutPayload() {
    return { transactions: lastTransactions.slice() };
  }

  var publishDealsPopout = initMainPopoutBridge('deals', dealsPopoutPayload);

  function pushDealsPopoutSnapshot() {
    publishDealsPopout({
      op: 'deals-snapshot',
      transactions: lastTransactions.slice()
    });
  }

  registerPopoutOpenHook('deals', pushDealsPopoutSnapshot);

  function applyTransactionLogView(view) {
    if (listEl) listEl.innerHTML = view.listHtml;
    if (totalEl) {
      totalEl.textContent = view.totalText;
      totalEl.className = view.totalClass;
    }
  }

  function setPanelEnabled(enabled) {
    if (openBtn) openBtn.classList.toggle('hidden', !enabled);
    document.querySelectorAll('[data-log-popout="deals"]').forEach(function (el) {
      el.classList.toggle('hidden', !enabled);
    });
  }

  function render(transactions) {
    if (!listEl || !totalEl) return;
    lastTransactions = Array.isArray(transactions) ? transactions.slice() : [];
    var view = buildTransactionLogView(lastTransactions);
    applyTransactionLogView(view);
    notifyTransactionsUpdated(lastTransactions, view);
    pushDealsPopoutSnapshot();
  }

  function load() {
    fetch('/api/transactions')
      .then(function (r) {
        return r.json();
      })
      .then(render)
      .catch(function () {
        if (listEl) listEl.innerHTML = '<p class="text-slate-500 text-xs py-2">Failed to load</p>';
        pushDealsPopoutSnapshot();
      });
  }

  socket.on('transaction_added', function (tx) {
    if (!tx) return;
    fetch('/api/transactions')
      .then(function (r) {
        return r.json();
      })
      .then(render)
      .catch(function () {});
  });

  if (resetBtn) {
    resetBtn.addEventListener('click', function () {
      fetch('/api/transactions/reset', { method: 'POST' })
        .then(function (r) {
          return r.json();
        })
        .then(render)
        .catch(function () {});
    });
  }

  load();
  wireLogPopoutButtons(document);

  return { setTransactionLogPanelEnabled: setPanelEnabled };
}
