import { eq, ilike, or, sql } from "drizzle-orm";
import { asyncBufferFromUrl, parquetMetadataAsync, parquetReadObjects } from "hyparquet";
import { compressors } from "hyparquet-compressors";
import db from "../db/index.js";
import { courtJudgments, judgmentSyncCursors } from "../db/schema/index.js";
import { AppError } from "../middleware/errorHandler.js";
import {
  getCachedJudgmentAggregates,
  invalidateJudgmentStatsCache,
  matchCourtCount,
} from "../utils/judgmentStatsCache.js";
import { emitOpenLawJudgmentSyncStatus } from "../socket/socket.service.js";

const HF_DATASET_REPO = "vaquill/open-india-law";
const HF_RESOLVE_BASE = `https://huggingface.co/datasets/${HF_DATASET_REPO}/resolve/main`;

export interface IOpenLawCourt {
  key: string;
  label: string;
  courtLevel: "supreme_court" | "high_court";
  filename: string;
  approxSizeMb: number;
}

export interface IOpenLawCourtWithStats extends IOpenLawCourt {
  installedCount: number;
  totalRows: number;
  scannedRows: number;
  remainingRows: number;
  percentScanned: number;
  fullySynced: boolean;
  lastSyncedAt: string | null;
}

export interface IOpenLawJudgmentImportStatus {
  status: "idle" | "running" | "completed" | "cancelled" | "failed";
  requestedCourts: string[];
  limitPerCourt: number;
  mode: "latest" | "from_start";
  courtsTotal: number;
  courtsProcessed: number;
  currentCourt: string | null;
  currentStage: string | null;
  judgmentsImported: number;
  judgmentsSkipped: number;
  judgmentsFailed: number;
  startedAt: string | null;
  finishedAt: string | null;
  errors: Array<{ court: string; error: string }>;
}

export const OPEN_INDIA_LAW_COURTS: IOpenLawCourt[] = [
  { key: "supreme-court", label: "Supreme Court of India", courtLevel: "supreme_court", filename: "in_supreme-court_judgments.parquet", approxSizeMb: 3587 },
  { key: "delhi", label: "Delhi High Court", courtLevel: "high_court", filename: "in_delhi_judgments.parquet", approxSizeMb: 1896 },
  { key: "bombay", label: "Bombay High Court", courtLevel: "high_court", filename: "in_bombay_judgments.parquet", approxSizeMb: 4140 },
  { key: "madras", label: "Madras High Court", courtLevel: "high_court", filename: "in_madras_judgments.parquet", approxSizeMb: 4411 },
  { key: "calcutta", label: "Calcutta High Court", courtLevel: "high_court", filename: "in_calcutta_judgments.parquet", approxSizeMb: 694 },
  { key: "allahabad", label: "Allahabad High Court", courtLevel: "high_court", filename: "in_allahabad_judgments.parquet", approxSizeMb: 2883 },
  { key: "karnataka", label: "Karnataka High Court", courtLevel: "high_court", filename: "in_karnataka_judgments.parquet", approxSizeMb: 2801 },
  { key: "kerala", label: "Kerala High Court", courtLevel: "high_court", filename: "in_kerala_judgments.parquet", approxSizeMb: 4353 },
  { key: "gujarat", label: "Gujarat High Court", courtLevel: "high_court", filename: "in_gujarat_judgments.parquet", approxSizeMb: 2150 },
  { key: "rajasthan", label: "Rajasthan High Court", courtLevel: "high_court", filename: "in_rajasthan_judgments.parquet", approxSizeMb: 3815 },
  { key: "punjab-and-haryana", label: "Punjab and Haryana High Court", courtLevel: "high_court", filename: "in_punjab-and-haryana_judgments.parquet", approxSizeMb: 2202 },
  { key: "telangana", label: "Telangana High Court", courtLevel: "high_court", filename: "in_telangana_judgments.parquet", approxSizeMb: 4695 },
  { key: "andhra-pradesh", label: "Andhra Pradesh High Court", courtLevel: "high_court", filename: "in_andhra-pradesh_judgments.parquet", approxSizeMb: 1006 },
  { key: "madhya-pradesh", label: "Madhya Pradesh High Court", courtLevel: "high_court", filename: "in_madhya-pradesh_judgments.parquet", approxSizeMb: 1421 },
  { key: "patna", label: "Patna High Court", courtLevel: "high_court", filename: "in_patna_judgments.parquet", approxSizeMb: 3511 },
  { key: "chhattisgarh", label: "Chhattisgarh High Court", courtLevel: "high_court", filename: "in_chhattisgarh_judgments.parquet", approxSizeMb: 2446 },
  { key: "jharkhand", label: "Jharkhand High Court", courtLevel: "high_court", filename: "in_jharkhand_judgments.parquet", approxSizeMb: 1063 },
  { key: "orissa", label: "Orissa High Court", courtLevel: "high_court", filename: "in_orissa_judgments.parquet", approxSizeMb: 984 },
  { key: "gauhati", label: "Gauhati High Court", courtLevel: "high_court", filename: "in_gauhati_judgments.parquet", approxSizeMb: 1091 },
  { key: "himachal-pradesh", label: "Himachal Pradesh High Court", courtLevel: "high_court", filename: "in_himachal-pradesh_judgments.parquet", approxSizeMb: 966 },
  { key: "uttarakhand", label: "Uttarakhand High Court", courtLevel: "high_court", filename: "in_uttarakhand_judgments.parquet", approxSizeMb: 424 },
  { key: "jammu-and-kashmir", label: "Jammu and Kashmir High Court", courtLevel: "high_court", filename: "in_jammu-and-kashmir_judgments.parquet", approxSizeMb: 246 },
  { key: "tripura", label: "Tripura High Court", courtLevel: "high_court", filename: "in_tripura_judgments.parquet", approxSizeMb: 175 },
  { key: "manipur", label: "Manipur High Court", courtLevel: "high_court", filename: "in_manipur_judgments.parquet", approxSizeMb: 56 },
  { key: "meghalaya", label: "Meghalaya High Court", courtLevel: "high_court", filename: "in_meghalaya_judgments.parquet", approxSizeMb: 42 },
  { key: "sikkim", label: "Sikkim High Court", courtLevel: "high_court", filename: "in_sikkim_judgments.parquet", approxSizeMb: 22 },
];

const JUDGMENT_COLUMNS = [
  "case_id",
  "chunk_index",
  "title",
  "citation",
  "court",
  "court_type",
  "bench",
  "bench_strength",
  "judges",
  "petitioner",
  "respondent",
  "decision_date",
  "year",
  "description",
  "disposition",
  "source_url",
  "text",
];

interface IGroupedCase {
  caseId: string;
  title: string;
  citation: string | null;
  neutralCitation: string | null;
  court: string;
  courtLevel: "supreme_court" | "high_court" | "tribunal";
  decisionDate: string | null;
  year: number | null;
  bench: string | null;
  benchStrength: number | null;
  petitioner: string | null;
  respondent: string | null;
  description: string | null;
  disposition: string | null;
  sourceUrl: string | null;
  chunks: Array<{ idx: number; text: string }>;
}

class OpenIndiaLawJudgmentsService {
  private static importStatus: IOpenLawJudgmentImportStatus = {
    status: "idle",
    requestedCourts: [],
    limitPerCourt: 100,
    mode: "latest",
    courtsTotal: 0,
    courtsProcessed: 0,
    currentCourt: null,
    currentStage: null,
    judgmentsImported: 0,
    judgmentsSkipped: 0,
    judgmentsFailed: 0,
    startedAt: null,
    finishedAt: null,
    errors: [],
  };
  private static cancelRequested = false;
  private static cursorsTableEnsured = false;

  private async ensureCursorsTable(): Promise<void> {
    if (OpenIndiaLawJudgmentsService.cursorsTableEnsured) return;
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS "judgment_sync_cursors" (
        "court_key" varchar(100) PRIMARY KEY NOT NULL,
        "court_label" varchar(255) NOT NULL,
        "total_rows" integer DEFAULT 0 NOT NULL,
        "scanned_from_end" integer DEFAULT 0 NOT NULL,
        "scanned_from_start" integer DEFAULT 0 NOT NULL,
        "imported_count" integer DEFAULT 0 NOT NULL,
        "fully_synced" boolean DEFAULT false NOT NULL,
        "last_synced_at" timestamp,
        "created_at" timestamp DEFAULT now() NOT NULL,
        "updated_at" timestamp DEFAULT now()
      )
    `);
    OpenIndiaLawJudgmentsService.cursorsTableEnsured = true;
  }

  private getHfToken(): string {
    return (process.env.HF_TOKEN || process.env.HUGGINGFACE_TOKEN || "").trim();
  }

  private sanitizePgText(raw: string): string {
    // PostgreSQL strictly forbids NUL (0x00) bytes and unpaired UTF-16 surrogates in TEXT/VARCHAR
    const withoutNulls = raw.includes("\u0000") ? raw.replace(/\u0000/g, "") : raw;
    const wellFormed =
      typeof (withoutNulls as unknown as { toWellFormed?: () => string }).toWellFormed === "function"
        ? (withoutNulls as unknown as { toWellFormed: () => string }).toWellFormed()
        : withoutNulls;
    return wellFormed.trim();
  }

  private extractErrorMessage(err: unknown): string {
    if (err && typeof err === "object") {
      const cause = (err as { cause?: unknown }).cause;
      if (cause && typeof cause === "object" && "message" in cause && typeof cause.message === "string") {
        return cause.message.slice(0, 300);
      }
      if ("message" in err && typeof (err as { message?: unknown }).message === "string") {
        return ((err as { message: string }).message).slice(0, 300);
      }
    }
    return String(err).slice(0, 300);
  }

  private truncate(value: string | null | undefined, maxLen: number): string {
    const str = this.sanitizePgText(value ?? "");
    return str.length > maxLen ? str.slice(0, maxLen) : str;
  }

  private truncateNullable(value: string | null | undefined, maxLen: number): string | null {
    const str = this.sanitizePgText(value ?? "");
    if (!str) return null;
    return str.length > maxLen ? str.slice(0, maxLen) : str;
  }

  private toNum(val: unknown): number | null {
    if (typeof val === "bigint") return Number(val);
    if (typeof val === "number" && !Number.isNaN(val)) return Math.floor(val);
    if (typeof val === "string" && val.trim()) {
      const parsed = parseInt(val.trim(), 10);
      return Number.isNaN(parsed) ? null : parsed;
    }
    return null;
  }

  private toStr(val: unknown): string {
    if (typeof val === "string") return this.sanitizePgText(val);
    if (typeof val === "number" || typeof val === "bigint") return String(val);
    if (Array.isArray(val)) {
      return val
        .map((v) => this.sanitizePgText(String(v || "")))
        .filter(Boolean)
        .join(", ");
    }
    return "";
  }

  public getImportStatus(): IOpenLawJudgmentImportStatus {
    return {
      ...OpenIndiaLawJudgmentsService.importStatus,
      requestedCourts: [...OpenIndiaLawJudgmentsService.importStatus.requestedCourts],
      errors: [...OpenIndiaLawJudgmentsService.importStatus.errors],
    };
  }

  public cancelImport(): IOpenLawJudgmentImportStatus {
    if (OpenIndiaLawJudgmentsService.importStatus.status === "running") {
      OpenIndiaLawJudgmentsService.cancelRequested = true;
    }
    return this.getImportStatus();
  }

  public async listCourts(): Promise<{
    dataset: string;
    hfTokenConfigured: boolean;
    totalDbJudgments: number;
    courts: IOpenLawCourtWithStats[];
  }> {
    await this.ensureCursorsTable();
    const [agg, cursorRows] = await Promise.all([
      getCachedJudgmentAggregates(),
      db.select().from(judgmentSyncCursors),
    ]);

    const cursorMap = new Map(cursorRows.map((c) => [c.courtKey, c]));

    const courts: IOpenLawCourtWithStats[] = OPEN_INDIA_LAW_COURTS.map((c) => {
      let installedCount = matchCourtCount(agg.courtCountMap, c.key, c.label);

      const cur = cursorMap.get(c.key);
      if (installedCount === 0 && cur?.importedCount) {
        installedCount = Number(cur.importedCount);
      }
      const totalRows = Number(cur?.totalRows || 0);
      const scannedRows =
        totalRows > 0
          ? Math.min(totalRows, Number(cur?.scannedFromEnd || 0) + Number(cur?.scannedFromStart || 0))
          : 0;
      const remainingRows = Math.max(0, totalRows - scannedRows);
      const percentScanned =
        totalRows > 0 ? Math.min(100, Number(((scannedRows / totalRows) * 100).toFixed(1))) : 0;

      return {
        ...c,
        installedCount,
        totalRows,
        scannedRows,
        remainingRows,
        percentScanned,
        fullySynced: Boolean(cur?.fullySynced),
        lastSyncedAt: cur?.lastSyncedAt ? cur.lastSyncedAt.toISOString() : null,
      };
    });

    return {
      dataset: HF_DATASET_REPO,
      hfTokenConfigured: Boolean(this.getHfToken()),
      totalDbJudgments: agg.total,
      courts,
    };
  }

  public async startImport(
    courtKeys: string[] | undefined,
    limitPerCourt = 100,
    uploadedByAdminId?: string,
    mode: "latest" | "from_start" = "latest"
  ): Promise<IOpenLawJudgmentImportStatus> {
    if (OpenIndiaLawJudgmentsService.importStatus.status === "running") {
      return this.getImportStatus();
    }

    const token = this.getHfToken();
    if (!token) {
      throw new AppError(
        "HF_TOKEN is not configured in server .env. Add your free Hugging Face Read token to import judgments.",
        400
      );
    }

    const safeLimit = Math.min(100000, Math.max(10, Math.floor(Number(limitPerCourt) || 100)));
    const safeMode: "latest" | "from_start" = mode === "from_start" ? "from_start" : "latest";

    let targets: IOpenLawCourt[] = [];
    if (!courtKeys || courtKeys.length === 0) {
      targets = [OPEN_INDIA_LAW_COURTS[0]]; // default: Supreme Court of India
    } else if (courtKeys.includes("all")) {
      targets = [...OPEN_INDIA_LAW_COURTS];
    } else if (courtKeys.includes("high_courts")) {
      targets = OPEN_INDIA_LAW_COURTS.filter((c) => c.courtLevel === "high_court");
    } else {
      const wanted = new Set(courtKeys.map((k) => k.toLowerCase().trim()));
      targets = OPEN_INDIA_LAW_COURTS.filter(
        (c) => wanted.has(c.key) || wanted.has(c.label.toLowerCase())
      );
    }

    if (targets.length === 0) {
      throw new AppError("No valid courts matched for judgment import.", 400);
    }

    await this.ensureCursorsTable();

    OpenIndiaLawJudgmentsService.cancelRequested = false;
    OpenIndiaLawJudgmentsService.importStatus = {
      status: "running",
      requestedCourts: targets.map((t) => t.key),
      limitPerCourt: safeLimit,
      mode: safeMode,
      courtsTotal: targets.length,
      courtsProcessed: 0,
      currentCourt: targets[0].label,
      currentStage: "Initializing...",
      judgmentsImported: 0,
      judgmentsSkipped: 0,
      judgmentsFailed: 0,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      errors: [],
    };

    emitOpenLawJudgmentSyncStatus(this.getImportStatus());
    void this.runImportJob(targets, safeLimit, safeMode, token, uploadedByAdminId);
    return this.getImportStatus();
  }

  private async loadCourtLookup(court: IOpenLawCourt) {
    const COURT_MATCH_ALIASES: Record<string, string[]> = {
      "supreme-court": ["supreme court"],
      bombay: ["bombay", "mumbai"],
      madras: ["madras", "chennai"],
      calcutta: ["calcutta", "kolkata"],
      orissa: ["orissa", "odisha"],
      gauhati: ["gauhati", "guwahati"],
      "jammu-and-kashmir": ["jammu and kashmir", "jammu & kashmir"],
      "punjab-and-haryana": ["punjab and haryana", "punjab & haryana"],
    };

    const whereCond =
      court.courtLevel === "supreme_court"
        ? eq(courtJudgments.courtLevel, "supreme_court")
        : or(
            ...(COURT_MATCH_ALIASES[court.key] || [court.key.replace(/-/g, " ")]).map((tok) =>
              ilike(courtJudgments.court, `%${tok}%`)
            )
          );

    const existingRows = await db
      .select({
        title: courtJudgments.title,
        cnr: courtJudgments.cnr,
        neutralCitation: courtJudgments.neutralCitation,
      })
      .from(courtJudgments)
      .where(whereCond);

    const existingCnrs = new Set<string>();
    const existingTitles = new Set<string>();
    const existingCitations = new Set<string>();

    for (const r of existingRows) {
      if (r.cnr) existingCnrs.add(r.cnr.toLowerCase().trim());
      if (r.title) existingTitles.add(r.title.toLowerCase().trim());
      if (r.neutralCitation) existingCitations.add(r.neutralCitation.toLowerCase().trim());
    }

    return { existingCnrs, existingTitles, existingCitations };
  }

  private async runImportJob(
    targets: IOpenLawCourt[],
    limitPerCourt: number,
    mode: "latest" | "from_start",
    token: string,
    uploadedByAdminId?: string
  ): Promise<void> {
    try {
      for (let idx = 0; idx < targets.length; idx++) {
        const court = targets[idx];
        if (OpenIndiaLawJudgmentsService.cancelRequested) {
          break;
        }

        OpenIndiaLawJudgmentsService.importStatus.currentCourt = court.label;
        try {
          const lookup = await this.loadCourtLookup(court);
          await this.importSingleCourt(
            court,
            limitPerCourt,
            mode,
            token,
            lookup,
            uploadedByAdminId
          );
        } catch (err) {
          const msg = this.extractErrorMessage(err);
          OpenIndiaLawJudgmentsService.importStatus.judgmentsFailed++;
          if (OpenIndiaLawJudgmentsService.importStatus.errors.length < 30) {
            OpenIndiaLawJudgmentsService.importStatus.errors.push({
              court: court.label,
              error: msg,
            });
          }
          if (err instanceof AppError && (err.status === 401 || err.status === 403)) {
            OpenIndiaLawJudgmentsService.importStatus.status = "failed";
            return;
          }
        } finally {
          OpenIndiaLawJudgmentsService.importStatus.courtsProcessed++;
          emitOpenLawJudgmentSyncStatus(this.getImportStatus());
        }
      }

      OpenIndiaLawJudgmentsService.importStatus.status = OpenIndiaLawJudgmentsService.cancelRequested
        ? "cancelled"
        : "completed";
    } catch (err) {
      const msg = this.extractErrorMessage(err);
      if (OpenIndiaLawJudgmentsService.importStatus.errors.length < 30) {
        OpenIndiaLawJudgmentsService.importStatus.errors.push({
          court: OpenIndiaLawJudgmentsService.importStatus.currentCourt || "system",
          error: msg,
        });
      }
      OpenIndiaLawJudgmentsService.importStatus.status = "failed";
    } finally {
      OpenIndiaLawJudgmentsService.importStatus.currentStage = null;
      OpenIndiaLawJudgmentsService.importStatus.finishedAt = new Date().toISOString();
      // Refresh DB aggregate counts before notifying Admin Redux to refetch
      await getCachedJudgmentAggregates(true).catch(() => {});
      emitOpenLawJudgmentSyncStatus(this.getImportStatus());
    }
  }

  private async importSingleCourt(
    court: IOpenLawCourt,
    limitPerCourt: number,
    mode: "latest" | "from_start",
    token: string,
    lookup: {
      existingCnrs: Set<string>;
      existingTitles: Set<string>;
      existingCitations: Set<string>;
    },
    uploadedByAdminId?: string
  ): Promise<{ imported: number; skipped: number }> {
    const url = `${HF_RESOLVE_BASE}/${court.filename}`;
    OpenIndiaLawJudgmentsService.importStatus.currentStage = `Connecting to ${court.filename} via HTTP Range...`;

    // Quick HEAD check for clean 401/403 messages
    const headResp = await fetch(url, {
      method: "HEAD",
      headers: { Authorization: `Bearer ${token}` },
      redirect: "follow",
      signal: AbortSignal.timeout(20000),
    });
    if (headResp.status === 401) {
      throw new AppError("Hugging Face rejected HF_TOKEN (HTTP 401).", 401);
    }
    if (headResp.status === 403) {
      throw new AppError(
        `Access to '${HF_DATASET_REPO}' is not authorized for your HF_TOKEN (HTTP 403).`,
        403
      );
    }
    if (!headResp.ok) {
      throw new AppError(`Failed to access ${court.filename} (HTTP ${headResp.status}).`, 502);
    }

    const file = await asyncBufferFromUrl({
      url,
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    const meta = await parquetMetadataAsync(file);
    const totalRows = Number(meta.num_rows || 0);
    if (totalRows === 0) return { imported: 0, skipped: 0 };

    const availableCols = new Set(meta.schema.map((s) => s.name));
    const selectedCols = JUDGMENT_COLUMNS.filter((c) => availableCols.has(c));

    // Load saved resume cursor from PostgreSQL
    const existingCursor = await db.query.judgmentSyncCursors.findFirst({
      where: eq(judgmentSyncCursors.courtKey, court.key),
    });
    const prevTotalRows = Number(existingCursor?.totalRows || 0);
    let prevScannedFromEnd = Number(existingCursor?.scannedFromEnd || 0);
    const prevScannedFromStart = Number(existingCursor?.scannedFromStart || 0);

    // If HF dataset grew with newly added rows at the tail, account for them cleanly
    const newlyAppendedRows = prevTotalRows > 0 && totalRows > prevTotalRows ? totalRows - prevTotalRows : 0;

    const collected = new Map<string, IGroupedCase>();
    const skippedCaseIds = new Set<string>();
    let courtSkipped = 0;
    const ROW_STEP = limitPerCourt >= 5000 ? 30000 : limitPerCourt >= 1000 ? 15000 : 4000;
    const maxRowsToScan = Math.min(totalRows, Math.max(limitPerCourt * 25, 20000));

    // Build row ranges resuming from saved cursor so batches never re-scan already-read rows
    const ranges: Array<{ start: number; end: number; fromTail: boolean }> = [];
    if (mode === "latest") {
      // 1) If HF appended brand-new rows since last sync, scan those newest rows first
      if (newlyAppendedRows > 0) {
        for (let end = totalRows; end > prevTotalRows; end -= ROW_STEP) {
          const start = Math.max(prevTotalRows, end - ROW_STEP);
          ranges.push({ start, end, fromTail: true });
        }
      }
      // 2) Resume backwards from where the previous latest-first run stopped
      const resumeEnd = Math.max(prevScannedFromStart, (prevTotalRows || totalRows) - prevScannedFromEnd);
      const floorRow = Math.max(prevScannedFromStart, resumeEnd - maxRowsToScan);
      for (let end = resumeEnd; end > floorRow; end -= ROW_STEP) {
        const start = Math.max(floorRow, end - ROW_STEP);
        ranges.push({ start, end, fromTail: true });
      }
    } else {
      const resumeStart = Math.min(totalRows, prevScannedFromStart);
      const ceilRow = Math.min(totalRows - prevScannedFromEnd, resumeStart + maxRowsToScan);
      for (let start = resumeStart; start < ceilRow; start += ROW_STEP) {
        const end = Math.min(ceilRow, start + ROW_STEP);
        ranges.push({ start, end, fromTail: false });
      }
    }

    let rowsScannedFromEndThisRun = 0;
    let rowsScannedFromStartThisRun = 0;
    let courtImported = 0;
    let totalCollectedForCourt = 0;
    let lastSeenCaseKey: string | null = null;
    const FLUSH_THRESHOLD = 1000;

    const persistCursorCheckpoint = async (isFinal: boolean) => {
      const updatedFromEnd = Math.min(totalRows, prevScannedFromEnd + rowsScannedFromEndThisRun);
      const updatedFromStart = Math.min(totalRows, prevScannedFromStart + rowsScannedFromStartThisRun);
      const fullySynced = updatedFromEnd + updatedFromStart >= totalRows;
      const totalImportedForCourt = Number(existingCursor?.importedCount || 0) + courtImported;

      await db
        .insert(judgmentSyncCursors)
        .values({
          courtKey: court.key,
          courtLabel: court.label,
          totalRows,
          scannedFromEnd: updatedFromEnd,
          scannedFromStart: updatedFromStart,
          importedCount: totalImportedForCourt,
          fullySynced,
          lastSyncedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: judgmentSyncCursors.courtKey,
          set: {
            courtLabel: court.label,
            totalRows,
            scannedFromEnd: updatedFromEnd,
            scannedFromStart: updatedFromStart,
            importedCount: totalImportedForCourt,
            fullySynced,
            lastSyncedAt: new Date(),
          },
        });

      if (isFinal) {
        invalidateJudgmentStatsCache();
      }
    };

    const flushCollectedCases = async (keepBoundaryKey: string | null) => {
      const entriesToFlush: Array<[string, IGroupedCase]> = [];
      for (const [k, v] of collected.entries()) {
        if (keepBoundaryKey && k === keepBoundaryKey) continue;
        entriesToFlush.push([k, v]);
      }
      if (entriesToFlush.length === 0) return;

      OpenIndiaLawJudgmentsService.importStatus.currentStage =
        `Saving batch of ${entriesToFlush.length} judgments for ${court.label} (${courtImported + entriesToFlush.length}/${limitPerCourt})...`;

      const recordsToInsert: (typeof courtJudgments.$inferInsert)[] = [];
      for (const [k, c] of entriesToFlush) {
        collected.delete(k);
        c.chunks.sort((a, b) => a.idx - b.idx);
        const combinedText = c.chunks
          .map((ch) => ch.text)
          .join("\n\n")
          .slice(0, 15000);

        const summaryText =
          c.description ||
          (c.disposition ? `Disposition: ${c.disposition}. ` : "") +
            combinedText.slice(0, 600);

        const safeTitle = this.truncate(c.title, 500);
        const safeCnr = this.truncateNullable(c.caseId, 100);
        const safeNeutral = this.truncateNullable(c.neutralCitation, 150);

        recordsToInsert.push({
          title: safeTitle,
          citation: this.truncateNullable(c.citation || c.neutralCitation, 255),
          neutralCitation: safeNeutral,
          court: this.truncate(c.court, 255),
          courtLevel: c.courtLevel,
          date: this.truncateNullable(c.decisionDate, 100),
          decisionDate: this.truncateNullable(c.decisionDate, 50),
          year: c.year,
          bench: c.bench,
          benchStrength: c.benchStrength,
          petitioner: c.petitioner,
          respondent: c.respondent,
          ratioDecidendi: c.disposition ? `Disposition: ${c.disposition}` : null,
          summary: summaryText || null,
          fullText: combinedText || null,
          cnr: safeCnr,
          url: c.sourceUrl,
          isFeatured: c.courtLevel === "supreme_court" && (c.benchStrength || 0) >= 5,
          uploadedByAdminId: uploadedByAdminId || null,
        });

        if (safeCnr) lookup.existingCnrs.add(safeCnr.toLowerCase());
        lookup.existingTitles.add(safeTitle.toLowerCase());
        if (safeNeutral) lookup.existingCitations.add(safeNeutral.toLowerCase());
      }

      for (let i = 0; i < recordsToInsert.length; i += 200) {
        const chunk = recordsToInsert.slice(i, i + 200);
        try {
          await db.insert(courtJudgments).values(chunk).onConflictDoNothing();
          courtImported += chunk.length;
          OpenIndiaLawJudgmentsService.importStatus.judgmentsImported += chunk.length;
        } catch {
          for (const singleRow of chunk) {
            try {
              await db.insert(courtJudgments).values(singleRow).onConflictDoNothing();
              courtImported++;
              OpenIndiaLawJudgmentsService.importStatus.judgmentsImported++;
            } catch {
              OpenIndiaLawJudgmentsService.importStatus.judgmentsFailed++;
            }
          }
        }
      }

      await persistCursorCheckpoint(false);
    };

    for (const { start, end, fromTail } of ranges) {
      if (OpenIndiaLawJudgmentsService.cancelRequested) {
        break;
      }
      if (totalCollectedForCourt >= limitPerCourt) break;

      OpenIndiaLawJudgmentsService.importStatus.currentStage =
        `Streaming ${mode === "latest" ? "latest " : ""}rows ${start.toLocaleString()}–${end.toLocaleString()} (${totalCollectedForCourt.toLocaleString()}/${limitPerCourt.toLocaleString()} new cases found)...`;

      const rows = (await parquetReadObjects({
        file,
        compressors,
        columns: selectedCols,
        rowStart: start,
        rowEnd: end,
      })) as Record<string, unknown>[];

      let rowsProcessedInSlice = 0;
      const totalSliceRows = rows.length;

      for (let step = 0; step < totalSliceRows; step++) {
        if (OpenIndiaLawJudgmentsService.cancelRequested) break;
        const rIdx = fromTail ? totalSliceRows - 1 - step : step;
        const row = rows[rIdx];

        const caseId = this.toStr(row.case_id);
        const rawTitle = this.toStr(row.title);
        const petitioner = this.toStr(row.petitioner);
        const respondent = this.toStr(row.respondent);

        const effectiveTitle =
          rawTitle ||
          (petitioner && respondent ? `${petitioner} v. ${respondent}` : petitioner || caseId);
        if (!effectiveTitle) {
          rowsProcessedInSlice++;
          continue;
        }

        const key = (caseId || effectiveTitle).toLowerCase().trim();
        const titleLow = effectiveTitle.toLowerCase().trim();
        const rawCitation = this.toStr(row.citation) || null;

        // If we already hit limitPerCourt and encountered a brand-new case, stop cleanly here
        // so the cursor doesn't skip uncollected cases in the remainder of this 30k slice!
        if (!collected.has(key) && !skippedCaseIds.has(key) && totalCollectedForCourt >= limitPerCourt) {
          break;
        }

        rowsProcessedInSlice++;
        lastSeenCaseKey = key;

        if (skippedCaseIds.has(key)) continue;

        if (!collected.has(key)) {
          // Duplicate check against existing PostgreSQL rows
          if (
            (caseId && lookup.existingCnrs.has(caseId.toLowerCase())) ||
            lookup.existingTitles.has(titleLow) ||
            (rawCitation && lookup.existingCitations.has(rawCitation.toLowerCase()))
          ) {
            skippedCaseIds.add(key);
            courtSkipped++;
            OpenIndiaLawJudgmentsService.importStatus.judgmentsSkipped++;
            continue;
          }

          const courtName = this.toStr(row.court) || court.label;
          const decisionDateRaw = this.toStr(row.decision_date) || null;
          let decisionDateIso: string | null = null;
          if (decisionDateRaw) {
            const d = new Date(decisionDateRaw);
            if (!Number.isNaN(d.getTime())) {
              decisionDateIso = d.toISOString().split("T")[0];
            }
          }
          const rawYearNum =
            this.toNum(row.year) ||
            (decisionDateIso ? parseInt(decisionDateIso.slice(0, 4), 10) : null);
          const yearNum =
            rawYearNum && rawYearNum >= 1800 && rawYearNum <= 2100 ? rawYearNum : null;

          let neutralCitation: string | null = null;
          if (rawCitation) {
            const ncMatch = rawCitation.match(/\b(\d{4}\s+(?:INSC|[A-Z]{2,6}HC|[A-Z]{2,5})\s+\d+|\d{4}:[A-Z]{2,5}:\d+)\b/i);
            if (ncMatch) neutralCitation = ncMatch[1].toUpperCase();
          }
          if (!neutralCitation && caseId && /^\d{4}_INSC_\d+$/i.test(caseId)) {
            neutralCitation = caseId.replace(/_/g, " ").toUpperCase();
          }

          const benchStr = this.toStr(row.bench) || this.toStr(row.judges) || null;
          const rawBenchStrength = this.toNum(row.bench_strength);
          const benchStrength =
            rawBenchStrength && rawBenchStrength >= 1 && rawBenchStrength <= 50
              ? rawBenchStrength
              : null;

          collected.set(key, {
            caseId: caseId || "",
            title: effectiveTitle,
            citation: rawCitation,
            neutralCitation,
            court: courtName,
            courtLevel: court.courtLevel,
            decisionDate: decisionDateIso || decisionDateRaw,
            year: yearNum,
            bench: benchStr,
            benchStrength: benchStrength || (court.courtLevel === "supreme_court" ? 2 : 1),
            petitioner: petitioner || null,
            respondent: respondent || null,
            description: this.toStr(row.description) || null,
            disposition: this.toStr(row.disposition) || null,
            sourceUrl: this.toStr(row.source_url) || null,
            chunks: [],
          });
          totalCollectedForCourt++;

          // Flush inside large 30k slices whenever 1,000 complete cases accumulate
          if (collected.size >= FLUSH_THRESHOLD + 1) {
            if (fromTail) {
              rowsScannedFromEndThisRun += rowsProcessedInSlice;
            } else {
              rowsScannedFromStartThisRun += rowsProcessedInSlice;
            }
            rowsProcessedInSlice = 0;
            await flushCollectedCases(lastSeenCaseKey);
          }
        }

        const entry = collected.get(key);
        const chunkText = this.toStr(row.text);
        if (entry && chunkText && entry.chunks.length < 15) {
          entry.chunks.push({
            idx: this.toNum(row.chunk_index) ?? entry.chunks.length,
            text: chunkText,
          });
        }
      }

      if (fromTail) {
        rowsScannedFromEndThisRun += rowsProcessedInSlice;
      } else {
        rowsScannedFromStartThisRun += rowsProcessedInSlice;
      }

      if (collected.size >= FLUSH_THRESHOLD) {
        await flushCollectedCases(lastSeenCaseKey);
      }
    }

    // Final flush of all remaining collected cases
    await flushCollectedCases(null);
    await persistCursorCheckpoint(true);

    return { imported: courtImported, skipped: courtSkipped };
  }
}

export const openIndiaLawJudgmentsService = new OpenIndiaLawJudgmentsService();
export default openIndiaLawJudgmentsService;
