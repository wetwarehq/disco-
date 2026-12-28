export interface UpdateFeedConfig {
  /** Short label shown in `/news`; defaults to one derived from the URL. */
  id?: string;
  url: string;
  /** When set, only items whose lattice kernel against these topics reaches `minScore` are kept. */
  topics?: string[];
}

export interface UpdatesConfig {
  enabled?: boolean;
  /** Defaults to the releases feed of every `integrations.github.repos` entry. */
  feeds?: UpdateFeedConfig[];
  pollMinutes?: number;
  minScore?: number;
  retentionDays?: number;
  model?: string;
}

export const DEFAULT_UPDATES_CONFIG = {
  pollMinutes: 30,
  minScore: 0.15,
  retentionDays: 30,
} as const;

export interface UpdateFeed {
  id: string;
  url: string;
  topics: string[];
}

export interface FeedItem {
  guid: string;
  title: string;
  url: string;
  summary: string;
  publishedAt: number;
}

export interface StoredItem extends FeedItem {
  vid: string;
  feedId: string;
  fetchedAt: number;
  score: number;
  shared: string[];
  /** False when the item did not reach the feed's filter; kept so a filter change can re-score it. */
  matched: boolean;
}

export interface FeedCursor {
  feedId: string;
  etag: string | null;
  lastModified: string | null;
  nextPollAt: number;
  failures: number;
  lastError: string | null;
  lastOkAt: number | null;
}

export interface NewsReport {
  markdown: string;
  items: StoredItem[];
  summary: string | null;
  root: string;
}

/** Default feed id: `owner/repo` for a GitHub releases feed, otherwise the hostname. Never includes the path or query. */
export function feedLabel(url: string): string {
  try {
    const parsed = new URL(url);
    const release = /^\/([^/]+\/[^/]+)\/releases\.atom$/.exec(parsed.pathname);
    if (parsed.hostname === 'github.com' && release) return release[1]!;
    return parsed.hostname.replace(/^www\./, '');
  } catch {
    return 'feed';
  }
}
