import { hasPermission } from "./permissions";

export type HistoryItem = Browser.history.HistoryItem;

export interface FrequentSite {
  title: string;
  url: string;
  domain: string;
  visitCount: number;
  lastVisitTime: number;
  score: number;
}

export interface FrequentSitesOptions {
  days?: number;
  maxResults?: number;
  limit?: number;
}

const FREQUENT_SITES_CACHE_TTL = 30_000;
let frequentSitesCache: { sites: FrequentSite[]; expiresAt: number } | undefined;
let frequentSitesRequest: Promise<FrequentSite[]> | undefined;

function clearFrequentSitesCache() {
  frequentSitesCache = undefined;
  frequentSitesRequest = undefined;
}

function invalidateFrequentSites(historyPermissionRemoved = false) {
  clearFrequentSitesCache();
  void browser.runtime.sendMessage({ type: "frequentSitesInvalidated", historyPermissionRemoved })
    .catch(() => undefined);
}

function onHistoryRemoved() {
  invalidateFrequentSites();
}

function ensureHistoryRemovalListener() {
  const event = browser.history?.onVisitRemoved;
  if (event && !event.hasListener(onHistoryRemoved)) event.addListener(onHistoryRemoved);
}

export function registerFrequentSitesCacheListeners() {
  ensureHistoryRemovalListener();
  browser.permissions.onAdded.addListener(({ permissions }) => {
    if (permissions?.includes("history")) ensureHistoryRemovalListener();
  });
  browser.permissions.onRemoved.addListener(({ permissions }) => {
    if (!permissions?.includes("history")) return;
    invalidateFrequentSites(true);
    browser.history?.onVisitRemoved.removeListener(onHistoryRemoved);
  });
}

export interface HistoryRange {
  key: string;
  label: string;
  startTime: number;
  endTime: number;
  count: number;
}

export interface HistoryItemsOptions {
  startTime?: number;
  endTime?: number;
  maxResults?: number;
}

export async function getHistoryItems(
  options: HistoryItemsOptions = {},
): Promise<HistoryItem[]> {
  return await browser.history.search({
    text: "",
    startTime: options.startTime ?? 0,
    endTime: options.endTime,
    maxResults: options.maxResults ?? 100,
  });
}

export async function searchHistory(
  query: string,
  maxResults = 100,
): Promise<HistoryItem[]> {
  return await browser.history.search({
    text: query,
    startTime: 0,
    maxResults,
  });
}

function getDomainFromHistoryUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    return parsed.hostname.replace(/^www\./, "");
  } catch {
    return undefined;
  }
}

function getHistoryScore(
  visitCount: number,
  lastVisitTime: number,
  startTime: number,
  endTime: number,
) {
  const range = Math.max(endTime - startTime, 1);
  const recency = Math.max(0, Math.min(1, (lastVisitTime - startTime) / range));
  return visitCount * 10 + recency * 5;
}

function getBetterHistoryItem(
  current: HistoryItem | undefined,
  next: HistoryItem,
) {
  if (!current) return next;

  const currentTitle = (current.title ?? "").trim();
  const nextTitle = (next.title ?? "").trim();
  if (nextTitle.length > currentTitle.length) return next;
  if (nextTitle.length === currentTitle.length) {
    return (next.lastVisitTime ?? 0) > (current.lastVisitTime ?? 0)
      ? next
      : current;
  }

  return current;
}

export async function getFrequentSites(
  options: FrequentSitesOptions = {},
): Promise<FrequentSite[]> {
  const days = options.days ?? 30;
  const maxResults = options.maxResults ?? 1000;
  const limit = options.limit ?? 24;
  const endTime = Date.now();
  const startTime = endTime - days * 24 * 60 * 60 * 1000;
  const items = await browser.history.search({
    text: "",
    startTime,
    endTime,
    maxResults,
  });

  const byDomain = new Map<
    string,
    { item: HistoryItem; visitCount: number; lastVisitTime: number; url: string }
  >();

  for (const item of items) {
    const url = item.url;
    if (!url) continue;
    const domain = getDomainFromHistoryUrl(url);
    if (!domain) continue;

    const visitCount = item.visitCount ?? 0;
    const lastVisitTime = item.lastVisitTime ?? 0;
    const existing = byDomain.get(domain);
    const bestItem = getBetterHistoryItem(existing?.item, item);
    byDomain.set(domain, {
      item: bestItem,
      visitCount: (existing?.visitCount ?? 0) + visitCount,
      lastVisitTime: Math.max(existing?.lastVisitTime ?? 0, lastVisitTime),
      url: (bestItem.url ?? url),
    });
  }

  return [...byDomain.entries()]
    .map(([domain, record]) => {
      const title = (record.item.title ?? domain).trim() || domain;
      const score = getHistoryScore(
        record.visitCount,
        record.lastVisitTime,
        startTime,
        endTime,
      );
      return {
        title,
        url: record.url,
        domain,
        visitCount: record.visitCount,
        lastVisitTime: record.lastVisitTime,
        score,
      };
    })
    .sort((a, b) => b.score - a.score || b.lastVisitTime - a.lastVisitTime)
    .slice(0, limit);
}

/** The background worker shares the default ranking across new-tab pages. */
export async function getCachedFrequentSites(): Promise<FrequentSite[]> {
  if (!await hasPermission("history")) {
    clearFrequentSitesCache();
    return [];
  }
  ensureHistoryRemovalListener();
  if (frequentSitesCache && Date.now() < frequentSitesCache.expiresAt) {
    return frequentSitesCache.sites;
  }
  if (frequentSitesRequest) return frequentSitesRequest;

  const request = getFrequentSites().then(async (sites) => {
    if (frequentSitesRequest !== request) return getCachedFrequentSites();
    if (!await hasPermission("history")) {
      clearFrequentSitesCache();
      return [];
    }
    // Invalidation during the query or permission check must not restore
    // removed history. Join a fresh request instead.
    if (frequentSitesRequest !== request) return getCachedFrequentSites();
    frequentSitesCache = { sites, expiresAt: Date.now() + FREQUENT_SITES_CACHE_TTL };
    return sites;
  }).finally(() => {
    if (frequentSitesRequest === request) frequentSitesRequest = undefined;
  });
  frequentSitesRequest = request;
  return request;
}

export async function deleteHistoryRange(
  range: Pick<HistoryRange, "startTime" | "endTime">,
): Promise<void> {
  try {
    await browser.history.deleteRange({
      startTime: range.startTime,
      endTime: range.endTime,
    });
  } finally {
    invalidateFrequentSites();
  }
}

export async function deleteHistoryUrls(urls: string[]): Promise<void> {
  try {
    await Promise.all(urls.map((url) => browser.history.deleteUrl({ url })));
  } finally {
    invalidateFrequentSites();
  }
}
