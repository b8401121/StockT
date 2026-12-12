import { invoke } from "./platform";

export interface StockEntry {
  symbol: string;
  name: string;
  code?: string;
  market?: string;
}

export interface StocksLoadingState {
  loading: boolean;
  updating: boolean;
}

let cachedStocks: StockEntry[] = [];
let listeners: ((stocks: StockEntry[]) => void)[] = [];
let loadingState: StocksLoadingState = { loading: true, updating: false };
let stateListeners: ((state: StocksLoadingState) => void)[] = [];
let activeLoadPromise: Promise<StockEntry[]> | null = null;

function notifyLoadingState(partial: Partial<StocksLoadingState>) {
  loadingState = { ...loadingState, ...partial };
  stateListeners.forEach((l) => l(loadingState));
}

export function getCachedStocks(): StockEntry[] {
  return cachedStocks;
}

export function getStocksLoadingState(): StocksLoadingState {
  return loadingState;
}

export function subscribeStocksLoading(listener: (state: StocksLoadingState) => void) {
  stateListeners.push(listener);
  listener(loadingState);
  return () => {
    stateListeners = stateListeners.filter((l) => l !== listener);
  };
}

export async function loadStocks(): Promise<StockEntry[]> {
  if (activeLoadPromise) return activeLoadPromise;
  notifyLoadingState({ loading: cachedStocks.length === 0 });
  activeLoadPromise = (async () => {
    try {
      const list = await invoke<StockEntry[]>("get_stock_list");
      cachedStocks = list;
      listeners.forEach((l) => l(list));
      return list;
    } catch (e) {
      console.error("Failed to load stocks:", e);
      return cachedStocks;
    } finally {
      activeLoadPromise = null;
      notifyLoadingState({ loading: false });
    }
  })();
  return activeLoadPromise;
}

export async function ensureStocksLoaded(): Promise<StockEntry[]> {
  if (cachedStocks.length > 0) return cachedStocks;
  return await loadStocks();
}

export async function updateStocks(): Promise<number> {
  notifyLoadingState({ updating: true });
  try {
    const result = await invoke<{ status: string; count: number }>("update_stock_list");
    await loadStocks(); // reload after update
    return result.count;
  } finally {
    notifyLoadingState({ updating: false });
  }
}

export function subscribeStocks(listener: (stocks: StockEntry[]) => void) {
  listeners.push(listener);
  if (cachedStocks.length > 0) {
    listener(cachedStocks);
  }
  return () => {
    listeners = listeners.filter((l) => l !== listener);
  };
}
