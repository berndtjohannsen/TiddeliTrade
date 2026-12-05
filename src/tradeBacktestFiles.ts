/**
 * Trade profiles and test runs persisted outside config.json (per epic).
 */
import fs from 'fs';
import path from 'path';
import type { BacktestTestRun, StrategyProfile, UserConfig } from './config';
import { migrateInstrumentBacktestStorage } from './backtestStorage';

const DATA_DIR = path.join(process.cwd(), 'data');
export const TRADE_PROFILES_PATH = path.join(DATA_DIR, 'trade-profiles.json');
export const BACKTEST_RUNS_PATH = path.join(DATA_DIR, 'backtest-runs.json');

const FILE_FORMAT_VERSION = 1;

interface TradeProfilesFile {
  formatVersion: number;
  byEpic: Record<string, StrategyProfile[]>;
}

interface BacktestRunsFile {
  formatVersion: number;
  byEpic: Record<string, BacktestTestRun[]>;
}

function ensureDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function emptyProfilesFile(): TradeProfilesFile {
  return { formatVersion: FILE_FORMAT_VERSION, byEpic: {} };
}

function emptyRunsFile(): BacktestRunsFile {
  return { formatVersion: FILE_FORMAT_VERSION, byEpic: {} };
}

function readJsonFile<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<T>;
    if (!parsed || typeof parsed !== 'object') return fallback;
    return { ...fallback, ...parsed } as T;
  } catch {
    return fallback;
  }
}

function writeJsonFile(filePath: string, data: unknown): void {
  ensureDataDir();
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
}

export function loadTradeProfilesFile(): TradeProfilesFile {
  const f = readJsonFile(TRADE_PROFILES_PATH, emptyProfilesFile());
  if (!f.byEpic || typeof f.byEpic !== 'object') f.byEpic = {};
  f.formatVersion = FILE_FORMAT_VERSION;
  return f;
}

export function loadBacktestRunsFile(): BacktestRunsFile {
  const f = readJsonFile(BACKTEST_RUNS_PATH, emptyRunsFile());
  if (!f.byEpic || typeof f.byEpic !== 'object') f.byEpic = {};
  f.formatVersion = FILE_FORMAT_VERSION;
  return f;
}

function writeTradeProfilesFile(data: TradeProfilesFile): void {
  writeJsonFile(TRADE_PROFILES_PATH, data);
}

function writeBacktestRunsFile(data: BacktestRunsFile): void {
  writeJsonFile(BACKTEST_RUNS_PATH, data);
}

/** Remove bundled / sidecar payloads before writing config.json. */
export function stripBacktestPayloadFromInstruments(cfg: UserConfig): void {
  const instruments = cfg.ui?.instruments;
  if (!instruments) return;
  for (const epic of Object.keys(instruments)) {
    const row = instruments[epic];
    if (!row) continue;
    delete (row as Record<string, unknown>).strategyProfiles;
    delete (row as Record<string, unknown>).backtestRuns;
    delete (row as Record<string, unknown>).backtestProfiles;
  }
}

/** Write current in-memory instrument rows to data/*.json. */
export function persistBacktestFilesFromConfig(cfg: UserConfig): void {
  const instruments = cfg.ui?.instruments || {};
  const profilesFile = loadTradeProfilesFile();
  const runsFile = loadBacktestRunsFile();
  for (const epic of Object.keys(instruments)) {
    const row = instruments[epic];
    if (!row) continue;
    if (Array.isArray(row.strategyProfiles)) {
      profilesFile.byEpic[epic] = row.strategyProfiles;
    }
    if (Array.isArray(row.backtestRuns)) {
      runsFile.byEpic[epic] = row.backtestRuns;
    }
  }
  writeTradeProfilesFile(profilesFile);
  writeBacktestRunsFile(runsFile);
}

function ensureInstrumentRow(cfg: UserConfig, epic: string): void {
  cfg.ui = cfg.ui || {};
  cfg.ui.instruments = cfg.ui.instruments || {};
  if (!cfg.ui.instruments[epic]) {
    cfg.ui.instruments[epic] = {};
  }
}

function hasEmbeddedBacktest(row: Record<string, unknown>): boolean {
  const p = row.strategyProfiles;
  const r = row.backtestRuns;
  const legacy = row.backtestProfiles;
  if (Array.isArray(legacy) && legacy.length > 0) return true;
  if (Array.isArray(p) && p.length > 0) return true;
  if (Array.isArray(r) && r.length > 0) return true;
  return false;
}

/**
 * Load profiles/runs from data/*.json into cfg; migrate any embed still in config.json into files.
 * @returns true if sidecar files were written (migration or first split).
 */
export function hydrateConfigBacktestStorage(cfg: UserConfig): boolean {
  const profilesFile = loadTradeProfilesFile();
  const runsFile = loadBacktestRunsFile();
  let diskWrite = false;
  const instruments = cfg.ui?.instruments || {};
  for (const epic of Object.keys(instruments)) {
    const row = instruments[epic];
    if (!row) continue;
    const rowRec = row as Record<string, unknown>;
    if (migrateInstrumentBacktestStorage(row)) {
      diskWrite = true;
    }
    if (hasEmbeddedBacktest(rowRec)) {
      profilesFile.byEpic[epic] = Array.isArray(row.strategyProfiles)
        ? row.strategyProfiles.slice()
        : [];
      runsFile.byEpic[epic] = Array.isArray(row.backtestRuns) ? row.backtestRuns.slice() : [];
      delete rowRec.strategyProfiles;
      delete rowRec.backtestRuns;
      delete rowRec.backtestProfiles;
      diskWrite = true;
    }
    row.strategyProfiles = profilesFile.byEpic[epic] ? profilesFile.byEpic[epic].slice() : [];
    row.backtestRuns = runsFile.byEpic[epic] ? runsFile.byEpic[epic].slice() : [];
  }

  if (diskWrite) {
    writeTradeProfilesFile(profilesFile);
    writeBacktestRunsFile(runsFile);
  }
  return diskWrite;
}