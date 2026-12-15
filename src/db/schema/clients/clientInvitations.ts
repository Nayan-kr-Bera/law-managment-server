import {
  pgTable,
  uuid,
  varchar,
  text,
  timestamp,
  index,
} from "drizzle-orm/pg-core";
import { relations } from "drizzle-orm";

import clients from "./clients.js";
import tenants from "../tenants.js";
import offices from "../offices.js";
import users from "../users.js";

/**
 * client_invitations — staging table for firm-to-client consent requests.
 *
 * When a law firm adds a client, a pending invitation is created here with a
 * 48-hour expiry and a SHA-256 hashed one-time token. No `client_profiles` row
 * is created until the client explicitly approves consent via the emailed link.
 */
const clientInvitations = pgTable(
  "client_invitations",
  {
    id: uuid("id").defaultRandom().primaryKey(),

    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),

    officeId: uuid("office_id").references(() => offices.id, {
      onDelete: "set null",
    }),

    invitedBy: uuid("invited_by").references(() => users.id, {
      onDelete: "set null",
    }),

    email: varchar("email", { length: 255 }).notNull(),

    firstName: varchar("first_name", { length: 255 }).notNull(),

    lastName: varchar("last_name", { length: 255 }),

    phone: varchar("phone", { length: 20 }),

    address: varchar("address", { length: 500 }),

    city: varchar("city", { length: 100 }),

    state: varchar("state", { length: 100 }),

    country: varchar("country", { length: 100 }),

    companyName: varchar("company_name", { length: 255 }),

    notes: text("notes"),

    /** Optional bcrypt hash if advocate provided a custom password (never plaintext) */
    passwordHash: varchar("password_hash", { length: 255 }),

    /** SHA-256 hash of the raw 64-char hex consent token */
    tokenHash: varchar("token_hash", { length: 128 }).notNull().unique(),

    /** pending | accepted | declined | cancelled | expired */
    status: varchar("status", { length: 30 }).notNull().default("pending"),

    expiresAt: timestamp("expires_at").notNull(),

    respondedAt: timestamp("responded_at"),

    acceptedClientId: uuid("accepted_client_id").references(() => clients.id, {
      onDelete: "set null",
    }),

    createdAt: timestamp("created_at").defaultNow().notNull(),

    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    tenantStatusIdx: index("idx_client_invitations_tenant_status").on(
      t.tenantId,
      t.status,
    ),
    tenantEmailIdx: index("idx_client_invitations_tenant_email").on(
      t.tenantId,
      t.email,
    ),
  }),
);

export default clientInvitations;

export const clientInvitationRelations = relations(
  clientInvitations,
  ({ one }) => ({
    tenant: one(tenants, {
      fields: [clientInvitations.tenantId],
      references: [tenants.id],
    }),
    office: one(offices, {
      fields: [clientInvitations.officeId],
      references: [offices.id],
    }),
    invitedByUser: one(users, {
      fields: [clientInvitations.invitedBy],
      references: [users.id],
    }),
    acceptedClient: one(clients, {
      fields: [clientInvitations.acceptedClientId],
      references: [clients.id],
    }),
  }),
);
