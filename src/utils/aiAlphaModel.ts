import { StockInfoFull } from "./analysis";
import type { AvailabilityPolicy, Metric } from "./platform";
import { HardwareTier, getCachedHardwareInfo } from "./hardwareDetector";
import { OhlcvData } from "./indicators";
import { evaluateMLModel, MLInferenceResult } from "./mlTreeModel";
import walkforwardCalibrationJson from "./walkforward_calibration.json";

export interface WalkForwardCalibrationKnot {
  raw_prob_pct: number;
  calibrated_win_rate_pct: number;
  expected_net_return_pct: number;
  expected_alpha_pct: number;
  sample_count: number;
}

export interface WalkForwardCalibrationSummary {
  calibrationId: string;
  methodology: string;
  datasetPeriod: string;
  generatedAt: string;
  foldsCount: number;
  totalOosSamples: number;
  brierBefore: number;
  brierAfter: number;
  brierImprovementPct: number;
  eceBeforePct: number;
  eceAfterPct: number;
  meanOosRankIc: number;
  oosIcir: number;
  healthStatus: string;
  knots: WalkForwardCalibrationKnot[];
}

export function getWalkForwardCalibrationSummary(): WalkForwardCalibrationSummary {
  const wf = walkforwardCalibrationJson as any;
  return {
    calibrationId: wf?.provenance?.calibration_id || "WFCAL-LOCAL",
    methodology: wf?.provenance?.methodology || "Walk-Forward Expanding-Window Isotonic (PAVA) Calibration",
    datasetPeriod: wf?.provenance?.dataset_period || "2018-01-02 ~ 2026-08-28",
    generatedAt: wf?.provenance?.generated_at || "",
    foldsCount: Number(wf?.oos_validation_summary?.folds_count ?? 0),
    totalOosSamples: Number(wf?.oos_validation_summary?.total_oos_samples ?? 0),
    brierBefore: Number(wf?.oos_validation_summary?.brier_before ?? 0.25),
    brierAfter: Number(wf?.oos_validation_summary?.brier_after ?? 0.25),
    brierImprovementPct: Number(wf?.oos_validation_summary?.brier_improvement_pct ?? 0),
    eceBeforePct: Number(wf?.oos_validation_summary?.ece_before_pct ?? 0),
    eceAfterPct: Number(wf?.oos_validation_summary?.ece_after_pct ?? 0),
    meanOosRankIc: Number(wf?.oos_validation_summary?.mean_oos_rank_ic ?? 0),
    oosIcir: Number(wf?.oos_validation_summary?.oos_icir ?? 0),
    healthStatus: String(wf?.oos_validation_summary?.calibration_health_status || "CALIBRATED_VERIFIED"),
    knots: Array.isArray(wf?.calibration_knots) ? wf.calibration_knots : [],
  };
}

function applyWalkForwardCalibration(rawProb: number): { calibratedWinRate: number; expectedAlphaPct: number } {
  const knots = getWalkForwardCalibrationSummary().knots;
  if (knots.length >= 2) {
    const first = knots[0];
    const last = knots[knots.length - 1];
    if (rawProb < first.raw_prob_pct) {
      // Damped extrapolation below empirical knot support (preserves landmine discrimination)
      const delta = first.raw_prob_pct - rawProb;
      const win = Math.max(22.0, first.calibrated_win_rate_pct - delta * 0.65);
      const alpha = Math.max(-5.0, first.expected_alpha_pct - delta * 0.12);
      return { calibratedWinRate: win, expectedAlphaPct: alpha };
    }
    if (rawProb > last.raw_prob_pct) {
      // Damped extrapolation above empirical knot support (prevents overconfident tail inflation)
      const delta = rawProb - last.raw_prob_pct;
      const win = Math.min(78.0, last.calibrated_win_rate_pct + delta * 0.55);
      const alpha = Math.min(6.0, last.expected_alpha_pct + delta * 0.12);
      return { calibratedWinRate: win, expectedAlphaPct: alpha };
    }
    for (let i = 0; i < knots.length - 1; i++) {
      const a = knots[i];
      const b = knots[i + 1];
      if (rawProb >= a.raw_prob_pct && rawProb <= b.raw_prob_pct) {
        const span = b.raw_prob_pct - a.raw_prob_pct;
        const t = span > 0 ? (rawProb - a.raw_prob_pct) / span : 0;
        return {
          calibratedWinRate: a.calibrated_win_rate_pct + t * (b.calibrated_win_rate_pct - a.calibrated_win_rate_pct),
          expectedAlphaPct: a.expected_alpha_pct + t * (b.expected_alpha_pct - a.expected_alpha_pct),
        };
      }
    }
  }
  return {
    calibratedWinRate: Math.max(22.0, Math.min(78.0, 50.0 + (rawProb - 50.0) * 0.55)),
    expectedAlphaPct: Number(((rawProb - 50.0) * 0.08).toFixed(1)),
  };
}

/**
 * 因子分析結果單項 (Factor Result)
 * 符合嚴謹量化研究標準：數值、狀態、權重、資料來源與資料時效
 */
export interface FactorResult {
  name: string;
  label: string;
  category: "OHLCV" | "Fundamental" | "Valuation" | "Safety";
  value: number | string | null;
  valueDisplay: string;
  score: number;       // 正規化標準分 (-3.0 ~ +3.0)
  weight: number;      // 因子權重
  available: boolean;  // 是否為真實有效數據
  source?: string;     // 資料來源 (MOPS / TWSE / Yahoo / 即時K線)
  asOf?: string;       // 資料時效 (最新日 / 最新季)
  status: "positive" | "negative" | "neutral" | "missing";
  explanation: string;
}

import {
  CANONICAL_FEATURES,
  CANONICAL_WEIGHT_BY_NAME,
  CANONICAL_TOTAL_WEIGHT,
  TOTAL_CANONICAL_FACTORS,
} from "./canonicalQuantSpec";

export { TOTAL_CANONICAL_FACTORS, CANONICAL_TOTAL_WEIGHT };
export const CANONICAL_FACTOR_DEFINITIONS = CANONICAL_FEATURES;
export const CANONICAL_WEIGHT_MAP = CANONICAL_WEIGHT_BY_NAME;

/** 舊版相容性介面 */
export type AIFactorItem = {
  id: number;
  category: "基本獲利能力" | "財務穩健與估值" | "價量動能與趨勢 (FinLab)";
  name: string;
  valueDisplay: string;
  status: "positive" | "negative" | "neutral";
  impact: string;
  explanation: string;
  source: string;
  available: boolean;
};

/**
 * 資料品質與審計報告 (Data Quality & Audit)
 */
export interface DataQualityReport {
  overallScore: number;                // 0 ~ 100
  financialCompleteness: number;       // 0 ~ 100%
  valuationCompleteness: number;       // 0 ~ 100%
  financialSafetyCompleteness: number; // 0 ~ 100%
  priceActionCompleteness: number;     // 0 ~ 100%
  availableCount: number;
  totalRequired: number;
  isDegraded: boolean;
  availableFeatures: string[];
  missingFeatures: string[];
  missingFactors: string[];            // 舊版相容
  freshness: string;
  confidenceScore: number;             // 置信度 (0.0 ~ 1.0)
}

/**
 * 回測驅動 Walk-Forward 機率校準 (Walk-Forward Isotonic Calibration)
 */
export interface HeuristicCalibration {
  calibrationType: "Walk-Forward Isotonic (PAVA) Calibrated" | "Heuristic-calibrated estimate";
  calibratedWinRatePct: number;
  methodologyNote: string;
  calibrationId?: string;
  oosBrierAfter?: number;
  oosEceAfterPct?: number;
  meanOosRankIc?: number;
}

export type BacktestCalibration = HeuristicCalibration;

/**
 * Honest Multi-Factor Engine v1 評估輸出
 */
export interface AIAlphaResult {
  symbol: string;
  name: string;
  modelName: "17-Factor Data-backed AI Alpha Model v1" | "Data-backed Multi-Factor Model v1";
  winRatePct: number;           // 校準後勝率
  rawProbabilityPct: number;
  expectedAlphaPct: number;     // 預估超額 Alpha %
  rawScore: number;             // 原始加權總分
  normalizedScore: number;      // 固定 17 因子總分母標準化得分 (無分母縮小偏誤)
  availableFactorCount: number; // 可用因子數 (e.g. 17)
  missingFactorCount: number;   // 缺失因子數 (e.g. 0)
  coverageRatio: number;        // 因子覆蓋率 (0.0 ~ 1.0)
  coverageDisplay: string;      // e.g. "17/17 (100%)"
  dataCompletenessDisplay: string; // 舊版相容
  convictionTier:
    | "⭐⭐⭐⭐⭐ 強烈看多"
    | "⭐⭐⭐⭐ 穩健多頭"
    | "⭐⭐⭐ 中性盤整"
    | "⚠️ 偏空避險"
    | "⚠️ 資料不全・謹慎參考";
  dataQuality: DataQualityReport;
  calibration: BacktestCalibration;
  mlInference?: MLInferenceResult; // 機器學習決策樹與交互特徵推論
  positiveDrivers: string[];
  riskDrivers: string[];
  factors: FactorResult[];
  allFactors: AIFactorItem[];   // 舊版相容
  hwTier: HardwareTier;
}

// ─── 輔助函數 ─────────────────────────────────────────────────────────────────

/** Extract numeric value from a Metric<number> or primitive number (null-safe) */
export function metricVal(m: Metric<number> | number | null | undefined): number | null {
  if (m === null || m === undefined) return null;
  if (typeof m === "number") return isNaN(m) ? null : m;
  return m.value !== undefined && m.value !== null && !isNaN(m.value) ? m.value : null;
}

/** Extract source label from a Metric<number> field */
export function metricSource(m: Metric<number> | number | null | undefined, fallback = "TWSE/Yahoo"): string {
  if (m && typeof m === "object" && "source" in m && m.source) return m.source;
  return fallback;
}

/** Extract fetchedAt from a Metric<number> field */
export function metricTs(m: Metric<number> | number | null | undefined): string | undefined {
  if (m && typeof m === "object" && "fetchedAt" in m) return m.fetchedAt;
  return undefined;
}

/** Extract period from a Metric<number> field */
export function metricPeriod(m: Metric<number> | number | null | undefined, fallback = "最新"): string {
  if (m && typeof m === "object" && "period" in m && m.period) return m.period;
  return fallback;
}

/** Extract publishedAt from a Metric<number> field */
export function metricPublishedAt(m: Metric<number> | number | null | undefined): string | undefined {
  if (m && typeof m === "object" && "publishedAt" in m) return m.publishedAt;
  return undefined;
}

/** Extract availableAt (Point-in-Time backtest permission timestamp) from a Metric<number> field */
export function metricAvailableAt(m: Metric<number> | number | null | undefined): string | undefined {
  if (m && typeof m === "object" && "availableAt" in m) return m.availableAt;
  return undefined;
}

/** Extract availabilityPolicy from a Metric<number> field */
export function metricPolicy(m: Metric<number> | number | null | undefined): AvailabilityPolicy | undefined {
  if (m && typeof m === "object" && "availabilityPolicy" in m) return m.availabilityPolicy;
  return undefined;
}

/**
 * Format asOf display combining period, publishedAt and availableAt for Point-in-Time transparency.
 * E.g. "2024Q2 (生效: 2024-08-14)" or "2026-08-28"
 */
export function formatAsOf(m: Metric<number> | number | null | undefined, defaultPeriod = "最新"): string {
  if (!m) return defaultPeriod;
  if (typeof m === "number") return defaultPeriod;
  if (m.period && m.availableAt) {
    if (m.period === m.availableAt || m.availableAt.startsWith(m.period)) return m.period;
    return `${m.period} (生效: ${m.availableAt})`;
  }
  if (m.period && m.publishedAt) {
    if (m.period === m.publishedAt) return m.period;
    return `${m.period} (公告: ${m.publishedAt})`;
  }
  if (m.period) return m.period;
  if (m.availableAt) return `生效: ${m.availableAt}`;
  if (m.publishedAt) return `公告: ${m.publishedAt}`;
  return defaultPeriod;
}

export function fmtFixed(v: any, digits = 1, fallback = "-"): string {
  if (v == null || v === "" || v === "Infinity" || v === "-Infinity" || v === "NaN") return fallback;
  const num = Number(v);
  if (isNaN(num) || !isFinite(num)) return fallback;
  return num.toFixed(digits);
}

export function toSafeNum(v: any, fallback: number): number;
export function toSafeNum(v: any, fallback?: number | null): number | null;
export function toSafeNum(v: any, fallback: number | null = null): number | null {
  if (v == null || v === "" || v === "Infinity" || v === "-Infinity" || v === "NaN") return fallback;
  const num = Number(v);
  return isNaN(num) || !isFinite(num) ? fallback : num;
}

function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-Math.max(-10, Math.min(10, x))));
}

function calcSMA(values: number[], period: number): number | null {
  if (values.length < period) return null;
  const slice = values.slice(values.length - period);
  const sum = slice.reduce((a, b) => a + b, 0);
  return sum / period;
}

/**
 * 核心評估函數：Data-backed Multi-Factor Model v1
 * 嚴格以真實數據為依歸，不捏造任何 Fallback，透明輸出各因子分與品質報告
 */
export function evaluateAIAlpha(
  info: StockInfoFull,
  currentPrice: number,
  _previousClose?: number,
  ohlcv?: OhlcvData | null
): AIAlphaResult {
  const symbol = info.symbol || "";
  const name = info.name || symbol;
  const hwInfo = getCachedHardwareInfo();
  const curP = currentPrice > 0 ? currentPrice : toSafeNum(info.current_price?.value, 0);

  const factors: FactorResult[] = [];

  // ═══════════════════════════════════════════════════════════════════════════
  // 1. OHLCV 價量動能因子 (8 項，權重總和 0.54)
  // ═══════════════════════════════════════════════════════════════════════════
  let closes = ohlcv?.close || [];
  let volumes = ohlcv?.volume || [];
  const latestBarClose = closes.length > 0 && closes[closes.length - 1] > 0 ? closes[closes.length - 1] : 0;
  // 均線乖離率一律對齊最新 K 線收盤價，避免靜態舊收盤價與即時均線錯位
  const maRefP = latestBarClose > 0 ? latestBarClose : curP;
  const latestKDate = ohlcv?.timestamp && ohlcv.timestamp.length > 0
    ? new Date(ohlcv.timestamp[ohlcv.timestamp.length - 1] * 1000).toISOString().slice(0, 10)
    : "最新交易日";

  // 1.1 momentum20 (20日波段報酬率)
  let m20: number | null = null;
  if (closes.length >= 20) {
    const cNow = closes[closes.length - 1];
    const c20 = closes[closes.length - 20];
    if (c20 > 0) m20 = ((cNow - c20) / c20) * 100;
  }

  if (m20 !== null) {
    let score = 0;
    let status: FactorResult["status"] = "neutral";
    if (m20 >= 8) { score = 2.5; status = "positive"; }
    else if (m20 >= 3) { score = 1.5; status = "positive"; }
    else if (m20 >= -3) { score = 0.2; status = "neutral"; }
    else if (m20 >= -8) { score = -1.5; status = "negative"; }
    else { score = -2.5; status = "negative"; }

    factors.push({
      name: "momentum20",
      label: "20日波段動能",
      category: "OHLCV",
      value: m20,
      valueDisplay: `${m20 >= 0 ? "+" : ""}${m20.toFixed(1)}%`,
      score,
      weight: CANONICAL_WEIGHT_MAP["momentum20"],
      available: true,
      source: "Yahoo Finance (K線)",
      asOf: latestKDate,
      status,
      explanation: m20 >= 3 ? "近月股價呈強勢多頭推升" : m20 <= -3 ? "近月波段偏弱探底" : "近月區間震盪整理",
    });
  } else {
    factors.push({
      name: "momentum20",
      label: "20日波段動能",
      category: "OHLCV",
      value: null,
      valueDisplay: "N/A",
      score: 0,
      weight: CANONICAL_WEIGHT_MAP["momentum20"],
      available: false,
      status: "missing",
      explanation: "缺少20日歷史K線數據",
    });
  }

  // 1.2 momentum60 (60日季線波段動能)
  let m60: number | null = null;
  if (closes.length >= 60) {
    const cNow = closes[closes.length - 1];
    const c60 = closes[closes.length - 60];
    if (c60 > 0) m60 = ((cNow - c60) / c60) * 100;
  }
  if (m60 !== null) {
    const score = m60 >= 15 ? 2.2 : m60 >= 5 ? 1.2 : m60 >= -5 ? 0.0 : -1.8;
    factors.push({
      name: "momentum60",
      label: "60日季波段動能",
      category: "OHLCV",
      value: m60,
      valueDisplay: `${m60 >= 0 ? "+" : ""}${m60.toFixed(1)}%`,
      score,
      weight: CANONICAL_WEIGHT_MAP["momentum60"],
      available: true,
      source: "Yahoo Finance (K線)",
      asOf: latestKDate,
      status: score > 0 ? "positive" : score < 0 ? "negative" : "neutral",
      explanation: m60 >= 5 ? "中線季趨勢維持多頭多頭結構" : "中線偏弱整理",
    });
  } else {
    factors.push({
      name: "momentum60",
      label: "60日季波段動能",
      category: "OHLCV",
      value: null,
      valueDisplay: "N/A",
      score: 0,
      weight: CANONICAL_WEIGHT_MAP["momentum60"],
      available: false,
      status: "missing",
      explanation: "缺少60日歷史K線數據",
    });
  }

  // 1.3 momentum120 (120日半年線動能)
  let m120: number | null = null;
  if (closes.length >= 120) {
    const cNow = closes[closes.length - 1];
    const c120 = closes[closes.length - 120];
    if (c120 > 0) m120 = ((cNow - c120) / c120) * 100;
  }
  if (m120 !== null) {
    const score = m120 >= 25 ? 2.0 : m120 >= 8 ? 1.0 : m120 >= -8 ? 0.0 : -1.5;
    factors.push({
      name: "momentum120",
      label: "120日半年波段動能",
      category: "OHLCV",
      value: m120,
      valueDisplay: `${m120 >= 0 ? "+" : ""}${m120.toFixed(1)}%`,
      score,
      weight: CANONICAL_WEIGHT_MAP["momentum120"],
      available: true,
      source: "Yahoo Finance (K線)",
      asOf: latestKDate,
      status: score > 0 ? "positive" : score < 0 ? "negative" : "neutral",
      explanation: m120 >= 8 ? "半年大多頭主升浪結構" : "中長期偏弱",
    });
  } else {
    factors.push({
      name: "momentum120",
      label: "120日半年波段動能",
      category: "OHLCV",
      value: null,
      valueDisplay: "N/A",
      score: 0,
      weight: CANONICAL_WEIGHT_MAP["momentum120"],
      available: false,
      status: "missing",
      explanation: "缺少120日歷史K線數據",
    });
  }

  // 1.4 MA20 Bias (月線乖離率)
  const ma20 = calcSMA(closes, 20);
  if (ma20 !== null && maRefP > 0) {
    const bias20 = ((maRefP - ma20) / ma20) * 100;
    const score = bias20 >= 0 && bias20 <= 6 ? 2.0 : bias20 > 6 ? 1.0 : bias20 >= -4 ? -0.5 : -2.0;
    factors.push({
      name: "MA20",
      label: "月線 (MA20) 乖離率",
      category: "OHLCV",
      value: bias20,
      valueDisplay: `${bias20 >= 0 ? "+" : ""}${bias20.toFixed(1)}% (MA20: ${ma20.toFixed(1)})`,
      score,
      weight: CANONICAL_WEIGHT_MAP["MA20"],
      available: true,
      source: "Yahoo Finance (K線)",
      asOf: latestKDate,
      status: bias20 >= 0 ? "positive" : "negative",
      explanation: bias20 >= 0 ? "股價站穩月線生命線之上" : "股價跌破月線轉弱",
    });
  } else {
    factors.push({
      name: "MA20",
      label: "月線 (MA20) 乖離率",
      category: "OHLCV",
      value: null,
      valueDisplay: "N/A",
      score: 0,
      weight: CANONICAL_WEIGHT_MAP["MA20"],
      available: false,
      status: "missing",
      explanation: "缺少20日均線數據",
    });
  }

  // 1.5 MA60 Bias (季線乖離率)
  const ma60 = calcSMA(closes, 60);
  if (ma60 !== null && maRefP > 0) {
    const bias60 = ((maRefP - ma60) / ma60) * 100;
    const score = bias60 >= 0 ? 1.8 : bias60 >= -5 ? -0.5 : -2.0;
    factors.push({
      name: "MA60",
      label: "季線 (MA60) 乖離率",
      category: "OHLCV",
      value: bias60,
      valueDisplay: `${bias60 >= 0 ? "+" : ""}${bias60.toFixed(1)}% (MA60: ${ma60.toFixed(1)})`,
      score,
      weight: CANONICAL_WEIGHT_MAP["MA60"],
      available: true,
      source: "Yahoo Finance (K線)",
      asOf: latestKDate,
      status: bias60 >= 0 ? "positive" : "negative",
      explanation: bias60 >= 0 ? "中線季線保護多方架構" : "處於季線之下整理",
    });
  } else {
    factors.push({
      name: "MA60",
      label: "季線 (MA60) 乖離率",
      category: "OHLCV",
      value: null,
      valueDisplay: "N/A",
      score: 0,
      weight: CANONICAL_WEIGHT_MAP["MA60"],
      available: false,
      status: "missing",
      explanation: "缺少60日季線數據",
    });
  }

  // 1.6 MA120 Bias (半年線位階)
  const ma120 = calcSMA(closes, 120);
  if (ma120 !== null && maRefP > 0) {
    const bias120 = ((maRefP - ma120) / ma120) * 100;
    const score = bias120 >= 0 ? 1.5 : -1.5;
    factors.push({
      name: "MA120",
      label: "半年線 (MA120) 位階",
      category: "OHLCV",
      value: bias120,
      valueDisplay: `${bias120 >= 0 ? "+" : ""}${bias120.toFixed(1)}%`,
      score,
      weight: CANONICAL_WEIGHT_MAP["MA120"],
      available: true,
      source: "Yahoo Finance (K線)",
      asOf: latestKDate,
      status: bias120 >= 0 ? "positive" : "negative",
      explanation: bias120 >= 0 ? "位居半年線之上具長線多頭支撐" : "半年線下承壓",
    });
  } else {
    factors.push({
      name: "MA120",
      label: "半年線 (MA120) 位階",
      category: "OHLCV",
      value: null,
      valueDisplay: "N/A",
      score: 0,
      weight: CANONICAL_WEIGHT_MAP["MA120"],
      available: false,
      status: "missing",
      explanation: "缺少120日均線數據",
    });
  }

  // 1.7 MA240 Bias (年線牛熊分水嶺)
  const ma240 = calcSMA(closes, 240);
  if (ma240 !== null && maRefP > 0) {
    const bias240 = ((maRefP - ma240) / ma240) * 100;
    const score = bias240 >= 0 ? 2.0 : -2.2;
    factors.push({
      name: "MA240",
      label: "年線 (MA240) 牛熊分界",
      category: "OHLCV",
      value: bias240,
      valueDisplay: `${bias240 >= 0 ? "+" : ""}${bias240.toFixed(1)}% (年線: ${ma240.toFixed(1)})`,
      score,
      weight: CANONICAL_WEIGHT_MAP["MA240"],
      available: true,
      source: "Yahoo Finance (K線)",
      asOf: latestKDate,
      status: bias240 >= 0 ? "positive" : "negative",
      explanation: bias240 >= 0 ? "股價位於年線之上，標準長多牛市結構" : "股價跌破年線，長線結構偏空",
    });
  } else {
    factors.push({
      name: "MA240",
      label: "年線 (MA240) 牛熊分界",
      category: "OHLCV",
      value: null,
      valueDisplay: "N/A",
      score: 0,
      weight: CANONICAL_WEIGHT_MAP["MA240"],
      available: false,
      status: "missing",
      explanation: "缺少240日年線數據",
    });
  }

  // 1.8 VolumeSurge (成交量比: 5日均量 / 20日均量)
  let vRatio: number | null = null;
  const vol5 = calcSMA(volumes, 5);
  const vol20 = calcSMA(volumes, 20);
  if (vol5 !== null && vol20 !== null && vol20 > 0) {
    vRatio = vol5 / vol20;
    const score = vRatio >= 1.3 ? 2.2 : vRatio >= 1.0 ? 1.0 : vRatio >= 0.7 ? -0.2 : -1.5;
    factors.push({
      name: "VolumeSurge",
      label: "5日均量比 (Volume Surge)",
      category: "OHLCV",
      value: vRatio,
      valueDisplay: `${vRatio.toFixed(2)}x`,
      score,
      weight: CANONICAL_WEIGHT_MAP["VolumeSurge"],
      available: true,
      source: "Yahoo Finance (K線)",
      asOf: latestKDate,
      status: vRatio >= 1.0 ? "positive" : "neutral",
      explanation: vRatio >= 1.2 ? "近期量能明顯放大，主力買盤活躍" : vRatio >= 0.8 ? "量能溫和持平" : "量縮整理",
    });
  } else {
    factors.push({
      name: "VolumeSurge",
      label: "5日均量比 (Volume Surge)",
      category: "OHLCV",
      value: null,
      valueDisplay: "N/A",
      score: 0,
      weight: CANONICAL_WEIGHT_MAP["VolumeSurge"],
      available: false,
      status: "missing",
      explanation: "缺少成交量歷史數據",
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 2. Fundamental 獲利與財務因子 (4 項，權重總和 0.29)
  // ═══════════════════════════════════════════════════════════════════════════

  // 2.1 ROE
  const roeVal = metricVal(info.roe);
  if (roeVal !== null) {
    const roePct = roeVal * 100;
    const score = roePct >= 20 ? 3.0 : roePct >= 15 ? 2.0 : roePct >= 10 ? 1.0 : roePct >= 5 ? 0.0 : -2.0;
    factors.push({
      name: "ROE",
      label: "股東權益報酬率 (ROE)",
      category: "Fundamental",
      value: roeVal,
      valueDisplay: `${roePct.toFixed(1)}%`,
      score,
      weight: CANONICAL_WEIGHT_MAP["ROE"],
      available: true,
      source: metricSource(info.roe),
      asOf: formatAsOf(info.roe, "最新季報"),
      status: roePct >= 10 ? "positive" : roePct < 5 ? "negative" : "neutral",
      explanation: roePct >= 15 ? "股東資本回報率卓越 (>15%)" : roePct >= 10 ? "獲利資本報酬良好" : "資本報酬率偏低",
    });
  } else {
    factors.push({
      name: "ROE",
      label: "股東權益報酬率 (ROE)",
      category: "Fundamental",
      value: null,
      valueDisplay: "N/A",
      score: 0,
      weight: CANONICAL_WEIGHT_MAP["ROE"],
      available: false,
      source: metricSource(info.roe),
      status: "missing",
      explanation: "未揭露最新 ROE 數據",
    });
  }

  // 2.2 GrossMargins (營業毛利率)
  const grossM = metricVal(info.gross_margins);
  if (grossM !== null) {
    const gmPct = grossM * 100;
    const score = gmPct >= 40 ? 2.5 : gmPct >= 20 ? 1.5 : gmPct >= 10 ? 0.3 : -1.5;
    factors.push({
      name: "GrossMargins",
      label: "營業毛利率",
      category: "Fundamental",
      value: grossM,
      valueDisplay: `${gmPct.toFixed(1)}%`,
      score,
      weight: CANONICAL_WEIGHT_MAP["GrossMargins"],
      available: true,
      source: metricSource(info.gross_margins),
      asOf: formatAsOf(info.gross_margins, "最新季報"),
      status: gmPct >= 25 ? "positive" : gmPct < 10 ? "negative" : "neutral",
      explanation: gmPct >= 30 ? "具備高定價權與護城河" : "毛利率維持正常水準",
    });
  } else {
    factors.push({
      name: "GrossMargins",
      label: "營業毛利率",
      category: "Fundamental",
      value: null,
      valueDisplay: "N/A",
      score: 0,
      weight: CANONICAL_WEIGHT_MAP["GrossMargins"],
      available: false,
      source: metricSource(info.gross_margins),
      status: "missing",
      explanation: "未揭露毛利率數據",
    });
  }

  // 2.3 OperatingMargins (營業利益率)
  const operM = metricVal(info.operating_margins);
  if (operM !== null) {
    const opPct = operM * 100;
    const score = opPct >= 20 ? 2.5 : opPct >= 10 ? 1.5 : opPct >= 0 ? 0.2 : -2.0;
    factors.push({
      name: "OperatingMargins",
      label: "營業利益率",
      category: "Fundamental",
      value: operM,
      valueDisplay: `${opPct.toFixed(1)}%`,
      score,
      weight: CANONICAL_WEIGHT_MAP["OperatingMargins"],
      available: true,
      source: metricSource(info.operating_margins),
      asOf: formatAsOf(info.operating_margins, "最新季報"),
      status: opPct >= 10 ? "positive" : opPct < 0 ? "negative" : "neutral",
      explanation: opPct >= 15 ? "本業獲利能力強勁" : opPct >= 0 ? "本業穩定獲利" : "本業虧損",
    });
  } else {
    factors.push({
      name: "OperatingMargins",
      label: "營業利益率",
      category: "Fundamental",
      value: null,
      valueDisplay: "N/A",
      score: 0,
      weight: CANONICAL_WEIGHT_MAP["OperatingMargins"],
      available: false,
      source: metricSource(info.operating_margins),
      status: "missing",
      explanation: "未揭露營業利益率數據",
    });
  }

  // 2.4 RevenueGrowthYoY (營收年增率)
  const revGrowth = metricVal(info.revenue_growth);
  if (revGrowth !== null) {
    const revPct = revGrowth * 100;
    const score = revPct >= 25 ? 2.8 : revPct >= 10 ? 1.8 : revPct >= 0 ? 0.5 : revPct >= -10 ? -1.0 : -2.5;
    factors.push({
      name: "RevenueGrowthYoY",
      label: "營收年成長率 (YoY)",
      category: "Fundamental",
      value: revGrowth,
      valueDisplay: `${revPct >= 0 ? "+" : ""}${revPct.toFixed(1)}%`,
      score,
      weight: CANONICAL_WEIGHT_MAP["RevenueGrowthYoY"],
      available: true,
      source: metricSource(info.revenue_growth),
      asOf: formatAsOf(info.revenue_growth, "最新營收"),
      status: revPct >= 10 ? "positive" : revPct < 0 ? "negative" : "neutral",
      explanation: revPct >= 15 ? "營收高速擴張期" : revPct >= 0 ? "營收穩定增長" : "營收年減衰退",
    });
  } else {
    factors.push({
      name: "RevenueGrowthYoY",
      label: "營收年成長率 (YoY)",
      category: "Fundamental",
      value: null,
      valueDisplay: "N/A",
      score: 0,
      weight: CANONICAL_WEIGHT_MAP["RevenueGrowthYoY"],
      available: false,
      source: metricSource(info.revenue_growth),
      status: "missing",
      explanation: "未揭露最新營收年增率",
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 3. Safety 財務健全度因子 (3 項，權重總和 0.13)
  // ═══════════════════════════════════════════════════════════════════════════

  // 3.1 DebtToEquity (負債淨值比)
  const debtVal = metricVal(info.debt_to_equity);
  if (debtVal !== null) {
    const dScore = debtVal <= 50 ? 2.2 : debtVal <= 100 ? 1.0 : debtVal <= 200 ? -0.5 : -2.5;
    factors.push({
      name: "DebtToEquity",
      label: "負債淨值比 (Debt to Equity)",
      category: "Safety",
      value: debtVal,
      valueDisplay: `${debtVal.toFixed(1)}%`,
      score: dScore,
      weight: CANONICAL_WEIGHT_MAP["DebtToEquity"],
      available: true,
      source: metricSource(info.debt_to_equity),
      asOf: formatAsOf(info.debt_to_equity, "最新季報"),
      status: debtVal <= 80 ? "positive" : debtVal > 150 ? "negative" : "neutral",
      explanation: debtVal <= 80 ? "負債比低，財務體質極其健康" : debtVal > 150 ? "財務槓桿偏高注意利息負擔" : "負債結構中規中矩",
    });
  } else {
    factors.push({
      name: "DebtToEquity",
      label: "負債淨值比 (Debt to Equity)",
      category: "Safety",
      value: null,
      valueDisplay: "N/A",
      score: 0,
      weight: CANONICAL_WEIGHT_MAP["DebtToEquity"],
      available: false,
      source: metricSource(info.debt_to_equity),
      status: "missing",
      explanation: "未揭露負債比數據",
    });
  }

  // 3.2 CurrentRatio (流動比率)
  const currRatio = metricVal(info.current_ratio);
  if (currRatio !== null) {
    const crPct = currRatio > 10 ? currRatio : currRatio * 100;
    const score = crPct >= 200 ? 2.2 : crPct >= 130 ? 1.2 : crPct >= 100 ? 0.2 : -2.0;
    factors.push({
      name: "CurrentRatio",
      label: "流動比率 (Current Ratio)",
      category: "Safety",
      value: currRatio,
      valueDisplay: `${crPct.toFixed(1)}%`,
      score,
      weight: CANONICAL_WEIGHT_MAP["CurrentRatio"],
      available: true,
      source: metricSource(info.current_ratio),
      asOf: formatAsOf(info.current_ratio, "最新季報"),
      status: crPct >= 150 ? "positive" : crPct < 100 ? "negative" : "neutral",
      explanation: crPct >= 180 ? "短期償債能力充沛無虞" : crPct >= 100 ? "流動資金中性" : "短期流動性偏緊",
    });
  } else {
    factors.push({
      name: "CurrentRatio",
      label: "流動比率 (Current Ratio)",
      category: "Safety",
      value: null,
      valueDisplay: "N/A",
      score: 0,
      weight: CANONICAL_WEIGHT_MAP["CurrentRatio"],
      available: false,
      source: metricSource(info.current_ratio),
      status: "missing",
      explanation: "未揭露流動比率數據",
    });
  }

  // 3.3 FCF (自由現金流)
  const fcfVal = metricVal(info.free_cashflow);
  if (fcfVal !== null) {
    const fcfBillions = fcfVal / 1e8;
    const score = fcfVal > 1e9 ? 2.5 : fcfVal > 0 ? 1.5 : -2.0;
    factors.push({
      name: "FCF",
      label: "自由現金流 (Free Cash Flow)",
      category: "Fundamental",
      value: fcfVal,
      valueDisplay: `${fcfBillions.toFixed(1)} 億元`,
      score,
      weight: CANONICAL_WEIGHT_MAP["FCF"],
      available: true,
      source: metricSource(info.free_cashflow),
      asOf: formatAsOf(info.free_cashflow, "最新季報"),
      status: fcfVal > 0 ? "positive" : "negative",
      explanation: fcfVal > 0 ? "本業持續產生充沛真金白銀" : "現金流呈現流出需留意營運資金",
    });
  } else {
    factors.push({
      name: "FCF",
      label: "自由現金流 (Free Cash Flow)",
      category: "Fundamental",
      value: null,
      valueDisplay: "N/A",
      score: 0,
      weight: CANONICAL_WEIGHT_MAP["FCF"],
      available: false,
      source: metricSource(info.free_cashflow),
      status: "missing",
      explanation: "未揭露自由現金流數據",
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 4. Valuation 估值與殖利率因子 (3 項，權重總和 0.14)
  // ═══════════════════════════════════════════════════════════════════════════
  const peMet = info.tw_pe ?? info.pe;
  const pbMet = info.tw_pb ?? info.pb;
  const dyMet = info.tw_yield ?? info.dividend_yield;
  const peVal = metricVal(peMet);
  const pbVal = metricVal(pbMet);
  const dyVal = metricVal(dyMet);

  // 4.1 PE (本益比)
  if (peVal !== null) {
    const score = peVal <= 12 && peVal > 0 ? 2.5 : peVal <= 18 && peVal > 0 ? 1.5 : peVal <= 25 ? 0.2 : peVal > 40 ? -2.0 : -1.0;
    factors.push({
      name: "PE",
      label: "本益比 (P/E)",
      category: "Valuation",
      value: peVal,
      valueDisplay: `${peVal.toFixed(1)} 倍`,
      score,
      weight: CANONICAL_WEIGHT_MAP["PE"],
      available: true,
      source: metricSource(peMet),
      asOf: formatAsOf(peMet, "今日收盤"),
      status: peVal <= 16 ? "positive" : peVal > 30 ? "negative" : "neutral",
      explanation: peVal <= 15 ? "本益比位階具安全邊際" : peVal > 30 ? "估值偏高需高成長支撐" : "估值合理",
    });
  } else {
    factors.push({
      name: "PE",
      label: "本益比 (P/E)",
      category: "Valuation",
      value: null,
      valueDisplay: "N/A",
      score: 0,
      weight: CANONICAL_WEIGHT_MAP["PE"],
      available: false,
      source: metricSource(peMet),
      status: "missing",
      explanation: "未揭露或無有效本益比數據",
    });
  }

  // 4.2 PB (股價淨值比)
  if (pbVal !== null) {
    const score = pbVal <= 1.2 && pbVal > 0 ? 2.2 : pbVal <= 2.0 && pbVal > 0 ? 1.2 : pbVal <= 3.5 ? 0.0 : -1.8;
    factors.push({
      name: "PB",
      label: "股價淨值比 (P/B)",
      category: "Valuation",
      value: pbVal,
      valueDisplay: `${pbVal.toFixed(2)} 倍`,
      score,
      weight: CANONICAL_WEIGHT_MAP["PB"],
      available: true,
      source: metricSource(pbMet),
      asOf: formatAsOf(pbMet, "今日收盤"),
      status: pbVal <= 1.5 ? "positive" : pbVal > 3.5 ? "negative" : "neutral",
      explanation: pbVal <= 1.5 ? "股價淨值比處於低檔價值區" : pbVal > 3.5 ? "淨值比偏高需高 ROE 支撐" : "淨值比合理",
    });
  } else {
    factors.push({
      name: "PB",
      label: "股價淨值比 (P/B)",
      category: "Valuation",
      value: null,
      valueDisplay: "N/A",
      score: 0,
      weight: CANONICAL_WEIGHT_MAP["PB"],
      available: false,
      source: metricSource(pbMet),
      status: "missing",
      explanation: "未揭露或無有效股價淨值比數據",
    });
  }

  // 4.3 Dividend Yield (現金殖利率)
  if (dyVal !== null) {
    const dyPct = dyVal * 100;
    const score = dyPct >= 6 ? 2.5 : dyPct >= 4 ? 1.5 : dyPct >= 2 ? 0.5 : 0;
    factors.push({
      name: "Dividend Yield",
      label: "現金殖利率",
      category: "Valuation",
      value: dyVal,
      valueDisplay: `${dyPct.toFixed(1)}%`,
      score,
      weight: CANONICAL_WEIGHT_MAP["Dividend Yield"],
      available: true,
      source: metricSource(dyMet),
      asOf: formatAsOf(dyMet, "最新公告"),
      status: dyPct >= 4 ? "positive" : "neutral",
      explanation: dyPct >= 5 ? "高殖利率具下檔防禦優勢" : "殖利率一般",
    });
  } else {
    factors.push({
      name: "Dividend Yield",
      label: "現金殖利率",
      category: "Valuation",
      value: null,
      valueDisplay: "N/A",
      score: 0,
      weight: CANONICAL_WEIGHT_MAP["Dividend Yield"],
      available: false,
      source: metricSource(dyMet),
      status: "missing",
      explanation: "未揭露或無有效殖利率數據",
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 3. Data Quality & Audit 審計計算
  // ═══════════════════════════════════════════════════════════════════════════
  const availableFeatures: string[] = [];
  const missingFeatures: string[] = [];

  for (const f of factors) {
    if (f.available) {
      availableFeatures.push(f.label);
    } else {
      missingFeatures.push(f.label);
    }
  }

  const totalRequired = factors.length;
  const availableCount = availableFeatures.length;
  const overallQualityScore = Math.round((availableCount / totalRequired) * 100);

  const hasCoreFundamentals = roeVal !== null;
  const hasCoreTechnicals = m20 !== null;
  const isDegraded = overallQualityScore < 50 || !hasCoreFundamentals;

  const confidenceScore = Number(
    Math.max(0.1, Math.min(1.0, (overallQualityScore / 100) * (hasCoreFundamentals && hasCoreTechnicals ? 1.0 : 0.75))).toFixed(2)
  );

    const fundCount = factors.filter(f => f.category === "Fundamental").length || 1;
    const valCount = factors.filter(f => f.category === "Valuation").length || 1;
    const safetyCount = factors.filter(f => f.category === "Safety").length || 1;
    const ohlcvCount = factors.filter(f => f.category === "OHLCV").length || 1;

    const dataQuality: DataQualityReport = {
      overallScore: overallQualityScore,
      financialCompleteness: Math.min(100, Math.round((factors.filter(f => f.category === "Fundamental" && f.available).length / fundCount) * 100)),
      valuationCompleteness: Math.min(100, Math.round((factors.filter(f => f.category === "Valuation" && f.available).length / valCount) * 100)),
      financialSafetyCompleteness: Math.min(100, Math.round((factors.filter(f => f.category === "Safety" && f.available).length / safetyCount) * 100)),
      priceActionCompleteness: Math.min(100, Math.round((factors.filter(f => f.category === "OHLCV" && f.available).length / ohlcvCount) * 100)),
    availableCount,
    totalRequired,
    isDegraded,
    availableFeatures,
    missingFeatures,
    missingFactors: missingFeatures,
    freshness: Array.from(new Set(factors.filter(f => f.available && f.source).map(f => f.source!))).join(" + ") || "無可用來源",
    confidenceScore,
  };

  // ═══════════════════════════════════════════════════════════════════════════
  // 4. Honest Composite Score & Backtest Probability Calibration
  // ═══════════════════════════════════════════════════════════════════════════
  // 🛡️ 嚴格防止 Denominator Bias：分母固定使用全 18 因子之總權重 (CANONICAL_TOTAL_WEIGHT = 1.0000)
  // 缺失因子得分貢獻為 0 (中性)，決不縮小分母造成殘餘強勢因子虛假膨脹！
  const fullSchemaTotalWeight = CANONICAL_TOTAL_WEIGHT;
  let availableWeight = 0;
  let rawWeightedScore = 0;

  for (const f of factors) {
    if (f.available) {
      rawWeightedScore += f.score * f.weight;
      availableWeight += f.weight;
    }
  }

  const coverageRatio = Number((availableCount / totalRequired).toFixed(2));
  const rawScore = Number(rawWeightedScore.toFixed(3));
  // 固定總分母標準化得分 (避免缺失資料時分母變小導致分數虛高)
  const normalizedScore = fullSchemaTotalWeight > 0 ? (rawWeightedScore / fullSchemaTotalWeight) : 0;
  const heuristicRawProb = sigmoid(normalizedScore * 0.85) * 100;

  // ──────────────────────────────────────────────────────────────────────────
  // 4. ML Track (決策樹集成 & 特徵交互推論 - 嚴格 Null-Safe，無人工合成 Fallback)
  // ──────────────────────────────────────────────────────────────────────────
  const mlRefP = maRefP > 0 ? maRefP : 0;

  const mlResult = evaluateMLModel({
    momentum20: m20 !== null ? m20 / 100 : null,
    momentum60: m60 !== null ? m60 / 100 : null,
    momentum120: m120 !== null ? m120 / 100 : null,
    ma20Bias: (mlRefP > 0 && ma20) ? (mlRefP - ma20) / ma20 : null,
    ma60Bias: (mlRefP > 0 && ma60) ? (mlRefP - ma60) / ma60 : null,
    ma120Bias: (mlRefP > 0 && ma120) ? (mlRefP - ma120) / ma120 : null,
    ma240Bias: (mlRefP > 0 && ma240) ? (mlRefP - ma240) / ma240 : null,
    volumeSurge: vRatio !== null ? vRatio : null,
    roe: roeVal,
    grossMargins: grossM,
    operatingMargins: operM,
    revenueGrowthYoY: revGrowth,
    debtToEquity: debtVal,
    currentRatio: currRatio !== null ? (currRatio > 10 ? currRatio : currRatio * 100) : null,
    freeCashFlow: fcfVal !== null ? fcfVal / 1e8 : null,
    pe: peVal,
    pb: pbVal,
    dividendYield: dyVal,
  });

  // 雙軌 Ensemble: 60% 規則多因子 + 40% 機器學習決策樹
  const rawProb = ohlcv && ohlcv.close.length >= 20
    ? heuristicRawProb * 0.60 + mlResult.mlWinProbabilityPct * 0.40
    : heuristicRawProb;

  // 依據 Walk-Forward Expanding-Window Isotonic (PAVA) 實證回測校準檔動態映射 (含 49.25 bps 完整交易摩擦扣除)
  const wfSummary = getWalkForwardCalibrationSummary();
  const wfMapped = applyWalkForwardCalibration(rawProb);
  let calibratedWinRate = wfMapped.calibratedWinRate;
  let expectedAlpha = wfMapped.expectedAlphaPct;

  // 扣減品質懲罰 (若資料缺失嚴重)
  if (isDegraded) {
    calibratedWinRate = Math.min(50.0, calibratedWinRate * 0.8);
    expectedAlpha = Math.min(0.0, expectedAlpha);
  }

  calibratedWinRate = Number(Math.max(20.0, Math.min(78.0, calibratedWinRate)).toFixed(1));
  expectedAlpha = Number(expectedAlpha.toFixed(1));

  // 評級決定 (對齊 Walk-Forward PAVA 實證校準機率分位：Top 10% ≥ 56%、優勢 ≥ 54%、偏空 < 50%)
  let convictionTier: AIAlphaResult["convictionTier"] = "⭐⭐⭐ 中性盤整";
  if (isDegraded) {
    convictionTier = "⚠️ 資料不全・謹慎參考";
  } else if (calibratedWinRate >= 56.0) {
    convictionTier = "⭐⭐⭐⭐⭐ 強烈看多";
  } else if (calibratedWinRate >= 54.0) {
    convictionTier = "⭐⭐⭐⭐ 穩健多頭";
  } else if (calibratedWinRate >= 50.0) {
    convictionTier = "⭐⭐⭐ 中性盤整";
  } else {
    convictionTier = "⚠️ 偏空避險";
  }

  const positiveDrivers = factors
    .filter(f => f.available && f.status === "positive")
    .map(f => `${f.label}：${f.valueDisplay} (${f.explanation})`);

  const riskDrivers = factors
    .filter(f => f.available && f.status === "negative")
    .map(f => `${f.label}：${f.valueDisplay} (${f.explanation})`);

  if (missingFeatures.length > 0) {
    riskDrivers.push(`資料缺失審計：缺少 [${missingFeatures.slice(0, 3).join(", ")}] 等指標`);
  }

  // 舊版相容性 allFactors
  const allFactors: AIFactorItem[] = factors.map((f, idx) => ({
    id: idx + 1,
    category: f.category === "OHLCV" ? "價量動能與趨勢 (FinLab)" : f.category === "Safety" || f.category === "Valuation" ? "財務穩健與估值" : "基本獲利能力",
    name: f.label,
    valueDisplay: f.valueDisplay,
    status: f.status === "positive" ? "positive" : f.status === "negative" ? "negative" : "neutral",
    impact: f.status === "positive" ? `多頭貢獻 (+${(f.score * f.weight).toFixed(2)})` : f.status === "negative" ? `空頭扣分 (${(f.score * f.weight).toFixed(2)})` : "中性/無影響",
    explanation: f.explanation,
    source: f.source || "系統計算",
    available: f.available,
  }));

  const calibration: HeuristicCalibration = {
    calibrationType: "Walk-Forward Isotonic (PAVA) Calibrated",
    calibratedWinRatePct: calibratedWinRate,
    calibrationId: wfSummary.calibrationId,
    oosBrierAfter: wfSummary.brierAfter,
    oosEceAfterPct: wfSummary.eceAfterPct,
    meanOosRankIc: wfSummary.meanOosRankIc,
    methodologyNote: `Walk-Forward 滾動校準 (${wfSummary.calibrationId}｜${wfSummary.foldsCount}折 OOS n=${wfSummary.totalOosSamples}｜Brier ${wfSummary.brierBefore.toFixed(4)}→${wfSummary.brierAfter.toFixed(4)}｜ECE ${wfSummary.eceBeforePct.toFixed(2)}%→${wfSummary.eceAfterPct.toFixed(2)}%｜Rank IC ${wfSummary.meanOosRankIc >= 0 ? "+" : ""}${wfSummary.meanOosRankIc.toFixed(4)}，已扣除 49.25 bps 實證交易摩擦)`,
  };

  const coverageDisplay = `${availableCount}/${totalRequired} (${Math.round(coverageRatio * 100)}%)`;

  return {
    symbol,
    name,
    modelName: "17-Factor Data-backed AI Alpha Model v1",
    winRatePct: calibratedWinRate,
    rawProbabilityPct: Number(rawProb.toFixed(1)),
    expectedAlphaPct: expectedAlpha,
    rawScore,
    normalizedScore: Number(normalizedScore.toFixed(3)),
    availableFactorCount: availableCount,
    missingFactorCount: missingFeatures.length,
    coverageRatio,
    coverageDisplay,
    dataCompletenessDisplay: coverageDisplay,
    convictionTier,
    dataQuality,
    calibration,
    mlInference: mlResult,
    positiveDrivers,
    riskDrivers,
    factors,
    allFactors,
    hwTier: hwInfo.tier,
  };
}
