import { sql } from "drizzle-orm";
import db from "../db/index.js";
import { courtJudgments } from "../db/schema/index.js";

export interface IJudgmentAggregates {
  total: number;
  supremeCourtCount: number;
  highCourtsTotal: number;
  tribunalTotal: number;
  courtCountMap: Map<string, number>;
  years: number[];
  computedAt: number;
}

const CACHE_TTL_MS = 10 * 60_000; // 10 min TTL with background stale-while-revalidate

let cachedAggregates: IJudgmentAggregates | null = null;
let isStale = false;
let inflightPromise: Promise<IJudgmentAggregates> | null = null;

export const COURT_MATCH_ALIASES: Record<string, string[]> = {
  "supreme-court": ["supreme court"],
  bombay: ["bombay", "mumbai"],
  madras: ["madras", "chennai"],
  calcutta: ["calcutta", "kolkata"],
  orissa: ["orissa", "odisha"],
  gauhati: ["gauhati", "guwahati"],
  "jammu-and-kashmir": ["jammu and kashmir", "jammu & kashmir"],
  "punjab-and-haryana": ["punjab and haryana", "punjab & haryana"],
};

export function invalidateJudgmentStatsCache(): void {
  // Mark stale rather than wiping cachedAggregates so user requests return in 0ms while refreshing in background
  isStale = true;
}

async function computeAggregates(): Promise<IJudgmentAggregates> {
  const [rawCounts, yearRows] = await Promise.all([
    db
      .select({
        court: courtJudgments.court,
        courtLevel: courtJudgments.courtLevel,
        cnt: sql<number>`cast(count(*) as integer)`,
      })
      .from(courtJudgments)
      .groupBy(courtJudgments.court, courtJudgments.courtLevel),
    // Fast B-tree index existence probes (~2 ms across 10M+ rows instead of 5.3s full GROUP BY)
    db.execute(sql`
      SELECT y::int AS year
      FROM generate_series(1950, EXTRACT(YEAR FROM CURRENT_DATE)::int + 1) AS y
      WHERE EXISTS (SELECT 1 FROM court_judgments WHERE year = y)
      ORDER BY y DESC
      LIMIT 40
    `),
  ]);

  let total = 0;
  let supremeCourtCount = 0;
  let highCourtsTotal = 0;
  let tribunalTotal = 0;
  const courtCountMap = new Map<string, number>();

  for (const r of rawCounts) {
    const cnt = Number(r.cnt || 0);
    total += cnt;
    if (r.courtLevel === "supreme_court") supremeCourtCount += cnt;
    else if (r.courtLevel === "high_court") highCourtsTotal += cnt;
    else if (r.courtLevel === "tribunal") tribunalTotal += cnt;

    if (r.court) {
      const k = r.court.toLowerCase().trim();
      courtCountMap.set(k, (courtCountMap.get(k) || 0) + cnt);
    }
  }

  const years: number[] = [];
  for (const row of yearRows as unknown as Array<{ year: number | string }>) {
    const y = Number(row.year);
    if (!Number.isNaN(y) && y >= 1950) {
      years.push(y);
    }
  }

  const result: IJudgmentAggregates = {
    total,
    supremeCourtCount,
    highCourtsTotal,
    tribunalTotal,
    courtCountMap,
    years,
    computedAt: Date.now(),
  };

  cachedAggregates = result;
  isStale = false;
  return result;
}

export async function getCachedJudgmentAggregates(
  forceRefresh = false
): Promise<IJudgmentAggregates> {
  const triggerRefresh = () => {
    if (!inflightPromise) {
      inflightPromise = computeAggregates().finally(() => {
        inflightPromise = null;
      });
    }
    return inflightPromise;
  };

  if (forceRefresh || !cachedAggregates) {
    return triggerRefresh();
  }

  const expired = Date.now() - cachedAggregates.computedAt >= CACHE_TTL_MS;
  if (isStale || expired) {
    // Stale-while-revalidate: refresh asynchronously without blocking the caller!
    void triggerRefresh().catch(() => {});
  }

  return cachedAggregates;
}

export function matchCourtCount(
  courtCountMap: Map<string, number>,
  courtKey: string,
  courtLabel?: string
): number {
  const cleanKey = courtKey.trim().toLowerCase();
  const tokens = COURT_MATCH_ALIASES[cleanKey] || [cleanKey.replace(/-/g, " ")];
  const labelLow = courtLabel?.toLowerCase().trim();
  let sum = 0;
  for (const [courtName, cnt] of courtCountMap.entries()) {
    if (
      (labelLow && courtName === labelLow) ||
      tokens.some((tok) => courtName.includes(tok))
    ) {
      sum += cnt;
    }
  }
  return sum;
}

// Warm up aggregate stats asynchronously shortly after server startup
setTimeout(() => {
  void getCachedJudgmentAggregates().catch(() => {});
}, 1500).unref?.();

