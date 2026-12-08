import { and, count, eq, ilike, inArray, or } from "drizzle-orm";
import slugify from "slugify";
import db from "../db/index.js";
import {
  bareActs,
  bareActChapters,
  bareActSections,
  bareActSchedules,
} from "../db/schema/index.js";
import { bareActCategoryEnum } from "../db/schema/enum.js";
import { AppError } from "../middleware/errorHandler.js";

/**
 * Official IndiaCode (indiacode.nic.in) is hosted on DSpace without a public REST API,
 * and community wrappers (indiacode.ecourtsindia.com) return HTTP 410 Gone.
 * Pipeline: Tier 1 Local PostgreSQL -> Tier 2 Live Statutory Central Acts Directory ->
 * Tier 3 External API wrapper (with short timeout & cache-aside auto-persist to PostgreSQL).
 */
const INDIA_CODE_BASE_URL = process.env.INDIA_CODE_API_URL || "https://indiacode.ecourtsindia.com/api/v1";
const INDIA_CODE_API_KEY = (process.env.INDIA_CODE_API_KEY || "").trim();
const INDIACODE_LIVE_ENABLED =
  process.env.ENABLE_INDIACODE_API === "true" || Boolean(INDIA_CODE_API_KEY);

export interface IIndiaCodeSearchResult {
  id: string;
  slug?: string;
  short_title: string;
  title?: string;
  act_number?: string;
  actNumber?: string;
  act_year?: number;
  actYear?: number;
  ministry?: string;
  jurisdiction?: string;
  unit?: string;
  section_count?: number;
  totalSections?: number;
  in_force?: boolean;
  url?: string;
}

export interface IIndiaCodeSearchProvisionHit {
  kind: "section" | "rule" | "act" | "listed" | "judgment" | "rates";
  ref: string;
  title: string;
  act?: string | null;
  snippet?: string | null;
  url?: string;
}

export interface IIndiaCodeActOverview {
  act: {
    id: string;
    short_title: string;
    long_title?: string;
    act_number?: string;
    act_year?: number;
    enact_date?: string;
    enforcement_date?: string;
    ministry?: string;
    jurisdiction?: string;
    unit?: string;
    section_count?: number;
    in_force?: boolean;
    url?: string;
  };
  count: number;
  sections?: Array<{
    number: string;
    heading: string;
    words?: number;
    indexable?: boolean;
    url?: string;
  }>;
  schedules?: Array<{
    ord?: number;
    title: string;
    words?: number;
    url?: string;
  }>;
  amendments?: Array<{
    title: string;
    year?: number;
    act_number?: string;
  }>;
}

export interface IIndiaCodeSectionDetail {
  act: {
    id: string;
    short_title: string;
    unit?: string;
    act_year?: number;
  };
  section?: {
    number: string;
    heading: string;
    text?: string;
    html?: string;
    words?: number;
  };
  classification?: Array<{
    offence?: string;
    punishment?: string;
    cognizable?: string;
    bailable?: string;
    triable_by?: string;
  }>;
  judgments?: Array<{
    title: string;
    citation: string;
    court?: string;
    court_name?: string;
    date?: string;
    precedential_value?: string;
    ratio_decidendi?: string;
    applied_to_this_section?: string;
    url?: string;
  }>;
}

export interface IRawIndiaCodeSectionResponse {
  order?: string | number;
  order_arabic?: string | number;
  rules?: Array<{ rule?: string | number; heading?: string }>;
  heading?: string;
  title?: string;
  text?: string;
  html?: string;
  act_title?: string;
  rule?: string | number;
  [key: string]: unknown;
}

export interface ICentralActIndexItem {
  id: string;
  slug: string;
  href: string;
  short_title: string;
  title: string;
  act_number?: string;
  act_year?: number;
  ministry?: string;
  section_count?: number;
  aliases: string[];
}

export interface ILiveParsedAct {
  overview: IIndiaCodeActOverview;
  sections: Array<{
    number: string;
    heading: string;
    text: string;
  }>;
}

export interface IBulkIngestStatus {
  status: "idle" | "running" | "completed" | "cancelled" | "failed";
  total: number;
  processed: number;
  imported: number;
  skipped: number;
  failed: number;
  currentActTitle: string | null;
  currentActSlug: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  errors: Array<{ slug: string; title: string; error: string }>;
}

class IndiaCodeService {
  private static centralActsCache: { timestamp: number; acts: ICentralActIndexItem[] } | null = null;
  private static parsedActDetailsCache = new Map<string, { timestamp: number; data: ILiveParsedAct }>();
  private static externalApiDisabled: boolean =
    !INDIACODE_LIVE_ENABLED ||
    (!INDIA_CODE_API_KEY && INDIA_CODE_BASE_URL.includes("indiacode.ecourtsindia.com")) ||
    process.env.DISABLE_EXTERNAL_INDIACODE === "true";

  private getExternalApiHeaders(): Record<string, string> {
    if (!INDIA_CODE_API_KEY) return {};
    return {
      Authorization: `Bearer ${INDIA_CODE_API_KEY}`,
      "x-api-key": INDIA_CODE_API_KEY,
    };
  }

  public isLiveIntegrationEnabled(): boolean {
    return INDIACODE_LIVE_ENABLED;
  }
  private static bulkIngestStatus: IBulkIngestStatus = {
    status: "idle",
    total: 0,
    processed: 0,
    imported: 0,
    skipped: 0,
    failed: 0,
    currentActTitle: null,
    currentActSlug: null,
    startedAt: null,
    finishedAt: null,
    errors: [],
  };
  private static bulkIngestCancelRequested = false;

  public static readonly SLUG_ALIASES: Record<string, string> = {
    "prevention-of-corruption-act-1988": "pc-act",
    "prevention-of-corruption-act": "pc-act",
    "prevention-of-corruption": "pc-act",
    "specific-relief-act": "the-specific-relief-act-1963",
    "specific-relief-act-1963": "the-specific-relief-act-1963",
    "limitation-act": "the-limitation-act-1963",
    "limitation-act-1963": "the-limitation-act-1963",
    "securitisation-reconstruction-financial-assets-enforcement-security-interest-act": "the-securitisation-and-reconstruction-of-financial-assets-and-enforcement-of-security-interest-act-2002",
    "sarfaesi-act-2002": "the-securitisation-and-reconstruction-of-financial-assets-and-enforcement-of-security-interest-act-2002",
    "sarfaesi-act": "the-securitisation-and-reconstruction-of-financial-assets-and-enforcement-of-security-interest-act-2002",
    "sarfaesi": "the-securitisation-and-reconstruction-of-financial-assets-and-enforcement-of-security-interest-act-2002",
    "recovery-debts-bankruptcy-act-1993": "the-recovery-of-debts-and-bankruptcy-act-1993",
    "recovery-of-debts-due-to-banks-act": "the-recovery-of-debts-and-bankruptcy-act-1993",
    "transfer-of-property-act-1882": "tp-act",
    "transfer-of-property-act": "tp-act",
    "transfer-of-property": "tp-act",
    "pocso": "pocso-act",
    "protection-of-children-from-sexual-offences-act": "pocso-act",
    "llp": "the-limited-liability-partnership-act-2008",
    "limited-liability-partnership": "the-limited-liability-partnership-act-2008",
    "companies-act": "the-companies-act-2013",
    "bns": "the-bharatiya-nyaya-sanhita-2023",
    "bnss": "the-bharatiya-nagarik-suraksha-sanhita-2023",
    "bsa": "the-bharatiya-sakshya-adhiniyam-2023",
    "cpc": "the-code-of-civil-procedure-1908",
    "crpc": "the-code-of-criminal-procedure-1973",
    "ipc": "the-indian-penal-code",
    "contract-act": "the-indian-contract-act-1872",
    "ni-act": "the-negotiable-instruments-act-1881",
    "arbitration-act": "the-arbitration-and-conciliation-act-1996",
    "the-arbitration-and-conciliation-act-1996": "arbitration-act",
    "the-bharatiya-nyaya-sanhita-2023": "bns",
    "the-bharatiya-nagarik-suraksha-sanhita-2023": "bnss",
    "the-bharatiya-sakshya-adhiniyam-2023": "bsa",
    "insolvency-bankruptcy-code-2016": "the-insolvency-and-bankruptcy-code-2016",
    "insolvency-and-bankruptcy-code": "the-insolvency-and-bankruptcy-code-2016",
    "insolvency-and-bankruptcy": "the-insolvency-and-bankruptcy-code-2016",
    "competition-act": "the-competition-act-2002",
    "indian-partnership-act": "the-indian-partnership-act-1932",
    "indian-partnership": "the-indian-partnership-act-1932",
    "the-indian-partnership-act-1932": "the-indian-partnership-act-1932",
    "ipa": "the-indian-partnership-act-1932",
    "partnership-act": "the-indian-partnership-act-1932",
    "arbitration-and-conciliation": "the-arbitration-and-conciliation-act-1996",
    "arbitration-and-conciliation-act": "the-arbitration-and-conciliation-act-1996",
    "bharatiya-nyaya-sanhita": "the-bharatiya-nyaya-sanhita-2023",
    "mv-act": "the-motor-vehicles-act-1988",
    "motor-vehicles-act": "the-motor-vehicles-act-1988",
    "motor-vehicles-act-1988": "the-motor-vehicles-act-1988",
    "motor-vehicles": "the-motor-vehicles-act-1988",
    "the-motor-vehicles-act": "the-motor-vehicles-act-1988",
    "the-motor-vehicles-act-1988": "the-motor-vehicles-act-1988",
    "mva": "the-motor-vehicles-act-1988",
    "mv": "the-motor-vehicles-act-1988",
    "consumer-protection-act": "the-consumer-protection-act-2019",
    "the-consumer-protection-act-2019": "the-consumer-protection-act-2019",
    "the-consumer-protection-act": "the-consumer-protection-act-2019",
    "cpa": "the-consumer-protection-act-2019",
    "limited-liability-partnership-act-2008": "the-limited-liability-partnership-act-2008",
    "indian-partnership-act-1932": "the-indian-partnership-act-1932",
    "competition-act-2002": "the-competition-act-2002",
    "arbitration-conciliation-act-1996": "the-arbitration-and-conciliation-act-1996",
    "commercial-courts-act-2015": "the-commercial-courts-act-2015",
    "indian-contract-act-1872": "the-indian-contract-act-1872",
  };

  private getAliasCandidates(slug: string): string[] {
    const clean = (slug || "").toLowerCase().trim();
    if (!clean) return [];
    const set = new Set<string>([clean]);

    const mapped = IndiaCodeService.SLUG_ALIASES[clean];
    if (mapped) set.add(mapped.toLowerCase());

    for (const [alias, target] of Object.entries(IndiaCodeService.SLUG_ALIASES)) {
      const aLow = alias.toLowerCase();
      const tLow = target.toLowerCase();
      if (tLow === clean || (mapped && tLow === mapped.toLowerCase())) {
        set.add(aLow);
      }
      if (aLow === clean) {
        set.add(tLow);
      }
    }

    for (const entry of Array.from(set)) {
      if (entry.startsWith("the-")) {
        set.add(entry.slice(4));
      } else {
        set.add(`the-${entry}`);
      }
    }

    return Array.from(set);
  }

  public async fetchLiveCentralActs(): Promise<ICentralActIndexItem[]> {
    if (!INDIACODE_LIVE_ENABLED) {
      return [];
    }
    const CACHE_TTL_MS = 3 * 60 * 60 * 1000;
    if (
      IndiaCodeService.centralActsCache &&
      Date.now() - IndiaCodeService.centralActsCache.timestamp < CACHE_TTL_MS &&
      IndiaCodeService.centralActsCache.acts.length > 0
    ) {
      return IndiaCodeService.centralActsCache.acts;
    }

    try {
      console.log("[IndiaCodeService] 🏛️ Fetching live statutory directory of Central Acts from Parliament repository...");
      const resp = await fetch("https://legislations.in/acts", {
        signal: AbortSignal.timeout(12000),
      });
      if (!resp.ok) {
        console.warn(`[IndiaCodeService] ⚠️ Failed to fetch central acts directory: HTTP ${resp.status}`);
        return IndiaCodeService.centralActsCache?.acts || [];
      }

      const html = await resp.text();
      const liMatches = html.match(/<li class="act-item"[\s\S]*?<\/li>/gi) || [];
      const parsedActs: ICentralActIndexItem[] = [];

      for (const li of liMatches) {
        const titleMatch = li.match(/<a class="act-item-title" href="([^"]*)">([^<]*)<\/a>/i);
        if (!titleMatch) continue;
        const href = titleMatch[1];
        const title = titleMatch[2]
          .replace(/&quot;|&#34;/g, '"')
          .replace(/&#39;|&apos;/g, "'")
          .replace(/&amp;/g, "&")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&nbsp;/g, " ")
          .trim();

        const yearMatch = li.match(/data-year="([^"]*)"/i);
        const year = yearMatch ? parseInt(yearMatch[1], 10) : undefined;

        const minMatch = li.match(/data-ministry="([^"]*)"/i);
        const ministry = minMatch ? minMatch[1].trim() : undefined;

        const aliasMatch = li.match(/data-aliases="([^"]*)"/i);
        const aliases = aliasMatch ? aliasMatch[1].trim().split(/\s+/).filter(Boolean) : [];

        const metaMatch = li.match(/<span>Act\s+([^<]+)<\/span>/i);
        const actNumber = metaMatch ? metaMatch[1].trim() : undefined;

        const secMatch = li.match(/<span>(\d+)\s+sections?<\/span>/i);
        const sectionCount = secMatch ? parseInt(secMatch[1], 10) : 0;

        const slug = href.split("/").filter(Boolean).pop() || "";

        parsedActs.push({
          id: slug,
          slug,
          href,
          short_title: title,
          title,
          act_number: actNumber,
          act_year: year,
          ministry,
          section_count: sectionCount,
          aliases,
        });
      }

      if (parsedActs.length > 0) {
        IndiaCodeService.centralActsCache = {
          timestamp: Date.now(),
          acts: parsedActs,
        };
        console.log(`[IndiaCodeService] ✅ Loaded and cached ${parsedActs.length} Central Acts in memory.`);
      }

      return parsedActs;
    } catch (err) {
      console.warn("[IndiaCodeService] ⚠️ Could not fetch live central acts registry:", err);
      return IndiaCodeService.centralActsCache?.acts || [];
    }
  }

  public async fetchLiveActDetails(slugOrHref: string, hintTitle?: string): Promise<ILiveParsedAct | null> {
    if (!INDIACODE_LIVE_ENABLED) {
      return null;
    }
    let clean = (slugOrHref || "").toLowerCase().trim();
    if (!clean) return null;
    if (IndiaCodeService.SLUG_ALIASES[clean]) {
      clean = IndiaCodeService.SLUG_ALIASES[clean].toLowerCase().trim();
    }

    const cached = IndiaCodeService.parsedActDetailsCache.get(clean);
    if (
      cached &&
      Date.now() - cached.timestamp < 3 * 60 * 60 * 1000 &&
      (cached.data.sections.length > 0 || cached.data.overview.act.section_count === 0)
    ) {
      console.log(`[IndiaCodeService] ⚡ Serving cached live Act details for '${clean}'.`);
      return cached.data;
    }

    const liveActs = await this.fetchLiveCentralActs();
    const candidates = this.getAliasCandidates(clean);
    let matched = liveActs.find((a) => {
      const s = a.slug.toLowerCase();
      const h = a.href.toLowerCase();
      return candidates.some(
        (cand) =>
          s === cand ||
          h.endsWith(`/${cand}`) ||
          (a.aliases && a.aliases.some((al) => al.toLowerCase() === cand))
      );
    });

    if (!matched) {
      matched = liveActs.find((a) => {
        const s = a.slug.toLowerCase();
        return s === `the-${clean}` || `the-${s}` === clean;
      });
    }

    if (!matched) {
      const withoutAct = clean.replace(/-act$/, "");
      const withoutThe = clean.replace(/^the-/, "");
      const withThe = clean.startsWith("the-") ? clean : `the-${clean}`;
      matched = liveActs.find((a) => {
        const s = a.slug.toLowerCase();
        const h = a.href.toLowerCase();
        return (
          s === withThe ||
          s === withoutThe ||
          h.endsWith(`/${withThe}`) ||
          h.endsWith(`/${withoutThe}`) ||
          (a.aliases && a.aliases.some((al) => {
            const low = al.toLowerCase();
            return low === clean || low === withoutAct || low === withoutThe;
          }))
        );
      });
    }

    if (!matched && hintTitle) {
      const cleanHint = hintTitle
        .toLowerCase()
        .replace(/^the\s+/i, "")
        .replace(/\bact\b/gi, "")
        .replace(/\b(18|19|20)\d{2}\b/g, "")
        .replace(/[^a-z0-9]/g, " ")
        .replace(/\s+/g, " ")
        .trim();

      if (cleanHint.length > 3) {
        matched = liveActs.find((a) => {
          const cleanActTitle = a.title
            .toLowerCase()
            .replace(/^the\s+/i, "")
            .replace(/\bact\b/gi, "")
            .replace(/\b(18|19|20)\d{2}\b/g, "")
            .replace(/[^a-z0-9]/g, " ")
            .replace(/\s+/g, " ")
            .trim();
          return cleanActTitle === cleanHint || cleanActTitle.includes(cleanHint) || cleanHint.includes(cleanActTitle);
        });
      }
    }

    if (!matched) {
      matched = liveActs.find((a) => {
        const s = a.slug.toLowerCase();
        return s.startsWith(clean) || s.startsWith(`the-${clean}-`) || clean.startsWith(s);
      });
    }

    if (!matched) {
      matched = liveActs.find((a) => {
        const s = a.slug.toLowerCase();
        return s.includes(clean);
      });
    }

    if (!matched) {
      const normalizedQuery = clean.replace(/[-_]/g, " ").replace(/^the\s+/i, "").replace(/\s+act.*$/i, "").trim();
      if (normalizedQuery.length >= 4) {
        matched = liveActs.find((a) => {
          const normalizedTitle = a.title.toLowerCase().replace(/[^a-z0-9\s]/g, " ");
          return normalizedTitle.includes(normalizedQuery);
        });
      }
    }

    if (!matched) {
      console.warn(`[IndiaCodeService] ⚠️ Act '${clean}' not found in 848+ Central Acts directory.`);
      return null;
    }

    try {
      console.log(`[IndiaCodeService] 📥 Fetching live enactment text: https://legislations.in${matched.href}...`);
      const resp = await fetch(`https://legislations.in${matched.href}`, {
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) {
        console.warn(`[IndiaCodeService] ⚠️ Failed to fetch enactment text: HTTP ${resp.status}`);
        return null;
      }

      const html = await resp.text();
      const longTitleMatch = html.match(/<p class="act-long-title"[^>]*>([\s\S]*?)<\/p>/i);
      const longTitle = longTitleMatch
        ? longTitleMatch[1]
            .replace(/<[^>]*>/g, "")
            .replace(/&quot;|&#34;/g, '"')
            .replace(/&#39;|&apos;/g, "'")
            .replace(/&amp;/g, "&")
            .trim()
        : matched.title;

      // Match the semantic section/heading classes, not a specific heading level
      // (the source has used both h2 and h3, and may change its markup again).
      const secRegex = /<section\b(?=[^>]*\bclass=["'][^"']*\bact-section\b[^"']*["'])(?=[^>]*\bid=["']([^"']+)["'])[^>]*>([\s\S]*?)<\/section>/gi;
      const headingRegex = /<([a-z][\w:-]*)\b(?=[^>]*\bclass=["'][^"']*\bact-section-heading\b[^"']*["'])[^>]*>([\s\S]*?)<\/\1>/i;
      const parsedSections: Array<{ number: string; heading: string; text: string }> = [];
      let m;

      while ((m = secRegex.exec(html)) !== null) {
        const secId = m[1];
        const sectionHtml = m[2];
        const headingMatch = headingRegex.exec(sectionHtml);
        if (!headingMatch) continue;
        const headingRaw = headingMatch[2].replace(/<[^>]*>/g, "").trim();
        const bodyHtml = sectionHtml.slice(headingMatch.index + headingMatch[0].length);

        const numMatch = headingRaw.match(/^(\d+[a-zA-Z]?|[a-zA-Z]+)\.\s*(.*)$/);
        const num = numMatch ? numMatch[1] : secId.replace(/^sec-/i, "");
        const cleanHeading = numMatch ? numMatch[2].trim() : headingRaw;

        const cleanText = bodyHtml
          .replace(/<p[^>]*>/gi, "")
          .replace(/<\/p>/gi, "\n\n")
          .replace(/<br\s*\/?>/gi, "\n")
          .replace(/<[^>]*>/g, "")
          .replace(/&quot;|&#34;/g, '"')
          .replace(/&#39;|&apos;/g, "'")
          .replace(/&amp;/g, "&")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&nbsp;/g, " ")
          .trim();

        parsedSections.push({
          number: num,
          heading: cleanHeading || headingRaw,
          text: cleanText || `${cleanHeading} under ${matched.title}`,
        });
      }

      const overview: IIndiaCodeActOverview = {
        act: {
          id: matched.slug,
          short_title: matched.title,
          long_title: longTitle,
          act_number: matched.act_number,
          act_year: matched.act_year,
          ministry: matched.ministry,
          jurisdiction: "Central",
          section_count: parsedSections.length || matched.section_count,
          in_force: true,
          unit: "section",
        },
        count: parsedSections.length,
        sections: parsedSections.map((s) => ({
          number: s.number,
          heading: s.heading,
          words: s.text.split(/\s+/).length,
          indexable: true,
        })),
        schedules: [],
        amendments: [],
      };

      const result: ILiveParsedAct = {
        overview,
        sections: parsedSections,
      };

      IndiaCodeService.parsedActDetailsCache.set(matched.slug.toLowerCase(), {
        timestamp: Date.now(),
        data: result,
      });
      IndiaCodeService.parsedActDetailsCache.set(clean, {
        timestamp: Date.now(),
        data: result,
      });

      return result;
    } catch (err) {
      console.warn(`Failed to fetch live act details for ${matched.href}:`, err);
      return null;
    }
  }

  async searchActs(
    query: string,
    options?: {
      jurisdiction?: string;
      ministry?: string;
      year?: number;
      limit?: number;
      offset?: number;
    }
  ) {
    const limit = Math.min(100, Math.max(1, Number(options?.limit) || 20));
    const offset = Math.max(0, Number(options?.offset) || 0);
    const cleanQuery = (query || "").trim().toLowerCase();

    console.log(`[IndiaCodeService] 🔍 searchActs called: query="${query || ""}", jurisdiction="${options?.jurisdiction || "all"}", limit=${limit}, offset=${offset}`);

    if (!IndiaCodeService.externalApiDisabled) {
      try {
        const params = new URLSearchParams();
        if (query) params.append("q", query);
        if (options?.jurisdiction) params.append("jurisdiction", options.jurisdiction);
        if (options?.ministry) params.append("ministry", options.ministry);
        if (options?.year) params.append("year", String(options.year));
        params.append("limit", String(limit));
        params.append("offset", String(offset));

        const url = `${INDIA_CODE_BASE_URL}/acts?${params.toString()}`;
        console.log(`[IndiaCodeService] 🌐 Probing external IndiaCode API: ${url}`);
        const response = await fetch(url, {
          headers: this.getExternalApiHeaders(),
          signal: AbortSignal.timeout(1200),
        });
        if (response.ok) {
          const data = (await response.json()) as {
            acts?: Array<Record<string, unknown>>;
            total?: number;
            next?: string | null;
          };
          const rawActs = data.acts || [];
          const externalActs: IIndiaCodeSearchResult[] = rawActs.map((a) => {
            const actId = String(a.id || a.slug || "");
            const actTitle = String(a.short_title || a.title || "Statutory Act");
            const actNum = a.act_number ? String(a.act_number) : (a.actNumber ? String(a.actNumber) : undefined);
            const actYr = typeof a.act_year === "number" ? a.act_year : (typeof a.actYear === "number" ? a.actYear : undefined);
            const secCount = Number(a.section_count ?? a.totalSections ?? 0);
            return {
              id: actId,
              slug: actId,
              short_title: actTitle,
              title: actTitle,
              act_number: actNum,
              actNumber: actNum,
              act_year: actYr,
              actYear: actYr,
              section_count: secCount,
              totalSections: secCount,
              jurisdiction: a.jurisdiction ? String(a.jurisdiction) : "Central",
              ministry: a.ministry ? String(a.ministry) : undefined,
              url: a.url ? String(a.url) : "",
            };
          });

          if (externalActs.length > 0) {
            console.log(`[IndiaCodeService] ✅ External API responded with ${externalActs.length} enactments.`);
            return {
              total: typeof data.total === "number" ? data.total : externalActs.length,
              count: externalActs.length,
              limit,
              offset,
              next: data.next || null,
              acts: externalActs,
            };
          }
        } else {
          console.log(`[IndiaCodeService] ℹ️ External API returned HTTP ${response.status} (${response.statusText}). Gracefully falling back to PostgreSQL + Live Central Acts Directory.`);
          if (response.status === 410 || response.status === 404) {
            IndiaCodeService.externalApiDisabled = true;
          }
        }
      } catch (err: unknown) {
        console.log(`[IndiaCodeService] ℹ️ External API unreachable (${(err as Error)?.message || err}). Falling back to PostgreSQL + Live Central Acts Directory.`);
        IndiaCodeService.externalApiDisabled = true;
      }
    }

    const conditions = [];

    if (cleanQuery) {
      conditions.push(
        or(
          ilike(bareActs.title, `%${cleanQuery}%`),
          ilike(bareActs.slug, `%${cleanQuery}%`),
          ilike(bareActs.shortCode, `%${cleanQuery}%`),
          ilike(bareActs.description, `%${cleanQuery}%`),
          ilike(bareActs.actNumber, `%${cleanQuery}%`)
        )
      );
    }

    if (options?.jurisdiction) {
      const targetJur = options.jurisdiction.toLowerCase().trim();
      if (targetJur === "central") {
        conditions.push(eq(bareActs.jurisdiction, "central"));
      } else if (targetJur === "state") {
        conditions.push(eq(bareActs.jurisdiction, "state"));
      } else {
        conditions.push(
          or(
            eq(bareActs.jurisdiction, "state"),
            ilike(bareActs.stateJurisdiction, `%${targetJur}%`)
          )
        );
      }
    }

    if (options?.year) {
      conditions.push(eq(bareActs.actYear, options.year));
    }

    if (options?.ministry) {
      conditions.push(ilike(bareActs.ministry, `%${options.ministry.trim()}%`));
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const dbActs = await db
      .select()
      .from(bareActs)
      .where(whereClause)
      .orderBy(bareActs.title);

    const liveCentralActs = await this.fetchLiveCentralActs();
    let matchingLiveActs: IIndiaCodeSearchResult[] = [];

    if (options?.jurisdiction !== "state") {
      const terms = cleanQuery ? cleanQuery.split(/\s+/).filter(Boolean) : [];
      const mappedSlug =
        IndiaCodeService.SLUG_ALIASES[cleanQuery] ||
        IndiaCodeService.SLUG_ALIASES[cleanQuery.replace(/\s+/g, "-")] ||
        IndiaCodeService.SLUG_ALIASES[cleanQuery.replace(/\s+act.*$/i, "")] ||
        IndiaCodeService.SLUG_ALIASES[cleanQuery.replace(/\s+act.*$/i, "").replace(/\s+/g, "-")];

      const filteredLive = liveCentralActs.filter((a) => {
        if (options?.year && a.act_year !== options.year) return false;
        if (options?.ministry && !a.ministry?.toLowerCase().includes(options.ministry.toLowerCase())) return false;
        if (mappedSlug && (a.slug.toLowerCase() === mappedSlug.toLowerCase() || a.id.toLowerCase() === mappedSlug.toLowerCase())) {
          return true;
        }
        if (terms.length > 0) {
          const searchSpace = `${a.title} ${a.slug} ${a.act_number || ""} ${a.ministry || ""} ${(a.aliases || []).join(" ")}`.toLowerCase();
          return terms.every((t) => searchSpace.includes(t));
        }
        return true;
      });

      matchingLiveActs = filteredLive.map((a) => ({
        id: a.slug,
        slug: a.slug,
        short_title: a.title,
        title: a.title,
        act_number: a.act_number,
        actNumber: a.act_number,
        act_year: a.act_year,
        actYear: a.act_year,
        section_count: a.section_count || 0,
        totalSections: a.section_count || 0,
        jurisdiction: "Central",
        ministry: a.ministry,
        url: `https://legislations.in${a.href}`,
      }));
    }

    const actMap = new Map<string, IIndiaCodeSearchResult>();
    for (const d of dbActs) {
      actMap.set(d.slug.toLowerCase(), {
        id: d.slug,
        slug: d.slug,
        short_title: d.title,
        title: d.title,
        act_number: d.actNumber || undefined,
        actNumber: d.actNumber || undefined,
        act_year: d.actYear || undefined,
        actYear: d.actYear || undefined,
        section_count: d.totalSections || 0,
        totalSections: d.totalSections || 0,
        jurisdiction: d.jurisdiction === "state" ? (d.stateJurisdiction || "State") : "Central",
        ministry: d.ministry || undefined,
        url: "",
      });
    }

    const isLiveActAlreadyInMap = (laSlug: string, laTitle: string): boolean => {
      const cleanKey = laSlug.toLowerCase();
      if (actMap.has(cleanKey)) return true;
      const mapped = IndiaCodeService.SLUG_ALIASES[cleanKey];
      if (mapped && actMap.has(mapped.toLowerCase())) return true;
      for (const [alias, canonical] of Object.entries(IndiaCodeService.SLUG_ALIASES)) {
        if (canonical.toLowerCase() === cleanKey && actMap.has(alias.toLowerCase())) return true;
        if (alias.toLowerCase() === cleanKey && actMap.has(canonical.toLowerCase())) return true;
      }
      const normTitle = (laTitle || "").toLowerCase().replace(/[^a-z0-9]/g, "");
      for (const existing of actMap.values()) {
        const existingNorm = (existing.title || "").toLowerCase().replace(/[^a-z0-9]/g, "");
        if (normTitle && existingNorm === normTitle) return true;
      }
      return false;
    };

    for (const la of matchingLiveActs) {
      const key = (la.slug || la.id || "").toLowerCase();
      if (key && !isLiveActAlreadyInMap(key, la.title || "")) {
        actMap.set(key, la);
      }
    }

    const allActs = Array.from(actMap.values()).sort((a, b) => {
      if (!cleanQuery) return 0;
      const aTitle = (a.title || "").toLowerCase();
      const bTitle = (b.title || "").toLowerCase();
      const aSlug = (a.slug || "").toLowerCase();
      const bSlug = (b.slug || "").toLowerCase();

      const aExact = aTitle === cleanQuery || aSlug === cleanQuery;
      const bExact = bTitle === cleanQuery || bSlug === cleanQuery;
      if (aExact && !bExact) return -1;
      if (!aExact && bExact) return 1;

      const aStarts = aTitle.startsWith(cleanQuery) || aSlug.startsWith(cleanQuery);
      const bStarts = bTitle.startsWith(cleanQuery) || bSlug.startsWith(cleanQuery);
      if (aStarts && !bStarts) return -1;
      if (!aStarts && bStarts) return 1;

      const aIncludes = aTitle.includes(cleanQuery);
      const bIncludes = bTitle.includes(cleanQuery);
      if (aIncludes && !bIncludes) return -1;
      if (!aIncludes && bIncludes) return 1;

      return 0;
    });

    const total = allActs.length;
    const paginated = allActs.slice(offset, offset + limit);

    console.log(`[IndiaCodeService] 📊 searchActs completed: ${dbActs.length} from DB, ${matchingLiveActs.length} live matches. Returning ${paginated.length} of ${total} total acts.`);

    return {
      total,
      count: paginated.length,
      limit,
      offset,
      next: offset + limit < total ? String(offset + limit) : null,
      acts: paginated,
    };
  }

  async searchProvisions(
    query: string,
    options?: {
      limit?: number;
      offset?: number;
      kind?: string;
    }
  ): Promise<{
    total: number;
    count: number;
    limit: number;
    offset: number;
    next: string | null;
    results: IIndiaCodeSearchProvisionHit[];
  }> {
    const cleanQuery = (query || "").trim();
    if (!cleanQuery) {
      return { total: 0, count: 0, limit: 15, offset: 0, next: null, results: [] };
    }

    const limit = Math.min(50, Math.max(1, Number(options?.limit) || 15));
    const offset = Math.max(0, Number(options?.offset) || 0);

    if (!IndiaCodeService.externalApiDisabled) {
      try {
        const params = new URLSearchParams({
          q: cleanQuery,
          limit: String(limit),
          offset: String(offset),
          kind: options?.kind || "section,rule,act",
        });
        const url = `${INDIA_CODE_BASE_URL}/search?${params.toString()}`;
        const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
        if (response.ok) {
          const data = (await response.json()) as {
            total: number;
            count: number;
            limit: number;
            offset: number;
            next: string | null;
            results: IIndiaCodeSearchProvisionHit[];
          };
          return {
            total: Number(data.total) || 0,
            count: data.results?.length || 0,
            limit,
            offset,
            next: data.next || null,
            results: data.results || [],
          };
        } else if (response.status === 410 || response.status === 404) {
          IndiaCodeService.externalApiDisabled = true;
        }
      } catch {
        // Fall through to database
      }
    }

    const matchingDbSections = await db.query.bareActSections.findMany({
      where: or(
        ilike(bareActSections.title, `%${cleanQuery}%`),
        ilike(bareActSections.content, `%${cleanQuery}%`),
        ilike(bareActSections.sectionNumber, `%${cleanQuery}%`)
      ),
      limit,
      offset,
      with: {
        act: true,
      },
    });

    const results: IIndiaCodeSearchProvisionHit[] = matchingDbSections.map((sec) => ({
      kind: "section",
      ref: `${sec.act?.slug || "act"}/${sec.sectionNumber}`,
      title: `${sec.sectionNumber}: ${sec.title}`,
      act: sec.act?.title || "Statutory Act",
      snippet: sec.content.slice(0, 160) + (sec.content.length > 160 ? "..." : ""),
      url: "",
    }));

    return {
      total: results.length,
      count: results.length,
      limit,
      offset,
      next: null,
      results,
    };
  }

  async getCPCOrder(order: string | number): Promise<{
    order?: string;
    order_arabic?: number;
    title?: string;
    rules?: Array<{ rule: string; heading: string; words?: number; url?: string }>;
  } | null> {
    const cleanOrd = String(order).trim().toLowerCase();
    const url = `${INDIA_CODE_BASE_URL}/cpc/order/${encodeURIComponent(cleanOrd)}`;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (!response.ok) return null;
      return (await response.json()) as {
        order?: string;
        order_arabic?: number;
        title?: string;
        rules?: Array<{ rule: string; heading: string; words?: number; url?: string }>;
      };
    } catch {
      return null;
    }
  }

  private truncate(value: string | null | undefined, maxLen: number): string {
    const str = (value ?? "").trim();
    return str.length > maxLen ? str.slice(0, maxLen) : str;
  }

  private truncateNullable(value: string | null | undefined, maxLen: number): string | null {
    const str = (value ?? "").trim();
    if (!str) return null;
    return str.length > maxLen ? str.slice(0, maxLen) : str;
  }

  private buildSectionSlug(actSlug: string, pureNum: string): string {
    const cleanNum =
      pureNum
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, "-")
        .replace(/^-+|-+$/g, "") || "sec";
    const suffix = `-section-${cleanNum}`;
    const maxPrefix = Math.max(1, 255 - suffix.length);
    const prefix = (actSlug || "act").toLowerCase().slice(0, maxPrefix).replace(/-+$/g, "");
    return `${prefix}${suffix}`.slice(0, 255);
  }

  public async autoPersistActToDatabase(liveAct: ILiveParsedAct): Promise<void> {
    const { overview, sections } = liveAct;
    const act = overview.act;
    if (!act || !act.id) return;
    if (sections.length === 0) {
      console.warn(
        `[IndiaCodeService] ⚠️ Skipping persistence for '${act.short_title}': parsed 0 sections.`
      );
      return;
    }

    console.log(`[IndiaCodeService] 💾 Auto-persisting enactment '${act.short_title}' (${act.id}) with ${sections.length} sections into PostgreSQL...`);

    try {
      const aliasEntries = Object.entries(IndiaCodeService.SLUG_ALIASES);
      const matchingAliases = aliasEntries
        .filter(([alias, target]) => target === act.id || alias === act.id)
        .flatMap(([alias, target]) => [alias, target]);
      const possibleSlugs = Array.from(new Set([act.id, ...matchingAliases]));

      const existing = await db.query.bareActs.findFirst({
        where: or(...possibleSlugs.map((s) => eq(bareActs.slug, s))),
      });

      let actId = existing?.id;
      if (!existing) {
        const category = this.deduceCategory(act.short_title, act.long_title, act.id);
        const shortCode = this.truncate(this.deriveShortCode(act.short_title, act.id), 50);
        const safeSlug = this.truncate(act.id, 255);
        const [inserted] = await db
          .insert(bareActs)
          .values({
            title: this.truncate(act.short_title, 255),
            shortCode,
            slug: safeSlug,
            longTitle: act.long_title || act.short_title,
            actNumber: this.truncateNullable(act.act_number, 100),
            actYear: act.act_year || new Date().getFullYear(),
            category,
            jurisdiction: act.jurisdiction === "state" ? "state" : "central",
            ministry: this.truncateNullable(act.ministry, 255),
            status: "active",
            source: "system_seed",
            isFeatured: false,
            totalSections: 0,
            totalChapters: 0,
            description: act.long_title || `Enactment: ${act.short_title}`,
            keywords: [act.short_title.toLowerCase(), safeSlug, shortCode.toLowerCase()],
          })
          .returning();
        actId = inserted.id;
      }

      if (!actId || sections.length === 0) return;

      const existingSecs = await db
        .select({ sectionNumber: bareActSections.sectionNumber, slug: bareActSections.slug })
        .from(bareActSections)
        .where(eq(bareActSections.actId, actId));

      const existingSet = new Set(
        existingSecs.flatMap((s) => [
          s.sectionNumber.toLowerCase().trim(),
          s.sectionNumber.toLowerCase().replace(/^(section|article|order|rule)\s+/i, "").trim(),
          s.slug.toLowerCase().trim(),
        ])
      );
      const newSecRecords: (typeof bareActSections.$inferInsert)[] = [];

      for (let i = 0; i < sections.length; i++) {
        const sec = sections[i];
        const rawNum = String(sec.number).trim();
        const pureNum = rawNum.replace(/^(section|article|order|rule)\s+/i, "").trim();
        const secNumberStr = this.truncate(
          act.unit === "article" ? `Article ${pureNum}` : `Section ${pureNum}`,
          100
        );

        if (
          existingSet.has(rawNum.toLowerCase()) ||
          existingSet.has(pureNum.toLowerCase()) ||
          existingSet.has(secNumberStr.toLowerCase())
        ) {
          continue;
        }

        const secNumeric = this.parseNumeric(pureNum);
        const secSlug = this.buildSectionSlug(existing?.slug || act.id, pureNum);

        newSecRecords.push({
          actId,
          sectionType: act.unit === "article" ? "article" : "section",
          sectionNumber: secNumberStr,
          sectionNumeric: secNumeric,
          title: this.truncate(sec.heading || `Section ${pureNum}`, 500),
          slug: secSlug,
          content: sec.text || sec.heading || `Section ${pureNum} of ${act.short_title}`,
          bailableStatus: "not_applicable",
          cognizableStatus: "not_applicable",
          compoundableStatus: "not_applicable",
          orderIndex: i + 1,
          keywords: [pureNum.toLowerCase(), secNumberStr.toLowerCase(), (sec.heading || "").toLowerCase(), act.id],
        });
        existingSet.add(rawNum.toLowerCase());
        existingSet.add(pureNum.toLowerCase());
        existingSet.add(secNumberStr.toLowerCase());
      }

      if (newSecRecords.length > 0) {
        for (let i = 0; i < newSecRecords.length; i += 50) {
          const chunk = newSecRecords.slice(i, i + 50);
          await db.insert(bareActSections).values(chunk).onConflictDoNothing();
        }
      }

      const [{ actualCount }] = await db
        .select({ actualCount: count(bareActSections.id) })
        .from(bareActSections)
        .where(eq(bareActSections.actId, actId));

      await db
        .update(bareActs)
        .set({
          totalSections: Number(actualCount || 0),
        })
        .where(eq(bareActs.id, actId));

      console.log(`[IndiaCodeService] ✅ Successfully auto-persisted '${act.short_title}' to PostgreSQL (${newSecRecords.length} new provisions saved, ${actualCount} total in DB).`);
    } catch (err) {
      console.warn(`[IndiaCodeService] ⚠️ Auto-persist error for '${act.id}':`, err);
    }
  }

  async getActOverview(actSlug: string, hintTitle?: string): Promise<IIndiaCodeActOverview> {
    if (!actSlug || typeof actSlug !== "string") {
      throw new AppError("A valid actSlug is required", 400);
    }
    let cleanSlug = actSlug.toLowerCase().trim();
    if (IndiaCodeService.SLUG_ALIASES[cleanSlug]) {
      cleanSlug = IndiaCodeService.SLUG_ALIASES[cleanSlug];
    }

    console.log(`[IndiaCodeService] 📖 getActOverview requested for: "${actSlug}" (resolved: "${cleanSlug}")`);

    if (!IndiaCodeService.externalApiDisabled) {
      try {
        const url = `${INDIA_CODE_BASE_URL}/acts/${cleanSlug}`;
        const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
        if (response.ok) {
          console.log(`[IndiaCodeService] ✅ External API returned overview for '${cleanSlug}'.`);
          return (await response.json()) as IIndiaCodeActOverview;
        } else {
          console.log(`[IndiaCodeService] ℹ️ External API returned HTTP ${response.status} (${response.statusText}). Checking PostgreSQL database...`);
          if (response.status === 410 || response.status === 404) {
            IndiaCodeService.externalApiDisabled = true;
          }
        }
      } catch {
        IndiaCodeService.externalApiDisabled = true;
      }
    }

    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanSlug);
    const slugCandidates = isUuid ? [] : this.getAliasCandidates(cleanSlug);
    const dbAct = await db.query.bareActs.findFirst({
      where: isUuid ? eq(bareActs.id, cleanSlug) : inArray(bareActs.slug, slugCandidates),
      with: {
        sections: {
          orderBy: (sec, { asc }) => [asc(sec.orderIndex), asc(sec.sectionNumeric)],
        },
        schedules: {
          orderBy: (sch, { asc }) => [asc(sch.orderIndex)],
        },
      },
    });

    if (dbAct && dbAct.sections && dbAct.sections.length > 0) {
      const sections = dbAct.sections;
      const schedules = dbAct.schedules || [];
      console.log(`[IndiaCodeService] 💾 Found '${dbAct.title}' in PostgreSQL database with ${sections.length} sections and ${schedules.length} schedules. Serving directly from DB.`);
      return {
        act: {
          id: dbAct.slug,
          short_title: dbAct.title,
          long_title: dbAct.longTitle || dbAct.description || dbAct.title,
          act_number: dbAct.actNumber || undefined,
          act_year: dbAct.actYear || undefined,
          enact_date: dbAct.enactmentDate || undefined,
          enforcement_date: dbAct.enforcementDate || undefined,
          ministry: dbAct.ministry || undefined,
          jurisdiction: dbAct.jurisdiction === "state" ? (dbAct.stateJurisdiction || "State") : "Central",
          section_count: dbAct.totalSections || sections.length,
          in_force: dbAct.status === "active",
          unit: sections[0]?.sectionType === "article" ? "article" : "section",
        },
        count: sections.length,
        sections: sections.map((s) => ({
          number: s.sectionNumber.replace(/^(Section|Article|Order|Rule)\s+/i, ""),
          heading: s.title || `Section ${s.sectionNumber}`,
          words: s.content ? s.content.split(/\s+/).length : undefined,
          indexable: true,
        })),
        schedules: schedules.map((sch) => ({
          ord: sch.orderIndex,
          title: sch.title || sch.scheduleNumber,
        })),
        amendments: [],
      };
    }

    console.log(`[IndiaCodeService] 🏛️ Act '${cleanSlug}' not yet in database or has 0 sections in DB. Querying live parliamentary repository...`);
    const liveAct = await this.fetchLiveActDetails(cleanSlug, hintTitle || dbAct?.title);
    if (liveAct) {
      console.log(`[IndiaCodeService] 📥 Live enactment fetched: '${liveAct.overview.act.short_title}' (${liveAct.sections.length} sections). Auto-persisting to database...`);
      await this.autoPersistActToDatabase(liveAct);
      return liveAct.overview;
    }

    if (dbAct) {
      console.log(`[IndiaCodeService] ℹ️ Serving Act '${dbAct.title}' from DB (has 0 provisions in live registry).`);
      return {
        act: {
          id: dbAct.slug,
          short_title: dbAct.title,
          long_title: dbAct.longTitle || dbAct.description || dbAct.title,
          act_number: dbAct.actNumber || undefined,
          act_year: dbAct.actYear || undefined,
          enact_date: dbAct.enactmentDate || undefined,
          enforcement_date: dbAct.enforcementDate || undefined,
          ministry: dbAct.ministry || undefined,
          jurisdiction: dbAct.jurisdiction === "state" ? (dbAct.stateJurisdiction || "State") : "Central",
          section_count: dbAct.totalSections || 0,
          in_force: dbAct.status === "active",
          unit: "section",
        },
        count: 0,
        sections: [],
        schedules: [],
        amendments: [],
      };
    }

    throw new AppError(`Act '${actSlug}' not found in database or live statutory directory.`, 404);
  }

  async getSection(actSlug: string, sectionNumber: string): Promise<IIndiaCodeSectionDetail> {
    if (!actSlug || !sectionNumber) {
      throw new AppError("Both actSlug and sectionNumber are required", 400);
    }
    let cleanSlug = actSlug.toLowerCase().trim();
    if (IndiaCodeService.SLUG_ALIASES[cleanSlug]) {
      cleanSlug = IndiaCodeService.SLUG_ALIASES[cleanSlug];
    }
    const cleanNumber = sectionNumber.trim();
    console.log(`[IndiaCodeService] 📄 getSection requested: Act="${actSlug}", Provision="${cleanNumber}"`);

    if (!IndiaCodeService.externalApiDisabled) {
      try {
        let url = `${INDIA_CODE_BASE_URL}/${cleanSlug}/section/${encodeURIComponent(cleanNumber)}`;
        if (cleanSlug === "cpc" && /order/i.test(cleanNumber)) {
          const orderRuleMatch = cleanNumber.match(/order[-_\s/]*(\d+|[a-z]+)(?:[-_\s/]*rule[-_\s/]*(\d+))?/i);
          if (orderRuleMatch) {
            const ord = orderRuleMatch[1];
            const rl = orderRuleMatch[2];
            url = rl
              ? `${INDIA_CODE_BASE_URL}/cpc/order/${ord}/rule/${rl}`
              : `${INDIA_CODE_BASE_URL}/cpc/order/${ord}`;
          }
        }

        const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(3000) });
        if (response.ok) {
          const rawData = (await response.json()) as IRawIndiaCodeSectionResponse;
          if (rawData.order && (rawData.heading || rawData.rules)) {
            const ruleText =
              rawData.text ||
              rawData.html ||
              (Array.isArray(rawData.rules)
                ? rawData.rules.map((r) => `${r.rule}. ${r.heading}`).join("\n\n")
                : "");
            return {
              act: {
                id: "cpc",
                short_title: (rawData.act_title as string) || "The Code of Civil Procedure, 1908",
                act_year: 1908,
                unit: "rule",
              },
              section: {
                number: rawData.rule
                  ? `Order ${rawData.order_arabic || rawData.order} Rule ${rawData.rule}`
                  : `Order ${rawData.order_arabic || rawData.order}`,
                heading: (rawData.heading || rawData.title || `Order ${rawData.order_arabic || rawData.order}`) as string,
                text: ruleText,
              },
              classification: [],
              judgments: [],
            };
          }
          return rawData as unknown as IIndiaCodeSectionDetail;
        } else if (response.status === 410 || response.status === 404) {
          IndiaCodeService.externalApiDisabled = true;
        }
      } catch {
        // Fall through to database
      }
    }

    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanSlug);
    const slugCandidates = isUuid ? [] : this.getAliasCandidates(cleanSlug);
    const dbAct = await db.query.bareActs.findFirst({
      where: isUuid ? eq(bareActs.id, cleanSlug) : inArray(bareActs.slug, slugCandidates),
    });

    if (dbAct) {
      const pureNum = cleanNumber.replace(/^(section|article|order|rule)\s+/i, "").trim();
      const secRecord = await db.query.bareActSections.findFirst({
        where: and(
          eq(bareActSections.actId, dbAct.id),
          or(
            eq(bareActSections.sectionNumber, cleanNumber),
            eq(bareActSections.sectionNumber, `Section ${pureNum}`),
            eq(bareActSections.sectionNumber, `Article ${pureNum}`),
            eq(bareActSections.sectionNumber, pureNum),
            eq(bareActSections.slug, `${dbAct.slug}-section-${pureNum.toLowerCase()}`),
            eq(bareActSections.slug, cleanNumber.toLowerCase())
          )
        ),
      });

      if (secRecord) {
        console.log(`[IndiaCodeService] 💾 Served Section ${cleanNumber} of '${dbAct.title}' directly from PostgreSQL database.`);
        return {
          act: {
            id: dbAct.slug,
            short_title: dbAct.title,
            act_year: dbAct.actYear,
            unit: secRecord.sectionType || "section",
          },
          section: {
            number: secRecord.sectionNumber.replace(/^(Section|Article|Order|Rule)\s+/i, ""),
            heading: secRecord.title,
            text: secRecord.content,
          },
          classification:
            secRecord.punishment || secRecord.bailableStatus !== "not_applicable"
              ? [
                  {
                    punishment: secRecord.punishment || undefined,
                    bailable: secRecord.bailableStatus,
                    cognizable: secRecord.cognizableStatus,
                    triable_by: secRecord.triableBy || undefined,
                  },
                ]
              : [],
          judgments: (((secRecord.crossReferences as Record<string, unknown> | null)?.landmarkJudgments || []) as Array<{
            title: string;
            citation: string;
            summary?: string;
          }>).map((j) => ({
            title: j.title,
            citation: j.citation,
            ratio_decidendi: j.summary,
          })),
        };
      }
    }

    console.log(`[IndiaCodeService] 🏛️ Section '${cleanNumber}' not in DB. Querying live statutory repository for '${cleanSlug}'...`);
    const liveAct = await this.fetchLiveActDetails(cleanSlug);
    if (liveAct) {
      this.autoPersistActToDatabase(liveAct).catch((err) => {
        console.warn(`[IndiaCodeService] ⚠️ Auto-persist failed for '${cleanSlug}':`, err);
      });

      const pureNum = cleanNumber.replace(/^(section|article|order|rule)\s+/i, "").trim().toLowerCase();
      const sec = liveAct.sections.find(
        (s) =>
          s.number.toLowerCase() === pureNum ||
          s.number.toLowerCase() === cleanNumber.toLowerCase() ||
          s.number.replace(/\D/g, "") === pureNum.replace(/\D/g, "")
      );

      if (sec) {
        console.log(`[IndiaCodeService] 📥 Served Section ${sec.number} of '${liveAct.overview.act.short_title}' from live statutory repository.`);
        return {
          act: {
            id: liveAct.overview.act.id,
            short_title: liveAct.overview.act.short_title,
            act_year: liveAct.overview.act.act_year,
            unit: "section",
          },
          section: {
            number: sec.number,
            heading: sec.heading,
            text: sec.text,
          },
          classification: [],
          judgments: [],
        };
      }
    }

    throw new AppError(`Section '${sectionNumber}' of Act '${actSlug}' not found.`, 404);
  }

  public deriveShortCode(title: string, slug: string): string {
    const cleanTitle = title.replace(/^the\s+/i, "").replace(/,\s*\d{4}.*$/, "").trim();
    const words = cleanTitle.split(/\s+/).filter(Boolean);
    if (words.length === 1) return words[0].toUpperCase().slice(0, 10);
    const acronym = words.map((w) => w[0]).join("").toUpperCase();
    return acronym.slice(0, 15);
  }

  private classifyText(text: string): (typeof bareActCategoryEnum.enumValues)[number] {
    const combined = text.toLowerCase();

    if (
      /\bconstitution(al)?\b/.test(combined) ||
      combined.includes("citizenship") ||
      combined.includes("representation of the people") ||
      combined.includes("election commission") ||
      combined.includes("delimitation") ||
      combined.includes("right to information") ||
      combined.includes("protection of human rights") ||
      combined.includes("lokpal") ||
      combined.includes("official languages") ||
      combined.includes("readjustment of representation") ||
      combined.includes("constituencies") ||
      combined.includes("scheduled castes") ||
      combined.includes("scheduled tribes") ||
      combined.includes("commission for minorities") ||
      combined.includes("commission for women")
    ) {
      return "constitutional";
    }
    if (
      combined.includes("penal") ||
      combined.includes("criminal") ||
      combined.includes("sanhita") ||
      combined.includes("sakshya") ||
      combined.includes("offence") ||
      combined.includes("police") ||
      combined.includes("prevention of corruption") ||
      combined.includes("pocso") ||
      combined.includes("narcotic") ||
      combined.includes("unlawful activities")
    ) {
      return "criminal";
    }
    if (
      combined.includes("arbitration") ||
      combined.includes("conciliation") ||
      combined.includes("mediation")
    ) {
      return "arbitration_adr";
    }
    if (
      combined.includes("information technology") ||
      combined.includes("data protection") ||
      combined.includes("cyber") ||
      combined.includes("copyright") ||
      combined.includes("patent") ||
      combined.includes("trademark") ||
      combined.includes("trade mark")
    ) {
      return "cyber_ipr";
    }
    if (
      combined.includes("motor vehicles") ||
      combined.includes("traffic") ||
      combined.includes("carriage by road")
    ) {
      return "motor_accidents";
    }
    if (
      combined.includes("consumer") ||
      combined.includes("environment") ||
      combined.includes("pollution") ||
      combined.includes("air quality") ||
      combined.includes("forest") ||
      combined.includes("wildlife") ||
      combined.includes("biodiversity")
    ) {
      return "consumer_environment";
    }
    if (
      /\btax(ation|es)?\b/.test(combined) ||
      /\bgst\b/.test(combined) ||
      combined.includes("goods and services tax") ||
      /\bcustoms\b/.test(combined) ||
      /\bexcise\b/.test(combined) ||
      /\bstamp\b/.test(combined) ||
      /\bcess\b/.test(combined)
    ) {
      return "taxation";
    }
    if (
      combined.includes("labour") ||
      combined.includes("employment") ||
      combined.includes("industrial") ||
      combined.includes("wages") ||
      combined.includes("factory") ||
      combined.includes("factories") ||
      combined.includes("provident fund") ||
      combined.includes("gratuity") ||
      combined.includes("maternity") ||
      combined.includes("workplace")
    ) {
      return "labour_employment";
    }
    if (
      combined.includes("marriage") ||
      combined.includes("divorce") ||
      combined.includes("succession") ||
      combined.includes("domestic violence") ||
      combined.includes("guardian") ||
      combined.includes("adoption") ||
      combined.includes("family court")
    ) {
      return "family_personal";
    }
    if (
      combined.includes("bank") ||
      combined.includes("negotiable") ||
      combined.includes("sebi") ||
      combined.includes("securities") ||
      combined.includes("foreign exchange") ||
      combined.includes("insolvency") ||
      combined.includes("bankruptcy") ||
      combined.includes("securitisation") ||
      combined.includes("recovery of debts") ||
      combined.includes("insurance")
    ) {
      return "banking_finance";
    }
    if (
      combined.includes("company") ||
      combined.includes("companies") ||
      combined.includes("corporate") ||
      combined.includes("commercial") ||
      combined.includes("partnership") ||
      combined.includes("sale of goods") ||
      combined.includes("contract") ||
      combined.includes("competition")
    ) {
      return "corporate_commercial";
    }
    if (
      combined.includes("property") ||
      combined.includes("real estate") ||
      combined.includes("rera") ||
      combined.includes("transfer of property") ||
      combined.includes("tenancy") ||
      /\brent\b/.test(combined) ||
      combined.includes("land acquisition")
    ) {
      return "property_realestate";
    }
    if (
      combined.includes("civil procedure") ||
      combined.includes("limitation") ||
      combined.includes("specific relief") ||
      combined.includes("contempt of court") ||
      combined.includes("gram nyayalaya") ||
      combined.includes("legal services") ||
      /\bcourt(s)?\b/.test(combined) ||
      combined.includes("advocate")
    ) {
      return "civil_procedure";
    }
    return "general_special";
  }

  public deduceCategory(
    title: string,
    longTitle?: string,
    slug?: string
  ): (typeof bareActCategoryEnum.enumValues)[number] {
    const cleanSlug = (slug || "").replace(/[-_]/g, " ");
    const primary = this.classifyText(`${title} ${cleanSlug}`);
    if (primary !== "general_special") return primary;
    if (longTitle) return this.classifyText(longTitle);
    return "general_special";
  }

  public parseClassification(classifications?: IIndiaCodeSectionDetail["classification"]) {
    if (!classifications || classifications.length === 0) {
      return {
        bailableStatus: "not_applicable" as const,
        cognizableStatus: "not_applicable" as const,
        compoundableStatus: "not_applicable" as const,
        punishment: null,
        triableBy: null,
      };
    }

    const first = classifications[0];
    const bailableText = (first.bailable || "").toLowerCase();
    const cognizableText = (first.cognizable || "").toLowerCase();

    let bailableStatus: "bailable" | "non_bailable" | "not_applicable" = "not_applicable";
    if (bailableText.includes("non-bailable") || bailableText.includes("non bailable")) {
      bailableStatus = "non_bailable";
    } else if (bailableText.includes("bailable")) {
      bailableStatus = "bailable";
    }

    let cognizableStatus: "cognizable" | "non_cognizable" | "not_applicable" = "not_applicable";
    if (cognizableText.includes("non-cognizable") || cognizableText.includes("non cognizable")) {
      cognizableStatus = "non_cognizable";
    } else if (cognizableText.includes("cognizable")) {
      cognizableStatus = "cognizable";
    }

    return {
      bailableStatus,
      cognizableStatus,
      compoundableStatus: "not_applicable" as const,
      punishment: first.punishment || null,
      triableBy: first.triable_by || null,
    };
  }

  private parseNumeric(numStr: string): number {
    const match = numStr.match(/^(\d+)([a-zA-Z])?/);
    if (!match) return 0;
    const base = parseInt(match[1], 10);
    if (!match[2]) return base;
    const letterCode = match[2].toUpperCase().charCodeAt(0) - 64; // A=1, B=2
    return base + letterCode * 0.1;
  }

  async syncActsToDatabase(acts: IIndiaCodeSearchResult[]) {
    if (!acts || acts.length === 0) return;

    for (const act of acts) {
      if (!act.id || !act.short_title) continue;
      try {
        const category = this.deduceCategory(act.short_title, undefined, act.id);
        const shortCode = this.deriveShortCode(act.short_title, act.id);

        const isState = Boolean(
          act.jurisdiction &&
            act.jurisdiction.toLowerCase() !== "central" &&
            act.jurisdiction.toLowerCase() !== "union"
        );
        const stateJurisdiction = isState ? act.jurisdiction : null;
        const jurisdiction: "state" | "central" = isState ? "state" : "central";

        await db
          .insert(bareActs)
          .values({
            title: act.short_title,
            shortCode,
            slug: act.id,
            longTitle: act.short_title,
            actNumber: act.act_number ? `Act No. ${act.act_number} of ${act.act_year || ""}`.trim() : null,
            actYear: act.act_year || new Date().getFullYear(),
            category,
            jurisdiction,
            stateJurisdiction,
            ministry: act.ministry || null,
            status: act.in_force ? "active" : "amended",
            source: "system_seed",
            isFeatured: false,
            totalSections: 0,
            totalChapters: 0,
            description: `Statute enacted by Parliament/State Legislature in ${act.act_year || ""}.`,
            keywords: [act.short_title.toLowerCase(), act.id, shortCode.toLowerCase()],
          })
          .onConflictDoNothing({ target: bareActs.slug });
      } catch (err: unknown) {
        console.error(`Failed to background sync act '${act.id}':`, err);
      }
    }
  }

  async importActWithSections(
    actSlug: string,
    options?: {
      category?: string;
      maxSections?: number;
      batchSize?: number;
      uploadedByAdminId?: string;
      hintTitle?: string;
    }
  ) {
    console.log(`📥 Starting 1-Click Import from IndiaCode for: ${actSlug}`);
    const overview = await this.getActOverview(actSlug, options?.hintTitle);
    const { act, sections = [], schedules = [] } = overview;

    const category =
      (options?.category as (typeof bareActCategoryEnum.enumValues)[number] | undefined) ||
      this.deduceCategory(act.short_title, act.long_title, act.id);
    const shortCode = this.deriveShortCode(act.short_title, act.id);

    const isStateAct = Boolean(
      act.jurisdiction &&
        act.jurisdiction.toLowerCase() !== "central" &&
        act.jurisdiction.toLowerCase() !== "union"
    );
    const stateJurisdiction = isStateAct ? act.jurisdiction : null;
    const jurisdiction: "state" | "central" = isStateAct ? "state" : "central";

    let actRecord = await db.query.bareActs.findFirst({
      where: inArray(bareActs.slug, this.getAliasCandidates(act.id)),
    });

    if (!actRecord) {
      if (sections.length === 0) {
        throw new AppError(`Act '${act.short_title}' has 0 sections available in source; skipping empty import.`, 422);
      }
      const safeSlug = this.truncate(act.id, 255);
      const safeShortCode = this.truncate(shortCode, 50);
      const [inserted] = await db
        .insert(bareActs)
        .values({
          title: this.truncate(act.short_title, 255),
          shortCode: safeShortCode,
          slug: safeSlug,
          longTitle: act.long_title || act.short_title,
          actNumber: this.truncateNullable(
            act.act_number ? `Act No. ${act.act_number} of ${act.act_year || ""}`.trim() : null,
            100
          ),
          actYear: act.act_year || new Date().getFullYear(),
          category,
          jurisdiction,
          stateJurisdiction: this.truncateNullable(stateJurisdiction, 100),
          ministry: this.truncateNullable(act.ministry, 255),
          status: act.in_force ? "active" : "amended",
          enactmentDate: this.truncateNullable(act.enact_date, 50),
          enforcementDate: this.truncateNullable(act.enforcement_date, 50),
          source: "admin_upload",
          uploadedByAdminId: options?.uploadedByAdminId || null,
          isFeatured: false,
          totalSections: 0,
          totalChapters: 0,
          description: act.long_title || `Statute enacted by Parliament of India in ${act.act_year}.`,
          keywords: [act.short_title.toLowerCase(), safeSlug, safeShortCode.toLowerCase()],
        })
        .returning();
      actRecord = inserted;
      console.log(`  ✅ Created Act in DB: ${actRecord.title} (ID: ${actRecord.id})`);
    } else {
      await db
        .update(bareActs)
        .set({
          title: this.truncate(act.short_title, 255),
          longTitle: act.long_title || actRecord.longTitle,
        })
        .where(eq(bareActs.id, actRecord.id));
      console.log(`  🔄 Updated Act in DB: ${actRecord.title} (ID: ${actRecord.id})`);
    }

    const actId = actRecord.id;

    if (schedules && schedules.length > 0) {
      await db.delete(bareActSchedules).where(eq(bareActSchedules.actId, actId));
      for (const sch of schedules) {
        await db.insert(bareActSchedules).values({
          actId,
          scheduleNumber: `Schedule ${sch.ord || ""}`.trim(),
          title: sch.title || `Schedule ${sch.ord}`,
          content: sch.url ? `Available at: ${sch.url}` : "",
          orderIndex: sch.ord || 1,
        });
      }
      console.log(`  📋 Saved ${schedules.length} schedules.`);
    }

    const existingSections = await db
      .select({
        id: bareActSections.id,
        sectionNumber: bareActSections.sectionNumber,
      })
      .from(bareActSections)
      .where(eq(bareActSections.actId, actId));

    const existingSectionSet = new Set(
      existingSections.map((s) => s.sectionNumber.toLowerCase().trim())
    );

    const cachedLive = IndiaCodeService.parsedActDetailsCache.get(act.id.toLowerCase());
    const liveSectionsMap = new Map<string, string>();
    if (cachedLive?.data?.sections) {
      for (const s of cachedLive.data.sections) {
        liveSectionsMap.set(s.number.toLowerCase(), s.text);
      }
    }

    const newOutlineRecords: (typeof bareActSections.$inferInsert)[] = [];
    for (let idx = 0; idx < sections.length; idx++) {
      const sec = sections[idx];
      const pureNum = String(sec.number).replace(/^(section|article|order|rule)\s+/i, "").trim();
      const secNumberStr = this.truncate(
        `${act.unit === "article" ? "Article" : "Section"} ${pureNum}`,
        100
      );
      if (!existingSectionSet.has(secNumberStr.toLowerCase().trim())) {
        const secSlug = this.buildSectionSlug(actRecord.slug || act.id, pureNum);
        const secNumeric = this.parseNumeric(pureNum);
        const fullContent =
          liveSectionsMap.get(sec.number.toLowerCase()) ||
          liveSectionsMap.get(pureNum.toLowerCase()) ||
          sec.heading ||
          `${secNumberStr} of ${act.short_title}.`;
        newOutlineRecords.push({
          actId,
          sectionType: act.unit === "article" ? "article" : "section",
          sectionNumber: secNumberStr,
          sectionNumeric: secNumeric,
          title: this.truncate(sec.heading || `Provision ${pureNum}`, 500),
          slug: secSlug,
          content: fullContent,
          bailableStatus: "not_applicable",
          cognizableStatus: "not_applicable",
          compoundableStatus: "not_applicable",
          orderIndex: idx + 1,
          keywords: [secNumberStr.toLowerCase(), sec.heading?.toLowerCase() || "", act.id],
        });
        existingSectionSet.add(secNumberStr.toLowerCase().trim());
      }
    }

    if (newOutlineRecords.length > 0) {
      console.log(`  📋 Fast outline-inserting ${newOutlineRecords.length} sections into DB...`);
      for (let i = 0; i < newOutlineRecords.length; i += 50) {
        const chunk = newOutlineRecords.slice(i, i + 50);
        await db.insert(bareActSections).values(chunk).onConflictDoNothing();
      }
    }

    const [{ actualSectionCount }] = await db
      .select({ actualSectionCount: count(bareActSections.id) })
      .from(bareActSections)
      .where(eq(bareActSections.actId, actId));

    const totalSectionsInDb = Number(actualSectionCount || 0);
    await db
      .update(bareActs)
      .set({
        totalSections: totalSectionsInDb,
      })
      .where(eq(bareActs.id, actId));

    let importedSectionsCount = newOutlineRecords.length + existingSections.length;
    if (liveSectionsMap.size === 0 && !IndiaCodeService.externalApiDisabled) {
      const sectionsToImport = options?.maxSections ? sections.slice(0, options.maxSections) : sections.slice(0, 20);
      console.log(`  ⚡ Enriching statutory text for ${sectionsToImport.length} sections from IndiaCode...`);

      const batchSize = Math.max(1, options?.batchSize || 5);
      importedSectionsCount = 0;

      for (let i = 0; i < sectionsToImport.length; i += batchSize) {
        const chunk = sectionsToImport.slice(i, i + batchSize);
        await Promise.all(
          chunk.map(async (sec, idx) => {
            try {
              const secDetail = await this.getSection(act.id, sec.number);
              const { section, classification, judgments } = secDetail;
              if (!section) return;

              const secNumberStr = `${act.unit === "article" ? "Article" : "Section"} ${section.number}`;
              const secSlug = `${act.id}-section-${section.number.toLowerCase()}`;
              const parsedClass = this.parseClassification(classification);
              const secNumeric = this.parseNumeric(section.number);

              const landmarkJudgments = (judgments || []).map((j) => ({
                title: j.title,
                citation: j.citation,
                summary: j.applied_to_this_section || j.ratio_decidendi || undefined,
              }));

              const existingSec = await db.query.bareActSections.findFirst({
                where: and(eq(bareActSections.actId, actId), eq(bareActSections.sectionNumber, secNumberStr)),
              });

              if (!existingSec) {
                await db.insert(bareActSections).values({
                  actId,
                  sectionType: act.unit === "article" ? "article" : "section",
                  sectionNumber: secNumberStr,
                  sectionNumeric: secNumeric,
                  title: section.heading || `Provision ${section.number}`,
                  slug: secSlug,
                  content: section.text || section.html || section.heading,
                  punishment: parsedClass.punishment,
                  bailableStatus: parsedClass.bailableStatus,
                  cognizableStatus: parsedClass.cognizableStatus,
                  compoundableStatus: parsedClass.compoundableStatus,
                  triableBy: parsedClass.triableBy,
                  orderIndex: i + idx + 1,
                  keywords: [secNumberStr.toLowerCase(), section.heading?.toLowerCase() || "", act.id],
                  crossReferences: {
                    landmarkJudgments: landmarkJudgments.length ? landmarkJudgments : undefined,
                  },
                });
              } else {
                await db
                  .update(bareActSections)
                  .set({
                    title: section.heading || existingSec.title,
                    content: section.text || section.html || existingSec.content,
                    punishment: parsedClass.punishment || existingSec.punishment,
                    bailableStatus: parsedClass.bailableStatus || existingSec.bailableStatus,
                    cognizableStatus: parsedClass.cognizableStatus || existingSec.cognizableStatus,
                    triableBy: parsedClass.triableBy || existingSec.triableBy,
                    crossReferences: landmarkJudgments.length
                      ? { landmarkJudgments }
                      : existingSec.crossReferences,
                  })
                  .where(eq(bareActSections.id, existingSec.id));
              }
              importedSectionsCount++;
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              console.warn(`  ⚠️ Could not import section ${sec.number} of ${act.id}: ${message}`);
            }
          })
        );
      }
    }

    console.log(`🎉 Successfully imported ${importedSectionsCount} sections for ${act.short_title}!`);

    return {
      actId: actRecord.id,
      title: actRecord.title,
      slug: actRecord.slug,
      shortCode: actRecord.shortCode,
      totalSectionsAvailable: sections.length,
      importedSectionsCount,
      schedulesCount: schedules.length,
    };
  }

  async getOrFetchSection(actSlug: string, sectionNumber: string) {
    let cleanSlug = actSlug.toLowerCase().trim();
    if (IndiaCodeService.SLUG_ALIASES[cleanSlug]) {
      cleanSlug = IndiaCodeService.SLUG_ALIASES[cleanSlug];
    }
    const cleanNumber = sectionNumber
      .replace(new RegExp(`^${cleanSlug}[-_]section[-_]`, "i"), "")
      .replace(new RegExp(`^${cleanSlug}[-_]`, "i"), "")
      .replace(/^(section|article)[-_\s]+/i, "")
      .trim();

    const detail = await this.getSection(cleanSlug, cleanNumber);
    const { act, section, classification, judgments } = detail;
    if (!section) {
      throw new AppError(`Section ${sectionNumber} not found on IndiaCode.`, 404);
    }

    let actRecord = await db.query.bareActs.findFirst({
      where: inArray(bareActs.slug, this.getAliasCandidates(act.id)),
    });

    if (!actRecord) {
      const category = this.deduceCategory(act.short_title, undefined, act.id);
      const [newAct] = await db
        .insert(bareActs)
        .values({
          title: act.short_title,
          shortCode: this.deriveShortCode(act.short_title, act.id),
          slug: act.id,
          longTitle: act.short_title,
          actYear: act.act_year || new Date().getFullYear(),
          category,
          jurisdiction: "central",
          status: "active",
          source: "admin_upload",
          totalSections: 1,
        })
        .returning();
      actRecord = newAct;
    }

    const isOrderRule = act.unit === "rule" || /^order/i.test(section.number);
    const secNumberStr = isOrderRule
      ? (section.number.startsWith("Order") ? section.number : `Order ${section.number}`)
      : `${act.unit === "article" ? "Article" : "Section"} ${section.number}`;
    const secSlug = slugify(`${act.id}-${section.number}`, { lower: true, strict: true });
    const parsedClass = this.parseClassification(classification);
    const secNumeric = this.parseNumeric(section.number);

    const existing = await db.query.bareActSections.findFirst({
      where: and(
        eq(bareActSections.actId, actRecord.id),
        or(
          eq(bareActSections.slug, secSlug),
          eq(bareActSections.sectionNumber, secNumberStr)
        )
      ),
    });
    if (existing) {
      return existing;
    }

    const landmarkJudgments = (judgments || []).map((j) => ({
      title: j.title,
      citation: j.citation,
      summary: j.applied_to_this_section || j.ratio_decidendi || undefined,
    }));

    let [savedSection] = await db
      .insert(bareActSections)
      .values({
        actId: actRecord.id,
        sectionType: isOrderRule ? "order_rule" : (act.unit === "article" ? "article" : "section"),
        sectionNumber: secNumberStr,
        sectionNumeric: secNumeric,
        title: section.heading || `Provision ${section.number}`,
        slug: secSlug,
        content: section.text || section.html || section.heading,
        punishment: parsedClass.punishment,
        bailableStatus: parsedClass.bailableStatus,
        cognizableStatus: parsedClass.cognizableStatus,
        compoundableStatus: parsedClass.compoundableStatus,
        triableBy: parsedClass.triableBy,
        orderIndex: Math.floor(secNumeric) || 1,
        keywords: [secNumberStr.toLowerCase(), section.heading?.toLowerCase() || "", act.id],
        crossReferences: {
          landmarkJudgments: landmarkJudgments.length ? landmarkJudgments : undefined,
        },
      })
      .returning();

    return savedSection;
  }

  public getBulkIngestStatus(): IBulkIngestStatus {
    return {
      ...IndiaCodeService.bulkIngestStatus,
      errors: [...IndiaCodeService.bulkIngestStatus.errors],
    };
  }

  public cancelBulkIngest(): IBulkIngestStatus {
    if (IndiaCodeService.bulkIngestStatus.status === "running") {
      IndiaCodeService.bulkIngestCancelRequested = true;
    }
    return this.getBulkIngestStatus();
  }

  public async startBulkIngestAll(uploadedByAdminId?: string): Promise<IBulkIngestStatus> {
    if (IndiaCodeService.bulkIngestStatus.status === "running") {
      return this.getBulkIngestStatus();
    }

    const liveActs = await this.fetchLiveCentralActs();
    if (!liveActs.length) {
      throw new AppError("Could not load Central Acts directory from legislations.in.", 502);
    }

    const dbRows = await db
      .select({
        slug: bareActs.slug,
        actualSectionCount: count(bareActSections.id),
      })
      .from(bareActs)
      .leftJoin(bareActSections, eq(bareActs.id, bareActSections.actId))
      .groupBy(bareActs.id, bareActs.slug);

    const installedWithSections = new Set(
      dbRows
        .filter((r) => Number(r.actualSectionCount || 0) > 0)
        .map((r) => r.slug.toLowerCase().trim())
    );

    const pendingActs: ICentralActIndexItem[] = [];
    let skippedCount = 0;

    for (const act of liveActs) {
      const candidates = this.getAliasCandidates(act.slug);
      if (candidates.some((c) => installedWithSections.has(c))) {
        skippedCount++;
      } else {
        pendingActs.push(act);
      }
    }

    IndiaCodeService.bulkIngestCancelRequested = false;
    IndiaCodeService.bulkIngestStatus = {
      status: pendingActs.length === 0 ? "completed" : "running",
      total: liveActs.length,
      processed: skippedCount,
      imported: 0,
      skipped: skippedCount,
      failed: 0,
      currentActTitle: pendingActs[0]?.title || null,
      currentActSlug: pendingActs[0]?.slug || null,
      startedAt: new Date().toISOString(),
      finishedAt: pendingActs.length === 0 ? new Date().toISOString() : null,
      errors: [],
    };

    if (pendingActs.length > 0) {
      void this.runBulkIngestJob(pendingActs, uploadedByAdminId);
    }

    return this.getBulkIngestStatus();
  }

  private async runBulkIngestJob(
    pendingActs: ICentralActIndexItem[],
    uploadedByAdminId?: string
  ): Promise<void> {
    const CONCURRENCY = 3;
    let cursor = 0;

    const worker = async () => {
      while (cursor < pendingActs.length) {
        if (IndiaCodeService.bulkIngestCancelRequested) {
          return;
        }
        const idx = cursor++;
        const act = pendingActs[idx];
        IndiaCodeService.bulkIngestStatus.currentActTitle = act.title;
        IndiaCodeService.bulkIngestStatus.currentActSlug = act.slug;

        try {
          await this.importActWithSections(act.slug, {
            uploadedByAdminId,
            hintTitle: act.title,
          });
          IndiaCodeService.bulkIngestStatus.imported++;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          IndiaCodeService.bulkIngestStatus.failed++;
          if (IndiaCodeService.bulkIngestStatus.errors.length < 30) {
            IndiaCodeService.bulkIngestStatus.errors.push({
              slug: act.slug,
              title: act.title,
              error: message,
            });
          }
        } finally {
          IndiaCodeService.bulkIngestStatus.processed++;
        }

        // Gentle pacing to avoid rate-limiting legislations.in
        await new Promise((resolve) => setTimeout(resolve, 180));
      }
    };

    try {
      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, pendingActs.length) }, () => worker())
      );
      IndiaCodeService.bulkIngestStatus.status = IndiaCodeService.bulkIngestCancelRequested
        ? "cancelled"
        : "completed";
    } catch {
      IndiaCodeService.bulkIngestStatus.status = "failed";
    } finally {
      IndiaCodeService.bulkIngestStatus.currentActTitle = null;
      IndiaCodeService.bulkIngestStatus.currentActSlug = null;
      IndiaCodeService.bulkIngestStatus.finishedAt = new Date().toISOString();
    }
  }
}

export const indiaCodeService = new IndiaCodeService();
export default indiaCodeService;
