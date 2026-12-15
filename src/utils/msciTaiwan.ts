/**
 * MSCI 台灣指數（MSCI Taiwan Standard Index）成分股清單與季度調整日曆工具
 * 依據 MSCI 2026 年 11 月半年度調整（2026/11/30 收盤生效）更新
 */

export const MSCI_DATA_AS_OF = "2026/11/30 生效";

/** MSCI 台灣全球標準指數（大中型成分股）核心代碼清單 */
export const MSCI_TAIWAN_STANDARD_CODES: ReadonlySet<string> = new Set([
  // 半導體 / IC 設計 / 封測 / 載板與設備
  "2330", // 台積電
  "2454", // 聯發科
  "2303", // 聯電
  "3711", // 日月光投控
  "3034", // 聯詠
  "2379", // 瑞昱
  "3661", // 世芯-KY
  "3443", // 創意
  "5274", // 信驊
  "2449", // 京元電子
  "2408", // 南亞科
  "2344", // 華邦電
  "8299", // 群聯
  "6223", // 旺矽
  "7769", // 鴻勁
  "3189", // 景碩
  "8046", // 南電
  "3037", // 欣興
  "6488", // 環球晶
  "2337", // 旺宏
  "5347", // 世界
  "6415", // 矽力*-KY
  "4966", // 譜瑞-KY

  // AI 伺服器 / 電子代工 / 電源 / 散熱 / PCB / 零組件
  "2317", // 鴻海
  "2308", // 台達電
  "2382", // 廣達
  "3231", // 緯創
  "6669", // 緯穎
  "2357", // 華碩
  "2345", // 智邦
  "2301", // 光寶科
  "2327", // 國巨
  "3017", // 奇鋐
  "2383", // 台光電
  "6274", // 台燿
  "2368", // 金像電
  "2360", // 致茂
  "3665", // 貿聯-KY
  "2059", // 川湖
  "3653", // 健策
  "2395", // 研華
  "2356", // 英業達
  "4938", // 和碩
  "2353", // 宏碁
  "2376", // 技嘉
  "2377", // 微星
  "2313", // 華通
  "3008", // 大立光
  "2474", // (已於2026/05剔除，改列小型；不列入)
  "2347", // 聯強
  "3702", // 大聯大
  "2385", // 群光
  "3035", // 智原

  // 電信
  "2412", // 中華電
  "3045", // 台灣大
  "4904", // 遠傳

  // 金融金控 / 銀行 / 壽險
  "2881", // 富邦金
  "2882", // 國泰金
  "2891", // 中信金
  "2886", // 兆豐金
  "2884", // 玉山金
  "2885", // 元大金
  "2892", // 第一金
  "2880", // 華南金
  "5880", // 合庫金
  "2883", // 凱基金
  "2887", // 台新金
  "2890", // 永豐金
  "2801", // 彰銀
  "5876", // 上海商銀

  // 傳產 / 航運 / 塑化 / 鋼鐵 / 食品 / 生技 / 重電
  "1216", // 統一
  "2912", // 統一超
  "2603", // 長榮
  "2618", // 長榮航
  "1301", // 台塑
  "1303", // 南亞
  "1326", // 台化
  "6505", // 台塑化
  "2002", // 中鋼
  "1519", // 華城
  "2207", // 和泰車
  "6446", // 藥華藥
  "9904", // 寶成
  "9921", // 巨大
]);

// 移除誤填註解項目，確保 2474 不在集合中
const EXCLUDED_2026 = new Set(["2474"]);

/** 2026 年新納入標準指數之重點成分股 */
export const MSCI_RECENT_ADDITIONS_2026: ReadonlySet<string> = new Set([
  "3189", "8046", "6274", "2408", "2344", "8299", "6223", "7769",
]);

/** 2026 年由標準指數調整至小型指數之個股 */
export const MSCI_SMALL_CAP_MIGRATED_2026: ReadonlySet<string> = new Set([
  "2615", "3533", "5871", "8069", "1101", "2609", "2834", "3293", "3529", "6919",
  "2324", "2474", "1402", "1102", "1504", "2610", "2633", "1476", "8464", "2105", "9910",
]);

export function normalizeStockCode(symbolOrCode: string): string {
  return (symbolOrCode || "").trim().toUpperCase().split(".")[0];
}

export function isMsciTaiwanStock(symbolOrCode: string): boolean {
  const code = normalizeStockCode(symbolOrCode);
  return MSCI_TAIWAN_STANDARD_CODES.has(code) && !EXCLUDED_2026.has(code);
}

export interface MsciStockBadgeInfo {
  isMember: boolean;
  isRecentAddition: boolean;
  isSmallCapMigrated: boolean;
  label: string;
  tooltip: string;
}

export function getMsciStockBadge(symbolOrCode: string): MsciStockBadgeInfo | null {
  const code = normalizeStockCode(symbolOrCode);
  if (isMsciTaiwanStock(code)) {
    const isNew = MSCI_RECENT_ADDITIONS_2026.has(code);
    return {
      isMember: true,
      isRecentAddition: isNew,
      isSmallCapMigrated: false,
      label: isNew ? "🌐 MSCI 成分股 (2026新納入)" : "🌐 MSCI 台灣成分股",
      tooltip: `MSCI 台灣全球標準指數成分股（外資被動型基金核心追蹤標的，資料基準：${MSCI_DATA_AS_OF}）`,
    };
  }
  if (MSCI_SMALL_CAP_MIGRATED_2026.has(code)) {
    return {
      isMember: false,
      isRecentAddition: false,
      isSmallCapMigrated: true,
      label: "🔹 MSCI 小型成分股",
      tooltip: `MSCI 全球小型指數台灣成分股（資料基準：${MSCI_DATA_AS_OF}）`,
    };
  }
  return null;
}

export interface MsciRebalanceStatus {
  reviewType: "半年度調整" | "季度調整";
  reviewMonthLabel: string;
  effectiveDateStr: string;
  daysUntilEffective: number;
  isRebalanceWindow: boolean; // 距離生效日 <= 7 天（尾盤易爆量波動）
  isAnnouncementMonth: boolean;
  summaryText: string;
}

/** 取得某年某月最後一個工作日（週一～週五） */
function getLastWeekdayOfMonth(year: number, month1Based: number): Date {
  const d = new Date(year, month1Based, 0); // 該月最後一天
  const dow = d.getDay();
  if (dow === 0) d.setDate(d.getDate() - 2);
  else if (dow === 6) d.setDate(d.getDate() - 1);
  return d;
}

/**
 * 計算距離下一次 MSCI 季度（2/8月）或半年度（5/11月）調整生效日
 */
export function getMsciRebalanceStatus(now: Date = new Date()): MsciRebalanceStatus {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const reviewMonths = [2, 5, 8, 11];

  let nextDate: Date | null = null;
  let nextMonth = 2;

  for (const yearOffset of [0, 1]) {
    const y = today.getFullYear() + yearOffset;
    for (const m of reviewMonths) {
      const eff = getLastWeekdayOfMonth(y, m);
      if (eff.getTime() >= today.getTime()) {
        nextDate = eff;
        nextMonth = m;
        break;
      }
    }
    if (nextDate) break;
  }

  const eff = nextDate || getLastWeekdayOfMonth(today.getFullYear() + 1, 2);
  const diffDays = Math.round((eff.getTime() - today.getTime()) / 86400000);
  const reviewType: "半年度調整" | "季度調整" = nextMonth === 5 || nextMonth === 11 ? "半年度調整" : "季度調整";
  const mm = String(eff.getMonth() + 1).padStart(2, "0");
  const dd = String(eff.getDate()).padStart(2, "0");
  const effectiveDateStr = `${eff.getFullYear()}/${mm}/${dd}`;
  const reviewMonthLabel = `${eff.getFullYear()}年${nextMonth}月 ${reviewType}`;
  const isRebalanceWindow = diffDays >= 0 && diffDays <= 7;
  const isAnnouncementMonth = today.getMonth() + 1 === nextMonth;

  let summaryText = `下次 MSCI ${reviewType}生效日：${effectiveDateStr}（約 ${diffDays} 天後）`;
  if (diffDays === 0) {
    summaryText = `⚠️ 今日為 MSCI ${reviewType}生效日（${effectiveDateStr}），尾盤最後 5 分鐘留意被動資金爆量波動！`;
  } else if (isRebalanceWindow) {
    summaryText = `⚠️ 距 MSCI ${reviewType}生效日（${effectiveDateStr}）僅剩 ${diffDays} 天，留意成分股尾盤調倉波動`;
  }

  return {
    reviewType,
    reviewMonthLabel,
    effectiveDateStr,
    daysUntilEffective: diffDays,
    isRebalanceWindow,
    isAnnouncementMonth,
    summaryText,
  };
}
