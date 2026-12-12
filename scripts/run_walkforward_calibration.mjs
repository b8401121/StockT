#!/usr/bin/env node

/**
 * StockT Walk-Forward Empirical Calibration Engine (Zero Look-Ahead Bias)
 *
 * Pipeline:
 * 1. Loads canonical backtest/config.json and PIT dataset taiwan_equities_2018_2026.json
 * 2. Evaluates ALL eligible PIT candidates across every 20-trading-day cohort (2018-2026)
 *    with exact T+1 Open -> T+20 Close execution, 49.25 bps real friction, and corporate actions
 * 3. Runs 5 strict expanding-window Walk-Forward Out-of-Sample (OOS) folds (Test: 2022..2026)
 *    using Pool-Adjacent-Violators Algorithm (PAVA) Isotonic Regression + Empirical Bayes shrinkage
 * 4. Audits OOS Brier Score, Expected Calibration Error (ECE), Spearman Rank IC, and per-factor IC drift
 * 5. Emits auditable calibration artifacts to:
 *    - backtest/walkforward_calibration.json
 *    - src/utils/walkforward_calibration.json
 */

import fs from "fs";
import path from "path";
import crypto from "crypto";
import { execSync } from "child_process";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

function canonicalizeJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  const pairs = keys
    .filter((k) => value[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalizeJson(value[k])}`);
  return `{${pairs.join(",")}}`;
}

function computeCanonicalSha256(value) {
  return crypto.createHash("sha256").update(canonicalizeJson(value), "utf-8").digest("hex");
}

function getGitCommit() {
  try {
    return execSync("git rev-parse --short HEAD", { cwd: rootDir, encoding: "utf-8" }).trim();
  } catch {
    return "unknown";
  }
}

function computeEngineSourceSha256() {
  const files = [
    "src/utils/aiAlphaModel.ts",
    "src/utils/mlTreeModel.ts",
    "src/utils/canonicalQuantSpec.ts",
    "src/utils/pitValidator.ts",
    "scripts/run_walkforward_calibration.mjs",
  ];
  const hasher = crypto.createHash("sha256");
  for (const rel of files) {
    const full = path.join(rootDir, rel);
    if (fs.existsSync(full)) {
      hasher.update(fs.readFileSync(full, "utf-8"));
    }
  }
  return hasher.digest("hex");
}

function averageRanks(values) {
  const indexed = values.map((v, idx) => ({ v, idx })).sort((a, b) => a.v - b.v);
  const ranks = new Array(values.length);
  let i = 0;
  while (i < indexed.length) {
    let j = i;
    while (j + 1 < indexed.length && indexed[j + 1].v === indexed[i].v) {
      j++;
    }
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) {
      ranks[indexed[k].idx] = avgRank;
    }
    i = j + 1;
  }
  return ranks;
}

function spearmanRankIC(x, y) {
  if (x.length < 5 || x.length !== y.length) return null;
  const rx = averageRanks(x);
  const ry = averageRanks(y);
  const n = rx.length;
  const meanX = rx.reduce((a, b) => a + b, 0) / n;
  const meanY = ry.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i++) {
    const dx = rx[i] - meanX;
    const dy = ry[i] - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  if (denX <= 0 || denY <= 0) return 0;
  return num / Math.sqrt(denX * denY);
}

/**
 * Pool-Adjacent-Violators Algorithm (PAVA) for non-decreasing isotonic regression
 * Input bins: [{ x, y, w, avgRet, avgAlpha }] sorted ascending by x
 */
function fitPavaIsotonic(trainObs, numBins = 10) {
  if (!trainObs || trainObs.length === 0) return [];
  const sorted = [...trainObs].sort((a, b) => a.rawProb - b.rawProb);
  const n = sorted.length;
  const baseWinRate = sorted.reduce((acc, o) => acc + o.isWin, 0) / n;
  const baseRet = sorted.reduce((acc, o) => acc + o.netReturnPct, 0) / n;
  const baseAlpha = sorted.reduce((acc, o) => acc + o.netAlphaPct, 0) / n;

  // Empirical Bayes prior strength (prevents noisy tail overfitting)
  const priorN = 12;

  const actualBins = Math.max(4, Math.min(numBins, Math.floor(n / 25)));
  const bins = [];
  for (let b = 0; b < actualBins; b++) {
    const start = Math.floor((b * n) / actualBins);
    const end = Math.floor(((b + 1) * n) / actualBins);
    const slice = sorted.slice(start, end);
    if (slice.length === 0) continue;
    const w = slice.length;
    const x = slice.reduce((acc, o) => acc + o.rawProb, 0) / w;
    const wins = slice.reduce((acc, o) => acc + o.isWin, 0);
    const sumRet = slice.reduce((acc, o) => acc + o.netReturnPct, 0);
    const sumAlpha = slice.reduce((acc, o) => acc + o.netAlphaPct, 0);

    // Shrinkage toward base rate for small buckets
    const shrunkWin = (wins + priorN * baseWinRate) / (w + priorN);
    const shrunkRet = (sumRet + priorN * baseRet) / (w + priorN);
    const shrunkAlpha = (sumAlpha + priorN * baseAlpha) / (w + priorN);

    bins.push({
      xSum: x * w,
      ySum: shrunkWin * w,
      retSum: shrunkRet * w,
      alphaSum: shrunkAlpha * w,
      w,
    });
  }

  // PAVA merge adjacent blocks whenever left.y > right.y
  const blocks = [];
  for (const bin of bins) {
    blocks.push({ ...bin });
    while (blocks.length >= 2) {
      const last = blocks[blocks.length - 1];
      const prev = blocks[blocks.length - 2];
      if (prev.ySum / prev.w > last.ySum / last.w) {
        prev.xSum += last.xSum;
        prev.ySum += last.ySum;
        prev.retSum += last.retSum;
        prev.alphaSum += last.alphaSum;
        prev.w += last.w;
        blocks.pop();
      } else {
        break;
      }
    }
  }

  return blocks.map((blk) => ({
    raw_prob_pct: Number((blk.xSum / blk.w).toFixed(2)),
    calibrated_win_rate_pct: Number(Math.max(20.0, Math.min(85.0, (blk.ySum / blk.w) * 100)).toFixed(2)),
    expected_net_return_pct: Number((blk.retSum / blk.w).toFixed(2)),
    expected_alpha_pct: Number((blk.alphaSum / blk.w).toFixed(2)),
    sample_count: blk.w,
  }));
}

function interpolateKnots(knots, rawProb) {
  if (!knots || knots.length === 0) {
    return { winRatePct: 50.0, expectedAlphaPct: 0.0, expectedNetReturnPct: 0.0 };
  }
  if (rawProb <= knots[0].raw_prob_pct) {
    return {
      winRatePct: knots[0].calibrated_win_rate_pct,
      expectedAlphaPct: knots[0].expected_alpha_pct,
      expectedNetReturnPct: knots[0].expected_net_return_pct,
    };
  }
  const last = knots[knots.length - 1];
  if (rawProb >= last.raw_prob_pct) {
    return {
      winRatePct: last.calibrated_win_rate_pct,
      expectedAlphaPct: last.expected_alpha_pct,
      expectedNetReturnPct: last.expected_net_return_pct,
    };
  }
  for (let i = 0; i < knots.length - 1; i++) {
    const a = knots[i];
    const b = knots[i + 1];
    if (rawProb >= a.raw_prob_pct && rawProb <= b.raw_prob_pct) {
      const span = b.raw_prob_pct - a.raw_prob_pct;
      const t = span > 0 ? (rawProb - a.raw_prob_pct) / span : 0;
      return {
        winRatePct: a.calibrated_win_rate_pct + t * (b.calibrated_win_rate_pct - a.calibrated_win_rate_pct),
        expectedAlphaPct: a.expected_alpha_pct + t * (b.expected_alpha_pct - a.expected_alpha_pct),
        expectedNetReturnPct: a.expected_net_return_pct + t * (b.expected_net_return_pct - a.expected_net_return_pct),
      };
    }
  }
  return { winRatePct: 50.0, expectedAlphaPct: 0.0, expectedNetReturnPct: 0.0 };
}

function computeCalibrationMetrics(obs, probFn) {
  if (!obs || obs.length === 0) {
    return { brier: 0.25, ecePct: 0 };
  }
  let brierSum = 0;
  const bins = Array.from({ length: 10 }, () => ({ count: 0, predSum: 0, winSum: 0 }));

  for (const o of obs) {
    const p = Math.max(0, Math.min(1, probFn(o) / 100));
    brierSum += (p - o.isWin) ** 2;
    const bIdx = Math.min(9, Math.floor(p * 10));
    bins[bIdx].count++;
    bins[bIdx].predSum += p;
    bins[bIdx].winSum += o.isWin;
  }

  let ece = 0;
  for (const b of bins) {
    if (b.count > 0) {
      const avgPred = b.predSum / b.count;
      const avgWin = b.winSum / b.count;
      ece += (b.count / obs.length) * Math.abs(avgPred - avgWin);
    }
  }

  return {
    brier: Number((brierSum / obs.length).toFixed(5)),
    ecePct: Number((ece * 100).toFixed(2)),
  };
}

async function main() {
  console.log("\n==============================================================");
  console.log(" 📐 StockT Walk-Forward Empirical Calibration Engine (PAVA)   ");
  console.log("==============================================================\n");

  const configPath = path.join(rootDir, "backtest", "config.json");
  const datasetPath = path.join(rootDir, "backtest", "dataset", "taiwan_equities_2018_2026.json");

  if (!fs.existsSync(configPath) || !fs.existsSync(datasetPath)) {
    console.error("❌ ERROR: Missing backtest/config.json or dataset file.");
    process.exit(1);
  }

  const configJson = JSON.parse(fs.readFileSync(configPath, "utf-8"));
  const datasetJson = JSON.parse(fs.readFileSync(datasetPath, "utf-8"));

  const gitCommit = getGitCommit();
  const configSha256 = computeCanonicalSha256(configJson);
  const datasetSha256 = computeCanonicalSha256(datasetJson);
  const engineSha256 = computeEngineSourceSha256();

  // Load TypeScript modules via Vite SSR loader
  const { createServer } = await import("vite");
  const viteServer = await createServer({
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "error",
  });

  const { PITUniverseManager } = await viteServer.ssrLoadModule(path.join(rootDir, "src", "backtest", "universe.ts"));
  const { computeCorporateAdjustment } = await viteServer.ssrLoadModule(path.join(rootDir, "src", "backtest", "priceModel.ts"));
  const { isTradingDay, nextTradingDay } = await viteServer.ssrLoadModule(path.join(rootDir, "src", "utils", "marketCalendar.ts"));
  const { createPITStockInfo } = await viteServer.ssrLoadModule(path.join(rootDir, "src", "utils", "pitValidator.ts"));
  const { evaluateAIAlpha } = await viteServer.ssrLoadModule(path.join(rootDir, "src", "utils", "aiAlphaModel.ts"));
  const { CANONICAL_FEATURES } = await viteServer.ssrLoadModule(path.join(rootDir, "src", "utils", "canonicalQuantSpec.ts"));
  await viteServer.close();

  const priceBarsMap = new Map();
  for (const [sym, bars] of Object.entries(datasetJson.price_bars || {})) {
    priceBarsMap.set(sym, bars);
  }
  const stockInfoSnapshotsMap = new Map();
  for (const [sym, snapMap] of Object.entries(datasetJson.stock_info_snapshots || {})) {
    const dateMap = new Map();
    for (const [d, info] of Object.entries(snapMap)) {
      dateMap.set(d, info);
    }
    stockInfoSnapshotsMap.set(sym, dateMap);
  }

  const benchBarByDate = new Map();
  for (const b of datasetJson.benchmark_bars || []) {
    benchBarByDate.set(b.date, b);
  }

  const universeManager = new PITUniverseManager(datasetJson.securities, configJson.universe);
  const { holding_period } = configJson.timing;
  const { commission_bps, sell_tax_bps, slippage_bps, min_commission_ntd } = configJson.costs;
  const notionalPerTrade = configJson.portfolio.initial_capital_ntd * configJson.portfolio.max_single_position_weight;

  // Traverse all 20-trading-day cohorts and collect full-universe PIT observations
  const allObs = [];
  let currentDate = "2018-01-02";
  const endDate = "2026-08-28";

  while (currentDate <= endDate) {
    if (!isTradingDay(currentDate)) {
      currentDate = nextTradingDay(currentDate, 1);
      continue;
    }

    const signalDate = currentDate;
    const entryDate = nextTradingDay(signalDate, 1);
    const exitDate = nextTradingDay(entryDate, holding_period - 1);
    if (exitDate > endDate) break;

    const benchEntry = benchBarByDate.get(entryDate);
    const benchExit = benchBarByDate.get(exitDate);
    if (!benchEntry || !benchExit || benchEntry.rawOpen <= 0 || benchExit.rawClose <= 0) {
      currentDate = nextTradingDay(exitDate, 1);
      continue;
    }
    const benchRetPct = ((benchExit.rawClose - benchEntry.rawOpen) / benchEntry.rawOpen) * 100;

    const eligible = universeManager.getEligibleUniverse(signalDate);
    const signalTs = `${signalDate}T13:30:00+08:00`;

    for (const sec of eligible) {
      const bars = priceBarsMap.get(sec.symbol);
      if (!bars || bars.length < 20) continue;

      const entryBar = bars.find((b) => b.date === entryDate);
      const exitBar = bars.find((b) => b.date === exitDate);
      if (!entryBar || !exitBar || entryBar.rawOpen <= 0 || exitBar.rawClose <= 0) continue;

      const stockInfo = stockInfoSnapshotsMap.get(sec.symbol)?.get(signalDate);
      if (!stockInfo) continue;

      const histBars = bars.filter((b) => b.date <= signalDate);
      if (histBars.length < 20) continue;

      const pitInfo = createPITStockInfo(stockInfo, signalTs);
      const ohlcv = {
        timestamp: histBars.map((b) => new Date(b.date).getTime()),
        open: histBars.map((b) => b.rawOpen),
        high: histBars.map((b) => b.rawHigh),
        low: histBars.map((b) => b.rawLow),
        close: histBars.map((b) => b.adjustedClose),
        volume: histBars.map((b) => b.volume),
      };
      const curP = histBars[histBars.length - 1].rawClose;
      const prevP = histBars.length > 1 ? histBars[histBars.length - 2].rawClose : curP;

      const aiRes = evaluateAIAlpha(pitInfo, curP, prevP, ohlcv);

      // Exact friction + corporate action return (identical to PortfolioEngine)
      const corpAdj = computeCorporateAdjustment(sec.symbol, entryDate, exitDate, datasetJson.corporate_actions);
      const shares = Math.floor(notionalPerTrade / entryBar.rawOpen);
      if (shares <= 0) continue;

      const buyGross = shares * entryBar.rawOpen;
      const buyComm = Math.max(buyGross * (commission_bps / 10000), min_commission_ntd);
      const buySlip = buyGross * (slippage_bps / 10000);
      const totalBuyCost = buyGross + buyComm + buySlip;

      const adjShares = shares * corpAdj.sharesMultiplier;
      const sellGross = adjShares * exitBar.rawClose;
      const sellComm = Math.max(sellGross * (commission_bps / 10000), min_commission_ntd);
      const sellTax = sellGross * (sell_tax_bps / 10000);
      const sellSlip = sellGross * (slippage_bps / 10000);
      const cashDivNtd = shares * corpAdj.accumulatedCashDividendPerShare;
      const netProceeds = sellGross + cashDivNtd - sellComm - sellTax - sellSlip;

      const netReturnPct = ((netProceeds - totalBuyCost) / totalBuyCost) * 100;
      const netAlphaPct = netReturnPct - benchRetPct;

      const factorScoreMap = {};
      for (const f of aiRes.factors) {
        if (f.available) factorScoreMap[f.name] = f.score;
      }

      allObs.push({
        symbol: sec.symbol,
        signalDate,
        entryDate,
        exitDate,
        year: Number(signalDate.slice(0, 4)),
        rawProb: aiRes.rawProbabilityPct,
        netReturnPct,
        netAlphaPct,
        isWin: netReturnPct > 0 ? 1 : 0,
        factorScores: factorScoreMap,
      });
    }

    currentDate = nextTradingDay(exitDate, 1);
  }

  console.log(`📊 Collected ${allObs.length} strict Point-in-Time cohort observations (2018-2026).`);

  // 5 Expanding-Window Walk-Forward OOS Folds (Test years 2022, 2023, 2024, 2025, 2026)
  const testYears = [2022, 2023, 2024, 2025, 2026];
  const folds = [];
  const allOosEvaluations = [];
  const factorIcByFold = {};
  for (const f of CANONICAL_FEATURES) {
    factorIcByFold[f.name] = [];
  }

  for (const testYear of testYears) {
    const foldTestStart = `${testYear}-01-01`;
    const foldTestEnd = `${testYear}-12-31`;

    // Strictly zero look-ahead: only completed trades whose exitDate < foldTestStart
    const trainObs = allObs.filter((o) => o.exitDate < foldTestStart);
    const testObs = allObs.filter((o) => o.signalDate >= foldTestStart && o.signalDate <= foldTestEnd);
    if (trainObs.length < 50 || testObs.length < 20) continue;

    const foldKnots = fitPavaIsotonic(trainObs, 10);
    const beforeMetrics = computeCalibrationMetrics(testObs, (o) => o.rawProb);
    const afterMetrics = computeCalibrationMetrics(testObs, (o) => interpolateKnots(foldKnots, o.rawProb).winRatePct);
    const rankIc = spearmanRankIC(
      testObs.map((o) => o.rawProb),
      testObs.map((o) => o.netReturnPct)
    );
    const empWinRatePct = Number(((testObs.reduce((a, o) => a + o.isWin, 0) / testObs.length) * 100).toFixed(2));

    for (const o of testObs) {
      const pred = interpolateKnots(foldKnots, o.rawProb);
      allOosEvaluations.push({
        ...o,
        calibratedProb: pred.winRatePct,
      });
    }

    // Per-factor OOS Rank IC for drift diagnostics
    for (const f of CANONICAL_FEATURES) {
      const fx = [];
      const fy = [];
      for (const o of testObs) {
        if (o.factorScores[f.name] !== undefined) {
          fx.push(o.factorScores[f.name]);
          fy.push(o.netReturnPct);
        }
      }
      const fIc = spearmanRankIC(fx, fy);
      if (fIc !== null) {
        factorIcByFold[f.name].push({ year: testYear, ic: Number(fIc.toFixed(4)) });
      }
    }

    folds.push({
      fold_id: `WF-${testYear}`,
      train_period: `2018-01-02 ~ ${testYear - 1}-12-31`,
      test_year: testYear,
      train_samples: trainObs.length,
      test_samples: testObs.length,
      empirical_win_rate_pct: empWinRatePct,
      brier_before: beforeMetrics.brier,
      brier_after: afterMetrics.brier,
      ece_before_pct: beforeMetrics.ecePct,
      ece_after_pct: afterMetrics.ecePct,
      oos_rank_ic: rankIc !== null ? Number(rankIc.toFixed(4)) : 0,
    });

    console.log(
      `  Fold ${testYear} (n=${testObs.length}): Brier ${beforeMetrics.brier.toFixed(4)} -> ${afterMetrics.brier.toFixed(4)} | ECE ${beforeMetrics.ecePct.toFixed(2)}% -> ${afterMetrics.ecePct.toFixed(2)}% | Rank IC=${(rankIc ?? 0).toFixed(4)}`
    );
  }

  // Aggregate OOS metrics across all 5 Walk-Forward folds
  const aggBefore = computeCalibrationMetrics(allOosEvaluations, (o) => o.rawProb);
  const aggAfter = computeCalibrationMetrics(allOosEvaluations, (o) => o.calibratedProb);
  const brierImprovementPct = aggBefore.brier > 0
    ? Number((((aggBefore.brier - aggAfter.brier) / aggBefore.brier) * 100).toFixed(2))
    : 0;
  const foldIcs = folds.map((f) => f.oos_rank_ic);
  const meanOosRankIc = foldIcs.length > 0 ? foldIcs.reduce((a, b) => a + b, 0) / foldIcs.length : 0;
  const icStd = foldIcs.length > 1
    ? Math.sqrt(foldIcs.reduce((a, b) => a + (b - meanOosRankIc) ** 2, 0) / (foldIcs.length - 1))
    : 0;
  const oosIcir = icStd > 0 ? meanOosRankIc / icStd : 0;

  // Per-factor IC summary & drift detection
  const factorIcDiagnostics = CANONICAL_FEATURES.map((f) => {
    const hist = factorIcByFold[f.name] || [];
    const vals = hist.map((h) => h.ic);
    const meanIc = vals.length > 0 ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
    const stdIc = vals.length > 1
      ? Math.sqrt(vals.reduce((a, b) => a + (b - meanIc) ** 2, 0) / (vals.length - 1))
      : 0;
    const icir = stdIc > 0 ? meanIc / stdIc : 0;
    const recentIc = vals.length > 0 ? vals[vals.length - 1] : 0;
    let driftStatus = "STABLE";
    if (meanIc >= 0.03 && recentIc >= 0) driftStatus = "STRONG";
    else if (meanIc < 0 || recentIc < -0.02) driftStatus = "DECAYING";
    return {
      name: f.name,
      label: f.label,
      category: f.category,
      mean_oos_rank_ic: Number(meanIc.toFixed(4)),
      oos_icir: Number(icir.toFixed(3)),
      latest_fold_ic: Number(recentIc.toFixed(4)),
      drift_status: driftStatus,
    };
  });

  // Fit final production isotonic knots on all completed historical observations
  const productionKnots = fitPavaIsotonic(allObs, 10);

  const calibrationHealthStatus =
    aggAfter.brier <= aggBefore.brier && aggAfter.ecePct <= 8.0
      ? "CALIBRATED_VERIFIED"
      : "DRIFT_WARNING";

  const artifact = {
    provenance: {
      calibration_id: `WFCAL-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${gitCommit}`,
      methodology: "Walk-Forward Expanding-Window Isotonic (PAVA) Calibration with Empirical Bayes Shrinkage",
      git_commit: gitCommit,
      config_sha256: configSha256,
      dataset_sha256: datasetSha256,
      engine_sha256: engineSha256,
      generated_at: new Date().toISOString(),
      dataset_period: "2018-01-02 ~ 2026-08-28",
      friction_bps: commission_bps + sell_tax_bps + slippage_bps,
    },
    oos_validation_summary: {
      folds_count: folds.length,
      total_historical_samples: allObs.length,
      total_oos_samples: allOosEvaluations.length,
      brier_before: aggBefore.brier,
      brier_after: aggAfter.brier,
      brier_improvement_pct: brierImprovementPct,
      ece_before_pct: aggBefore.ecePct,
      ece_after_pct: aggAfter.ecePct,
      mean_oos_rank_ic: Number(meanOosRankIc.toFixed(4)),
      oos_icir: Number(oosIcir.toFixed(3)),
      calibration_health_status: calibrationHealthStatus,
    },
    folds,
    calibration_knots: productionKnots,
    factor_ic_diagnostics: factorIcDiagnostics,
  };

  const backtestOutPath = path.join(rootDir, "backtest", "walkforward_calibration.json");
  const srcOutPath = path.join(rootDir, "src", "utils", "walkforward_calibration.json");
  const serialized = JSON.stringify(artifact, null, 2) + "\n";

  fs.writeFileSync(backtestOutPath, serialized, "utf-8");
  fs.writeFileSync(srcOutPath, serialized, "utf-8");

  console.log("\n✅ Walk-Forward Calibration Complete!");
  console.log(`   OOS Brier Score:  ${aggBefore.brier} -> ${aggAfter.brier} (${brierImprovementPct >= 0 ? "+" : ""}${brierImprovementPct}% improvement)`);
  console.log(`   OOS ECE Error:    ${aggBefore.ecePct}% -> ${aggAfter.ecePct}%`);
  console.log(`   Mean OOS Rank IC: ${meanOosRankIc.toFixed(4)} (ICIR: ${oosIcir.toFixed(3)})`);
  console.log(`   Production Knots: ${productionKnots.length} monotonic PAVA knots`);
  console.log(`   Saved to: ${backtestOutPath}`);
  console.log(`   Saved to: ${srcOutPath}\n`);
}

main().catch((err) => {
  console.error("❌ Walk-Forward Calibration failed:", err);
  process.exit(1);
});
