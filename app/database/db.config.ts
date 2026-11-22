import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

const connectionString = process.env.DATABASE_URL;

const client = postgres(connectionString, {
  max: 20,
  idle_timeout: 20,
  connect_timeout: 5,
  max_lifetime: 60 * 30,
});
const db = drizzle({ client });

export async function closeDb() {
  await client.end();
}

export async function pingDb() {
  const rows = await client`select 1 as ping`;
  return rows.length > 0;
}

export default db;
