/**
 * Shared mutable state used across modules.
 */
export const state = {
  accountCurrency: '',
  currentBid: null,
  currentOffer: null,
  currentSpread: null,
  currentUpdateTime: null,
  /** Trend for Now: up/down/flat based on current vs previous mid price */
  currentTrend: null,
  _prevBid: null,
  _prevOffer: null,
  currentMinDealSize: null,
  currentDealCurrency: '',
  currentContractSize: 1,
  currentLotSize: null,
  currentMarginFactor: null,
  currentValueOfOnePip: null,
  currentScalingFactor: null,
  currentExchangeRateToAccount: null,
  currentPositions: [],
  currentWorkingOrders: [],
  recentlyClosedDealIds: {},
  recentlyDeletedDealIds: {},
  savedWatchlistId: '',
  savedEpic: '',
  /** From marketDetails: true if market trades 24/7 (crypto). Probes include all samples when true. */
  is24_7Market: false,
  /** From marketDetails: IG dealing week (Sun=0 … Sat=6, Europe/London minutes). Used for probe filter when not 24/7. */
  dealingWeekLondon: null,
  /** From marketDetails: 'ig' | 'default' — how dealingWeekLondon was resolved. */
  dealingScheduleSource: null,
  /** From marketDetails: today/next market close time (ISO string). Used for engine auto-stop. */
  defaultCloseAt: null,
  /** From marketDetails: IANA zone for this instrument's HH:MM fields (market clock, not PC local). */
  marketScheduleTimezone: 'Europe/London',
  marketScheduleTimezoneSource: null,
  marketScheduleTimezoneReason: null,
  /** When true, instrument settings keep tradingRulesScheduleTimezone — do not replace from marketDetails. */
  rulesScheduleTimezoneSavedOnInstrument: false,
  /** From marketDetails: IG client sentiment { longPct, shortPct } or null. */
  clientSentiment: null,
  /** Buy (offer) price at market/day start. From IG API daily open. */
  dayStartBuy: null,
  /** Active IG profile: 'demo' or 'live'. From account response or config. */
  activeProfile: 'demo',
  /** App/engine status: 'ready' | 'connecting' | 'connected' | 'running' | 'stopped'. */
  engineStatus: 'ready',
  /** Trading rules engine: true when rules can place deals. Used to block epic/watchlist change. */
  rulesEngineRunning: false,
  /** Deal placement in progress (waiting for confirmation). Blocks rules engine from re-triggering. */
  dealInProgress: false,
  /** Set just before emit: 'rules' | 'manual' — cleared when deal_placed/deal_error runs. */
  pendingDealPlacementSource: null,
  /** Last accepted deal metadata for rules UI (e.g. track rules-originated deal ids). Cleared by tradingRules on deal_placed. */
  dealJustPlaced: null,
  /** Server dynamic SL status per open deal (dealId, highestLockApplied, lastMessage, …). */
  dynamicStopLossStatus: [],
  /**
   * Rules engine: IG accepted a deal but `currentPositions` may not include it yet — treat as "has position"
   * for this epic until the positions list catches up (avoids double-submit). Cleared when epic appears or timeout.
   */
  pendingRulesPositionEpic: null,
  pendingRulesPositionSinceMs: null,
  /** Rules engine armed a deal (confirm open or submit in flight) — blocks another rules fire. */
  rulesDealPending: false,
  rulesDealPendingSinceMs: null,
  /** dealId → true for positions opened by the rules engine (until closed). */
  rulesPlacedDealIds: Object.create(null),
  /** Rules forced-close HH:MM (UK / schedule timezone) from Trade tab — used by position panel when per-deal schedule not yet synced. */
  rulesForcedCloseTime: '',
  /** dealId → { iso: string, source?: string } from server scheduled_closes. */
  scheduledCloseByDealId: Object.create(null),
  /** Server probe stats (rules panel + probes panel while stream/rules active). */
  serverProbeSnapshot: null,
  /** Server probe coverage % (rules engine buffer; used in Overview when rules run). */
  serverProbeCoverage: null,
  /** Live chart markers from transaction log (open/close). */
  liveChartTradeMarkers: [],
  /** Server is writing price samples for Research (see recording_status). */
  recordingActive: false,
  recordingEpic: '',
  recordingSessionSamples: null,
  recordingTotalCount: null,
  /** From recording_schedule_status — auto schedule, not manual button alone. */
  recordingSchedule: {
    enabled: false,
    inWindow: false,
    note: null,
    mode: null
  }
};
