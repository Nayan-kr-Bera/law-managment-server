import fs from "node:fs";
import path from "node:path";
import { count, eq, sql } from "drizzle-orm";
import { parquetMetadata, parquetReadObjects } from "hyparquet";
import { compressors } from "hyparquet-compressors";
import slugify from "slugify";
import db from "../db/index.js";
import { bareActs, bareActChapters, bareActSections } from "../db/schema/index.js";
import { AppError } from "../middleware/errorHandler.js";
import { emitOpenLawBareActSyncStatus } from "../socket/socket.service.js";
import indiaCodeService from "./indiaCode.service.js";

const HF_DATASET_REPO = "vaquill/open-india-law";
const HF_RESOLVE_BASE = `https://huggingface.co/datasets/${HF_DATASET_REPO}/resolve/main`;
const CACHE_DIR = path.resolve(process.cwd(), ".cache", "open-india-law");

export interface IOpenLawJurisdiction {
  key: string;
  label: string;
  type: "central" | "state";
  stateName: string | null;
  filename: string;
}

export interface IOpenLawJurisdictionWithStats extends IOpenLawJurisdiction {
  installedActsCount: number;
  installedSectionsCount: number;
  cachedLocally: boolean;
}

export interface IOpenLawImportStatus {
  status: "idle" | "running" | "completed" | "cancelled" | "failed";
  requestedJurisdictions: string[];
  jurisdictionsTotal: number;
  jurisdictionsProcessed: number;
  currentJurisdiction: string | null;
  currentStage: string | null;
  currentActTitle: string | null;
  actsImported: number;
  actsSkipped: number;
  actsFailed: number;
  sectionsImported: number;
  startedAt: string | null;
  finishedAt: string | null;
  errors: Array<{ jurisdiction: string; actTitle?: string; error: string }>;
}

export const OPEN_INDIA_LAW_JURISDICTIONS: IOpenLawJurisdiction[] = [
  { key: "central", label: "Central (All India)", type: "central", stateName: null, filename: "in_central_legislation.parquet" },
  { key: "andaman-nicobar", label: "Andaman and Nicobar Islands", type: "state", stateName: "Andaman and Nicobar Islands", filename: "in_andaman-nicobar_legislation.parquet" },
  { key: "andhra-pradesh", label: "Andhra Pradesh", type: "state", stateName: "Andhra Pradesh", filename: "in_andhra-pradesh_legislation.parquet" },
  { key: "arunachal-pradesh", label: "Arunachal Pradesh", type: "state", stateName: "Arunachal Pradesh", filename: "in_arunachal-pradesh_legislation.parquet" },
  { key: "assam", label: "Assam", type: "state", stateName: "Assam", filename: "in_assam_legislation.parquet" },
  { key: "bihar", label: "Bihar", type: "state", stateName: "Bihar", filename: "in_bihar_legislation.parquet" },
  { key: "chandigarh", label: "Chandigarh", type: "state", stateName: "Chandigarh", filename: "in_chandigarh_legislation.parquet" },
  { key: "chhattisgarh", label: "Chhattisgarh", type: "state", stateName: "Chhattisgarh", filename: "in_chhattisgarh_legislation.parquet" },
  { key: "dadra-nagar-haveli", label: "Dadra and Nagar Haveli and Daman and Diu", type: "state", stateName: "Dadra and Nagar Haveli and Daman and Diu", filename: "in_dadra-nagar-haveli_legislation.parquet" },
  { key: "delhi", label: "Delhi", type: "state", stateName: "Delhi", filename: "in_delhi_legislation.parquet" },
  { key: "goa", label: "Goa", type: "state", stateName: "Goa", filename: "in_goa_legislation.parquet" },
  { key: "gujarat", label: "Gujarat", type: "state", stateName: "Gujarat", filename: "in_gujarat_legislation.parquet" },
  { key: "haryana", label: "Haryana", type: "state", stateName: "Haryana", filename: "in_haryana_legislation.parquet" },
  { key: "himachal-pradesh", label: "Himachal Pradesh", type: "state", stateName: "Himachal Pradesh", filename: "in_himachal-pradesh_legislation.parquet" },
  { key: "jammu-kashmir", label: "Jammu and Kashmir", type: "state", stateName: "Jammu and Kashmir", filename: "in_jammu-kashmir_legislation.parquet" },
  { key: "jharkhand", label: "Jharkhand", type: "state", stateName: "Jharkhand", filename: "in_jharkhand_legislation.parquet" },
  { key: "karnataka", label: "Karnataka", type: "state", stateName: "Karnataka", filename: "in_karnataka_legislation.parquet" },
  { key: "kerala", label: "Kerala", type: "state", stateName: "Kerala", filename: "in_kerala_legislation.parquet" },
  { key: "ladakh", label: "Ladakh", type: "state", stateName: "Ladakh", filename: "in_ladakh_legislation.parquet" },
  { key: "lakshadweep", label: "Lakshadweep", type: "state", stateName: "Lakshadweep", filename: "in_lakshadweep_legislation.parquet" },
  { key: "madhya-pradesh", label: "Madhya Pradesh", type: "state", stateName: "Madhya Pradesh", filename: "in_madhya-pradesh_legislation.parquet" },
  { key: "maharashtra", label: "Maharashtra", type: "state", stateName: "Maharashtra", filename: "in_maharashtra_legislation.parquet" },
  { key: "manipur", label: "Manipur", type: "state", stateName: "Manipur", filename: "in_manipur_legislation.parquet" },
  { key: "meghalaya", label: "Meghalaya", type: "state", stateName: "Meghalaya", filename: "in_meghalaya_legislation.parquet" },
  { key: "mizoram", label: "Mizoram", type: "state", stateName: "Mizoram", filename: "in_mizoram_legislation.parquet" },
  { key: "nagaland", label: "Nagaland", type: "state", stateName: "Nagaland", filename: "in_nagaland_legislation.parquet" },
  { key: "odisha", label: "Odisha", type: "state", stateName: "Odisha", filename: "in_odisha_legislation.parquet" },
  { key: "puducherry", label: "Puducherry", type: "state", stateName: "Puducherry", filename: "in_puducherry_legislation.parquet" },
  { key: "punjab", label: "Punjab", type: "state", stateName: "Punjab", filename: "in_punjab_legislation.parquet" },
  { key: "rajasthan", label: "Rajasthan", type: "state", stateName: "Rajasthan", filename: "in_rajasthan_legislation.parquet" },
  { key: "sikkim", label: "Sikkim", type: "state", stateName: "Sikkim", filename: "in_sikkim_legislation.parquet" },
  { key: "tamil-nadu", label: "Tamil Nadu", type: "state", stateName: "Tamil Nadu", filename: "in_tamil-nadu_legislation.parquet" },
  { key: "telangana", label: "Telangana", type: "state", stateName: "Telangana", filename: "in_telangana_legislation.parquet" },
  { key: "tripura", label: "Tripura", type: "state", stateName: "Tripura", filename: "in_tripura_legislation.parquet" },
  { key: "uttar-pradesh", label: "Uttar Pradesh", type: "state", stateName: "Uttar Pradesh", filename: "in_uttar-pradesh_legislation.parquet" },
  { key: "uttarakhand", label: "Uttarakhand", type: "state", stateName: "Uttarakhand", filename: "in_uttarakhand_legislation.parquet" },
  { key: "west-bengal", label: "West Bengal", type: "state", stateName: "West Bengal", filename: "in_west-bengal_legislation.parquet" },
];

interface IParsedSectionRow {
  chapter: string;
  sectionNumber: string;
  sectionTitle: string;
  text: string;
  sectionStatus: string;
}

interface IGroupedAct {
  actKey: string;
  actIdRaw: string;
  title: string;
  actYear: number;
  actNumber: string | null;
  actStatus: "active" | "repealed" | "amended" | "pending_enforcement";
  sourceUrl: string | null;
  sections: IParsedSectionRow[];
}

class OpenIndiaLawService {
  private static importStatus: IOpenLawImportStatus = {
    status: "idle",
    requestedJurisdictions: [],
    jurisdictionsTotal: 0,
    jurisdictionsProcessed: 0,
    currentJurisdiction: null,
    currentStage: null,
    currentActTitle: null,
    actsImported: 0,
    actsSkipped: 0,
    actsFailed: 0,
    sectionsImported: 0,
    startedAt: null,
    finishedAt: null,
    errors: [],
  };
  private static cancelRequested = false;

  private getHfToken(): string {
    return (process.env.HF_TOKEN || process.env.HUGGINGFACE_TOKEN || "").trim();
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

  private normalizeTitleKey(title: string): string {
    return (title || "")
      .toLowerCase()
      .replace(/^the\s+/i, "")
      .replace(/[^a-z0-9]/g, "")
      .trim();
  }

  private parseNumeric(numStr: string): number {
    const match = (numStr || "").match(/^(\d+)([a-zA-Z])?/);
    if (!match) return 0;
    const base = parseInt(match[1], 10);
    if (!match[2]) return base;
    const letterCode = match[2].toUpperCase().charCodeAt(0) - 64;
    return base + letterCode * 0.1;
  }

  private buildActSlug(title: string, jur: IOpenLawJurisdiction, actIdRaw: string): string {
    const base =
      slugify(title || actIdRaw || "statute", { lower: true, strict: true }) ||
      slugify(actIdRaw || "statute", { lower: true, strict: true }) ||
      "statute";
    if (jur.type === "central") {
      return this.truncate(base, 255);
    }
    const prefix = `${jur.key}-`;
    const maxBody = Math.max(1, 255 - prefix.length);
    return `${prefix}${base.slice(0, maxBody)}`.slice(0, 255);
  }

  private buildSectionSlug(actSlug: string, pureNum: string, fallbackIdx: number): string {
    const cleanNum =
      (pureNum || "")
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, "-")
        .replace(/^-+|-+$/g, "") || `s${fallbackIdx}`;
    const suffix = `-section-${cleanNum}`;
    const maxPrefix = Math.max(1, 255 - suffix.length);
    const prefix = (actSlug || "act").toLowerCase().slice(0, maxPrefix).replace(/-+$/g, "");
    return `${prefix}${suffix}`.slice(0, 255);
  }

  private mapActStatus(raw: string): "active" | "repealed" | "amended" | "pending_enforcement" {
    const low = (raw || "").toLowerCase();
    if (low.includes("repeal") || low.includes("spent")) return "repealed";
    if (low.includes("amend")) return "amended";
    if (low.includes("pending")) return "pending_enforcement";
    return "active";
  }

  private extractYear(row: Record<string, unknown>, actIdRaw: string, title: string): number {
    const explicit = row.act_year ?? row.year ?? row.enactment_year;
    if (typeof explicit === "number" && explicit >= 1700 && explicit <= 2100) return Math.floor(explicit);
    if (typeof explicit === "string") {
      const m = explicit.match(/\b(17|18|19|20)\d{2}\b/);
      if (m) return parseInt(m[0], 10);
    }
    const idMatch = (actIdRaw || "").match(/(?:^|[_-])((?:17|18|19|20)\d{2})(?:[_-]|$)/);
    if (idMatch) return parseInt(idMatch[1], 10);
    const titleMatch = (title || "").match(/\b(17|18|19|20)\d{2}\b/);
    if (titleMatch) return parseInt(titleMatch[0], 10);
    return new Date().getFullYear();
  }

  private extractActNumber(row: Record<string, unknown>, actIdRaw: string, year: number): string | null {
    const rawNum = row.act_number ?? row.act_no;
    if (rawNum !== undefined && rawNum !== null && String(rawNum).trim()) {
      return this.truncateNullable(String(rawNum), 100);
    }
    const m = (actIdRaw || "").match(/_(\d{4})_(\d+)$/);
    if (m) {
      return this.truncateNullable(`Act No. ${m[2]} of ${m[1] || year}`, 100);
    }
    return null;
  }

  private readStr(row: Record<string, unknown>, keys: string[]): string {
    for (const k of keys) {
      const val = row[k];
      if (typeof val === "string" && val.trim()) return val.trim();
      if (typeof val === "number" && !Number.isNaN(val)) return String(val);
    }
    return "";
  }

  public getImportStatus(): IOpenLawImportStatus {
    return {
      ...OpenIndiaLawService.importStatus,
      requestedJurisdictions: [...OpenIndiaLawService.importStatus.requestedJurisdictions],
      errors: [...OpenIndiaLawService.importStatus.errors],
    };
  }

  public cancelImport(): IOpenLawImportStatus {
    if (OpenIndiaLawService.importStatus.status === "running") {
      OpenIndiaLawService.cancelRequested = true;
    }
    return this.getImportStatus();
  }

  public async listJurisdictions(): Promise<{
    dataset: string;
    hfTokenConfigured: boolean;
    jurisdictions: IOpenLawJurisdictionWithStats[];
  }> {
    const dbStats = await db
      .select({
        jurisdiction: bareActs.jurisdiction,
        stateJurisdiction: bareActs.stateJurisdiction,
        actsCount: sql<number>`count(distinct ${bareActs.id})::int`,
        sectionsCount: sql<number>`count(${bareActSections.id})::int`,
      })
      .from(bareActs)
      .leftJoin(bareActSections, eq(bareActs.id, bareActSections.actId))
      .groupBy(bareActs.jurisdiction, bareActs.stateJurisdiction);

    const centralStat = dbStats.find((s) => s.jurisdiction === "central");
    const stateMap = new Map<string, { acts: number; sections: number }>();
    for (const s of dbStats) {
      if (s.jurisdiction === "state" && s.stateJurisdiction) {
        stateMap.set(s.stateJurisdiction.toLowerCase().trim(), {
          acts: Number(s.actsCount || 0),
          sections: Number(s.sectionsCount || 0),
        });
      }
    }

    const jurisdictions: IOpenLawJurisdictionWithStats[] = OPEN_INDIA_LAW_JURISDICTIONS.map((jur) => {
      let acts = 0;
      let sections = 0;
      if (jur.type === "central") {
        acts = Number(centralStat?.actsCount || 0);
        sections = Number(centralStat?.sectionsCount || 0);
      } else if (jur.stateName) {
        const hit = stateMap.get(jur.stateName.toLowerCase());
        if (hit) {
          acts = hit.acts;
          sections = hit.sections;
        }
      }
      const cachePath = path.join(CACHE_DIR, jur.filename);
      return {
        ...jur,
        installedActsCount: acts,
        installedSectionsCount: sections,
        cachedLocally: fs.existsSync(cachePath),
      };
    });

    return {
      dataset: HF_DATASET_REPO,
      hfTokenConfigured: Boolean(this.getHfToken()),
      jurisdictions,
    };
  }

  public async startImport(
    jurisdictionKeys: string[] | undefined,
    uploadedByAdminId?: string
  ): Promise<IOpenLawImportStatus> {
    if (OpenIndiaLawService.importStatus.status === "running") {
      return this.getImportStatus();
    }

    const token = this.getHfToken();
    if (!token) {
      throw new AppError(
        "HF_TOKEN is not configured in server .env. Add a free Hugging Face Read token (HF_TOKEN=hf_...) and accept access at https://huggingface.co/datasets/vaquill/open-india-law.",
        400
      );
    }

    let targets: IOpenLawJurisdiction[] = [];
    if (!jurisdictionKeys || jurisdictionKeys.length === 0 || jurisdictionKeys.includes("all")) {
      targets = [...OPEN_INDIA_LAW_JURISDICTIONS];
    } else if (jurisdictionKeys.includes("all_states")) {
      targets = OPEN_INDIA_LAW_JURISDICTIONS.filter((j) => j.type === "state");
    } else {
      const wanted = new Set(jurisdictionKeys.map((k) => k.toLowerCase().trim()));
      targets = OPEN_INDIA_LAW_JURISDICTIONS.filter(
        (j) => wanted.has(j.key) || (j.stateName && wanted.has(j.stateName.toLowerCase()))
      );
    }

    if (targets.length === 0) {
      throw new AppError("No valid jurisdictions matched for import.", 400);
    }

    OpenIndiaLawService.cancelRequested = false;
    OpenIndiaLawService.importStatus = {
      status: "running",
      requestedJurisdictions: targets.map((t) => t.key),
      jurisdictionsTotal: targets.length,
      jurisdictionsProcessed: 0,
      currentJurisdiction: targets[0].label,
      currentStage: "initializing",
      currentActTitle: null,
      actsImported: 0,
      actsSkipped: 0,
      actsFailed: 0,
      sectionsImported: 0,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      errors: [],
    };

    emitOpenLawBareActSyncStatus(this.getImportStatus());
    void this.runImportJob(targets, token, uploadedByAdminId);
    return this.getImportStatus();
  }

  private async downloadOrReadCachedParquet(jur: IOpenLawJurisdiction, token: string): Promise<ArrayBuffer> {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    const cachePath = path.join(CACHE_DIR, jur.filename);

    if (fs.existsSync(cachePath) && fs.statSync(cachePath).size > 0) {
      const nodeBuf = fs.readFileSync(cachePath);
      return nodeBuf.buffer.slice(nodeBuf.byteOffset, nodeBuf.byteOffset + nodeBuf.byteLength);
    }

    const url = `${HF_RESOLVE_BASE}/${jur.filename}`;
    OpenIndiaLawService.importStatus.currentStage = `Downloading ${jur.filename}...`;
    const resp = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "follow",
      signal: AbortSignal.timeout(120000),
    });

    if (resp.status === 401) {
      throw new AppError(
        "Hugging Face rejected HF_TOKEN (HTTP 401). Please verify your Read token in server .env.",
        401
      );
    }
    if (resp.status === 403) {
      throw new AppError(
        `Access to '${HF_DATASET_REPO}' is not yet accepted for your HF_TOKEN (HTTP 403). Visit https://huggingface.co/datasets/${HF_DATASET_REPO}, click "Agree and access repository" (free, instant approval), then retry.`,
        403
      );
    }
    if (!resp.ok) {
      throw new AppError(`Failed to download ${jur.filename} from Hugging Face (HTTP ${resp.status}).`, 502);
    }

    const arrayBuffer = await resp.arrayBuffer();
    fs.writeFileSync(cachePath, Buffer.from(arrayBuffer));
    return arrayBuffer;
  }

  private async loadExistingActsLookup() {
    const rows = await db
      .select({
        id: bareActs.id,
        slug: bareActs.slug,
        title: bareActs.title,
        jurisdiction: bareActs.jurisdiction,
        stateJurisdiction: bareActs.stateJurisdiction,
        actualSectionCount: count(bareActSections.id),
      })
      .from(bareActs)
      .leftJoin(bareActSections, eq(bareActs.id, bareActSections.actId))
      .groupBy(
        bareActs.id,
        bareActs.slug,
        bareActs.title,
        bareActs.jurisdiction,
        bareActs.stateJurisdiction
      );

    const existingSlugsWithSections = new Set<string>();
    const existingScopeTitlesWithSections = new Set<string>();
    const slugToActId = new Map<string, { id: string; actualSectionCount: number }>();

    const aliases =
      (indiaCodeService.constructor as unknown as { SLUG_ALIASES?: Record<string, string> }).SLUG_ALIASES || {};

    for (const r of rows) {
      const slugLow = r.slug.toLowerCase().trim();
      const secCount = Number(r.actualSectionCount || 0);
      slugToActId.set(slugLow, { id: r.id, actualSectionCount: secCount });

      if (secCount > 0) {
        existingSlugsWithSections.add(slugLow);
        if (slugLow.startsWith("the-")) existingSlugsWithSections.add(slugLow.slice(4));
        else existingSlugsWithSections.add(`the-${slugLow}`);

        if (r.jurisdiction === "central") {
          for (const [alias, canonical] of Object.entries(aliases)) {
            const aLow = alias.toLowerCase();
            const cLow = canonical.toLowerCase();
            if (slugLow === aLow || slugLow === cLow) {
              existingSlugsWithSections.add(aLow);
              existingSlugsWithSections.add(cLow);
            }
          }
        }

        const scopeKey =
          r.jurisdiction === "central"
            ? "central"
            : `state:${(r.stateJurisdiction || "").toLowerCase().trim()}`;
        const normTitle = this.normalizeTitleKey(r.title);
        if (normTitle) {
          existingScopeTitlesWithSections.add(`${scopeKey}|${normTitle}`);
        }
      }
    }

    return { existingSlugsWithSections, existingScopeTitlesWithSections, slugToActId };
  }

  private async runImportJob(
    targets: IOpenLawJurisdiction[],
    token: string,
    uploadedByAdminId?: string
  ): Promise<void> {
    try {
      const lookup = await this.loadExistingActsLookup();

      for (const jur of targets) {
        if (OpenIndiaLawService.cancelRequested) break;

        OpenIndiaLawService.importStatus.currentJurisdiction = jur.label;
        OpenIndiaLawService.importStatus.currentActTitle = null;

        try {
          await this.importSingleJurisdiction(jur, token, lookup, uploadedByAdminId);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          OpenIndiaLawService.importStatus.actsFailed++;
          if (OpenIndiaLawService.importStatus.errors.length < 50) {
            OpenIndiaLawService.importStatus.errors.push({
              jurisdiction: jur.label,
              error: msg,
            });
          }
          // Stop immediately on auth/access errors so we don't repeat 37x
          if (err instanceof AppError && (err.status === 401 || err.status === 403)) {
            OpenIndiaLawService.importStatus.status = "failed";
            return;
          }
        } finally {
          OpenIndiaLawService.importStatus.jurisdictionsProcessed++;
          emitOpenLawBareActSyncStatus(this.getImportStatus());
        }
      }

      OpenIndiaLawService.importStatus.status = OpenIndiaLawService.cancelRequested
        ? "cancelled"
        : "completed";
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (OpenIndiaLawService.importStatus.errors.length < 50) {
        OpenIndiaLawService.importStatus.errors.push({
          jurisdiction: OpenIndiaLawService.importStatus.currentJurisdiction || "system",
          error: msg,
        });
      }
      OpenIndiaLawService.importStatus.status = "failed";
    } finally {
      OpenIndiaLawService.importStatus.currentStage = null;
      OpenIndiaLawService.importStatus.currentActTitle = null;
      OpenIndiaLawService.importStatus.finishedAt = new Date().toISOString();
      emitOpenLawBareActSyncStatus(this.getImportStatus());
    }
  }

  private async importSingleJurisdiction(
    jur: IOpenLawJurisdiction,
    token: string,
    lookup: {
      existingSlugsWithSections: Set<string>;
      existingScopeTitlesWithSections: Set<string>;
      slugToActId: Map<string, { id: string; actualSectionCount: number }>;
    },
    uploadedByAdminId?: string
  ): Promise<void> {
    const arrayBuffer = await this.downloadOrReadCachedParquet(jur, token);
    const meta = parquetMetadata(arrayBuffer);
    const totalRows = Number(meta.num_rows || 0);

    if (totalRows === 0) return;

    OpenIndiaLawService.importStatus.currentStage = `Parsing ${totalRows.toLocaleString()} provisions from ${jur.label}...`;

    const groupedActs = new Map<string, IGroupedAct>();
    const ROW_BATCH = 5000;

    for (let start = 0; start < totalRows; start += ROW_BATCH) {
      if (OpenIndiaLawService.cancelRequested) return;
      const end = Math.min(totalRows, start + ROW_BATCH);
      const rows = (await parquetReadObjects({
        file: arrayBuffer,
        compressors,
        rowStart: start,
        rowEnd: end,
      })) as Record<string, unknown>[];

      for (const row of rows) {
        const title = this.readStr(row, ["title", "act_title", "short_title", "act_name", "name"]);
        const actIdRaw = this.readStr(row, ["act_id", "id", "statute_id"]);
        if (!title && !actIdRaw) continue;

        const effectiveTitle = title || actIdRaw;
        const actKey = (actIdRaw || this.normalizeTitleKey(effectiveTitle)).toLowerCase();

        const secText = this.readStr(row, ["text", "content", "section_text", "body", "provision_text"]);
        const secTitle = this.readStr(row, ["section_title", "heading", "provision_title", "marginal_note"]);
        const secNum = this.readStr(row, ["section_number", "section_no", "section", "provision_number"]);
        const chapter = this.readStr(row, ["chapter", "chapter_title", "part"]);
        const sectionStatus = this.readStr(row, ["section_status", "status"]);

        if (!secText && !secTitle) continue;

        let group = groupedActs.get(actKey);
        if (!group) {
          const year = this.extractYear(row, actIdRaw, effectiveTitle);
          const actNumber = this.extractActNumber(row, actIdRaw, year);
          const actStatus = this.mapActStatus(this.readStr(row, ["act_status", "status"]));
          const sourceUrl = this.readStr(row, ["source_url", "url", "pdf_url"]) || null;

          group = {
            actKey,
            actIdRaw,
            title: effectiveTitle,
            actYear: year,
            actNumber,
            actStatus,
            sourceUrl,
            sections: [],
          };
          groupedActs.set(actKey, group);
        }

        group.sections.push({
          chapter,
          sectionNumber: secNum || String(group.sections.length + 1),
          sectionTitle: secTitle || `Section ${secNum || group.sections.length + 1}`,
          text: secText || secTitle,
          sectionStatus,
        });
      }
    }

    const scopeKey =
      jur.type === "central"
        ? "central"
        : `state:${(jur.stateName || jur.label).toLowerCase().trim()}`;

    OpenIndiaLawService.importStatus.currentStage = `Persisting ${groupedActs.size} acts for ${jur.label}...`;

    for (const act of groupedActs.values()) {
      if (OpenIndiaLawService.cancelRequested) return;

      if (act.sections.length === 0) {
        OpenIndiaLawService.importStatus.actsSkipped++;
        continue;
      }

      const actSlug = this.buildActSlug(act.title, jur, act.actIdRaw);
      const normTitle = this.normalizeTitleKey(act.title);

      // Skip any act already in PostgreSQL with actual sections > 0
      if (
        lookup.existingSlugsWithSections.has(actSlug) ||
        (normTitle && lookup.existingScopeTitlesWithSections.has(`${scopeKey}|${normTitle}`))
      ) {
        OpenIndiaLawService.importStatus.actsSkipped++;
        continue;
      }

      OpenIndiaLawService.importStatus.currentActTitle = act.title;

      try {
        const category = indiaCodeService.deduceCategory(act.title, undefined, actSlug);
        const shortCode = this.truncate(indiaCodeService.deriveShortCode(act.title, actSlug), 50);

        let actDbId = lookup.slugToActId.get(actSlug)?.id;

        if (!actDbId) {
          const [inserted] = await db
            .insert(bareActs)
            .values({
              title: this.truncate(act.title, 255),
              shortCode,
              slug: actSlug,
              longTitle: act.title,
              actNumber: act.actNumber,
              actYear: act.actYear,
              category,
              jurisdiction: jur.type,
              stateJurisdiction: jur.type === "state" ? this.truncateNullable(jur.stateName || jur.label, 100) : null,
              status: act.actStatus,
              source: "system_seed",
              uploadedByAdminId: uploadedByAdminId || null,
              isFeatured: false,
              pdfUrl: act.sourceUrl,
              totalSections: 0,
              totalChapters: 0,
              description: `${act.title} (${jur.label})`,
              keywords: [
                act.title.toLowerCase(),
                actSlug,
                shortCode.toLowerCase(),
                jur.label.toLowerCase(),
              ],
            })
            .onConflictDoNothing({ target: bareActs.slug })
            .returning({ id: bareActs.id });

          if (inserted?.id) {
            actDbId = inserted.id;
          } else {
            const existingRow = await db.query.bareActs.findFirst({
              where: eq(bareActs.slug, actSlug),
              columns: { id: true },
            });
            actDbId = existingRow?.id;
          }
        }

        if (!actDbId) {
          OpenIndiaLawService.importStatus.actsSkipped++;
          continue;
        }

        // Create chapters if present
        const chapterNameToId = new Map<string, string>();
        const uniqueChapters = Array.from(
          new Set(act.sections.map((s) => s.chapter.trim()).filter(Boolean))
        );

        if (uniqueChapters.length > 0) {
          for (let cIdx = 0; cIdx < uniqueChapters.length; cIdx++) {
            const chapTitle = uniqueChapters[cIdx];
            const [chapRow] = await db
              .insert(bareActChapters)
              .values({
                actId: actDbId,
                chapterNumber: this.truncate(`Chapter ${cIdx + 1}`, 50),
                title: this.truncate(chapTitle, 255),
                orderIndex: cIdx + 1,
              })
              .returning({ id: bareActChapters.id });
            if (chapRow?.id) {
              chapterNameToId.set(chapTitle, chapRow.id);
            }
          }
        }

        // Deduplicate sections inside this act and prepare batch insert
        const seenSecKeys = new Set<string>();
        const sectionRecords: (typeof bareActSections.$inferInsert)[] = [];

        for (let i = 0; i < act.sections.length; i++) {
          const sec = act.sections[i];
          const pureNum = sec.sectionNumber.replace(/^(section|article|order|rule)\s+/i, "").trim() || String(i + 1);
          const secNumberStr = this.truncate(`Section ${pureNum}`, 100);
          const dedupKey = secNumberStr.toLowerCase();
          const finalSecNumber = seenSecKeys.has(dedupKey)
            ? this.truncate(`Section ${pureNum} (${i + 1})`, 100)
            : secNumberStr;
          seenSecKeys.add(dedupKey);

          const secSlug = this.buildSectionSlug(
            actSlug,
            seenSecKeys.has(dedupKey) && finalSecNumber !== secNumberStr ? `${pureNum}-${i + 1}` : pureNum,
            i + 1
          );

          sectionRecords.push({
            actId: actDbId,
            chapterId: sec.chapter ? chapterNameToId.get(sec.chapter.trim()) || null : null,
            sectionType: "section",
            sectionNumber: finalSecNumber,
            sectionNumeric: this.parseNumeric(pureNum),
            title: this.truncate(sec.sectionTitle || finalSecNumber, 500),
            slug: secSlug,
            content: sec.text || sec.sectionTitle || finalSecNumber,
            bailableStatus: "not_applicable",
            cognizableStatus: "not_applicable",
            compoundableStatus: "not_applicable",
            orderIndex: i + 1,
            keywords: [pureNum.toLowerCase(), finalSecNumber.toLowerCase(), actSlug],
          });
        }

        for (let i = 0; i < sectionRecords.length; i += 50) {
          const chunk = sectionRecords.slice(i, i + 50);
          await db.insert(bareActSections).values(chunk).onConflictDoNothing();
        }

        const [{ actualCount }] = await db
          .select({ actualCount: count(bareActSections.id) })
          .from(bareActSections)
          .where(eq(bareActSections.actId, actDbId));

        const savedCount = Number(actualCount || 0);
        await db
          .update(bareActs)
          .set({
            totalSections: savedCount,
            totalChapters: chapterNameToId.size,
          })
          .where(eq(bareActs.id, actDbId));

        if (savedCount > 0) {
          lookup.existingSlugsWithSections.add(actSlug);
          if (normTitle) lookup.existingScopeTitlesWithSections.add(`${scopeKey}|${normTitle}`);
          lookup.slugToActId.set(actSlug, { id: actDbId, actualSectionCount: savedCount });
          OpenIndiaLawService.importStatus.actsImported++;
          OpenIndiaLawService.importStatus.sectionsImported += savedCount;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        OpenIndiaLawService.importStatus.actsFailed++;
        if (OpenIndiaLawService.importStatus.errors.length < 50) {
          OpenIndiaLawService.importStatus.errors.push({
            jurisdiction: jur.label,
            actTitle: act.title,
            error: msg,
          });
        }
      }
    }
  }
}

export const openIndiaLawService = new OpenIndiaLawService();
export default openIndiaLawService;
