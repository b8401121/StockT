/**
 * 台灣上市/上櫃個股專屬業務與產業介紹知識庫
 * 僅剝除空洞罐頭尾句，完整保留每家公司真實之核心業務說明
 */

import mopsData from "./twse_mops_profiles.json";

interface MopsProfile {
  name: string;
  symbol: string;
  business: string;
}

const MOPS_MAP: Record<string, MopsProfile> = mopsData as unknown as Record<string, MopsProfile>;

const EMPTY_CORE_PATTERNS = [
  "主力產品與相關工程服務",
  "深耕本業製造、產品研發與海內外行銷服務",
];

/** 剝除空洞的制式結尾套話，保留真實的核心營業項目文字 */
export function cleanBusinessSummary(text?: string | null): string {
  if (!text) return "";
  const cleaned = text
    .replace(/\n?【經營理念與產業定位】深耕本業製造與專業研發[^\n]*/g, "")
    .replace(/\n?【應用市場與產業定位】深耕本業製造與專業研發[^\n]*/g, "")
    .trim();
  if (!cleaned || cleaned.length < 8) return "";
  if (EMPTY_CORE_PATTERNS.some((pat) => cleaned.includes(pat))) return "";
  return cleaned;
}

export function isBoilerplateSummary(text?: string | null): boolean {
  return cleanBusinessSummary(text) === "";
}

/**
 * 取得清理後之真實公司核心業務介紹；若本地庫為純空洞罐頭文案則回傳空字串，由即時官方資料補齊
 */
export function getCompanyBusinessSummary(coId: string, _normSym?: string, _stockName?: string, _category?: string): string {
  const code = coId.replace(/[^0-9]/g, "");
  return cleanBusinessSummary(MOPS_MAP[code]?.business);
}
