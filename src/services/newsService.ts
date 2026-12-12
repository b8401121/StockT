import { invoke, isTauri } from "../utils/platform";

export interface NewsItem {
  title: string;
  link: string;
}

export class NewsService {
  async getNews(query: string, symbol?: string): Promise<NewsItem[]> {
    const cleanQuery = (query || "").replace(/\([^)]*\)/g, "").replace(/\.(TW|TWO)$/i, "").trim() || query;
    if (isTauri()) {
      return await invoke<NewsItem[]>("fetch_news", { query: cleanQuery });
    }
    return await invoke<NewsItem[]>("fetch_news", { query: cleanQuery, symbol });
  }
}

export const newsService = new NewsService();
