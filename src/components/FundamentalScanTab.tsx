import { AddToWatchlistBtn } from "./AddToWatchlistBtn";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { stockService } from "../services";
import { getFsGrade, StockInfoFull } from "../utils/analysis";
import { exportToHtmlFile } from "../utils/exportHtml";
import { useAppTheme } from "../utils/theme";
import { isTauri, mkMops } from "../utils/platform";
import { metricVal } from "../utils/aiAlphaModel";
import twseFundamentals from "../utils/twse_mops_fundamentals.json";
import { getCachedStocks, subscribeStocks, ensureStocksLoaded, getStocksLoadingState, subscribeStocksLoading, StockEntry } from "../utils/stocks";
import { isMsciTaiwanStock } from "../utils/msciTaiwan";

interface FsResult {
  symbol: string;
  name: string;
  score: number;
  grade: string;
  roe?: number;
  pe?: number;
  pb?: number;
  dy?: number;
  reasons: string[];
  warnings: string[];
}

type SortKey = "score" | "roe" | "pe" | "pb" | "dy";

let STOCK_DB: StockEntry[] = getCachedStocks();
subscribeStocks((stocks) => {
  STOCK_DB = stocks;
});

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

interface FilterPreset {
  id: string;
  label: string;
  minRoe: number;
  minGm: number;
  minNm: number;
  maxPe: number;
  maxPb: number;
  minDy: number;
  minCr: number;
  maxDe: number;
  minScore: number;
  fcfPositive: boolean;
  requireEpsPositive: boolean;
  requireGrowth: boolean;
  strictMissing: boolean;
}

const PRESETS: FilterPreset[] = [
  {
    id: "moat",
    label: "💎 巴菲特護城河",
    minRoe: 15,
    minGm: 30,
    minNm: 10,
    maxPe: 25,
    maxPb: 5,
    minDy: 2,
    minCr: 1.2,
    maxDe: 120,
    minScore: 6,
    fcfPositive: true,
    requireEpsPositive: true,
    requireGrowth: false,
    strictMissing: true,
  },
  {
    id: "dividend",
    label: "💰 高息存股",
    minRoe: 8,
    minGm: 15,
    minNm: 5,
    maxPe: 20,
    maxPb: 2.5,
    minDy: 4.5,
    minCr: 1.0,
    maxDe: 200,
    minScore: 4,
    fcfPositive: false,
    requireEpsPositive: true,
    requireGrowth: false,
    strictMissing: true,
  },
  {
    id: "growth",
    label: "🚀 高成長績優",
    minRoe: 12,
    minGm: 25,
    minNm: 8,
    maxPe: 35,
    maxPb: 8,
    minDy: 0,
    minCr: 1.2,
    maxDe: 150,
    minScore: 5,
    fcfPositive: false,
    requireEpsPositive: true,
    requireGrowth: true,
    strictMissing: true,
  },
  {
    id: "relaxed",
    label: "⚖️ 寬鬆全覽",
    minRoe: 5,
    minGm: 10,
    minNm: 0,
    maxPe: 60,
    maxPb: 15,
    minDy: 0,
    minCr: 0.8,
    maxDe: 350,
    minScore: 2,
    fcfPositive: false,
    requireEpsPositive: false,
    requireGrowth: false,
    strictMissing: false,
  },
];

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

function buildWebInfo(entry: StockEntry, fundamentalsMap: Record<string, any>): StockInfoFull {
  const code = entry.symbol.split(".")[0];
  const p = fundamentalsMap[code] || {};
  const dyRaw =
    safeNum(p.dividend_yield) ??
    (safeNum(p.dividend_yield_pct) != null ? safeNum(p.dividend_yield_pct)! / 100 : undefined);

  return {
    symbol: entry.symbol,
    name: p.name || entry.name || code,
    pe: safeNum(p.pe) != null ? mkMops(safeNum(p.pe)!) : undefined,
    tw_pe: safeNum(p.tw_pe ?? p.pe) != null ? mkMops(safeNum(p.tw_pe ?? p.pe)!) : undefined,
    pb: safeNum(p.pb) != null ? mkMops(safeNum(p.pb)!) : undefined,
    dividend_yield: dyRaw != null ? mkMops(dyRaw) : undefined,
    eps: safeNum(p.eps) != null ? mkMops(safeNum(p.eps)!) : undefined,
    roe: safeNum(p.roe) != null ? mkMops(safeNum(p.roe)!) : undefined,
    gross_margins: safeNum(p.gross_margins) != null ? mkMops(safeNum(p.gross_margins)!) : undefined,
    profit_margins: safeNum(p.profit_margins) != null ? mkMops(safeNum(p.profit_margins)!) : undefined,
    revenue_growth: safeNum(p.revenue_growth) != null ? mkMops(safeNum(p.revenue_growth)!) : undefined,
    earnings_growth: safeNum(p.earnings_growth) != null ? mkMops(safeNum(p.earnings_growth)!) : undefined,
    current_ratio: safeNum(p.current_ratio) != null ? mkMops(safeNum(p.current_ratio)!) : undefined,
    debt_to_equity: safeNum(p.debt_to_equity) != null ? mkMops(safeNum(p.debt_to_equity)!) : undefined,
    free_cashflow: safeNum(p.free_cashflow) != null ? mkMops(safeNum(p.free_cashflow)!) : undefined,
  };
}

interface CriteriaConfig {
  minRoe: number;
  minGm: number;
  minNm: number;
  maxPe: number;
  maxPb: number;
  minDy: number;
  minCr: number;
  maxDe: number;
  minScore: number;
  fcfPositive: boolean;
  requireEpsPositive: boolean;
  requireGrowth: boolean;
  strictMissing: boolean;
}

function evaluateFundamentalInfo(info: StockInfoFull, cfg: CriteriaConfig): FsResult | null {
  const name = info.name || info.symbol;
  let score = 0;
  const reasons: string[] = [];
  const warnings: string[] = [];

  const roe = metricVal(info.roe);
  if (roe != null) {
    if (roe < cfg.minRoe / 100) return null;
    reasons.push(`ROE ${(roe * 100).toFixed(1)}%✓`);
    score += roe >= 0.15 ? 2 : 1;
  } else {
    if (cfg.strictMissing && cfg.minRoe > 0) return null;
    warnings.push("ROE(無數據)");
  }

  const gm = metricVal(info.gross_margins);
  if (gm != null) {
    if (gm < cfg.minGm / 100) return null;
    reasons.push(`毛利率 ${(gm * 100).toFixed(1)}%✓`);
    score += gm >= 0.30 ? 1 : 0;
  } else {
    if (cfg.strictMissing && cfg.minGm > 0) return null;
    warnings.push("毛利率(無數據)");
  }

  const nm = metricVal(info.profit_margins);
  if (nm != null) {
    if (nm < cfg.minNm / 100) return null;
    reasons.push(`淨利率 ${(nm * 100).toFixed(1)}%✓`);
    score += nm >= 0.10 ? 1 : 0;
  } else {
    if (cfg.strictMissing && cfg.minNm > 0) return null;
    warnings.push("淨利率(無數據)");
  }

  const rg = metricVal(info.revenue_growth);
  if (rg != null) {
    if (cfg.requireGrowth && rg < 0) return null;
    if (rg >= 0) {
      reasons.push(`營收YoY +${(rg * 100).toFixed(1)}%✓`);
      score += rg >= 0.10 ? 1 : 0;
    } else {
      warnings.push(`營收YoY ${(rg * 100).toFixed(1)}%`);
    }
  } else {
    if (cfg.requireGrowth) return null;
  }

  const eg = metricVal(info.earnings_growth);
  if (eg != null) {
    if (cfg.requireGrowth && eg <= 0) return null;
    if (eg > 0) {
      reasons.push(`盈餘成長 +${(eg * 100).toFixed(1)}%✓`);
      score += 1;
    } else {
      warnings.push(`盈餘成長 ${(eg * 100).toFixed(1)}%`);
    }
  } else {
    if (cfg.requireGrowth) return null;
  }

  const eps = metricVal(info.eps);
  if (eps != null) {
    if (cfg.requireEpsPositive && eps <= 0) return null;
    if (eps > 0) {
      reasons.push(`EPS ${eps.toFixed(2)}✓`);
      score += 1;
    } else {
      warnings.push(`EPS ${eps.toFixed(2)}`);
    }
  } else {
    if (cfg.strictMissing && cfg.requireEpsPositive) return null;
    warnings.push("EPS(無數據)");
  }

  const pe = metricVal(info.tw_pe ?? info.pe);
  if (pe != null && pe > 0) {
    if (cfg.maxPe > 0 && pe > cfg.maxPe) return null;
    reasons.push(`PE ${pe.toFixed(1)}✓`);
    score += pe > 5 && pe <= 20 ? 1 : 0;
  } else {
    if (cfg.strictMissing && cfg.maxPe > 0 && cfg.maxPe < 999) return null;
    warnings.push("PE(無數據)");
  }

  const pb = metricVal(info.tw_pb ?? info.pb);
  if (pb != null && pb > 0) {
    if (cfg.maxPb > 0 && pb > cfg.maxPb) return null;
    reasons.push(`PB ${pb.toFixed(2)}✓`);
    score += pb <= 2 ? 1 : 0;
  } else {
    if (cfg.strictMissing && cfg.maxPb > 0 && cfg.maxPb < 999) return null;
    warnings.push("PB(無數據)");
  }

  const dyRaw = metricVal(info.tw_yield ?? info.dividend_yield);
  const dy = dyRaw != null ? (dyRaw > 1 ? dyRaw / 100 : dyRaw) : undefined;
  if (dy != null) {
    if (dy < cfg.minDy / 100) return null;
    if (dy > 0) {
      reasons.push(`殖利率 ${(dy * 100).toFixed(1)}%✓`);
      score += dy >= 0.04 ? 1 : 0;
    }
  } else {
    if (cfg.minDy > 0) return null;
  }

  const cr = metricVal(info.current_ratio);
  if (cr != null) {
    if (cr < cfg.minCr) return null;
    reasons.push(`流動比 ${cr.toFixed(2)}✓`);
    score += cr >= 1.5 ? 1 : 0;
  } else {
    if (cfg.strictMissing && cfg.minCr > 0) return null;
    warnings.push("流動比(無數據)");
  }

  const de = metricVal(info.debt_to_equity);
  if (de != null) {
    if (cfg.maxDe > 0 && de > cfg.maxDe) return null;
    reasons.push(`負債比 ${de.toFixed(0)}%✓`);
    score += de <= 50 ? 1 : 0;
  } else {
    if (cfg.strictMissing && cfg.maxDe > 0 && cfg.maxDe < 9999) return null;
    warnings.push("負債比(無數據)");
  }

  const fcf = metricVal(info.free_cashflow);
  if (fcf != null) {
    if (cfg.fcfPositive && fcf <= 0) return null;
    if (fcf > 0) {
      reasons.push("自由現金流✓");
      score += 2;
    } else {
      warnings.push("自由現金流負✗");
    }
  } else {
    if (cfg.fcfPositive) return null;
    warnings.push("自由現金(無數據)");
  }

  if (score < cfg.minScore) return null;

  return {
    symbol: info.symbol,
    name,
    score,
    grade: getFsGrade(score),
    roe: roe ?? undefined,
    pe: pe != null && pe > 0 ? pe : undefined,
    pb: pb != null && pb > 0 ? pb : undefined,
    dy: dy ?? undefined,
    reasons,
    warnings,
  };
}

export const FundamentalScanTab: React.FC<{ onAnalyze?: (sym: string) => void }> = ({ onAnalyze }) => {
  const [theme] = useAppTheme();
  const isWarm = theme === "warm";
  const [market, setMarket] = useState("3A");
  const [minRoe, setMinRoe] = useState(10);
  const [minGm, setMinGm] = useState(20);
  const [minNm, setMinNm] = useState(5);
  const [maxPe, setMaxPe] = useState(40);
  const [maxPb, setMaxPb] = useState(10);
  const [minDy, setMinDy] = useState(0);
  const [minCr, setMinCr] = useState(1.0);
  const [maxDe, setMaxDe] = useState(300);
  const [minScore, setMinScore] = useState(4);
  const [fcfPositive, setFcfPositive] = useState(false);
  const [requireEpsPositive, setRequireEpsPositive] = useState(true);
  const [requireGrowth, setRequireGrowth] = useState(false);
  const [strictMissing, setStrictMissing] = useState(true);
  const [activePreset, setActivePreset] = useState<string>("");

  const [results, setResults] = useState<FsResult[]>([]);
  const [sortKey, setSortKey] = useState<SortKey>("score");
  const [sortAsc, setSortAsc] = useState(false);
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

  const applyPreset = (p: FilterPreset) => {
    setMinRoe(p.minRoe);
    setMinGm(p.minGm);
    setMinNm(p.minNm);
    setMaxPe(p.maxPe);
    setMaxPb(p.maxPb);
    setMinDy(p.minDy);
    setMinCr(p.minCr);
    setMaxDe(p.maxDe);
    setMinScore(p.minScore);
    setFcfPositive(p.fcfPositive);
    setRequireEpsPositive(p.requireEpsPositive);
    setRequireGrowth(p.requireGrowth);
    setStrictMissing(p.strictMissing);
    setActivePreset(p.id);
  };

  const handleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortAsc((prev) => !prev);
    } else {
      setSortKey(key);
      // PE / PB 預設由小到大（越便宜越前面），其餘由大到小
      setSortAsc(key === "pe" || key === "pb");
    }
  };

  const sortedResults = useMemo(() => {
    const arr = [...results];
    arr.sort((a, b) => {
      const av = a[sortKey];
      const bv = b[sortKey];
      if (av == null && bv == null) return b.score - a.score;
      if (av == null) return 1;
      if (bv == null) return -1;
      return sortAsc ? av - bv : bv - av;
    });
    return arr;
  }, [results, sortKey, sortAsc]);

  const startScan = async () => {
    setScanning(true);
    setHasScanned(true);
    cancelRef.current = false;
    setResults([]);
    setProgress(0);

    if (!STOCK_DB.length) {
      setProgressMsg("⏳ 正在連線取得最新股票清單資料中...");
      await ensureStocksLoaded();
    }

    const entries = getStockEntriesByMarket(market);
    if (!entries.length) {
      setResults([]);
      setScanning(false);
      setProgressMsg("此掃描範圍無符合股票");
      return;
    }

    const cfg: CriteriaConfig = {
      minRoe,
      minGm,
      minNm,
      maxPe,
      maxPb,
      minDy,
      minCr,
      maxDe,
      minScore,
      fcfPositive,
      requireEpsPositive,
      requireGrowth,
      strictMissing,
    };

    const scanResults: FsResult[] = [];

    if (!isTauri()) {
      // ─── 網頁版極速財報掃描：直接以 MOPS/TWSE 財報庫全量運算（免抓無用 K 線）───
      const fundamentalsMap = twseFundamentals as Record<string, any>;
      const total = entries.length;
      const CHUNK = 200;
      for (let i = 0; i < total; i += CHUNK) {
        if (cancelRef.current) break;
        const slice = entries.slice(i, Math.min(i + CHUNK, total));
        setProgressMsg(`極速掃描財報基本面 ${i + 1}~${Math.min(i + CHUNK, total)} / ${total} 檔...`);
        setProgress(Math.floor((i / total) * 100));

        for (const entry of slice) {
          const info = buildWebInfo(entry, fundamentalsMap);
          const res = evaluateFundamentalInfo(info, cfg);
          if (res) scanResults.push(res);
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      scanResults.sort((a, b) => b.score - a.score);
      setResults([...scanResults]);
    } else {
      // ─── 桌面版：原生分批抓取基本面（改用輕量 1mo 減少網路負載）───
      const symbols = entries.map((e) => e.symbol);
      const total = symbols.length;
      const BATCH = 16;

      for (let i = 0; i < total; i += BATCH) {
        if (cancelRef.current) break;
        const chunk = symbols.slice(i, Math.min(i + BATCH, total));
        setProgressMsg(`正在即時分析基本面數據 ${i + 1}~${Math.min(i + BATCH, total)} / ${total} 檔...`);
        setProgress(Math.floor((i / total) * 100));
        await new Promise((r) => setTimeout(r, 20));

        try {
          const dataList = await stockService.getBatchStockDataFull(chunk, "1mo");
          for (const data of dataList) {
            if (cancelRef.current) break;
            const info: StockInfoFull = data.info as StockInfoFull;
            const res = evaluateFundamentalInfo(info, cfg);
            if (res) scanResults.push(res);
          }
          scanResults.sort((a, b) => b.score - a.score);
          setResults([...scanResults]);
        } catch (err) {
          console.error("Batch scan error:", err);
        }
      }
    }

    setProgress(100);
    setProgressMsg(`掃描完成！共 ${scanResults.length} 檔入選`);
    setScanning(false);
  };

  const exportHtml = async () => {
    try {
      const title = `基本面選股結果 (最低評分門檻: ${minScore}分)`;
      const filename = `scan_fundamental.html`;
      const htmlContent = await exportToHtmlFile(title, sortedResults, "fundamental");
      const savedPath = await stockService.exportTxtFile(filename, htmlContent);
      alert(`選股名單匯出成功！已產生精美網頁檔案！\n已儲存至您的【下載】資料夾：\n${savedPath}`);
    } catch (err) {
      alert(`匯出失敗: ${err}`);
    }
  };

  const sortIndicator = (key: SortKey) => {
    if (sortKey !== key) return " ↕";
    return sortAsc ? " ↑" : " ↓";
  };

  return (
    <div className="scan-layout">
      <div className="scan-controls">
        <div className="scan-controls-row" style={{ flexWrap: "wrap", gap: "8px" }}>
          <span className="scan-label">掃描範圍：</span>
          <select className="select-field" value={market} onChange={(e) => setMarket(e.target.value)} style={{ flex: 1, minWidth: "220px" }}>
            {MARKETS.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
          </select>
          <span className="scan-label" style={{ marginLeft: "6px" }}>一鍵模板：</span>
          {PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              className={`btn btn-sm ${activePreset === p.id ? "btn-primary" : "btn-outline"}`}
              onClick={() => applyPreset(p)}
              disabled={scanning}
            >
              {p.label}
            </button>
          ))}
        </div>
        <div className="criteria-grid" style={{ padding: "8px 0" }}>
          {[
            { label: "ROE 最低 (%)", val: minRoe, set: (v: number) => { setMinRoe(v); setActivePreset(""); } },
            { label: "毛利率 最低 (%)", val: minGm, set: (v: number) => { setMinGm(v); setActivePreset(""); } },
            { label: "淨利率 最低 (%)", val: minNm, set: (v: number) => { setMinNm(v); setActivePreset(""); } },
            { label: "PE 上限", val: maxPe, set: (v: number) => { setMaxPe(v); setActivePreset(""); } },
            { label: "PB 上限", val: maxPb, set: (v: number) => { setMaxPb(v); setActivePreset(""); } },
            { label: "殖利率 最低 (%)", val: minDy, set: (v: number) => { setMinDy(v); setActivePreset(""); }, step: 0.5 },
            { label: "流動比率 最低", val: minCr, set: (v: number) => { setMinCr(v); setActivePreset(""); }, step: 0.1 },
            { label: "負債/權益比 上限 (%)", val: maxDe, set: (v: number) => { setMaxDe(v); setActivePreset(""); } },
            { label: "最低評分門檻", val: minScore, set: (v: number) => { setMinScore(v); setActivePreset(""); } },
          ].map(({ label, val, set, step }) => (
            <div className="criteria-item" key={label}>
              <span className="criteria-label">{label}</span>
              <input
                type="number"
                className="criteria-input"
                value={val}
                step={step ?? 1}
                onChange={(e) => set(parseFloat(e.target.value) || 0)}
              />
            </div>
          ))}
        </div>
        <div className="scan-controls-row" style={{ flexWrap: "wrap", gap: "10px" }}>
          <button className="btn btn-primary" onClick={startScan} disabled={scanning}>🔍 開始基本面選股</button>
          <label style={{ display: "flex", alignItems: "center", gap: "5px", cursor: "pointer", fontSize: "0.82rem" }}>
            <input type="checkbox" checked={requireEpsPositive} onChange={(e) => { setRequireEpsPositive(e.target.checked); setActivePreset(""); }} />
            排除虧損股 (EPS &gt; 0)
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: "5px", cursor: "pointer", fontSize: "0.82rem" }}>
            <input type="checkbox" checked={requireGrowth} onChange={(e) => { setRequireGrowth(e.target.checked); setActivePreset(""); }} />
            要求營收與盈餘正成長
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: "5px", cursor: "pointer", fontSize: "0.82rem" }}>
            <input type="checkbox" checked={fcfPositive} onChange={(e) => { setFcfPositive(e.target.checked); setActivePreset(""); }} />
            自由現金流為正
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: "5px", cursor: "pointer", fontSize: "0.82rem" }} title="開啟時，若個股缺少您已設定門檻之財報欄位將直接排除，避免缺值混水摸魚">
            <input type="checkbox" checked={strictMissing} onChange={(e) => { setStrictMissing(e.target.checked); setActivePreset(""); }} />
            嚴格模式 (缺值排除)
          </label>
          {scanning && <button className="btn btn-outline" onClick={() => { cancelRef.current = true; }}>⏹ 停止</button>}
          {!scanning && results.length > 0 && (
            <button className="btn btn-outline" onClick={exportHtml}>📤 匯出精美名單</button>
          )}
          <div className="progress-bar"><div className="progress-bar-fill" style={{ width: `${progress}%` }} /></div>
          <span className="progress-label">{progressMsg}</span>
        </div>
      </div>
      <div className="scan-table-wrap">
        {sortedResults.length === 0 && !scanning ? (
          <div className="empty-state" style={{ height: "100%" }}>
            <div className="empty-icon">{stocksInitLoading ? "⏳" : "📊"}</div>
            <div className="empty-text">
              {stocksInitLoading
                ? "正在連線取得台股清單資料中，請稍候..."
                : hasScanned
                ? "本次掃描完成，目前無符合設定財報條件之標的（可點選「⚖️ 寬鬆全覽」或放寬條件重試）"
                : "選擇一鍵模板或調整篩選條件後開始掃描"}
            </div>
          </div>
        ) : sortedResults.length === 0 && scanning ? (
          <div className="empty-state" style={{ height: "100%" }}>
            <div className="empty-icon">⏳</div>
            <div className="empty-text" style={{ color: isWarm ? "#0284c7" : "#38bdf8", fontWeight: 700 }}>
              {progressMsg || "正在連線取得財報資料並分析中..."}
            </div>
          </div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>代碼</th>
                <th>名稱</th>
                <th style={{ cursor: "pointer", userSelect: "none" }} onClick={() => handleSort("score")}>評分{sortIndicator("score")}</th>
                <th>評級</th>
                <th style={{ cursor: "pointer", userSelect: "none" }} onClick={() => handleSort("roe")}>ROE{sortIndicator("roe")}</th>
                <th style={{ cursor: "pointer", userSelect: "none" }} onClick={() => handleSort("pe")}>PE{sortIndicator("pe")}</th>
                <th style={{ cursor: "pointer", userSelect: "none" }} onClick={() => handleSort("pb")}>PB{sortIndicator("pb")}</th>
                <th style={{ cursor: "pointer", userSelect: "none" }} onClick={() => handleSort("dy")}>殖利率{sortIndicator("dy")}</th>
                <th>指標詳情（✔ 通過｜⚠ 警示）</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {sortedResults.map((r, i) => (
                <tr key={`${r.symbol}-${i}`}>
                  <td style={{ color: "var(--accent-blue)", fontWeight: 600 }}>{r.symbol.split(".")[0]}</td>
                  <td>
                    {r.name}
                    {isMsciTaiwanStock(r.symbol) && (
                      <span style={{ marginLeft: "5px", fontSize: "0.66rem", padding: "1px 5px", borderRadius: "8px", background: isWarm ? "rgba(2, 132, 199, 0.12)" : "rgba(56, 189, 248, 0.18)", color: isWarm ? "#0369a1" : "#38bdf8", fontWeight: 700 }}>
                        MSCI
                      </span>
                    )}
                  </td>
                  <td style={{ color: r.score >= 7 ? (isWarm ? "#15803d" : "#4ade80") : r.score >= 4 ? (isWarm ? "#0284c7" : "#38bdf8") : r.score <= 0 ? "#ef4444" : (isWarm ? "#b45309" : "#facc15"), fontWeight: 700 }}>
                    {r.score > 0 ? "+" : ""}{r.score}
                  </td>
                  <td><span className={`badge ${r.score >= 7 ? "badge-green" : r.score >= 4 ? "badge-blue" : "badge-red"}`}>{r.grade}</span></td>
                  <td style={{ fontWeight: 600, color: (r.roe ?? 0) >= 0.15 ? (isWarm ? "#15803d" : "#4ade80") : "var(--text-primary)" }}>
                    {r.roe != null ? `${(r.roe * 100).toFixed(1)}%` : "-"}
                  </td>
                  <td>{r.pe != null ? r.pe.toFixed(1) : "-"}</td>
                  <td>{r.pb != null ? r.pb.toFixed(2) : "-"}</td>
                  <td style={{ fontWeight: 600, color: (r.dy ?? 0) >= 0.04 ? (isWarm ? "#0284c7" : "#38bdf8") : "var(--text-primary)" }}>
                    {r.dy != null ? `${(r.dy * 100).toFixed(1)}%` : "-"}
                  </td>
                  <td style={{ fontSize: "0.75rem" }}>
                    <span style={{ color: isWarm ? "#15803d" : "#4ade80" }}>{r.reasons.slice(0, 6).join(" | ")}</span>
                    {r.warnings.length > 0 && <span style={{ color: "#f87171", fontWeight: 600 }}> ⚠ {r.warnings.slice(0, 2).join(", ")}</span>}
                  </td>
                  <td>
                    <div style={{ display: "flex", gap: "6px" }}>
                      <button className="btn btn-outline btn-sm" onClick={() => onAnalyze?.(r.symbol)}>分析</button>
                      <AddToWatchlistBtn symbol={r.symbol} />
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};
