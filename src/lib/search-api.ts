export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

let queriesUsedThisRun = 0;

function getMaxQueriesPerRun(): number {
  return Math.max(0, Number(process.env.SEARCH_API_MAX_QUERIES_PER_RUN ?? "60") || 60);
}

export function getSearchApiUsage(): { used: number; limit: number } {
  return { used: queriesUsedThisRun, limit: getMaxQueriesPerRun() };
}

/**
 * Returns true if either SERPER_API_KEY (serper.dev) or BRAVE_SEARCH_API_KEY is configured.
 * Both offer free tiers and avoid CAPTCHA blocks faced by direct HTML search scraping.
 */
export function hasSearchApiConfigured(): boolean {
  return Boolean(
    process.env.SERPER_API_KEY?.trim() || process.env.BRAVE_SEARCH_API_KEY?.trim()
  );
}

/**
 * Queries Serper (Google Search API) first if configured, falling back to Brave Search API.
 * Returns [] cleanly when neither API key is set or if the request fails.
 */
export async function searchWebSnippets(
  query: string,
  num = 8
): Promise<WebSearchResult[]> {
  const serperKey = process.env.SERPER_API_KEY?.trim();
  const braveKey = process.env.BRAVE_SEARCH_API_KEY?.trim();
  if (!serperKey && !braveKey) return [];
  const limitPerRun = getMaxQueriesPerRun();
  if (queriesUsedThisRun >= limitPerRun) return [];
  queriesUsedThisRun += 1;
  const limit = Math.min(Math.max(num, 1), 10);

  if (serperKey) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      const res = await fetch("https://google.serper.dev/search", {
        method: "POST",
        signal: controller.signal,
        headers: {
          "X-API-KEY": serperKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ q: query, gl: "in", hl: "en", num: limit }),
      });
      clearTimeout(timer);
      if (res.ok) {
        const data = (await res.json()) as {
          organic?: Array<{ title?: string; link?: string; snippet?: string }>;
        };
        const out = (data.organic ?? [])
          .filter((item) => Boolean(item?.link))
          .map((item) => ({
            title: String(item.title ?? ""),
            url: String(item.link ?? ""),
            snippet: String(item.snippet ?? ""),
          }));
        if (out.length > 0) return out;
      }
    } catch {
      // Fall through to Brave if configured
    }
  }

  if (braveKey) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&country=in&count=${limit}`;
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          Accept: "application/json",
          "X-Subscription-Token": braveKey,
        },
      });
      clearTimeout(timer);
      if (res.ok) {
        const data = (await res.json()) as {
          web?: {
            results?: Array<{ title?: string; url?: string; description?: string }>;
          };
        };
        return (data.web?.results ?? [])
          .filter((item) => Boolean(item?.url))
          .map((item) => ({
            title: String(item.title ?? ""),
            url: String(item.url ?? ""),
            snippet: String(item.description ?? ""),
          }));
      }
    } catch {
      // Non-fatal
    }
  }

  return [];
}
