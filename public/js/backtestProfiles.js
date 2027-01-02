/**
 * Saved strategy profiles per instrument — selected on Trade, shared with Research backtests.
 */
import {
  captureAnalyseOptionsFromDom,
  captureBacktestStrategySnapshot,
  captureEngineControlsSnapshot,
  getRulesForBacktest,
  setActiveBacktestEngineControlsOverride,
  setActiveBacktestStrategyOverride
} from './tradingRules.js';
import { syncLiveProbePeriodsFromStrategy } from './probePeriods.js';
import {
  buildPersonalExportEnvelope,
  defaultImportedProfileName,
  describeImportPreview,
  downloadProfileExport,
  parseProfileImportText,
  prepareImportedProfile,
  profileExportFilename,
  readProfileImportFile,
  sanitizeProfileForExport
} from './tradeProfileTransfer.js';

function newProfileId() {
  return 'bp-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatPlSummary(result) {
  if (!result) return '—';
  if (result.totalGainLossPounds != null) {
    var v = result.totalGainLossPounds;
    return (v >= 0 ? '+' : '') + v.toFixed(2);
  }
  if (result.totalGainLoss != null) {
    var p = result.totalGainLoss;
    return (p >= 0 ? '+' : '') + p.toFixed(2) + ' pts';
  }
  return '—';
}

function formatPlForProfileName(report) {
  if (!report) return '';
  if (report.totalGainLossPounds != null) {
    var v = report.totalGainLossPounds;
    return (v >= 0 ? '+' : '-') + '$' + Math.abs(v).toFixed(2);
  }
  if (report.totalGainLoss != null) {
    var p = report.totalGainLoss;
    return (p >= 0 ? '+' : '') + p.toFixed(2) + ' pts';
  }
  return '';
}

/**
 * Human-readable period for run names (one phrase — no separate "N days" + "d:N").
 * Future: analyseOptions.selectionKind === 'week' and weekKeys e.g. ['2026-W48'].
 */
function formatPeriodPhrase(analyseOptions, report) {
  var opts = analyseOptions || null;
  if (opts && opts.selectionKind === 'week' && opts.weekKeys && opts.weekKeys.length) {
    if (opts.weekKeys.length === 1) return String(opts.weekKeys[0]);
    return opts.weekKeys.length + ' weeks';
  }
  var dayKeys =
    (report && report.analysedDayKeys && report.analysedDayKeys.length > 0
      ? report.analysedDayKeys
      : opts && opts.selectedDays) || [];
  var analysed =
    report && report.daysAnalysed != null && report.daysAnalysed > 0 ? report.daysAnalysed : 0;
  var selected = dayKeys.length;
  if (selected === 1) {
    if (analysed > 0 && analysed !== 1) return dayKeys[0] + ' (' + analysed + 'd ran)';
    return dayKeys[0];
  }
  if (selected > 1) {
    var sorted = dayKeys.slice().sort();
    var start = sorted[0];
    var end = sorted[sorted.length - 1];
    var span = start && end && end !== start ? start + '–' + end : start ? start + ' (' + selected + ' days)' : '';
    if (!span) {
      var n = analysed > 0 ? analysed : selected;
      if (analysed > 0 && analysed !== selected) return n + '/' + selected + ' days';
      return n + ' days';
    }
    if (analysed > 0 && analysed !== selected) return span + ' (' + analysed + '/' + selected + ' ran)';
    return span;
  }
  if (analysed === 1) return '1 day';
  if (analysed > 1) return analysed + ' days';
  var from = opts && opts.fromDate;
  var to = opts && opts.toDate;
  if (from && to) return from + '–' + to;
  if (from) return 'from ' + from;
  if (to) return 'to ' + to;
  return '';
}

/** Auto label for a backtest run, e.g. 2026-11-03 w/l:7/1 87.5% +$4.16 */
function formatRunLabel(analyseOptions, report) {
  if (!report) return '';
  var parts = [];
  var period = formatPeriodPhrase(analyseOptions, report);
  if (period) parts.push(period);
  if (report.winningTrades != null && report.losingTrades != null) {
    parts.push('w/l:' + report.winningTrades + '/' + report.losingTrades);
  }
  if (report.winRate != null) parts.push(report.winRate.toFixed(1) + '%');
  var pl = formatPlForProfileName(report);
  if (pl) parts.push(pl);
  return parts.length > 0 ? parts.join(' ') : '';
}

/** @deprecated Use formatRunLabel for runs; strategy profiles use defaultProfileDisplayName in UI. */
function defaultProfileName(strategy, analyseOptions, report) {
  if (!report) {
    var sets = (analyseOptions && analyseOptions.backtestRuleSets) || ['BUY', 'SELL'];
    return sets.join('+');
  }
  var run = formatRunLabel(analyseOptions, report);
  return run || 'Profile';
}

function reportForRunLabel(report, payload) {
  if (!report) return null;
  var keys = payload && payload.analysedDayKeys;
  if (keys && keys.length) {
    return Object.assign({}, report, { analysedDayKeys: keys });
  }
  return report;
}

function formatRunLabelForProfile(profile) {
  if (!profile) return '';
  if (profile.lastRunLabel) return profile.lastRunLabel;
  var report = profile.savedReport && profile.savedReport.report ? profile.savedReport.report : null;
  var keys =
    profile.savedReport && profile.savedReport.analysedDayKeys
      ? profile.savedReport.analysedDayKeys
      : undefined;
  if (report && keys && keys.length && !report.analysedDayKeys) {
    report = Object.assign({}, report, { analysedDayKeys: keys });
  }
  return formatRunLabel(profile.analyseOptions, report);
}

/** Test run display name: always starts with strategy profile name. */
function formatTestRunName(profileName, analyseOptions, report, payload) {
  var tail = formatRunLabel(analyseOptions, reportForRunLabel(report, payload));
  var base = (profileName || 'Profile').trim();
  return tail ? base + ' · ' + tail : base;
}

function runReportSummary(run) {
  if (!run) return null;
  if (run.savedReport && run.savedReport.report) return run.savedReport.report;
  if (run.lastResult) return run.lastResult;
  return null;
}

function daySetKey(analyseOptions, normalized) {
  var keys =
    (normalized && normalized.analysedDayKeys && normalized.analysedDayKeys.length
      ? normalized.analysedDayKeys
      : null) ||
    (normalized &&
    normalized.report &&
    normalized.report.analysedDayKeys &&
    normalized.report.analysedDayKeys.length
      ? normalized.report.analysedDayKeys
      : null);
  if (keys && keys.length) return keys.slice().sort().join('|');
  var opts = analyseOptions || (normalized && normalized.analyseOptions) || null;
  if (opts && opts.selectionKind === 'week' && opts.weekKeys && opts.weekKeys.length) {
    return 'week:' + opts.weekKeys.slice().sort().join('|');
  }
  if (opts && opts.selectedDays && opts.selectedDays.length) {
    return opts.selectedDays.slice().sort().join('|');
  }
  if (opts && (opts.fromDate || opts.toDate)) {
    return 'range:' + (opts.fromDate || '') + '|' + (opts.toDate || '');
  }
  return '';
}

/** Keep stored Trade profiles free of bundled test-run fields. */
function normalizeProfileForStorage(profile) {
  if (!profile || !profile.id) return profile;
  var clean = sanitizeProfileForExport(profile);
  clean.id = profile.id;
  return clean;
}

function formatWinRate(summary) {
  if (!summary || summary.winRate == null || isNaN(summary.winRate)) return '—';
  return summary.winRate.toFixed(1) + '%';
}

/** When the backtest was run (saved report, legacy lastResult, or profile save time). */
function profileRunAt(profile) {
  if (!profile) return null;
  if (profile.savedReport && profile.savedReport.runAt) return profile.savedReport.runAt;
  if (profile.lastResult && profile.lastResult.runAt) return profile.lastResult.runAt;
  return profile.savedAt || null;
}

/** One-line stats: run date, P/L, days, trades, win rate. */
function formatProfileInlineStats(summary, runAt) {
  if (!summary) return '';
  var parts = [];
  var runDate = formatProfileDate(runAt);
  if (runDate && runDate !== '—') parts.push(runDate);
  var pl = formatPlSummary(summary);
  if (pl && pl !== '—') parts.push('P/L ' + pl);
  if (summary.daysAnalysed != null) parts.push(summary.daysAnalysed + ' days');
  if (summary.tradeCount != null) parts.push(summary.tradeCount + ' trades');
  var winRate = formatWinRate(summary);
  if (winRate !== '—') parts.push(winRate + ' win');
  return parts.join(' · ');
}

function formatReportSummary(report, runAt) {
  if (!report) return '';
  return formatProfileInlineStats(report, runAt != null ? runAt : Date.now());
}

/** HTML second line for profile list rows (P/L coloured). */
function formatProfileInlineStatsHtml(summary, runAt, plClass) {
  if (!summary) return '';
  var bits = [];
  var sep = '<span class="text-slate-500"> · </span>';
  var runDate = formatProfileDate(runAt);
  if (runDate && runDate !== '—') {
    bits.push('<span class="text-slate-500">' + escapeHtml(runDate) + '</span>');
  }
  var pl = formatPlSummary(summary);
  if (pl && pl !== '—') {
    bits.push('<span class="' + plClass + '">P/L ' + escapeHtml(pl) + '</span>');
  }
  if (summary.daysAnalysed != null) {
    bits.push('<span class="text-slate-500">' + summary.daysAnalysed + ' days</span>');
  }
  if (summary.tradeCount != null) {
    bits.push('<span class="text-slate-500">' + summary.tradeCount + ' trades</span>');
  }
  var winRate = formatWinRate(summary);
  if (winRate !== '—') {
    bits.push('<span class="text-slate-500">' + escapeHtml(winRate) + ' win</span>');
  }
  return bits.join(sep);
}

/** Multi-line summary for the post-analyse result modal. */
function formatReportDetailForModal(report) {
  if (!report) return '—';
  var lines = [];
  var pl = report.totalGainLossPounds != null
    ? (report.totalGainLossPounds >= 0 ? '+' : '') + report.totalGainLossPounds.toFixed(2) + ' $'
    : report.totalGainLoss != null
      ? (report.totalGainLoss >= 0 ? '+' : '') + report.totalGainLoss.toFixed(2) + ' pts'
      : '—';
  lines.push('Total P/L: ' + pl);
  if (report.tradeCount != null) lines.push('Trades: ' + report.tradeCount);
  if (report.winRate != null) lines.push('Win rate: ' + report.winRate.toFixed(1) + '%');
  if (report.daysAnalysed != null && report.daysAnalysed > 0) lines.push('Days analysed: ' + report.daysAnalysed);
  if (report.sampleCount != null) lines.push('Samples: ' + report.sampleCount);
  return lines.join('\n');
}

/** Report summary from profile (saved full report or legacy lastResult). */
function profileReportSummary(profile) {
  if (profile && profile.savedReport && profile.savedReport.report) return profile.savedReport.report;
  if (profile && profile.lastResult) return profile.lastResult;
  return null;
}

function normalizeSavePayload(reportOrPayload) {
  if (!reportOrPayload) return null;
  if (reportOrPayload.report) return reportOrPayload;
  return { report: reportOrPayload };
}

function cloneTradesForSave(trades, maxTrades) {
  if (!Array.isArray(trades)) return { trades: [], truncated: false };
  var list = trades;
  var truncated = false;
  if (typeof maxTrades === 'number' && maxTrades > 0 && list.length > maxTrades) {
    list = list.slice(0, maxTrades);
    truncated = true;
  }
  var out = list.map(function (t) {
    var copy = {
      direction: t.direction,
      entryTs: t.entryTs,
      entryPrice: t.entryPrice,
      exitTs: t.exitTs,
      exitPrice: t.exitPrice,
      profitLoss: t.profitLoss,
      exitReason: t.exitReason,
      lossInsight: t.lossInsight,
      peakUnrealizedDeal: t.peakUnrealizedDeal,
      worstUnrealizedDeal: t.worstUnrealizedDeal,
      dslTriggerReached: t.dslTriggerReached,
      dslTriggerProfit: t.dslTriggerProfit,
      dslTrailGap: t.dslTrailGap,
      profitLossDeal: t.profitLossDeal
    };
    if (Array.isArray(t.entryRules)) {
      copy.entryRules = t.entryRules.map(function (r) {
        return Object.assign({}, r);
      });
    }
    return copy;
  });
  return { trades: out, truncated: truncated };
}

/** Cap trades stored in config profiles (full report stays in session until reload). */
var MAX_PROFILE_SAVED_TRADES = 2000;

function cloneReportForSave(report) {
  if (!report) return null;
  var clonedTrades = cloneTradesForSave(report.trades, MAX_PROFILE_SAVED_TRADES);
  return {
    trades: clonedTrades.trades,
    tradesTruncated: clonedTrades.truncated,
    totalGainLoss: report.totalGainLoss,
    totalGainLossPounds: report.totalGainLossPounds,
    tradeCount: report.tradeCount,
    winningTrades: report.winningTrades,
    losingTrades: report.losingTrades,
    winRate: report.winRate,
    avgTradePnl: report.avgTradePnl,
    avgTradePnlPounds: report.avgTradePnlPounds,
    sampleCount: report.sampleCount,
    startTs: report.startTs,
    endTs: report.endTs,
    openAtEnd: report.openAtEnd,
    daysAnalysed: report.daysAnalysed,
    closeReasonCounts: report.closeReasonCounts ? Object.assign({}, report.closeReasonCounts) : undefined,
    nonConsecutiveWarning: report.nonConsecutiveWarning,
    ruleBlockerCounts: Array.isArray(report.ruleBlockerCounts)
      ? report.ruleBlockerCounts.map(function (b) { return Object.assign({}, b); })
      : undefined,
    dynamicStopLossApplied: report.dynamicStopLossApplied,
    dynamicStopLossNote: report.dynamicStopLossNote,
    dslTuning: report.dslTuning
      ? {
          hints: Array.isArray(report.dslTuning.hints)
            ? report.dslTuning.hints.map(function (h) { return Object.assign({}, h); })
            : [],
          notes: Array.isArray(report.dslTuning.notes) ? report.dslTuning.notes.slice() : []
        }
      : undefined,
    analysedDays: Array.isArray(report.analysedDays)
      ? report.analysedDays.map(function (d) { return Object.assign({}, d); })
      : undefined,
    dailyStats: report.dailyStats ? Object.assign({}, report.dailyStats, {
      bestDay: report.dailyStats.bestDay ? Object.assign({}, report.dailyStats.bestDay) : undefined,
      worstDay: report.dailyStats.worstDay ? Object.assign({}, report.dailyStats.worstDay) : undefined
    }) : undefined,
    consecutiveLossHaltDays: report.consecutiveLossHaltDays
  };
}

function cloneSampleQualityForSave(sampleQuality) {
  if (!sampleQuality) return undefined;
  return {
    hasWarnings: !!sampleQuality.hasWarnings,
    summaryWarnings: Array.isArray(sampleQuality.summaryWarnings) ? sampleQuality.summaryWarnings.slice() : [],
    totalSamples: sampleQuality.totalSamples,
    dayCount: sampleQuality.dayCount,
    gapsOver5s: sampleQuality.gapsOver5s,
    gapsOver30s: sampleQuality.gapsOver30s,
    gapsOver60s: sampleQuality.gapsOver60s,
    maxGapMs: sampleQuality.maxGapMs,
    estimatedMissingSamples: sampleQuality.estimatedMissingSamples,
    largeMidJumpCount: sampleQuality.largeMidJumpCount,
    invalidSpreadCount: sampleQuality.invalidSpreadCount,
    days: Array.isArray(sampleQuality.days)
      ? sampleQuality.days.map(function (d) {
          return Object.assign({}, d, {
            warnings: Array.isArray(d.warnings) ? d.warnings.slice() : []
          });
        })
      : []
  };
}

function buildSavedReportSnapshot(payload) {
  var normalized = normalizeSavePayload(payload);
  if (!normalized || !normalized.report) return undefined;
  var runAt = Date.now();
  return {
    runAt: runAt,
    report: cloneReportForSave(normalized.report),
    sampleQuality: cloneSampleQualityForSave(normalized.sampleQuality),
    usedTpSl: !!normalized.usedTpSl,
    usedDynamicSl: !!normalized.usedDynamicSl,
    analysedDayKeys: Array.isArray(normalized.analysedDayKeys) ? normalized.analysedDayKeys.slice() : undefined
  };
}

function summaryFromReport(report, runAt) {
  if (!report) return undefined;
  return {
    totalGainLoss: report.totalGainLoss,
    totalGainLossPounds: report.totalGainLossPounds,
    daysAnalysed: report.daysAnalysed,
    tradeCount: report.tradeCount,
    winRate: report.winRate,
    runAt: runAt != null ? runAt : Date.now()
  };
}

function profileResultDiffers(profile, report) {
  if (!report) return false;
  var last = profileReportSummary(profile);
  if (!last) return true;
  if (last.tradeCount !== report.tradeCount) return true;
  if (last.daysAnalysed !== report.daysAnalysed) return true;
  var plA = last.totalGainLossPounds != null ? last.totalGainLossPounds : last.totalGainLoss;
  var plB = report.totalGainLossPounds != null ? report.totalGainLossPounds : report.totalGainLoss;
  if (plA == null || plB == null) return plA !== plB;
  return Math.abs(plA - plB) > 0.001;
}

function runResultDiffers(run, report) {
  if (!report) return false;
  if (!run) return true;
  var last = runReportSummary(run);
  if (!last) return true;
  if (last.tradeCount !== report.tradeCount) return true;
  if (last.daysAnalysed !== report.daysAnalysed) return true;
  var plA = last.totalGainLossPounds != null ? last.totalGainLossPounds : last.totalGainLoss;
  var plB = report.totalGainLossPounds != null ? report.totalGainLossPounds : report.totalGainLoss;
  if (plA == null || plB == null) return plA !== plB;
  return Math.abs(plA - plB) > 0.001;
}

function newRunId() {
  return 'br-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

function formatProfileDate(ts) {
  if (!ts) return '—';
  var d = new Date(ts);
  if (isNaN(d.getTime())) return '—';
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

var PROFILE_APPLY_BLOCKED_MSG = 'Stop rules before loading a profile.';
var PROFILE_DIRTY_BLOCKED_MSG =
  'Rules differ from the saved profile. Save as new, update (if no test runs), or revert before switching.';
var PROFILE_DIRTY_MSG_NO_RUNS =
  'Rules differ from the saved profile — update, save as new, or revert before switching, starting rules, or running Analyse.';
var PROFILE_REQUIRED_FOR_RUN_MSG =
  'Save or load a trade profile first (not Custom). Use Save as new… or pick a profile from the list.';

/** Short saved date for profile lists (not test-run stats). */
function formatProfileSavedDate(savedAt) {
  if (!savedAt) return '';
  try {
    return new Date(savedAt).toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric'
    });
  } catch (_e) {
    return '';
  }
}

/** Stable fingerprint of strategy + engine controls for dirty detection. */
function fingerprintFromProfile(profile) {
  if (!profile) return '';
  return JSON.stringify({
    strategy: profile.strategy || null,
    engineControls: profile.engineControls || null
  });
}

function currentProfileSettingsFingerprint() {
  return JSON.stringify({
    strategy: captureBacktestStrategySnapshot(),
    engineControls: captureEngineControlsSnapshot()
  });
}

export function initBacktestProfiles(opts) {
  var applyTradeProfile = opts && opts.applyTradeProfile ? opts.applyTradeProfile : null;
  var onLoadProfile = opts && opts.onLoadProfile ? opts.onLoadProfile : null;
  var onRestoreSavedReport = opts && opts.onRestoreSavedReport ? opts.onRestoreSavedReport : null;
  var onProfileApplyBlocked = opts && opts.onProfileApplyBlocked ? opts.onProfileApplyBlocked : null;
  var isRulesEngineRunning = opts && opts.isRulesEngineRunning ? opts.isRulesEngineRunning : function () {
    return false;
  };
  var getEpic = opts && opts.getEpic ? opts.getEpic : function () {
    return '';
  };

  var listEl = document.getElementById('tradeProfilesList');
  var tradeActiveSummaryEl = document.getElementById('tradeProfileActiveSummary');
  var tradeOverviewProfileEl = document.getElementById('tradeOverviewProfile');
  var tradeOverviewRulesRunning = false;
  var tradeSaveBtn = document.getElementById('tradeProfileSaveBtn');
  var tradeUpdateBtn = document.getElementById('tradeProfileUpdateBtn');
  var tradeRevertBtn = document.getElementById('tradeProfileRevertBtn');
  var tradeDirtyMsgEl = document.getElementById('tradeProfileDirtyMsg');
  var tradeImportBtn = document.getElementById('tradeProfileImportBtn');
  var tradeExportBtn = document.getElementById('tradeProfileExportBtn');
  var researchProfilesListEl = document.getElementById('researchProfilesList');
  var researchActiveSummaryEl = document.getElementById('researchProfileActiveSummary');
  var researchBacktestHintEl = document.getElementById('researchBacktestProfileHint');
  var saveBtn = document.getElementById('backtestProfileSaveBtn');
  var profilesLog = opts && opts.log ? opts.log : null;
  var importFileInput = document.getElementById('backtestProfileImportFile');
  var importModal = document.getElementById('backtestProfileImportModal');
  var importPreviewEl = document.getElementById('backtestProfileImportPreview');
  var importWarningsEl = document.getElementById('backtestProfileImportWarnings');
  var importNameInput = document.getElementById('backtestProfileImportName');
  var importActivateCheck = document.getElementById('backtestProfileImportActivate');
  var importErrorEl = document.getElementById('backtestProfileImportError');
  var importCancelBtn = document.getElementById('backtestProfileImportCancel');
  var importOkBtn = document.getElementById('backtestProfileImportOk');
  var activeLabel = document.getElementById('backtestProfileActiveLabel');
  var saveModal = document.getElementById('backtestProfileSaveModal');
  var saveIntro = document.getElementById('backtestProfileSaveIntro');
  var saveSummary = document.getElementById('backtestProfileSaveSummary');
  var saveNameInput = document.getElementById('backtestProfileSaveName');
  var saveError = document.getElementById('backtestProfileSaveError');
  var saveCancelBtn = document.getElementById('backtestProfileSaveCancel');
  var saveOkBtn = document.getElementById('backtestProfileSaveOk');
  var deleteModal = document.getElementById('backtestProfileDeleteModal');
  var deleteNameEl = document.getElementById('backtestProfileDeleteName');
  var deleteDetailEl = document.getElementById('backtestProfileDeleteDetail');
  var deleteCancelBtn = document.getElementById('backtestProfileDeleteCancel');
  var deleteOkBtn = document.getElementById('backtestProfileDeleteOk');
  var renameModal = document.getElementById('backtestProfileRenameModal');
  var renameNameInput = document.getElementById('backtestProfileRenameName');
  var renameError = document.getElementById('backtestProfileRenameError');
  var renameCancelBtn = document.getElementById('backtestProfileRenameCancel');
  var renameOkBtn = document.getElementById('backtestProfileRenameOk');
  var runRenameModal = document.getElementById('backtestRunRenameModal');
  var runRenameNameInput = document.getElementById('backtestRunRenameName');
  var runRenameError = document.getElementById('backtestRunRenameError');
  var runRenameCancelBtn = document.getElementById('backtestRunRenameCancel');
  var runRenameOkBtn = document.getElementById('backtestRunRenameOk');
  var runDeleteModal = document.getElementById('backtestRunDeleteModal');
  var runDeleteNameEl = document.getElementById('backtestRunDeleteName');
  var runDeleteCancelBtn = document.getElementById('backtestRunDeleteCancel');
  var runDeleteOkBtn = document.getElementById('backtestRunDeleteOk');

  var profilesByEpic = Object.create(null);
  var runsByEpic = Object.create(null);
  var activeTradeProfileByEpic = Object.create(null);
  var activeTestRunByEpic = Object.create(null);
  /** Last saved strategy fingerprint for the active trade profile (per epic). */
  var profileBaselineByEpic = Object.create(null);
  /** Which profile receives new/updated test runs on Research (per epic). */
  var researchTargetProfileByEpic = Object.create(null);
  var runsListEl = document.getElementById('backtestRunsList');
  var runsListHintEl = document.getElementById('backtestRunsListHint');
  var runsListScopeAllEl = document.getElementById('backtestRunsListScopeAll');
  var runsListScopeProfileEl = document.getElementById('backtestRunsListScopeProfile');
  var RUNS_LIST_SCOPE_STORAGE_KEY = 'tiddeliTestRunsListScope';
  var pendingSavePayload = null;
  var pendingDelete = null;
  var pendingRename = null;
  var pendingRunDelete = null;
  var pendingRunRename = null;
  var pendingImport = null;
  var cachedAppVersion = null;

  /** True when live rules apply must not be replaced (engine running). */
  function rulesBlockProfileApply() {
    return !!isRulesEngineRunning();
  }

  function notifyProfileApplyBlocked() {
    if (onProfileApplyBlocked) onProfileApplyBlocked(PROFILE_APPLY_BLOCKED_MSG);
    else if (activeLabel) {
      activeLabel.textContent = PROFILE_APPLY_BLOCKED_MSG;
      activeLabel.classList.remove('hidden');
    }
  }

  /** Disable profile load controls while rules engine is running. */
  function syncProfileApplyLock() {
    var locked = rulesBlockProfileApply();
    var epic = getEpic();
    if (tradeActiveSummaryEl) {
      tradeActiveSummaryEl.title = locked ? PROFILE_APPLY_BLOCKED_MSG : '';
    }
    if (importActivateCheck) {
      importActivateCheck.disabled = locked;
      importActivateCheck.title = locked ? PROFILE_APPLY_BLOCKED_MSG : '';
      if (locked) importActivateCheck.checked = false;
    }
    if (epic) renderList(epic);
  }

  function resolveAppVersion() {
    if (cachedAppVersion) return Promise.resolve(cachedAppVersion);
    return fetch('/api/version')
      .then(function (r) {
        return r.json();
      })
      .then(function (data) {
        cachedAppVersion = (data && data.version) || '0.0.0';
        return cachedAppVersion;
      })
      .catch(function () {
        cachedAppVersion = '0.0.0';
        return cachedAppVersion;
      });
  }

  function getInstrumentNameForEpic(epic) {
    var epicSelect = document.getElementById('epicSelect');
    if (epicSelect && epicSelect.options) {
      for (var i = 0; i < epicSelect.options.length; i++) {
        var opt = epicSelect.options[i];
        if (opt.value === epic) return opt.textContent || epic;
      }
    }
    return epic || '';
  }

  function buildExportMeta(epic) {
    var tz;
    try {
      tz = typeof Intl !== 'undefined' && Intl.DateTimeFormat
        ? Intl.DateTimeFormat().resolvedOptions().timeZone
        : undefined;
    } catch (_e) {
      tz = undefined;
    }
    return {
      epic: epic,
      instrumentName: getInstrumentNameForEpic(epic),
      timezone: tz
    };
  }

  /** Reload saved profiles for this epic from server (avoids stale in-memory name vs list). */
  function reloadProfilesForEpicFromConfig(epic) {
    if (!epic) return Promise.resolve();
    return fetch('/api/config')
      .then(function (r) {
        return r.json();
      })
      .then(function (cfg) {
        var inst = (cfg.ui && cfg.ui.instruments && cfg.ui.instruments[epic]) || {};
        if (Array.isArray(inst.strategyProfiles)) {
          profilesByEpic[epic] = inst.strategyProfiles.slice();
        }
      })
      .catch(function () {
        /* keep in-memory list if fetch fails */
      });
  }

  function exportProfileToFile(profile, epic) {
    if (!profile || !epic) return Promise.reject(new Error('Nothing to export'));
    return resolveAppVersion().then(function (appVersion) {
      var meta = buildExportMeta(epic);
      meta.appVersion = appVersion;
      var displayName = String(profile.name || '').trim() || 'profile';
      var envelope = buildPersonalExportEnvelope(profile, meta);
      if (envelope.profile) {
        envelope.profile.name = displayName;
      }
      var filename = profileExportFilename(displayName);
      downloadProfileExport(envelope, filename);
      return { name: displayName, filename: filename };
    });
  }

  function syncTradeExportButton(epic) {
    var hasEpic = !!(epic && String(epic).trim());
    if (tradeImportBtn) {
      tradeImportBtn.disabled = !hasEpic;
      tradeImportBtn.title = hasEpic
        ? 'Import a Trade profile (.tiddeli-profile.json) — rules and engine settings only'
        : 'Select an instrument first';
    }
    var activeId = getActiveTradeProfileId(epic);
    var hasProfile = !!(epic && activeId && findProfile(epic, activeId));
    if (tradeExportBtn) {
      tradeExportBtn.disabled = !hasProfile;
      tradeExportBtn.title = hasProfile
        ? 'Export the loaded profile (highlighted row) — saved rules on disk, not unsaved Trade edits'
        : 'Load a saved profile (highlighted row) first, or use ↓ on a row to export without loading';
    }
  }

  function notifyProfileUser(msg) {
    if (!msg) return;
    if (profilesLog) profilesLog(msg);
    else if (activeLabel) {
      activeLabel.textContent = msg;
      activeLabel.classList.remove('hidden');
    }
  }

  function openProfileImportFilePicker() {
    if (!getEpic()) {
      notifyProfileUser('Select an instrument first');
      return;
    }
    if (!importFileInput) return;
    importFileInput.value = '';
    importFileInput.click();
  }

  function resolveProfileForExport(epic) {
    if (!epic) return null;
    var activeId = getActiveTradeProfileId(epic);
    if (activeId) {
      var active = findProfile(epic, activeId);
      if (active) return active;
    }
    return null;
  }

  function exportResolvedProfile(epic) {
    var profile = resolveProfileForExport(epic);
    if (!profile) {
      return Promise.reject(new Error('No Trade profile loaded — click one in the Saved Trade profiles list'));
    }
    return exportProfileById(epic, profile.id);
  }

  /** Export a specific saved profile by id (does not load it onto Trade). */
  function exportProfileById(epic, profileId, listLabel) {
    if (!epic || !profileId) {
      return Promise.reject(new Error('Nothing to export'));
    }
    return reloadProfilesForEpicFromConfig(epic).then(function () {
      var profile = findProfile(epic, profileId);
      if (!profile) {
        return Promise.reject(new Error('Profile not found — refresh the list'));
      }
      return exportProfileToFile(profile, epic).then(function (info) {
        var msg =
          'Exported "' +
          info.name +
          '" as ' +
          info.filename;
        if (listLabel && listLabel !== info.name) {
          msg += ' (list showed "' + listLabel + '")';
        }
        notifyProfileUser(msg);
      });
    });
  }

  function setSaveError(msg) {
    if (!saveError) return;
    if (msg) {
      saveError.textContent = msg;
      saveError.classList.remove('hidden');
    } else {
      saveError.textContent = '';
      saveError.classList.add('hidden');
    }
  }

  function hideSaveModal() {
    pendingSavePayload = null;
    setSaveError('');
    if (saveModal) {
      saveModal.classList.add('hidden');
      saveModal.setAttribute('aria-hidden', 'true');
    }
  }

  function showSaveModal(opts) {
    var options = opts || {};
    var epic = options.epic || getEpic();
    if (!epic) return false;
    pendingSavePayload = options.payload || (options.report ? { report: options.report } : null);
    var reportForUi = pendingSavePayload && pendingSavePayload.report ? pendingSavePayload.report : null;
    if (saveIntro) {
      saveIntro.textContent =
        options.intro ||
        (reportForUi
          ? 'Save Trade profile with this test run (rules, probes, engine controls, analyse options, full report).'
          : 'Save current rules, probes, engine controls, and analyse options as a Trade profile.');
    }
    var summaryText = options.summary != null ? options.summary : formatReportSummary(reportForUi);
    if (saveSummary) {
      if (summaryText) {
        saveSummary.textContent = summaryText;
        saveSummary.classList.remove('hidden');
      } else {
        saveSummary.textContent = '';
        saveSummary.classList.add('hidden');
      }
    }
    if (saveNameInput) {
      saveNameInput.value = options.suggestedName != null ? options.suggestedName : '';
      saveNameInput.disabled = false;
    }
    setSaveError('');
    if (saveModal) {
      saveModal.classList.remove('hidden');
      saveModal.setAttribute('aria-hidden', 'false');
    }
    if (saveNameInput) {
      setTimeout(function () {
        saveNameInput.focus();
        saveNameInput.select();
      }, 0);
    }
    return true;
  }

  function submitSaveModal() {
    var epic = getEpic();
    if (!epic) {
      setSaveError('Select an instrument first');
      return;
    }
    var name = saveNameInput ? saveNameInput.value : '';
    if (saveOkBtn) saveOkBtn.disabled = true;
    saveCurrentProfile(name, pendingSavePayload)
      .then(function (profile) {
        hideSaveModal();
        if (profile && profilesLog) {
          profilesLog('Saved and active on Trade: ' + profile.name);
        }
        if (profile && onLoadProfile) onLoadProfile(profile);
      })
      .catch(function (err) {
        setSaveError(err && err.message ? err.message : 'Could not save profile');
      })
      .finally(function () {
        if (saveOkBtn) saveOkBtn.disabled = false;
      });
  }

  function hideDeleteModal() {
    pendingDelete = null;
    if (deleteDetailEl) {
      deleteDetailEl.textContent = '';
      deleteDetailEl.classList.add('hidden');
    }
    if (deleteOkBtn) {
      deleteOkBtn.disabled = false;
      deleteOkBtn.title = '';
    }
    if (deleteModal) {
      deleteModal.classList.add('hidden');
      deleteModal.setAttribute('aria-hidden', 'true');
    }
  }

  function showDeleteModal(epic, profile) {
    if (!profile) return;
    pendingDelete = { epic: epic, id: profile.id };
    if (deleteNameEl) deleteNameEl.textContent = profile.name || profile.id;
    var runCount = runsForProfile(epic, profile.id).length;
    var onTrade = profile.id === getActiveTradeProfileId(epic);
    var dirty = onTrade && isActiveProfileDirty(epic);
    var detailParts = [];
    if (runCount > 0) {
      detailParts.push(
        'This permanently removes ' + runCount + ' saved test run' + (runCount === 1 ? '' : 's') + '.'
      );
    }
    if (dirty) {
      detailParts.push(
        'Trade has unsaved edits. The saved profile and its test runs will be removed. '
        + 'Your current Trade rules will stay on screen as Custom (use Save as new… if you want to keep them).'
      );
    } else if (onTrade) {
      detailParts.push('This profile is active on Trade — Deal and rules will use Custom until you pick another profile.');
    }
    if (deleteDetailEl) {
      if (detailParts.length > 0) {
        deleteDetailEl.textContent = detailParts.join(' ');
        deleteDetailEl.classList.remove('hidden');
        deleteDetailEl.classList.toggle('text-amber-400', dirty);
        deleteDetailEl.classList.toggle('text-slate-500', !dirty);
      } else {
        deleteDetailEl.textContent = '';
        deleteDetailEl.classList.add('hidden');
        deleteDetailEl.classList.remove('text-amber-400');
        deleteDetailEl.classList.add('text-slate-500');
      }
    }
    if (deleteOkBtn) {
      deleteOkBtn.disabled = false;
      deleteOkBtn.title = dirty ? 'Delete saved profile; keep current Trade rules as Custom' : '';
    }
    if (deleteModal) {
      deleteModal.classList.remove('hidden');
      deleteModal.setAttribute('aria-hidden', 'false');
    }
  }

  function confirmDeleteModal() {
    if (!pendingDelete) return;
    var epic = pendingDelete.epic;
    var id = pendingDelete.id;
    var hadUnsavedEdits = id === getActiveTradeProfileId(epic) && isActiveProfileDirty(epic);
    hideDeleteModal();
    deleteProfile(epic, id, { hadUnsavedEdits: hadUnsavedEdits });
  }

  function setRenameError(msg) {
    if (!renameError) return;
    if (msg) {
      renameError.textContent = msg;
      renameError.classList.remove('hidden');
    } else {
      renameError.textContent = '';
      renameError.classList.add('hidden');
    }
  }

  function hideRenameModal() {
    pendingRename = null;
    setRenameError('');
    if (renameModal) {
      renameModal.classList.add('hidden');
      renameModal.setAttribute('aria-hidden', 'true');
    }
  }

  function showRenameModal(epic, profile) {
    if (!profile) return;
    pendingRename = { epic: epic, id: profile.id };
    if (renameNameInput) {
      renameNameInput.value = profile.name || '';
      renameNameInput.disabled = false;
    }
    setRenameError('');
    if (renameModal) {
      renameModal.classList.remove('hidden');
      renameModal.setAttribute('aria-hidden', 'false');
    }
    if (renameNameInput) {
      setTimeout(function () {
        renameNameInput.focus();
        renameNameInput.select();
      }, 0);
    }
  }

  function profileNameTaken(epic, name, excludeId) {
    var trimmed = (name || '').trim();
    if (!trimmed) return false;
    var profiles = getProfilesForEpic(epic);
    for (var i = 0; i < profiles.length; i++) {
      if (profiles[i].id === excludeId) continue;
      if (profiles[i].name === trimmed) return true;
    }
    return false;
  }

  function setRunRenameError(msg) {
    if (!runRenameError) return;
    if (msg) {
      runRenameError.textContent = msg;
      runRenameError.classList.remove('hidden');
    } else {
      runRenameError.textContent = '';
      runRenameError.classList.add('hidden');
    }
  }

  function hideRunRenameModal() {
    pendingRunRename = null;
    setRunRenameError('');
    if (runRenameModal) {
      runRenameModal.classList.add('hidden');
      runRenameModal.setAttribute('aria-hidden', 'true');
    }
  }

  function showRunRenameModal(epic, run) {
    if (!run) return;
    pendingRunRename = { epic: epic, id: run.id };
    if (runRenameNameInput) {
      runRenameNameInput.value = run.name || '';
    }
    setRunRenameError('');
    if (runRenameModal) {
      runRenameModal.classList.remove('hidden');
      runRenameModal.setAttribute('aria-hidden', 'false');
    }
    if (runRenameNameInput) {
      setTimeout(function () {
        runRenameNameInput.focus();
        runRenameNameInput.select();
      }, 0);
    }
  }

  function confirmRunRenameModal() {
    if (!pendingRunRename) return;
    var epic = pendingRunRename.epic;
    var runId = pendingRunRename.id;
    var name = runRenameNameInput ? runRenameNameInput.value : '';
    var trimmed = name.trim();
    if (!trimmed) {
      setRunRenameError('Enter a test run name');
      return;
    }
    var run = findRun(epic, runId);
    if (run && run.name === trimmed) {
      hideRunRenameModal();
      return;
    }
    if (runRenameOkBtn) runRenameOkBtn.disabled = true;
    renameTestRun(epic, runId, trimmed)
      .then(function () {
        hideRunRenameModal();
        if (profilesLog) profilesLog('Renamed test run');
      })
      .catch(function (err) {
        setRunRenameError(err && err.message ? err.message : 'Could not rename test run');
      })
      .finally(function () {
        if (runRenameOkBtn) runRenameOkBtn.disabled = false;
      });
  }

  function hideRunDeleteModal() {
    pendingRunDelete = null;
    if (runDeleteModal) {
      runDeleteModal.classList.add('hidden');
      runDeleteModal.setAttribute('aria-hidden', 'true');
    }
  }

  function showRunDeleteModal(epic, run) {
    if (!run) return;
    pendingRunDelete = { epic: epic, id: run.id };
    if (runDeleteNameEl) runDeleteNameEl.textContent = run.name || run.id;
    if (runDeleteModal) {
      runDeleteModal.classList.remove('hidden');
      runDeleteModal.setAttribute('aria-hidden', 'false');
    }
  }

  function confirmRunDeleteModal() {
    if (!pendingRunDelete) return;
    var epic = pendingRunDelete.epic;
    var runId = pendingRunDelete.id;
    hideRunDeleteModal();
    deleteTestRun(epic, runId).catch(function (err) {
      if (profilesLog) profilesLog(err && err.message ? err.message : 'Could not delete test run');
    });
  }

  function confirmRenameModal() {
    if (!pendingRename) return;
    var epic = pendingRename.epic;
    var id = pendingRename.id;
    var name = renameNameInput ? renameNameInput.value : '';
    var trimmed = name.trim();
    if (!trimmed) {
      setRenameError('Enter a profile name');
      return;
    }
    var profile = findProfile(epic, id);
    if (profile && profile.name === trimmed) {
      hideRenameModal();
      return;
    }
    if (profileNameTaken(epic, trimmed, id)) {
      setRenameError('Another profile already uses that name');
      return;
    }
    if (renameOkBtn) renameOkBtn.disabled = true;
    renameProfile(epic, id, trimmed)
      .then(function () {
        hideRenameModal();
        renderTradeSelect(epic);
        renderResearchProfileSelect(epic);
        renderList(epic);
      })
      .catch(function (err) {
        setRenameError(err && err.message ? err.message : 'Could not rename profile');
      })
      .finally(function () {
        if (renameOkBtn) renameOkBtn.disabled = false;
      });
  }

  function setActiveLabel(text, visible) {
    if (!activeLabel) return;
    if (visible) {
      activeLabel.textContent = text;
      activeLabel.classList.remove('hidden');
    } else {
      activeLabel.textContent = '';
      activeLabel.classList.add('hidden');
    }
  }

  function getActiveTradeProfileId(epic) {
    return activeTradeProfileByEpic[epic] || '';
  }

  function getResearchTargetProfileId(epic) {
    var id = researchTargetProfileByEpic[epic];
    if (id && findProfile(epic, id)) return id;
    var activeId = getActiveTradeProfileId(epic);
    return activeId && findProfile(epic, activeId) ? activeId : '';
  }

  function syncResearchBacktestHint(epic, profile) {
    if (!researchBacktestHintEl) return;
    if (profile && profile.name) {
      researchBacktestHintEl.textContent =
        'Simulating saved rules from “' + profile.name + '”. Change strategy on Trade, then pick the profile again.';
    } else if (getProfilesForEpic(epic).length === 0) {
      researchBacktestHintEl.textContent =
        'No profiles yet — use Save as new… on Trade, then pick the profile here.';
    } else {
      researchBacktestHintEl.textContent =
        'Pick a profile to load its saved rules for backtest.';
    }
  }

  /** Research backtest uses saved strategy from disk (Trade tab DOM unchanged). */
  function applyResearchBacktestOverrides(epic, profileId) {
    if (!profileId) {
      setActiveBacktestStrategyOverride(null);
      setActiveBacktestEngineControlsOverride(null);
      syncResearchBacktestHint(epic, null);
      if (typeof window !== 'undefined' && window.dispatchEvent) {
        window.dispatchEvent(new CustomEvent('tiddeli:profile-run-gate-changed'));
      }
      return;
    }
    var profile = findProfile(epic, profileId);
    if (!profile || !profile.strategy) {
      setActiveBacktestStrategyOverride(null);
      setActiveBacktestEngineControlsOverride(null);
      syncResearchBacktestHint(epic, null);
      return;
    }
    setActiveBacktestStrategyOverride(profile.strategy);
    setActiveBacktestEngineControlsOverride(profile.engineControls || null);
    syncResearchBacktestHint(epic, profile);
    if (typeof window !== 'undefined' && window.dispatchEvent) {
      window.dispatchEvent(new CustomEvent('tiddeli:profile-run-gate-changed'));
    }
  }

  function setResearchTargetProfileId(epic, profileId) {
    if (!epic) return;
    if (profileId && findProfile(epic, profileId)) researchTargetProfileByEpic[epic] = profileId;
    else delete researchTargetProfileByEpic[epic];
    applyResearchBacktestOverrides(epic, profileId && findProfile(epic, profileId) ? profileId : '');
    renderResearchProfileSelect(epic);
    renderRunsList(epic);
    setActiveLabelForEpic(epic);
  }

  function getResearchAnalyseGate(epic) {
    epic = epic || getEpic();
    if (!epic) return { allowed: false, message: 'Select an instrument first.' };
    if (getProfilesForEpic(epic).length === 0) {
      return {
        allowed: false,
        message: 'No Trade profiles — create one on Trade (Save as new…), then pick it in step 2.'
      };
    }
    var id = getResearchTargetProfileId(epic);
    if (!id || !findProfile(epic, id)) {
      return { allowed: false, message: 'Pick a Trade profile in step 2 (list below).' };
    }
    return { allowed: true, message: '' };
  }

  function syncBaselineFromStoredProfile(epic) {
    if (!epic) return;
    var id = getActiveTradeProfileId(epic);
    if (!id) {
      delete profileBaselineByEpic[epic];
      syncTradeProfileDirtyUi(epic);
      return;
    }
    var profile = findProfile(epic, id);
    profileBaselineByEpic[epic] = profile ? fingerprintFromProfile(profile) : '';
    if (profile && profile.strategy) syncLiveProbePeriodsFromStrategy(profile.strategy);
    syncTradeProfileDirtyUi(epic);
  }

  function isActiveProfileDirty(epic) {
    if (!epic) return false;
    var activeId = getActiveTradeProfileId(epic);
    if (!activeId) return false;
    var baseline = profileBaselineByEpic[epic];
    if (baseline == null || baseline === '') return false;
    return currentProfileSettingsFingerprint() !== baseline;
  }

  function notifyDirtyBlocked() {
    if (profilesLog) profilesLog(PROFILE_DIRTY_BLOCKED_MSG);
    else if (tradeDirtyMsgEl) {
      tradeDirtyMsgEl.classList.remove('hidden');
    }
  }

  /**
   * Whether live rules and Analyse may run (saved trade profile, not dirty).
   * @returns {{ allowed: boolean, message: string }}
   */
  function getSavedProfileRunGate(epic) {
    epic = epic || getEpic();
    if (!epic) return { allowed: false, message: 'Select an instrument first.' };
    var activeId = getActiveTradeProfileId(epic);
    if (!activeId || !findProfile(epic, activeId)) {
      return { allowed: false, message: PROFILE_REQUIRED_FOR_RUN_MSG };
    }
    if (isActiveProfileDirty(epic)) {
      return { allowed: false, message: PROFILE_DIRTY_BLOCKED_MSG };
    }
    return { allowed: true, message: '' };
  }

  /** True when in-place update is allowed (no attached Research test runs). */
  function activeProfileBlocksInPlaceUpdate(epic) {
    epic = epic || getEpic();
    var activeId = getActiveTradeProfileId(epic);
    if (!activeId) return false;
    return runsForProfile(epic, activeId).length > 0;
  }

  function dirtyStateMessage(epic) {
    epic = epic || getEpic();
    var activeId = getActiveTradeProfileId(epic);
    var runCount = activeId ? runsForProfile(epic, activeId).length : 0;
    if (runCount > 0) {
      var p = activeId ? findProfile(epic, activeId) : null;
      var label = p && p.name ? '"' + p.name + '"' : 'this profile';
      return (
        'Rules differ from ' +
        label +
        '. It has ' +
        runCount +
        ' saved test run' +
        (runCount === 1 ? '' : 's') +
        ' — use Save as new… (choose a new name) or Revert. Update profile is disabled while runs are attached.'
      );
    }
    return PROFILE_DIRTY_MSG_NO_RUNS;
  }

  function suggestedNameForSaveAsNew(epic) {
    epic = epic || getEpic();
    var activeId = getActiveTradeProfileId(epic);
    var profile = activeId ? findProfile(epic, activeId) : null;
    if (profile && profile.name && isActiveProfileDirty(epic) && activeProfileBlocksInPlaceUpdate(epic)) {
      return suggestUniqueProfileName(String(profile.name).trim() + ' v2', epic);
    }
    return defaultProfileDisplayName(epic);
  }

  function syncTradeProfileDirtyUi(epic) {
    epic = epic || getEpic();
    var dirty = isActiveProfileDirty(epic);
    var updateBlockedByRuns = dirty && activeProfileBlocksInPlaceUpdate(epic);
    if (tradeDirtyMsgEl) {
      tradeDirtyMsgEl.classList.toggle('hidden', !dirty);
      if (dirty) tradeDirtyMsgEl.textContent = dirtyStateMessage(epic);
    }
    if (tradeUpdateBtn) {
      tradeUpdateBtn.classList.toggle('hidden', !dirty || updateBlockedByRuns);
      tradeUpdateBtn.disabled = !dirty || !getActiveTradeProfileId(epic) || updateBlockedByRuns;
    }
    if (tradeSaveBtn && dirty) {
      tradeSaveBtn.title = updateBlockedByRuns
        ? 'Required when the loaded profile has test runs — save under a new name to keep history'
        : 'Save current rules, probes, and engine settings as a new named profile (no backtest required)';
    }
    if (tradeRevertBtn) {
      tradeRevertBtn.classList.toggle('hidden', !dirty);
      tradeRevertBtn.disabled = !dirty;
    }
    if (epic) renderList(epic);
    syncTradeOverviewProfile(epic);
    if (typeof window !== 'undefined' && window.dispatchEvent) {
      window.dispatchEvent(new CustomEvent('tiddeli:profile-run-gate-changed', { detail: { epic: epic } }));
    }
  }

  function syncResearchProfileActiveSummary(epic) {
    if (!researchActiveSummaryEl) return;
    var baseCls = 'text-[11px] font-medium font-mono truncate';
    if (!epic) {
      researchActiveSummaryEl.textContent = '2. Trade profile — select an instrument';
      researchActiveSummaryEl.className = baseCls + ' text-slate-500';
      return;
    }
    var id = getResearchTargetProfileId(epic);
    var p = id ? findProfile(epic, id) : null;
    if (p) {
      var metaLine = formatProfileMetaLine(profileMetaParts(epic, p));
      researchActiveSummaryEl.textContent =
        '2. Trade profile · ' + p.name + (metaLine ? ' · ' + metaLine : '');
      researchActiveSummaryEl.className = baseCls + ' text-violet-300/90';
    } else {
      researchActiveSummaryEl.textContent = '2. Trade profile · — select below —';
      researchActiveSummaryEl.className = baseCls + ' text-violet-300/90';
    }
    researchActiveSummaryEl.title = 'Saved rules for backtest — click a row below to change';
  }

  function renderResearchProfileSelect(epic) {
    syncResearchProfileActiveSummary(epic);
    renderProfilesListInto(researchProfilesListEl, epic, {
      selectedId: getResearchTargetProfileId(epic),
      showCustomRow: false,
      researchMode: true
    });
  }

  function setActiveLabelForEpic(epic) {
    if (activeLabel) {
      activeLabel.textContent = '';
      activeLabel.classList.add('hidden');
    }
  }

  function clearBacktestOverrides() {
    setActiveBacktestStrategyOverride(null);
    setActiveBacktestEngineControlsOverride(null);
  }

  function persistActiveTradeProfileId(epic, profileId) {
    if (!epic) return Promise.resolve();
    if (profileId) activeTradeProfileByEpic[epic] = profileId;
    else delete activeTradeProfileByEpic[epic];
    return fetch('/api/config')
      .then(function (r) {
        return r.json();
      })
      .then(function (cfg) {
        var inst = Object.assign({}, (cfg.ui && cfg.ui.instruments && cfg.ui.instruments[epic]) || {});
        if (profileId) inst.activeTradeProfileId = profileId;
        else delete inst.activeTradeProfileId;
        var instrumentsPatch = Object.create(null);
        instrumentsPatch[epic] = inst;
        return fetch('/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ui: { instruments: instrumentsPatch } })
        });
      });
  }

  function syncTradeSaveButton(epic) {
    if (!tradeSaveBtn) return;
    var hasEpic = !!(epic && String(epic).trim());
    tradeSaveBtn.disabled = !hasEpic;
  }

  /** Overview context line — which saved profile is loaded (and whether rules are running it). */
  function syncTradeOverviewProfile(epic) {
    if (!tradeOverviewProfileEl) return;
    epic = epic || getEpic();
    tradeOverviewProfileEl.classList.remove(
      'trade-overview-context-profile--dirty',
      'trade-overview-context-profile--custom',
      'trade-overview-context-profile--running'
    );
    if (!epic) {
      tradeOverviewProfileEl.textContent = '—';
      tradeOverviewProfileEl.classList.add('hidden');
      tradeOverviewProfileEl.removeAttribute('title');
      return;
    }
    var id = getActiveTradeProfileId(epic);
    var p = id ? findProfile(epic, id) : null;
    var dirty = isActiveProfileDirty(epic);
    if (p) {
      tradeOverviewProfileEl.textContent = p.name + (dirty ? ' · unsaved' : '');
      tradeOverviewProfileEl.classList.toggle('trade-overview-context-profile--dirty', dirty);
      if (tradeOverviewRulesRunning) tradeOverviewProfileEl.classList.add('trade-overview-context-profile--running');
      tradeOverviewProfileEl.setAttribute(
        'title',
        dirty
          ? 'Trade profile "' + p.name + '" — Trade tab has unsaved edits vs this saved profile'
          : 'Trade profile "' + p.name + '" — rules and probes use this snapshot when you start rules'
      );
    } else {
      tradeOverviewProfileEl.textContent = 'Custom (not saved)';
      tradeOverviewProfileEl.classList.add('trade-overview-context-profile--custom');
      tradeOverviewProfileEl.setAttribute(
        'title',
        'No saved trade profile loaded — save or load a profile before rules trading'
      );
    }
    tradeOverviewProfileEl.classList.remove('hidden');
  }

  /** Sync Trade profile toolbar (list is the only picker — no duplicate dropdown). */
  function syncTradeProfileActiveSummary(epic) {
    if (!tradeActiveSummaryEl) return;
    var baseCls = 'text-[11px] font-medium font-mono truncate';
    if (!epic) {
      tradeActiveSummaryEl.textContent = 'Trade profiles — select an instrument';
      tradeActiveSummaryEl.className = baseCls + ' text-slate-500';
      return;
    }
    var id = getActiveTradeProfileId(epic);
    var p = id ? findProfile(epic, id) : null;
    if (p) {
      var metaLine = formatProfileMetaLine(profileMetaParts(epic, p));
      tradeActiveSummaryEl.textContent =
        'Trade profiles · loaded ' + p.name + (metaLine ? ' · ' + metaLine : '');
    } else {
      tradeActiveSummaryEl.textContent = 'Trade profiles · Custom (not linked to a saved profile)';
    }
    tradeActiveSummaryEl.className = baseCls + ' text-emerald-300/90';
    tradeActiveSummaryEl.title = rulesBlockProfileApply()
      ? PROFILE_APPLY_BLOCKED_MSG
      : 'Active Trade profile — click a row below to change';
    syncTradeOverviewProfile(epic);
  }

  function renderTradeSelect(epic) {
    syncTradeProfileActiveSummary(epic);
    syncTradeExportButton(epic);
    syncTradeSaveButton(epic);
    renderResearchProfileSelect(epic);
    syncTradeProfileDirtyUi(epic);
  }

  function activateTradeProfile(profile, epic, options) {
    if (!profile || !epic) return false;
    var skipApply = options && options.skipApply;
    var currentActive = getActiveTradeProfileId(epic);
    if (
      !(options && options.forceLoad) &&
      currentActive &&
      currentActive !== profile.id &&
      isActiveProfileDirty(epic)
    ) {
      notifyDirtyBlocked();
      return false;
    }
    if (!skipApply && rulesBlockProfileApply()) {
      notifyProfileApplyBlocked();
      return false;
    }
    if (!skipApply && applyTradeProfile) applyTradeProfile(profile);
    clearBacktestOverrides();
    activeTradeProfileByEpic[epic] = profile.id;
    if (
      (options && options.setResearchTarget) ||
      !researchTargetProfileByEpic[epic] ||
      !findProfile(epic, researchTargetProfileByEpic[epic])
    ) {
      researchTargetProfileByEpic[epic] = profile.id;
    }
    var priorRunId = getActiveTestRunId(epic);
    if (priorRunId) {
      var priorRun = findRun(epic, priorRunId);
      if (!priorRun || priorRun.profileId !== profile.id) {
        delete activeTestRunByEpic[epic];
        persistActiveTestRunId(epic, '');
      }
    }
    applyProfileMarketSnapshotToServer(epic, profile).catch(function () {
      /* Non-fatal: analyse may still use existing server snapshot */
    });
    var run =
      (getActiveTestRunId(epic) ? findRun(epic, getActiveTestRunId(epic)) : null) ||
      latestRunForProfile(epic, profile.id);
    if (run && run.analyseOptions) applyAnalyseOptionsToDom(epic, run.analyseOptions);
    else if (profile.analyseOptions) applyAnalyseOptionsToDom(epic, profile.analyseOptions);
    profileBaselineByEpic[epic] = currentProfileSettingsFingerprint();
    persistActiveTradeProfileId(epic, profile.id).then(function () {
      renderTradeSelect(epic);
      renderList(epic);
      renderRunsList(epic);
      setActiveLabelForEpic(epic);
      syncTradeProfileDirtyUi(epic);
    });
    if (onLoadProfile && !(options && options.skipReport)) onLoadProfile(profile);
    if (onRestoreSavedReport && !(options && options.skipReport)) {
      var toRestore = run && run.savedReport ? run.savedReport : savedReportFromProfile(profile);
      if (toRestore && toRestore.report) {
        if (run) activeTestRunByEpic[epic] = run.id;
        onRestoreSavedReport(toRestore);
      }
    }
    applyResearchBacktestOverrides(epic, getResearchTargetProfileId(epic) || '');
    if (profile.strategy) syncLiveProbePeriodsFromStrategy(profile.strategy);
    return true;
  }

  function clearTradeProfileSelection(epic) {
    if (!epic) return;
    if (isActiveProfileDirty(epic)) {
      notifyDirtyBlocked();
      renderTradeSelect(epic);
      return;
    }
    delete activeTradeProfileByEpic[epic];
    delete profileBaselineByEpic[epic];
    clearBacktestOverrides();
    persistActiveTradeProfileId(epic, '')
      .then(function () {
        return persistActiveTestRunId(epic, '');
      })
      .then(function () {
        renderTradeSelect(epic);
        renderList(epic);
        renderRunsList(epic);
        setActiveLabel('', false);
      });
  }

  function getProfilesForEpic(epic) {
    return profilesByEpic[epic] || [];
  }

  function getRunsForEpic(epic) {
    return runsByEpic[epic] || [];
  }

  function findRun(epic, runId) {
    var list = getRunsForEpic(epic);
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === runId) return list[i];
    }
    return null;
  }

  function runsForProfile(epic, profileId) {
    return getRunsForEpic(epic).filter(function (r) {
      return r.profileId === profileId;
    });
  }

  function latestRunForProfile(epic, profileId) {
    var list = runsForProfile(epic, profileId)
      .slice()
      .sort(function (a, b) {
        return (b.savedAt || 0) - (a.savedAt || 0);
      });
    return list[0] || null;
  }

  function findRunForProfileByDayKey(epic, profileId, key) {
    if (!epic || !profileId || !key) return null;
    var list = runsForProfile(epic, profileId);
    for (var i = 0; i < list.length; i++) {
      var r = list[i];
      if (r.profileId !== profileId) continue;
      if (daySetKey(r.analyseOptions, { analysedDayKeys: r.savedReport && r.savedReport.analysedDayKeys }) === key) {
        return r;
      }
    }
    return null;
  }

  /** Fix duplicate run ids and orphaned profileId on loaded runs (never merge across profiles). */
  function normalizeRunsForEpic(epic) {
    var runs = getRunsForEpic(epic).slice();
    if (!runs.length) return Promise.resolve();
    var profiles = getProfilesForEpic(epic);
    var profileIds = Object.create(null);
    for (var pi = 0; pi < profiles.length; pi++) profileIds[profiles[pi].id] = true;
    var seenIds = Object.create(null);
    var changed = false;
    var out = [];
    for (var i = 0; i < runs.length; i++) {
      var r = Object.assign({}, runs[i]);
      if (!r.profileId || !profileIds[r.profileId]) {
        if (!r.profileId && r.name) {
          var dot = r.name.indexOf(' · ');
          if (dot > 0) {
            var prefix = r.name.slice(0, dot);
            for (var pj = 0; pj < profiles.length; pj++) {
              if (profiles[pj].name === prefix) {
                r.profileId = profiles[pj].id;
                changed = true;
                break;
              }
            }
          }
        }
      }
      if (r.id && seenIds[r.id]) {
        r.id = newRunId();
        changed = true;
      }
      if (r.id) seenIds[r.id] = true;
      out.push(r);
    }
    runsByEpic[epic] = out;
    if (!changed) return Promise.resolve();
    return persistRuns(epic, out);
  }

  function getActiveTestRunId(epic) {
    return activeTestRunByEpic[epic] || '';
  }

  function persistActiveTestRunId(epic, runId) {
    if (!epic) return Promise.resolve();
    if (runId) activeTestRunByEpic[epic] = runId;
    else delete activeTestRunByEpic[epic];
    return fetch('/api/config')
      .then(function (r) {
        return r.json();
      })
      .then(function (cfg) {
        var inst = Object.assign({}, (cfg.ui && cfg.ui.instruments && cfg.ui.instruments[epic]) || {});
        if (runId) inst.activeTestRunId = runId;
        else delete inst.activeTestRunId;
        var instrumentsPatch = Object.create(null);
        instrumentsPatch[epic] = inst;
        return fetch('/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ui: { instruments: instrumentsPatch } })
        });
      });
  }

  /** Dealing hours + day-start mids from server config (for profile save / parity export). */
  function marketSnapshotFromInst(inst) {
    if (!inst || inst.backtestDealingSnapshotAt == null) return null;
    var src = inst.backtestDealingScheduleSource;
    if (src !== 'ig' && src !== 'default' && src !== 'off') return null;
    return {
      is24_7: !!inst.backtestIs24_7,
      dealingWeekLondon: inst.backtestDealingWeekLondon || null,
      dealingScheduleSource: src,
      dealingSnapshotAt: inst.backtestDealingSnapshotAt,
      dayStartByLondonDate: inst.backtestDayStartByLondonDate || {}
    };
  }

  function fetchMarketSnapshotForEpic(epic) {
    if (!epic) return Promise.resolve(null);
    return fetch('/api/config')
      .then(function (r) {
        return r.json();
      })
      .then(function (cfg) {
        var inst = cfg.ui && cfg.ui.instruments && cfg.ui.instruments[epic];
        return marketSnapshotFromInst(inst);
      })
      .catch(function () {
        return null;
      });
  }

  function persistMarketSnapshotToServer(epic, snapshot) {
    if (!epic || !snapshot || typeof snapshot.dealingSnapshotAt !== 'number') {
      return Promise.resolve();
    }
    return fetch('/api/backtest-market-snapshot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ epic: epic, snapshot: snapshot })
    }).then(function (r) {
      if (!r.ok) {
        return r.json().catch(function () { return {}; }).then(function (body) {
          throw new Error((body && body.error) || 'Could not apply market snapshot (HTTP ' + r.status + ')');
        });
      }
    });
  }

  function applyProfileMarketSnapshotToServer(epic, profile) {
    if (!profile || !profile.backtestMarketSnapshot) return Promise.resolve();
    return persistMarketSnapshotToServer(epic, profile.backtestMarketSnapshot);
  }

  function suggestUniqueProfileName(base, epic) {
    var trimmed = (base || '').trim();
    if (!trimmed) return trimmed;
    var profiles = getProfilesForEpic(epic);
    var names = Object.create(null);
    for (var i = 0; i < profiles.length; i++) names[profiles[i].name] = true;
    if (!names[trimmed]) return trimmed;
    var n = 2;
    while (names[trimmed + ' (' + n + ')']) n++;
    return trimmed + ' (' + n + ')';
  }

  /** Next Prof N for this instrument (also counts legacy S{n} prefixes). */
  function nextProfileNumber(epic) {
    var profiles = getProfilesForEpic(epic);
    var max = 0;
    var reProfile = /^Profile\s*(\d+)\b/i;
    var reProf = /^Prof\s*(\d+)\b/i;
    var reS = /^S\s*(\d+)\b/i;
    for (var i = 0; i < profiles.length; i++) {
      var n = profiles[i].name || '';
      var m = reProfile.exec(n) || reProf.exec(n) || reS.exec(n);
      if (m) max = Math.max(max, parseInt(m[1], 10));
    }
    return max + 1;
  }

  function defaultProfileDisplayName(epic) {
    return suggestUniqueProfileName('Profile ' + nextProfileNumber(epic), epic);
  }

  function fetchProfiles() {
    return fetch('/api/config')
      .then(function (r) {
        return r.json();
      })
      .then(function (cfg) {
        profilesByEpic = Object.create(null);
        runsByEpic = Object.create(null);
        activeTradeProfileByEpic = Object.create(null);
        activeTestRunByEpic = Object.create(null);
        var instruments = (cfg.ui && cfg.ui.instruments) || {};
        for (var epic in instruments) {
          if (!Object.prototype.hasOwnProperty.call(instruments, epic)) continue;
          var inst = instruments[epic];
          if (Array.isArray(inst.strategyProfiles) && inst.strategyProfiles.length > 0) {
            profilesByEpic[epic] = inst.strategyProfiles.slice();
          }
          if (Array.isArray(inst.backtestRuns) && inst.backtestRuns.length > 0) {
            runsByEpic[epic] = inst.backtestRuns.slice();
          }
          if (inst.activeTradeProfileId) activeTradeProfileByEpic[epic] = inst.activeTradeProfileId;
          if (inst.activeTestRunId) activeTestRunByEpic[epic] = inst.activeTestRunId;
          if (inst.activeTradeProfileId && !researchTargetProfileByEpic[epic]) {
            researchTargetProfileByEpic[epic] = inst.activeTradeProfileId;
          }
        }
        var repairEpics = [];
        for (var epicKey in runsByEpic) {
          if (Object.prototype.hasOwnProperty.call(runsByEpic, epicKey)) {
            repairEpics.push(normalizeRunsForEpic(epicKey));
          }
        }
        return Promise.all(repairEpics).then(function () {
          var currentEpic = getEpic();
          renderTradeSelect(currentEpic);
          syncBaselineFromStoredProfile(currentEpic);
          applyResearchBacktestOverrides(currentEpic, getResearchTargetProfileId(currentEpic) || '');
          renderList(currentEpic);
          renderRunsList(currentEpic);
          setActiveLabelForEpic(currentEpic);
        });
      })
      .catch(function () {
        var e = getEpic();
        renderTradeSelect(e);
        renderList(e);
        renderRunsList(e);
      });
  }

  function persistBacktestStorage(epic, profiles, runs) {
    var profileList = (profiles != null ? profiles : getProfilesForEpic(epic)).map(normalizeProfileForStorage);
    var runList = runs != null ? runs : getRunsForEpic(epic);
    return fetch('/api/config')
      .then(function (r) {
        return r.json();
      })
      .then(function (cfg) {
        var base = Object.assign({}, (cfg.ui && cfg.ui.instruments && cfg.ui.instruments[epic]) || {});
        delete base.backtestProfiles;
        base.strategyProfiles = profileList;
        base.backtestRuns = runList;
        var instrumentsPatch = Object.create(null);
        instrumentsPatch[epic] = base;
        return fetch('/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ui: { instruments: instrumentsPatch } })
        });
      })
      .then(function (r) {
        if (!r.ok) {
          return r.json().catch(function () { return {}; }).then(function (body) {
            throw new Error((body && body.error) || ('Could not save (HTTP ' + r.status + ')'));
          });
        }
      })
      .then(function () {
        profilesByEpic[epic] = profileList.slice();
        runsByEpic[epic] = runList.slice();
        renderTradeSelect(epic);
        renderList(epic);
        renderRunsList(epic);
        setActiveLabelForEpic(epic);
      });
  }

  function persistProfiles(epic, profiles) {
    return persistBacktestStorage(epic, profiles, getRunsForEpic(epic));
  }

  function persistRuns(epic, runs) {
    return persistBacktestStorage(epic, getProfilesForEpic(epic), runs);
  }

  function applyAnalyseOptionsToDom(epic, options) {
    if (!options) return;
    var fromEl = document.getElementById('testRulesFromDate');
    var toEl = document.getElementById('testRulesToDate');
    if (fromEl) fromEl.value = options.fromDate || '';
    if (toEl) toEl.value = options.toDate || '';
    var daysList = document.getElementById('testRulesDaysList');
    if (daysList) {
      var want = options.selectedDays || [];
      var boxes = daysList.querySelectorAll('input[type="checkbox"]');
      for (var b = 0; b < boxes.length; b++) {
        var cb = boxes[b];
        var val = cb.value || '';
        var pipeIdx = val.indexOf('|');
        var day = pipeIdx >= 0 ? val.slice(0, pipeIdx) : val;
        var itemEpic = pipeIdx >= 0 ? val.slice(pipeIdx + 1) : '';
        if (itemEpic && epic && itemEpic !== epic) continue;
        cb.checked = want.indexOf(day) >= 0;
      }
    }
  }

  function loadProfile(profile, epic, options) {
    activateTradeProfile(profile, epic, options);
  }

  function clearLoadedProfile() {
    clearTradeProfileSelection(getEpic());
  }

  /** Net P/L from the newest test run on this Trade profile (empty if none). */
  function profileLatestPlText(epic, profileId) {
    var latest = latestRunForProfile(epic, profileId);
    var summary = latest ? runReportSummary(latest) : null;
    if (!summary) return '';
    var pl =
      summary.totalGainLossPounds != null ? summary.totalGainLossPounds : summary.totalGainLoss;
    if (pl == null) return '';
    var plStr = formatPlSummary(summary);
    return plStr && plStr !== '—' ? plStr : '';
  }

  /** Saved date, run count, latest-run P/L — shared by summary line and list rows. */
  function profileMetaParts(epic, profile) {
    var dateStr = formatProfileSavedDate(profile.savedAt);
    var runCount = runsForProfile(epic, profile.id).length;
    var plStr = profileLatestPlText(epic, profile.id);
    var plNegative = false;
    if (plStr) {
      var latest = latestRunForProfile(epic, profile.id);
      var summary = latest ? runReportSummary(latest) : null;
      var pl =
        summary && summary.totalGainLossPounds != null
          ? summary.totalGainLossPounds
          : summary && summary.totalGainLoss != null
            ? summary.totalGainLoss
            : null;
      plNegative = pl != null && pl < 0;
    }
    return {
      saved: dateStr ? 'Saved ' + dateStr : '',
      runs: runCount ? runCount + ' run' + (runCount === 1 ? '' : 's') : 'No runs',
      pl: plStr,
      plNegative: plNegative
    };
  }

  function formatProfileMetaLine(parts) {
    var bits = [];
    if (parts.saved) bits.push(parts.saved);
    bits.push(parts.runs);
    if (parts.pl) bits.push(parts.pl);
    return bits.join(' · ');
  }

  /** Second line under profile name in the Trade list (same text as loaded summary meta). */
  function profileMetaSublineHtml(epic, profile) {
    var parts = profileMetaParts(epic, profile);
    if (parts.pl) {
      var head = [];
      if (parts.saved) head.push(escapeHtml(parts.saved));
      head.push(escapeHtml(parts.runs));
      return (
        '<span class="font-mono text-[10px] text-slate-500">' +
        head.join(' · ') +
        ' · </span><span class="font-mono text-[10px] ' +
        (parts.plNegative ? 'text-red-400' : 'text-emerald-400') +
        '">' +
        escapeHtml(parts.pl) +
        '</span>'
      );
    }
    return (
      '<span class="font-mono text-[10px] text-slate-500">' +
      escapeHtml(formatProfileMetaLine(parts)) +
      '</span>'
    );
  }

  function renderCustomProfileRow(epic, activeProfileId, profileApplyLocked) {
    var customSelected = !activeProfileId;
    return (
      '<li class="group flex items-center gap-0.5 rounded px-1 py-0.5 ' +
      (customSelected ? 'bg-sky-900/40 ring-1 ring-sky-600/40' : 'hover:bg-slate-800/60') +
      '">' +
      '<button type="button" class="flex-1 min-w-0 text-left" data-profile-custom="1" title="Keep manual rule edits without loading a saved profile">' +
      '<span class="text-slate-300 font-mono text-[10px] block truncate">Custom (manual edits)</span>' +
      '<span class="font-mono text-[10px] text-slate-500">Save as new… to store current rules</span>' +
      '</button></li>'
    );
  }

  /**
   * Shared Trade profile list (Trade tab = load onto Trade; Research = backtest target).
   * @param {HTMLElement|null} container
   * @param {string} epic
   * @param {{ selectedId?: string, showCustomRow?: boolean, researchMode?: boolean }} opts
   */
  function renderProfilesListInto(container, epic, opts) {
    if (!container) return;
    opts = opts || {};
    var profiles = getProfilesForEpic(epic);
    var selectedId = opts.selectedId || '';
    var researchMode = !!opts.researchMode;
    var profileApplyLocked = !researchMode && rulesBlockProfileApply();
    var html = '';
    if (opts.showCustomRow) {
      html += renderCustomProfileRow(epic, selectedId, profileApplyLocked);
    }
    if (profiles.length === 0) {
      html +=
        '<li class="text-slate-500 text-[11px] py-1">No Trade profiles — use Save as new… on Trade.</li>';
      container.innerHTML = html;
      return;
    }
    html += profiles
      .slice()
      .sort(function (a, b) {
        return (b.savedAt || 0) - (a.savedAt || 0);
      })
      .map(function (p) {
        var selected = p.id === selectedId;
        var loadAttr = researchMode ? 'data-profile-research' : 'data-profile-load';
        var rowTitle = researchMode
          ? 'Use this Trade profile for backtest'
          : profileApplyLocked
            ? PROFILE_APPLY_BLOCKED_MSG
            : 'Load this profile onto Trade';
        var subHtml = profileMetaSublineHtml(epic, p);
        return (
          '<li class="group flex items-center gap-0.5 rounded px-1 py-0.5 ' +
          (selected ? 'bg-sky-900/40 ring-1 ring-sky-600/40' : 'hover:bg-slate-800/60') +
          '">' +
          '<button type="button" class="flex-1 min-w-0 text-left' +
          (!researchMode && profileApplyLocked && !selected ? ' opacity-50 cursor-not-allowed' : '') +
          '" ' +
          loadAttr +
          '="' +
          escapeHtml(p.id) +
          '"' +
          (!researchMode && profileApplyLocked && !selected ? ' disabled' : '') +
          ' title="' +
          escapeHtml(rowTitle) +
          '">' +
          '<span class="text-slate-300 font-mono text-[10px] block truncate">' +
          escapeHtml(p.name) +
          '</span>' +
          subHtml +
          '</button>' +
          '<button type="button" class="shrink-0 px-1 py-0.5 rounded text-[10px] bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-slate-200 opacity-70 group-hover:opacity-100" data-profile-export="' +
          escapeHtml(p.id) +
          '" data-profile-export-name="' +
          escapeHtml(p.name || '') +
          '" title="Export “' +
          escapeHtml(p.name || 'profile') +
          '” (.tiddeli-profile.json) — does not change what is loaded on Trade">↓</button>' +
          '<button type="button" class="shrink-0 px-1 py-0.5 rounded text-[10px] bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-slate-200 opacity-70 group-hover:opacity-100" data-profile-rename="' +
          escapeHtml(p.id) +
          '" title="Rename Trade profile">✎</button>' +
          '<button type="button" class="shrink-0 px-1 py-0.5 rounded text-[10px] bg-slate-800 hover:bg-red-900/50 text-slate-400 hover:text-red-300 opacity-70 group-hover:opacity-100" data-profile-delete="' +
          escapeHtml(p.id) +
          '" title="Delete Trade profile">×</button>' +
          '</li>'
        );
      })
      .join('');
    container.innerHTML = html;
  }

  function renderList(epic) {
    if (!listEl) return;
    renderProfilesListInto(listEl, epic, {
      selectedId: getActiveTradeProfileId(epic),
      showCustomRow: true,
      researchMode: false
    });
    syncTradeProfileActiveSummary(epic);
  }

  function getRunsListScope() {
    try {
      var stored = localStorage.getItem(RUNS_LIST_SCOPE_STORAGE_KEY);
      if (stored === 'profile') return 'profile';
    } catch (_e) {
      /* ignore */
    }
    return 'all';
  }

  function syncRunsListScopeRadios() {
    var scope = getRunsListScope();
    if (runsListScopeAllEl) runsListScopeAllEl.checked = scope === 'all';
    if (runsListScopeProfileEl) runsListScopeProfileEl.checked = scope === 'profile';
  }

  function profileNameForRun(epic, run) {
    if (!run || !run.profileId) return '';
    var p = findProfile(epic, run.profileId);
    return p && p.name ? p.name : '';
  }

  function renderRunListItemHtml(run, epic, activeRunId, showProfileName) {
    var selected = run.id === activeRunId;
    var summary = runReportSummary(run);
    var pl =
      summary && (summary.totalGainLossPounds != null ? summary.totalGainLossPounds : summary.totalGainLoss);
    var plCls = pl != null && pl < 0 ? 'text-red-400' : 'text-emerald-400';
    var plStr = pl != null ? formatPlSummary(summary) : '';
    var profileLine = '';
    if (showProfileName) {
      var pName = profileNameForRun(epic, run);
      if (pName) {
        profileLine =
          '<span class="text-slate-500 font-mono text-[10px] block truncate">' + escapeHtml(pName) + '</span>';
      }
    }
    return (
      '<li class="group flex items-center gap-0.5 rounded px-1 py-0.5 ' +
      (selected ? 'bg-sky-900/40 ring-1 ring-sky-600/40' : 'hover:bg-slate-800/60') +
      '">' +
      '<button type="button" class="flex-1 min-w-0 text-left" data-run-load="' +
      escapeHtml(run.id) +
      '" title="Open this test run report">' +
      profileLine +
      '<span class="text-slate-300 font-mono text-[10px] block truncate">' +
      escapeHtml(run.name) +
      '</span>' +
      (plStr && plStr !== '—'
        ? '<span class="font-mono text-[10px] ' + plCls + '">' + escapeHtml(plStr) + '</span>'
        : '') +
      '</button>' +
      '<button type="button" class="shrink-0 px-1 py-0.5 rounded text-[10px] bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-slate-200 opacity-70 group-hover:opacity-100" data-run-rename="' +
      escapeHtml(run.id) +
      '" title="Rename test run">✎</button>' +
      '<button type="button" class="shrink-0 px-1 py-0.5 rounded text-[10px] bg-slate-800 hover:bg-red-900/50 text-slate-400 hover:text-red-300 opacity-70 group-hover:opacity-100" data-run-delete="' +
      escapeHtml(run.id) +
      '" title="Delete test run">×</button>' +
      '</li>'
    );
  }

  function renderRunsList(epic) {
    if (!runsListEl) return;
    var scope = getRunsListScope();
    if (runsListHintEl) {
      runsListHintEl.textContent =
        scope === 'profile'
          ? 'Runs for the highlighted profile — click a row to open; ✎ rename, × delete.'
          : 'All saved runs for this instrument — click a row to open; ✎ rename, × delete.';
    }
    if (!epic) {
      runsListEl.innerHTML =
        '<li class="text-slate-500 text-[11px] py-1">Select an instrument first.</li>';
      return;
    }
    var profileId = getResearchTargetProfileId(epic);
    if (scope === 'profile' && !profileId) {
      runsListEl.innerHTML =
        '<li class="text-slate-500 text-[11px] py-1">Select a profile above to list its test runs.</li>';
      return;
    }
    var profile = profileId ? findProfile(epic, profileId) : null;
    var runs =
      scope === 'profile'
        ? runsForProfile(epic, profileId)
        : getRunsForEpic(epic);
    runs = runs
      .slice()
      .sort(function (a, b) {
        return (b.savedAt || 0) - (a.savedAt || 0);
      });
    if (runs.length === 0) {
      runsListEl.innerHTML =
        '<li class="text-slate-500 text-[11px] py-1">' +
        (scope === 'profile'
          ? 'No test runs for ' +
            escapeHtml(profile ? profile.name : 'profile') +
            ' — run Analyse to attach one.'
          : 'No saved test runs for this instrument — run Analyse to save one.') +
        '</li>';
      return;
    }
    var activeRunId = getActiveTestRunId(epic);
    var showProfileName = scope === 'all';
    runsListEl.innerHTML = runs
      .map(function (run) {
        return renderRunListItemHtml(run, epic, activeRunId, showProfileName);
      })
      .join('');
  }

  function findProfile(epic, id) {
    var list = getProfilesForEpic(epic);
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) return list[i];
    }
    return null;
  }

  /** Overwrite the active trade profile with current rules and engine settings. */
  function updateActiveProfileInPlace(epic) {
    if (!epic) return Promise.reject(new Error('Select an instrument first'));
    var id = getActiveTradeProfileId(epic);
    if (!id) return Promise.reject(new Error('No active trade profile'));
    var profile = findProfile(epic, id);
    if (!profile) return Promise.reject(new Error('Profile not found'));
    var attachedRuns = runsForProfile(epic, id).length;
    if (attachedRuns > 0) {
      return Promise.reject(
        new Error(
          'Profile "' +
            profile.name +
            '" has ' +
            attachedRuns +
            ' saved test run' +
            (attachedRuns === 1 ? '' : 's') +
            '. Use Save as new… with a new name instead of updating in place.'
        )
      );
    }
    var strategy = captureBacktestStrategySnapshot();
    var engineControls = captureEngineControlsSnapshot();
    var profiles = getProfilesForEpic(epic).slice();
    var idx = -1;
    for (var i = 0; i < profiles.length; i++) {
      if (profiles[i].id === id) {
        idx = i;
        break;
      }
    }
    if (idx < 0) return Promise.reject(new Error('Profile not found'));
    var next = Object.assign({}, profiles[idx], {
      strategy: strategy,
      engineControls: engineControls,
      savedAt: Date.now()
    });
    return fetchMarketSnapshotForEpic(epic).then(function (snap) {
      if (snap) next.backtestMarketSnapshot = snap;
      profiles[idx] = next;
      return persistProfiles(epic, profiles).then(function () {
        profileBaselineByEpic[epic] = currentProfileSettingsFingerprint();
        syncTradeProfileDirtyUi(epic);
        renderTradeSelect(epic);
        syncLiveProbePeriodsFromStrategy(strategy);
        if (profilesLog) profilesLog('Updated profile "' + next.name + '"');
        return next;
      });
    });
  }

  function revertActiveProfile(epic) {
    if (!epic) return false;
    var id = getActiveTradeProfileId(epic);
    if (!id) return false;
    var profile = findProfile(epic, id);
    if (!profile) return false;
    if (rulesBlockProfileApply()) {
      notifyProfileApplyBlocked();
      return false;
    }
    return activateTradeProfile(profile, epic, { forceLoad: true });
  }

  function saveCurrentProfile(name, payload) {
    var epic = getEpic();
    if (!epic) return Promise.reject(new Error('Select an instrument first'));
    var strategy = captureBacktestStrategySnapshot();
    var engineControls = captureEngineControlsSnapshot();
    var displayName = name.trim() || defaultProfileDisplayName(epic);
    var profile = {
      id: newProfileId(),
      name: displayName,
      savedAt: Date.now(),
      strategy: strategy,
      engineControls: engineControls
    };
    return fetchMarketSnapshotForEpic(epic).then(function (snap) {
      if (snap) profile.backtestMarketSnapshot = snap;
      var profiles = getProfilesForEpic(epic).slice();
      profiles.push(profile);
      return persistProfiles(epic, profiles).then(function () {
        var activated = activateTradeProfile(profile, epic, {
          skipApply: true,
          skipReport: true,
          forceLoad: true,
          setResearchTarget: true
        });
        if (!activated) {
          return Promise.reject(new Error('Saved profile could not be set active on Trade'));
        }
        var normalized = normalizeSavePayload(payload);
        if (normalized && normalized.report) {
          return upsertTestRun(epic, profile.id, payload).then(function () {
            return profile;
          });
        }
        return profile;
      });
    });
  }

  /** Create or update a test run attached to a strategy profile (same day set → replace run). */
  function upsertTestRun(epic, profileId, payload, opts) {
    opts = opts || {};
    var normalized = normalizeSavePayload(payload);
    if (!epic || !profileId || !normalized || !normalized.report) return Promise.resolve(null);
    var savedReport = buildSavedReportSnapshot(normalized);
    if (!savedReport) return Promise.resolve(null);
    var profile = findProfile(epic, profileId);
    if (!profile) return Promise.resolve(null);
    var analyseOptions = captureAnalyseOptionsFromDom(epic);
    var btDirs = getRulesForBacktest();
    if (btDirs && btDirs.backtestRuleSets && btDirs.backtestRuleSets.length) {
      analyseOptions.backtestRuleSets = btDirs.backtestRuleSets.slice();
    }
    var key = daySetKey(analyseOptions, normalized);
    var customName = opts.runName != null ? String(opts.runName).trim() : '';
    var runName =
      customName || formatTestRunName(profile.name, analyseOptions, normalized.report, normalized);
    var runs = getRunsForEpic(epic).slice();
    var existing = findRunForProfileByDayKey(epic, profileId, key);
    if (existing && existing.profileId !== profileId) existing = null;
    var runId = existing ? existing.id : newRunId();
    var runPatch = {
      id: runId,
      profileId: profileId,
      name: runName,
      savedAt: Date.now(),
      analyseOptions: analyseOptions,
      savedReport: savedReport,
      lastResult: summaryFromReport(savedReport.report, savedReport.runAt)
    };
    if (existing) {
      var updated = false;
      for (var ri = 0; ri < runs.length; ri++) {
        if (runs[ri].id === existing.id && runs[ri].profileId === profileId) {
          runs[ri] = Object.assign({}, runs[ri], runPatch);
          updated = true;
          break;
        }
      }
      if (!updated) {
        runId = newRunId();
        runPatch.id = runId;
        runs.push(runPatch);
      }
    } else {
      runs.push(runPatch);
    }
    var profiles = getProfilesForEpic(epic).slice();
    return fetchMarketSnapshotForEpic(epic).then(function (snap) {
      if (snap) {
        for (var pj = 0; pj < profiles.length; pj++) {
          if (profiles[pj].id === profileId) {
            profiles[pj] = Object.assign({}, profiles[pj], { backtestMarketSnapshot: snap });
            break;
          }
        }
      }
      return persistBacktestStorage(epic, profiles, runs).then(function () {
        activeTestRunByEpic[epic] = runId;
        return persistActiveTestRunId(epic, runId).then(function () {
          renderRunsList(epic);
          syncTradeProfileDirtyUi(epic);
          return findRun(epic, runId);
        });
      });
    });
  }

  function updateProfileResult(epic, profileId, payload) {
    return upsertTestRun(epic, profileId, payload);
  }

  function deleteProfile(epic, id, opts) {
    opts = opts || {};
    var profiles = getProfilesForEpic(epic).filter(function (p) {
      return p.id !== id;
    });
    var runs = getRunsForEpic(epic).filter(function (r) {
      return r.profileId !== id;
    });
    var wasActive = getActiveTradeProfileId(epic) === id;
    if (wasActive) {
      delete activeTradeProfileByEpic[epic];
      delete activeTestRunByEpic[epic];
      delete profileBaselineByEpic[epic];
      clearBacktestOverrides();
    }
    return persistBacktestStorage(epic, profiles, runs).then(function () {
      var refresh = Promise.resolve();
      if (wasActive) {
        refresh = persistActiveTradeProfileId(epic, '')
          .then(function () {
            return persistActiveTestRunId(epic, '');
          })
          .then(function () {
            setActiveLabel('', false);
            syncTradeProfileDirtyUi(epic);
          });
      }
      return refresh.then(function () {
        if (researchTargetProfileByEpic[epic] === id) {
          delete researchTargetProfileByEpic[epic];
          applyResearchBacktestOverrides(epic, '');
        }
        renderTradeSelect(epic);
        renderResearchProfileSelect(epic);
        renderList(epic);
        renderRunsList(epic);
        if (!wasActive) setActiveLabelForEpic(epic);
        syncTradeExportButton(epic);
        if (opts.hadUnsavedEdits && profilesLog) {
          profilesLog('Profile deleted. Current Trade rules kept as Custom (not saved).');
        }
      });
    });
  }

  function renameProfile(epic, id, newName) {
    var trimmed = (newName || '').trim();
    if (!trimmed) return Promise.reject(new Error('Enter a profile name'));
    if (profileNameTaken(epic, trimmed, id)) {
      return Promise.reject(new Error('Another profile already uses that name'));
    }
    var profiles = getProfilesForEpic(epic).slice();
    var idx = -1;
    for (var i = 0; i < profiles.length; i++) {
      if (profiles[i].id === id) idx = i;
    }
    if (idx < 0) return Promise.reject(new Error('Profile not found'));
    profiles[idx] = Object.assign({}, profiles[idx], { name: trimmed });
    return persistProfiles(epic, profiles);
  }

  /** Update display name on one saved test run (report data unchanged). */
  function renameTestRun(epic, runId, newName) {
    var trimmed = (newName || '').trim();
    if (!trimmed) return Promise.reject(new Error('Enter a test run name'));
    if (!findRun(epic, runId)) return Promise.reject(new Error('Test run not found'));
    var runs = getRunsForEpic(epic).slice();
    var found = false;
    for (var i = 0; i < runs.length; i++) {
      if (runs[i].id === runId) {
        runs[i] = Object.assign({}, runs[i], { name: trimmed });
        found = true;
        break;
      }
    }
    if (!found) return Promise.reject(new Error('Test run not found'));
    return persistRuns(epic, runs);
  }

  /** Remove one test run from storage; clears active run if it was selected. */
  function deleteTestRun(epic, runId) {
    if (!findRun(epic, runId)) return Promise.reject(new Error('Test run not found'));
    var wasActive = getActiveTestRunId(epic) === runId;
    var runs = getRunsForEpic(epic).filter(function (r) {
      return r.id !== runId;
    });
    return persistRuns(epic, runs).then(function () {
      if (wasActive) {
        delete activeTestRunByEpic[epic];
        return persistActiveTestRunId(epic, '').then(function () {
          setActiveLabelForEpic(epic);
        });
      }
    }).then(function () {
      renderRunsList(epic);
      renderList(epic);
      syncTradeProfileDirtyUi(epic);
    });
  }

  function setImportError(msg) {
    if (!importErrorEl) return;
    if (msg) {
      importErrorEl.textContent = msg;
      importErrorEl.classList.remove('hidden');
    } else {
      importErrorEl.textContent = '';
      importErrorEl.classList.add('hidden');
    }
  }

  function hideImportModal() {
    pendingImport = null;
    setImportError('');
    if (importModal) {
      importModal.classList.add('hidden');
      importModal.setAttribute('aria-hidden', 'true');
    }
  }

  function showImportModal(parsed, epic) {
    if (!parsed || !parsed.ok || !parsed.profile) return;
    pendingImport = {
      epic: epic,
      envelope: parsed.envelope,
      profile: parsed.profile,
      warnings: parsed.warnings || []
    };
    var sourceName =
      parsed.envelope && parsed.envelope.source && parsed.envelope.source.instrumentName
        ? parsed.envelope.source.instrumentName
        : null;
    var suggested = suggestUniqueProfileName(
      defaultImportedProfileName(parsed.profile, sourceName),
      epic
    );
    if (importPreviewEl) {
      var lines = describeImportPreview(parsed.envelope, parsed.profile, epic);
      importPreviewEl.innerHTML = lines
        .map(function (line) {
          return '<li>' + escapeHtml(line) + '</li>';
        })
        .join('');
    }
    if (importWarningsEl) {
      if (pendingImport.warnings.length > 0) {
        importWarningsEl.innerHTML = pendingImport.warnings
          .map(function (w) {
            return '<li>' + escapeHtml(w) + '</li>';
          })
          .join('');
        importWarningsEl.classList.remove('hidden');
      } else {
        importWarningsEl.innerHTML = '';
        importWarningsEl.classList.add('hidden');
      }
    }
    if (importNameInput) {
      importNameInput.value = suggested;
      importNameInput.disabled = false;
    }
    if (importActivateCheck) importActivateCheck.checked = true;
    setImportError('');
    if (importModal) {
      importModal.classList.remove('hidden');
      importModal.setAttribute('aria-hidden', 'false');
    }
    if (importNameInput) {
      setTimeout(function () {
        importNameInput.focus();
        importNameInput.select();
      }, 0);
    }
  }

  function importProfileFromPending() {
    if (!pendingImport) return Promise.reject(new Error('Nothing to import'));
    var epic = pendingImport.epic || getEpic();
    if (!epic) return Promise.reject(new Error('Select an instrument first'));
    var name = importNameInput ? importNameInput.value : '';
    var trimmed = (name || '').trim();
    if (!trimmed) return Promise.reject(new Error('Enter a profile name'));
    if (profileNameTaken(epic, trimmed)) {
      return Promise.reject(new Error('Another profile already uses that name'));
    }
    var sourceName =
      pendingImport.envelope && pendingImport.envelope.source
        ? pendingImport.envelope.source.instrumentName
        : null;
    var profile = prepareImportedProfile(pendingImport.profile, {
      name: trimmed,
      sourceInstrumentName: sourceName
    });
    var profiles = getProfilesForEpic(epic).slice();
    profiles.push(profile);
    var activate = !!(importActivateCheck && importActivateCheck.checked);
    if (activate && rulesBlockProfileApply()) {
      return Promise.reject(new Error(PROFILE_APPLY_BLOCKED_MSG));
    }
    return persistProfiles(epic, profiles).then(function () {
      if (activate) {
        activateTradeProfile(profile, epic, { skipApply: false, skipReport: false });
      } else {
        renderTradeSelect(epic);
        renderList(epic);
      }
      return profile;
    });
  }

  function handleImportFileSelected(file) {
    var epic = getEpic();
    if (!epic) {
      if (activeLabel) {
        activeLabel.textContent = 'Select an instrument first';
        activeLabel.classList.remove('hidden');
      }
      return;
    }
    readProfileImportFile(file)
      .then(function (text) {
        return parseProfileImportText(text);
      })
      .then(function (parsed) {
        if (!parsed.ok) {
          if (activeLabel) {
            activeLabel.textContent = parsed.error || 'Invalid profile file';
            activeLabel.classList.remove('hidden');
          }
          return;
        }
        showImportModal(parsed, epic);
      })
      .catch(function (err) {
        if (activeLabel) {
          activeLabel.textContent = err && err.message ? err.message : 'Import failed';
          activeLabel.classList.remove('hidden');
        }
      });
  }

  function promptSaveAfterAnalyse(payload, epicOverride) {
    var normalized = normalizeSavePayload(payload);
    if (!normalized || !normalized.report) return;
    var epic = epicOverride || getEpic();
    if (!epic) return;
    var report = normalized.report;
    var analyseOptions = captureAnalyseOptionsFromDom(epic);
    var runLabel = formatTestRunName('(new profile)', analyseOptions, report, normalized);
    showSaveModal({
      epic: epic,
      payload: normalized,
      suggestedName: defaultProfileDisplayName(epic),
      summary: (runLabel ? 'Test run: ' + runLabel + '\n' : '') + formatReportSummary(report),
      intro:
        'Save a new Trade profile, then attach this test run to it. Import/export carries the Trade profile rules only.'
    });
  }

  /** Line shown in backtest result modal — Research step 2 profile that supplied rules. */
  function researchBacktestProfileLine(epic) {
    var targetId = getResearchTargetProfileId(epic);
    if (!targetId) {
      return 'Simulated rules: no trade profile selected (Research step 2)';
    }
    var p = findProfile(epic, targetId);
    if (!p) return 'Simulated rules: trade profile not found (id ' + targetId + ')';
    return 'Simulated rules: trade profile "' + p.name + '"';
  }

  /**
   * Outcome after analyse for result modal + optional save prompt.
   * @returns {{ kind: 'none'|'unchanged'|'save_new'|'update_run'|'save_copy', epic?: string, normalized?: object, profileName?: string, profileId?: string, profileLine?: string, runLabel?: string, suggestedName?: string, detail?: string, comment?: string }}
   */
  function getAnalyseProfileOutcome(payload, epicOverride) {
    var normalized = normalizeSavePayload(payload);
    if (!normalized || !normalized.report) return { kind: 'none' };
    var report = normalized.report;
    var epic = epicOverride || getEpic();
    if (!epic) return { kind: 'none' };
    var detail = formatReportDetailForModal(report);
    var profileLine = researchBacktestProfileLine(epic);
    var targetId = getResearchTargetProfileId(epic);
    if (!targetId) {
      return {
        kind: 'save_new',
        epic: epic,
        normalized: normalized,
        profileLine: profileLine,
        detail: detail,
        comment:
          'No profile selected for test runs. After OK you can save rules + this run as a new profile (e.g. Profile N).'
      };
    }
    var profile = findProfile(epic, targetId);
    if (!profile) {
      return {
        kind: 'save_new',
        epic: epic,
        normalized: normalized,
        profileLine: profileLine,
        detail: detail,
        comment:
          'No profile selected for test runs. After OK you can save rules + this run as a new profile (e.g. Profile N).'
      };
    }
    var dirtyNote = '';
    if (targetId === getActiveTradeProfileId(epic) && isActiveProfileDirty(epic)) {
      dirtyNote =
        runsForProfile(epic, profile.id).length > 0
          ? ' Note: Trade rules differ — use Save as new… so test runs stay tied to the previous saved rules.'
          : ' Note: Trade rules differ from the saved profile — consider Update profile so the name matches what you tested.';
    }
    var analyseOptions = captureAnalyseOptionsFromDom(epic);
    var runLabel = formatTestRunName(profile.name, analyseOptions, report, normalized);
    var key = daySetKey(analyseOptions, normalized);
    var existingRun = findRunForProfileByDayKey(epic, profile.id, key);
    var compareRun = existingRun || latestRunForProfile(epic, profile.id);
    if (compareRun && !runResultDiffers(compareRun, report)) {
      return {
        kind: 'unchanged',
        epic: epic,
        normalized: normalized,
        profileName: profile.name,
        profileId: profile.id,
        profileLine: profileLine,
        runLabel: runLabel,
        detail: detail,
        comment:
          'Results match an existing run on "' +
          profile.name +
          '". Confirm the name below to refresh the saved run, or skip save.' +
          dirtyNote
      };
    }
    return {
      kind: 'update_run',
      epic: epic,
      normalized: normalized,
      profileName: profile.name,
      profileId: profile.id,
      profileLine: profileLine,
      runLabel: runLabel,
      detail: detail,
      comment:
        'Attach this result to "' +
        profile.name +
        '". Confirm or edit the test run name below, then save (same day set replaces the previous run on this profile only).' +
        dirtyNote
    };
  }

  function applyAnalyseProfileOutcome(outcome) {
    /* Saving runs happens only after the user confirms the name in the result modal. */
    return Promise.resolve();
  }

  function followUpSaveAfterAnalyseOutcome(outcome, runNameOverride) {
    if (!outcome || outcome.kind === 'none') return;
    if (outcome.kind === 'save_new') {
      promptSaveAfterAnalyse(outcome.normalized, outcome.epic);
      return;
    }
    if (
      (outcome.kind === 'update_run' || outcome.kind === 'unchanged') &&
      outcome.epic &&
      outcome.profileId &&
      outcome.normalized
    ) {
      var runName = (runNameOverride != null ? String(runNameOverride).trim() : '') || outcome.runLabel || '';
      upsertTestRun(outcome.epic, outcome.profileId, outcome.normalized, { runName: runName })
        .then(function () {
          var msg =
            'Test run saved on ' +
            (outcome.profileName || 'profile') +
            (runName ? ': ' + runName : '');
          if (profilesLog) profilesLog(msg);
          else if (activeLabel) {
            activeLabel.textContent = msg;
            activeLabel.classList.remove('hidden');
          }
          setActiveLabelForEpic(outcome.epic);
          if (onRestoreSavedReport && outcome.normalized && outcome.normalized.report) {
            var snap = buildSavedReportSnapshot(outcome.normalized);
            if (snap) onRestoreSavedReport(snap);
          }
        })
        .catch(function (err) {
          var emsg = err && err.message ? err.message : 'Could not update test run on profile';
          if (profilesLog) profilesLog(emsg);
        });
      return;
    }
    if (outcome.kind === 'save_copy') {
      showSaveModal({
        epic: outcome.epic,
        payload: outcome.normalized,
        suggestedName: outcome.suggestedName || defaultProfileDisplayName(outcome.epic),
        summary: formatReportSummary(outcome.normalized.report),
        intro:
          'Save as a new Trade profile. The active profile "' +
          outcome.profileName +
          '" is unchanged.'
      });
    }
  }

  function promptSaveAfterAnalyseIfNeeded(payload, epicOverride) {
    var outcome = getAnalyseProfileOutcome(payload, epicOverride);
    applyAnalyseProfileOutcome(outcome);
    return outcome;
  }

  /** Open save modal for a new profile (config only unless payload includes a backtest report). */
  function openSaveCurrentProfileModal() {
    if (!getEpic()) {
      if (profilesLog) profilesLog('Select an instrument first');
      else if (activeLabel) {
        activeLabel.textContent = 'Select an instrument first';
        activeLabel.classList.remove('hidden');
      }
      return;
    }
    var epic = getEpic();
    var intro =
      'Save current rules, probes, and engine settings as a Trade profile (no test run unless you analysed first).';
    if (activeProfileBlocksInPlaceUpdate(epic) && isActiveProfileDirty(epic)) {
      intro =
        'The loaded profile already has saved test runs — pick a new name below. The old profile and its runs stay unchanged.';
    }
    showSaveModal({
      epic: epic,
      suggestedName: epic ? suggestedNameForSaveAsNew(epic) : '',
      intro: intro
    });
  }

  if (saveBtn) saveBtn.addEventListener('click', openSaveCurrentProfileModal);
  if (tradeSaveBtn) tradeSaveBtn.addEventListener('click', openSaveCurrentProfileModal);
  if (tradeUpdateBtn) {
    tradeUpdateBtn.addEventListener('click', function () {
      var epic = getEpic();
      if (!epic) return;
      var activeId = getActiveTradeProfileId(epic);
      var profile = activeId ? findProfile(epic, activeId) : null;
      if (!profile) return;
      if (runsForProfile(epic, activeId).length > 0) {
        if (profilesLog) profilesLog(dirtyStateMessage(epic));
        return;
      }
      var confirmMsg =
        'Overwrite saved profile "' +
        profile.name +
        '" with your current rules and engine settings?\n\nThe previous saved strategy will be replaced.';
      if (typeof window !== 'undefined' && window.confirm && !window.confirm(confirmMsg)) return;
      tradeUpdateBtn.disabled = true;
      updateActiveProfileInPlace(epic)
        .catch(function (err) {
          if (profilesLog) profilesLog(err && err.message ? err.message : 'Could not update profile');
        })
        .finally(function () {
          tradeUpdateBtn.disabled = false;
          syncTradeProfileDirtyUi(epic);
        });
    });
  }
  if (tradeRevertBtn) {
    tradeRevertBtn.addEventListener('click', function () {
      var epic = getEpic();
      if (!epic) return;
      revertActiveProfile(epic);
    });
  }
  function onRunsListScopeChange(scope) {
    try {
      localStorage.setItem(RUNS_LIST_SCOPE_STORAGE_KEY, scope === 'profile' ? 'profile' : 'all');
    } catch (_e) {
      /* ignore */
    }
    syncRunsListScopeRadios();
    renderRunsList(getEpic());
  }
  if (runsListScopeAllEl) {
    runsListScopeAllEl.addEventListener('change', function () {
      if (runsListScopeAllEl.checked) onRunsListScopeChange('all');
    });
  }
  if (runsListScopeProfileEl) {
    runsListScopeProfileEl.addEventListener('change', function () {
      if (runsListScopeProfileEl.checked) onRunsListScopeChange('profile');
    });
  }
  syncRunsListScopeRadios();

  if (researchProfilesListEl) {
    researchProfilesListEl.addEventListener('click', function (e) {
      var epic = getEpic();
      if (!epic) return;
      var t = e.target;
      if (!t || !t.getAttribute) return;
      var renameId = t.getAttribute('data-profile-rename');
      if (!renameId && t.closest) {
        var renameBtn = t.closest('[data-profile-rename]');
        if (renameBtn) renameId = renameBtn.getAttribute('data-profile-rename');
      }
      var exportId = t.getAttribute('data-profile-export');
      if (!exportId && t.closest) {
        var exportBtn = t.closest('[data-profile-export]');
        if (exportBtn) exportId = exportBtn.getAttribute('data-profile-export');
      }
      if (exportId) {
        e.preventDefault();
        e.stopPropagation();
        var exportBtnResearch = t.closest ? t.closest('[data-profile-export]') : null;
        var listLabelResearch = exportBtnResearch
          ? exportBtnResearch.getAttribute('data-profile-export-name')
          : null;
        exportProfileById(epic, exportId, listLabelResearch).catch(function (err) {
          notifyProfileUser(err && err.message ? err.message : 'Export failed');
        });
        return;
      }
      if (renameId) {
        var profileToRename = findProfile(epic, renameId);
        if (profileToRename) showRenameModal(epic, profileToRename);
        return;
      }
      var delId = t.getAttribute('data-profile-delete');
      if (!delId && t.closest) {
        var delBtn = t.closest('[data-profile-delete]');
        if (delBtn) delId = delBtn.getAttribute('data-profile-delete');
      }
      if (delId) {
        var delProfile = findProfile(epic, delId);
        if (delProfile) showDeleteModal(epic, delProfile);
        return;
      }
      var loadId = t.getAttribute('data-profile-research');
      if (!loadId && t.closest) {
        var btn = t.closest('[data-profile-research]');
        if (btn) loadId = btn.getAttribute('data-profile-research');
      }
      if (!loadId) return;
      setResearchTargetProfileId(epic, loadId);
    });
  }
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('tiddeli:profile-settings-changed', function () {
      syncTradeProfileDirtyUi(getEpic());
    });
  }

  if (tradeImportBtn && importFileInput) {
    tradeImportBtn.addEventListener('click', openProfileImportFilePicker);
    importFileInput.addEventListener('change', function () {
      var file = importFileInput.files && importFileInput.files[0];
      if (file) handleImportFileSelected(file);
    });
  }

  if (importCancelBtn) importCancelBtn.addEventListener('click', hideImportModal);
  if (importOkBtn) {
    importOkBtn.addEventListener('click', function () {
      if (importOkBtn.disabled) return;
      importOkBtn.disabled = true;
      importProfileFromPending()
        .then(function () {
          hideImportModal();
        })
        .catch(function (err) {
          setImportError(err && err.message ? err.message : 'Could not import profile');
        })
        .finally(function () {
          importOkBtn.disabled = false;
        });
    });
  }
  if (importNameInput) {
    importNameInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (importOkBtn) importOkBtn.click();
      }
    });
  }
  if (importModal) {
    importModal.addEventListener('click', function (e) {
      if (e.target === importModal) hideImportModal();
    });
  }

  if (tradeExportBtn) {
    tradeExportBtn.addEventListener('click', function () {
      var epic = getEpic();
      if (!epic) {
        notifyProfileUser('Select an instrument first');
        return;
      }
      exportResolvedProfile(epic).catch(function (err) {
        notifyProfileUser(err && err.message ? err.message : 'Export failed');
      });
    });
  }
  if (saveCancelBtn) saveCancelBtn.addEventListener('click', hideSaveModal);
  if (saveOkBtn) saveOkBtn.addEventListener('click', submitSaveModal);
  if (saveNameInput) {
    saveNameInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitSaveModal();
      }
    });
  }
  if (saveModal) {
    saveModal.addEventListener('click', function (e) {
      if (e.target === saveModal) hideSaveModal();
    });
  }

  if (deleteCancelBtn) deleteCancelBtn.addEventListener('click', hideDeleteModal);
  if (deleteOkBtn) deleteOkBtn.addEventListener('click', confirmDeleteModal);
  if (deleteModal) {
    deleteModal.addEventListener('click', function (e) {
      if (e.target === deleteModal) hideDeleteModal();
    });
  }

  if (renameCancelBtn) renameCancelBtn.addEventListener('click', hideRenameModal);
  if (renameOkBtn) renameOkBtn.addEventListener('click', confirmRenameModal);
  if (renameNameInput) {
    renameNameInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        confirmRenameModal();
      }
    });
  }
  if (renameModal) {
    renameModal.addEventListener('click', function (e) {
      if (e.target === renameModal) hideRenameModal();
    });
  }

  if (runRenameCancelBtn) runRenameCancelBtn.addEventListener('click', hideRunRenameModal);
  if (runRenameOkBtn) runRenameOkBtn.addEventListener('click', confirmRunRenameModal);
  if (runRenameNameInput) {
    runRenameNameInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        confirmRunRenameModal();
      }
    });
  }
  if (runRenameModal) {
    runRenameModal.addEventListener('click', function (e) {
      if (e.target === runRenameModal) hideRunRenameModal();
    });
  }

  if (runDeleteCancelBtn) runDeleteCancelBtn.addEventListener('click', hideRunDeleteModal);
  if (runDeleteOkBtn) runDeleteOkBtn.addEventListener('click', confirmRunDeleteModal);
  if (runDeleteModal) {
    runDeleteModal.addEventListener('click', function (e) {
      if (e.target === runDeleteModal) hideRunDeleteModal();
    });
  }

  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    if (importModal && !importModal.classList.contains('hidden')) hideImportModal();
    else if (saveModal && !saveModal.classList.contains('hidden')) hideSaveModal();
    else if (runRenameModal && !runRenameModal.classList.contains('hidden')) hideRunRenameModal();
    else if (runDeleteModal && !runDeleteModal.classList.contains('hidden')) hideRunDeleteModal();
    else if (renameModal && !renameModal.classList.contains('hidden')) hideRenameModal();
    else if (deleteModal && !deleteModal.classList.contains('hidden')) hideDeleteModal();
  });

  if (runsListEl) {
    runsListEl.addEventListener('click', function (e) {
      var epic = getEpic();
      if (!epic) return;
      var t = e.target;
      if (!t || !t.getAttribute) return;
      var renameRunId = t.getAttribute('data-run-rename');
      if (!renameRunId && t.closest) {
        var renameBtn = t.closest('[data-run-rename]');
        if (renameBtn) renameRunId = renameBtn.getAttribute('data-run-rename');
      }
      if (renameRunId) {
        var runToRename = findRun(epic, renameRunId);
        if (runToRename) showRunRenameModal(epic, runToRename);
        return;
      }
      var deleteRunId = t.getAttribute('data-run-delete');
      if (!deleteRunId && t.closest) {
        var deleteBtn = t.closest('[data-run-delete]');
        if (deleteBtn) deleteRunId = deleteBtn.getAttribute('data-run-delete');
      }
      if (deleteRunId) {
        var runToDelete = findRun(epic, deleteRunId);
        if (runToDelete) showRunDeleteModal(epic, runToDelete);
        return;
      }
      var runId = t.getAttribute('data-run-load');
      if (!runId && t.closest) {
        var btn = t.closest('[data-run-load]');
        if (btn) runId = btn.getAttribute('data-run-load');
      }
      if (!runId) return;
      var run = findRun(epic, runId);
      if (!run) return;
      activeTestRunByEpic[epic] = runId;
      persistActiveTestRunId(epic, runId);
      if (run.analyseOptions) applyAnalyseOptionsToDom(epic, run.analyseOptions);
      renderRunsList(epic);
      if (onRestoreSavedReport && run.savedReport) onRestoreSavedReport(run.savedReport);
    });
  }

  if (listEl) {
    listEl.addEventListener('click', function (e) {
      var epic = getEpic();
      if (!epic) return;
      var t = e.target;
      if (!t || !t.getAttribute) return;
      var renameId = t.getAttribute('data-profile-rename');
      if (!renameId && t.closest) {
        var renameBtn = t.closest('[data-profile-rename]');
        if (renameBtn) renameId = renameBtn.getAttribute('data-profile-rename');
      }
      if (t.getAttribute('data-profile-custom') || (t.closest && t.closest('[data-profile-custom]'))) {
        clearTradeProfileSelection(epic);
        return;
      }
      var exportId = t.getAttribute('data-profile-export');
      if (!exportId && t.closest) {
        var exportBtn = t.closest('[data-profile-export]');
        if (exportBtn) exportId = exportBtn.getAttribute('data-profile-export');
      }
      if (exportId) {
        e.preventDefault();
        e.stopPropagation();
        var exportBtnTrade = t.closest ? t.closest('[data-profile-export]') : null;
        var listLabelTrade = exportBtnTrade ? exportBtnTrade.getAttribute('data-profile-export-name') : null;
        exportProfileById(epic, exportId, listLabelTrade).catch(function (err) {
          notifyProfileUser(err && err.message ? err.message : 'Export failed');
        });
        return;
      }
      if (renameId) {
        var profileToRename = findProfile(epic, renameId);
        if (profileToRename) showRenameModal(epic, profileToRename);
        return;
      }
      var delId = t.getAttribute('data-profile-delete');
      if (!delId && t.closest) {
        var delBtn = t.closest('[data-profile-delete]');
        if (delBtn) delId = delBtn.getAttribute('data-profile-delete');
      }
      if (delId) {
        var delProfile = findProfile(epic, delId);
        if (delProfile) showDeleteModal(epic, delProfile);
        return;
      }
      var loadId = t.getAttribute('data-profile-load');
      if (!loadId && t.closest) {
        var btn = t.closest('[data-profile-load]');
        if (btn) loadId = btn.getAttribute('data-profile-load');
      }
      if (!loadId) return;
      if (rulesBlockProfileApply()) {
        notifyProfileApplyBlocked();
        return;
      }
      var p = findProfile(epic, loadId);
      if (p) activateTradeProfile(p, epic);
    });
  }

  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('tiddeli:rules-engine-running', syncProfileApplyLock);
    window.addEventListener('tiddeli:rules-engine-running', function (ev) {
      tradeOverviewRulesRunning = !!(ev && ev.detail && ev.detail.running);
      syncTradeOverviewProfile(getEpic());
    });
  }

  fetchProfiles().then(function () {
    syncProfileApplyLock();
  });

  return {
    syncProfileApplyLock: syncProfileApplyLock,
    refreshForEpic: function (epic) {
      var e = epic || getEpic();
      renderTradeSelect(e);
      renderResearchProfileSelect(e);
      syncBaselineFromStoredProfile(e);
      renderList(e);
      renderRunsList(e);
      setActiveLabelForEpic(e);
    },
    isActiveProfileDirty: function (epic) {
      return isActiveProfileDirty(epic || getEpic());
    },
    getResearchTargetProfileId: function (epic) {
      return getResearchTargetProfileId(epic || getEpic());
    },
    getResearchBacktestProfileLine: function (epic) {
      return researchBacktestProfileLine(epic || getEpic());
    },
    getSavedProfileRunGate: function (epic) {
      return getSavedProfileRunGate(epic || getEpic());
    },
    getResearchAnalyseGate: function (epic) {
      return getResearchAnalyseGate(epic || getEpic());
    },
    reload: fetchProfiles,
    promptSaveAfterAnalyse: promptSaveAfterAnalyse,
    promptSaveAfterAnalyseIfNeeded: promptSaveAfterAnalyseIfNeeded,
    getAnalyseProfileOutcome: getAnalyseProfileOutcome,
    applyAnalyseProfileOutcome: applyAnalyseProfileOutcome,
    followUpSaveAfterAnalyseOutcome: followUpSaveAfterAnalyseOutcome,
    getLoadedProfileId: function () {
      return getActiveTradeProfileId(getEpic());
    },
    getActiveTradeProfileId: function (epic) {
      return getActiveTradeProfileId(epic || getEpic());
    },
    getActiveBacktestMarketSnapshot: function (epic) {
      var e = epic || getEpic();
      var id = getResearchTargetProfileId(e) || getActiveTradeProfileId(e);
      if (!id) return null;
      var p = findProfile(e, id);
      return p && p.backtestMarketSnapshot ? p.backtestMarketSnapshot : null;
    },
    updateLoadedProfileResult: function (epic, report) {
      var activeId = getActiveTradeProfileId(epic);
      if (activeId) return updateProfileResult(epic, activeId, report);
      return Promise.resolve();
    },
    clearLoadedProfile: clearLoadedProfile
  };
}

/** Build a minimal report object from saved lastResult summary (legacy profiles). */
export function reportFromProfileLastResult(lastResult) {
  if (!lastResult) return null;
  return {
    totalGainLoss: lastResult.totalGainLoss,
    totalGainLossPounds: lastResult.totalGainLossPounds,
    daysAnalysed: lastResult.daysAnalysed,
    tradeCount: lastResult.tradeCount,
    winningTrades: null,
    losingTrades: null,
    winRate: lastResult.winRate,
    sampleCount: null,
    startTs: 0,
    endTs: 0
  };
}

/** Saved report snapshot from a profile (full UI report or legacy summary). */
export function savedReportFromRun(run) {
  if (!run || !run.savedReport) return null;
  return run.savedReport;
}

export function savedReportFromProfile(profile) {
  if (!profile) return null;
  if (profile.savedReport) return profile.savedReport;
  if (!profile.lastResult) return null;
  var partial = reportFromProfileLastResult(profile.lastResult);
  if (!partial) return null;
  return {
    runAt: profile.lastResult.runAt || profile.savedAt || Date.now(),
    report: partial,
    usedTpSl: false,
    usedDynamicSl: false
  };
}
