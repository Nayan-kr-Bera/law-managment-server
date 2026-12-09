import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  ilike,
  inArray,
  isNull,
  or,
  SQL,
  sql,
} from "drizzle-orm";
import { NextFunction, Request, Response } from "express";
import db from "../../db/index.js";
import {
  advocates,
  caseAdvocates,
  caseClients,
  caseCustomFieldValues,
  caseDocuments,
  cases,
  caseStatusHistory,
  caseTags,
  clientProfiles,
  courts,
  documentFolders,
  hearings,
  caseNotes,
  user,
} from "../../db/schema/index.js";
import { createNotification, createClientNotification } from "../../services/notification.service.js";
import CustomErrorHandler from "../../utils/customErrorHandler.js";
import { getDateRange } from "../../utils/dateRange.js";
import { endOfMonth, format, startOfMonth } from "date-fns";
import ResponseHandler from "../../utils/responseHandler.js";
import { createCaseSchema } from "../../validators/case.validator.js";
import { formatCaseRemarks } from "../../services/caseRemarks.service.js";
import {
  notifyAdvocatesOnCaseCreation,
  notifyClientsOnCaseCreation,
} from "../../services/caseAssignmentNotification.service.js";
import {
  applyClientProfileOverride,
  buildTenantProfileMap,
} from "../../utils/tenantClientProfile.js";

const caseController = {
  async createCase(req: Request, res: Response, next: NextFunction) {
    const validated = createCaseSchema.safeParse(req.body);

    if (!validated.success) {
      return next(validated.error);
    }

    try {
      const {
        title,
        description,
        courtId,
        caseTypeId,
        companyId,
        policeStationId,
        underSectionId,
        empanelmentId,
        caseNumber,
        cnrNumber,
        referenceNumber,
        fileNumber,
        fileName,
        courtNumber,
        judgeName,
        year,
        firstParty,
        oppositeParty,
        firNumber,
        filingDate,
        registrationDate,
        nextHearingDate,
        stage,
        remarks,
        priority,
        status,
        caseValue,
        isDecided,
        isAbandoned,
        clients,
        advocates,
        customFields,
      } = validated.data;

      if (!req.user) {
        return next(CustomErrorHandler.unAuthorized());
      }

      const tenantId = req.user.tenantId;
      const officeId = req.officeId;
      const userId = req.user.userId;

      const normalizedCaseNumber = caseNumber?.trim() || undefined;
      if (normalizedCaseNumber) {
        const duplicateCase = await db.query.cases.findFirst({
          where: and(
            eq(cases.tenantId, tenantId),
            isNull(cases.deletedAt),
            sql`LOWER(TRIM(${cases.caseNumber})) = LOWER(${normalizedCaseNumber})`,
          ),
          columns: { id: true, caseNumber: true },
        });

        if (duplicateCase) {
          return next(
            CustomErrorHandler.conflict(
              `Case number "${normalizedCaseNumber}" already exists in your chamber`,
            ),
          );
        }
      }

      const createdCase = await db.transaction(async (tx) => {
        // Create Case
        const [newCase] = await tx
          .insert(cases)
          .values({
            tenantId,
            officeId,
            courtId,
            caseTypeId,
            companyId,
            policeStationId,
            underSectionId,
            empanelmentId,
            title,
            description,
            caseNumber: normalizedCaseNumber,
            cnrNumber,
            referenceNumber,
            fileNumber,
            fileName,
            courtNumber,
            judgeName,
            year,
            firstParty,
            oppositeParty,
            firNumber,

            filingDate,
            registrationDate,
            nextHearingDate,
            stage,
            remarks,
            priority,
            status,
            caseValue: caseValue ?? undefined,
            isDecided,
            isAbandoned,
            createdBy: userId,
            updatedBy: userId,
          })
          .returning();

        const caseId = newCase.id;

        // Status History
        await tx.insert(caseStatusHistory).values({
          caseId,
          oldStatus: null,
          newStatus: status ?? "draft",
          changedBy: userId,
        });

        // Associate Clients
        if (Array.isArray(clients) && clients.length > 0) {
          await tx.insert(caseClients).values(
            clients.map((client: { clientId: string; role?: string }) => ({
              caseId,
              clientId: client.clientId,
              role: client.role ?? null,
            })),
          );
        }

        // Associate Advocates
        if (Array.isArray(advocates) && advocates.length > 0) {
          await tx.insert(caseAdvocates).values(
            advocates.map(
              (advocate: { advocateId: string; isPrimary?: boolean }) => ({
                caseId,
                advocateId: advocate.advocateId,
                isPrimary: advocate.isPrimary ?? false,
              }),
            ),
          );
        }

        // Save Custom Field Values
        if (Array.isArray(customFields) && customFields.length > 0) {
          await tx.insert(caseCustomFieldValues).values(
            customFields.map((field: { fieldId: string; value: string }) => ({
              caseId,
              fieldId: field.fieldId,
              value: field.value,
            })),
          );
        }

        // Create Initial Hearing
        if (nextHearingDate) {
          await tx.insert(hearings).values({
            caseId,
            hearingDate: nextHearingDate,
            stage,
            courtNo: courtNumber,
            remarks,
          });
        }

        return newCase;
      });

      // Asynchronously trigger advocate & client notifications and email alerts
      const newCaseId = createdCase.id;
      if (Array.isArray(advocates) && advocates.length > 0) {
        const advocateIds = advocates
          .map((a: { advocateId: string }) => a.advocateId)
          .filter(Boolean);
        notifyAdvocatesOnCaseCreation(newCaseId, tenantId, advocateIds).catch(
          (err) =>
            console.error("Error sending advocate case creation alerts:", err)
        );
      }

      if (Array.isArray(clients) && clients.length > 0) {
        const clientIds = clients
          .map((c: { clientId: string }) => c.clientId)
          .filter(Boolean);
        notifyClientsOnCaseCreation(newCaseId, tenantId, clientIds).catch(
          (err) =>
            console.error("Error sending client case creation alerts:", err)
        );
      }

      return res.status(201).json({
        success: true,
        message: "Case created successfully.",
        data: createdCase,
      });
    } catch (error) {
      console.error(error);
      return next(CustomErrorHandler.serverError());
    }
  },

  async getCaseById(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        return next(CustomErrorHandler.unAuthorized());
      }
      const { id } = req.params;
      const tenantId = req.user.tenantId;

      const caseRecord = await db.query.cases.findFirst({
        where: tenantId
          ? and(eq(cases.id, id), eq(cases.tenantId, tenantId))
          : eq(cases.id, id),
        with: {
          court: true,
          caseType: true,
          policeStation: true,
          underSection: true,
          company: true,
          empanelment: true,
          clients: {
            with: {
              client: true,
            },
          },
          advocates: {
            with: {
              advocate: {
                with: {
                  user: true,
                },
              },
            },
          },
        },
      });

      if (!caseRecord) {
        return next(CustomErrorHandler.notFound("Case record not found"));
      }

      const profileMap = await buildTenantProfileMap(
        caseRecord.tenantId,
        (caseRecord.clients || []).map((cc) => cc.clientId),
      );
      if (caseRecord.clients) {
        for (const cc of caseRecord.clients) {
          cc.client = applyClientProfileOverride(
            cc.client,
            profileMap.get(cc.clientId),
          );
        }
      }

      const getClientName = (client?: { firstName?: string | null; lastName?: string | null; companyName?: string | null } | null) => {
        if (!client) return "";
        const name = `${client.firstName ?? ""} ${client.lastName ?? ""}`.trim();
        return name || client.companyName || "";
      };

      const formattedCase = {
        ...caseRecord,
        caseNo: caseRecord.caseNumber || caseRecord.id,
        cnrNo: caseRecord.cnrNumber || undefined,
        referenceNo: caseRecord.referenceNumber || undefined,
        fileNo: caseRecord.fileNumber || undefined,
        firNo: caseRecord.firNumber || undefined,
        court: caseRecord.court?.name || undefined,
        courtNo: caseRecord.courtNumber || undefined,
        judge: caseRecord.judgeName || undefined,
        type: caseRecord.caseType?.name || undefined,
        policeStation: caseRecord.policeStation?.name || undefined,
        underSection: caseRecord.underSection
          ? `${caseRecord.underSection.actName || ""} ${caseRecord.underSection.section || ""}`.trim()
          : undefined,
        company: caseRecord.company?.name || undefined,
        empanelment: caseRecord.empanelment?.name || undefined,
        clients:
          caseRecord.clients
            ?.map((cc) => getClientName(cc.client))
            .filter(Boolean) || [],
        advocates:
          caseRecord.advocates
            ?.map((ca) => ca.advocate?.user?.name)
            .filter(Boolean) || [],
        clientDetails:
          caseRecord.clients
            ?.map((cc) => ({
              clientId: cc.clientId,
              role: cc.role,
              name: getClientName(cc.client),
              firstName: cc.client?.firstName,
              lastName: cc.client?.lastName,
              companyName: cc.client?.companyName,
              email: cc.client?.email,
              phone: cc.client?.phone,
            }))
            .filter((c) => Boolean(c.clientId)) || [],
        advocateDetails:
          caseRecord.advocates
            ?.map((ca) => ({
              advocateId: ca.advocateId,
              isPrimary: ca.isPrimary,
              name: ca.advocate?.user?.name,
              email: ca.advocate?.user?.email,
            }))
            .filter((a) => Boolean(a.advocateId)) || [],
      };

      const notes = await db.query.caseNotes.findMany({
        where: eq(caseNotes.caseId, id),
        orderBy: [desc(caseNotes.createdAt)],
      });
      const formattedRemarks = await formatCaseRemarks(notes);

      return res.status(200).json({
        success: true,
        message: "Case fetched successfully",
        data: {
          ...formattedCase,
          remarksList: formattedRemarks,
        },
      });
    } catch (error) {
      console.error("getCaseById error:", error);
      return next(CustomErrorHandler.serverError());
    }
  },

  async getCases(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        return next(CustomErrorHandler.unAuthorized());
      }

      const { tenantId, userId } = req.user;
      const officeId = req.officeId;
      const search = String(req.query.search ?? "").trim();
      const page = Number(req.query.page ?? 1);
      const limit = Number(req.query.limit ?? 10);
      const offset = (page - 1) * limit;

      const {
        cnrNo,
        caseNo,
        referenceNo,
        court,
        courtNo,
        firstParty,
        oppositeParty,
        company,
        empanelment,
        fixedFor,
        fileNo,
        includeDecided,
        onlyDecided,
        onlyAwaited,
        nextDate,
        previousDate,
        policeStationCompany,
        client,
        advocate,
        nextDateFrom,
        nextDateTo,
        caseYear,
        nextDateMonth,
        nextDateYear,
        firNo,
        judgeName,
        filingDateFrom,
        filingDateTo,
        customField,
        includeAbandoned,
        onlyAbandoned,
        onlyCasesWithoutClient,
        statusKey,
        label,
        dateFilter,
      } = req.query;
      const includeDocuments = String(req.query.includeDocuments ?? "false") === "true";
      const includeTableDetails = String(req.query.includeTableDetails ?? "false") === "true";

      if (!tenantId) {
        return next(CustomErrorHandler.badRequest("Tenant context is missing"));
      }

      if (!officeId) {
        return next(CustomErrorHandler.badRequest("Office context is missing"));
      }

      let loggedInAdvocate: { id: string } | null = null;

      if (statusKey === "my") {
        loggedInAdvocate =
          (await db.query.advocates.findFirst({
            where: eq(advocates.userId, userId),
            columns: {
              id: true,
            },
          })) ?? null;
      }
      const filters = [
        eq(cases.tenantId, tenantId),
        eq(cases.officeId, officeId),
      ];

      // 1. Quick search
      if (search) {
        filters.push(
          or(
            ilike(cases.title, `%${search}%`),
            ilike(cases.caseNumber, `%${search}%`),
            ilike(cases.cnrNumber, `%${search}%`),
            ilike(cases.referenceNumber, `%${search}%`),
            ilike(cases.fileNumber, `%${search}%`),
            ilike(cases.firstParty, `%${search}%`),
            ilike(cases.oppositeParty, `%${search}%`),
            ilike(cases.judgeName, `%${search}%`),
          )!,
        );
      }

      // 2. Individual fields
      if (cnrNo) {
        filters.push(ilike(cases.cnrNumber, `%${cnrNo}%`));
      }
      if (caseNo) {
        filters.push(ilike(cases.caseNumber, `%${caseNo}%`));
      }
      if (referenceNo) {
        filters.push(ilike(cases.referenceNumber, `%${referenceNo}%`));
      }
      if (court) {
        filters.push(
          sql`exists (
            select 1 from courts
            where courts.id = cases.court_id
            and courts.name ilike ${`%${court}%`}
          )`,
        );
      }
      if (courtNo) {
        filters.push(ilike(cases.courtNumber, `%${courtNo}%`));
      }
      if (firstParty) {
        filters.push(ilike(cases.firstParty, `%${firstParty}%`));
      }
      if (oppositeParty) {
        filters.push(ilike(cases.oppositeParty, `%${oppositeParty}%`));
      }
      if (company) {
        filters.push(
          sql`exists (
            select 1 from companies
            where companies.id = cases.company_id
            and companies.name ilike ${`%${company}%`}
          )`,
        );
      }
      if (empanelment) {
        filters.push(
          sql`exists (
            select 1 from empanelments
            where empanelments.id = cases.empanelment_id
            and empanelments.name ilike ${`%${empanelment}%`}
          )`,
        );
      }
      if (fixedFor) {
        filters.push(ilike(cases.stage, `%${fixedFor}%`));
      }
      if (fileNo) {
        filters.push(ilike(cases.fileNumber, `%${fileNo}%`));
      }

      // 3. More filters fields
      if (nextDate) {
        filters.push(eq(cases.nextHearingDate, nextDate as string));
      }
      if (previousDate) {
        filters.push(
          sql`exists (
            select 1 from hearings 
            where hearings.case_id = cases.id 
            and hearings.hearing_date = ${previousDate as string}
          )`,
        );
      }
      if (policeStationCompany) {
        filters.push(
          or(
            sql`exists (
              select 1 from police_stations 
              where police_stations.id = cases.police_station_id 
              and police_stations.name ilike ${`%${policeStationCompany}%`}
            )`,
            sql`exists (
              select 1 from companies 
              where companies.id = cases.company_id 
              and companies.name ilike ${`%${policeStationCompany}%`}
            )`,
          )!,
        );
      }
      if (client) {
        filters.push(
          sql`exists (
            select 1 from case_clients
            join client_profiles cp
              on cp.identity_id = case_clients.client_id
              and cp.tenant_id = cases.tenant_id
            where case_clients.case_id = cases.id
            and (
              cp.company_name ilike ${`%${client}%`}
              or cp.first_name ilike ${`%${client}%`}
              or cp.last_name ilike ${`%${client}%`}
              or concat(coalesce(cp.first_name, ''), ' ', coalesce(cp.last_name, '')) ilike ${`%${client}%`}
            )
          )`,
        );
      }
      if (advocate) {
        filters.push(
          sql`exists (
            select 1 from case_advocates
            join advocates on case_advocates.advocate_id = advocates.id
            join users on advocates.user_id = users.id
            where case_advocates.case_id = cases.id
            and users.name ilike ${`%${advocate}%`}
          )`,
        );
      }
      if (nextDateFrom) {
        filters.push(
          or(
            sql`${cases.nextHearingDate} >= ${nextDateFrom as string}`,
            sql`exists (
              select 1 from hearings
              where hearings.case_id = cases.id
              and hearings.hearing_date >= ${nextDateFrom as string}
            )`,
          )!,
        );
      }
      if (nextDateTo) {
        filters.push(
          or(
            sql`${cases.nextHearingDate} <= ${nextDateTo as string}`,
            sql`exists (
              select 1 from hearings
              where hearings.case_id = cases.id
              and hearings.hearing_date <= ${nextDateTo as string}
            )`,
          )!,
        );
      }
      if (caseYear) {
        filters.push(eq(cases.year, Number(caseYear)));
      }
      if (nextDateMonth) {
        const months: Record<string, number> = {
          january: 1,
          february: 2,
          march: 3,
          april: 4,
          may: 5,
          june: 6,
          july: 7,
          august: 8,
          september: 9,
          october: 10,
          november: 11,
          december: 12,
        };
        const monthNum = months[String(nextDateMonth).toLowerCase()];
        if (monthNum) {
          filters.push(
            or(
              sql`EXTRACT(MONTH FROM ${cases.nextHearingDate}) = ${monthNum}`,
              sql`exists (
                select 1 from hearings
                where hearings.case_id = cases.id
                and EXTRACT(MONTH FROM hearings.hearing_date) = ${monthNum}
              )`,
            )!,
          );
        }
      }
      if (nextDateYear) {
        filters.push(
          or(
            sql`EXTRACT(YEAR FROM ${cases.nextHearingDate}) = ${Number(nextDateYear)}`,
            sql`exists (
              select 1 from hearings
              where hearings.case_id = cases.id
              and EXTRACT(YEAR FROM hearings.hearing_date) = ${Number(nextDateYear)}
            )`,
          )!,
        );
      }
      if (firNo) {
        filters.push(ilike(cases.firNumber, `%${firNo}%`));
      }
      if (judgeName) {
        filters.push(ilike(cases.judgeName, `%${judgeName}%`));
      }
      if (filingDateFrom) {
        filters.push(
          or(
            sql`${cases.filingDate} >= ${filingDateFrom as string}`,
            sql`DATE(${cases.createdAt}) >= ${filingDateFrom as string}`,
          )!,
        );
      }
      if (filingDateTo) {
        filters.push(
          or(
            sql`${cases.filingDate} <= ${filingDateTo as string}`,
            sql`DATE(${cases.createdAt}) <= ${filingDateTo as string}`,
          )!,
        );
      }
      if (customField) {
        filters.push(
          sql`exists (
            select 1 from case_custom_field_values
            where case_custom_field_values.case_id = cases.id
            and case_custom_field_values.value ilike ${`%${customField}%`}
          )`,
        );
      }

      // Checkbox / Boolean filters
      const incAbandoned = includeAbandoned !== "false";
      const onlyAban = onlyAbandoned === "true";
      const onlyNoClient = onlyCasesWithoutClient === "true";

      if (onlyAban) {
        filters.push(eq(cases.isAbandoned, true));
      } else if (!incAbandoned) {
        filters.push(eq(cases.isAbandoned, false));
      }

      if (onlyNoClient) {
        filters.push(
          sql`not exists (
            select 1 from case_clients
            where case_clients.case_id = cases.id
          )`,
        );
      }

      const incDecided = includeDecided !== "false";
      const onlyDec = onlyDecided === "true";

      if (onlyDec) {
        filters.push(eq(cases.isDecided, true));
      } else if (!incDecided) {
        filters.push(eq(cases.isDecided, false));
      }

      if (onlyAwaited === "true") {
        filters.push(isNull(cases.nextHearingDate));
      }

      // Label filter
      if (label && label !== "All Labels") {
        filters.push(
          sql`exists (
      select 1
      from case_tags
      inner join tags
        on tags.id = case_tags.tag_id
      where case_tags.case_id = cases.id
        and tags.slug = ${label as string}
        and (
          tags.tenant_id = ${tenantId}
          or tags.is_built_in = true
        )
    )`,
        );
      }

      // Date filter — check both cases.nextHearingDate AND hearings table
      if (dateFilter) {
        filters.push(
          or(
            eq(cases.nextHearingDate, dateFilter as string),
            sql`exists (
              select 1 from hearings
              where hearings.case_id = cases.id
              and hearings.hearing_date = ${dateFilter as string}
            )`,
          )!,
        );
      }

      // 4. Status Key (Sidebar / Navigation Views)
      if (statusKey) {
        switch (statusKey) {
          case "important":
            filters.push(inArray(cases.priority, ["high", "urgent"]));
            break;
          case "my": {
            if (loggedInAdvocate) {
              filters.push(
                sql`exists (
        select 1
        from case_advocates ca
        where ca.case_id = ${cases.id}
          and ca.advocate_id = ${loggedInAdvocate.id}
      )`,
              );
            } else {
              filters.push(
                sql`not exists (
        select 1
        from case_advocates ca
        where ca.case_id = ${cases.id}
      )`,
              );
            }

            break;
          }

          case "today":
            filters.push(sql`${cases.nextHearingDate} = CURRENT_DATE`);
            break;
          case "tomorrow":
            filters.push(sql`${cases.nextHearingDate} = CURRENT_DATE + 1`);
            break;
          case "date-awaited":
            filters.push(isNull(cases.nextHearingDate));
            break;
          case "decided":
            filters.push(eq(cases.isDecided, true));
            break;
          case "abandoned":
            filters.push(eq(cases.isAbandoned, true));
            break;
          case "pending":
            filters.push(eq(cases.status, "pending"));
            break;

          case "in-progress":
            filters.push(eq(cases.status, "in_progress"));
            break;

          case "stayed":
            filters.push(eq(cases.status, "stayed"));
            break;

          case "disposed":
            filters.push(eq(cases.status, "disposed"));
            break;
          default:
            break;
        }
      }

      const where = and(...filters);

      const [data, total] = await Promise.all([
        db.query.cases.findMany({
          where,
          limit,
          offset,
          orderBy: (cases, { desc }) => [desc(cases.createdAt)],
          with: {
            caseType: {
              columns: {
                id: true,
                name: true,
              },
            },
            ...(includeTableDetails
              ? {
                  policeStation: {
                    columns: { id: true, name: true },
                  },
                  underSection: {
                    columns: { id: true, actName: true, section: true },
                  },
                  linkedCases: {
                    with: {
                      linkedCase: {
                        columns: { id: true, caseNumber: true, title: true },
                      },
                    },
                  },
                  hearings: {
                    columns: { hearingDate: true },
                  },
                }
              : {}),
            court: {
              columns: {
                id: true,
                name: true,
              },
            },
            company: {
              columns: {
                id: true,
                name: true,
              },
            },
            empanelment: {
              columns: {
                id: true,
                name: true,
              },
            },
            tags: {
              with: {
                tag: {
                  columns: {
                    id: true,
                    name: true,
                    slug: true,
                    color: true,
                    isBuiltIn: true,
                  },
                },
              },
            },
            advocates: {
              with: {
                advocate: {
                  with: {
                    user: {
                      columns: {
                        name: true,
                      },
                    },
                  },
                },
              },
            },
            clients: {
              with: {
                client: {
                  columns: {
                    id: true,
                    firstName: true,
                    lastName: true,
                    companyName: true,
                    email: true,
                    phone: true,
                  },
                },
              },
            },
          },
        }),

        db
          .select({
            total: count(),
          })
          .from(cases)
          .where(where),
      ]);

      if (data.length > 0) {
        const allClientIds = data.flatMap((c) =>
          (c.clients || []).map((cc) => cc.clientId),
        );
        const profileMap = await buildTenantProfileMap(tenantId, allClientIds);
        for (const caseItem of data) {
          for (const cc of caseItem.clients || []) {
            cc.client = applyClientProfileOverride(
              cc.client,
              profileMap.get(cc.clientId),
            );
          }
        }
      }

      if (includeDocuments && data.length > 0) {
        const caseIds = data.map((caseItem) => caseItem.id);
        const [folders, documents] = await Promise.all([
          db.select().from(documentFolders).where(and(
            eq(documentFolders.tenantId, tenantId),
            eq(documentFolders.officeId, officeId),
            inArray(documentFolders.caseId, caseIds),
          )),
          db.select().from(caseDocuments).where(and(
            eq(caseDocuments.tenantId, tenantId),
            eq(caseDocuments.officeId, officeId),
            inArray(caseDocuments.caseId, caseIds),
          )),
        ]);

        for (const caseItem of data) {
          Object.assign(caseItem, {
            documentFolders: folders.filter((folder) => folder.caseId === caseItem.id),
            documents: documents.filter((document) => document.caseId === caseItem.id),
          });
        }
      }

      return res.status(200).json({
        success: true,
        data,
        pagination: {
          page,
          limit,
          total: total[0].total,
          totalPages: Math.ceil(total[0].total / limit),
        },
      });
    } catch (error) {
      console.error(error);
      return next(CustomErrorHandler.serverError());
    }
  },
  async getCasesForFrom(req: Request, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user?.tenantId;
      const officeId = req.officeId;

      if (!tenantId || !officeId) {
        return next(
          CustomErrorHandler.wrongCredentials(
            "Tenant ID and office ID is required",
          ),
        );
      }

      // 1. Parse pagination parameters with sensible defaults
      const pageParam = parseInt(req.query.page as string, 10);
      const limitParam = parseInt(req.query.limit as string, 10);

      const page = !isNaN(pageParam) && pageParam > 0 ? pageParam : 1;
      const limit = !isNaN(limitParam) && limitParam > 0 ? limitParam : 20;
      const offset = (page - 1) * limit;

      // 2. Parse optional search parameter
      const searchParam = req.query.search;
      const searchString =
        typeof searchParam === "string" ? searchParam.trim() : "";

      const searchCondition = searchString
        ? or(
          ilike(cases.caseNumber, `%${searchString}%`),
          ilike(cases.title, `%${searchString}%`),
        )
        : undefined;

      // 3. Define shared WHERE clause
      const whereClause = and(
        eq(cases.tenantId, tenantId),
        eq(cases.officeId, officeId),
        inArray(cases.status, [
          "draft",
          "open",
          "pending",
          "in_progress",
          "stayed",
        ]),
        isNull(cases.deletedAt),
        searchCondition,
      );

      // 4. Fetch total count & paginated records in parallel
      const [totalCountResult, casesData] = await Promise.all([
        db.select({ total: count() }).from(cases).where(whereClause),
        db.query.cases.findMany({
          where: whereClause,
          columns: {
            id: true,
            caseNumber: true,
            title: true,
          },
          with: {
            clients: {
              with: {
                client: {
                  columns: {
                    id: true,
                    firstName: true,
                    lastName: true,
                    companyName: true,
                    email: true,
                    phone: true,
                  },
                },
              },
            },
          },
          limit,
          offset,
        }),
      ]);

      if (casesData.length > 0) {
        const allClientIds = casesData.flatMap((c) =>
          (c.clients || []).map((cc) => cc.clientId),
        );
        const profileMap = await buildTenantProfileMap(tenantId, allClientIds);
        for (const caseItem of casesData) {
          for (const cc of caseItem.clients || []) {
            cc.client = applyClientProfileOverride(
              cc.client,
              profileMap.get(cc.clientId),
            );
          }
        }
      }

      const totalRecords = totalCountResult[0]?.total ?? 0;
      const totalPages = Math.ceil(totalRecords / limit);

      return res.status(200).json({
        success: true,
        message: "Cases fetched successfully",
        casesData,
        pagination: {
          page,
          limit,
          totalRecords,
          totalPages,
          hasNextPage: page < totalPages,
          hasPrevPage: page > 1,
        },
      });
    } catch (error) {
      next(error);
    }
  },
  async getCaseForUpdate(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        return next(CustomErrorHandler.unAuthorized());
      }

      const { id } = req.params;
      const tenantId = req.user.tenantId;
      const officeId = req.officeId;

      if (!id) {
        return next(CustomErrorHandler.badRequest("Case id is required"));
      }

      if (!officeId) {
        return next(CustomErrorHandler.badRequest("Office id is required"));
      }

      const caseRecord = await db.query.cases.findFirst({
        where: and(
          eq(cases.id, id),
          eq(cases.tenantId, tenantId),
          eq(cases.officeId, officeId),
        ),

        with: {
          court: true,
          caseType: true,
          policeStation: true,
          underSection: true,
          company: true,
          empanelment: true,

          advocates: {
            with: {
              advocate: true,
            },
          },

          clients: {
            with: {
              client: true,
            },
          },

          linkedCases: {
            with: {
              linkedCase: true,
            },
          },
        },
      });

      if (!caseRecord) {
        return next(CustomErrorHandler.notFound("Case not found"));
      }

      const updateProfileMap = await buildTenantProfileMap(
        tenantId,
        (caseRecord.clients || []).map((cc) => cc.clientId),
      );
      for (const cc of caseRecord.clients || []) {
        cc.client = applyClientProfileOverride(
          cc.client,
          updateProfileMap.get(cc.clientId),
        );
      }

      const caseTagsData = await db.query.caseTags.findMany({
        where: eq(caseTags.caseId, id),

        with: {
          tag: true,
        },
      });

      const responseData = {
        id: caseRecord.id,

        title: caseRecord.title,
        caseNumber: caseRecord.caseNumber,
        cnrNumber: caseRecord.cnrNumber,
        referenceNumber: caseRecord.referenceNumber,
        fileNumber: caseRecord.fileNumber,

        courtId: caseRecord.courtId,
        court: caseRecord.court,
        caseTypeId: caseRecord.caseTypeId,
        caseType: caseRecord.caseType,
        policeStationId: caseRecord.policeStationId,
        policeStation: caseRecord.policeStation,
        underSectionId: caseRecord.underSectionId,
        underSection: caseRecord.underSection,
        firNumber: caseRecord.firNumber,
        year: caseRecord.year,
        filingDate: caseRecord.filingDate,
        registrationDate: caseRecord.registrationDate,
        caseValue: caseRecord.caseValue,
        description: caseRecord.description,

        courtNumber: caseRecord.courtNumber,
        judgeName: caseRecord.judgeName,

        firstParty: caseRecord.firstParty,
        oppositeParty: caseRecord.oppositeParty,

        companyId: caseRecord.companyId,
        company: caseRecord.company,

        empanelmentId: caseRecord.empanelmentId,
        empanelment: caseRecord.empanelment,

        nextHearingDate: caseRecord.nextHearingDate,
        stage: caseRecord.stage,
        remarks: caseRecord.remarks,

        priority: caseRecord.priority,
        status: caseRecord.status,

        isDecided: caseRecord.isDecided,
        isAbandoned: caseRecord.isAbandoned,
        isArchived: caseRecord.isArchived,

        tags: caseTagsData.map((item) => ({
          id: item.tag.id,
          name: item.tag.name,
          color: item.tag.color,
          isBuiltIn: item.tag.isBuiltIn,
        })),

        clients: caseRecord.clients.map((item) => ({
          caseId: item.caseId,
          clientId: item.clientId,
          role: item.role,
          client: item.client,
        })),

        advocates: caseRecord.advocates.map((item) => ({
          caseId: item.caseId,
          advocateId: item.advocateId,
          isPrimary: item.isPrimary,
          advocate: item.advocate,
        })),

        linkedCases: caseRecord.linkedCases.map((item) => ({
          id: item.id,
          caseId: item.caseId,
          linkedCaseId: item.linkedCaseId,
          notes: item.notes,
          linkedCase: item.linkedCase,
        })),
      };

      return res
        .status(200)
        .send(
          ResponseHandler(200, "Case data fetched successfully", responseData),
        );
    } catch (error) {
      console.error(error);

      return next(CustomErrorHandler.serverError());
    }
  },
  async getCaseStatusStats(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        return next(CustomErrorHandler.unAuthorized());
      }

      const tenantId = req.user.tenantId;
      const officeId = req.officeId;

      const courtType = req.query.courtType as string | undefined;

      if (!tenantId) {
        return next(CustomErrorHandler.badRequest("Tenant context is missing"));
      }

      if (!officeId) {
        return next(CustomErrorHandler.badRequest("Office context is missing"));
      }

      const filters = [
        eq(cases.tenantId, tenantId),
        eq(cases.officeId, officeId),

        // Make sure the court also belongs to this tenant
        eq(courts.tenantId, tenantId),
      ];

      if (courtType) {
        filters.push(eq(courts.courtType, courtType));
      }

      const [stats] = await db
        .select({
          all: count(cases.id),

          today: sql<number>`
          count(*) filter (
            where ${cases.nextHearingDate} = CURRENT_DATE
          )
        `,

          tomorrow: sql<number>`
          count(*) filter (
            where ${cases.nextHearingDate} = CURRENT_DATE + 1
          )
        `,

          awaited: sql<number>`
          count(*) filter (
            where ${cases.nextHearingDate} IS NULL
          )
        `,

          decided: sql<number>`
          count(*) filter (
            where ${cases.isDecided} = true
          )
        `,
        })
        .from(cases)
        .innerJoin(courts, eq(cases.courtId, courts.id))
        .where(and(...filters));

      return res.status(200).json({
        success: true,
        data: {
          all: Number(stats?.all ?? 0),
          today: Number(stats?.today ?? 0),
          tomorrow: Number(stats?.tomorrow ?? 0),
          awaited: Number(stats?.awaited ?? 0),
          decided: Number(stats?.decided ?? 0),
        },
      });
    } catch (error) {
      console.error(error);
      return next(CustomErrorHandler.serverError());
    }
  },
  async getCasesFiledStats(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        return next(CustomErrorHandler.unAuthorized());
      }

      const tenantId = req.user.tenantId;
      const officeId = req.officeId;

      const range = String(req.query.range ?? "this_month") as
        | "this_month"
        | "last_month"
        | "custom";

      const from = req.query.from ? String(req.query.from) : undefined;
      const to = req.query.to ? String(req.query.to) : undefined;

      if (!tenantId) {
        return next(CustomErrorHandler.badRequest("Tenant context is missing"));
      }

      if (!officeId) {
        return next(CustomErrorHandler.badRequest("Office context is missing"));
      }

      let dateRange;

      try {
        dateRange = getDateRange(range, from, to);
      } catch (error) {
        return next(
          CustomErrorHandler.badRequest(
            error instanceof Error ? error.message : "Invalid date range",
          ),
        );
      }

      const { startDate, endDate } = dateRange;

      const [stats] = await db
        .select({
          casesFiled: sql<number>`
          count(*)
          filter (
            where
              ${cases.filingDate} >= ${startDate}
              and
              ${cases.filingDate} <= ${endDate}
          )
        `,
        })
        .from(cases)
        .where(and(eq(cases.tenantId, tenantId), eq(cases.officeId, officeId)));

      return res.status(200).json({
        success: true,
        data: {
          range,
          from: startDate,
          to: endDate,
          casesFiled: Number(stats?.casesFiled ?? 0),
        },
      });
    } catch (error) {
      console.error(error);
      return next(CustomErrorHandler.serverError());
    }
  },
  async getCasesDecidedStats(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        return next(CustomErrorHandler.unAuthorized());
      }

      const tenantId = req.user.tenantId;
      const officeId = req.officeId;

      const range = String(req.query.range ?? "this_month") as
        | "this_month"
        | "last_month"
        | "custom";

      const from = req.query.from ? String(req.query.from) : undefined;
      const to = req.query.to ? String(req.query.to) : undefined;

      if (!tenantId) {
        return next(CustomErrorHandler.badRequest("Tenant context is missing"));
      }

      if (!officeId) {
        return next(CustomErrorHandler.badRequest("Office context is missing"));
      }

      let dateRange;

      try {
        dateRange = getDateRange(range, from, to);
      } catch (error) {
        return next(
          CustomErrorHandler.badRequest(
            error instanceof Error ? error.message : "Invalid date range",
          ),
        );
      }

      const { startDate, endDate } = dateRange;

      const [stats] = await db
        .select({
          casesDecided: sql<number>`
          count(*)
          filter (
            where
              ${cases.disposedDate} >= ${startDate}
              and
              ${cases.disposedDate} <= ${endDate}
          )
        `,
        })
        .from(cases)
        .where(and(eq(cases.tenantId, tenantId), eq(cases.officeId, officeId)));

      return res.status(200).json({
        success: true,
        data: {
          range,
          from: startDate,
          to: endDate,
          casesDecided: Number(stats?.casesDecided ?? 0),
        },
      });
    } catch (error) {
      console.error(error);
      return next(CustomErrorHandler.serverError());
    }
  },
  async getRecentAssignedCases(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      if (!req.user) {
        return next(CustomErrorHandler.unAuthorized());
      }

      const { tenantId, userId } = req.user;
      const officeId = req.officeId;

      if (!tenantId) {
        return next(CustomErrorHandler.badRequest("Tenant context is missing"));
      }

      if (!officeId) {
        return next(CustomErrorHandler.badRequest("Office context is missing"));
      }

      if (!userId) {
        return next(CustomErrorHandler.badRequest("User context is missing"));
      }

      const limit = Math.min(Math.max(Number(req.query.limit) || 10, 1), 50);
      const scope = String(req.query.scope || "").toLowerCase(); // "my", "all"
      const search = String(req.query.search || "").trim();

      const advocate = await db.query.advocates.findFirst({
        where: eq(advocates.userId, userId),
        columns: {
          id: true,
        },
      });

      const findRecentCases = (whereClause: SQL | undefined) =>
        db.query.cases.findMany({
          where: whereClause,
          with: {
            court: true,
            caseType: true,
            clients: {
              with: {
                client: true,
              },
            },
            advocates: {
              with: {
                advocate: {
                  with: {
                    user: true,
                  },
                },
              },
            },
          },
          orderBy: desc(cases.createdAt),
          limit,
        });

      let recentCases: Awaited<ReturnType<typeof findRecentCases>> = [];

      // 1. If advocate exists and scope is not explicitly forced to "all", query assigned cases
      if (advocate && scope !== "all") {
        const assignedConditions: (SQL | undefined)[] = [
          eq(cases.tenantId, tenantId),
          eq(cases.officeId, officeId),
          isNull(cases.deletedAt),
          exists(
            db
              .select()
              .from(caseAdvocates)
              .where(
                and(
                  eq(caseAdvocates.caseId, cases.id),
                  eq(caseAdvocates.advocateId, advocate.id),
                ),
              ),
          ),
        ];

        if (search) {
          assignedConditions.push(
            or(
              ilike(cases.title, `%${search}%`),
              ilike(cases.caseNumber, `%${search}%`),
              ilike(cases.firstParty, `%${search}%`),
              ilike(cases.oppositeParty, `%${search}%`),
            ),
          );
        }

        recentCases = await findRecentCases(and(...assignedConditions));
      }

      // 2. Fallback to office cases if:
      // - scope is "all"
      // - or user is not in advocates table (e.g. Admin, Managing Partner, Owner)
      // - or advocate has 0 assigned cases yet and scope was not restricted to "my_only"
      if (recentCases.length === 0 && scope !== "my_only") {
        const officeConditions: (SQL | undefined)[] = [
          eq(cases.tenantId, tenantId),
          eq(cases.officeId, officeId),
          isNull(cases.deletedAt),
        ];

        if (search) {
          officeConditions.push(
            or(
              ilike(cases.title, `%${search}%`),
              ilike(cases.caseNumber, `%${search}%`),
              ilike(cases.firstParty, `%${search}%`),
              ilike(cases.oppositeParty, `%${search}%`),
            ),
          );
        }

        recentCases = await findRecentCases(and(...officeConditions));
      }

      const recentProfileMap = await buildTenantProfileMap(
        tenantId,
        recentCases.flatMap((c) => (c.clients || []).map((cc) => cc.clientId)),
      );

      const data = recentCases.map((item) => {
        let clientName: string | null = null;
        if (item.clients?.[0]?.client) {
          const c = applyClientProfileOverride(
            item.clients[0].client,
            recentProfileMap.get(item.clients[0].clientId),
          );
          clientName = `${c?.firstName ?? ""} ${c?.lastName ?? ""}`.trim() || c?.companyName || null;
        }
        if (!clientName && item.firstParty) {
          clientName = item.firstParty;
        }

        const assignedAdvocates = (item.advocates || [])
          .map((ca) => ca.advocate?.user?.name)
          .filter((name): name is string => Boolean(name));

        return {
          id: item.id,
          caseNo: item.caseNumber || item.cnrNumber || item.referenceNumber || "-",
          title: item.title,
          client: clientName,
          oppositeParty: item.oppositeParty ?? null,
          court: item.court?.name ?? (item.courtNumber ? `Court No. ${item.courtNumber}` : null),
          caseType: item.caseType?.name ?? null,
          status: item.status,
          nextHearing: item.nextHearingDate ?? null,
          filedDate: item.filingDate ?? null,
          assignedAdvocates,
        };
      });

      return res.status(200).json({
        success: true,
        data,
      });
    } catch (error) {
      console.error("getRecentAssignedCases error:", error);

      return next(CustomErrorHandler.serverError());
    }
  },
  async getCasesByPurposeAndAge(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      if (!req.user) {
        return next(CustomErrorHandler.unAuthorized());
      }

      const tenantId = req.user.tenantId;
      const officeId = req.officeId;

      if (!tenantId) {
        return next(CustomErrorHandler.badRequest("Tenant context is missing"));
      }

      if (!officeId) {
        return next(CustomErrorHandler.badRequest("Office context is missing"));
      }

      const caseData = await db.query.cases.findMany({
        where: and(
          eq(cases.tenantId, tenantId),
          eq(cases.officeId, officeId),

          eq(cases.isDecided, false),
          eq(cases.isAbandoned, false),
          eq(cases.isArchived, false),

          isNull(cases.deletedAt),
        ),

        columns: {
          id: true,
          caseNumber: true,
          title: true,
          stage: true,
          filingDate: true,
          isDecided: true,
          isAbandoned: true,
          isArchived: true,
        },

        orderBy: desc(cases.createdAt),
      });

      const purposeMap = new Map<string, number>();

      for (const item of caseData) {
        const rawStage = item.stage?.trim();
        const purpose = rawStage || "Other";

        purposeMap.set(purpose, (purposeMap.get(purpose) ?? 0) + 1);
      }

      const purposeOrder = [
        "Hearing",
        "Evidence",
        "Arguments",
        "Orders",
        "Admission",
        "Other",
      ];

      const purposeRows = purposeOrder
        .map((purpose) => ({
          purpose,
          count: purposeMap.get(purpose) ?? 0,
        }))
        .filter((row) => row.count > 0);

      const purposeTotal = caseData.length;

      const ageMap = new Map<string, number>();

      const ageOrder = [
        "0–30 days",
        "31–90 days",
        "91–180 days",
        "181–365 days",
        "1–2 years",
        "2+ years",
        "Unknown",
      ];

      for (const age of ageOrder) {
        ageMap.set(age, 0);
      }

      const today = new Date();

      for (const item of caseData) {
        // Missing filing date
        if (!item.filingDate) {
          ageMap.set("Unknown", (ageMap.get("Unknown") ?? 0) + 1);

          continue;
        }

        const filingDate = new Date(item.filingDate);

        // Invalid filing date
        if (Number.isNaN(filingDate.getTime())) {
          ageMap.set("Unknown", (ageMap.get("Unknown") ?? 0) + 1);

          continue;
        }

        // Calculate case age
        const diffInMs = today.getTime() - filingDate.getTime();

        const days = Math.floor(diffInMs / (1000 * 60 * 60 * 24));

        let age: string;

        if (days <= 30) {
          age = "0–30 days";
        } else if (days <= 90) {
          age = "31–90 days";
        } else if (days <= 180) {
          age = "91–180 days";
        } else if (days <= 365) {
          age = "181–365 days";
        } else if (days <= 730) {
          age = "1–2 years";
        } else {
          age = "2+ years";
        }

        ageMap.set(age, (ageMap.get(age) ?? 0) + 1);
      }

      const ageRows = ageOrder
        .map((age) => ({
          age,
          count: ageMap.get(age) ?? 0,
        }))
        .filter((row) => row.count > 0);

      return res.status(200).json({
        success: true,

        data: {
          purposeRows,
          purposeTotal,
          ageRows,
        },
      });
    } catch (error) {
      console.error("getCasesByPurposeAndAge error:", error);

      return next(CustomErrorHandler.serverError());
    }
  },
  async getCasesPerCourtType(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        return next(CustomErrorHandler.unAuthorized());
      }

      const tenantId = req.user.tenantId;

      if (!tenantId) {
        return next(CustomErrorHandler.badRequest("Tenant context is missing"));
      }

      const courtData = await db
        .select({
          courtType: courts.courtType,

          caseCount: sql<number>`
          count(distinct ${cases.id})
        `.as("case_count"),

          nextHearingDate: sql<string | null>`
          min(
            case
              when ${hearings.hearingDate} >= CURRENT_DATE
              then ${hearings.hearingDate}
            end
          )
        `.as("next_hearing_date"),
        })
        .from(courts)

        .leftJoin(cases, eq(cases.courtId, courts.id))

        .leftJoin(hearings, eq(hearings.caseId, cases.id))

        .where(and(eq(courts.tenantId, tenantId), eq(courts.isActive, true)))

        .groupBy(courts.courtType)

        .orderBy(
          asc(
            sql`
            min(
              case
                when ${hearings.hearingDate} >= CURRENT_DATE
                then ${hearings.hearingDate}
              end
            )
          `,
          ),
        );

      const data = courtData.map((item) => ({
        courtType: item.courtType,
        nextHearingDate: item.nextHearingDate ?? null,
        caseCount: Number(item.caseCount),
      }));

      return res.status(200).json({
        success: true,
        message: "Cases per court type fetched successfully",
        data,
      });
    } catch (error) {
      console.error("getCasesPerCourtType error:", error);

      return next(CustomErrorHandler.serverError());
    }
  },
  async getMonthlyCourtStats(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        return next(CustomErrorHandler.unAuthorized());
      }

      const tenantId = req.user.tenantId;
      if (!tenantId) {
        return next(CustomErrorHandler.badRequest("Tenant context is missing"));
      }

      const today = new Date();
      const startOfMonthStr = format(startOfMonth(today), "yyyy-MM-dd");
      const endOfMonthStr = format(endOfMonth(today), "yyyy-MM-dd");
      const monthLabel = format(today, "MMMM yyyy");

      // Date condition: registrationDate, filingDate or createdAt in current month
      const monthlyDateCondition = sql`(
        (${cases.registrationDate} is not null and ${cases.registrationDate} >= ${startOfMonthStr}::date and ${cases.registrationDate} <= ${endOfMonthStr}::date)
        or
        (${cases.registrationDate} is null and ${cases.filingDate} is not null and ${cases.filingDate} >= ${startOfMonthStr}::date and ${cases.filingDate} <= ${endOfMonthStr}::date)
        or
        (${cases.registrationDate} is null and ${cases.filingDate} is null and ${cases.createdAt}::date >= ${startOfMonthStr}::date and ${cases.createdAt}::date <= ${endOfMonthStr}::date)
      )`;

      const monthlyWhere = and(
        eq(cases.tenantId, tenantId),
        monthlyDateCondition,
      );

      // 1. Total cases registered this month
      const totalResult = await db
        .select({
          totalRegistered: sql<number>`count(distinct ${cases.id})`.as("total_registered"),
        })
        .from(cases)
        .where(monthlyWhere);

      const totalRegistered = Number(totalResult[0]?.totalRegistered ?? 0);

      // 2. Cases registered this month by individual Court
      const courtBreakdownRaw = await db
        .select({
          courtId: courts.id,
          courtName: sql<string>`COALESCE(${courts.name}, 'District & Sessions Court')`.as("court_name"),
          courtType: sql<string>`COALESCE(${courts.courtType}, 'district_court')`.as("court_type"),
          state: courts.state,
          registeredCount: sql<number>`count(distinct ${cases.id})`.as("registered_count"),
        })
        .from(cases)
        .leftJoin(courts, eq(cases.courtId, courts.id))
        .where(monthlyWhere)
        .groupBy(courts.id, courts.name, courts.courtType, courts.state)
        .orderBy(desc(sql`count(distinct ${cases.id})`));

      // 3. Cases registered this month by Court Type / Tier
      const courtTypeBreakdownRaw = await db
        .select({
          courtType: sql<string>`COALESCE(${courts.courtType}, 'district_court')`.as("court_type"),
          count: sql<number>`count(distinct ${cases.id})`.as("count"),
        })
        .from(cases)
        .leftJoin(courts, eq(cases.courtId, courts.id))
        .where(monthlyWhere)
        .groupBy(courts.courtType)
        .orderBy(desc(sql`count(distinct ${cases.id})`));

      // 4. Overall active cases across courts for comprehensive context
      const allActiveByCourtRaw = await db
        .select({
          courtType: sql<string>`COALESCE(${courts.courtType}, 'other')`.as("court_type"),
          count: sql<number>`count(distinct ${cases.id})`.as("count"),
        })
        .from(cases)
        .leftJoin(courts, eq(cases.courtId, courts.id))
        .where(eq(cases.tenantId, tenantId))
        .groupBy(courts.courtType)
        .orderBy(desc(sql`count(distinct ${cases.id})`));

      const courtBreakdown = courtBreakdownRaw.map((item) => ({
        courtId: item.courtId ?? null,
        courtName: item.courtName,
        courtType: item.courtType,
        state: item.state ?? null,
        count: Number(item.registeredCount),
        percentage:
          totalRegistered > 0
            ? Math.round((Number(item.registeredCount) / totalRegistered) * 100)
            : 0,
      }));

      const courtTypeBreakdown = courtTypeBreakdownRaw.map((item) => ({
        courtType: item.courtType,
        count: Number(item.count),
        percentage:
          totalRegistered > 0
            ? Math.round((Number(item.count) / totalRegistered) * 100)
            : 0,
      }));

      const allActiveCourtBreakdown = allActiveByCourtRaw.map((item) => ({
        courtType: item.courtType,
        count: Number(item.count),
      }));

      return res.status(200).json({
        success: true,
        message: "Monthly court statistics fetched successfully",
        data: {
          month: monthLabel,
          startDate: startOfMonthStr,
          endDate: endOfMonthStr,
          totalRegistered,
          courtBreakdown,
          courtTypeBreakdown,
          allActiveCourtBreakdown,
        },
      });
    } catch (error) {
      console.error("getMonthlyCourtStats error:", error);

      return next(CustomErrorHandler.serverError());
    }
  },

  // GET CASE REMARKS
  async getCaseRemarks(req: Request, res: Response, next: NextFunction) {
    try {
      const { caseId } = req.params;
      const notes = await db.query.caseNotes.findMany({
        where: eq(caseNotes.caseId, caseId),
        orderBy: [desc(caseNotes.createdAt)],
      });
      const formatted = await formatCaseRemarks(notes);

      if (formatted.length === 0) {
        const caseRecord = await db.query.cases.findFirst({
          where: eq(cases.id, caseId),
          columns: { remarks: true, createdAt: true },
        });
        if (caseRecord?.remarks && caseRecord.remarks.trim()) {
          formatted.push({
            id: `initial-${caseId}`,
            caseId,
            authorName: "Case Note",
            authorRole: "advocate",
            content: caseRecord.remarks.trim(),
            note: caseRecord.remarks.trim(),
            isPrivate: false,
            createdAt: caseRecord.createdAt ? caseRecord.createdAt.toISOString() : new Date().toISOString(),
          });
        }
      }

      return res.status(200).json(
        ResponseHandler(200, "Case remarks fetched successfully", formatted)
      );
    } catch (error) {
      console.error("getCaseRemarks error:", error);
      return next(CustomErrorHandler.serverError());
    }
  },

  // ADD CASE REMARK (ADVOGATE / STAFF)
  async addCaseRemark(req: Request, res: Response, next: NextFunction) {
    try {
      const { caseId } = req.params;
      const { content, isPrivate } = req.body;
      const userId = req.user?.userId;

      if (!content || !content.trim()) {
        return next(CustomErrorHandler.badRequest("Remark content is required"));
      }

      const caseExists = await db.query.cases.findFirst({
        where: eq(cases.id, caseId),
      });

      if (!caseExists) {
        return next(CustomErrorHandler.notFound("Case not found"));
      }

      const [newNote] = await db
        .insert(caseNotes)
        .values({
          caseId,
          createdBy: userId,
          note: content.trim(),
          isPrivate: Boolean(isPrivate),
        })
        .returning();

      const [formattedRemark] = await formatCaseRemarks([newNote]);

      // Resolve author name
      let authorDisplayName = "Your legal counsel";
      if (userId) {
        const authorUser = await db.query.user.findFirst({
          where: eq(user.id, userId),
        });
        if (authorUser?.name) {
          authorDisplayName = authorUser.name;
        }
      }

      const caseLabel = caseExists.caseNumber ? `#${caseExists.caseNumber}` : caseExists.title;
      const isNotePrivate = Boolean(isPrivate);

      // 1. Notify Clients on this case if note is not marked private
      if (!isNotePrivate) {
        try {
          const linkedClients = await db.query.caseClients.findMany({
            where: eq(caseClients.caseId, caseId),
          });

          for (const cc of linkedClients) {
            if (cc.clientId) {
              createClientNotification({
                tenantId: caseExists.tenantId || null,
                officeId: caseExists.officeId || null,
                caseId: caseExists.id,
                clientId: cc.clientId,
                title: `New Message on Case ${caseLabel}`,
                message: `${authorDisplayName}: "${content.trim().slice(0, 120)}${content.trim().length > 120 ? "..." : ""}"`,
                link: `/cases/${caseExists.id}?tab=remarks`,
                actionUrl: `/cases/${caseExists.id}?tab=remarks`,
                payload: {
                  caseId: caseExists.id,
                  type: "case_remark",
                  tab: "remarks",
                  remarkId: newNote.id,
                  link: `/cases/${caseExists.id}?tab=remarks`,
                  actionUrl: `/cases/${caseExists.id}?tab=remarks`,
                  actionLabel: "View Case Remark",
                },
              }).catch((err) =>
                console.error("Error creating client notification for advocate remark:", err)
              );
            }
          }
        } catch (clientNotifErr) {
          console.error("Error dispatching client notifications for remark:", clientNotifErr);
        }
      }

      // 2. Notify Advocates / Law Office at the office level (excluding author)
      if (caseExists.tenantId) {
        createNotification({
          tenantId: caseExists.tenantId,
          officeId: caseExists.officeId || null,
          excludeUserId: userId || null,
          title: `${isNotePrivate ? "Internal Note" : "New Remark"} on Case ${caseLabel}`,
          body: `${authorDisplayName}: "${content.trim().slice(0, 120)}${content.trim().length > 120 ? "..." : ""}"`,
          type: "case",
        }).catch((err) =>
          console.error("Error creating office notification for advocate remark:", err)
        );
      }

      return res.status(201).json(
        ResponseHandler(201, "Case remark posted successfully", {
          remark: formattedRemark,
          data: formattedRemark,
        })
      );
    } catch (error) {
      console.error("addCaseRemark error:", error);
      return next(CustomErrorHandler.serverError());
    }
  },

  async getNextFileNumber(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        return next(CustomErrorHandler.unAuthorized());
      }

      const tenantId = req.user.tenantId;
      const officeId = req.officeId;

      if (!tenantId || !officeId) {
        return next(
          new CustomErrorHandler(400, "Tenant or office context is missing")
        );
      }

      // Query only cases belonging to the specific tenant and office
      // Strictly isolated per organization and branch office
      const existingCases = await db
        .select({
          fileNumber: cases.fileNumber,
          createdAt: cases.createdAt,
        })
        .from(cases)
        .where(
          and(
            eq(cases.tenantId, tenantId),
            eq(cases.officeId, officeId),
            isNull(cases.deletedAt),
            sql`${cases.fileNumber} IS NOT NULL AND ${cases.fileNumber} != ''`
          )
        )
        .orderBy(desc(cases.createdAt))
        .limit(200);

      const currentYear = new Date().getFullYear();
      let maxNumber = 0;

      for (const c of existingCases) {
        if (!c.fileNumber) continue;
        // Match numbers in patterns like CF-2026/02, 2026/02, CF/02, or plain 2
        const matches = c.fileNumber.match(/\d+/g);
        if (matches && matches.length > 0) {
          let candidateNum: number | null = null;
          if (matches.length === 1) {
            candidateNum = parseInt(matches[0], 10);
          } else {
            // For example "CF-2026/05", matches are ["2026", "05"]
            const lastPart = matches[matches.length - 1];
            candidateNum = parseInt(lastPart, 10);
          }
          if (candidateNum !== null && !isNaN(candidateNum) && candidateNum > maxNumber) {
            maxNumber = candidateNum;
          }
        }
      }

      // If no valid serial number was found from existing non-empty file numbers,
      // fallback to total cases count in this office
      if (maxNumber === 0) {
        const [totalResult] = await db
          .select({ total: count() })
          .from(cases)
          .where(
            and(
              eq(cases.tenantId, tenantId),
              eq(cases.officeId, officeId),
              isNull(cases.deletedAt)
            )
          );
        maxNumber = Number(totalResult?.total || 0);
      }

      const nextNumber = maxNumber + 1;
      const formattedSeq = String(nextNumber).padStart(2, "0");
      const suggestedFileNumber = `CF-${currentYear}/${formattedSeq}`;

      return res.status(200).json(
        ResponseHandler(200, "Next file number retrieved successfully", {
          nextNumber,
          suggestedFileNumber,
        })
      );
    } catch (error) {
      console.error("getNextFileNumber error:", error);
      return next(CustomErrorHandler.serverError());
    }
  },
};

export default caseController;
