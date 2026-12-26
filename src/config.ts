import fs from 'fs';
import path from 'path';
import { migrateInstrumentBacktestStorage } from './backtestStorage';
import {
  hydrateConfigBacktestStorage,
  persistBacktestFilesFromConfig,
  stripBacktestPayloadFromInstruments,
} from './tradeBacktestFiles';

const CONFIG_PATH = path.join(process.cwd(), 'config.json');

export type IgProfileId = 'demo' | 'live';

export interface IgProfile {
  igApiKey?: string;
  igUsername?: string;
  igPassword?: string;
  /** IG API base URL. Demo default: https://demo-api.ig.com, Live default: https://api.ig.com */
  igBaseUrl?: string;
}

const DEFAULT_BASE_URL_DEMO = 'https://demo-api.ig.com';
const DEFAULT_BASE_URL_LIVE = 'https://api.ig.com';

export interface UserConfig {
  /** IG API key (legacy – migrated to igProfiles) */
  igApiKey?: string;
  /** IG username (legacy) */
  igUsername?: string;
  /** IG password (legacy) */
  igPassword?: string;
  /** Credentials per profile. demo → demo-api.ig.com, live → api.ig.com */
  igProfiles?: Record<IgProfileId, IgProfile>;
  /** Which profile to use for login */
  activeProfile?: IgProfileId;
  /** Last selected watchlist ID */
  watchlistId?: string;
  /** Human-readable watchlist name (shown in launch UI) */
  watchlistDisplayName?: string;
  /** Last selected epic (e.g. CS.D.CFDGOLD.CFD.IP) */
  epic?: string;
  /** Human-readable instrument name for the saved epic (shown on launch screen) */
  epicDisplayName?: string;
  /** Default trade size */
  defaultSize?: string;
  /** Default expiry (e.g. DFB, D) */
  defaultExpiry?: string;
  /** Currency code for orders */
  currencyCode?: string;
  /** UI preferences */
  ui?: {
    theme?: 'dark' | 'light';
    maPeriod?: number;
    /** Log window height in pixels */
    logWindowHeight?: number;
    /** Deals log modal size in pixels */
    transactionLogPanelWidth?: number;
    transactionLogPanelHeight?: number;
    /** Probe periods in minutes: short, medium, long */
    probesShortPeriod?: number;
    probesMediumPeriod?: number;
    probesLongPeriod?: number;
    /** Max days to backfill for probes (cap; actual backfill = longest probe period, uses IG allowance) */
    probesBackfillDays?: number;
    /** When true, live Trade chart day-seed merges SQLite. Also auto-on while recording or persistStreamSamplesWhileTrading. */
    liveChartUseRecordedSamples?: boolean;
    /** When true, persist live stream ticks to SQLite while not in Research recording mode. Default false. */
    persistStreamSamplesWhileTrading?: boolean;
    /** Trading rules: true = engine running (manual trading disabled), false = engine stopped */
    tradingRulesRunning?: boolean;
    /** When false, engine places deals automatically without confirmation dialog */
    tradingRulesConfirmBeforePlace?: boolean;
    tradingRulesScheduleStartTime?: string;
    tradingRulesScheduleStopTime?: string;
    tradingRulesScheduleRepeatDaily?: boolean;
    tradingRulesScheduleActiveDate?: string;
    /** Server-side auto start/stop for Research price recording (no browser required). */
    recordingScheduleEnabled?: boolean;
    recordingScheduleStartTime?: string;
    recordingScheduleStopTime?: string;
    recordingScheduleRepeatDaily?: boolean;
    recordingScheduleTimezone?: string;
    /** When repeat-daily is off, schedule applies only on this calendar day (local). */
    recordingScheduleActiveDate?: string;
    /** Disconnect IG stream when the recording window ends (default true). Skipped if rules trading is active. */
    recordingScheduleStopStreamWhenDone?: boolean;
    /** fixed = use start/stop times; tradeHours = follow IG dealing hours for the instrument. */
    recordingScheduleMode?: 'fixed' | 'tradeHours';
    /** When true, skip Saturday and Sunday (London for trade hours, local tz for fixed times). */
    recordingScheduleWeekdaysOnly?: boolean;
    /** HH:MM (local) — flatten rules positions at this time; blank = no forced close. */
    tradingRulesForcedCloseTime?: string;
    /** Max calendar days to run after Start rules (day 1 = start day). Blank/0 = unlimited. */
    tradingRulesMaxRunDays?: number;
    /** Local YYYY-MM-DD when the current rules run started (for max run days). */
    tradingRulesEngineStartedDate?: string;
    /** Max open positions + working orders before rules stops placing new deals (default 1). */
    tradingRulesMaxParallelDeals?: number;
    /** When true (default), block deals until probe lookbacks used by rules meet coverage. */
    tradingRulesRequireProbeWarmup?: boolean;
    /** Rules to evaluate: left (live value) op right (reference). All enabled must pass. No deal if position/order exists. @deprecated Use ruleSets instead. */
    tradingRules?: Array<{ left: string; op: string; right: string; enabled?: boolean }>;
    /** Per-direction rule sets: BUY rules + deal params, SELL rules + deal params. Evaluation order: BUY first, then SELL. */
    ruleSets?: {
      buy?: {
        /** @deprecated Prefer ruleGroups; still derived in UI for evaluation */
        rules?: Array<{ left: string; op: string; right: string; enabled?: boolean }>;
        ruleGroups?: { short?: unknown[]; medium?: unknown[]; long?: unknown[]; other?: unknown[] };
        dealSize?: string;
        takeProfit?: string;
        stopLoss?: string;
        tpSlMode?: string;
      };
      sell?: {
        rules?: Array<{ left: string; op: string; right: string; enabled?: boolean }>;
        ruleGroups?: { short?: unknown[]; medium?: unknown[]; long?: unknown[]; other?: unknown[] };
        dealSize?: string;
        takeProfit?: string;
        stopLoss?: string;
        tpSlMode?: string;
      };
    };
    /** Auto-stop engine: when true, engine stops N minutes before market close (or midnight for 24/7). Default true. */
    tradingRulesAutoStopEnabled?: boolean;
    /** Minutes before close/midnight to auto-stop. Default 60 (1h). */
    tradingRulesAutoStopBeforeMinutes?: number;
    tradingRulesAutoStopEnabledBuy?: boolean;
    tradingRulesAutoStopEnabledSell?: boolean;
    tradingRulesAutoStopBeforeMinutesBuy?: number;
    tradingRulesAutoStopBeforeMinutesSell?: number;
    tradingRulesStopAfterLossBuy?: boolean;
    tradingRulesStopAfterLossSell?: boolean;
    /** Unified stop-after-loss (both directions). */
    tradingRulesStopAfterLoss?: boolean;
    /** Stop rules engine after N consecutive losing closes. 0 = disabled. */
    tradingRulesStopAfterConsecutiveLosses?: number;
    /** Seconds to pause engine after a losing trade. 0 = disabled. */
    tradingRulesPauseOnLossSeconds?: number;
    tradingRulesPauseOnLossSecondsBuy?: number;
    tradingRulesPauseOnLossSecondsSell?: number;
    /** Deal form settings (persisted for rules trading) */
    dealDirection?: string;
    dealSize?: string;
    dealTpSlMode?: string;
    dealTakeProfit?: string;
    dealStopLoss?: string;
    dealCloseAt?: string;
    /** Dynamic stop loss: trail profit via IG stop; no take profit while enabled. */
    dealDynamicStopLossEnabled?: boolean;
    dealDynamicStopLossTrigger?: number | string;
    dealDynamicStopLossLock?: number | string;
    dealDynamicStopLossMinStep?: number | string;
    dealDynamicStopLossUpdateSec?: number | string;
    rulesDynamicStopLossEnabledBuy?: boolean;
    rulesDynamicStopLossTriggerBuy?: number | string;
    rulesDynamicStopLossLockBuy?: number | string;
    rulesDynamicStopLossEnabledSell?: boolean;
    rulesDynamicStopLossTriggerSell?: number | string;
    rulesDynamicStopLossLockSell?: number | string;
    /** Per-instrument settings (deal, order, rules). Key = epic. */
    instruments?: Record<string, InstrumentSettings>;
    /** True after first-run account + instrument setup is complete */
    setupComplete?: boolean;
  };
}

/** Per-instrument deal, order, and rules settings */
export interface InstrumentSettings {
  dealDirection?: string;
  dealSize?: string;
  dealTpSlMode?: string;
  dealTakeProfit?: string;
  dealStopLoss?: string;
  dealCloseAt?: string;
  dealDynamicStopLossEnabled?: boolean;
  dealDynamicStopLossTrigger?: number | string;
  dealDynamicStopLossLock?: number | string;
  dealDynamicStopLossMinStep?: number | string;
  dealDynamicStopLossUpdateSec?: number | string;
  rulesDynamicStopLossEnabledBuy?: boolean;
  rulesDynamicStopLossTriggerBuy?: number | string;
  rulesDynamicStopLossLockBuy?: number | string;
  rulesDynamicStopLossEnabledSell?: boolean;
  rulesDynamicStopLossTriggerSell?: number | string;
  rulesDynamicStopLossLockSell?: number | string;
  orderDirection?: string;
  orderSize?: string;
  orderTpSlMode?: string;
  orderTakeProfit?: string;
  orderStopLoss?: string;
  orderCloseAt?: string;
  orderStopAt?: string;
  tradingRules?: Array<{ left: string; op: string; right: string; enabled?: boolean }>;
  ruleSets?: {
    buy?: {
      rules?: Array<{ left: string; op: string; right: string; enabled?: boolean }>;
      ruleGroups?: { short?: unknown[]; medium?: unknown[]; long?: unknown[]; other?: unknown[] };
      dealSize?: string;
      takeProfit?: string;
      stopLoss?: string;
      tpSlMode?: string;
    };
    sell?: {
      rules?: Array<{ left: string; op: string; right: string; enabled?: boolean }>;
      ruleGroups?: { short?: unknown[]; medium?: unknown[]; long?: unknown[]; other?: unknown[] };
      dealSize?: string;
      takeProfit?: string;
      stopLoss?: string;
      tpSlMode?: string;
    };
  };
  tradingRulesRunning?: boolean;
  tradingRulesConfirmBeforePlace?: boolean;
  tradingRulesAutoStopEnabled?: boolean;
  tradingRulesAutoStopBeforeMinutes?: number;
  tradingRulesAutoStopEnabledBuy?: boolean;
  tradingRulesAutoStopEnabledSell?: boolean;
  tradingRulesAutoStopBeforeMinutesBuy?: number;
  tradingRulesAutoStopBeforeMinutesSell?: number;
  tradingRulesPauseOnLossSeconds?: number;
  tradingRulesPauseOnLossSecondsBuy?: number;
  tradingRulesPauseOnLossSecondsSell?: number;
  tradingRulesMaxParallelDeals?: number;
  tradingRulesRequireProbeWarmup?: boolean;
  tradingRulesScheduleTimezone?: string;
  /** When true, a rules deal that closes at a loss stops that direction’s engine until restarted. */
  tradingRulesStopAfterLoss?: boolean;
  tradingRulesStopAfterLossBuy?: boolean;
  tradingRulesStopAfterLossSell?: boolean;
  /** Stop rules engine after N consecutive losing closes. 0 = disabled. */
  tradingRulesStopAfterConsecutiveLosses?: number;
  tradingRulesScheduleStartTime?: string;
  tradingRulesScheduleStopTime?: string;
  tradingRulesScheduleRepeatDaily?: boolean;
  tradingRulesScheduleActiveDate?: string;
  tradingRulesForcedCloseTime?: string;
  tradingRulesMaxRunDays?: number;
  /** Local YYYY-MM-DD when the current rules run started (for max run days). */
  tradingRulesEngineStartedDate?: string;
  rulesRunningBuy?: boolean;
  rulesRunningSell?: boolean;
  /** When false, BUY rules are skipped while the engine is running. Default true. */
  rulesBuyEnabled?: boolean;
  /** When false, SELL rules are skipped while the engine is running. Default true. */
  rulesSellEnabled?: boolean;
  /** Strategy profiles — rules/probes/engine (Trade). */
  strategyProfiles?: StrategyProfile[];
  /** Backtest runs attached to a strategy profile (Research). */
  backtestRuns?: BacktestTestRun[];
  /** @deprecated Bundled profile+run — migrated to strategyProfiles + backtestRuns on load. */
  backtestProfiles?: BacktestProfile[];
  /** Id of the profile currently applied on the Trade tab for this instrument. */
  activeTradeProfileId?: string;
  /** Last selected test run in Research (optional). */
  activeTestRunId?: string;
  /** Snapshotted 24/7 flag for reproducible backtests. */
  backtestIs24_7?: boolean;
  /** Snapshotted dealing week (Europe/London minutes) for reproducible backtests. */
  backtestDealingWeekLondon?: Array<{ openMin: number; closeMin: number } | null> | null;
  /** How backtestDealingWeekLondon was resolved when saved. */
  backtestDealingScheduleSource?: 'ig' | 'default' | 'off';
  /** When the dealing snapshot was saved (ms). */
  backtestDealingSnapshotAt?: number;
  /** IG daily open mid by Europe/London YYYY-MM-DD for dayStart rules in backtests. */
  backtestDayStartByLondonDate?: Record<string, number>;
}

/** Named snapshot of strategy + analyse options + last simulated result. */
export interface BacktestProfileEngineControls {
  /** @deprecated Legacy — migrated to stopAfterConsecutiveLosses = 1 on load. */
  stopAfterLossBuy?: boolean;
  /** @deprecated Legacy — migrated to stopAfterConsecutiveLosses = 1 on load. */
  stopAfterLossSell?: boolean;
  /** Halt for the rest of the close day after N consecutive losses. 0 = off, 1 = first loss. */
  stopAfterConsecutiveLosses?: number;
  pauseOnLossSecondsBuy?: number;
  pauseOnLossSecondsSell?: number;
  maxParallelDeals?: number;
  scheduleStartTime?: string;
  scheduleStopTime?: string;
  scheduleRepeatDaily?: boolean;
  scheduleActiveDate?: string;
  scheduleTimezone?: string;
  forcedCloseTime?: string;
  maxRunDays?: number;
  /** When saved on profile — backtest honours BUY/SELL Enabled like live rules. */
  rulesBuyEnabled?: boolean;
  rulesSellEnabled?: boolean;
}

/** Strategy-only profile (import/export). */
export interface StrategyProfile {
  id: string;
  name: string;
  savedAt: number;
  strategy: BacktestProfileStrategy;
  engineControls?: BacktestProfileEngineControls;
  backtestMarketSnapshot?: BacktestProfileMarketSnapshot;
  [key: string]: unknown;
}

/** One Research backtest attached to a strategy profile. */
export interface BacktestTestRun {
  id: string;
  profileId: string;
  /** Display name — includes profile name + day set / stats. */
  name: string;
  savedAt: number;
  analyseOptions: BacktestProfileAnalyseOptions;
  savedReport: BacktestProfileSavedReport;
  lastResult?: BacktestProfileLastResult;
  [key: string]: unknown;
}

/** @deprecated Legacy bundled profile + run in one object. */
export interface BacktestProfile {
  id: string;
  name: string;
  savedAt: number;
  lastRunLabel?: string;
  strategy: BacktestProfileStrategy;
  analyseOptions: BacktestProfileAnalyseOptions;
  engineControls?: BacktestProfileEngineControls;
  lastResult?: BacktestProfileLastResult;
  savedReport?: BacktestProfileSavedReport;
  backtestMarketSnapshot?: BacktestProfileMarketSnapshot;
  [key: string]: unknown;
}

/** Bundled with profile export so container and local backtests match. */
export interface BacktestProfileMarketSnapshot {
  is24_7: boolean;
  dealingWeekLondon: Array<{ openMin: number; closeMin: number } | null> | null;
  dealingScheduleSource: 'ig' | 'default' | 'off';
  dealingSnapshotAt: number;
  dayStartByLondonDate: Record<string, number>;
}

/** Personal profile file envelope (.tiddeli-profile.json). */
export interface TradeProfileExportEnvelope {
  format: 'tiddeli-trade-profile';
  formatVersion: number;
  shareLevel: 'personal' | string;
  exportedAt: string | null;
  appVersion: string | null;
  source: {
    epic: string | null;
    instrumentName: string | null;
    timezone: string | null;
    exportedProfileId: string | null;
  };
  profile: Omit<StrategyProfile, 'id' | 'savedAt'> & Partial<Pick<StrategyProfile, 'id' | 'savedAt'>>;
}

export interface BacktestProfileStrategy {
  ruleSets: {
    buy: BacktestProfileRuleSide;
    sell: BacktestProfileRuleSide;
  };
  dynamicSl: {
    buy: BacktestProfileDynamicSl;
    sell: BacktestProfileDynamicSl;
  };
  probeShortMinutes: number;
  probeMediumMinutes: number;
  probeLongMinutes: number;
}

export interface BacktestProfileRuleSide {
  ruleGroups?: {
    short?: Array<{ left: string; op: string; right: string; enabled?: boolean }>;
    medium?: Array<{ left: string; op: string; right: string; enabled?: boolean }>;
    long?: Array<{ left: string; op: string; right: string; enabled?: boolean }>;
    other?: Array<{ left: string; op: string; right: string; enabled?: boolean }>;
  };
  dealSize?: string;
  takeProfit?: string | null;
  stopLoss?: string | null;
  tpSlMode?: string;
}

export interface BacktestProfileDynamicSl {
  enabled: boolean;
  trigger?: string | null;
  lock?: string | null;
}

export interface BacktestProfileAnalyseOptions {
  selectedDays?: string[] | null;
  fromDate?: string | null;
  toDate?: string | null;
  /** Optional: 'days' | 'range' | 'week' — for run labels and day-set matching. */
  selectionKind?: 'days' | 'range' | 'week';
  /** ISO week keys e.g. 2026-W48 (Monday-based); used when selectionKind === 'week'. */
  weekKeys?: string[] | null;
  /** @deprecated Always live-like carry-over; kept on old saved runs. */
  intradayOnly?: boolean;
  /** Directions simulated (BUY/SELL Enabled + enabled rules), stored per test run. */
  backtestRuleSets?: ('BUY' | 'SELL')[];
}

export interface BacktestProfileLastResult {
  totalGainLoss: number;
  totalGainLossPounds?: number;
  daysAnalysed?: number;
  tradeCount: number;
  winRate?: number;
  runAt: number;
}

/** Full backtest report as shown in Research UI, saved with the profile. */
export interface BacktestProfileSavedReport {
  runAt: number;
  report: BacktestProfileReportSnapshot;
  sampleQuality?: BacktestProfileSampleQualitySnapshot;
  usedTpSl?: boolean;
  usedDynamicSl?: boolean;
  analysedDayKeys?: string[];
}

export interface BacktestProfileReportSnapshot {
  trades: BacktestProfileTradeSnapshot[];
  totalGainLoss: number;
  totalGainLossPounds?: number;
  tradeCount: number;
  winningTrades: number;
  losingTrades: number;
  winRate: number;
  avgTradePnl: number;
  avgTradePnlPounds?: number;
  sampleCount: number;
  startTs: number;
  endTs: number;
  openAtEnd?: number;
  daysAnalysed?: number;
  closeReasonCounts?: {
    tp: number;
    sl: number;
    dsl: number;
    rules: number;
    endOfPeriod: number;
  };
  nonConsecutiveWarning?: string;
  ruleBlockerCounts?: Array<{
    left: string;
    op: string;
    right: string;
    missedOpenEpisodeCount: number;
    direction?: 'BUY' | 'SELL';
  }>;
  dynamicStopLossApplied?: boolean;
  dynamicStopLossNote?: string;
  analysedDays?: Array<{
    day: string;
    sampleCount: number;
    tradeCount: number;
    totalGainLoss: number;
    totalGainLossPounds?: number;
    status?: 'noSamples';
  }>;
}

export interface BacktestProfileTradeSnapshot {
  direction: 'BUY' | 'SELL';
  entryTs: number;
  entryPrice: number;
  exitTs: number;
  exitPrice: number;
  profitLoss: number;
  exitReason?: string;
  /** Peak unrealized P/L (deal currency) while the simulated position was open. */
  peakUnrealizedDeal?: number;
  /** Worst unrealized P/L (deal currency) while open — lowest drawdown on the path. */
  worstUnrealizedDeal?: number;
  lossInsight?: string;
  profitLossDeal?: number;
  dslTriggerReached?: boolean;
  dslTriggerProfit?: number;
  dslTrailGap?: number;
  entryRules?: Array<{
    left: string;
    op: string;
    right: string;
    leftAtEntry?: string;
    rightAtEntry?: string;
  }>;
}

export interface BacktestProfileSampleQualitySnapshot {
  hasWarnings: boolean;
  summaryWarnings: string[];
  totalSamples: number;
  dayCount: number;
  gapsOver5s: number;
  gapsOver30s: number;
  gapsOver60s: number;
  maxGapMs: number;
  estimatedMissingSamples: number;
  largeMidJumpCount: number;
  invalidSpreadCount: number;
  days: Array<{
    day: string;
    count: number;
    spanMs: number;
    expectedInSpan: number;
    coveragePct: number;
    gapsOver5s: number;
    gapsOver30s: number;
    gapsOver60s: number;
    maxGapMs: number;
    estimatedMissingSamples: number;
    invalidSpreadCount: number;
    largeMidJumpCount: number;
    warnings: string[];
  }>;
}

const DEFAULT_CONFIG: UserConfig = {
  defaultSize: '1',
  defaultExpiry: 'DFB',
  currencyCode: 'GBP',
  ui: {
    theme: 'dark',
    maPeriod: 20,
    probesShortPeriod: 5,
    probesMediumPeriod: 60,
    probesLongPeriod: 1440,
    probesBackfillDays: 3,
    liveChartUseRecordedSamples: false,
    persistStreamSamplesWhileTrading: false,
  },
};

/** Removed options — stripped on load/save so old config.json stays valid. */
const DEPRECATED_UI_KEYS = ['tradingRulesServerEngine'] as const;

function stripDeprecatedConfigFields(cfg: UserConfig): boolean {
  let changed = false;
  const ui = cfg.ui as Record<string, unknown> | undefined;
  if (ui) {
    for (const key of DEPRECATED_UI_KEYS) {
      if (key in ui) {
        delete ui[key];
        changed = true;
      }
    }
  }
  const instruments = cfg.ui?.instruments;
  if (instruments) {
    for (const epic of Object.keys(instruments)) {
      const row = instruments[epic];
      if (!row) continue;
      for (const key of DEPRECATED_UI_KEYS) {
        if (key in (row as Record<string, unknown>)) {
          delete (row as Record<string, unknown>)[key];
          changed = true;
        }
      }
      if (migrateInstrumentBacktestStorage(row)) changed = true;
    }
  }
  return changed;
}

/** Deep clone for persisting config.json without mutating in-memory backtest payloads. */
function cloneConfigForDisk(config: UserConfig): UserConfig {
  return JSON.parse(JSON.stringify(config)) as UserConfig;
}

/** In-process config (stream ticks call loadConfig often — avoid re-reading the file every time). */
let memoryConfig: UserConfig | null = null;

/**
 * Load user config from config.json. Returns defaults if file missing or invalid.
 * Migrates legacy flat credentials to igProfiles.demo when present.
 */
export function loadConfig(): UserConfig {
  if (memoryConfig) return memoryConfig;
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<UserConfig>;
    let cfg: UserConfig = {
      ...DEFAULT_CONFIG,
      ...parsed,
      ui: { ...DEFAULT_CONFIG.ui, ...(parsed.ui || {}) },
    };
    // Sidecar files before any saveConfig — avoids stripping embed from config.json without migrating.
    const backtestMigrated = hydrateConfigBacktestStorage(cfg);

    if (!cfg.igProfiles && (cfg.igApiKey || cfg.igUsername || cfg.igPassword)) {
      const baseUrl = (parsed as Record<string, unknown>).igBaseUrl as string | undefined || DEFAULT_BASE_URL_DEMO;
      const profileId: IgProfileId = /demo-api|demo\.ig\.com/i.test(baseUrl) ? 'demo' : 'live';
      cfg = {
        ...cfg,
        igProfiles: {
          demo: { igApiKey: '', igUsername: '', igPassword: '', igBaseUrl: DEFAULT_BASE_URL_DEMO },
          live: { igApiKey: '', igUsername: '', igPassword: '', igBaseUrl: DEFAULT_BASE_URL_LIVE },
          [profileId]: {
            igApiKey: cfg.igApiKey,
            igUsername: cfg.igUsername,
            igPassword: cfg.igPassword,
            igBaseUrl: baseUrl,
          },
        },
        activeProfile: profileId,
      };
      saveConfig(cfg);
    }
    if (!cfg.igProfiles) {
      cfg = {
        ...cfg,
        igProfiles: {
          demo: { igBaseUrl: DEFAULT_BASE_URL_DEMO },
          live: { igBaseUrl: DEFAULT_BASE_URL_LIVE },
        },
        activeProfile: 'demo',
      };
    }
    if (!cfg.activeProfile) cfg.activeProfile = 'demo';
    const cfgChanged = stripDeprecatedConfigFields(cfg);
    if (backtestMigrated || cfgChanged) saveConfig(cfg);
    memoryConfig = cfg;
    return cfg;
  } catch {
    memoryConfig = {
      ...DEFAULT_CONFIG,
      igProfiles: {
        demo: { igBaseUrl: DEFAULT_BASE_URL_DEMO },
        live: { igBaseUrl: DEFAULT_BASE_URL_LIVE },
      },
      activeProfile: 'demo',
    };
    return memoryConfig;
  }
}

const LEGACY_KEYS = ['igApiKey', 'igUsername', 'igPassword', 'igBaseUrl'];

/**
 * Save user config to config.json.
 * Strips legacy credential fields at root (now per-profile in igProfiles).
 */
export function saveConfig(config: UserConfig): void {
  const dir = path.dirname(CONFIG_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const copy: UserConfig = {
    ...config,
    ui: config.ui ? { ...config.ui } : undefined,
  };
  if (copy.ui?.instruments) {
    copy.ui.instruments = { ...copy.ui.instruments };
    for (const epic of Object.keys(copy.ui.instruments)) {
      const row = copy.ui.instruments[epic];
      if (row) copy.ui.instruments[epic] = { ...row };
    }
  }
  stripDeprecatedConfigFields(copy);
  const diskCopy = cloneConfigForDisk(copy);
  stripBacktestPayloadFromInstruments(diskCopy);
  const cleaned = { ...diskCopy } as Record<string, unknown>;
  for (const k of LEGACY_KEYS) delete cleaned[k];
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cleaned, null, 2), 'utf-8');
  memoryConfig = copy;
}

/**
 * Update config with partial values and persist.
 * Handles activeProfile switch and credential updates for the active profile.
 */
export function updateConfig(updates: Partial<UserConfig> & { igApiKey?: string; igUsername?: string; igPassword?: string; igBaseUrl?: string }): UserConfig {
  const current = loadConfig();
  const uiUpdates = updates?.ui;
  const instrumentsUpdate = uiUpdates?.instruments;
  const uiRest = uiUpdates ? (() => { const { instruments: _i, ...rest } = uiUpdates; return rest; })() : undefined;
  const merged: UserConfig = {
    ...current,
    ...updates,
    ui: { ...current.ui, ...uiRest },
  };
  if (instrumentsUpdate && typeof instrumentsUpdate === 'object') {
    merged.ui = merged.ui || {};
    merged.ui.instruments = { ...(merged.ui.instruments || {}) };
    for (const epic of Object.keys(instrumentsUpdate)) {
      const incoming = instrumentsUpdate[epic];
      if (incoming && typeof incoming === 'object') {
        merged.ui.instruments[epic] = { ...(merged.ui.instruments[epic] || {}), ...incoming };
      }
    }
  }
  if (updates.activeProfile !== undefined) {
    merged.activeProfile = updates.activeProfile;
  }
  const profileId = merged.activeProfile || 'demo';
  if (
    updates.igApiKey !== undefined ||
    updates.igUsername !== undefined ||
    updates.igPassword !== undefined ||
    updates.igBaseUrl !== undefined
  ) {
    merged.igProfiles = merged.igProfiles || { demo: {}, live: {} };
    const p = merged.igProfiles[profileId] || {};
    merged.igProfiles[profileId] = {
      ...p,
      ...(updates.igApiKey !== undefined && { igApiKey: updates.igApiKey }),
      ...(updates.igUsername !== undefined && { igUsername: updates.igUsername }),
      ...(updates.igPassword !== undefined && { igPassword: updates.igPassword }),
      ...(updates.igBaseUrl !== undefined && { igBaseUrl: updates.igBaseUrl }),
    };
  }
  persistBacktestFilesFromConfig(merged);
  saveConfig(merged);
  return merged;
}

/** Active profile credentials and base URL for IG API */
export function getActiveCredentials(): {
  igApiKey: string;
  igUsername: string;
  igPassword: string;
  igBaseUrl: string;
} | null {
  const cfg = loadConfig();
  const profileId = cfg.activeProfile || 'demo';
  const profile = cfg.igProfiles?.[profileId];
  const defaultBaseUrl = profileId === 'live' ? DEFAULT_BASE_URL_LIVE : DEFAULT_BASE_URL_DEMO;
  const igBaseUrl = (profile?.igBaseUrl || defaultBaseUrl).replace(/\/$/, '');
  if (!profile?.igApiKey || !profile?.igUsername || !profile?.igPassword) return null;
  return {
    igApiKey: profile.igApiKey.trim(),
    igUsername: profile.igUsername.trim(),
    igPassword: profile.igPassword.trim(),
    igBaseUrl,
  };
}

/** Config safe to send to client (excludes API key and password) */
export function getClientConfig(): Omit<UserConfig, 'igApiKey' | 'igPassword' | 'igProfiles'> & {
  credentialsConfigured: boolean;
  activeProfile: IgProfileId;
  igProfilesSafe: Record<IgProfileId, { igUsername?: string; igBaseUrl?: string; credentialsConfigured: boolean }>;
} {
  const cfg = loadConfig();
  const { igApiKey: _ak, igPassword: _pw, igProfiles, ...rest } = cfg;
  delete (rest as Record<string, unknown>).igBaseUrl;
  const activeProfile = cfg.activeProfile || 'demo';
  const profiles = igProfiles || { demo: {}, live: {} };
  const igProfilesSafe: Record<IgProfileId, { igUsername?: string; igBaseUrl?: string; credentialsConfigured: boolean }> = {
    demo: {
      igUsername: profiles.demo?.igUsername,
      igBaseUrl: profiles.demo?.igBaseUrl || DEFAULT_BASE_URL_DEMO,
      credentialsConfigured: !!(profiles.demo?.igApiKey && profiles.demo?.igUsername && profiles.demo?.igPassword),
    },
    live: {
      igUsername: profiles.live?.igUsername,
      igBaseUrl: profiles.live?.igBaseUrl || DEFAULT_BASE_URL_LIVE,
      credentialsConfigured: !!(profiles.live?.igApiKey && profiles.live?.igUsername && profiles.live?.igPassword),
    },
  };
  const creds = getActiveCredentials();
  return {
    ...rest,
    activeProfile,
    credentialsConfigured: !!creds,
    igProfilesSafe,
  };
}
