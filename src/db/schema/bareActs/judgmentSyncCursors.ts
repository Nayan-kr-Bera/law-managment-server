import { boolean, integer, pgTable, timestamp, varchar } from "drizzle-orm/pg-core";

export const judgmentSyncCursors = pgTable("judgment_sync_cursors", {
  courtKey: varchar("court_key", { length: 100 }).primaryKey(),
  courtLabel: varchar("court_label", { length: 255 }).notNull(),
  totalRows: integer("total_rows").default(0).notNull(),
  scannedFromEnd: integer("scanned_from_end").default(0).notNull(),
  scannedFromStart: integer("scanned_from_start").default(0).notNull(),
  importedCount: integer("imported_count").default(0).notNull(),
  fullySynced: boolean("fully_synced").default(false).notNull(),
  lastSyncedAt: timestamp("last_synced_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export default judgmentSyncCursors;
