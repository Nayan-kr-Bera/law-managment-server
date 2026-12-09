import { sql } from "drizzle-orm";
import db from "./index.js";

export async function ensureAuthSchema(): Promise<void> {
  try {
    await db.execute(
      sql.raw("ALTER TABLE users ALTER COLUMN password DROP NOT NULL")
    );
    await db.execute(
      sql.raw(
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS google_id varchar(255) UNIQUE"
      )
    );
    await db.execute(
      sql.raw(
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS auth_provider varchar(30) NOT NULL DEFAULT 'local'"
      )
    );
    await db.execute(
      sql.raw(`
        CREATE TABLE IF NOT EXISTS client_email_otp (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
          otp varchar(10) NOT NULL,
          generated_at varchar NOT NULL,
          expires_at varchar NOT NULL,
          created_at timestamp NOT NULL DEFAULT now()
        )
      `)
    );
  } catch (err) {
    console.warn("[ensureAuthSchema] Non-fatal schema check warning:", err);
  }
}
