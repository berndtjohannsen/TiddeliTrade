/**
 * Rolling stream diagnostics for probe eligibility (TRADEABLE vs other) — activity log.
 */
import type { ProbeSampleFilterOpts } from './probeSamples';
import { isProbeEligibleSample } from './probeSamples';
import { londonDateKeyFromTimestamp } from './ig';
import { getDayStats } from './priceRecorder';

const DIAG_WINDOW_MS = 10 * 60 * 1000;
const DIAG_LOG_INTERVAL_MS = 15 * 60 * 1000;

export type StreamDiagRuntime = {
  diagTicks: Array<{ ts: number; eligible: boolean; stateLabel: string }>;
  lastStreamDiagLogMs: number;
  lastRecordingSummaryDayKey: string | null;
};

export function ensureStreamDiagFields(rt: StreamDiagRuntime): void {
  if (!rt.diagTicks) rt.diagTicks = [];
  if (rt.lastStreamDiagLogMs == null) rt.lastStreamDiagLogMs = 0;
  if (rt.lastRecordingSummaryDayKey == null) rt.lastRecordingSummaryDayKey = null;
}

export function resetStreamDiagAfterGap(rt: StreamDiagRuntime): void {
  rt.diagTicks = [];
}

type DiagTick = { marketState?: string | null };

function stateLabelFromTick(tick: DiagTick, filterOpts: ProbeSampleFilterOpts): string {
  const raw = tick.marketState != null ? String(tick.marketState).trim() : '';
  if (raw) return raw.toUpperCase();
  return isProbeEligibleSample({ ts: Date.now(), marketState: null }, filterOpts)
    ? 'SCHEDULE_OPEN'
    : 'SCHEDULE_CLOSED';
}

/** Record one ~1 Hz stream tick for rolling eligibility stats. */
export function recordStreamDiagTick(
  rt: StreamDiagRuntime,
  tick: DiagTick,
  filterOpts: ProbeSampleFilterOpts,
  now: number
): void {
  ensureStreamDiagFields(rt);
  const eligible = isProbeEligibleSample({ ts: now, marketState: tick.marketState }, filterOpts);
  const stateLabel = stateLabelFromTick(tick, filterOpts);
  rt.diagTicks.push({ ts: now, eligible, stateLabel });
  const minTs = now - DIAG_WINDOW_MS;
  while (rt.diagTicks.length > 0 && rt.diagTicks[0].ts < minTs) rt.diagTicks.shift();
}

function formatDiagCounts(rt: StreamDiagRuntime): string {
  const byState = new Map<string, number>();
  let total = 0;
  let eligible = 0;
  for (const row of rt.diagTicks) {
    total++;
    if (row.eligible) eligible++;
    byState.set(row.stateLabel, (byState.get(row.stateLabel) || 0) + 1);
  }
  if (total === 0) return 'Stream diag (10m): no ticks yet';
  const parts: string[] = [];
  const sorted = [...byState.entries()].sort((a, b) => b[1] - a[1]);
  for (const [label, n] of sorted.slice(0, 6)) {
    const pct = Math.round((n / total) * 100);
    parts.push(`${label} ${n} (${pct}%)`);
  }
  const eligPct = Math.round((eligible / total) * 100);
  return `Stream diag (10m): ${total} ticks · eligible ${eligible} (${eligPct}%) · ${parts.join(' · ')}`;
}

/** Throttled eligibility line for app.log (whole week without daily copy). */
export function maybeLogStreamDiagnostics(
  log: (msg: string) => void,
  rt: StreamDiagRuntime,
  now: number,
  force: boolean
): void {
  ensureStreamDiagFields(rt);
  if (!force && now - rt.lastStreamDiagLogMs < DIAG_LOG_INTERVAL_MS) return;
  if (rt.diagTicks.length < 30 && !force) return;
  rt.lastStreamDiagLogMs = now;
  log(formatDiagCounts(rt));
}

/** One line per London day with prior day's recording row from SQLite. */
export function maybeLogRecordingDaySummary(
  log: (msg: string) => void,
  rt: StreamDiagRuntime,
  epic: string,
  now: number
): void {
  ensureStreamDiagFields(rt);
  const day = londonDateKeyFromTimestamp(now);
  if (rt.lastRecordingSummaryDayKey === day) return;
  const prev = rt.lastRecordingSummaryDayKey;
  rt.lastRecordingSummaryDayKey = day;
  if (!prev || !epic) return;
  try {
    const row = getDayStats(epic).find((d) => d.day === prev);
    if (row) {
      log(
        `Recording summary ${prev}: ${row.count.toLocaleString()} samples · span coverage ~${Math.round(row.coveragePct)}% (Research has dealing-hours detail)`
      );
    }
  } catch {
    /* ignore */
  }
}

export function formatProbeCoverageForWire(
  rows: Array<{
    probe: 'short' | 'medium' | 'long';
    count: number;
    expectedCount: number;
    coveragePct: number | null;
    lowCoverage: boolean;
  }>
): Record<string, { count: number; expectedCount: number; coveragePct: number | null; lowCoverage: boolean }> {
  const out: Record<string, { count: number; expectedCount: number; coveragePct: number | null; lowCoverage: boolean }> =
    {};
  for (const row of rows) {
    out[row.probe] = {
      count: row.count,
      expectedCount: row.expectedCount,
      coveragePct: row.coveragePct,
      lowCoverage: row.lowCoverage,
    };
  }
  return out;
}

export function formatProbeCoverageLogLine(
  rows: Array<{ probe: string; label: string; coveragePct: number | null; count: number; expectedCount: number }>
): string {
  return rows
    .map((r) => {
      const pct = r.coveragePct != null ? `${r.coveragePct}%` : '—';
      return `${r.label[0]}/${r.probe[0].toUpperCase()} ${pct} (${r.count}/${r.expectedCount})`;
    })
    .join(' · ');
}