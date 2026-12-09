import { pgTable, uuid, varchar, timestamp } from "drizzle-orm/pg-core";
import { relations } from "drizzle-orm";
import clients from "./clients.js";

const clientEmailOtp = pgTable("client_email_otp", {
  id: uuid("id").defaultRandom().primaryKey(),
  clientId: uuid("client_id")
    .references(() => clients.id, { onDelete: "cascade" })
    .notNull(),
  otp: varchar("otp", { length: 10 }).notNull(),
  generatedAt: varchar("generated_at").notNull(),
  expiresAt: varchar("expires_at").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const clientEmailOtpRelations = relations(clientEmailOtp, ({ one }) => ({
  client: one(clients, {
    fields: [clientEmailOtp.clientId],
    references: [clients.id],
  }),
}));

export default clientEmailOtp;
