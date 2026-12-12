/**
 * 台灣上市/上櫃個股專屬業務與產業介紹知識庫
 * 僅保留真實且具實質內容之公司簡介，全面過濾空洞罐頭文案
 */

import mopsData from "./twse_mops_profiles.json";

interface MopsProfile {
  name: string;
  symbol: string;
  business: string;
}

const MOPS_MAP: Record<string, MopsProfile> = mopsData as unknown as Record<string, MopsProfile>;

const BOILERPLATE_PATTERNS = [
  "主力產品與相關工程服務",
  "深耕本業製造與專業研發，持續拓展海內外市場並提供優質產品與顧客服務",
  "深耕本業製造、產品研發與海內外行銷服務",
  "專業生產食用油脂、乳品飲料、烘焙食品、大宗穀物飼料及包裝即食美饌",
];

export function isBoilerplateSummary(text?: string | null): boolean {
  if (!text || !text.trim()) return true;
  return BOILERPLATE_PATTERNS.some((pat) => text.includes(pat));
}

/**
 * 取得非罐頭之真實公司業務介紹；若本地庫為罐頭文案或無資料則回傳空字串，交由即時官方資料補齊
 */
export function getCompanyBusinessSummary(coId: string, _normSym?: string, _stockName?: string, _category?: string): string {
  const code = coId.replace(/[^0-9]/g, "");
  const raw = MOPS_MAP[code]?.business;
  if (raw && raw.trim().length > 10 && !isBoilerplateSummary(raw)) {
    return raw.replace(/\n【應用市場與產業定位】深耕本業製造與專業研發，具備完整產品線與海內外行銷供應鏈。/g, "").trim();
  }
  return "";
}
