import { useEffect, useState, useRef, useMemo } from "react";
import {
  createChart,
  IChartApi,
  ISeriesApi,
  ColorType,
  CandlestickData,
  LineData,
  HistogramData,
} from "lightweight-charts";
import {
  MarketIndexQuote,
  IndexHistoryData,
  GLOBAL_INDICES,
  fetchMarketIndices,
  fetchIndexHistory,
} from "../utils/marketService";
import { calcSMA } from "../utils/indicators";
import { useAppTheme } from "../utils/theme";
import { getMsciRebalanceStatus } from "../utils/msciTaiwan";

interface MarketOverviewTabProps {
  onNavigateToAnalysis: (symbol: string) => void;
}

type Timeframe = "1d" | "1mo" | "3mo" | "6mo" | "1y";

export function MarketOverviewTab({ onNavigateToAnalysis }: MarketOverviewTabProps) {
  const [theme] = useAppTheme();
  const isWarm = theme === "warm";
  const [quotes, setQuotes] = useState<MarketIndexQuote[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [selectedSymbol, setSelectedSymbol] = useState<string>("^TWII");
  const [activeCategory, setActiveCategory] = useState<string>("all");
  const [timeframe, setTimeframe] = useState<Timeframe>("1mo");
  const [historyData, setHistoryData] = useState<IndexHistoryData | null>(null);
  const [historyLoading, setHistoryLoading] = useState<boolean>(false);
  const [lastUpdated, setLastUpdated] = useState<string>("");

  const chartContainerRef = useRef<HTMLDivElement | null>(null);
  const chartInstanceRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const lineSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const volumeSeriesRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const ma5SeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const ma20SeriesRef = useRef<ISeriesApi<"Line"> | null>(null);

  // 1. 初始化與定時輪詢
  const loadMarketData = async (isManual = false) => {
    if (isManual) setRefreshing(true);
    try {
      const data = await fetchMarketIndices();
      setQuotes(data);
      setLastUpdated(new Date().toLocaleTimeString("zh-TW", { hour: "2-digit", minute: "2-digit", second: "2-digit" }));
    } catch (e) {
      console.error("Failed to load market data:", e);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    loadMarketData();
    const timer = setInterval(() => {
      loadMarketData();
    }, 60000); // 每 60 秒自動背景輪詢
    return () => clearInterval(timer);
  }, []);

  // 2. 當選中的指數或時間區間變更時，抓取歷史 K 線
  useEffect(() => {
    let isMounted = true;
    setHistoryLoading(true);
    fetchIndexHistory(selectedSymbol, timeframe)
      .then((data) => {
        if (isMounted) {
          setHistoryData(data);
          setHistoryLoading(false);
          if (data && data.close && data.close.length > 0) {
            const validCloses = data.close.filter((c) => typeof c === "number" && !isNaN(c) && c > 0);
            const len = validCloses.length;
            if (len > 0) {
              const cur = validCloses[len - 1];
              const highs = data.high.filter((h) => typeof h === "number" && !isNaN(h) && h > 0);
              const lows = data.low.filter((l) => typeof l === "number" && !isNaN(l) && l > 0);
              const opens = data.open.filter((o) => typeof o === "number" && !isNaN(o) && o > 0);

              setQuotes((prevQuotes) => {
                const idx = prevQuotes.findIndex((q) => q.symbol === selectedSymbol);
                if (idx >= 0) {
                  const existing = prevQuotes[idx];
                  // 分時圖 (1d) 為 5 分鐘 K 線，validCloses[len-2] 是 5 分鐘前價格而非昨收價！必須保留真實昨收價
                  const basePrev =
                    timeframe === "1d"
                      ? (existing.previousClose > 0 ? existing.previousClose : cur)
                      : (existing.previousClose > 0 ? existing.previousClose : (len > 1 ? validCloses[len - 2] : cur));
                  const chg = cur - basePrev;
                  const chgPct = basePrev > 0 ? (chg / basePrev) * 100 : 0;

                  const next = [...prevQuotes];
                  next[idx] = {
                    ...existing,
                    price: cur,
                    previousClose: basePrev,
                    change: chg,
                    changePct: chgPct,
                    high: timeframe === "1d" ? (highs.length > 0 ? Math.max(...highs) : cur) : (highs[highs.length - 1] || cur),
                    low: timeframe === "1d" ? (lows.length > 0 ? Math.min(...lows) : cur) : (lows[lows.length - 1] || cur),
                    open: timeframe === "1d" ? (opens[0] || cur) : (opens[opens.length - 1] || cur),
                    sparkline: timeframe === "1d" ? (existing.sparkline?.length ? existing.sparkline : validCloses.slice(-10)) : validCloses.slice(-10),
                    status: "live",
                  };
                  return next;
                }
                return prevQuotes;
              });
            }
          }
        }
      })
      .catch((e) => {
        if (isMounted) {
          console.error("Failed to fetch index history:", e);
          setHistoryLoading(false);
        }
      });
    return () => {
      isMounted = false;
    };
  }, [selectedSymbol, timeframe]);

  // 3. 渲染主圖表 (TradingView Lightweight-Charts)
  useEffect(() => {
    if (!chartContainerRef.current) return;

    // 清理舊圖表
    if (chartInstanceRef.current) {
      chartInstanceRef.current.remove();
      chartInstanceRef.current = null;
    }

    const container = chartContainerRef.current;
    const chart = createChart(container, {
      width: container.clientWidth,
      height: 380,
      layout: {
        background: { type: ColorType.Solid, color: "transparent" },
        textColor: isWarm ? "#57534e" : "#94a3b8",
        fontSize: 12,
      },
      grid: {
        vertLines: { color: isWarm ? "rgba(140, 110, 80, 0.12)" : "rgba(255, 255, 255, 0.05)" },
        horzLines: { color: isWarm ? "rgba(140, 110, 80, 0.12)" : "rgba(255, 255, 255, 0.05)" },
      },
      crosshair: {
        vertLine: { color: isWarm ? "rgba(120, 90, 60, 0.35)" : "rgba(255, 255, 255, 0.2)", width: 1, style: 2 },
        horzLine: { color: isWarm ? "rgba(120, 90, 60, 0.35)" : "rgba(255, 255, 255, 0.2)", width: 1, style: 2 },
      },
      timeScale: {
        borderColor: isWarm ? "rgba(140, 110, 80, 0.2)" : "rgba(255, 255, 255, 0.1)",
        timeVisible: timeframe === "1d",
        secondsVisible: false,
      },
      rightPriceScale: {
        borderColor: isWarm ? "rgba(140, 110, 80, 0.2)" : "rgba(255, 255, 255, 0.1)",
        scaleMargins: { top: 0.1, bottom: 0.2 },
      },
    });

    chartInstanceRef.current = chart;

    if (timeframe === "1d") {
      // 1D 分時圖使用平滑折線
      const lineSeries = chart.addLineSeries({
        color: isWarm ? "#0284c7" : "#38bdf8",
        lineWidth: 2,
        priceLineVisible: true,
      });
      lineSeriesRef.current = lineSeries;
    } else {
      // 日K / 週K / 月K 使用標準蠟燭圖 (台股慣例: 紅漲 綠跌)
      const upC = isWarm ? "#dc2626" : "#ff5252";
      const dnC = isWarm ? "#15803d" : "#4caf50";
      const candleSeries = chart.addCandlestickSeries({
        upColor: upC,
        downColor: dnC,
        borderUpColor: upC,
        borderDownColor: dnC,
        wickUpColor: upC,
        wickDownColor: dnC,
      });
      candleSeriesRef.current = candleSeries;

      const ma5 = chart.addLineSeries({ color: isWarm ? "#d97706" : "#facc15", lineWidth: 1, title: "MA5" });
      const ma20 = chart.addLineSeries({ color: isWarm ? "#7e22ce" : "#c084fc", lineWidth: 1, title: "MA20" });
      ma5SeriesRef.current = ma5;
      ma20SeriesRef.current = ma20;
    }

    const volumeSeries = chart.addHistogramSeries({
      color: "rgba(56, 189, 248, 0.35)",
      priceFormat: { type: "volume" },
      priceScaleId: "volume_scale",
    });
    chart.priceScale("volume_scale").applyOptions({
      scaleMargins: { top: 0.75, bottom: 0 },
    });
    volumeSeriesRef.current = volumeSeries;

    const handleResize = () => {
      if (container && chartInstanceRef.current) {
        chartInstanceRef.current.applyOptions({ width: container.clientWidth });
      }
    };
    window.addEventListener("resize", handleResize);

    return () => {
      window.removeEventListener("resize", handleResize);
      if (chartInstanceRef.current) {
        chartInstanceRef.current.remove();
        chartInstanceRef.current = null;
      }
    };
  }, [timeframe, isWarm]);

  // 4. 更新圖表數據 (確保時間戳嚴格遞增去重，避免分時 5m K 線重複時間戳導致圖表拋錯)
  useEffect(() => {
    if (!historyData || historyData.timestamp.length === 0 || !chartInstanceRef.current) return;

    const ts = historyData.timestamp;
    const opens = historyData.open;
    const highs = historyData.high;
    const lows = historyData.low;
    const closes = historyData.close;
    const vols = historyData.volume;

    const candleData: CandlestickData[] = [];
    const lineData: LineData[] = [];
    const volData: HistogramData[] = [];
    const keptIdx: number[] = [];
    let lastTs = -Infinity;

    for (let i = 0; i < ts.length; i++) {
      if (ts[i] <= lastTs) continue;
      lastTs = ts[i];
      keptIdx.push(i);
      const timeVal = ts[i] as any;
      if (timeframe === "1d") {
        lineData.push({ time: timeVal, value: closes[i] });
      } else {
        candleData.push({
          time: timeVal,
          open: opens[i],
          high: highs[i],
          low: lows[i],
          close: closes[i],
        });
      }

      volData.push({
        time: timeVal,
        value: vols[i] || 0,
        color: closes[i] >= opens[i] ? "rgba(255, 82, 82, 0.4)" : "rgba(76, 175, 80, 0.4)",
      });
    }

    if (timeframe === "1d" && lineSeriesRef.current) {
      lineSeriesRef.current.setData(lineData);
    } else if (candleSeriesRef.current) {
      candleSeriesRef.current.setData(candleData);

      // 計算 MA5 與 MA20
      if (ma5SeriesRef.current && ma20SeriesRef.current) {
        const cleanCloses = keptIdx.map((idx) => closes[idx]);
        const ma5 = calcSMA(cleanCloses, 5);
        const ma20 = calcSMA(cleanCloses, 20);
        const ma5Data: LineData[] = [];
        const ma20Data: LineData[] = [];

        for (let k = 0; k < keptIdx.length; k++) {
          const origIdx = keptIdx[k];
          if (ma5[k] != null && !isNaN(ma5[k])) {
            ma5Data.push({ time: ts[origIdx] as any, value: Number(ma5[k].toFixed(2)) });
          }
          if (ma20[k] != null && !isNaN(ma20[k])) {
            ma20Data.push({ time: ts[origIdx] as any, value: Number(ma20[k].toFixed(2)) });
          }
        }
        ma5SeriesRef.current.setData(ma5Data);
        ma20SeriesRef.current.setData(ma20Data);
      }
    }

    if (volumeSeriesRef.current) {
      volumeSeriesRef.current.setData(volData);
    }

    chartInstanceRef.current.timeScale().fitContent();
  }, [historyData, timeframe, isWarm]);

  // 目前選中的指數 Quote
  const currentQuote = useMemo(() => {
    const q = quotes.find((x) => x.symbol === selectedSymbol);
    if (q && q.price > 0) return q;
    if (historyData && historyData.close && historyData.close.length > 0) {
      const closes = historyData.close.filter((c) => typeof c === "number" && !isNaN(c) && c > 0);
      const len = closes.length;
      if (len > 0) {
        const cur = closes[len - 1];
        const prev = timeframe === "1d" ? (q?.previousClose && q.previousClose > 0 ? q.previousClose : (closes[0] || cur)) : (len > 1 ? closes[len - 2] : cur);
        const chg = cur - prev;
        const chgPct = prev > 0 ? (chg / prev) * 100 : 0;
        const meta = GLOBAL_INDICES.find((m) => m.symbol === selectedSymbol);
        return {
          symbol: selectedSymbol,
          name: q?.name || meta?.name || selectedSymbol,
          category: q?.category || meta?.category || "tw",
          flag: q?.flag || meta?.flag || "🌐",
          price: cur,
          previousClose: prev,
          change: chg,
          changePct: chgPct,
          high: Math.max(...historyData.high.filter((h) => !isNaN(h) && h > 0)),
          low: Math.min(...historyData.low.filter((l) => !isNaN(l) && l > 0)),
          open: historyData.open[historyData.open.length - 1] || cur,
          sparkline: closes.slice(-10),
          updatedAt: new Date().toLocaleTimeString("zh-TW"),
          status: "live" as const,
        };
      }
    }
    return q || quotes[0] || null;
  }, [quotes, selectedSymbol, historyData]);

  // 篩選分類後的指數清單
  const filteredQuotes = useMemo(() => {
    if (activeCategory === "all") return quotes;
    return quotes.filter((q) => q.category === activeCategory);
  }, [quotes, activeCategory]);

  // 全球關鍵指標衍生計算 (SOX / VIX / TNX / TSM / MSCI EWT / MSCI EEM)
  const macroStats = useMemo(() => {
    const vix = quotes.find((q) => q.symbol === "^VIX");
    const sox = quotes.find((q) => q.symbol === "^SOX");
    const tsm = quotes.find((q) => q.symbol === "TSM");
    const ewt = quotes.find((q) => q.symbol === "EWT");
    const eem = quotes.find((q) => q.symbol === "EEM");
    const tnx = quotes.find((q) => q.symbol === "^TNX");
    const gspc = quotes.find((q) => q.symbol === "^GSPC");
    const twii = quotes.find((q) => q.symbol === "^TWII");

    return { vix, sox, tsm, ewt, eem, tnx, gspc, twii };
  }, [quotes]);

  const msciStatus = useMemo(() => getMsciRebalanceStatus(), []);

  return (
    <div className="market-overview-tab" style={{ padding: "16px 24px", minHeight: "100%", boxSizing: "border-box" }}>
      {/* ─── 頂部標題與狀態列 ──────────────────────────────────────────────── */}
      <div style={{
        display: "flex", justifyContent: "space-between", alignItems: "center",
        flexWrap: "wrap", gap: "12px", marginBottom: "16px"
      }}>
        <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
          <span style={{ fontSize: "1.6rem" }}>🌐</span>
          <div>
            <h1 style={{ margin: 0, fontSize: "1.4rem", fontWeight: 800, color: "var(--text-primary, #f8fafc)" }}>
              全球大盤與市場總覽
            </h1>
            <p style={{ margin: "2px 0 0", fontSize: "0.82rem", color: "var(--text-muted, #94a3b8)" }}>
              即時追蹤台灣加權、櫃買、美股四大指數、亞歐重要股市及宏觀資金風向
            </p>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
          {lastUpdated && (
            <span style={{ fontSize: "0.78rem", color: "var(--text-muted, #94a3b8)" }}>
              🕒 最後更新: {lastUpdated}
            </span>
          )}
          <button
            onClick={() => loadMarketData(true)}
            disabled={refreshing}
            style={{
              display: "flex", alignItems: "center", gap: "6px",
              padding: "7px 14px", borderRadius: "8px",
              border: isWarm ? "1px solid rgba(140, 110, 80, 0.28)" : "1px solid rgba(255,255,255,0.15)",
              background: isWarm ? "#ffffff" : "rgba(255,255,255,0.06)",
              color: "var(--text-primary)",
              fontSize: "0.84rem", fontWeight: 600, cursor: refreshing ? "not-allowed" : "pointer"
            }}
          >
            <span style={{ display: "inline-block", transform: refreshing ? "rotate(360deg)" : "none", transition: "transform 0.6s ease" }}>
              🔄
            </span>
            {refreshing ? "更新中..." : "重新整理"}
          </button>
        </div>
      </div>

      {/* ─── 市場連動與情緒診斷 Bar ────────────────────────────────────────── */}
      <div style={{
        display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: "12px",
        marginBottom: "20px"
      }}>
        {/* 1. 台股開盤風向標 (費半 + 台積 ADR) */}
        <div style={{
          background: isWarm ? "#fffdf9" : "rgba(30, 41, 59, 0.7)",
          border: isWarm ? "1px solid rgba(140, 110, 80, 0.22)" : "1px solid rgba(255,255,255,0.08)",
          boxShadow: isWarm ? "0 2px 8px rgba(90, 60, 30, 0.06)" : undefined,
          borderRadius: "10px", padding: "12px 16px", display: "flex", flexDirection: "column", gap: "6px"
        }}>
          <div style={{ fontSize: "0.8rem", color: "var(--text-muted)", fontWeight: 700, display: "flex", alignItems: "center", gap: "6px" }}>
            <span>🇹🇼</span> 台股開盤聯動風向（含 MSCI 外資夜盤）
          </div>
          {loading && !macroStats.sox && !macroStats.tsm && !macroStats.ewt ? (
            <div style={{ fontSize: "0.84rem", color: isWarm ? "#0284c7" : "#38bdf8", fontWeight: 600, padding: "8px 0" }}>
              ⏳ 正在連線取得資料中...
            </div>
          ) : (
            <>
              <div style={{ display: "flex", alignItems: "baseline", gap: "8px", flexWrap: "wrap" }}>
                <span style={{ fontSize: "0.84rem", color: "var(--text-primary)", fontWeight: 600 }}>
                  費半 {macroStats.sox && macroStats.sox.price > 0 ? `${macroStats.sox.changePct >= 0 ? "+" : ""}${macroStats.sox.changePct.toFixed(2)}%` : (loading || refreshing ? "取得中..." : "-")}
                </span>
                <span style={{ color: isWarm ? "rgba(120, 90, 60, 0.25)" : "rgba(255,255,255,0.2)" }}>｜</span>
                <span style={{ fontSize: "0.84rem", color: "var(--text-primary)", fontWeight: 600 }}>
                  台積ADR {macroStats.tsm && macroStats.tsm.price > 0 ? `${macroStats.tsm.changePct >= 0 ? "+" : ""}${macroStats.tsm.changePct.toFixed(2)}%` : (loading || refreshing ? "取得中..." : "-")}
                </span>
                <span style={{ color: isWarm ? "rgba(120, 90, 60, 0.25)" : "rgba(255,255,255,0.2)" }}>｜</span>
                <span style={{ fontSize: "0.84rem", color: isWarm ? "#0369a1" : "#38bdf8", fontWeight: 700 }}>
                  MSCI台灣(EWT) {macroStats.ewt && macroStats.ewt.price > 0 ? `${macroStats.ewt.changePct >= 0 ? "+" : ""}${macroStats.ewt.changePct.toFixed(2)}%` : (loading || refreshing ? "取得中..." : "-")}
                </span>
              </div>
              <div style={{
                fontSize: "0.75rem", fontWeight: 600,
                color: !macroStats.sox || macroStats.sox.price <= 0
                  ? "var(--text-muted)"
                  : (macroStats.ewt?.changePct ?? macroStats.sox.changePct) >= 0 ? (isWarm ? "#dc2626" : "#ff5252") : (isWarm ? "#15803d" : "#4caf50")
              }}>
                {!macroStats.sox || macroStats.sox.price <= 0
                  ? (loading || refreshing ? "⏳ 正在同步國際半導體與 MSCI 行情..." : "暫無即時連動報價")
                  : macroStats.sox.changePct >= 1.0 || (macroStats.ewt?.changePct ?? 0) >= 1.0
                  ? "🚀 費半／MSCI 台灣走強，外資夜盤偏多有利台股開盤"
                  : macroStats.sox.changePct <= -1.0 || (macroStats.ewt?.changePct ?? 0) <= -1.0
                  ? "⚠️ 費半／MSCI 台灣走弱，留意電子權值開盤回檔壓力"
                  : "⚖️ 國際科技股與 MSCI 台灣平穩，台股回歸基本面震盪"}
              </div>
            </>
          )}
        </div>

        {/* 2. 恐慌指數 VIX 水位 */}
        <div style={{
          background: isWarm ? "#fffdf9" : "rgba(30, 41, 59, 0.7)",
          border: isWarm ? "1px solid rgba(140, 110, 80, 0.22)" : "1px solid rgba(255,255,255,0.08)",
          boxShadow: isWarm ? "0 2px 8px rgba(90, 60, 30, 0.06)" : undefined,
          borderRadius: "10px", padding: "12px 16px", display: "flex", flexDirection: "column", gap: "6px"
        }}>
          <div style={{ fontSize: "0.8rem", color: "var(--text-muted)", fontWeight: 700, display: "flex", alignItems: "center", gap: "6px" }}>
            <span>⚠️</span> 恐慌指數 VIX 水位診斷
          </div>
          {!macroStats.vix || macroStats.vix.price <= 0 ? (
            <div style={{ fontSize: "0.84rem", color: loading || refreshing ? (isWarm ? "#0284c7" : "#38bdf8") : "var(--text-muted)", fontWeight: 600, padding: "8px 0" }}>
              {loading || refreshing ? "⏳ 正在連線取得資料中..." : "暫無 VIX 即時報價"}
            </div>
          ) : (
            <>
              <div style={{ display: "flex", alignItems: "baseline", gap: "8px" }}>
                <span style={{ fontSize: "1.2rem", fontWeight: 800, color: "var(--text-primary)" }}>
                  {macroStats.vix.price.toFixed(2)}
                </span>
                <span style={{
                  fontSize: "0.75rem", fontWeight: 700, padding: "2px 6px", borderRadius: "4px",
                  background: macroStats.vix.price < 20 ? "rgba(22, 163, 74, 0.14)" : macroStats.vix.price > 30 ? "rgba(239, 68, 68, 0.18)" : "rgba(245, 158, 11, 0.18)",
                  color: macroStats.vix.price < 20 ? (isWarm ? "#15803d" : "#4ade80") : macroStats.vix.price > 30 ? "#dc2626" : (isWarm ? "#b45309" : "#facc15")
                }}>
                  {macroStats.vix.price < 20 ? "🟢 樂觀偏多" : macroStats.vix.price > 30 ? "🔴 恐慌高壓" : "🟡 震盪戒備"}
                </span>
              </div>
              <div style={{ fontSize: "0.74rem", color: "var(--text-secondary)" }}>
                {macroStats.vix.price < 20 ? "市場波動平緩，資金風險偏好充沛" : macroStats.vix.price > 30 ? "避險情緒急升，建議控管部位現金" : "市場不確定性升溫，多空角力加劇"}
              </div>
            </>
          )}
        </div>

        {/* 3. 美國 10 年期公債殖利率 */}
        <div style={{
          background: isWarm ? "#fffdf9" : "rgba(30, 41, 59, 0.7)",
          border: isWarm ? "1px solid rgba(140, 110, 80, 0.22)" : "1px solid rgba(255,255,255,0.08)",
          boxShadow: isWarm ? "0 2px 8px rgba(90, 60, 30, 0.06)" : undefined,
          borderRadius: "10px", padding: "12px 16px", display: "flex", flexDirection: "column", gap: "6px"
        }}>
          <div style={{ fontSize: "0.8rem", color: "var(--text-muted)", fontWeight: 700, display: "flex", alignItems: "center", gap: "6px" }}>
            <span>💵</span> 美國 10 年期公債殖利率
          </div>
          {!macroStats.tnx || macroStats.tnx.price <= 0 ? (
            <div style={{ fontSize: "0.84rem", color: loading || refreshing ? (isWarm ? "#0284c7" : "#38bdf8") : "var(--text-muted)", fontWeight: 600, padding: "8px 0" }}>
              {loading || refreshing ? "⏳ 正在連線取得資料中..." : "暫無公債殖利率報價"}
            </div>
          ) : (
            <>
              <div style={{ display: "flex", alignItems: "baseline", gap: "8px" }}>
                <span style={{ fontSize: "1.2rem", fontWeight: 800, color: "var(--text-primary)" }}>
                  {`${macroStats.tnx.price.toFixed(2)}%`}
                </span>
                <span style={{ fontSize: "0.75rem", color: macroStats.tnx.change >= 0 ? (isWarm ? "#dc2626" : "#ff5252") : (isWarm ? "#15803d" : "#4caf50"), fontWeight: 600 }}>
                  {`${macroStats.tnx.change >= 0 ? "+" : ""}${macroStats.tnx.change.toFixed(2)}`}
                </span>
              </div>
              <div style={{ fontSize: "0.74rem", color: "var(--text-secondary)" }}>
                全球資金成本錨定指標（殖利率下滑有利科技股估值）
              </div>
            </>
          )}
        </div>
      </div>

      {/* ─── 📅 MSCI 季度調整日曆與新興市場外資動向列 ────────────────────── */}
      <div style={{
        display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "10px",
        padding: "9px 14px", borderRadius: "8px", marginBottom: "16px", fontSize: "0.80rem",
        background: msciStatus.isRebalanceWindow
          ? (isWarm ? "rgba(217, 119, 6, 0.14)" : "rgba(245, 158, 11, 0.16)")
          : (isWarm ? "rgba(2, 132, 199, 0.08)" : "rgba(56, 189, 248, 0.08)"),
        border: msciStatus.isRebalanceWindow
          ? "1px solid rgba(217, 119, 6, 0.45)"
          : (isWarm ? "1px solid rgba(2, 132, 199, 0.25)" : "1px solid rgba(56, 189, 248, 0.25)"),
      }}>
        <div style={{ display: "flex", alignItems: "center", gap: "8px", fontWeight: 700, color: msciStatus.isRebalanceWindow ? (isWarm ? "#b45309" : "#fbbf24") : (isWarm ? "#0369a1" : "#38bdf8") }}>
          <span>📅</span>
          <span>{msciStatus.summaryText}</span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "12px", color: "var(--text-secondary)", fontSize: "0.76rem" }}>
          <span>
            MSCI 新興市場 (EEM)：
            <b style={{ color: !macroStats.eem || macroStats.eem.price <= 0 ? "var(--text-muted)" : macroStats.eem.changePct >= 0 ? (isWarm ? "#dc2626" : "#ff5252") : (isWarm ? "#15803d" : "#4caf50") }}>
              {macroStats.eem && macroStats.eem.price > 0
                ? `${macroStats.eem.price.toFixed(2)} (${macroStats.eem.changePct >= 0 ? "+" : ""}${macroStats.eem.changePct.toFixed(2)}%)`
                : (loading || refreshing ? "取得中..." : "-")}
            </b>
          </span>
        </div>
      </div>

      {/* ─── 分類篩選 Tab 按鈕 ────────────────────────────────────────────── */}
      <div style={{
        display: "flex", alignItems: "center", gap: "8px", marginBottom: "14px",
        overflowX: "auto", paddingBottom: "4px"
      }}>
        {[
          { id: "all", label: "全部大盤" },
          { id: "tw", label: "🇹🇼 台灣市場" },
          { id: "us", label: "🇺🇸 美國市場" },
          { id: "asia", label: "🌏 亞太股市" },
          { id: "europe", label: "🌍 歐洲市場" },
          { id: "macro", label: "📊 宏觀/公債" },
        ].map((cat) => (
          <button
            key={cat.id}
            onClick={() => setActiveCategory(cat.id)}
            style={{
              padding: "6px 14px", borderRadius: "6px",
              border: isWarm && activeCategory !== cat.id ? "1px solid rgba(140, 110, 80, 0.22)" : "none",
              cursor: "pointer",
              fontSize: "0.84rem", fontWeight: 700, whiteSpace: "nowrap",
              background: activeCategory === cat.id ? "#2563eb" : (isWarm ? "#fffdf9" : "rgba(255,255,255,0.06)"),
              color: activeCategory === cat.id ? "#ffffff" : "var(--text-muted)",
              transition: "all 0.15s ease",
            }}
          >
            {cat.label}
          </button>
        ))}
      </div>

      {/* ─── 大盤卡片網格 (Cards Grid) ────────────────────────────────────── */}
      <div style={{
        display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(210px, 1fr))", gap: "10px",
        marginBottom: "24px"
      }}>
        {loading
          ? Array.from({ length: 8 }).map((_, i) => (
              <div key={i} style={{
                background: isWarm ? "rgba(140, 110, 80, 0.06)" : "rgba(255,255,255,0.03)", borderRadius: "8px", height: "100px",
                border: isWarm ? "1px solid rgba(140, 110, 80, 0.16)" : "1px solid rgba(255,255,255,0.05)", animation: "pulse 1.5s infinite",
                display: "flex", alignItems: "center", justifyContent: "center",
                fontSize: "0.78rem", color: isWarm ? "#0284c7" : "#38bdf8", fontWeight: 600
              }}>
                {i === 0 ? "⏳ 正在取得大盤資料中..." : "⏳ 取得資料中..."}
              </div>
            ))
          : filteredQuotes.map((q) => {
              const isSelected = q.symbol === selectedSymbol;
              const isUp = q.change >= 0;
              const defaultBorder = isWarm ? "rgba(140, 110, 80, 0.2)" : "rgba(255,255,255,0.07)";
              return (
                <div
                  key={q.symbol}
                  onClick={() => setSelectedSymbol(q.symbol)}
                  style={{
                    background: isSelected ? (isWarm ? "rgba(37, 99, 235, 0.08)" : "rgba(37, 99, 235, 0.12)") : (isWarm ? "#fffdf9" : "rgba(30, 41, 59, 0.5)"),
                    border: isSelected ? "1.5px solid #3b82f6" : `1px solid ${defaultBorder}`,
                    boxShadow: isWarm ? "0 2px 6px rgba(90, 60, 30, 0.05)" : undefined,
                    borderRadius: "10px", padding: "10px 12px", cursor: "pointer",
                    transition: "all 0.15s ease", position: "relative",
                    display: "flex", flexDirection: "column", justifyContent: "space-between"
                  }}
                  onMouseEnter={(e) => {
                    if (!isSelected) e.currentTarget.style.borderColor = isWarm ? "rgba(140, 110, 80, 0.45)" : "rgba(255,255,255,0.2)";
                  }}
                  onMouseLeave={(e) => {
                    if (!isSelected) e.currentTarget.style.borderColor = defaultBorder;
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: "4px" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                      <span style={{ fontSize: "1.1rem" }}>{q.flag}</span>
                      <span style={{ fontSize: "0.82rem", fontWeight: 700, color: "var(--text-primary)" }}>
                        {q.name.split(" ")[0]}
                      </span>
                    </div>
                    <span style={{ fontSize: "0.70rem", color: "var(--text-muted)", fontFamily: "monospace" }}>
                      {q.symbol}
                    </span>
                  </div>

                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", margin: "4px 0" }}>
                    <div style={{ fontSize: q.price <= 0 ? "0.82rem" : "1.15rem", fontWeight: q.price <= 0 ? 600 : 800, color: q.price <= 0 ? (loading || refreshing ? (isWarm ? "#0284c7" : "#38bdf8") : "var(--text-muted)") : "var(--text-primary)" }}>
                      {q.price <= 0
                        ? (loading || refreshing ? "⏳ 取得資料中..." : "暫無報價")
                        : q.price > 1000
                        ? q.price.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 })
                        : q.price.toFixed(2)}
                    </div>
                    {q.price > 0 && (
                      <div style={{
                        fontSize: "0.78rem", fontWeight: 700,
                        color: isUp ? (isWarm ? "#dc2626" : "#ff5252") : (isWarm ? "#15803d" : "#4caf50"),
                        display: "flex", alignItems: "center", gap: "2px"
                      }}>
                        <span>{isUp ? "▲" : "▼"}</span>
                        <span>{Math.abs(q.changePct).toFixed(2)}%</span>
                      </div>
                    )}
                  </div>

                  {/* 迷你走勢圖 (Sparkline SVG) */}
                  <div style={{ height: "24px", width: "100%", marginTop: "2px" }}>
                    {q.sparkline && q.sparkline.length > 2 && (
                      <svg width="100%" height="24" style={{ overflow: "visible" }}>
                        {(() => {
                          const min = Math.min(...q.sparkline);
                          const max = Math.max(...q.sparkline);
                          const range = max - min || 1;
                          const points = q.sparkline.map((val, idx) => {
                            const x = (idx / (q.sparkline.length - 1)) * 100;
                            const y = 20 - ((val - min) / range) * 16;
                            return `${x}%,${y}`;
                          }).join(" ");
                          return (
                            <polyline
                              fill="none"
                              stroke={isUp ? (isWarm ? "#dc2626" : "#ff5252") : (isWarm ? "#15803d" : "#4caf50")}
                              strokeWidth="1.5"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              points={points}
                            />
                          );
                        })()}
                      </svg>
                    )}
                  </div>
                </div>
              );
            })}
      </div>

      {/* ─── 主互動圖表區 (Interactive Chart Section) ────────────────────── */}
      <div style={{
        background: isWarm ? "#fffdf9" : "rgba(15, 23, 42, 0.7)",
        border: isWarm ? "1px solid rgba(140, 110, 80, 0.22)" : "1px solid rgba(255,255,255,0.08)",
        boxShadow: isWarm ? "0 3px 12px rgba(90, 60, 30, 0.06)" : undefined,
        borderRadius: "12px", padding: "16px 20px", marginBottom: "20px"
      }}>
        {/* 圖表頂部操作列 */}
        <div style={{
          display: "flex", justifyContent: "space-between", alignItems: "center",
          flexWrap: "wrap", gap: "12px", marginBottom: "14px",
          borderBottom: isWarm ? "1px solid rgba(140, 110, 80, 0.16)" : "1px solid rgba(255,255,255,0.06)",
          paddingBottom: "12px"
        }}>
          {currentQuote ? (
            <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
              <span style={{ fontSize: "1.4rem" }}>{currentQuote.flag}</span>
              <div>
                <div style={{ display: "flex", alignItems: "baseline", gap: "8px" }}>
                  <span style={{ fontSize: "1.15rem", fontWeight: 800, color: "var(--text-primary)" }}>
                    {currentQuote.name}
                  </span>
                  <span style={{ fontSize: "0.82rem", color: "var(--text-muted)", fontFamily: "monospace" }}>
                    ({currentQuote.symbol})
                  </span>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: "10px", marginTop: "2px" }}>
                  {currentQuote.price > 0 ? (
                    <>
                      <span style={{ fontSize: "1.1rem", fontWeight: 800, color: "var(--text-primary)" }}>
                        {currentQuote.price > 1000 ? currentQuote.price.toLocaleString() : currentQuote.price.toFixed(2)}
                      </span>
                      <span style={{
                        fontSize: "0.82rem", fontWeight: 700,
                        color: currentQuote.change >= 0 ? (isWarm ? "#dc2626" : "#ff5252") : (isWarm ? "#15803d" : "#4caf50")
                      }}>
                        {currentQuote.change >= 0 ? "+" : ""}{currentQuote.change.toFixed(2)} ({currentQuote.change >= 0 ? "+" : ""}{currentQuote.changePct.toFixed(2)}%)
                      </span>
                    </>
                  ) : (
                    <span style={{ fontSize: "0.85rem", fontWeight: 600, color: isWarm ? "#0284c7" : "#38bdf8" }}>
                      {loading || refreshing || historyLoading ? "⏳ 正在連線取得指數資料中..." : "暫無即時報價"}
                    </span>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div style={{ fontSize: "0.9rem", fontWeight: 600, color: isWarm ? "#0284c7" : "#38bdf8" }}>
              ⏳ 正在連線取得大盤指數資料中...
            </div>
          )}

          {/* 時間週期切換與深度分析按鈕 */}
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <div style={{ display: "flex", background: isWarm ? "rgba(140, 110, 80, 0.1)" : "rgba(255,255,255,0.06)", borderRadius: "6px", padding: "2px" }}>
              {(["1d", "1mo", "3mo", "6mo", "1y"] as Timeframe[]).map((tf) => (
                <button
                  key={tf}
                  onClick={() => setTimeframe(tf)}
                  style={{
                    padding: "4px 10px", borderRadius: "4px", border: "none", cursor: "pointer",
                    fontSize: "0.78rem", fontWeight: 700,
                    background: timeframe === tf ? "#2563eb" : "transparent",
                    color: timeframe === tf ? "#fff" : "var(--text-muted)",
                  }}
                >
                  {tf === "1d" ? "分時" : tf === "1mo" ? "1月" : tf === "3mo" ? "3月" : tf === "6mo" ? "半年" : "1年"}
                </button>
              ))}
            </div>

            {currentQuote && (
              <button
                onClick={() => onNavigateToAnalysis(currentQuote.symbol)}
                style={{
                  display: "flex", alignItems: "center", gap: "6px",
                  padding: "6px 12px", borderRadius: "6px", border: "none",
                  background: "#7c3aed", color: "#ffffff",
                  fontSize: "0.80rem", fontWeight: 700, cursor: "pointer",
                  transition: "background 0.15s ease"
                }}
                title="帶入個股分析分頁進行深度指標與技術診斷"
              >
                <span>📊</span> 進入深度分析
              </button>
            )}
          </div>
        </div>

        {/* 圖表容器 */}
        <div style={{ position: "relative", width: "100%", height: "380px" }}>
          {historyLoading && (
            <div style={{
              position: "absolute", top: 0, left: 0, right: 0, bottom: 0,
              background: isWarm ? "rgba(246, 241, 232, 0.72)" : "rgba(15, 23, 42, 0.6)", zIndex: 10,
              display: "flex", alignItems: "center", justifyContent: "center",
              fontSize: "0.9rem", color: isWarm ? "#0284c7" : "#38bdf8", fontWeight: 600
            }}>
              載入 K 線圖表中...
            </div>
          )}
          <div ref={chartContainerRef} style={{ width: "100%", height: "100%" }} />
        </div>
      </div>
    </div>
  );
}
