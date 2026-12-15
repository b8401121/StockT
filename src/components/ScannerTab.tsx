import { AddToWatchlistBtn } from "./AddToWatchlistBtn";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { invoke, isTauri, mkMops, mkYahoo } from "../utils/platform";
import { calculateAllIndicators, OhlcvData } from "../utils/indicators";
import { calcTechScanScore, computeFundamentalScore, getFsGrade } from "../utils/analysis";
import { exportToHtmlFile } from "../utils/exportHtml";
import { evaluateAIAlpha, metricVal } from "../utils/aiAlphaModel";
import { stockService } from "../services/stockService";
import twseFundamentals from "../utils/twse_mops_fundamentals.json";
import { HardwareBadge } from "./HardwareBadge";
import { useAppTheme } from "../utils/theme";
import { getCachedStocks, subscribeStocks, ensureStocksLoaded, getStocksLoadingState, subscribeStocksLoading, StockEntry } from "../utils/stocks";
import { isMsciTaiwanStock } from "../utils/msciTaiwan";

interface ScanResult {
  symbol: string;
  name: string;
  score: string;
  numericScore: number;
  techScore?: number;
  compositeScore?: number;
  desc: string;
  aiWinRate?: number;
  aiConviction?: string;
  techRisks?: string[];
  fundRisks?: string[];
  fundScore?: number;
  mode: "buy" | "value" | "landmine" | "short";
}

const MARKETS = [
  { label: "全部上市+上櫃+興櫃", value: "ALL" },
  { label: "🌐 MSCI 台灣成分股 (外資核心權值)", value: "MSCI" },
  { label: "全部上市股 (.TW)", value: "TW" },
  { label: "全部上櫃股 (.TWO)", value: "TWO" },
  { label: "全部興櫃股", value: "EMG" },
  { label: "ETF/指數基金 (00xx)", value: "00" },
  { label: "半導體/建造/資服 (30~36xx)", value: "3A" },
  { label: "光電/網路/通信 (37~38xx)", value: "3B" },
  { label: "電子零組件 (41~49xx)", value: "4A" },
  { label: "機械/電工/金融 (20~29xx)", value: "2A" },
  { label: "水泥/食品/紡織 (11~16xx)", value: "1A" },
  { label: "化學/玻璃/鋼鐵 (17~19xx)", value: "1B" },
  { label: "服務/觀光/貿易 (50~59xx)", value: "5A" },
  { label: "其他/小型股 (60~69xx)", value: "6A" },
  { label: "新興/興櫃與7xxx (70~79xx)", value: "7A" },
  { label: "生技/其他 (80~99xx)", value: "8A" },
];

let STOCK_DB: StockEntry[] = getCachedStocks();
subscribeStocks((stocks) => {
  STOCK_DB = stocks;
});

function isCommonStockOrValidEtf(symbol: string, market: string): boolean {
  const code = symbol.split(".")[0];
  // 排除權證 (6碼數字或含英文字母)
  if (code.length > 5 || /[a-zA-Z]/.test(code)) return false;
  if (/^\d{6}$/.test(code)) return false;

  if (market === "00") {
    return /^00\d{2,4}$/.test(code);
  }
  // 純 4 碼上市/上櫃/興櫃現貨個股
  return /^\d{4}$/.test(code);
}

function getStockEntriesByMarket(market: string): StockEntry[] {
  if (!STOCK_DB.length) {
    return [
      { symbol: "2330.TW", name: "台積電", market: "上市" },
      { symbol: "0050.TW", name: "元大台灣50", market: "上市" },
      { symbol: "2317.TW", name: "鴻海", market: "上市" },
      { symbol: "2412.TW", name: "中華電", market: "上市" },
      { symbol: "2308.TW", name: "台達電", market: "上市" },
    ];
  }
  return STOCK_DB.filter((s) => {
    if (!isCommonStockOrValidEtf(s.symbol, market)) return false;
    const code = s.symbol.split(".")[0];
    if (market === "ALL") return true;
    if (market === "MSCI") return isMsciTaiwanStock(code);
    if (market === "TW") return s.symbol.endsWith(".TW");
    if (market === "TWO") return s.symbol.endsWith(".TWO") && s.market !== "興櫃";
    if (market === "EMG") return s.market === "興櫃";
    if (market === "00") return code.startsWith("00");
    const n = parseInt(code, 10);
    if (isNaN(n)) return false;
    if (market === "1A") return n >= 1100 && n < 1700;
    if (market === "1B") return n >= 1700 && n < 2000;
    if (market === "2A") return n >= 2000 && n < 3000;
    if (market === "3A") return n >= 3000 && n < 3700;
    if (market === "3B") return n >= 3700 && n < 3900;
    if (market === "4A") return n >= 4100 && n < 5000;
    if (market === "5A") return n >= 5000 && n < 6000;
    if (market === "6A") return n >= 6000 && n < 7000;
    if (market === "7A") return n >= 7000 && n < 8000;
    if (market === "8A") return n >= 8000;
    return false;
  });
}

function safeNum(v: any): number | undefined {
  if (v == null || v === "Infinity" || v === "-Infinity" || v === "NaN" || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function buildWebBaseInfo(entry: StockEntry, fundamentalsMap: Record<string, any>): any {
  const code = entry.symbol.split(".")[0];
  const p = fundamentalsMap[code] || {};
  const baseCurP = safeNum(p.close_price ?? p.current_price ?? p.c);
  const basePrevP =
    safeNum(p.previous_close) ??
    (baseCurP != null && safeNum(p.change) != null ? baseCurP - safeNum(p.change)! : baseCurP);

  const dyRaw =
    safeNum(p.dividend_yield) ??
    (safeNum(p.dividend_yield_pct) != null ? safeNum(p.dividend_yield_pct)! / 100 : undefined);

  return {
    symbol: entry.symbol,
    name: p.name || entry.name || code,
    current_price: baseCurP != null && baseCurP > 0 ? mkMops(baseCurP) : undefined,
    previous_close: basePrevP != null && basePrevP > 0 ? mkMops(basePrevP) : undefined,
    pe: safeNum(p.pe) != null ? mkMops(safeNum(p.pe)!) : undefined,
    tw_pe: safeNum(p.tw_pe ?? p.pe) != null ? mkMops(safeNum(p.tw_pe ?? p.pe)!) : undefined,
    pb: safeNum(p.pb) != null ? mkMops(safeNum(p.pb)!) : undefined,
    dividend_yield: dyRaw != null ? mkMops(dyRaw) : undefined,
    eps: safeNum(p.eps) != null ? mkMops(safeNum(p.eps)!) : undefined,
    roe: safeNum(p.roe) != null ? mkMops(safeNum(p.roe)!) : undefined,
    profit_margins: safeNum(p.profit_margins) != null ? mkMops(safeNum(p.profit_margins)!) : undefined,
    gross_margins: safeNum(p.gross_margins) != null ? mkMops(safeNum(p.gross_margins)!) : undefined,
    operating_margins: safeNum(p.operating_margins) != null ? mkMops(safeNum(p.operating_margins)!) : undefined,
    revenue_growth: safeNum(p.revenue_growth) != null ? mkMops(safeNum(p.revenue_growth)!) : undefined,
    earnings_growth: safeNum(p.earnings_growth) != null ? mkMops(safeNum(p.earnings_growth)!) : undefined,
    debt_to_equity: safeNum(p.debt_to_equity) != null ? mkMops(safeNum(p.debt_to_equity)!) : undefined,
    current_ratio: safeNum(p.current_ratio) != null ? mkMops(safeNum(p.current_ratio)!) : undefined,
    quick_ratio: safeNum(p.quick_ratio) != null ? mkMops(safeNum(p.quick_ratio)!) : undefined,
    free_cashflow: safeNum(p.free_cashflow) != null ? mkMops(safeNum(p.free_cashflow)!) : undefined,
    operating_cashflow: safeNum(p.operating_cashflow) != null ? mkMops(safeNum(p.operating_cashflow)!) : undefined,
    market_cap: safeNum(p.market_cap) != null ? mkMops(safeNum(p.market_cap)!) : undefined,
  };
}

function evaluateStockForMode(
  data: { info: any; ohlcv?: OhlcvData | null },
  mode: "buy" | "value" | "landmine" | "short"
): ScanResult | null {
  const ohlcv = data.ohlcv;
  const info = data.info;
  if (!info?.symbol) return null;

  const name = info.name || info.symbol;
  const closes = ohlcv?.close || [];
  const lastClose = closes.length >= 1 ? closes[closes.length - 1] : 0;
  const prevCloseBar = closes.length >= 2 ? closes[closes.length - 2] : lastClose;

  const curP = metricVal(info.current_price) ?? (lastClose > 0 ? lastClose : 0);
  const prevP = metricVal(info.previous_close) ?? (prevCloseBar > 0 ? prevCloseBar : curP);
  const changePct = prevP > 0 && curP > 0 ? ((curP - prevP) / prevP) * 100 : 0;

  const aiAlpha = evaluateAIAlpha(info, curP, prevP, ohlcv || null);
  const hasTechKlines = Boolean(ohlcv && closes.length >= 20);

  if (mode === "buy") {
    let score = 0;
    const reasons: string[] = [];
    const fs = computeFundamentalScore(info);

    if (hasTechKlines && ohlcv) {
      const ind = calculateAllIndicators(ohlcv);
      const n = closes.length - 1;
      const techRes = calcTechScanScore(ind, n);
      score = Math.max(0, techRes.score);
      reasons.push(...techRes.reasons);

      if (changePct >= 2.0) {
        score += 1.5;
        reasons.push(`強勢起漲 +${changePct.toFixed(2)}%`);
      } else if (changePct > 0) {
        score += 0.5;
        reasons.push(`盤面收紅 +${changePct.toFixed(2)}%`);
      }

      if (fs.score >= 3) {
        score += 1.0;
        reasons.push(`基本面優良(${getFsGrade(fs.score)})`);
      }
      if (aiAlpha.winRatePct >= 56) {
        score += 1.2;
        reasons.push(`AI強勢勝率(${aiAlpha.winRatePct.toFixed(1)}%)`);
      } else if (aiAlpha.winRatePct >= 54) {
        score += 0.6;
        reasons.push(`AI穩健勝率(${aiAlpha.winRatePct.toFixed(1)}%)`);
      }
    } else {
      // 快速/無長K線多因子評估
      if (changePct >= 3.0) {
        score += 2.0;
        reasons.push(`強勢起漲 +${changePct.toFixed(2)}%`);
      } else if (changePct >= 1.0) {
        score += 1.2;
        reasons.push(`盤面走揚 +${changePct.toFixed(2)}%`);
      } else if (changePct > 0) {
        score += 0.6;
        reasons.push(`收紅上漲 +${changePct.toFixed(2)}%`);
      }

      if (fs.score >= 4) {
        score += 2.0;
        reasons.push(`基本面頂級 (${getFsGrade(fs.score)})`);
      } else if (fs.score >= 2) {
        score += 1.0;
        reasons.push(`基本面穩健 (${getFsGrade(fs.score)})`);
      }

      const roeVal = metricVal(info.roe);
      if (roeVal != null && roeVal >= 0.12) {
        score += 1.0;
        reasons.push(`高ROE (${(roeVal * 100).toFixed(1)}%)`);
      }
      const revVal = metricVal(info.revenue_growth);
      if (revVal != null && revVal >= 0.08) {
        score += 0.8;
        reasons.push(`營收成長 YoY +${(revVal * 100).toFixed(1)}%`);
      }

      if (aiAlpha.winRatePct >= 56) {
        score += 1.2;
        reasons.push(`AI強勢勝率 (${aiAlpha.winRatePct.toFixed(1)}%)`);
      } else if (aiAlpha.winRatePct >= 54) {
        score += 0.6;
        reasons.push(`AI穩健勝率 (${aiAlpha.winRatePct.toFixed(1)}%)`);
      }
    }

    if (score >= 1.0 && reasons.length >= 1) {
      return {
        symbol: info.symbol,
        name,
        score: `+${score.toFixed(1)}分`,
        numericScore: score,
        aiWinRate: aiAlpha.winRatePct,
        aiConviction: aiAlpha.convictionTier,
        desc: reasons.join("、"),
        fundScore: fs.score,
        mode,
      };
    }
    return null;
  }

  if (mode === "value") {
    const fsResult = computeFundamentalScore(info);
    const fsScore = fsResult.score;
    let techScore = 0;
    if (hasTechKlines && ohlcv) {
      const ind = calculateAllIndicators(ohlcv);
      const n = closes.length - 1;
      const techRes = calcTechScanScore(ind, n);
      techScore = techRes.score;
    } else {
      techScore = changePct < 0 ? -1.0 : 0.5;
    }

    const pe = metricVal(info.tw_pe ?? info.pe);
    const pb = metricVal(info.pb);
    const dyRaw = metricVal(info.dividend_yield);
    const dy = dyRaw != null ? (dyRaw > 1 ? dyRaw / 100 : dyRaw) : undefined;

    const hasLowPe = pe != null && pe > 0 && pe <= 20;
    const hasLowPb = pb != null && pb > 0 && pb <= 2.5;
    const hasHighDy = dy != null && dy >= 0.04;

    if (fsScore >= 4 && (hasLowPe || hasLowPb || hasHighDy)) {
      let valueBonus = 0;
      const valTags: string[] = [];
      if (hasLowPe && pe != null) {
        valueBonus += pe <= 15 ? 1.5 : 0.8;
        valTags.push(`PE ${pe.toFixed(1)}倍`);
      }
      if (hasLowPb && pb != null) {
        valueBonus += pb <= 1.5 ? 1.0 : 0.5;
        valTags.push(`PB ${pb.toFixed(2)}`);
      }
      if (hasHighDy && dy != null) {
        valueBonus += dy >= 0.05 ? 1.2 : 0.6;
        valTags.push(`殖利率 ${(dy * 100).toFixed(1)}%`);
      }

      const passedItems = fsResult.passed.map(([label]) => label);
      const desc = `【估值便宜】${valTags.join(" / ")}｜基本面 ${getFsGrade(fsScore)}(${fsScore}分)：${passedItems.slice(0, 3).join("、") || "財務健全"}`;
      const composite = fsScore + valueBonus - Math.min(techScore, 3);
      return {
        symbol: info.symbol,
        name,
        score: `基本: ${fsScore} | 技術: ${techScore.toFixed(1)}`,
        numericScore: techScore,
        techScore,
        compositeScore: composite,
        aiWinRate: aiAlpha.winRatePct,
        aiConviction: aiAlpha.convictionTier,
        desc,
        fundScore: fsScore,
        mode,
      };
    }
    return null;
  }

  if (mode === "landmine") {
    const fsResult = computeFundamentalScore(info);
    const fsScore = fsResult.score;
    const lmFundRisks: string[] = [];
    if (fsScore <= -1) {
      const failedItems = fsResult.failed.map(([, reason]) => reason);
      lmFundRisks.push(`財務警示：${getFsGrade(fsScore)}(分數:${fsScore}) ${failedItems.slice(0, 2).join("、")}`);
    }
    const roeVal = metricVal(info.roe);
    if (roeVal != null && roeVal < 0) lmFundRisks.push(`ROE為負(${(roeVal * 100).toFixed(1)}%)`);
    const pmVal = metricVal(info.profit_margins);
    if (pmVal != null && pmVal < 0) lmFundRisks.push(`淨利虧損(${(pmVal * 100).toFixed(1)}%)`);
    const deVal = metricVal(info.debt_to_equity);
    if (deVal != null && deVal > 250) lmFundRisks.push(`高負債比(${deVal.toFixed(0)}%)`);

    let techRisks: string[] = [];
    let techScore = 0;
    if (hasTechKlines && ohlcv) {
      const ind = calculateAllIndicators(ohlcv);
      const n = closes.length - 1;
      const techRes = calcTechScanScore(ind, n);
      techRisks = techRes.risks;
      techScore = techRes.score;
    }

    if (lmFundRisks.length >= 1 || techRisks.length >= 2 || techScore <= -2) {
      return {
        symbol: info.symbol,
        name,
        score: `地雷風險: ${lmFundRisks.length + techRisks.length}項`,
        numericScore: techScore <= 0 ? techScore : -1,
        techScore,
        compositeScore: -(lmFundRisks.length * 1.5 + techRisks.length),
        aiWinRate: aiAlpha.winRatePct,
        aiConviction: aiAlpha.convictionTier,
        desc: [...techRisks, ...lmFundRisks].join("、") || "綜合風險警示",
        techRisks,
        fundRisks: lmFundRisks,
        fundScore: fsScore,
        mode,
      };
    }
    return null;
  }

  // mode === "short"
  const fsResult = computeFundamentalScore(info);
  const fsScore = fsResult.score;
  const shortReasons: string[] = [];
  let shortScore = 0;
  let techScore = 0;
  let techRisks: string[] = [];

  if (hasTechKlines && ohlcv) {
    const ind = calculateAllIndicators(ohlcv);
    const n = closes.length - 1;
    const techRes = calcTechScanScore(ind, n);
    techScore = techRes.score;
    techRisks = techRes.risks;

    if (techRes.score < 0) {
      shortScore += Math.abs(techRes.score);
    }
    if (techRes.risks.length > 0) {
      shortReasons.push(...techRes.risks);
      shortScore += techRes.risks.length * 0.6;
    }
  }

  // 軋空防護：必須具備明確技術轉弱 / 盤中重挫，或基本面極差卻異常虛漲
  const hasBearishTech = techScore < 0 || techRisks.length >= 1 || changePct <= -1.5;
  const isWeakFundamentalSpike = changePct > 2.0 && fsScore <= -2;
  if (!hasBearishTech && !isWeakFundamentalSpike) {
    return null;
  }

  // 技術弱勢下跌動能
  if (changePct <= -2.0) {
    shortScore += 1.5;
    shortReasons.push(`弱勢重挫 ${changePct.toFixed(2)}%`);
  } else if (changePct < 0) {
    shortScore += 0.8;
    shortReasons.push(`盤面走弱 ${changePct.toFixed(2)}%`);
  } else if (isWeakFundamentalSpike) {
    shortScore += 1.8;
    shortReasons.push(`基本面劣質逆勢虛漲 +${changePct.toFixed(2)}%(留意逢高轉弱)`);
  }

  // 基本面劣質放空加分
  if (fsScore <= -2) {
    shortScore += 2.0;
    shortReasons.push(`基本面極度劣質(${getFsGrade(fsScore)})`);
  } else if (fsScore <= 0) {
    shortScore += 1.0;
    shortReasons.push(`基本面偏弱(${getFsGrade(fsScore)})`);
  }

  const roeVal = metricVal(info.roe);
  if (roeVal != null && roeVal < 0) {
    shortScore += 1.2;
    shortReasons.push(`ROE虧損(${(roeVal * 100).toFixed(1)}%)`);
  }

  const pmVal = metricVal(info.profit_margins);
  if (pmVal != null && pmVal < 0) {
    shortScore += 1.0;
    shortReasons.push(`淨利率為負(${(pmVal * 100).toFixed(1)}%)`);
  }

  const deVal = metricVal(info.debt_to_equity);
  if (deVal != null && deVal > 200) {
    shortScore += 1.0;
    shortReasons.push(`高負債比(${deVal.toFixed(0)}%)`);
  }

  // AI 偏空避險 (對齊 Walk-Forward Isotonic 校準勝率分位)
  if (aiAlpha.winRatePct < 50) {
    shortScore += 1.5;
    shortReasons.push(`AI量化評估偏空(勝率${aiAlpha.winRatePct.toFixed(1)}%)`);
  } else if (aiAlpha.winRatePct <= 52) {
    shortScore += 0.8;
  }

  if (shortScore >= 2.2 && shortReasons.length >= 1) {
    return {
      symbol: info.symbol,
      name,
      score: `放空評級: +${shortScore.toFixed(1)}`,
      numericScore: shortScore,
      techScore,
      compositeScore: shortScore,
      aiWinRate: aiAlpha.winRatePct,
      aiConviction: aiAlpha.convictionTier,
      desc: shortReasons.join("、"),
      fundScore: fsScore,
      mode,
    };
  }
  return null;
}

function sortScanResults(scanResults: ScanResult[], mode: "buy" | "value" | "landmine" | "short") {
  if (mode === "landmine") {
    scanResults.sort((a, b) => (a.compositeScore ?? 0) - (b.compositeScore ?? 0));
  } else if (mode === "value" || mode === "short") {
    scanResults.sort((a, b) => (b.compositeScore ?? 0) - (a.compositeScore ?? 0));
  } else {
    scanResults.sort((a, b) => b.numericScore - a.numericScore);
  }
}

export const ScannerTab: React.FC<{ onAnalyze?: (sym: string) => void }> = ({ onAnalyze }) => {
  const [theme] = useAppTheme();
  const isWarm = theme === "warm";
  const [market, setMarket] = useState("3A");
  const [results, setResults] = useState<ScanResult[]>([]);
  const [progress, setProgress] = useState(0);
  const [progressMsg, setProgressMsg] = useState("");
  const [scanning, setScanning] = useState(false);
  const [hasScanned, setHasScanned] = useState(false);
  const [stocksInitLoading, setStocksInitLoading] = useState(() => getStocksLoadingState().loading && STOCK_DB.length === 0);
  const cancelRef = useRef(false);

  useEffect(() => {
    const u1 = subscribeStocks((s) => {
      if (s.length > 0) setStocksInitLoading(false);
    });
    const u2 = subscribeStocksLoading((st) => {
      setStocksInitLoading(st.loading && STOCK_DB.length === 0);
    });
    return () => { u1(); u2(); };
  }, []);

  const startScan = useCallback(async (mode: "buy" | "value" | "landmine" | "short") => {
    setScanning(true);
    setHasScanned(true);
    cancelRef.current = false;
    setResults([]);
    setProgress(0);

    if (!STOCK_DB.length) {
      setProgressMsg("⏳ 正在連線取得最新股票清單資料中...");
      await ensureStocksLoaded();
    }

    let entries = getStockEntriesByMarket(market);
    if (mode === "short") {
      // 放空機會排除不可一般融券放空的興櫃股與 ETF
      entries = entries.filter((s) => s.market !== "興櫃" && !s.symbol.split(".")[0].startsWith("00"));
    }
    if (!entries.length) {
      setResults([]);
      setScanning(false);
      setProgressMsg(mode === "short" ? "此掃描範圍無可融券放空標的（已自動排除興櫃與 ETF）" : "此掃描範圍無符合股票");
      return;
    }

    const scanResults: ScanResult[] = [];

    if (isTauri()) {
      // ─── 桌面版：原生全並行抓取完整 1 年 K 線與基本面 ───
      const symbols = entries.map((e) => e.symbol);
      const total = symbols.length;
      const BATCH = 12;

      for (let i = 0; i < total; i += BATCH) {
        if (cancelRef.current) break;
        const chunk = symbols.slice(i, Math.min(i + BATCH, total));
        setProgressMsg(`正在即時掃描分析 ${i + 1}~${Math.min(i + BATCH, total)} / ${total} 檔...`);
        setProgress(Math.floor((i / total) * 100));
        await new Promise((r) => setTimeout(r, 20));

        try {
          const dataList: any[] = await invoke("fetch_batch_stock_data_full", { symbols: chunk, range: "1y" });
          for (const data of dataList) {
            if (cancelRef.current) break;
            const res = evaluateStockForMode(data, mode);
            if (res) scanResults.push(res);
          }
          sortScanResults(scanResults, mode);
          setResults([...scanResults]);
        } catch (err) {
          console.error("Scanner error:", err);
        }
      }
    } else {
      // ─── 網頁版兩階段漏斗：階段 1 財報＋盤中即時報價初篩 → 階段 2 Top 24 補抓 1 年真實 K 線 ───
      const fundamentalsMap = twseFundamentals as Record<string, any>;
      setProgressMsg(`階段 1/2：載入 ${entries.length} 檔基本面與財報初篩...`);
      setProgress(8);

      const stage1Items = entries.map((entry) => {
        const info = buildWebBaseInfo(entry, fundamentalsMap);
        const fs = computeFundamentalScore(info);
        const pe = metricVal(info.tw_pe ?? info.pe);
        const pb = metricVal(info.pb);
        const dyRaw = metricVal(info.dividend_yield);
        const dy = dyRaw != null ? (dyRaw > 1 ? dyRaw / 100 : dyRaw) : undefined;
        const roe = metricVal(info.roe) ?? 0;
        const rev = metricVal(info.revenue_growth) ?? 0;
        const pm = metricVal(info.profit_margins) ?? 0;
        const de = metricVal(info.debt_to_equity) ?? 0;

        let preScore = 0;
        if (mode === "buy") {
          preScore = fs.score + (roe >= 0.12 ? 1.5 : 0) + (rev >= 0.08 ? 1.0 : 0);
        } else if (mode === "value") {
          const hasVal = (pe != null && pe > 0 && pe <= 20) || (pb != null && pb > 0 && pb <= 2.5) || (dy != null && dy >= 0.04);
          preScore = fs.score >= 4 && hasVal ? fs.score + (pe != null && pe > 0 && pe <= 15 ? 2 : 0) + (dy != null && dy >= 0.05 ? 1.5 : 0) : -99;
        } else if (mode === "landmine") {
          preScore = -fs.score + (roe < 0 ? 2 : 0) + (pm < 0 ? 2 : 0) + (de > 250 ? 2 : 0);
        } else {
          preScore = -fs.score + (roe < 0 ? 1.5 : 0) + (pm < 0 ? 1.5 : 0) + (de > 200 ? 1.2 : 0);
        }
        return { entry, info, preScore, liveCurP: 0, livePrevP: 0 };
      });

      // 排序初篩候選，取前 80 檔做批次即時報價更新（單次 API 呼叫 20 檔，極快不觸發限流）
      stage1Items.sort((a, b) => b.preScore - a.preScore);
      const quotePool = stage1Items.filter((x) => (mode === "value" ? x.preScore > -50 : true)).slice(0, 80);

      const QUOTE_BATCH = 20;
      for (let i = 0; i < quotePool.length; i += QUOTE_BATCH) {
        if (cancelRef.current) break;
        const batch = quotePool.slice(i, i + QUOTE_BATCH);
        setProgressMsg(`階段 1/2：取得盤中即時報價 ${i + 1}~${Math.min(i + QUOTE_BATCH, quotePool.length)} / ${quotePool.length} 檔...`);
        setProgress(10 + Math.floor((i / Math.max(quotePool.length, 1)) * 25));
        try {
          const quotes = await stockService.getBatchStockData(batch.map((b) => b.entry.symbol));
          const qMap = new Map(quotes.map((q) => [q.info.symbol, q]));
          for (const item of batch) {
            const q = qMap.get(item.entry.symbol);
            if (!q) continue;
            const liveP = metricVal(q.info.current_price);
            const livePrev = metricVal(q.info.previous_close);
            if (liveP != null && liveP > 0) {
              item.liveCurP = liveP;
              item.livePrevP = livePrev != null && livePrev > 0 ? livePrev : liveP;
              item.info.current_price = mkYahoo(item.liveCurP);
              item.info.previous_close = mkYahoo(item.livePrevP);
              const chg = item.livePrevP > 0 ? ((item.liveCurP - item.livePrevP) / item.livePrevP) * 100 : 0;
              if (mode === "buy") item.preScore += chg * 0.4;
              else if (mode === "value") item.preScore -= chg * 0.25;
              else if (mode === "landmine" || mode === "short") item.preScore -= chg * 0.4;
            }
          }
        } catch (err) {
          console.warn("Web stage 1 batch quote error:", err);
        }
      }

      quotePool.sort((a, b) => b.preScore - a.preScore);
      const STAGE2_LIMIT = Math.min(quotePool.length, 24);
      const stage2Candidates = quotePool.slice(0, STAGE2_LIMIT);

      // 階段 2：節流抓取 Top 24 候選股的真實 1 年日 K 線（每批 3 檔、間隔 250ms）
      const KLINE_BATCH = 3;
      for (let i = 0; i < stage2Candidates.length; i += KLINE_BATCH) {
        if (cancelRef.current) break;
        const batch = stage2Candidates.slice(i, i + KLINE_BATCH);
        setProgressMsg(`階段 2/2：深度抓取消化 1 年 K 線技術指標 ${i + 1}~${Math.min(i + KLINE_BATCH, stage2Candidates.length)} / ${stage2Candidates.length} 檔...`);
        setProgress(35 + Math.floor((i / Math.max(stage2Candidates.length, 1)) * 65));

        const fetched = await Promise.all(
          batch.map(async (item) => {
            let liveOhlcv: OhlcvData | null = null;
            try {
              const fullData = await stockService.getStockData(item.entry.symbol, "1y");
              if (fullData?.ohlcv && fullData.ohlcv.close.length >= 20) {
                liveOhlcv = fullData.ohlcv;
                const lp = metricVal(fullData.info?.current_price) ?? liveOhlcv.close[liveOhlcv.close.length - 1];
                const lprev =
                  metricVal(fullData.info?.previous_close) ??
                  (liveOhlcv.close.length >= 2 ? liveOhlcv.close[liveOhlcv.close.length - 2] : lp);
                if (lp > 0) {
                  item.info.current_price = mkYahoo(lp);
                  item.info.previous_close = mkYahoo(lprev > 0 ? lprev : lp);
                }
              }
            } catch {
              // 單檔抓取逾時則沿用階段 1 報價與基本面
            }
            return { info: item.info, ohlcv: liveOhlcv };
          })
        );

        for (const itemData of fetched) {
          if (cancelRef.current) break;
          const res = evaluateStockForMode(itemData, mode);
          if (res) scanResults.push(res);
        }
        sortScanResults(scanResults, mode);
        setResults([...scanResults]);

        if (i + KLINE_BATCH < stage2Candidates.length && !cancelRef.current) {
          await new Promise((r) => setTimeout(r, 250));
        }
      }
    }

    setProgress(100);
    setProgressMsg(`掃描完成！共找到 ${scanResults.length} 檔`);
    setScanning(false);
  }, [market]);

  const stopScan = () => { cancelRef.current = true; };

  const exportHtml = async () => {
    try {
      const modeName = results[0]?.mode === "buy" ? "多頭掃描" : results[0]?.mode === "value" ? "價值尋寶" : results[0]?.mode === "landmine" ? "地雷警示" : "放空機會";
      const title = `AI 智慧選股 - ${modeName}結果`;
      const filename = `scan_${results[0]?.mode || "results"}.html`;
      const htmlContent = await exportToHtmlFile(title, results, "scanner");
      const savedPath = await invoke("export_txt_file", { filename, content: htmlContent });
      alert(`選股名單匯出成功！已產生精美網頁檔案！\n已儲存至您的【下載】資料夾：\n${savedPath}`);
    } catch (err) {
      alert(`匯出失敗: ${err}`);
    }
  };

  const badgeMode = (r: ScanResult) => {
    if (r.mode === "buy") return <span className="badge badge-green">多頭</span>;
    if (r.mode === "value") return <span className="badge badge-blue">價值</span>;
    if (r.mode === "short") return <span className="badge" style={{ backgroundColor: "#ab47bc", color: "#ffffff", fontWeight: "bold" }}>📉 放空機會</span>;
    const isFundMine = r.fundScore !== undefined && r.fundScore < -2;
    const isDoubleMine = isFundMine && (r.numericScore <= -1.5);
    if (isDoubleMine) return <span className="badge" style={{ backgroundColor: "#d50000", color: "#ffffff", fontWeight: "bold" }}>💥 雙重地雷</span>;
    if (isFundMine) return <span className="badge" style={{ backgroundColor: "#ff5252", color: "#ffffff", fontWeight: "bold" }}>💣 基本地雷</span>;
    return <span className="badge badge-red">⚠️ 技術地雷</span>;
  };

  return (
    <div className="scan-layout">
      <div className="scan-controls">
        <div className="scan-controls-row" style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div style={{ display: "flex", alignItems: "center", flex: 1, marginRight: "12px" }}>
            <span className="scan-label">掃描範圍：</span>
            <select className="select-field" value={market} onChange={(e) => setMarket(e.target.value)} style={{ flex: 1 }}>
              {MARKETS.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
            </select>
          </div>
          <HardwareBadge showDetail={true} />
        </div>
        <div className="scan-controls-row">
          <button className="btn btn-success" onClick={() => startScan("buy")} disabled={scanning}>📈 多頭掃描</button>
          <button className="btn btn-primary" onClick={() => startScan("value")} disabled={scanning}>💎 價值尋寶</button>
          <button className="btn btn-danger" onClick={() => startScan("landmine")} disabled={scanning}>⚠️ 地雷警示</button>
          <button className="btn" style={{ backgroundColor: "#ab47bc", color: "white" }} onClick={() => startScan("short")} disabled={scanning}>📉 放空機會</button>
          {scanning && <button className="btn btn-outline" onClick={stopScan}>⏹ 停止</button>}
          {!scanning && results.length > 0 && (
            <button className="btn btn-outline" onClick={exportHtml}>📤 匯出精美名單</button>
          )}
          <div className="progress-bar" style={{ marginLeft: "8px" }}>
            <div className="progress-bar-fill" style={{ width: `${progress}%` }} />
          </div>
          <span className="progress-label">{progressMsg}</span>
        </div>
      </div>

      <div className="scan-table-wrap">
        {results.length === 0 && !scanning ? (
          <div className="empty-state" style={{ height: "100%" }}>
            <div className="empty-icon">{stocksInitLoading ? "⏳" : "🔍"}</div>
            <div className="empty-text">
              {stocksInitLoading
                ? "正在連線取得台股清單資料中，請稍候..."
                : hasScanned
                ? "本次掃描完成，此範圍內目前無符合該模式條件之標的"
                : "選擇掃描範圍，點選上方按鈕開始選股"}
            </div>
          </div>
        ) : results.length === 0 && scanning ? (
          <div className="empty-state" style={{ height: "100%" }}>
            <div className="empty-icon">⏳</div>
            <div className="empty-text" style={{ color: isWarm ? "#0284c7" : "#38bdf8", fontWeight: 700 }}>
              {progressMsg || "正在連線取得股票資料並分析中..."}
            </div>
          </div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>模式</th>
                <th>代碼</th>
                <th>名稱</th>
                <th>🧠 AI 勝率</th>
                <th>評分</th>
                <th>訊號摘要</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {results.map((r, i) => {
                const isFundMine = r.fundScore !== undefined && r.fundScore < -2;
                const isDoubleMine = isFundMine && (r.numericScore <= -1.5);
                const isShort = r.mode === "short";
                const isValue = r.mode === "value";
                const rowBg = isDoubleMine 
                  ? "rgba(213, 0, 0, 0.08)" 
                  : isFundMine 
                  ? "rgba(255, 82, 82, 0.05)" 
                  : isShort
                  ? "rgba(171, 71, 188, 0.08)"
                  : isValue
                  ? "rgba(33, 150, 243, 0.08)"
                  : undefined;
                return (
                  <tr key={`${r.symbol}-${i}`} style={rowBg ? { backgroundColor: rowBg } : undefined}>
                    <td>{badgeMode(r)}</td>
                    <td style={{ color: "var(--accent-blue)", fontWeight: 600 }}>{r.symbol.split(".")[0]}</td>
                    <td>
                      {r.name}
                      {isMsciTaiwanStock(r.symbol) && (
                        <span style={{ marginLeft: "5px", fontSize: "0.66rem", padding: "1px 5px", borderRadius: "8px", background: isWarm ? "rgba(2, 132, 199, 0.12)" : "rgba(56, 189, 248, 0.18)", color: isWarm ? "#0369a1" : "#38bdf8", fontWeight: 700 }}>
                          MSCI
                        </span>
                      )}
                    </td>
                    <td>
                      {r.aiWinRate !== undefined ? (
                        <div>
                          <span style={{ fontWeight: 700, color: r.aiWinRate >= 56 ? (isWarm ? "#0284c7" : "#38bdf8") : r.aiWinRate >= 54 ? "#c084fc" : r.aiWinRate < 50 ? "#ef4444" : (isWarm ? "#b45309" : "#facc15") }}>
                            {r.aiWinRate.toFixed(1)}%
                          </span>
                          <div style={{ fontSize: "0.70rem", color: "var(--text-muted)" }}>{r.aiConviction}</div>
                        </div>
                      ) : (
                        <span style={{ color: "var(--text-muted)" }}>-</span>
                      )}
                    </td>
                    <td>
                      {r.mode === "landmine" && r.compositeScore !== undefined ? (
                        <>
                          <span style={{ color: (r.compositeScore ?? 0) < -3 ? "#ff1744" : "#ff7043", fontWeight: 700 }}>
                            綜合: {r.compositeScore != null && !isNaN(r.compositeScore) ? r.compositeScore.toFixed(1) : "-"}分
                          </span>
                          <div style={{ fontSize: "0.72rem", color: "var(--text-muted)", marginTop: "2px" }}>
                            技術: {r.numericScore != null && !isNaN(r.numericScore) ? r.numericScore.toFixed(1) : "-"} | 基本: {r.fundScore ?? 0} ({getFsGrade(r.fundScore ?? 0)})
                          </div>
                        </>
                      ) : r.mode === "short" && r.compositeScore !== undefined ? (
                        <>
                          <span style={{ color: "#ab47bc", fontWeight: 700 }}>
                            放空評估: +{r.compositeScore != null && !isNaN(r.compositeScore) ? r.compositeScore.toFixed(1) : "-"}
                          </span>
                          <div style={{ fontSize: "0.72rem", color: "var(--text-muted)", marginTop: "2px" }}>
                            技術: {r.techScore != null && !isNaN(r.techScore) ? r.techScore.toFixed(1) : "-"} | 基本: {r.fundScore ?? 0} ({getFsGrade(r.fundScore ?? 0)})
                          </div>
                        </>
                      ) : r.mode === "value" && r.compositeScore !== undefined ? (
                        <>
                          <span style={{ color: "var(--accent-blue)", fontWeight: 700 }}>
                            尋寶指數: +{r.compositeScore != null && !isNaN(r.compositeScore) ? r.compositeScore.toFixed(1) : "-"}
                          </span>
                          <div style={{ fontSize: "0.72rem", color: "var(--text-muted)", marginTop: "2px" }}>
                            基本: {r.fundScore ?? 0} ({getFsGrade(r.fundScore ?? 0)}) | 技術: {r.numericScore != null && !isNaN(r.numericScore) ? r.numericScore.toFixed(1) : "-"}
                          </div>
                        </>
                      ) : (
                        <span style={{ color: r.numericScore >= 0 ? "var(--accent-red)" : "var(--accent-green)", fontWeight: 600 }}>
                          {r.score}
                        </span>
                      )}
                    </td>
                    <td style={{ fontSize: "0.8rem" }}>
                      {r.mode === "landmine" ? (
                        <>
                          {r.techRisks && r.techRisks.length > 0 && (
                            <div style={{ marginBottom: "4px" }}>
                              <span style={{ color: "#ff7043", fontWeight: 600 }}>📉 技術面：</span>
                              <span style={{ color: "#ff7043" }}>{r.techRisks.join("、")}</span>
                            </div>
                          )}
                          {r.fundRisks && r.fundRisks.length > 0 && (
                            <div>
                              <span style={{ color: "#ffab40", fontWeight: 600 }}>💰 財務面：</span>
                              <span style={{ color: "#ffab40" }}>{r.fundRisks.join(" | ")}</span>
                            </div>
                          )}
                        </>
                      ) : (
                        <span style={{ color: "var(--text-secondary)" }}>{r.desc}</span>
                      )}
                    </td>
                    <td>
                      <div style={{ display: "flex", gap: "6px" }}>
                        <button className="btn btn-outline btn-sm" onClick={() => onAnalyze?.(r.symbol)}>
                          詳細分析
                        </button>
                        <AddToWatchlistBtn symbol={r.symbol} />
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};
