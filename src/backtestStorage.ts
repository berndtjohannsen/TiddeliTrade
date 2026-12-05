/**
 * Strategy profiles (Trade) vs attached test runs (Research).
 * Migrates legacy bundled backtestProfiles on config load.
 */
import type {
  BacktestProfile,
  BacktestProfileAnalyseOptions,
  BacktestProfileSavedReport,
  BacktestTestRun,
  InstrumentSettings,
  StrategyProfile,
} from './config';

function newRunId(): string {
  return 'br-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

function looksLikeRunStatsName(name: string): boolean {
  const t = (name || '').trim();
  if (!t) return false;
  if (/^d:\d/i.test(t)) return true;
  if (/^\d{4}-\d{2}-\d{2}/.test(t)) return true;
  if (/\bw\/l:/i.test(t)) return true;
  return false;
}

function inferProfileName(legacy: BacktestProfile, index: number): string {
  const n = (legacy.name || '').trim();
  if (n && !looksLikeRunStatsName(n) && !/ copy$/i.test(n)) return n;
  return `Profile ${index + 1}`;
}

function runLabelFromLegacy(profileName: string, legacy: BacktestProfile): string {
  if (legacy.lastRunLabel && String(legacy.lastRunLabel).trim()) {
    const lab = String(legacy.lastRunLabel).trim();
    if (lab.indexOf(profileName) === 0) return lab;
    return `${profileName} · ${lab}`;
  }
  if (legacy.name && looksLikeRunStatsName(legacy.name)) {
    return `${profileName} · ${legacy.name}`;
  }
  return profileName;
}

function strategyFromLegacy(legacy: BacktestProfile, displayName: string): StrategyProfile {
  return {
    id: legacy.id,
    name: displayName,
    savedAt: legacy.savedAt,
    strategy: legacy.strategy,
    engineControls: legacy.engineControls,
    backtestMarketSnapshot: legacy.backtestMarketSnapshot,
  };
}

function runFromLegacy(profileId: string, profileName: string, legacy: BacktestProfile): BacktestTestRun | null {
  if (!legacy.savedReport) return null;
  return {
    id: newRunId(),
    profileId,
    name: runLabelFromLegacy(profileName, legacy),
    savedAt: legacy.savedReport.runAt || legacy.savedAt || Date.now(),
    analyseOptions: legacy.analyseOptions || {
      intradayOnly: false,
      backtestRuleSets: ['BUY', 'SELL'],
    },
    savedReport: legacy.savedReport,
    lastResult: legacy.lastResult,
  };
}

export function migrateInstrumentBacktestStorage(inst: InstrumentSettings): boolean {
  let changed = false;
  if (inst.strategyProfiles && inst.strategyProfiles.length > 0) {
    if (inst.backtestProfiles && inst.backtestProfiles.length > 0) {
      delete (inst as Record<string, unknown>).backtestProfiles;
      changed = true;
    }
    return changed;
  }
  const legacy = inst.backtestProfiles;
  if (!legacy || legacy.length === 0) return false;

  const profiles: StrategyProfile[] = [];
  const runs: BacktestTestRun[] = [];

  for (let i = 0; i < legacy.length; i++) {
    const row = legacy[i];
    if (!row || !row.id || !row.strategy) continue;
    const displayName = inferProfileName(row, i);
    const profile: StrategyProfile = strategyFromLegacy(row, displayName);
    profiles.push(profile);
    const run = runFromLegacy(profile.id, displayName, row);
    if (run) runs.push(run);
  }

  inst.strategyProfiles = profiles;
  inst.backtestRuns = runs;
  delete (inst as Record<string, unknown>).backtestProfiles;
  changed = true;
  return changed;
}

/** Stable key for matching same day set on a profile. */
export function daySetKeyFromRun(run: Pick<BacktestTestRun, 'analyseOptions' | 'savedReport'>): string {
  const keys =
    (run.savedReport?.analysedDayKeys && run.savedReport.analysedDayKeys.length > 0
      ? run.savedReport.analysedDayKeys
      : run.analyseOptions?.selectedDays) || [];
  if (keys.length) return keys.slice().sort().join('|');
  const from = run.analyseOptions?.fromDate || '';
  const to = run.analyseOptions?.toDate || '';
  if (from || to) return `range:${from}|${to}`;
  return '';
}

export function daySetKeyFromPayload(
  analyseOptions: BacktestProfileAnalyseOptions | undefined,
  savedReport: BacktestProfileSavedReport | undefined,
  analysedDayKeys?: string[]
): string {
  if (analyseOptions?.selectionKind === 'week' && analyseOptions.weekKeys?.length) {
    return `week:${[...analyseOptions.weekKeys].sort().join('|')}`;
  }
  const keys =
    (analysedDayKeys && analysedDayKeys.length > 0
      ? analysedDayKeys
      : savedReport?.analysedDayKeys && savedReport.analysedDayKeys.length > 0
        ? savedReport.analysedDayKeys
        : analyseOptions?.selectedDays) || [];
  if (keys.length) return keys.slice().sort().join('|');
  const from = analyseOptions?.fromDate || '';
  const to = analyseOptions?.toDate || '';
  if (from || to) return `range:${from}|${to}`;
  return '';
}