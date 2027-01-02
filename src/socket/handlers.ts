import { Server, Socket } from 'socket.io';
import { loadConfig, updateConfig, type IgProfileId } from '../config';
import { loadScheduledCloses, saveScheduledCloses, type ScheduledCloseEntry } from '../scheduledCloses';
import {
  closePosition,
  createPosition,
  createWorkingOrder,
  deleteWorkingOrder,
  getPositions,
  getWorkingOrders,
  createSession,
  getWatchlistEpics,
  IgSession,
  listWatchlists,
  inferExpiry,
  pollDealConfirmation,
  getHistoryTransactions,
  getMarketDetails,
  getMarketTradingInfo,
  getIndicativeCostsOpen,
  getHistoricalPrices,
  getHistoricalPricesRange,
  getDayStartPrice,
  getClientSentiment,
  londonDateKeyFromTimestamp,
  londonDayStartMs,
  type MarketDetails,
} from '../services/ig';
import { getLastStreamMarketState, isStreaming, startStream, stopStream, switchEpic } from '../services/stream';
import {
  appendTransaction,
  appendTransactionOpen,
  consumePendingCloseReason,
  moveDealOpenMeta,
  peekDealOpenMeta,
  setPendingCloseReason,
  stashDealOpenMeta,
  getClosedTransactionsForEpic,
  type DealSource,
  type TransactionCloseReason,
} from '../transactionLog';
import { reconcileLiveWithBacktest } from '../services/liveBacktestReconcile';
import { setOnProfileChangeListener } from '../onProfileChange';
import { preventSleep, allowSleep } from '../preventSleep';
import {
  recordPrice,
  recordStreamSample,
  startRecording,
  stopRecording,
  checkpointRecordingDbForCopy,
  isRecording,
  getRecordingStatus,
  getRecordedSamples,
  getRecordedSamplesFiltered,
  getRecordedSampleCount,
  getRecordedDays,
  getDayStats,
  getAllDayStatsWithBacktestReadiness,
  getRecordingDbInfo,
  getEpicsWithData,
  deleteSamplesByDays,
  deleteSparseDays,
  deleteGapDays,
  previewGapDays,
  type RecordedSample,
} from '../services/priceRecorder';
import { VERSION } from '../version';
import { appendAppLogMessage } from '../activityLogFile';
import path from 'path';
import { Worker } from 'worker_threads';
import {
  dealingWeekFromMarketTimes,
  defaultDealingWeekLondonMonFri,
  type BacktestConfig,
  type BacktestReport,
  type BacktestProgressSnapshot,
  type BacktestDaySummary,
  type RuleBlockerCountRow,
  type RuleSetConfig,
  buildDynamicSlReportMeta,
  buildDslTuningReport,
  buildAnalysedDaySummariesFromTrades,
  computeDailyStats,
  dayKeyFromTimestamp,
  isWithinScheduleWindow,
  isWeekdayInTimezone,
  type ScheduleWindowConfig,
} from '../services/rulesBacktest';
import { isDealingOpenLondon, isWeekdayLondon, resolveMarketScheduleTimezone } from '../services/dealingSchedule';
import {
  clearDynamicStopLossTracking,
  getDynamicStopLossStatuses,
  onDynamicStopLossPriceTick,
  onDynamicStopLossPositionPoll,
  registerDynamicStopLoss,
  resolveDynamicStopLossSettings,
  resolveDynamicStopLossForBacktest,
  formatIncompleteDynamicSlOverrideError,
  type DynamicStopLossOverride,
  shouldOmitTakeProfitForDeal,
  syncDynamicStopLossWithPositions,
  unregisterDynamicStopLoss,
  peekDynamicStopLossForDeal,
} from '../services/dynamicStopLoss';
import {
  analyzeSampleQualityBatched,
  DEFAULT_GAP_PRUNE_LOW_COVERAGE_PCT,
  type SampleQualityReport,
} from '../services/sampleQuality';
import {
  advanceLiveStreamProbes,
  ensureRuntimeProbeState,
  emitLiveRulesHostStatus,
  getLiveProbeSeedForEpic,
  getLiveProbeStatsSnapshot,
  getLiveRulesEngineDeps,
  isServerRulesEngineEnabled,
  onLiveRulesStreamTick,
  onLiveRulesTransactionClosed,
  buildLiveBacktestConfig,
  registerServerRulesPlacedDeal,
  runLiveRulesScheduledTasks,
  runServerForcedCloseClock,
  setLiveRulesEngineDeps,
  type LiveRulesEngineDeps,
  type PlaceRulesDealParams,
} from '../services/liveRulesEngine';
import type { DealingWeekLondon } from '../services/dealingSchedule';
import {
  applyProfileMarketSnapshot,
  buildDealingSnapshotFromMarketInfo,
  getInstrumentSettings,
  resolveDayStartsForBacktest,
  resolveDealingForBacktest,
  resolveDealingForLiveSchedule,
  saveDealingSnapshot,
  type BacktestProfileMarketSnapshot,
} from '../services/backtestMarketSnapshot';

let scheduledCloses: ScheduledCloseEntry[] = [];
let recordingStatusTimer: ReturnType<typeof setInterval> | null = null;
const rulesEngineRunningBySocket = new Map<string, boolean>();
const activeAnalyseBySocket = new Map<string, (err?: string) => void>();

const DEFAULT_BACKTEST_DAY_TIMEOUT_MS = 90 * 60 * 1000;

function parseBacktestDayTimeoutMs(): number {
  const raw = process.env.BACKTEST_DAY_TIMEOUT_MS;
  if (!raw) return DEFAULT_BACKTEST_DAY_TIMEOUT_MS;
  const n = parseInt(raw, 10);
  return !isNaN(n) && n > 0 ? n : DEFAULT_BACKTEST_DAY_TIMEOUT_MS;
}

/** Max samples per consecutive carry-over block (live-like multi-day). */
const DEFAULT_BACKTEST_MAX_CARRYOVER_SAMPLES = 2_000_000;

function parseMaxCarryoverSamples(): number {
  const raw = process.env.BACKTEST_MAX_CARRYOVER_SAMPLES;
  if (!raw) return DEFAULT_BACKTEST_MAX_CARRYOVER_SAMPLES;
  const n = parseInt(raw, 10);
  return !isNaN(n) && n > 0 ? n : DEFAULT_BACKTEST_MAX_CARRYOVER_SAMPLES;
}

function carryoverWorkerTimeoutMs(sampleCount: number, dayCount: number): number {
  const perDay = parseBacktestDayTimeoutMs();
  const bySamples = Math.ceil(sampleCount / 80_000) * perDay;
  return Math.max(perDay, perDay * Math.max(1, dayCount), bySamples);
}

function buildAnalyseProgressPayload(opts: {
  processed: number;
  total: number;
  currentDay?: string;
  daySampleProcessed?: number;
  daySampleTotal?: number;
  completedGainLoss: number;
  completedWins: number;
  completedLosses: number;
  completedTrades: number;
  partial?: BacktestProgressSnapshot;
  pnlDenom: number;
}): Record<string, unknown> {
  const partial = opts.partial;
  const totalGainLoss = opts.completedGainLoss + (partial?.totalGainLoss ?? 0);
  const winningTrades = opts.completedWins + (partial?.winningTrades ?? 0);
  const losingTrades = opts.completedLosses + (partial?.losingTrades ?? 0);
  const tradeCount = opts.completedTrades + (partial?.tradeCount ?? 0);
  return {
    processed: opts.processed,
    total: opts.total,
    currentDay: opts.currentDay,
    daySampleProcessed: opts.daySampleProcessed,
    daySampleTotal: opts.daySampleTotal,
    totalGainLoss,
    totalGainLossPounds: opts.pnlDenom > 0 ? totalGainLoss * opts.pnlDenom : undefined,
    winningTrades,
    losingTrades,
    tradeCount,
  };
}

function runBacktestInWorker(
  workerPath: string,
  samples: RecordedSample[],
  config: BacktestConfig,
  usePerDay: boolean,
  ctx: {
    isCancelled: () => boolean;
    onWorker: (worker: Worker | null) => void;
    onSampleProgress?: (processed: number, total: number, stats?: BacktestProgressSnapshot) => void;
    timeoutMs?: number;
  }
): Promise<BacktestReport> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerPath, { workerData: { samples, config, usePerDay } });
    ctx.onWorker(worker);
    let resolved = false;
    const timeoutMs = ctx.timeoutMs ?? parseBacktestDayTimeoutMs();
    const timer = setTimeout(() => {
      if (resolved) return;
      resolved = true;
      ctx.onWorker(null);
      worker.terminate().catch(() => {});
      reject(new Error(`Backtest timed out after ${Math.round(timeoutMs / 60000)} minutes. Try fewer days or shorter probe windows.`));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      ctx.onWorker(null);
    };
    const finish = (action: () => void) => {
      if (resolved) return;
      resolved = true;
      cleanup();
      action();
    };
    worker.on('message', (msg: {
      report?: unknown;
      error?: string;
      progress?: {
        processed: number;
        total: number;
        scope?: 'samples' | 'days';
        totalGainLoss?: number;
        winningTrades?: number;
        losingTrades?: number;
        tradeCount?: number;
      };
    }) => {
      if (msg.progress && msg.progress.scope !== 'days' && ctx.onSampleProgress) {
        const p = msg.progress;
        ctx.onSampleProgress(p.processed, p.total, {
          totalGainLoss: p.totalGainLoss ?? 0,
          winningTrades: p.winningTrades ?? 0,
          losingTrades: p.losingTrades ?? 0,
          tradeCount: p.tradeCount ?? 0,
        });
        return;
      }
      if (msg.error) {
        finish(() => {
          worker.terminate().catch(() => {});
          reject(new Error(msg.error));
        });
      } else if (msg.report) {
        finish(() => {
          worker.terminate().catch(() => {});
          resolve(msg.report as BacktestReport);
        });
      }
    });
    worker.on('error', (err) => {
      finish(() => {
        worker.terminate().catch(() => {});
        reject(err);
      });
    });
    worker.on('exit', (code) => {
      finish(() => {
        if (ctx.isCancelled()) reject(new Error('Cancelled'));
        else if (code !== 0) reject(new Error(`Backtest worker exited (code ${code}). Try fewer days or increase Node memory.`));
        else reject(new Error('Backtest worker exited without report'));
      });
    });
  });
}

function finishAnalyseWithWorkerError(
  socket: Socket,
  io: Server,
  cancelledFlag: boolean,
  err: unknown
): void {
  activeAnalyseBySocket.delete(socket.id);
  const msg = err instanceof Error ? err.message : String(err);
  if (cancelledFlag || msg === 'Cancelled') {
    socket.emit('analyse_recording_report', { error: 'Cancelled' });
  } else {
    socket.emit('analyse_recording_report', { error: msg });
    io.emit('log', 'Analysis error: ' + msg);
  }
}

function updateSleepPrevention(io: Server, appRunning: boolean): void {
  const msg = appRunning ? preventSleep() : allowSleep();
  if (msg) {
    io.emit('log', msg);
    io.emit('sleep_prevention_status', msg);
  }
}

/** Active stream epic — avoids loadConfig() on every Lightstreamer tick during recording. */
let streamEpicCache: string | null = null;
/** Last live tick per epic — 1 Hz hold-last probe cadence when IG is quiet (see startLiveProbeStatsTimer). */
const HOLD_LAST_PROBE_STALE_MS = 15000;
let lastStreamTickByEpic: Record<
  string,
  { tick: { bid: number; offer: number; spread: number; updateTime?: string; marketState?: string | null }; at: number }
> = {};

/** Lightstreamer PRICE fields arrive as strings; rules engine needs numeric bid/offer. */
function parseStreamBidOffer(data: { bid?: unknown; offer?: unknown }): { bid: number; offer: number } | null {
  const bid =
    typeof data.bid === 'number' ? data.bid : parseFloat(String(data.bid ?? '').trim());
  const offer =
    typeof data.offer === 'number' ? data.offer : parseFloat(String(data.offer ?? '').trim());
  if (!Number.isFinite(bid) || !Number.isFinite(offer)) return null;
  return { bid, offer };
}
let cachedRecordedCount: number | null = null;
let cachedRecordedCountEpic: string | null = null;
let cachedRecordedCountAt = 0;
const RECORDED_COUNT_DB_INTERVAL_MS = 10000;

function invalidateRecordedCountCache(): void {
  cachedRecordedCount = null;
  cachedRecordedCountEpic = null;
  cachedRecordedCountAt = 0;
}

function emitRecordingStatus(io: Server, forceDbCount = false): void {
  const status = getRecordingStatus();
  const epic = streamEpicCache || loadConfig().epic || null;
  let recordedCount: number | null = null;
  if (epic) {
    const stale =
      epic !== cachedRecordedCountEpic
      || cachedRecordedCount == null
      || Date.now() - cachedRecordedCountAt >= RECORDED_COUNT_DB_INTERVAL_MS;
    if (forceDbCount || stale) {
      cachedRecordedCount = getRecordedSampleCount(epic);
      cachedRecordedCountEpic = epic;
      cachedRecordedCountAt = Date.now();
    }
    recordedCount = cachedRecordedCount;
  } else {
    invalidateRecordedCountCache();
  }
  io.emit('recording_status', {
    recording: status.recording,
    epic,
    sampleCount: status.sampleCount,
    durationMs: status.durationMs,
    recordedCount,
  });
}
let closeSchedulerTimer: ReturnType<typeof setInterval> | null = null;
let recordingScheduleTimer: ReturnType<typeof setInterval> | null = null;
let positionsPollTimer: ReturnType<typeof setInterval> | null = null;
let ordersPollTimer: ReturnType<typeof setInterval> | null = null;
const recentlyDeletedOrderIds: Record<string, number> = {};
let previousWorkingOrderIds = new Set<string>();
const pendingOrderCloses: Record<string, { closeAt: number; size: number; direction: 'BUY' | 'SELL'; epic: string }> = {};
let previousPositions: Awaited<ReturnType<typeof getPositions>> = [];
/** After first position poll post-connect, log opens for newly seen dealIds (missed at deal time). */
let positionsBaselineEstablished = false;
const recentlyClosedByUs: Record<string, number> = {};
const RECENTLY_CLOSED_TTL_MS = 120000;
/** Prevents duplicate close rows when overlapping polls both see a position disappear before either finishes await (appendTransaction dedupe races on load/save). */
const loggedClosedDealIds = new Set<string>();
/** Serializes position polls so only one run updates `previousPositions` / close detection at a time. */
let pollPositionsChain: Promise<unknown> = Promise.resolve();

const BACKFILL_CACHE_TTL_MS = 60000;
let lastBackfillCache: { epic: string; at: number; samples: { ts: number; mid: number; spread: number }[]; allowance: { total: number; remaining: number; expirySeconds: number } } | null = null;
const DAY_SEED_CACHE_TTL_MS = 120_000;
let lastDaySeedCache: {
  epic: string;
  londonDay: string;
  at: number;
  samples: { ts: number; mid: number; spread: number; bid?: number; offer?: number; marketState?: string | null }[];
} | null = null;
/** Skip IG /prices when demo/live historical quota is exhausted (see log). */
let igHistoricalBlockedUntilMs = 0;
let daySeedInflightEpic: string | null = null;
let daySeedInflight: Promise<void> | null = null;
let daySeedLastAttemptByEpic: Record<string, number> = {};
const DAY_SEED_MIN_INTERVAL_MS = 8000;
const lastClientSentimentByEpic: Record<string, { longPct: number; shortPct: number } | null> = {};
/** Probe filter + contract size for server-side live rules. */
const liveMarketContextByEpic: Record<
  string,
  { is24_7: boolean; dealingWeekLondon: DealingWeekLondon | null; contractSize: number }
> = {};
let liveRulesMaintenanceTimer: ReturnType<typeof setInterval> | null = null;

async function pollAndEmitWorkingOrders(session: IgSession, io: Server): Promise<void> {
  try {
    const orders = await getWorkingOrders(session);
    const now = Date.now();
    const currentIds = new Set(orders.map((o) => (o.dealId || '').toString().trim()).filter(Boolean));
    const filtered = orders.filter((o) => {
      const id = (o.dealId || '').toString().trim();
      if (id && recentlyDeletedOrderIds[id] && now - recentlyDeletedOrderIds[id] < 60000) return false;
      return true;
    });
    const enriched = filtered.map((o) => {
      const id = (o.dealId || '').toString().trim();
      const pending = id ? pendingOrderCloses[id] : undefined;
      return {
        ...o,
        scheduledClose: pending && pending.closeAt > now ? new Date(pending.closeAt).toISOString() : undefined,
      };
    });
    io.emit('working_orders', enriched);

    for (const prevId of previousWorkingOrderIds) {
      if (currentIds.has(prevId)) continue;
      if (recentlyDeletedOrderIds[prevId] && now - recentlyDeletedOrderIds[prevId] < 60000) continue;
      const pending = pendingOrderCloses[prevId];
      if (!pending || pending.closeAt <= now) {
        if (pending) delete pendingOrderCloses[prevId];
        continue;
      }
      try {
        const positions = await getPositions(session);
        const scheduledDealIds = new Set(scheduledCloses.map((s) => s.dealId));
        const match = positions.find(
          (p) =>
            p.epic === pending.epic &&
            p.direction === pending.direction &&
            Math.abs((p.size || 0) - pending.size) < 0.001 &&
            !scheduledDealIds.has(p.dealId)
        );
        if (match) {
          const closeDirection = match.direction === 'BUY' ? 'SELL' : 'BUY';
          scheduledCloses.push({
            dealId: match.dealId,
            direction: closeDirection,
            size: match.size || pending.size,
            closeAt: pending.closeAt,
            source: 'order',
          });
          saveScheduledCloses(scheduledCloses);
          emitScheduledCloses(io);
          io.emit('log', 'Order filled: scheduled close added for ' + match.dealId);
          try {
            emitTransactionOpenIfNew(io, match, match.epic, match.currency ?? 'GBP');
          } catch { /* ignore */ }
          await pollAndEmitPositions(session, io, positions);
        }
      } catch {
        /* ignore */
      }
      delete pendingOrderCloses[prevId];
    }
    previousWorkingOrderIds = currentIds;
  } catch {
    io.emit('working_orders', []);
  }
}

async function pollAndEmitPositionsImpl(
  session: IgSession,
  io: Server,
  positionsOverride?: Awaited<ReturnType<typeof getPositions>>
): Promise<Awaited<ReturnType<typeof getPositions>>> {
  try {
    const positions = positionsOverride ?? (await getPositions(session));
    const currentDealIds = new Set(positions.map((p) => p.dealId));
    const now = Date.now();
    if (positionsBaselineEstablished) {
      const prevIds = new Set(previousPositions.map((p) => p.dealId));
      for (const p of positions) {
        if (!prevIds.has(p.dealId)) emitTransactionOpenIfNew(io, p, p.epic, p.currency ?? 'GBP');
      }
    } else {
      positionsBaselineEstablished = true;
    }
    for (const prev of previousPositions) {
      const id = prev.dealId;
      if (currentDealIds.has(id)) continue;
      const dslPeek = peekDynamicStopLossForDeal(id);
      unregisterDynamicStopLoss(id);
      if (recentlyClosedByUs[id] && now - recentlyClosedByUs[id] < RECENTLY_CLOSED_TTL_MS) continue;
      const size = prev.size ?? 0;
      if (size > 0) {
        const closeConf = await enrichCloseConfFromHistory(session, prev, undefined, session.currencyIsoCode);
        await recordTransactionFromPosition(io, session, prev, size, closeConf, session.currencyIsoCode, {
          stopLevelAtClose: dslPeek?.lastStopLevel ?? undefined,
        });
        io.emit('log', 'Position closed by IG (TP/SL): ' + id + ' – recorded in transaction log');
      }
    }
    previousPositions = positions;
    for (const id of Object.keys(recentlyClosedByUs)) {
      if (now - recentlyClosedByUs[id] >= RECENTLY_CLOSED_TTL_MS) delete recentlyClosedByUs[id];
    }
    const enriched = positions.map((p) => {
      const sched = scheduledCloses.find((s) => s.dealId === p.dealId);
      return { ...p, closeAt: sched ? new Date(sched.closeAt).toISOString() : undefined };
    });
    io.emit('positions', enriched);
    const cfg = loadConfig();
    const streamEpic = cfg.epic || '';
    if (streamEpic) syncDynamicStopLossWithPositions(positions, streamEpic, cfg, (msg) => io.emit('log', msg));
    onDynamicStopLossPositionPoll(
      session,
      enriched.map((p) => ({
        dealId: p.dealId,
        epic: p.epic,
        bid: p.bid,
        offer: p.offer,
        level: p.level,
        size: p.size,
        contractSize: p.contractSize,
        stopLevel: p.stopLevel,
      })),
      (msg) => io.emit('log', msg)
    );
    io.emit('dynamic_stop_loss_status', getDynamicStopLossStatuses());
    return positions;
  } catch {
    io.emit('positions', []);
    io.emit('dynamic_stop_loss_status', []);
    return [];
  }
}

function pollAndEmitPositions(
  session: IgSession,
  io: Server,
  positionsOverride?: Awaited<ReturnType<typeof getPositions>>
): Promise<Awaited<ReturnType<typeof getPositions>>> {
  const p = pollPositionsChain.then(() => pollAndEmitPositionsImpl(session, io, positionsOverride));
  pollPositionsChain = p.then(() => {}).catch(() => {});
  return p as Promise<Awaited<ReturnType<typeof getPositions>>>;
}

function emitScheduledCloses(io: Server): void {
  io.emit('scheduled_closes', scheduledCloses);
}

type PositionLike = {
  dealId?: string;
  epic: string;
  instrumentName?: string;
  direction: 'BUY' | 'SELL';
  level: number;
  bid?: number;
  offer?: number;
  contractSize?: number;
  currency?: string;
  limitLevel?: number;
  stopLevel?: number;
  /** IG position open time – prefer for transaction log "open" row timestamp. */
  createdAt?: string;
};

function openTxTimestamp(pos: Pick<PositionLike, 'createdAt'>): string {
  const raw = pos.createdAt?.trim();
  if (raw) {
    const t = Date.parse(raw);
    if (!isNaN(t)) return new Date(t).toISOString();
  }
  return new Date().toISOString();
}

function buildRulesRunLabel(cfg: ReturnType<typeof loadConfig>, epic: string): string {
  const inst = getInstrumentSettings(epic);
  const profile = cfg.activeProfile || 'demo';
  const start =
    (inst?.tradingRulesEngineStartedDate || '').trim() ||
    (cfg.ui?.tradingRulesEngineStartedDate || '').trim() ||
    '';
  return start ? `${profile} · rules from ${start}` : `${profile} · rules`;
}

function stashOpenMetaForDeal(params: {
  key: string;
  epic: string;
  source: DealSource;
  takeProfit?: number;
  stopLoss?: number;
}): void {
  const cfg = loadConfig();
  stashDealOpenMeta(params.key, {
    source: params.source,
    takeProfitLevel:
      params.takeProfit != null && !isNaN(params.takeProfit) ? params.takeProfit : undefined,
    stopLossLevel: params.stopLoss != null && !isNaN(params.stopLoss) ? params.stopLoss : undefined,
    rulesRunLabel: params.source === 'rules' ? buildRulesRunLabel(cfg, params.epic) : undefined,
  });
}

function inferIgCloseReason(
  pos: PositionLike,
  dslPeek: ReturnType<typeof peekDynamicStopLossForDeal>,
  exitPrice: number
): TransactionCloseReason {
  const tol = 0.08;
  if (dslPeek?.triggerReached && dslPeek.lastStopLevel != null) {
    if (pos.direction === 'BUY' && exitPrice <= dslPeek.lastStopLevel + tol) return 'dsl';
    if (pos.direction === 'SELL' && exitPrice >= dslPeek.lastStopLevel - tol) return 'dsl';
  }
  if (pos.limitLevel != null && !isNaN(pos.limitLevel) && Math.abs(exitPrice - pos.limitLevel) < tol) {
    return 'tp';
  }
  if (pos.stopLevel != null && !isNaN(pos.stopLevel) && Math.abs(exitPrice - pos.stopLevel) < tol) {
    return 'sl';
  }
  if (dslPeek?.lastStopLevel != null && Math.abs(exitPrice - dslPeek.lastStopLevel) < tol) return 'dsl';
  return 'unknown';
}

function emitTransactionOpenIfNew(
  io: Server,
  pos: PositionLike & { size?: number },
  epicFallback?: string,
  currencyFallback?: string
): void {
  const dealId = (pos.dealId || '').trim();
  if (!dealId) return;
  try {
    const sizeNum = pos.size ?? 0;
    const entry = pos.level ?? 0;
    const meta = peekDealOpenMeta(dealId);
    const tx = appendTransactionOpen({
      timestamp: openTxTimestamp(pos),
      dealId,
      epic: pos.epic ?? epicFallback ?? '',
      instrumentName: pos.instrumentName,
      direction: pos.direction,
      size: sizeNum,
      entry: typeof entry === 'number' && !isNaN(entry) ? entry : 0,
      currency: pos.currency ?? currencyFallback ?? 'GBP',
      profile: currentIgProfile(),
      source: meta?.source,
      takeProfitLevel: meta?.takeProfitLevel,
      stopLossLevel: meta?.stopLossLevel ?? (pos.stopLevel != null && !isNaN(pos.stopLevel) ? pos.stopLevel : undefined),
      rulesRunLabel: meta?.rulesRunLabel,
    });
    if (tx) io.emit('transaction_added', tx);
  } catch {
    /* ignore – transaction log is best-effort */
  }
}

function inferExitPrice(pos: PositionLike): number {
  const entry = pos.level ?? 0;
  if (pos.direction === 'BUY') {
    if (pos.limitLevel != null && !isNaN(pos.limitLevel)) return pos.limitLevel;
    if (pos.stopLevel != null && !isNaN(pos.stopLevel)) return pos.stopLevel;
    return pos.bid ?? entry;
  } else {
    if (pos.limitLevel != null && !isNaN(pos.limitLevel)) return pos.limitLevel;
    if (pos.stopLevel != null && !isNaN(pos.stopLevel)) return pos.stopLevel;
    return pos.offer ?? entry;
  }
}

type CloseConfirmation = { level?: number; profit?: number; profitCurrency?: string };

/** When confirmation lacks level/profit, fetch from history. When we have profit in deal currency but need
 * conversion and no rate, history may return profit in account currency – prefer that. */
async function enrichCloseConfFromHistory(
  session: IgSession,
  pos: PositionLike,
  closeConf?: CloseConfirmation,
  accountCurrency?: string
): Promise<CloseConfirmation | undefined> {
  const hasConf = closeConf && (typeof closeConf.level === 'number' || typeof closeConf.profit === 'number');
  await new Promise((r) => setTimeout(r, hasConf ? 1500 : 2500));
  try {
    const txs = await getHistoryTransactions(session, { type: 'ALL_DEAL', maxSpanSeconds: 90, pageSize: 30 });
    const iname = (pos.instrumentName || '').toLowerCase();
    const entryLevel = typeof pos.level === 'number' && !isNaN(pos.level) ? pos.level : undefined;
    const candidates = txs.filter(
      (t) =>
        t.closeLevel != null &&
        t.instrumentName &&
        (iname.includes((t.instrumentName || '').toLowerCase()) || (t.instrumentName || '').toLowerCase().includes(iname)) &&
        // Match by openLevel when available: IG history can differ from pos.level by the spread (e.g. offer vs bid).
        (entryLevel == null ||
          (t.openLevel != null && !isNaN(t.openLevel) && Math.abs(t.openLevel - entryLevel) < 10))
    );
    // Pick the history entry with the closest openLevel to avoid wrong match when multiple same-instrument trades close
    const match =
      candidates.length === 0
        ? undefined
        : entryLevel != null
          ? candidates.reduce((best, t) => {
              const d = Math.abs((t.openLevel ?? Infinity) - entryLevel);
              const bestD = Math.abs((best.openLevel ?? Infinity) - entryLevel);
              return d < bestD ? t : best;
            })
          : candidates[0];
    if (match) {
      const histCur = normalizeCurrency(match.currency, accountCurrency);
      const accCur = (accountCurrency || '').trim().toUpperCase();
      if (accCur && histCur === accCur && typeof match.profitAndLoss === 'number' && !isNaN(match.profitAndLoss)) {
        return { level: match.closeLevel, profit: match.profitAndLoss, profitCurrency: histCur };
      }
      if (!hasConf) return { level: match.closeLevel, profit: match.profitAndLoss, profitCurrency: match.currency };
    }
  } catch {
    /* ignore */
  }
  return closeConf;
}

/** IG sometimes returns non-standard codes (e.g. SK for SEK). Normalize for display. */
function normalizeCurrency(raw: string | undefined, accountCurrency?: string): string {
  const c = (raw || accountCurrency || 'GBP').trim().toUpperCase();
  if (c === 'SK') return 'SEK'; // IG may return SK for Swedish Krona
  return c || 'GBP';
}

/**
 * Instrument / deal P&L denomination for FX. Never infer from account currency alone — if we treat
 * the account code as the "instrument" when IG omits market/position currency, we skip conversion
 * and log confirmation P&L (often USD on metals) as bare numbers with a wrong currency label.
 */
function instrumentCurrencyForPnl(
  market: MarketDetails | null,
  pos: PositionLike,
  closeConfirmation: CloseConfirmation | undefined,
  accountCurrency: string | undefined
): string {
  const fromMarket = (market?.currencyCode || '').trim();
  if (fromMarket) return normalizeCurrency(fromMarket, accountCurrency);
  const acc = (accountCurrency || '').trim();
  const accNorm = acc ? normalizeCurrency(acc, accountCurrency) : '';
  const fromPos = (pos.currency || '').trim();
  if (fromPos) {
    const posNorm = normalizeCurrency(fromPos, accountCurrency);
    if (!accNorm || posNorm !== accNorm) return posNorm;
  }
  const fromConf = (closeConfirmation?.profitCurrency || '').trim();
  if (fromConf) return normalizeCurrency(fromConf, accountCurrency);
  return 'GBP';
}

async function recordTransactionFromPosition(
  io: Server,
  session: IgSession,
  pos: PositionLike,
  size: number,
  closeConfirmation?: CloseConfirmation,
  accountCurrency?: string,
  closeExtra?: {
    closeReason?: TransactionCloseReason;
    stopLevelAtClose?: number;
  }
): Promise<void> {
  const dealIdKey = (pos.dealId || '').trim();
  if (!dealIdKey) return;
  if (loggedClosedDealIds.has(dealIdKey)) return;
  loggedClosedDealIds.add(dealIdKey);
  let persisted = false;
  try {
    const contractSize = pos.contractSize ?? 1;
    const level = pos.level ?? 0;
    const entry = level; // IG position.level is the actual open/fill price
    const exit = (typeof closeConfirmation?.level === 'number' && !isNaN(closeConfirmation.level))
      ? closeConfirmation.level
      : inferExitPrice(pos);
    const rawProfitInDealCurrency =
      pos.direction === 'BUY'
        ? (exit - entry) * size * contractSize
        : (entry - exit) * size * contractSize;

    const market = pos.epic ? await getMarketDetails(session, pos.epic) : null;
    const instrumentCurrency = instrumentCurrencyForPnl(market, pos, closeConfirmation, accountCurrency);
    const accCur = (accountCurrency || '').trim().toUpperCase();
    const rate = market?.exchangeRateToAccount;

    let profitLoss: number;
    let currency: string;

    const igProfit = typeof closeConfirmation?.profit === 'number' && !isNaN(closeConfirmation.profit)
      ? closeConfirmation.profit
      : undefined;
    const igProfitCurrency = closeConfirmation?.profitCurrency
      ? normalizeCurrency(closeConfirmation.profitCurrency, accountCurrency)
      : undefined;

    /** Quote CCY for P&L when raw move matches IG profit (price diff is in quote units, not account). */
    const quoteCurrencyForFx =
      (market?.currencyCode?.trim() && normalizeCurrency(market.currencyCode.trim(), accountCurrency)) ||
      (igProfitCurrency && igProfitCurrency !== accCur ? igProfitCurrency : '') ||
      instrumentCurrency;

    if (igProfit != null) {
      const profitMatchesRaw = Math.abs(igProfit - rawProfitInDealCurrency) < 0.01;
      if (profitMatchesRaw && accCur && quoteCurrencyForFx !== accCur && rate != null && !isNaN(rate) && rate > 0) {
        profitLoss = igProfit * rate;
        currency = accCur;
      } else if (igProfitCurrency === accCur) {
        profitLoss = igProfit;
        currency = accCur;
      } else if (quoteCurrencyForFx !== accCur && rate != null && !isNaN(rate) && rate > 0) {
        profitLoss = igProfit * rate;
        currency = accCur;
      } else {
        profitLoss = igProfit;
        currency = igProfitCurrency || instrumentCurrency;
      }
    } else {
      profitLoss = rawProfitInDealCurrency;
      currency = instrumentCurrency;
      if (accCur && instrumentCurrency !== accCur && rate != null && !isNaN(rate) && rate > 0) {
        profitLoss = profitLoss * rate;
        currency = accCur;
      }
    }

    const openMeta = peekDealOpenMeta(dealIdKey);
    const pendingReason = consumePendingCloseReason(dealIdKey);
    const dslPeek = peekDynamicStopLossForDeal(dealIdKey);
    const closeReason =
      closeExtra?.closeReason ??
      pendingReason ??
      inferIgCloseReason(pos, dslPeek, exit);
    const stopLevelAtClose =
      closeExtra?.stopLevelAtClose ??
      dslPeek?.lastStopLevel ??
      (pos.stopLevel != null && !isNaN(pos.stopLevel) ? pos.stopLevel : undefined);

    const tx = appendTransaction({
      timestamp: new Date().toISOString(),
      openedAt: openTxTimestamp(pos),
      type: 'closed',
      dealId: dealIdKey,
      epic: pos.epic ?? '',
      instrumentName: pos.instrumentName,
      direction: pos.direction,
      size,
      entry,
      exit,
      profitLoss,
      currency,
      profile: currentIgProfile(),
      source: openMeta?.source,
      takeProfitLevel: openMeta?.takeProfitLevel,
      stopLossLevel: openMeta?.stopLossLevel,
      stopLevelAtClose,
      closeReason,
      rulesRunLabel: openMeta?.rulesRunLabel,
    });
    persisted = true;
    if (tx) {
      io.emit('transaction_added', tx);
      const liveRulesDeps = getLiveRulesEngineDeps();
      if (liveRulesDeps && pos.epic) {
        onLiveRulesTransactionClosed(liveRulesDeps, pos.epic, tx);
      }
    }
  } catch {
    if (!persisted) loggedClosedDealIds.delete(dealIdKey);
    /* ignore – transaction log is best-effort */
  }
}

/** Run scheduled rows that are due (or within 60s) for these deal ids before forced flatten. */
async function runDueScheduledClosesForDeals(
  session: IgSession,
  io: Server,
  dealIds: Set<string>,
  now: number
): Promise<void> {
  if (dealIds.size === 0) return;
  const due = scheduledCloses.filter((s) => dealIds.has(s.dealId) && s.closeAt <= now + 60000);
  if (due.length === 0) return;
  for (const s of due) {
    const ok = await executeScheduledCloseEntry(session, io, s, 'Position closed at scheduled time');
    if (ok) {
      scheduledCloses = scheduledCloses.filter((row) => row.dealId !== s.dealId);
    }
  }
  saveScheduledCloses(scheduledCloses);
  emitScheduledCloses(io);
}

/** Positions IG still lists after we already logged a close (stale listing). */
function filterGhostClosedPositions(
  positions: Awaited<ReturnType<typeof getPositions>>,
  epicTrim: string
): { open: Awaited<ReturnType<typeof getPositions>>; ghostCount: number } {
  const forEpic = positions.filter((p) => p.epic === epicTrim);
  const open = forEpic.filter((p) => {
    const id = (p.dealId || '').trim();
    return !id || !loggedClosedDealIds.has(id);
  });
  return { open, ghostCount: forEpic.length - open.length };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Close one scheduled row via IG. Keeps persisted row on failure so the 5s scheduler can retry.
 * @returns true when close succeeded (caller may remove from scheduled-closes.json).
 */
async function executeScheduledCloseEntry(
  session: IgSession,
  io: Server,
  s: ScheduledCloseEntry,
  successLogLabel: string
): Promise<boolean> {
  try {
    let posBeforeClose: Awaited<ReturnType<typeof getPositions>>[number] | undefined;
    try {
      const positions = await getPositions(session);
      posBeforeClose = positions.find((p) => p.dealId === s.dealId);
      if (!posBeforeClose) {
        io.emit('log', `Scheduled close skipped (${s.dealId}): position no longer open`);
        return true;
      }
    } catch {
      /* ignore – still attempt close */
    }
    recentlyClosedByUs[s.dealId] = Date.now();
    setPendingCloseReason(s.dealId, 'scheduled');
    const closeResult = await closePosition(session, { dealId: s.dealId, direction: s.direction, size: s.size });
    let closeConf: CloseConfirmation | undefined;
    try {
      const conf = await pollDealConfirmation(session, closeResult.dealReference, { maxAttempts: 15, intervalMs: 300 });
      if (conf?.dealStatus === 'ACCEPTED') {
        closeConf = { level: conf.level, profit: conf.profit, profitCurrency: conf.profitCurrency };
      }
    } catch { /* ignore */ }
    if (posBeforeClose) {
      closeConf = await enrichCloseConfFromHistory(session, posBeforeClose, closeConf, session.currencyIsoCode);
      await recordTransactionFromPosition(io, session, posBeforeClose, s.size, closeConf, session.currencyIsoCode, {
        closeReason: 'scheduled',
      });
    }
    io.emit('log', `${successLogLabel}: ${s.dealId}`);
    io.emit('position_closed', { dealId: s.dealId });
    await pollAndEmitPositions(session, io);
    return true;
  } catch (err) {
    delete recentlyClosedByUs[s.dealId];
    const msg = err instanceof Error ? err.message : 'Close failed';
    io.emit('log', `Scheduled close error (${s.dealId}): ${msg}`);
    return false;
  }
}

type LiveChartSeedSample = {
  ts: number;
  mid: number;
  spread: number;
  bid?: number;
  offer?: number;
  marketState?: string | null;
};

function mergeLiveDaySeedSamples(recorded: RecordedSample[], ig: LiveChartSeedSample[]): LiveChartSeedSample[] {
  const byTs = new Map<number, LiveChartSeedSample>();
  for (const s of ig) {
    byTs.set(s.ts, { ts: s.ts, mid: s.mid, spread: s.spread });
  }
  for (const r of recorded) {
    byTs.set(r.ts, {
      ts: r.ts,
      mid: (r.bid + r.offer) / 2,
      spread: r.spread,
      bid: r.bid,
      offer: r.offer,
    });
  }
  return Array.from(byTs.values()).sort((a, b) => a.ts - b.ts);
}

function isIgHistoricalQuotaError(msg: string): boolean {
  return /exceeded-account-allowance|exceeded-account-historical-data-allowance|allowance/i.test(msg);
}

/** Today (Europe/London) intraday history — IG minutes when quota allows; optional SQLite merge (config). */
async function fetchAndEmitLiveDaySeed(session: IgSession, epic: string, io: Server): Promise<void> {
  const cfg = loadConfig();
  const useRecorded =
    cfg.ui?.liveChartUseRecordedSamples === true ||
    isRecording() ||
    cfg.ui?.persistStreamSamplesWhileTrading === true;
  const now = Date.now();
  const londonDay = londonDateKeyFromTimestamp(now);
  if (
    lastDaySeedCache &&
    lastDaySeedCache.epic === epic &&
    lastDaySeedCache.londonDay === londonDay &&
    now - lastDaySeedCache.at < DAY_SEED_CACHE_TTL_MS
  ) {
    io.emit('live_chart_day_seed', { epic, londonDay, samples: lastDaySeedCache.samples, cached: true });
    return;
  }
  const fromMs = londonDayStartMs(now);
  const toMs = now;
  const recorded = useRecorded ? getRecordedSamplesFiltered(epic, { fromTs: fromMs, toTs: toMs }) : [];
  let igSamples: LiveChartSeedSample[] = [];
  const igBlocked = now < igHistoricalBlockedUntilMs;
  if (igBlocked) {
    if (useRecorded) {
      io.emit(
        'log',
        'Live chart: IG historical quota exhausted — using today\'s locally saved stream samples only (chart fills as you stream).'
      );
    } else {
      io.emit(
        'log',
        'Live chart: IG historical quota exhausted — chart uses live stream only (recorded samples disabled in config).'
      );
    }
  } else {
    try {
      const { samples, allowance } = await getHistoricalPricesRange(session, epic, fromMs, toMs, 'MINUTE');
      igSamples = samples.map((s) => ({ ts: s.ts, mid: s.mid, spread: s.spread }));
      const { remaining, total } = allowance;
      if (remaining <= 0) {
        igHistoricalBlockedUntilMs = now + Math.max(3600000, (allowance.expirySeconds || 3600) * 1000);
      }
      io.emit(
        'log',
        `Live chart: IG intraday seed ${igSamples.length} points (London ${londonDay}). Quota ${remaining}/${total} remaining`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isIgHistoricalQuotaError(msg)) {
        igHistoricalBlockedUntilMs = now + 3600000;
        io.emit(
          'log',
          useRecorded
            ? 'Live chart: IG historical quota exhausted — using locally saved stream samples for today (if any). The chart will grow from the live stream (~1 sample/sec).'
            : 'Live chart: IG historical quota exhausted — chart will grow from the live stream only (~1 sample/sec).'
        );
      } else {
        io.emit('log', 'Live chart day seed (IG): ' + msg);
      }
    }
  }
  const merged = mergeLiveDaySeedSamples(recorded, igSamples);
  if (merged.length === 0) {
    if (igBlocked || igSamples.length === 0) {
      io.emit(
        'log',
        'Live chart: no earlier-today data yet for this instrument — keep Trade open to build today\'s chart locally (no IG backfill until quota resets).'
      );
    }
    return;
  }
  lastDaySeedCache = { epic, londonDay, at: now, samples: merged };
  io.emit('live_chart_day_seed', { epic, londonDay, samples: merged, cached: false });
  const recordedNote = useRecorded ? `${recorded.length} recorded, ` : '';
  io.emit(
    'log',
    `Live chart: seeded ${merged.length} samples from start of London day (${recordedNote}${igSamples.length} IG)`
  );
}

function scheduleLiveDaySeed(session: IgSession, epic: string, io: Server): void {
  const now = Date.now();
  const last = daySeedLastAttemptByEpic[epic] ?? 0;
  if (now - last < DAY_SEED_MIN_INTERVAL_MS && daySeedInflightEpic === epic) return;
  if (daySeedInflight && daySeedInflightEpic === epic) return;
  daySeedLastAttemptByEpic[epic] = now;
  daySeedInflightEpic = epic;
  daySeedInflight = fetchAndEmitLiveDaySeed(session, epic, io)
    .catch(() => {
      /* logged inside */
    })
    .finally(() => {
      if (daySeedInflightEpic === epic) {
        daySeedInflightEpic = null;
        daySeedInflight = null;
      }
    });
}

async function fetchAndEmitProbesBackfill(session: IgSession, epic: string, io: Server): Promise<void> {
  const now = Date.now();
  if (lastBackfillCache && lastBackfillCache.epic === epic && now - lastBackfillCache.at < BACKFILL_CACHE_TTL_MS) {
    io.emit('probes_backfill', { samples: lastBackfillCache.samples, allowance: lastBackfillCache.allowance });
    io.emit('log', 'Probes backfill: served from cache (avoid duplicate request within 60s)');
    return;
  }
  const cfg = loadConfig();
  const maxDays = cfg.ui?.probesBackfillDays ?? 30;
  if (maxDays <= 0) {
    io.emit('probes_backfill_error', 'Backfill disabled (probesBackfillDays ≤ 0 in config)');
    io.emit('log', 'Probes backfill: disabled (probesBackfillDays ≤ 0)');
    return;
  }
  const short = cfg.ui?.probesShortPeriod ?? 5;
  const medium = cfg.ui?.probesMediumPeriod ?? 60;
  const long = cfg.ui?.probesLongPeriod ?? 1440;
  const longestMinutes = Math.max(short, medium, long);
  const days = Math.min(Math.max(1, Math.ceil(longestMinutes / (24 * 60))), maxDays);
  try {
    const { samples, allowance } = await getHistoricalPrices(session, epic, { resolution: 'HOUR', days });
    lastBackfillCache = { epic, at: Date.now(), samples, allowance };
    const used = samples.length;
    const { total, remaining, expirySeconds } = allowance;
    const pct = total > 0 ? ((total - remaining) / total * 100).toFixed(1) : '?';
    io.emit('probes_backfill', { samples, allowance: { total, remaining, expirySeconds } });
    io.emit('log', `Probes backfill: ${used} points (${days}d). IG quota: ${remaining}/${total} remaining (${pct}% used this period, resets in ${expirySeconds}s)`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isQuotaExceeded = /exceeded-account-historical-data-allowance|allowance/i.test(msg);
    const userMsg = isQuotaExceeded
      ? 'IG historical data allowance exhausted. Try again after the quota resets.'
      : msg;
    io.emit('probes_backfill_error', userMsg);
    io.emit('log', 'Probes backfill: ' + msg);
  }
}

function persistAndRunScheduler(session: IgSession, io: Server): void {
  saveScheduledCloses(scheduledCloses);
  emitScheduledCloses(io);
  if (closeSchedulerTimer) return;
  closeSchedulerTimer = setInterval(async () => {
    const now = Date.now();
    const toRun = scheduledCloses.filter((s) => now >= s.closeAt);
    for (const s of toRun) {
      const ok = await executeScheduledCloseEntry(session, io, s, 'Position closed at scheduled time');
      if (ok) {
        scheduledCloses = scheduledCloses.filter((row) => row.dealId !== s.dealId);
      }
    }
    saveScheduledCloses(scheduledCloses);
    emitScheduledCloses(io);
    if (scheduledCloses.length === 0 && closeSchedulerTimer) {
      clearInterval(closeSchedulerTimer);
      closeSchedulerTimer = null;
    }
  }, 5000);
}

async function runOverdueCloses(session: IgSession, io: Server): Promise<void> {
  const now = Date.now();
  const toRun = scheduledCloses.filter((s) => now >= s.closeAt);
  for (const s of toRun) {
    const ok = await executeScheduledCloseEntry(session, io, s, 'Position closed (overdue)');
    if (ok) {
      scheduledCloses = scheduledCloses.filter((row) => row.dealId !== s.dealId);
    }
  }
  saveScheduledCloses(scheduledCloses);
  emitScheduledCloses(io);
}

type EngineStatus = 'ready' | 'connected' | 'running' | 'stopped';

function currentIgProfile(): IgProfileId {
  const p = loadConfig().activeProfile;
  return p === 'live' ? 'live' : 'demo';
}

function accountToClient(session: IgSession) {
  const cfg = loadConfig();
  return {
    accountId: session.accountId,
    accountType: session.accountType,
    accountName: session.accountName,
    currencyIsoCode: session.currencyIsoCode,
    reroutingEnvironment: session.reroutingEnvironment,
    activeProfile: cfg.activeProfile || 'demo',
  };
}

export function registerSocketHandlers(io: Server): void {
  const ioEmit = io.emit.bind(io);
  io.emit = ((event: string, ...args: unknown[]) => {
    if (event === 'log' && typeof args[0] === 'string') {
      appendAppLogMessage(args[0]);
    }
    return ioEmit(event, ...args);
  }) as Server['emit'];

  let engineStatus: EngineStatus = 'ready';
  let currentSession: IgSession | null = null;
  /** Cached marketDetails for tab reload (skip redundant IG calls while stream stays up). */
  const lastMarketDetailsByEpic: Record<string, { at: number; payload: Record<string, unknown> }> = {};
  const MARKET_DETAILS_REUSE_MS = 120000;
  let persistStreamSamplesWhileTrading = false;

  /** @returns true when epic has no open positions left (or only stale IG listings of already-closed deals). */
  async function executeRulesForcedCloseSweep(epic: string): Promise<boolean> {
    if (!currentSession) return false;
    const cfg = loadConfig();
    const epicTrim = (epic?.trim() || cfg.epic || '').trim();
    if (!epicTrim) return true;
    let anyError = false;
    try {
      const now = Date.now();
      let positions = await getPositions(currentSession);
      let filtered = filterGhostClosedPositions(positions, epicTrim);
      if (filtered.open.length === 0) {
        if (filtered.ghostCount > 0) {
          io.emit(
            'log',
            `Rules forced close: IG still listing ${filtered.ghostCount} already-closed deal(s) — treating as flat`
          );
        }
        return true;
      }
      await runDueScheduledClosesForDeals(
        currentSession,
        io,
        new Set(filtered.open.map((p) => p.dealId)),
        now
      );
      positions = await getPositions(currentSession);
      filtered = filterGhostClosedPositions(positions, epicTrim);
      if (filtered.open.length === 0) {
        return true;
      }
      const forEpic = filtered.open;
      for (const pos of forEpic) {
        const dealId = (pos.dealId || '').trim();
        if (dealId && loggedClosedDealIds.has(dealId)) {
          continue;
        }
        try {
          const posBeforeClose = pos;
          recentlyClosedByUs[pos.dealId] = Date.now();
          setPendingCloseReason(pos.dealId, 'forced');
          const closeDirection = pos.direction === 'BUY' ? 'SELL' : 'BUY';
          const closeResult = await closePosition(currentSession, {
            dealId: pos.dealId,
            direction: closeDirection,
            size: pos.size,
          });
          let closeConf: CloseConfirmation | undefined;
          try {
            const conf = await pollDealConfirmation(currentSession, closeResult.dealReference, {
              maxAttempts: 15,
              intervalMs: 300,
            });
            if (conf?.dealStatus === 'ACCEPTED') {
              closeConf = { level: conf.level, profit: conf.profit, profitCurrency: conf.profitCurrency };
            }
          } catch { /* ignore */ }
          closeConf = await enrichCloseConfFromHistory(
            currentSession,
            posBeforeClose,
            closeConf,
            currentSession.currencyIsoCode
          );
          await recordTransactionFromPosition(
            io,
            currentSession,
            posBeforeClose,
            pos.size,
            closeConf,
            currentSession.currencyIsoCode,
            { closeReason: 'forced' }
          );
          scheduledCloses = scheduledCloses.filter((s) => s.dealId !== pos.dealId);
          saveScheduledCloses(scheduledCloses);
          emitScheduledCloses(io);
          io.emit('log', 'Rules forced close: position closed ' + pos.dealId);
          io.emit('position_closed', { dealId: pos.dealId });
        } catch (err) {
          delete recentlyClosedByUs[pos.dealId];
          anyError = true;
          const msg = err instanceof Error ? err.message : 'Close failed';
          io.emit('log', 'Rules forced close error (' + pos.dealId + '): ' + msg);
        }
      }
      await pollAndEmitPositions(currentSession, io);
      await sleepMs(1500);
      let after = await getPositions(currentSession);
      let afterFiltered = filterGhostClosedPositions(after, epicTrim);
      if (afterFiltered.open.length > 0 && afterFiltered.ghostCount > 0) {
        await sleepMs(1500);
        after = await getPositions(currentSession);
        afterFiltered = filterGhostClosedPositions(after, epicTrim);
      }
      if (afterFiltered.open.length > 0) {
        io.emit(
          'log',
          `Rules forced close incomplete — ${afterFiltered.open.length} position(s) still open for ${epicTrim} (will retry)`
        );
        return false;
      }
      if (afterFiltered.ghostCount > 0) {
        io.emit(
          'log',
          `Rules forced close: IG still listing ${afterFiltered.ghostCount} already-closed deal(s) — treating as flat`
        );
      }
      return !anyError;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Rules forced close sweep failed';
      io.emit('log', msg);
      return false;
    }
  }

  /** Push probe stats ~1 Hz while streaming (backup if stream callback misses an emit). */
  let liveProbeStatsTimer: ReturnType<typeof setInterval> | null = null;
  function emitLiveProbeStatsIfReady(epic: string): void {
    const probeSnap = getLiveProbeStatsSnapshot(epic);
    if (!probeSnap) return;
    io.emit('live_probe_stats', {
      epic,
      dayStart: probeSnap.dayStart,
      probes: probeSnap.probes,
      probeCoverage: probeSnap.probeCoverage,
    });
  }

  /** Fill probe windows at 1 Hz with last quote when IG sends no merge (flat market). Rules still use live ticks only. */
  function advanceProbesHeldLastQuoteIfNeeded(epic: string): void {
    const liveRulesDeps = getLiveRulesEngineDeps();
    if (!liveRulesDeps || !epic) return;
    const entry = lastStreamTickByEpic[epic];
    if (!entry || Date.now() - entry.at > HOLD_LAST_PROBE_STALE_MS) return;
    advanceLiveStreamProbes(liveRulesDeps, epic, entry.tick);
  }

  /** 1 Hz SQLite writes with last quote when IG is quiet (matches probe hold-last cadence). */
  function recordHeldDbSampleIfNeeded(epic: string): void {
    const entry = lastStreamTickByEpic[epic];
    if (!entry || Date.now() - entry.at > HOLD_LAST_PROBE_STALE_MS) return;
    const t = entry.tick;
    const data = {
      bid: String(t.bid),
      offer: String(t.offer),
      spread: String(t.spread),
    };
    const sentiment = lastClientSentimentByEpic[epic] ?? null;
    if (isRecording()) {
      if (recordPrice(epic, data, sentiment)) {
        io.emit('recorded_sample', {
          epic,
          ts: Date.now(),
          bid: data.bid,
          offer: data.offer,
          spread: data.spread,
        });
      }
    } else if (persistStreamSamplesWhileTrading) {
      recordStreamSample(epic, data, sentiment);
    }
  }

  function startLiveProbeStatsTimer(): void {
    if (liveProbeStatsTimer) return;
    liveProbeStatsTimer = setInterval(() => {
      if (!isStreaming()) return;
      const cfg = loadConfig();
      const epic = (streamEpicCache || cfg.epic || '').trim();
      if (!epic) return;
      advanceProbesHeldLastQuoteIfNeeded(epic);
      recordHeldDbSampleIfNeeded(epic);
      emitLiveProbeStatsIfReady(epic);
    }, 1000);
  }

  function stopLiveProbeStatsTimer(): void {
    if (liveProbeStatsTimer) {
      clearInterval(liveProbeStatsTimer);
      liveProbeStatsTimer = null;
    }
  }

  function startSessionMaintenanceTimer(): void {
    if (liveRulesMaintenanceTimer) return;
    liveRulesMaintenanceTimer = setInterval(() => {
      if (!currentSession) return;
      const cfg = loadConfig();
      const epic = (streamEpicCache || cfg.epic || '').trim();
      const liveRulesDeps = getLiveRulesEngineDeps();
      if (!epic || !liveRulesDeps) return;
      void runServerForcedCloseClock(liveRulesDeps, epic);
      void runLiveRulesScheduledTasks(liveRulesDeps, epic);
    }, 30000);
  }

  /** @deprecated alias — same timer (forced close + rules housekeeping). */
  function startLiveRulesMaintenanceTimer(): void {
    startSessionMaintenanceTimer();
  }

  /** Load persisted closes, run overdue, and start the 5s close scheduler while logged in. */
  async function ensureSessionScheduledCloses(session: IgSession, io: Server): Promise<void> {
    scheduledCloses = loadScheduledCloses();
    await runOverdueCloses(session, io);
    if (scheduledCloses.length > 0) {
      persistAndRunScheduler(session, io);
      io.emit('log', 'Scheduled closes active: ' + scheduledCloses.length);
    }
    emitScheduledCloses(io);
  }

  function stopLiveRulesMaintenanceTimer(): void {
    if (liveRulesMaintenanceTimer) {
      clearInterval(liveRulesMaintenanceTimer);
      liveRulesMaintenanceTimer = null;
    }
  }
  /** Lightstreamer can fire far faster than 1 Hz; throttling socket emits avoids starving the ping/pong and the browser main thread. */
  let lastPriceSocketEmitTs = 0;
  const PRICE_SOCKET_EMIT_MIN_MS = 100;

  async function fetchDayStartWithLog(session: IgSession, epic: string): Promise<number | null> {
    try {
      const price = await getDayStartPrice(session, epic);
      if (price == null) {
        io.emit('log', 'Day start: unavailable for ' + epic + ' (no daily candle from IG)');
      }
      return price;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      io.emit('log', 'Day start: failed for ' + epic + ' – ' + msg);
      return null;
    }
  }

  async function fetchAndEmitMarketDetails(
    session: IgSession,
    epic: string,
    target?: Socket
  ): Promise<void> {
    try {
      const [market, trading, dayStartBuy, clientSentiment] = await Promise.all([
        getMarketDetails(session, epic),
        getMarketTradingInfo(session, epic).catch(() => ({ defaultCloseAt: null, is24_7: false, marketTimes: undefined })),
        fetchDayStartWithLog(session, epic),
        getClientSentiment(session, epic, {
          debugLog: (msg) => io.emit('log', msg),
        }).catch((err) => {
          io.emit('log', 'Sentiment: ' + (err?.message || err));
          return null;
        }),
      ]);
      if (clientSentiment) {
        io.emit('log', 'Sentiment: ' + clientSentiment.longPct + '% long / ' + clientSentiment.shortPct + '% short');
      }
      lastClientSentimentByEpic[epic] = clientSentiment ?? null;
      saveDealingSnapshot(epic, buildDealingSnapshotFromMarketInfo(trading));
      let dealingWeekLondon: ReturnType<typeof dealingWeekFromMarketTimes> = null;
      let dealingScheduleSource: 'ig' | 'default' | null = null;
      if (trading.is24_7) {
        dealingWeekLondon = null;
      } else {
        dealingWeekLondon = dealingWeekFromMarketTimes(trading.marketTimes, trading.is24_7);
        if (dealingWeekLondon) {
          dealingScheduleSource = 'ig';
        } else {
          dealingWeekLondon = defaultDealingWeekLondonMonFri();
          dealingScheduleSource = 'default';
        }
      }
      const instTz = getInstrumentSettings(epic)?.tradingRulesScheduleTimezone;
      const scheduleTzInfo = resolveMarketScheduleTimezone(epic, {
        savedInstrumentTz: instTz,
        is24_7: trading.is24_7,
        dealingScheduleSource: dealingScheduleSource ?? undefined,
      });
      const payload = {
        epic,
        marketScheduleTimezone: scheduleTzInfo.timezone,
        marketScheduleTimezoneSource: scheduleTzInfo.source,
        marketScheduleTimezoneReason: scheduleTzInfo.reason,
        minDealSize: market?.minDealSize ?? null,
        currencyCode: market?.currencyCode ?? null,
        contractSize: market?.contractSize ?? null,
        marginFactor: market?.marginFactor ?? null,
        lotSize: market?.lotSize ?? null,
        valueOfOnePip: market?.valueOfOnePip ?? null,
        scalingFactor: market?.scalingFactor ?? null,
        exchangeRateToAccount: market?.exchangeRateToAccount ?? null,
        defaultCloseAt: trading.defaultCloseAt,
        is24_7: trading.is24_7,
        dealingWeekLondon,
        dealingScheduleSource,
        dayStartBuy: dayStartBuy ?? null,
        clientSentiment: clientSentiment ?? null,
      };
      liveMarketContextByEpic[epic] = {
        is24_7: trading.is24_7,
        dealingWeekLondon,
        contractSize: market?.contractSize ?? 1,
      };
      lastMarketDetailsByEpic[epic] = { at: Date.now(), payload };
      if (target) target.emit('marketDetails', payload);
      else io.emit('marketDetails', payload);
    } catch (err) {
      lastClientSentimentByEpic[epic] = null;
      const msg = err instanceof Error ? err.message : String(err);
      io.emit('log', 'Market details: failed for ' + epic + ' – ' + msg);
      const scheduleTzFallback = resolveMarketScheduleTimezone(epic, { is24_7: false, dealingScheduleSource: 'default' });
      const empty = {
        epic,
        marketScheduleTimezone: scheduleTzFallback.timezone,
        marketScheduleTimezoneSource: scheduleTzFallback.source,
        marketScheduleTimezoneReason: scheduleTzFallback.reason,
        minDealSize: null,
        currencyCode: null,
        contractSize: null,
        marginFactor: null,
        lotSize: null,
        valueOfOnePip: null,
        scalingFactor: null,
        exchangeRateToAccount: null,
        defaultCloseAt: null,
        is24_7: false,
        dealingWeekLondon: defaultDealingWeekLondonMonFri(),
        dealingScheduleSource: 'default' as const,
        dayStartBuy: null,
        clientSentiment: null,
      };
      if (target) target.emit('marketDetails', empty);
      else io.emit('marketDetails', empty);
    }
  }

  /** Clear live market header fields after IG logout. */
  function emitClearMarketDetails(io: Server): void {
    const epic = loadConfig().epic || '';
    io.emit('marketDetails', {
      epic,
      minDealSize: null,
      currencyCode: null,
      contractSize: null,
      marginFactor: null,
      lotSize: null,
      valueOfOnePip: null,
      scalingFactor: null,
      exchangeRateToAccount: null,
      defaultCloseAt: null,
      is24_7: false,
      dealingWeekLondon: null,
      dealingScheduleSource: null,
      marketScheduleTimezone: 'Europe/London',
      marketScheduleTimezoneSource: 'default',
      marketScheduleTimezoneReason: '',
      dayStartBuy: null,
      clientSentiment: null,
    });
  }

  /** Stop stream/recording but keep IG login (status → connected). */
  function doStopStream(logMsg?: string): void {
    lastPriceSocketEmitTs = 0;
    loggedClosedDealIds.clear();
    streamEpicCache = null;
    lastStreamTickByEpic = {};
    invalidateRecordedCountCache();
    stopStream();
    if (positionsPollTimer) {
      clearInterval(positionsPollTimer);
      positionsPollTimer = null;
    }
    if (ordersPollTimer) {
      clearInterval(ordersPollTimer);
      ordersPollTimer = null;
    }
    clearDynamicStopLossTracking();
    stopLiveProbeStatsTimer();
    io.emit('price_update', null);
    io.emit('dynamic_stop_loss_status', []);
    if (recordingStatusTimer) {
      clearInterval(recordingStatusTimer);
      recordingStatusTimer = null;
    }
    recordingStartedBySchedule = false;
    stopRecording();
    const checkpoint = checkpointRecordingDbForCopy();
    emitRecordingStatus(io);
    engineStatus = currentSession ? 'connected' : 'ready';
    io.emit('status', engineStatus);
    updateSleepPrevention(io, currentSession !== null);
    if (logMsg) io.emit('log', logMsg);
    if (checkpoint.ok && checkpoint.detail !== 'no recordings database file yet') {
      const dbInfo = getRecordingDbInfo();
      io.emit(
        'log',
        `Recordings: ${checkpoint.detail} — safe to copy price_records.db from your data folder (${dbInfo.dbPath})`
      );
    } else if (!checkpoint.ok) {
      io.emit('log', `Recordings: checkpoint failed — ${checkpoint.detail}`);
    }
  }

  function doStop(logMsg?: string): void {
    doStopStream();
    currentSession = null;
    scheduledCloses = [];
    previousPositions = [];
    positionsBaselineEstablished = false;
    previousWorkingOrderIds = new Set();
    for (const k of Object.keys(pendingOrderCloses)) delete pendingOrderCloses[k];
    engineStatus = 'stopped';
    io.emit('status', engineStatus);
    io.emit('account', null);
    io.emit('positions', []);
    io.emit('working_orders', []);
    io.emit('scheduled_closes', []);
    emitClearMarketDetails(io);
    updateSleepPrevention(io, false);
    io.emit('log', logMsg || 'Stopped');
  }

  /** IG deal placement for server-side rules (same path as socket placeDeal). */
  async function executePlaceRulesDeal(params: PlaceRulesDealParams): Promise<boolean> {
    const session = currentSession;
    if (!session) return false;
    const epic = params.epic?.trim();
    const size = params.size?.trim();
    if (!epic || !size) return false;
    const direction = params.direction === 'SELL' ? 'SELL' : 'BUY';
    const cfg = loadConfig();
    let expiry = cfg.defaultExpiry || 'DFB';
    let currencyCode = cfg.currencyCode || 'GBP';
    let market: Awaited<ReturnType<typeof getMarketDetails>> = null;
    try {
      market = await getMarketDetails(session, epic);
      if (market) {
        expiry = market.expiry;
        if (market.currencyCode) currencyCode = market.currencyCode;
      } else {
        expiry = inferExpiry(epic, cfg.defaultExpiry);
      }
    } catch {
      expiry = inferExpiry(epic, cfg.defaultExpiry);
    }
    const dslScope = direction === 'SELL' ? 'rules-sell' : 'rules-buy';
    const dslSettings = resolveDynamicStopLossSettings(epic, cfg, dslScope);
    const omitTp = shouldOmitTakeProfitForDeal(epic, cfg, dslScope);
    let takeProfit = params.takeProfit?.trim() ? parseFloat(params.takeProfit) : undefined;
    const stopLoss = params.stopLoss?.trim() ? parseFloat(params.stopLoss) : undefined;
    if (omitTp) takeProfit = undefined;
    const bid = params.bid;
    const offer = params.offer;
    const entryPrice = direction === 'BUY' ? offer : bid;
    const dealRef = 'TT-' + Date.now();
    stashOpenMetaForDeal({
      key: dealRef,
      epic,
      source: 'rules',
      takeProfit,
      stopLoss,
    });
    try {
      const result = await createPosition(session, {
        epic,
        direction,
        size,
        expiry,
        currencyCode,
        dealReference: dealRef,
        takeProfit: takeProfit && !isNaN(takeProfit) ? takeProfit : undefined,
        stopLoss: stopLoss && !isNaN(stopLoss) ? stopLoss : undefined,
        entryPrice: takeProfit != null || stopLoss != null ? entryPrice : undefined,
      });
      io.emit('log', 'Server rules deal submitted: ' + result.dealReference);
      const conf = await pollDealConfirmation(session, result.dealReference);
      if (conf.dealStatus === 'REJECTED') {
        io.emit('log', 'Server rules deal rejected: ' + (conf.reason || 'Unknown'));
        return false;
      }
      io.emit('deal_placed', {
        dealReference: result.dealReference,
        dealId: conf.dealId || undefined,
        epic,
        direction,
        source: 'rules',
      });
      let placedPosition: Awaited<ReturnType<typeof getPositions>>[number] | undefined;
      try {
        const positions = await pollAndEmitPositions(session, io);
        placedPosition = positions.find(
          (p) => (conf.dealId && p.dealId === conf.dealId) || p.dealReference === dealRef
        );
      } catch { /* ignore */ }
      const rulesRegDealId = placedPosition?.dealId ?? conf.dealId;
      if (rulesRegDealId) {
        moveDealOpenMeta(dealRef, rulesRegDealId);
        registerServerRulesPlacedDeal(rulesRegDealId, direction);
      }
      if (placedPosition) {
        emitTransactionOpenIfNew(io, placedPosition, epic, currencyCode);
      }
      if (dslSettings) {
        const regId = placedPosition?.dealId ?? conf.dealId;
        const entry = placedPosition?.level ?? entryPrice ?? 0;
        const sizeNum = placedPosition?.size ?? parseFloat(size);
        const cs = market?.contractSize ?? 1;
        if (regId && entry > 0 && sizeNum > 0) {
          registerDynamicStopLoss({
            dealId: regId,
            epic,
            direction,
            entryPrice: entry,
            size: sizeNum,
            contractSize: cs,
            settings: dslSettings,
            initialStopLevel: placedPosition?.stopLevel ?? null,
            log: (msg) => io.emit('log', msg),
          });
          io.emit('dynamic_stop_loss_status', getDynamicStopLossStatuses());
        }
      }
      if (params.closeAt?.trim()) {
        const closeAtMs = new Date(params.closeAt).getTime();
        if (!isNaN(closeAtMs) && closeAtMs > Date.now()) {
          let dealId: string | undefined = conf.dealId;
          let closeSize = parseFloat(size);
          let closeDir = direction;
          if (!dealId) {
            await new Promise((r) => setTimeout(r, 2000));
            const positions = await getPositions(session);
            const pos = positions.find((p) => p.dealReference === dealRef);
            if (pos) {
              dealId = pos.dealId;
              closeSize = pos.size;
              closeDir = pos.direction;
            }
          }
          if (dealId) {
            scheduledCloses.push({
              dealId,
              direction: closeDir === 'BUY' ? 'SELL' : 'BUY',
              size: closeSize,
              closeAt: closeAtMs,
              source: 'rules',
            });
            persistAndRunScheduler(session, io);
          }
        }
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Place deal failed';
      io.emit('log', 'Server rules deal error: ' + msg);
      return false;
    }
  }

  const liveRulesDeps: LiveRulesEngineDeps = {
    getSession: () => currentSession,
    getStreamEpic: () => streamEpicCache,
    getSentiment: (epic) => lastClientSentimentByEpic[epic] ?? null,
    getProbeFilterOpts: (epic) => {
      const ctx = liveMarketContextByEpic[epic];
      return {
        is24_7: ctx?.is24_7 ?? false,
        dealingWeekLondon: ctx?.dealingWeekLondon ?? defaultDealingWeekLondonMonFri(),
      };
    },
    getContractSize: (epic) => liveMarketContextByEpic[epic]?.contractSize ?? 1,
    countOpenSlots: async (epic) => {
      const session = currentSession;
      if (!session) return 0;
      try {
        const [positions, orders] = await Promise.all([
          getPositions(session),
          getWorkingOrders(session),
        ]);
        const pos = positions.filter((p) => p.epic === epic).length;
        const ord = orders.filter((o) => o.epic === epic).length;
        return pos + ord;
      } catch {
        return 999;
      }
    },
    placeRulesDeal: executePlaceRulesDeal,
    runForcedCloseSweep: executeRulesForcedCloseSweep,
    log: (msg) => io.emit('log', msg),
    emitStatus: (payload) => io.emit('live_rules_status', payload),
  };
  setLiveRulesEngineDeps(liveRulesDeps);

  async function beginStreamingSession(session: IgSession, io: Server): Promise<void> {
    const cfg = loadConfig();
    persistStreamSamplesWhileTrading = cfg.ui?.persistStreamSamplesWhileTrading === true;
    scheduledCloses = loadScheduledCloses();
    await runOverdueCloses(session, io);
    let positions: Awaited<ReturnType<typeof getPositions>> = [];
    try {
      positions = await pollAndEmitPositions(session, io);
    } catch {
      io.emit('positions', []);
    }
    const openDealIds = new Set(positions.map((p) => p.dealId));
    const before = scheduledCloses.length;
    scheduledCloses = scheduledCloses.filter((s) => openDealIds.has(s.dealId));
    if (scheduledCloses.length !== before) {
      saveScheduledCloses(scheduledCloses);
      if (before > 0 && scheduledCloses.length === 0) {
        io.emit('log', 'Cleared stale scheduled closes (no open positions)');
      }
    }
    io.emit('scheduled_closes', scheduledCloses);
    if (positionsPollTimer) clearInterval(positionsPollTimer);
    positionsPollTimer = setInterval(() => {
      if (currentSession) pollAndEmitPositions(currentSession, io);
    }, 15000);
    try {
      await pollAndEmitWorkingOrders(session, io);
    } catch {
      io.emit('working_orders', []);
    }
    if (ordersPollTimer) clearInterval(ordersPollTimer);
    ordersPollTimer = setInterval(() => {
      if (currentSession) pollAndEmitWorkingOrders(currentSession, io);
    }, 15000);
    if (scheduledCloses.length > 0) {
      persistAndRunScheduler(session, io);
      io.emit('log', 'Scheduled closes loaded: ' + scheduledCloses.length);
    }
    const epic = cfg.epic || 'CS.D.CFDGOLD.CFD.IP';
    streamEpicCache = epic;
    try {
      await fetchAndEmitMarketDetails(session, epic);
      if (isStreaming() && streamEpicCache === epic) {
        io.emit('log', 'Stream already active: ' + epic);
        scheduleLiveDaySeed(session, epic, io);
        startLiveRulesMaintenanceTimer();
        startLiveProbeStatsTimer();
        updateSleepPrevention(io, true);
        return;
      }
      startStream(
        session,
        epic,
        (data) => {
          const epicNow = streamEpicCache;
          const sentiment = epicNow ? lastClientSentimentByEpic[epicNow] ?? null : null;
          if (epicNow && isRecording()) {
            if (recordPrice(epicNow, data, sentiment)) {
              io.emit('recorded_sample', { epic: epicNow, ts: Date.now(), bid: data.bid, offer: data.offer, spread: data.spread });
            }
          } else if (epicNow && persistStreamSamplesWhileTrading) {
            recordStreamSample(epicNow, data, sentiment);
          }
          const prices = epicNow && data ? parseStreamBidOffer(data) : null;
          if (currentSession && epicNow && prices) {
            const spreadNum =
              typeof data.spread === 'number' ? data.spread : parseFloat(String(data.spread));
            const rulesTick = {
              bid: prices.bid,
              offer: prices.offer,
              spread: isNaN(spreadNum) ? 0 : spreadNum,
              updateTime: data.updateTime,
              marketState: data.marketState,
            };
            lastStreamTickByEpic[epicNow] = { tick: rulesTick, at: Date.now() };
            const advanced = advanceLiveStreamProbes(liveRulesDeps, epicNow, rulesTick);
            if (advanced) emitLiveProbeStatsIfReady(epicNow);
            void onLiveRulesStreamTick(liveRulesDeps, epicNow, rulesTick, sentiment ?? null, advanced).catch(
              (err) => {
                const msg = err instanceof Error ? err.message : String(err);
                io.emit('log', 'Rules stream tick: ' + msg);
              }
            );
          }
          const now = Date.now();
          if (now - lastPriceSocketEmitTs < PRICE_SOCKET_EMIT_MIN_MS) return;
          lastPriceSocketEmitTs = now;
          io.emit('price_update', data);
          if (currentSession && epicNow && prices) {
            onDynamicStopLossPriceTick(
              currentSession,
              epicNow,
              prices.bid,
              prices.offer,
              (msg) => io.emit('log', msg)
            );
            io.emit('dynamic_stop_loss_status', getDynamicStopLossStatuses());
          }
        },
        (msg) => io.emit('log', msg)
      );
      io.emit('log', 'Streaming: ' + epic);
      scheduleLiveDaySeed(session, epic, io);
      const cfgStream = loadConfig();
      if (cfgStream.ui?.liveChartUseRecordedSamples === true) {
        setTimeout(() => {
          if (streamEpicCache === epic && isStreaming()) {
            lastDaySeedCache = null;
            scheduleLiveDaySeed(session, epic, io);
          }
        }, 12000);
      }
    } catch (streamErr) {
      const msg = streamErr instanceof Error ? streamErr.message : 'Stream failed';
      io.emit('log', 'Stream: ' + msg);
    }
    startLiveRulesMaintenanceTimer();
    startLiveProbeStatsTimer();
    updateSleepPrevention(io, true);
  }

  /** One begin-stream at a time (tab reload + schedule + manual start must not overlap). */
  let beginStreamingFlight: Promise<void> | null = null;
  function runBeginStreamingSession(session: IgSession, io: Server): Promise<void> {
    if (beginStreamingFlight) return beginStreamingFlight;
    const flight = beginStreamingSession(session, io).finally(() => {
      if (beginStreamingFlight === flight) beginStreamingFlight = null;
    });
    beginStreamingFlight = flight;
    return flight;
  }

  let recordingScheduleWasInWindow = false;
  let recordingScheduleStreamInProgress = false;
  let recordingScheduleTickInProgress = false;
  /** True when the 30s scheduler turned recording on; false when the user clicked Start recording in Research. */
  let recordingStartedBySchedule = false;

  function anyRulesEngineActive(): boolean {
    for (const running of rulesEngineRunningBySocket.values()) {
      if (running) return true;
    }
    const cfg = loadConfig();
    if (cfg.ui?.tradingRulesRunning) return true;
    const epic = (cfg.epic || '').trim();
    if (epic) {
      const inst = getInstrumentSettings(epic);
      if (inst?.tradingRulesRunning) return true;
    }
    return false;
  }

  /** Push server probe buffer + chart seed to one client after reload (stream may already be running). */
  async function syncClientWithLiveStream(socket: Socket, epic: string): Promise<void> {
    if (!epic.trim() || !currentSession) return;

    ensureRuntimeProbeState(epic);

    const emitServerProbeSeed = (): void => {
      const fromMs = londonDayStartMs(Date.now());
      const samples = getLiveProbeSeedForEpic(epic, fromMs);
      if (samples.length > 0) {
        socket.emit('live_stream_probe_seed', { epic, samples, source: 'server' });
        io.emit(
          'log',
          `Probes: sent ${samples.length} in-memory samples to reconnecting client (from London day start)`
        );
      } else if (isStreaming()) {
        io.emit('log', 'Probes: stream active — lookbacks fill at ~1 sample/sec');
      }
      const stats = getLiveProbeStatsSnapshot(epic);
      if (stats) {
        socket.emit('live_probe_stats', {
          epic,
          dayStart: stats.dayStart,
          probes: stats.probes,
          probeCoverage: stats.probeCoverage,
        });
        io.emit(
          'log',
          `Probes: reconnect stats short=${stats.probes.short.count} medium=${stats.probes.medium.count} long=${stats.probes.long.count}`
        );
      }
    };

    if (isStreaming()) {
      if (engineStatus !== 'running') {
        engineStatus = 'running';
        io.emit('status', engineStatus);
      }
      emitServerProbeSeed();
      if (lastDaySeedCache && lastDaySeedCache.epic === epic) {
        socket.emit('live_chart_day_seed', {
          epic,
          londonDay: lastDaySeedCache.londonDay,
          samples: lastDaySeedCache.samples,
          cached: true,
        });
      } else {
        scheduleLiveDaySeed(currentSession, epic, io);
      }
      emitLiveRulesHostStatus(io, epic, socket);
      return;
    }

    const cfg = loadConfig();
    const needStream =
      isServerRulesEngineEnabled(cfg, epic) ||
      anyRulesEngineActive() ||
      engineStatus === 'running' ||
      isStreaming();
    if (!needStream) return;

    io.emit('log', 'Reconnect: resuming price stream (rules or session expected stream)');
    try {
      await runBeginStreamingSession(currentSession, io);
      engineStatus = 'running';
      io.emit('status', engineStatus);
      emitServerProbeSeed();
      emitLiveRulesHostStatus(io, epic, socket);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      io.emit('log', 'Reconnect: stream resume failed — ' + msg);
    }
  }

  /** IG + probe sync after tab reload — must not block socket handler registration. */
  async function pushClientSessionState(socket: Socket, cfg: ReturnType<typeof loadConfig>): Promise<void> {
    try {
      if (!socket.connected) return;
      if (currentSession) {
        try {
          const positions = await getPositions(currentSession);
          if (!socket.connected) return;
          socket.emit('positions', positions);
        } catch {
          if (socket.connected) socket.emit('positions', []);
        }
        try {
          if (socket.connected) await pollAndEmitWorkingOrders(currentSession, io);
        } catch {
          if (socket.connected) socket.emit('working_orders', []);
        }
        const epic = cfg.epic || '';
        if (epic && socket.connected) {
          const cached = lastMarketDetailsByEpic[epic];
          if (cached && Date.now() - cached.at < MARKET_DETAILS_REUSE_MS) {
            socket.emit('marketDetails', cached.payload);
          } else {
            await fetchAndEmitMarketDetails(currentSession, epic, socket);
          }
        }
      }
      if (!socket.connected) return;
      const epicNow = (cfg.epic || '').trim();
      if (epicNow) {
        await syncClientWithLiveStream(socket, epicNow);
      } else {
        emitLiveRulesHostStatus(io, '', socket);
      }
      emitRecordingStatus(io);
      const schedCfg = getRecordingScheduleConfig();
      if (schedCfg) {
        const epicNow = (cfg.epic || '').trim();
        if (!epicNow) {
          socket.emit('recording_schedule_status', {
            enabled: true,
            inWindow: false,
            note: 'No instrument selected',
            mode: schedCfg.mode,
          });
        } else {
          const { inWindow, note } = await evaluateRecordingScheduleWindow(Date.now(), epicNow, schedCfg);
          if (socket.connected) {
            socket.emit('recording_schedule_status', {
              enabled: true,
              inWindow,
              note: note || null,
              mode: schedCfg.mode,
            });
          }
        }
      } else if (socket.connected) {
        socket.emit('recording_schedule_status', { enabled: false, inWindow: false, note: null, mode: null });
      }
      updateSleepPrevention(io, currentSession !== null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      io.emit('log', 'Client session sync: ' + msg);
    }
  }

  type RecordingScheduleRuntime = ScheduleWindowConfig & {
    stopStreamWhenDone: boolean;
    mode: 'fixed' | 'tradeHours';
    weekdaysOnly: boolean;
  };

  function getRecordingScheduleConfig(): RecordingScheduleRuntime | null {
    const ui = loadConfig().ui || {};
    if (!ui.recordingScheduleEnabled) return null;
    const mode = ui.recordingScheduleMode === 'tradeHours' ? 'tradeHours' : 'fixed';
    const start = (ui.recordingScheduleStartTime || '').trim();
    const stop = (ui.recordingScheduleStopTime || '').trim();
    if (mode === 'fixed' && !start && !stop) return null;
    return {
      scheduleStartTime: start,
      scheduleStopTime: stop,
      scheduleRepeatDaily: ui.recordingScheduleRepeatDaily !== false,
      scheduleActiveDate: ui.recordingScheduleActiveDate,
      scheduleTimezone: ui.recordingScheduleTimezone || 'Europe/London',
      stopStreamWhenDone: ui.recordingScheduleStopStreamWhenDone !== false,
      mode,
      weekdaysOnly: !!ui.recordingScheduleWeekdaysOnly,
    };
  }

  async function evaluateRecordingScheduleWindow(
    now: number,
    epic: string,
    sched: RecordingScheduleRuntime
  ): Promise<{ inWindow: boolean; note?: string; deferStop?: boolean }> {
    if (sched.mode === 'tradeHours') {
      if (sched.weekdaysOnly && !isWeekdayLondon(now)) {
        return { inWindow: false, note: 'Weekend' };
      }
      // Prefer live TRADEABLE from the stream (same rule as probe eligibility).
      const liveState = getLastStreamMarketState().trim();
      if (liveState) {
        const tradeable = liveState.toUpperCase() === 'TRADEABLE';
        return { inWindow: tradeable, note: tradeable ? 'Market open' : 'Market closed' };
      }
      if (isStreaming()) {
        // Stream connected but DLG_FLAG not received yet — avoid stopping on stale/default hours.
        return { inWindow: true, note: 'Checking market…', deferStop: true };
      }
      const resolved = await resolveDealingForLiveSchedule(
        epic,
        getInstrumentSettings(epic),
        currentSession
      );
      let inWindow: boolean;
      if (resolved.is24_7) {
        inWindow = true;
      } else {
        inWindow = isDealingOpenLondon(now, resolved.dealingWeekLondon);
      }
      if (resolved.is24_7) {
        return { inWindow, note: inWindow ? '24/7 market' : undefined };
      }
      if (!inWindow) {
        return { inWindow: false, note: 'Market closed' };
      }
      return { inWindow: true, note: 'Market open' };
    }
    let inWindow = isWithinScheduleWindow(now, sched);
    if (sched.weekdaysOnly) {
      const tz = sched.scheduleTimezone || 'Europe/London';
      if (!isWeekdayInTimezone(now, tz)) inWindow = false;
    }
    if (!inWindow && sched.weekdaysOnly) {
      const tz = sched.scheduleTimezone || 'Europe/London';
      if (!isWeekdayInTimezone(now, tz)) {
        return { inWindow: false, note: 'Weekend' };
      }
    }
    return { inWindow };
  }

  function emitRecordingScheduleStatus(
    io: Server,
    enabled: boolean,
    inWindow: boolean,
    note?: string,
    mode?: 'fixed' | 'tradeHours'
  ): void {
    io.emit('recording_schedule_status', {
      enabled,
      inWindow,
      note: note || null,
      mode: mode || null,
    });
  }

  function startRecordingInternal(io: Server, fromSchedule = false): void {
    const epic = loadConfig().epic;
    if (!isStreaming() || !epic) {
      io.emit('log', 'Recording: need streaming and an instrument selected');
      emitRecordingStatus(io);
      return;
    }
    recordingStartedBySchedule = fromSchedule;
    startRecording();
    if (recordingStatusTimer) clearInterval(recordingStatusTimer);
    recordingStatusTimer = setInterval(() => emitRecordingStatus(io), 10000);
    emitRecordingStatus(io, true);
    io.emit('log', 'Recording started: ' + epic);
  }

  function stopRecordingInternal(io: Server, logMsg?: string): void {
    recordingStartedBySchedule = false;
    stopRecording();
    if (recordingStatusTimer) {
      clearInterval(recordingStatusTimer);
      recordingStatusTimer = null;
    }
    emitRecordingStatus(io, true);
    if (logMsg) io.emit('log', logMsg);
  }

  function disconnectStreamAfterRecording(io: Server, logMsg: string): void {
    stopRecordingInternal(io);
    if (anyRulesEngineActive()) {
      io.emit('log', logMsg + ' (stream kept — rules trading active)');
      return;
    }
    stopStream();
    streamEpicCache = null;
    invalidateRecordedCountCache();
    if (positionsPollTimer) {
      clearInterval(positionsPollTimer);
      positionsPollTimer = null;
    }
    if (ordersPollTimer) {
      clearInterval(ordersPollTimer);
      ordersPollTimer = null;
    }
    engineStatus = currentSession ? 'connected' : 'ready';
    io.emit('status', engineStatus);
    io.emit('price_update', null);
    updateSleepPrevention(io, currentSession !== null);
    io.emit('log', logMsg);
  }

  async function ensureStreamForScheduler(io: Server): Promise<boolean> {
    if (isStreaming()) return true;
    if (recordingScheduleStreamInProgress) return false;
    if (engineStatus === 'running') return isStreaming();
    recordingScheduleStreamInProgress = true;
    try {
      io.emit('log', 'Recording schedule: connecting to IG…');
      let session = currentSession;
      if (!session) {
        session = await createSession();
        currentSession = session;
        io.emit('account', accountToClient(session));
        const cfg = loadConfig();
        io.emit('epic', cfg.epic || '');
        io.emit('watchlistId', cfg.watchlistId || '');
        io.emit('log', 'Recording schedule: logged in as ' + session.accountId);
      }
      await runBeginStreamingSession(session, io);
      engineStatus = 'running';
      io.emit('status', engineStatus);
      return isStreaming();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Connection failed';
      io.emit('log', 'Recording schedule: ' + msg);
      return false;
    } finally {
      recordingScheduleStreamInProgress = false;
    }
  }

  async function tickRecordingSchedule(io: Server): Promise<void> {
    if (recordingScheduleTickInProgress) return;
    recordingScheduleTickInProgress = true;
    try {
      const sched = getRecordingScheduleConfig();
      if (!sched) {
        recordingScheduleWasInWindow = false;
        emitRecordingScheduleStatus(io, false, false);
        return;
      }
      const epic = (loadConfig().epic || '').trim();
      if (!epic) {
        emitRecordingScheduleStatus(io, true, false, 'No instrument selected', sched.mode);
        return;
      }
      const now = Date.now();
      let { inWindow, note, deferStop } = await evaluateRecordingScheduleWindow(now, epic, sched);
      /** True only when this tick started the stream for the schedule (not Trade/rules stream already up). */
      let scheduleStartedStreamThisTick = false;

      if (inWindow && !isStreaming() && !recordingScheduleStreamInProgress) {
        const ok = await ensureStreamForScheduler(io);
        if (ok && isStreaming()) {
          scheduleStartedStreamThisTick = true;
          const fresh = await evaluateRecordingScheduleWindow(Date.now(), epic, sched);
          inWindow = fresh.inWindow;
          note = fresh.note;
          deferStop = fresh.deferStop;
        }
      }

      emitRecordingScheduleStatus(io, true, inWindow, note, sched.mode);

      if (inWindow) {
        // Do not auto-record on an existing Trade/rules stream — only when the schedule started the stream.
        if (scheduleStartedStreamThisTick && !isRecording()) {
          startRecordingInternal(io, true);
        }
        if (!recordingScheduleWasInWindow) {
          io.emit('log', sched.mode === 'tradeHours' ? 'Recording schedule: market open' : 'Recording schedule: window open');
        }
      } else {
        if (recordingScheduleWasInWindow) {
          io.emit('log', sched.mode === 'tradeHours' ? 'Recording schedule: market closed' : 'Recording schedule: window closed');
        }
        const mayStopForSchedule = !deferStop && (isRecording() ? recordingStartedBySchedule : true);
        if (isRecording() && mayStopForSchedule) {
          if (sched.stopStreamWhenDone) {
            disconnectStreamAfterRecording(io, 'Recording schedule: stopped (stream disconnected)');
          } else {
            stopRecordingInternal(io, 'Recording schedule: recording stopped');
          }
        } else if (
          recordingStartedBySchedule &&
          recordingScheduleWasInWindow &&
          sched.stopStreamWhenDone &&
          isStreaming() &&
          !anyRulesEngineActive()
        ) {
          disconnectStreamAfterRecording(io, 'Recording schedule: stream disconnected');
        }
      }
      recordingScheduleWasInWindow = inWindow;
    } finally {
      recordingScheduleTickInProgress = false;
    }
  }

  setOnProfileChangeListener(() => doStop('Account switched – use Connect to log in with new credentials'));

  io.on('connection', (socket: Socket) => {
    io.emit('log', 'Client connected: ' + socket.id);
    const cfg = loadConfig();
    socket.emit('status', engineStatus);
    socket.emit('epic', cfg.epic || '');
    socket.emit('watchlistId', cfg.watchlistId || '');
    if (currentSession) {
      socket.emit('account', accountToClient(currentSession));
      socket.emit('scheduled_closes', scheduledCloses);
    }

    socket.on('rules_engine_running', (running: boolean) => {
      rulesEngineRunningBySocket.set(socket.id, !!running);
    });

    socket.on('disconnect', () => {
      io.emit('log', 'Client disconnected: ' + socket.id);
      rulesEngineRunningBySocket.delete(socket.id);
      const cancel = activeAnalyseBySocket.get(socket.id);
      if (cancel) {
        activeAnalyseBySocket.delete(socket.id);
        cancel('Cancelled');
      }
    });

    socket.on('connect_ig', async () => {
      if (engineStatus === 'running') return;
      if (currentSession && engineStatus === 'connected') {
        socket.emit('account', accountToClient(currentSession));
        return;
      }
      try {
        socket.emit('status', 'connecting');
        io.emit('log', 'Connecting to IG (login only)...');
        const session = await createSession();
        currentSession = session;
        engineStatus = 'connected';
        io.emit('status', engineStatus);
        io.emit('account', accountToClient(session));
        const cfg = loadConfig();
        io.emit('epic', cfg.epic || '');
        io.emit('watchlistId', cfg.watchlistId || '');
        io.emit('log', 'Logged in: ' + session.accountId + ' (' + session.accountType + ') — stream not started');
        if (cfg.epic) {
          await fetchAndEmitMarketDetails(session, cfg.epic);
        }
        await ensureSessionScheduledCloses(session, io);
        startSessionMaintenanceTimer();
        const deps = getLiveRulesEngineDeps();
        const epicTrim = (cfg.epic || '').trim();
        if (deps && epicTrim) void runServerForcedCloseClock(deps, epicTrim);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Login failed';
        io.emit('log', 'Error: ' + msg);
        socket.emit('login_error', msg);
        currentSession = null;
        engineStatus = 'ready';
        socket.emit('status', engineStatus);
      }
    });

    socket.on('start', async () => {
      if (engineStatus === 'running') return;
      if (beginStreamingFlight) {
        await beginStreamingFlight;
        if (isStreaming()) {
          engineStatus = 'running';
          io.emit('status', engineStatus);
        }
        return;
      }
      try {
        if (engineStatus === 'connected' && currentSession) {
          io.emit('log', 'Starting price stream and session...');
          await runBeginStreamingSession(currentSession, io);
          engineStatus = 'running';
          io.emit('status', engineStatus);
          return;
        }
        socket.emit('status', 'connecting');
        io.emit('log', 'Connecting to IG...');
        const session = await createSession();
        currentSession = session;
        io.emit('account', accountToClient(session));
        const cfg = loadConfig();
        io.emit('epic', cfg.epic || '');
        io.emit('watchlistId', cfg.watchlistId || '');
        io.emit('log', 'Logged in: ' + session.accountId + ' (' + session.accountType + ')');
        await runBeginStreamingSession(session, io);
        engineStatus = 'running';
        io.emit('status', engineStatus);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Login failed';
        io.emit('log', 'Error: ' + msg);
        socket.emit('login_error', msg);
        engineStatus = currentSession ? 'connected' : 'ready';
        socket.emit('status', engineStatus);
      }
    });

    socket.on('stop', () => doStop());
    socket.on('stop_stream', () => doStopStream('Stream stopped'));

    socket.on('getWatchlists', async () => {
      if (!currentSession) {
        socket.emit('watchlists_error', 'Not logged in');
        return;
      }
      try {
        const watchlists = await listWatchlists(currentSession);
        socket.emit('watchlists', watchlists);
        io.emit('log', 'Watchlists loaded: ' + watchlists.length);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to load watchlists';
        socket.emit('watchlists_error', msg);
      }
    });

    socket.on('getEpics', async (watchlistId: string) => {
      if (!currentSession) {
        socket.emit('epics_error', 'Not logged in');
        return;
      }
      if (!watchlistId || !watchlistId.trim()) {
        socket.emit('epics', []);
        return;
      }
      try {
        const epics = await getWatchlistEpics(currentSession, watchlistId);
        socket.emit('epics', epics);
        io.emit('log', 'Epics loaded: ' + epics.length);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to load epics';
        socket.emit('epics_error', msg);
      }
    });

    socket.on('setEpic', async (epic: string) => {
      const cfg = loadConfig();
      const prevEpic = (cfg.epic || '').trim();
      const nextEpic = (epic || '').trim();
      invalidateRecordedCountCache();
      io.emit('epic', nextEpic || epic);

      if (nextEpic && nextEpic === prevEpic) {
        if (!liveMarketContextByEpic[nextEpic] && currentSession) {
          await fetchAndEmitMarketDetails(currentSession, nextEpic);
        }
        if (isStreaming() && streamEpicCache !== nextEpic) {
          streamEpicCache = nextEpic;
          try {
            switchEpic(nextEpic);
          } catch (err) {
            io.emit('log', 'Stream switch failed: ' + (err instanceof Error ? err.message : ''));
          }
        }
        emitRecordingStatus(io, true);
        return;
      }

      updateConfig({ epic: nextEpic || undefined });
      streamEpicCache = nextEpic || null;
      io.emit('log', 'Epic set: ' + (nextEpic || '—'));
      if (currentSession && nextEpic) {
        await fetchAndEmitMarketDetails(currentSession, nextEpic);
      }
      if (isStreaming() && nextEpic) {
        try {
          switchEpic(nextEpic);
        } catch (err) {
          io.emit('log', 'Stream switch failed: ' + (err instanceof Error ? err.message : ''));
        }
      }
      emitRecordingStatus(io, true);
    });

    socket.on('setWatchlist', (watchlistId: string) => {
      updateConfig({ watchlistId: watchlistId || undefined });
      io.emit('watchlistId', watchlistId);
      io.emit('log', 'Watchlist set: ' + (watchlistId || '—'));
    });

    socket.on('probes_backfill_request', async () => {
      const epic = loadConfig().epic;
      if (!currentSession || !epic) {
        io.emit('probes_backfill_error', 'Not connected or no instrument selected');
        return;
      }
      try {
        await fetchAndEmitProbesBackfill(currentSession, epic, io);
      } catch {
        io.emit('probes_backfill_error', 'Backfill failed');
      }
    });

    socket.on('recording_start', () => startRecordingInternal(io));

    socket.on('recording_stop', () => stopRecordingInternal(io, 'Recording stopped'));

    socket.on('recording_status_request', () => {
      emitRecordingStatus(io);
    });

    socket.on('get_recorded_days', (_epic: string) => {
      // Return days for ALL epics so UI can show them with clear labels
      const dayStats = getAllDayStatsWithBacktestReadiness();
      const days = dayStats.map((s) => s.day);
      const epicsWithData = getEpicsWithData();
      socket.emit('recorded_days', {
        dayStats,
        days,
        epicsWithData,
        allEpics: true,
        recordingMeta: { ...getRecordingDbInfo(), appVersion: VERSION },
      });
    });

    /** Mid/bid/offer series for trade chart (Test rules modal). Downsampled if huge. */
    socket.on('trade_chart_samples', (params: { epic?: string; fromTs?: number; toTs?: number; days?: string[]; reqId?: number }) => {
      const reqId = typeof params?.reqId === 'number' ? params.reqId : 0;
      const epic = (params?.epic || '').trim();
      const days = Array.isArray(params?.days) ? params.days.filter((d) => typeof d === 'string' && d.length > 0) : [];
      const fromTs = params?.fromTs;
      const toTs = params?.toTs;
      if (!epic) {
        socket.emit('trade_chart_samples_result', { reqId, error: 'Invalid epic' });
        return;
      }
      const MAX_POINTS = 8000;
      let raw: ReturnType<typeof getRecordedSamplesFiltered>;
      if (days.length > 0) {
        raw = getRecordedSamplesFiltered(epic, { days });
      } else if (
        typeof fromTs === 'number' &&
        typeof toTs === 'number' &&
        Number.isFinite(fromTs) &&
        Number.isFinite(toTs) &&
        toTs >= fromTs
      ) {
        raw = getRecordedSamplesFiltered(epic, { fromTs, toTs });
      } else {
        socket.emit('trade_chart_samples_result', { reqId, error: 'Invalid epic or time range' });
        return;
      }
      if (raw.length === 0) {
        socket.emit('trade_chart_samples_result', { reqId, samples: [], count: 0, thinned: false });
        return;
      }
      type Pt = { ts: number; mid: number; bid: number; offer: number };
      const points: Pt[] = raw.map((s) => ({
        ts: s.ts,
        mid: (s.bid + s.offer) / 2,
        bid: s.bid,
        offer: s.offer,
      }));
      let thinned = false;
      let out = points;
      if (points.length > MAX_POINTS) {
        thinned = true;
        const step = Math.ceil(points.length / MAX_POINTS);
        out = [];
        for (let i = 0; i < points.length; i += step) out.push(points[i]);
        const last = points[points.length - 1];
        if (out[out.length - 1].ts !== last.ts) out.push(last);
      }
      socket.emit('trade_chart_samples_result', { reqId, samples: out, count: raw.length, thinned });
    });

    socket.on('delete_recorded_days', (params: { epic?: string; days?: string[]; items?: string[] }) => {
      // Support items: ['day|epic', ...] for multi-epic, or legacy epic + days
      let toDelete: Array<{ epic: string; days: string[] }> = [];
      const items = Array.isArray(params?.items) ? params.items : [];
      if (items.length > 0) {
        const byEpic: Record<string, string[]> = {};
        for (const item of items) {
          const pipe = typeof item === 'string' ? item.indexOf('|') : -1;
          const [day, epic] = pipe >= 0 ? [item.slice(0, pipe), item.slice(pipe + 1)] : [item, ''];
          if (day && epic) {
            if (!byEpic[epic]) byEpic[epic] = [];
            byEpic[epic].push(day);
          }
        }
        toDelete = Object.entries(byEpic).map(([epic, days]) => ({ epic, days }));
      } else {
        const epic = (params?.epic || '').trim();
        const days = Array.isArray(params?.days) ? params.days : [];
        if (epic && days.length > 0) toDelete = [{ epic, days }];
      }
      if (toDelete.length === 0) {
        socket.emit('delete_recorded_days_result', { error: 'Select days to delete (items or epic+days required)' });
        return;
      }
      const itemCount = items.length > 0 ? items.length : toDelete.reduce((n, row) => n + row.days.length, 0);
      socket.emit('delete_recorded_days_started', { itemCount });
      // Let the client paint the wait modal before a long synchronous DB delete blocks the event loop.
      setImmediate(() => {
        let totalDeleted = 0;
        const daysRemoved: string[] = [];
        try {
          for (const { epic, days } of toDelete) {
            totalDeleted += deleteSamplesByDays(epic, days);
            daysRemoved.push(...days.map((d) => d + '|' + epic));
          }
          invalidateRecordedCountCache();
          socket.emit('delete_recorded_days_result', { deleted: totalDeleted, daysRemoved, recordedCount: null });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          socket.emit('delete_recorded_days_result', { error: msg });
        }
      });
    });

    socket.on('prune_sparse_days', (params: { epic: string; minCount: number }) => {
      const epic = (params?.epic || '').trim();
      const minCount = typeof params?.minCount === 'number' && params.minCount >= 0 ? params.minCount : 0;
      if (!epic) {
        socket.emit('prune_sparse_days_result', { error: 'Epic required' });
        return;
      }
      const { deleted, daysRemoved } = deleteSparseDays(epic, minCount);
      invalidateRecordedCountCache();
      socket.emit('prune_sparse_days_result', { deleted, daysRemoved, recordedCount: getRecordedSampleCount(epic) });
    });

    socket.on('preview_gap_days', (params: { epic: string; maxGapMinutes?: number; lowCoveragePct?: number }) => {
      const epic = (params?.epic || '').trim();
      if (!epic) {
        socket.emit('preview_gap_days_result', { error: 'Epic required' });
        return;
      }
      const maxGapMinutes =
        typeof params?.maxGapMinutes === 'number' && params.maxGapMinutes > 0 ? params.maxGapMinutes : 10;
      const lowCoveragePct =
        typeof params?.lowCoveragePct === 'number' && params.lowCoveragePct > 0 && params.lowCoveragePct <= 100
          ? params.lowCoveragePct
          : DEFAULT_GAP_PRUNE_LOW_COVERAGE_PCT;
      const { daysRemoved, dayDetails, samplesToDelete } = previewGapDays(epic, {
        maxGapMs: Math.round(maxGapMinutes * 60 * 1000),
        lowCoveragePct,
      });
      socket.emit('preview_gap_days_result', {
        daysRemoved,
        dayDetails,
        samplesToDelete,
        maxGapMinutes,
        lowCoveragePct,
      });
    });

    socket.on('prune_gap_days', (params: { epic: string; maxGapMinutes?: number; lowCoveragePct?: number }) => {
      const epic = (params?.epic || '').trim();
      if (!epic) {
        socket.emit('prune_gap_days_result', { error: 'Epic required' });
        return;
      }
      const maxGapMinutes =
        typeof params?.maxGapMinutes === 'number' && params.maxGapMinutes > 0 ? params.maxGapMinutes : 10;
      const lowCoveragePct =
        typeof params?.lowCoveragePct === 'number' && params.lowCoveragePct > 0 && params.lowCoveragePct <= 100
          ? params.lowCoveragePct
          : DEFAULT_GAP_PRUNE_LOW_COVERAGE_PCT;
      const { deleted, daysRemoved, dayDetails } = deleteGapDays(epic, {
        maxGapMs: Math.round(maxGapMinutes * 60 * 1000),
        lowCoveragePct,
      });
      invalidateRecordedCountCache();
      socket.emit('prune_gap_days_result', {
        deleted,
        daysRemoved,
        dayDetails,
        recordedCount: getRecordedSampleCount(epic),
      });
    });

    socket.on('analyse_recording', async (params: {
      epic: string;
      intradayOnly?: boolean;
      fromDate?: string | null;
      toDate?: string | null;
      selectedDays?: string[];
      rules?: Array<{ left: string; op: string; right: string; enabled?: boolean }>;
      ruleSets?: Array<{ direction: 'BUY' | 'SELL'; rules: Array<{ left: string; op: string; right: string; enabled?: boolean }>; takeProfit?: string | null; stopLoss?: string | null; tpSlMode?: string; dealSize?: string }>;
      backtestRuleSets?: ('BUY' | 'SELL')[];
      probeShortMinutes: number;
      probeMediumMinutes: number;
      probeLongMinutes: number;
      is24_7: boolean;
      takeProfit?: string | null;
      stopLoss?: string | null;
      tpSlMode?: 'value' | 'rate' | 'pct';
      dealSize?: string;
      contractSize?: number;
      dynamicSlBuy?: DynamicStopLossOverride;
      dynamicSlSell?: DynamicStopLossOverride;
      stopAfterLossBuy?: boolean;
      stopAfterLossSell?: boolean;
      stopAfterConsecutiveLosses?: number;
      pauseOnLossSecondsBuy?: number;
      pauseOnLossSecondsSell?: number;
      scheduleStartTime?: string;
      scheduleStopTime?: string;
      scheduleRepeatDaily?: boolean;
      scheduleActiveDate?: string;
      scheduleTimezone?: string;
      forcedCloseTime?: string;
      maxRunDays?: number;
      simulateIgAmendThrottle?: boolean;
      matchLiveDealCooldown?: boolean;
      /** From loaded profile — applied before dealing/day-start resolve for cross-machine parity. */
      backtestMarketSnapshot?: BacktestProfileMarketSnapshot;
    }) => {
      const epic = (params?.epic || '').trim();
      if (!epic) {
        socket.emit('analyse_recording_report', { error: 'No epic specified' });
        return;
      }
      const profileSnap = params?.backtestMarketSnapshot;
      if (profileSnap && typeof profileSnap.dealingSnapshotAt === 'number') {
        applyProfileMarketSnapshot(epic, profileSnap);
      }
      const priorCancel = activeAnalyseBySocket.get(socket.id);
      if (priorCancel) {
        priorCancel();
        activeAnalyseBySocket.delete(socket.id);
      }
      const fromDate = params?.fromDate?.trim();
      const toDate = params?.toDate?.trim();
      const selectedDaysRaw = Array.isArray(params?.selectedDays) ? params.selectedDays : null;
      const selectedDays = selectedDaysRaw
        ? Array.from(new Set(selectedDaysRaw.map((d) => (d || '').trim()).filter(Boolean))).sort()
        : null;
      const dateFilterUsed = !!(fromDate || toDate || (selectedDays && selectedDays.length > 0));
      const noDataMsgSuffix = dateFilterUsed ? ' in date range' : '';
      const MAX_CARRYOVER_SAMPLES = parseMaxCarryoverSamples();
      /** Always live-like carry-over (legacy intradayOnly param ignored). */
      const usePerDay = false;
      const cfg = loadConfig();
      const inst = epic && cfg.ui?.instruments?.[epic] ? cfg.ui.instruments[epic] : null;
      const defaultDealSize = params.dealSize ?? inst?.dealSize ?? cfg.ui?.dealSize ?? cfg.defaultSize ?? '1';

      const ruleSets = Array.isArray(params.ruleSets) ? params.ruleSets : undefined;
      const backtestRuleSets =
        Array.isArray(params.backtestRuleSets) && params.backtestRuleSets.length > 0
          ? params.backtestRuleSets
          : undefined;
      const useRuleSets = !!(ruleSets && ruleSets.length > 0);

      const dealingResolved = await resolveDealingForBacktest(
        epic,
        inst,
        currentSession,
        !!params.is24_7
      );
      const effectiveIs24_7 = dealingResolved.is24_7;
      const dealingWeekLondon = dealingResolved.dealingWeekLondon;
      const instAfterDealing = getInstrumentSettings(epic);
      const storedScheduleSource = instAfterDealing?.backtestDealingScheduleSource
        ?? (dealingResolved.dealingScheduleSource === 'snapshot'
          ? 'default'
          : dealingResolved.dealingScheduleSource);
      const dealingScheduleFromSnapshot = dealingResolved.usedSnapshot;
      const dealingScheduleSnapshotAt = dealingResolved.snapshotSavedAt;

      const ui = cfg.ui;
      const resolvePauseOnLossSeconds = (
        instVal: number | undefined,
        legacyInst: number | undefined,
        uiLegacy: number | undefined
      ): number => {
        const pick = instVal ?? legacyInst ?? uiLegacy;
        if (typeof pick !== 'number' || isNaN(pick) || pick < 0) return 0;
        return Math.min(pick, 86400);
      };
      const resolveStopAfterConsecutiveLosses = (): number => {
        let streak = 0;
        if (typeof params.stopAfterConsecutiveLosses === 'number') {
          streak = Math.min(Math.max(params.stopAfterConsecutiveLosses, 0), 20);
        } else {
          const pick = inst?.tradingRulesStopAfterConsecutiveLosses ?? ui?.tradingRulesStopAfterConsecutiveLosses;
          if (typeof pick === 'number' && !isNaN(pick) && pick >= 1) streak = Math.min(pick, 20);
        }
        if (streak >= 1) return streak;
        const legacyStopAfterAnyLoss =
          params.stopAfterLossBuy === true
          || params.stopAfterLossSell === true
          || inst?.tradingRulesStopAfterLoss === true
          || inst?.tradingRulesStopAfterLossBuy === true
          || inst?.tradingRulesStopAfterLossSell === true
          || ui?.tradingRulesStopAfterLossBuy === true
          || ui?.tradingRulesStopAfterLossSell === true;
        return legacyStopAfterAnyLoss ? 1 : 0;
      };
      const resolveScheduleString = (
        paramVal: string | undefined,
        instVal: string | undefined,
        uiVal: string | undefined
      ): string => (paramVal ?? instVal ?? uiVal ?? '').trim();
      const resolveScheduleRepeatDaily = (): boolean => {
        if (typeof params.scheduleRepeatDaily === 'boolean') return params.scheduleRepeatDaily;
        if (inst?.tradingRulesScheduleRepeatDaily != null) return inst.tradingRulesScheduleRepeatDaily !== false;
        if (ui?.tradingRulesScheduleRepeatDaily != null) return ui.tradingRulesScheduleRepeatDaily !== false;
        return true;
      };

      const config: BacktestConfig = {
        rules: useRuleSets ? undefined : (Array.isArray(params.rules) ? params.rules : []),
        ruleSets: useRuleSets ? (ruleSets as RuleSetConfig[]) : undefined,
        backtestRuleSets: useRuleSets ? backtestRuleSets : undefined,
        probeShortMinutes: typeof params.probeShortMinutes === 'number' ? params.probeShortMinutes : 5,
        probeMediumMinutes: typeof params.probeMediumMinutes === 'number' ? params.probeMediumMinutes : 60,
        probeLongMinutes: typeof params.probeLongMinutes === 'number' ? params.probeLongMinutes : 1440,
        is24_7: effectiveIs24_7,
        takeProfit: params.takeProfit ?? inst?.dealTakeProfit ?? cfg.ui?.dealTakeProfit ?? null,
        stopLoss: params.stopLoss ?? inst?.dealStopLoss ?? cfg.ui?.dealStopLoss ?? null,
        tpSlMode: params.tpSlMode ?? (inst?.dealTpSlMode ?? cfg.ui?.dealTpSlMode ?? 'rate') as 'value' | 'rate' | 'pct',
        dealSize: defaultDealSize,
        contractSize: typeof params.contractSize === 'number' ? params.contractSize : 1,
        dealingWeekLondon,
        dynamicStopLossBuy: resolveDynamicStopLossForBacktest(epic, cfg, 'rules-buy', params.dynamicSlBuy),
        dynamicStopLossSell: resolveDynamicStopLossForBacktest(epic, cfg, 'rules-sell', params.dynamicSlSell),
        stopAfterConsecutiveLosses: resolveStopAfterConsecutiveLosses(),
        scheduleStartTime: resolveScheduleString(
          params.scheduleStartTime,
          inst?.tradingRulesScheduleStartTime,
          ui?.tradingRulesScheduleStartTime
        ),
        scheduleStopTime: resolveScheduleString(
          params.scheduleStopTime,
          inst?.tradingRulesScheduleStopTime,
          ui?.tradingRulesScheduleStopTime
        ),
        scheduleRepeatDaily: resolveScheduleRepeatDaily(),
        scheduleActiveDate: resolveScheduleString(
          params.scheduleActiveDate,
          inst?.tradingRulesScheduleActiveDate,
          ui?.tradingRulesScheduleActiveDate
        ) || undefined,
        scheduleTimezone:
          resolveScheduleString(params.scheduleTimezone, inst?.tradingRulesScheduleTimezone, undefined)
          || undefined,
        forcedCloseTime: resolveScheduleString(
          params.forcedCloseTime,
          inst?.tradingRulesForcedCloseTime,
          ui?.tradingRulesForcedCloseTime
        ) || undefined,
        pauseOnLossSecondsBuy: typeof params.pauseOnLossSecondsBuy === 'number'
          ? Math.min(Math.max(params.pauseOnLossSecondsBuy, 0), 86400)
          : resolvePauseOnLossSeconds(
              inst?.tradingRulesPauseOnLossSecondsBuy,
              inst?.tradingRulesPauseOnLossSeconds,
              ui?.tradingRulesPauseOnLossSeconds
            ),
        pauseOnLossSecondsSell: typeof params.pauseOnLossSecondsSell === 'number'
          ? Math.min(Math.max(params.pauseOnLossSecondsSell, 0), 86400)
          : resolvePauseOnLossSeconds(
              inst?.tradingRulesPauseOnLossSecondsSell,
              inst?.tradingRulesPauseOnLossSeconds,
              ui?.tradingRulesPauseOnLossSeconds
            ),
        simulateIgAmendThrottle: params.simulateIgAmendThrottle !== false,
        matchLiveDealCooldown: params.matchLiveDealCooldown !== false,
      };

      const dslConfigErr = [
        formatIncompleteDynamicSlOverrideError('BUY', params.dynamicSlBuy, config.dynamicStopLossBuy ?? null),
        formatIncompleteDynamicSlOverrideError('SELL', params.dynamicSlSell, config.dynamicStopLossSell ?? null),
      ]
        .filter(Boolean)
        .join(' ');
      if (dslConfigErr) {
        socket.emit('analyse_recording_report', { error: dslConfigErr });
        return;
      }

      if (currentSession) {
        config.accountCurrency = (currentSession.currencyIsoCode || '').trim() || undefined;
        try {
          const mkt = await getMarketDetails(currentSession, epic);
          const rate = mkt?.exchangeRateToAccount;
          if (rate != null && !isNaN(rate) && rate > 0) config.accountFxRate = rate;
        } catch { /* ignore */ }
      }

      function getDaysToAnalyse(): string[] {
        if (selectedDays && selectedDays.length > 0) return selectedDays;
        const allDays = getRecordedDays(epic);
        if (!fromDate && !toDate) return allDays;
        return allDays.filter((d) => {
          if (fromDate && d < fromDate) return false;
          if (toDate && d > toDate) return false;
          return true;
        });
      }

      function blockerRowKey(row: Pick<RuleBlockerCountRow, 'left' | 'op' | 'right'> & { direction?: 'BUY' | 'SELL' }): string {
        return row.direction
          ? `${row.direction}\u0001${row.left}\u0001${row.op}\u0001${row.right}`
          : `legacy\u0001${row.left}\u0001${row.op}\u0001${row.right}`;
      }

      function parseBlockerAggregateKey(key: string): Omit<RuleBlockerCountRow, 'missedOpenEpisodeCount'> | null {
        const parts = key.split('\u0001');
        if (parts.length !== 4) return null;
        const [tag, left, op, right] = parts;
        if (tag === 'legacy') return { left, op, right };
        if (tag === 'BUY' || tag === 'SELL') return { left, op, right, direction: tag };
        return null;
      }

      function mergeBlockerAggregateMap(blockerAggregate: Map<string, number>): RuleBlockerCountRow[] {
        const out: RuleBlockerCountRow[] = [];
        for (const [key, count] of blockerAggregate.entries()) {
          if (count <= 0) continue;
          const parsed = parseBlockerAggregateKey(key);
          if (!parsed) continue;
          out.push({ ...parsed, missedOpenEpisodeCount: count });
        }
        out.sort((a, b) => b.missedOpenEpisodeCount - a.missedOpenEpisodeCount);
        return out;
      }

      function enrichReportDailyAnalytics(
        report: BacktestReport,
        selectedDays: string[],
        consecutiveLossHaltDays: number
      ): BacktestReport {
        const size = parseFloat(config.dealSize || '1') || 1;
        const contractSize = config.contractSize != null && config.contractSize > 0 ? config.contractSize : 1;
        const pnlDenom = size * contractSize;
        const analysedDays = buildAnalysedDaySummariesFromTrades(
          selectedDays,
          report.trades ?? [],
          pnlDenom,
          (day) => getRecordedSamplesFiltered(epic, { days: [day] }).length
        );
        const streak = config.stopAfterConsecutiveLosses ?? 0;
        const dailyStats = computeDailyStats(analysedDays, consecutiveLossHaltDays, streak, pnlDenom);
        return { ...report, analysedDays, consecutiveLossHaltDays, dailyStats };
      }

      function emitFinalReport(report: BacktestReport, sampleQuality?: SampleQualityReport): void {
        const hasLegacyTpSl = !!(config.takeProfit || config.stopLoss);
        const hasRuleSetTpSl = config.ruleSets?.some((rs) => rs.takeProfit || rs.stopLoss);
        const usedTpSl = hasLegacyTpSl || !!hasRuleSetTpSl;
        const usedDynamicSl = !!(config.dynamicStopLossBuy || config.dynamicStopLossSell);
        const dslMeta = buildDynamicSlReportMeta(config);
        const trades = report.trades ?? [];
        const dslTuning =
          report.dslTuning ?? (dslMeta.dynamicStopLossApplied ? buildDslTuningReport(config, trades) : undefined);
        const analysedDays = report.analysedDays;
        const reportOut: BacktestReport = { ...report, ...dslMeta, dslTuning, trades };
        socket.emit('analyse_recording_report', {
          report: reportOut,
          trades,
          analysedDays,
          analysedDayKeys: analysedDays?.map((d) => d.day) ?? [],
          sampleQuality,
          usedTpSl,
          usedDynamicSl,
          dealingScheduleGated: !effectiveIs24_7,
          dealingScheduleSource: storedScheduleSource,
          dealingScheduleFromSnapshot,
          dealingScheduleSnapshotAt,
        });
      }

      const daysToAnalyse = getDaysToAnalyse();
      if (daysToAnalyse.length === 0) {
        socket.emit('analyse_recording_report', { error: 'No recorded samples for ' + epic + noDataMsgSuffix });
        return;
      }
      const dayStartResolved = await resolveDayStartsForBacktest(
        epic,
        daysToAnalyse,
        instAfterDealing,
        currentSession,
        (msg) => io.emit('log', msg)
      );
      config.dayStartByLondonDate = dayStartResolved.dayStarts;

      if (usePerDay) {
        const days = daysToAnalyse;
        let cancelled = false;
        let currentWorker: Worker | null = null;
        const workerPath = path.resolve(process.cwd(), 'dist', 'workers', 'backtestWorker.js');
        activeAnalyseBySocket.set(socket.id, () => {
          cancelled = true;
          if (currentWorker) currentWorker.terminate().catch(() => {});
        });
        const allTrades: BacktestReport['trades'] = [];
        let totalGainLoss = 0;
        let totalSamples = 0;
        let openAtEndTotal = 0;
        let startTs = 0;
        let endTs = 0;
        const blockerAggregate = new Map<string, number>();
        const analysedDays: BacktestDaySummary[] = [];
        const size = parseFloat(config.dealSize || '1') || 1;
        const contractSize = (config.contractSize != null && config.contractSize > 0) ? config.contractSize : 1;
        const pnlDenom = size * contractSize;
        let completedGainLoss = 0;
        let completedWins = 0;
        let completedLosses = 0;
        let completedTrades = 0;
        let consecutiveLossHaltDays = 0;
        socket.emit('analyse_recording_progress', buildAnalyseProgressPayload({
          processed: 0,
          total: days.length,
          completedGainLoss: 0,
          completedWins: 0,
          completedLosses: 0,
          completedTrades: 0,
          pnlDenom,
        }));
        for (let i = 0; i < days.length; i++) {
          if (cancelled) {
            activeAnalyseBySocket.delete(socket.id);
            socket.emit('analyse_recording_report', { error: 'Cancelled' });
            return;
          }
          const day = days[i];
          io.emit('log', `[Backtest] Loading day ${i + 1}/${days.length}: ${day}…`);
          const daySamples = getRecordedSamplesFiltered(epic, { days: [day] });
          if (daySamples.length > 0) {
            io.emit('log', `[Backtest] Day ${i + 1}/${days.length}: ${day} — ${daySamples.length.toLocaleString()} samples`);
            let dayReport: BacktestReport;
            try {
              dayReport = await runBacktestInWorker(workerPath, daySamples, config, false, {
                isCancelled: () => cancelled,
                onWorker: (worker) => { currentWorker = worker; },
                timeoutMs: parseBacktestDayTimeoutMs(),
                onSampleProgress: (processed, total, stats) => {
                  socket.emit('analyse_recording_progress', buildAnalyseProgressPayload({
                    processed: i,
                    total: days.length,
                    currentDay: day,
                    daySampleProcessed: processed,
                    daySampleTotal: total,
                    completedGainLoss,
                    completedWins,
                    completedLosses,
                    completedTrades,
                    partial: stats,
                    pnlDenom,
                  }));
                },
              });
            } catch (err) {
              finishAnalyseWithWorkerError(socket, io, cancelled, err);
              return;
            }
            io.emit('log', `[Backtest] Day ${i + 1}/${days.length}: ${day} done — ${dayReport.tradeCount} trade(s)`);
            allTrades.push(...dayReport.trades);
            totalGainLoss += dayReport.totalGainLoss;
            totalSamples += dayReport.sampleCount;
            openAtEndTotal += dayReport.openAtEnd ?? 0;
            if (dayReport.ruleBlockerCounts) {
              for (const b of dayReport.ruleBlockerCounts) {
                const k = blockerRowKey(b);
                blockerAggregate.set(k, (blockerAggregate.get(k) ?? 0) + b.missedOpenEpisodeCount);
              }
            }
            if (dayReport.startTs && (startTs === 0 || dayReport.startTs < startTs)) startTs = dayReport.startTs;
            if (dayReport.endTs && dayReport.endTs > endTs) endTs = dayReport.endTs;
            completedGainLoss += dayReport.totalGainLoss;
            completedWins += dayReport.winningTrades;
            completedLosses += dayReport.losingTrades;
            completedTrades += dayReport.tradeCount;
            consecutiveLossHaltDays += dayReport.consecutiveLossHaltDays ?? 0;
            analysedDays.push({
              day,
              sampleCount: dayReport.sampleCount,
              tradeCount: dayReport.tradeCount,
              totalGainLoss: dayReport.totalGainLoss,
              totalGainLossPounds: pnlDenom > 0 ? dayReport.totalGainLoss * pnlDenom : undefined,
            });
          } else {
            analysedDays.push({
              day,
              sampleCount: 0,
              tradeCount: 0,
              totalGainLoss: 0,
              status: 'noSamples',
            });
          }
          socket.emit('analyse_recording_progress', buildAnalyseProgressPayload({
            processed: i + 1,
            total: days.length,
            completedGainLoss,
            completedWins,
            completedLosses,
            completedTrades,
            pnlDenom,
          }));
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        activeAnalyseBySocket.delete(socket.id);
        if (totalSamples === 0) {
          socket.emit('analyse_recording_report', { error: 'No recorded samples for ' + epic + noDataMsgSuffix });
          return;
        }
        const winningTrades = allTrades.filter((t) => t.profitLoss > 0).length;
        const losingTrades = allTrades.filter((t) => t.profitLoss < 0).length;
        const denom = pnlDenom;
        const totalGainLossPounds = denom > 0 ? totalGainLoss * denom : undefined;
        const avgTradePnlPounds = (denom > 0 && allTrades.length > 0) ? (totalGainLoss / allTrades.length) * denom : undefined;
        const closeReasonCounts = {
          tp: allTrades.filter((t) => t.exitReason === 'tp').length,
          sl: allTrades.filter((t) => t.exitReason === 'sl').length,
          dsl: allTrades.filter((t) => t.exitReason === 'dsl').length,
          rules: allTrades.filter((t) => t.exitReason === 'rules').length,
          forcedClose: allTrades.filter((t) => t.exitReason === 'forcedClose').length,
          endOfPeriod: allTrades.filter((t) => t.exitReason === 'endOfPeriod').length,
        };
        const ruleBlockerCounts = mergeBlockerAggregateMap(blockerAggregate);
        const sampleQuality = analyzeSampleQualityBatched(days, (day) =>
          getRecordedSamplesFiltered(epic, { days: [day] })
        );
        emitFinalReport(
          enrichReportDailyAnalytics(
            {
              trades: allTrades,
              totalGainLoss,
              totalGainLossPounds,
              tradeCount: allTrades.length,
              winningTrades,
              losingTrades,
              winRate: allTrades.length > 0 ? (winningTrades / allTrades.length) * 100 : 0,
              avgTradePnl: allTrades.length > 0 ? totalGainLoss / allTrades.length : 0,
              avgTradePnlPounds,
              sampleCount: totalSamples,
              startTs,
              endTs,
              openAtEnd: openAtEndTotal,
              daysAnalysed: days.length,
              closeReasonCounts,
              ruleBlockerCounts: ruleBlockerCounts.length > 0 ? ruleBlockerCounts : undefined,
              dynamicStopLossApplied: !!(config.dynamicStopLossBuy || config.dynamicStopLossSell),
            },
            days,
            consecutiveLossHaltDays
          ),
          sampleQuality
        );
        return;
      }

      const days = daysToAnalyse;
      function groupConsecutiveDays(daysSorted: string[]): string[][] {
        if (daysSorted.length === 0) return [];
        const blocks: string[][] = [];
        let current: string[] = [daysSorted[0]];
        for (let i = 1; i < daysSorted.length; i++) {
          const prev = new Date(current[current.length - 1]);
          const next = new Date(daysSorted[i]);
          const prevNext = new Date(prev);
          prevNext.setDate(prevNext.getDate() + 1);
          if (next.getTime() === prevNext.getTime()) current.push(daysSorted[i]);
          else {
            blocks.push(current);
            current = [daysSorted[i]];
          }
        }
        blocks.push(current);
        return blocks;
      }
      const blocks = groupConsecutiveDays(days);
      const nonConsecutiveWarning =
        blocks.length > 1
          ? `Days were not consecutive. Split into ${blocks.length} block(s); positions closed at end of each block.`
          : undefined;
      const workerPath = path.resolve(process.cwd(), 'dist', 'workers', 'backtestWorker.js');
      let cancelled = false;
      let currentWorker: Worker | null = null;
      activeAnalyseBySocket.set(socket.id, () => {
        cancelled = true;
        if (currentWorker) currentWorker.terminate().catch(() => {});
      });
      const allTrades: BacktestReport['trades'] = [];
      let totalGainLoss = 0;
      let totalSamples = 0;
      let openAtEndTotal = 0;
      let startTs = 0;
      let endTs = 0;
      const blockerAggregate = new Map<string, number>();
      let daysProcessed = 0;
      const sizeCo = parseFloat(config.dealSize || '1') || 1;
      const contractSizeCo = (config.contractSize != null && config.contractSize > 0) ? config.contractSize : 1;
      const pnlDenomCo = sizeCo * contractSizeCo;
      let completedGainLoss = 0;
      let completedWins = 0;
      let completedLosses = 0;
      let completedTrades = 0;
      let consecutiveLossHaltDays = 0;
      socket.emit('analyse_recording_progress', buildAnalyseProgressPayload({
        processed: 0,
        total: days.length,
        completedGainLoss: 0,
        completedWins: 0,
        completedLosses: 0,
        completedTrades: 0,
        pnlDenom: pnlDenomCo,
      }));
      for (let blockIndex = 0; blockIndex < blocks.length; blockIndex++) {
        const blockDays = blocks[blockIndex];
        const isLastBlock = blockIndex === blocks.length - 1;
        if (cancelled) {
          activeAnalyseBySocket.delete(socket.id);
          socket.emit('analyse_recording_report', { error: 'Cancelled' });
          return;
        }
        io.emit('log', `[Backtest] Block ${blockDays[0]}–${blockDays[blockDays.length - 1]} (${blockDays.length} day(s))`);
        for (let di = 0; di < blockDays.length; di++) {
          if (cancelled) {
            activeAnalyseBySocket.delete(socket.id);
            socket.emit('analyse_recording_report', { error: 'Cancelled' });
            return;
          }
          const day = blockDays[di];
          const isLastDayInBlock = di === blockDays.length - 1;
          const daySamples = getRecordedSamplesFiltered(epic, { days: [day] });
          if (daySamples.length === 0) {
            daysProcessed += 1;
            socket.emit('analyse_recording_progress', buildAnalyseProgressPayload({
              processed: daysProcessed,
              total: days.length,
              completedGainLoss,
              completedWins,
              completedLosses,
              completedTrades,
              pnlDenom: pnlDenomCo,
            }));
            continue;
          }
          if (daySamples.length > MAX_CARRYOVER_SAMPLES) {
            activeAnalyseBySocket.delete(socket.id);
            socket.emit('analyse_recording_report', {
              error:
                `Too many samples for ${day} (${daySamples.length.toLocaleString()}, `
                + `limit ${MAX_CARRYOVER_SAMPLES.toLocaleString()}). Raise BACKTEST_MAX_CARRYOVER_SAMPLES.`,
            });
            return;
          }
          // One day per worker run (scales to multi-week). No end-of-day flatten except block gaps / final history end.
          const dayConfig: BacktestConfig = {
            ...config,
            closeOpenAtPeriodEnd:
              !isLastBlock && isLastDayInBlock ? true : isLastBlock && isLastDayInBlock ? false : false,
          };
          io.emit('log', `[Backtest] Day ${daysProcessed + 1}/${days.length}: ${day} — ${daySamples.length.toLocaleString()} samples`);
          let dayReport: BacktestReport;
          try {
            dayReport = await runBacktestInWorker(workerPath, daySamples, dayConfig, false, {
              isCancelled: () => cancelled,
              onWorker: (worker) => { currentWorker = worker; },
              timeoutMs: carryoverWorkerTimeoutMs(daySamples.length, 1),
              onSampleProgress: (processed, total, stats) => {
                socket.emit('analyse_recording_progress', buildAnalyseProgressPayload({
                  processed: daysProcessed,
                  total: days.length,
                  currentDay: day,
                  daySampleProcessed: processed,
                  daySampleTotal: total,
                  completedGainLoss,
                  completedWins,
                  completedLosses,
                  completedTrades,
                  partial: stats,
                  pnlDenom: pnlDenomCo,
                }));
              },
            });
          } catch (err) {
            finishAnalyseWithWorkerError(socket, io, cancelled, err);
            return;
          }
          io.emit('log', `[Backtest] Day ${day} done — ${dayReport.tradeCount} trade(s)`);
          allTrades.push(...dayReport.trades);
          totalGainLoss += dayReport.totalGainLoss;
          totalSamples += dayReport.sampleCount;
          openAtEndTotal += dayReport.openAtEnd ?? 0;
          if (dayReport.ruleBlockerCounts) {
            for (const b of dayReport.ruleBlockerCounts) {
              const k = blockerRowKey(b);
              blockerAggregate.set(k, (blockerAggregate.get(k) ?? 0) + b.missedOpenEpisodeCount);
            }
          }
          if (dayReport.startTs && (startTs === 0 || dayReport.startTs < startTs)) startTs = dayReport.startTs;
          if (dayReport.endTs && dayReport.endTs > endTs) endTs = dayReport.endTs;
          completedGainLoss += dayReport.totalGainLoss;
          completedWins += dayReport.winningTrades;
          completedLosses += dayReport.losingTrades;
          completedTrades += dayReport.tradeCount;
          consecutiveLossHaltDays += dayReport.consecutiveLossHaltDays ?? 0;
          daysProcessed += 1;
          socket.emit('analyse_recording_progress', buildAnalyseProgressPayload({
            processed: daysProcessed,
            total: days.length,
            completedGainLoss,
            completedWins,
            completedLosses,
            completedTrades,
            pnlDenom: pnlDenomCo,
          }));
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
      activeAnalyseBySocket.delete(socket.id);
      if (cancelled) {
        socket.emit('analyse_recording_report', { error: 'Cancelled' });
        return;
      }
      if (totalSamples === 0) {
        socket.emit('analyse_recording_report', { error: 'No recorded samples for ' + epic + noDataMsgSuffix });
        return;
      }
      const winningTrades = allTrades.filter((t) => t.profitLoss > 0).length;
      const losingTrades = allTrades.filter((t) => t.profitLoss < 0).length;
      const size = parseFloat(config.dealSize || '1') || 1;
      const contractSize = (config.contractSize != null && config.contractSize > 0) ? config.contractSize : 1;
      const denom = size * contractSize;
      const totalGainLossPounds = denom > 0 ? totalGainLoss * denom : undefined;
      const avgTradePnlPounds = (denom > 0 && allTrades.length > 0) ? (totalGainLoss / allTrades.length) * denom : undefined;
      const closeReasonCounts = {
        tp: allTrades.filter((t) => t.exitReason === 'tp').length,
        sl: allTrades.filter((t) => t.exitReason === 'sl').length,
        dsl: allTrades.filter((t) => t.exitReason === 'dsl').length,
        rules: allTrades.filter((t) => t.exitReason === 'rules').length,
        forcedClose: allTrades.filter((t) => t.exitReason === 'forcedClose').length,
        endOfPeriod: allTrades.filter((t) => t.exitReason === 'endOfPeriod').length,
      };
      const ruleBlockerCounts = mergeBlockerAggregateMap(blockerAggregate);
      const sampleQuality = analyzeSampleQualityBatched(days, (day) =>
        getRecordedSamplesFiltered(epic, { days: [day] })
      );
      emitFinalReport(
        enrichReportDailyAnalytics(
          {
            trades: allTrades,
            totalGainLoss,
            totalGainLossPounds,
            tradeCount: allTrades.length,
            winningTrades,
            losingTrades,
            winRate: allTrades.length > 0 ? (winningTrades / allTrades.length) * 100 : 0,
            avgTradePnl: allTrades.length > 0 ? totalGainLoss / allTrades.length : 0,
            avgTradePnlPounds,
            sampleCount: totalSamples,
            startTs,
            endTs,
            openAtEnd: openAtEndTotal,
            daysAnalysed: days.length,
            closeReasonCounts,
            nonConsecutiveWarning,
            ruleBlockerCounts: ruleBlockerCounts.length > 0 ? ruleBlockerCounts : undefined,
            dynamicStopLossApplied: !!(config.dynamicStopLossBuy || config.dynamicStopLossSell),
          },
          days,
          consecutiveLossHaltDays
        ),
        sampleQuality
      );
    });

    socket.on('analyse_cancel', () => {
      const cancel = activeAnalyseBySocket.get(socket.id);
      if (cancel) {
        activeAnalyseBySocket.delete(socket.id);
        cancel('Cancelled');
      }
    });

    socket.on('reconcile_live_backtest', async (params: {
      epic: string;
      fromDate?: string | null;
      toDate?: string | null;
      selectedDays?: string[];
      backtestRuleSets?: ('BUY' | 'SELL')[];
      simulateIgAmendThrottle?: boolean;
      matchLiveDealCooldown?: boolean;
      matchWindowSec?: number;
    }) => {
      const epic = (params?.epic || '').trim();
      if (!epic) {
        socket.emit('reconcile_live_backtest_report', { error: 'No epic specified' });
        return;
      }
      const cfg = loadConfig();
      const inst = getInstrumentSettings(epic);
      const dealingResolved = await resolveDealingForBacktest(epic, inst, currentSession, false);
      const filterOpts = {
        is24_7: dealingResolved.is24_7,
        dealingWeekLondon: dealingResolved.dealingWeekLondon,
      };
      const contractSize = liveMarketContextByEpic[epic]?.contractSize ?? 1;
      const base = buildLiveBacktestConfig(cfg, epic, filterOpts, contractSize);
      const config: BacktestConfig = {
        ...base,
        ...(Array.isArray(params.backtestRuleSets) && params.backtestRuleSets.length > 0
          ? { backtestRuleSets: [...params.backtestRuleSets] }
          : {}),
        dynamicStopLossBuy: resolveDynamicStopLossForBacktest(epic, cfg, 'rules-buy'),
        dynamicStopLossSell: resolveDynamicStopLossForBacktest(epic, cfg, 'rules-sell'),
        simulateIgAmendThrottle: params.simulateIgAmendThrottle !== false,
        matchLiveDealCooldown: params.matchLiveDealCooldown !== false,
        dealSize: inst?.dealSize ?? cfg.ui?.dealSize ?? cfg.defaultSize ?? '1',
      };
      const fromDate = params?.fromDate?.trim();
      const toDate = params?.toDate?.trim();
      const selectedDays =
        Array.isArray(params?.selectedDays) && params.selectedDays.length > 0
          ? params.selectedDays.map((d) => d.trim()).filter(Boolean).sort()
          : getRecordedDays(epic).filter((d) => {
              if (fromDate && d < fromDate) return false;
              if (toDate && d > toDate) return false;
              return true;
            });
      if (selectedDays.length === 0) {
        socket.emit('reconcile_live_backtest_report', { error: 'No days in range' });
        return;
      }
      const dayStartResolved = await resolveDayStartsForBacktest(
        epic,
        selectedDays,
        inst,
        currentSession,
        (msg) => io.emit('log', msg)
      );
      config.dayStartByLondonDate = dayStartResolved.dayStarts;
      const samples: RecordedSample[] = [];
      for (const day of selectedDays) {
        samples.push(...getRecordedSamplesFiltered(epic, { days: [day] }));
      }
      samples.sort((a, b) => a.ts - b.ts);
      if (samples.length === 0) {
        socket.emit('reconcile_live_backtest_report', { error: 'No samples in range' });
        return;
      }
      const workerPath = path.resolve(process.cwd(), 'dist', 'workers', 'backtestWorker.js');
      let report: BacktestReport;
      try {
        report = await runBacktestInWorker(workerPath, samples, config, false, { isCancelled: () => false, onWorker: () => {} });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        socket.emit('reconcile_live_backtest_report', { error: msg });
        return;
      }
      const fromTs = samples[0].ts;
      const toTs = samples[samples.length - 1].ts;
      const liveClosed = getClosedTransactionsForEpic(epic, { fromTs, toTs });
      const reconcile = reconcileLiveWithBacktest(epic, liveClosed, report.trades ?? [], {
        fromTs,
        toTs,
        matchWindowSec:
          typeof params.matchWindowSec === 'number' && params.matchWindowSec > 0
            ? params.matchWindowSec
            : undefined,
      });
      socket.emit('reconcile_live_backtest_report', { reconcile, simTradeCount: report.tradeCount, simTotalPl: report.totalGainLossAccount ?? report.totalGainLossPounds });
    });

    socket.on('getPositions', async () => {
      if (!currentSession) {
        socket.emit('positions', []);
        return;
      }
      try {
        await pollAndEmitPositions(currentSession, io);
      } catch {
        socket.emit('positions', []);
      }
    });

    socket.on('getWorkingOrders', async () => {
      if (!currentSession) {
        socket.emit('working_orders', []);
        return;
      }
      try {
        await pollAndEmitWorkingOrders(currentSession, io);
      } catch {
        socket.emit('working_orders', []);
      }
    });

    socket.on('cancelScheduledClose', async (dealId: string) => {
      const id = (dealId || '').trim();
      if (!id) return;
      const before = scheduledCloses.length;
      scheduledCloses = scheduledCloses.filter((s) => s.dealId !== id);
      if (scheduledCloses.length !== before) {
        saveScheduledCloses(scheduledCloses);
        emitScheduledCloses(io);
        io.emit('log', 'Cancelled scheduled close: ' + id);
        if (currentSession) {
          try {
            await pollAndEmitPositions(currentSession, io);
          } catch { /* ignore */ }
        }
      }
    });

    socket.on('deleteWorkingOrder', async (dealId: string) => {
      if (!currentSession) {
        socket.emit('delete_order_error', 'Not logged in');
        return;
      }
      const id = (dealId || '').trim();
      if (!id) {
        socket.emit('delete_order_error', 'Missing dealId');
        return;
      }
      try {
        await deleteWorkingOrder(currentSession, id);
        recentlyDeletedOrderIds[id] = Date.now();
        delete pendingOrderCloses[id];
        io.emit('log', 'Order cancelled: ' + id);
        io.emit('working_order_deleted', { dealId: id });
        socket.emit('order_deleted', { dealId: id });
        await pollAndEmitWorkingOrders(currentSession, io);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Cancel order failed';
        io.emit('log', 'Cancel order error: ' + msg);
        socket.emit('delete_order_error', msg);
      }
    });

    socket.on('closePosition', async (params: { dealId?: string; epic?: string; expiry?: string; direction: string; size: number }) => {
      if (!currentSession) {
        socket.emit('close_position_error', 'Not logged in');
        return;
      }
      const dealId = params.dealId?.trim();
      const epic = params.epic?.trim();
      const expiry = params.expiry?.trim();
      const size = typeof params.size === 'number' && !isNaN(params.size) ? params.size : parseFloat(String(params.size));
      const posDirection = (params.direction === 'SELL' ? 'SELL' : 'BUY') as 'BUY' | 'SELL';
      const closeDirection = posDirection === 'BUY' ? 'SELL' : 'BUY';
      if (!(size > 0 && !isNaN(size))) {
        socket.emit('close_position_error', 'Invalid size');
        return;
      }
      if (!dealId && (!epic || !expiry)) {
        socket.emit('close_position_error', 'Missing dealId or epic+expiry');
        return;
      }
      const id = (dealId || '').trim();
      try {
        let posBeforeClose: Awaited<ReturnType<typeof getPositions>>[number] | undefined;
        if (dealId) {
          const positions = await getPositions(currentSession);
          posBeforeClose = positions.find((p) => p.dealId === dealId);
        }
        if (id) {
          recentlyClosedByUs[id] = Date.now();
          setPendingCloseReason(id, 'manual');
        }
        const closeResult = await closePosition(currentSession, { dealId: dealId || undefined, epic, expiry, direction: closeDirection, size });
        if (id) {
          const before = scheduledCloses.length;
          scheduledCloses = scheduledCloses.filter((s) => s.dealId !== id);
          if (scheduledCloses.length !== before) {
            saveScheduledCloses(scheduledCloses);
            emitScheduledCloses(io);
          }
          let closeConf: CloseConfirmation | undefined;
          try {
            const conf = await pollDealConfirmation(currentSession, closeResult.dealReference, { maxAttempts: 15, intervalMs: 300 });
            if (conf?.dealStatus === 'ACCEPTED') closeConf = { level: conf.level, profit: conf.profit, profitCurrency: conf.profitCurrency };
          } catch { /* ignore */ }
          if (posBeforeClose) {
            closeConf = await enrichCloseConfFromHistory(currentSession, posBeforeClose, closeConf, currentSession.currencyIsoCode);
            await recordTransactionFromPosition(io, currentSession, posBeforeClose, size, closeConf, currentSession.currencyIsoCode, {
              closeReason: 'manual',
            });
          }
        }
        io.emit('log', 'Position closed: ' + (epic || dealId));
        io.emit('position_closed', { dealId });
        await pollAndEmitPositions(currentSession, io);
      } catch (err) {
        if (id) delete recentlyClosedByUs[id];
        const msg = err instanceof Error ? err.message : 'Close failed';
        io.emit('log', 'Close position error: ' + msg);
        socket.emit('close_position_error', msg);
      }
    });

    socket.on('getIndicativeCosts', async (params: { epic: string; direction: string; size: string; bid: number; offer: number; currencyCode: string }) => {
      if (!currentSession) {
        socket.emit('indicativeCosts', { error: 'Not logged in' });
        return;
      }
      const epic = params.epic?.trim();
      const sizeNum = parseFloat(params.size || '0');
      const bid = typeof params.bid === 'number' && !isNaN(params.bid) ? params.bid : 0;
      const offer = typeof params.offer === 'number' && !isNaN(params.offer) ? params.offer : 0;
      const currencyCode = params.currencyCode?.trim() || 'USD';
      if (!epic || sizeNum <= 0) {
        socket.emit('indicativeCosts', { error: 'Epic and size required' });
        return;
      }
      const direction = (params.direction === 'SELL' ? 'SELL' : 'BUY') as 'BUY' | 'SELL';
      try {
        const result = await getIndicativeCostsOpen(currentSession, {
          epic,
          direction,
          size: sizeNum,
          bid,
          ask: offer,
          dealCurrencyCode: currencyCode,
        });
        if (result) {
          socket.emit('indicativeCosts', {
            openingSpread: result.openingSpread,
            closingSpread: result.closingSpread,
            currencyCodeISO: result.currencyCodeISO,
            totalCost: result.openingSpread + result.closingSpread,
          });
        } else {
          socket.emit('indicativeCosts', { error: 'Could not fetch costs' });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Indicative costs failed';
        socket.emit('indicativeCosts', { error: msg });
      }
    });

    socket.on('rules_forced_close_sweep', async (params: { epic?: string }) => {
      if (!currentSession) return;
      const cfg = loadConfig();
      const epic = (params.epic?.trim() || cfg.epic || '').trim();
      if (!epic) return;
      await executeRulesForcedCloseSweep(epic);
    });

    socket.on('placeDeal', async (params: { epic: string; direction: string; size: string; takeProfit?: string; stopLoss?: string; closeAt?: string; bid?: number; offer?: number; source?: string }) => {
      if (!currentSession) {
        socket.emit('deal_error', 'Not logged in');
        return;
      }
      const epic = params.epic?.trim();
      const size = params.size?.trim();
      if (!epic || !size) {
        socket.emit('deal_error', 'Epic and size are required');
        return;
      }
      try {
        const existingPositions = await getPositions(currentSession);
        const hasOpenForEpic = existingPositions.some((p) => p.epic === epic);
        if (hasOpenForEpic) {
          io.emit('log', 'Place deal rejected: already have open position for ' + epic);
          socket.emit('deal_error', 'Already have an open position for this instrument');
          return;
        }
      } catch {
        /* continue – if we cannot fetch positions, allow the deal attempt */
      }
      const direction = (params.direction === 'SELL' ? 'SELL' : 'BUY') as 'BUY' | 'SELL';
      const cfg = loadConfig();
      let expiry = cfg.defaultExpiry || 'DFB';
      let currencyCode = cfg.currencyCode || 'GBP';
      let market: Awaited<ReturnType<typeof getMarketDetails>> = null;
      try {
        market = await getMarketDetails(currentSession, epic);
        if (market) {
          expiry = market.expiry;
          if (market.currencyCode) currencyCode = market.currencyCode;
        } else {
          expiry = inferExpiry(epic, cfg.defaultExpiry);
        }
      } catch {
        expiry = inferExpiry(epic, cfg.defaultExpiry);
      }
      const dslScope = params.source === 'rules' ? (direction === 'SELL' ? 'rules-sell' : 'rules-buy') : 'manual';
      const dslSettings = resolveDynamicStopLossSettings(epic, cfg, dslScope);
      const omitTp = shouldOmitTakeProfitForDeal(epic, cfg, dslScope);
      let takeProfit = params.takeProfit?.trim() ? parseFloat(params.takeProfit) : undefined;
      const stopLoss = params.stopLoss?.trim() ? parseFloat(params.stopLoss) : undefined;
      if (omitTp) takeProfit = undefined;
      const closeAtIso = params.closeAt?.trim();
      const bid = typeof params.bid === 'number' && !isNaN(params.bid) ? params.bid : undefined;
      const offer = typeof params.offer === 'number' && !isNaN(params.offer) ? params.offer : undefined;
      const entryPrice = direction === 'BUY' ? offer : bid;

      const dealRef = 'TT-' + Date.now();
      const dealSource: DealSource = params.source === 'rules' ? 'rules' : 'manual';
      stashOpenMetaForDeal({
        key: dealRef,
        epic,
        source: dealSource,
        takeProfit,
        stopLoss,
      });
      try {
        if (dslSettings) {
          const srcLabel = params.source === 'rules' ? 'rules deal' : 'deal';
          io.emit('log', 'Dynamic stop loss (' + srcLabel + '): no take profit; trailing from +' + dslSettings.triggerProfit);
        }
        const result = await createPosition(currentSession, {
          epic,
          direction,
          size,
          expiry,
          currencyCode,
          dealReference: dealRef,
          takeProfit: takeProfit && !isNaN(takeProfit) ? takeProfit : undefined,
          stopLoss: stopLoss && !isNaN(stopLoss) ? stopLoss : undefined,
          entryPrice: (takeProfit != null || stopLoss != null) ? entryPrice : undefined,
        });
        io.emit('log', 'Deal submitted: ' + result.dealReference + ' (waiting for confirmation...)');

        const conf = await pollDealConfirmation(currentSession, result.dealReference);
        if (conf.dealStatus === 'REJECTED') {
          let reason = conf.reason || 'Unknown';
          if (reason === 'ATTACHED_ORDER_LEVEL_ERROR') {
            reason = 'Stop/limit level invalid. Ensure stop loss is far enough from price (BUY: stop below entry, SELL: stop above entry).';
          }
          io.emit('log', 'Deal rejected: ' + reason + ' (expiry=' + expiry + ', currency=' + currencyCode + ')');
          socket.emit('deal_error', 'Deal rejected: ' + reason);
          return;
        }

        io.emit('log', 'Deal placed: ' + result.dealReference);
        socket.emit('deal_placed', {
          dealReference: result.dealReference,
          dealId: conf.dealId || undefined,
          epic,
          direction,
        });
        let placedPosition: Awaited<ReturnType<typeof getPositions>>[number] | undefined;
        const regDealId = conf.dealId?.trim();
        if (regDealId) moveDealOpenMeta(dealRef, regDealId);
        if (currentSession) {
          try {
            const positions = await pollAndEmitPositions(currentSession, io);
            // Match by dealId (from confirmation) or dealReference – IG may not return dealReference in positions list
            placedPosition = positions.find(
              (p) => (conf.dealId && p.dealId === conf.dealId) || p.dealReference === dealRef
            );
          } catch { /* ignore */ }
        }
        if (placedPosition) {
          emitTransactionOpenIfNew(io, placedPosition, epic, currencyCode);
        }

        if (dslSettings) {
          const regId = placedPosition?.dealId ?? conf.dealId;
          const entry = placedPosition?.level ?? entryPrice ?? 0;
          const sizeNum = placedPosition?.size ?? parseFloat(size);
          const cs = market?.contractSize ?? 1;
          if (regId && entry > 0 && sizeNum > 0) {
            registerDynamicStopLoss({
              dealId: regId,
              epic,
              direction,
              entryPrice: entry,
              size: sizeNum,
              contractSize: cs,
              settings: dslSettings,
              initialStopLevel: placedPosition?.stopLevel ?? null,
              log: (msg) => io.emit('log', msg),
            });
            io.emit('dynamic_stop_loss_status', getDynamicStopLossStatuses());
          }
        }

        if (closeAtIso) {
          const closeAtMs = new Date(closeAtIso).getTime();
          if (!isNaN(closeAtMs) && closeAtMs > Date.now()) {
            let dealId: string | undefined = conf.dealId;
            let closeSize = parseFloat(size);
            let closeDir = direction;
            if (!dealId) {
              await new Promise((r) => setTimeout(r, 2000));
              const positions = await getPositions(currentSession);
              const pos = positions.find((p) => p.dealReference === dealRef);
              if (pos) {
                dealId = pos.dealId;
                closeSize = pos.size;
                closeDir = pos.direction;
              }
            }
            if (dealId) {
              const closeDirection = closeDir === 'BUY' ? 'SELL' : 'BUY';
              const closeSource = params.source === 'rules' ? 'rules' : 'deal';
              scheduledCloses.push({ dealId, direction: closeDirection, size: closeSize, closeAt: closeAtMs, source: closeSource });
              persistAndRunScheduler(currentSession, io);
              io.emit('log', 'Scheduled close at ' + closeAtIso);
              try {
                await pollAndEmitPositions(currentSession, io);
              } catch { /* ignore */ }
            } else {
              io.emit('log', 'Could not find position for scheduled close (dealRef: ' + dealRef + ')');
            }
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Place deal failed';
        io.emit('log', 'Deal error: ' + msg);
        socket.emit('deal_error', msg);
      }
    });

    socket.on('placeOrder', async (params: { action: string; epic: string; direction: string; price: number; size?: string; takeProfit?: string; stopLoss?: string; closeAt?: string; stopAt?: string }) => {
      if (!currentSession) {
        socket.emit('order_error', 'Not logged in');
        return;
      }
      if (params.action === 'ALARM') {
        socket.emit('order_error', 'Alarm orders are not yet implemented');
        return;
      }
      if (params.action !== 'EXECUTE') {
        socket.emit('order_error', 'Invalid action');
        return;
      }
      const epic = params.epic?.trim();
      const size = params.size?.trim();
      const price = typeof params.price === 'number' && !isNaN(params.price) ? params.price : parseFloat(String(params.price || ''));
      if (!epic || !size || !(price > 0 && !isNaN(price))) {
        socket.emit('order_error', 'Epic, size and price are required');
        return;
      }
      const direction = (params.direction === 'SELL' ? 'SELL' : 'BUY') as 'BUY' | 'SELL';
      const cfg = loadConfig();
      let expiry = cfg.defaultExpiry || 'DFB';
      let currencyCode = cfg.currencyCode || 'GBP';
      try {
        const market = await getMarketDetails(currentSession, epic);
        if (market) {
          expiry = market.expiry;
          if (market.currencyCode) currencyCode = market.currencyCode;
        } else {
          expiry = inferExpiry(epic, cfg.defaultExpiry);
        }
      } catch {
        expiry = inferExpiry(epic, cfg.defaultExpiry);
      }
      const omitTp = shouldOmitTakeProfitForDeal(epic, cfg, 'manual');
      const takeProfitRaw = params.takeProfit?.trim() ? parseFloat(params.takeProfit) : undefined;
      const takeProfit = omitTp ? undefined : takeProfitRaw && !isNaN(takeProfitRaw) ? takeProfitRaw : undefined;
      const stopLoss = params.stopLoss?.trim() ? parseFloat(params.stopLoss) : undefined;
      const stopAtIso = params.stopAt?.trim();
      if (omitTp && takeProfitRaw != null && !isNaN(takeProfitRaw)) {
        io.emit('log', 'Dynamic stop loss enabled: take profit omitted on working order');
      }
      let timeInForce: 'GOOD_TILL_CANCELLED' | 'GOOD_TILL_DATE' = 'GOOD_TILL_CANCELLED';
      let goodTillDate: string | undefined;
      if (stopAtIso) {
        const stopAtMs = new Date(stopAtIso).getTime();
        if (!isNaN(stopAtMs) && stopAtMs > Date.now()) {
          timeInForce = 'GOOD_TILL_DATE';
          const d = new Date(stopAtMs);
          goodTillDate = d.getUTCFullYear() + '/' + String(d.getUTCMonth() + 1).padStart(2, '0') + '/' + String(d.getUTCDate()).padStart(2, '0') + ' ' + String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0') + ':' + String(d.getUTCSeconds()).padStart(2, '0');
        }
      }
      const dealRef = 'TT-ORD-' + Date.now();
      try {
        const result = await createWorkingOrder(currentSession, {
          epic,
          direction,
          size,
          level: price,
          expiry,
          currencyCode,
          type: 'LIMIT',
          timeInForce,
          goodTillDate,
          takeProfit,
          stopLoss: stopLoss && !isNaN(stopLoss) ? stopLoss : undefined,
          dealReference: dealRef,
        });
        io.emit('log', 'Working order submitted: ' + result.dealReference + ' (waiting for confirmation...)');

        const conf = await pollDealConfirmation(currentSession, result.dealReference);
        if (conf.dealStatus === 'REJECTED') {
          const reason = conf.reason || 'Unknown';
          io.emit('log', 'Working order rejected: ' + reason);
          socket.emit('order_error', 'Order rejected: ' + reason);
          return;
        }

        io.emit('log', 'Working order accepted: ' + result.dealReference + '. Check IG: Orders / Working orders (not Positions – it becomes a position when price is reached).');
        const orderDealId = conf.dealId || result.dealReference;
        const orderData: Record<string, unknown> = {
          dealId: orderDealId,
          dealReference: result.dealReference,
          epic,
          direction,
          orderLevel: price,
          orderSize: parseFloat(size) || 0,
          limitLevel: takeProfit && !isNaN(takeProfit) ? takeProfit : undefined,
          stopLevel: stopLoss && !isNaN(stopLoss) ? stopLoss : undefined,
          orderType: 'LIMIT' as const,
        };
        const closeAtIso = params.closeAt?.trim();
        if (closeAtIso) {
          const closeAtMs = new Date(closeAtIso).getTime();
          if (!isNaN(closeAtMs) && closeAtMs > Date.now()) {
            pendingOrderCloses[orderDealId] = {
              closeAt: closeAtMs,
              size: parseFloat(size) || 0,
              direction,
              epic,
            };
            io.emit('log', 'Scheduled close will be added when order fills: ' + closeAtIso);
            orderData.scheduledClose = new Date(closeAtMs).toISOString();
          }
        }
        socket.emit('order_placed', { dealReference: result.dealReference, order: orderData });
        io.emit('working_order_added', orderData);
        pollAndEmitWorkingOrders(currentSession, io).catch(() => {});
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Place order failed';
        io.emit('log', 'Order error: ' + msg);
        if (msg.includes('404')) {
          io.emit('log', 'Working orders 404: ensure igBaseUrl is https://demo-api.ig.com (demo) or https://api.ig.com (live). Some regions may not support working orders.');
        }
        socket.emit('order_error', msg);
      }
    });

    // Rules/probes status before slow IG sync so a new browser tab is not stuck on “syncing probes”.
    const epicForStatus = (cfg.epic || '').trim();
    if (epicForStatus && getLiveRulesEngineDeps()) {
      emitLiveRulesHostStatus(io, epicForStatus, socket);
    }

    void pushClientSessionState(socket, cfg);
  });

  if (!recordingScheduleTimer) {
    recordingScheduleTimer = setInterval(() => {
      void tickRecordingSchedule(io);
    }, 30000);
    void tickRecordingSchedule(io);
  }
}
