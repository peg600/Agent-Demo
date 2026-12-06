import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is required.');
const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 3000 });
try {
  await migrate(drizzle(pool), {
    migrationsFolder: fileURLToPath(new URL('./drizzle/', import.meta.url)),
  });
} catch {
  console.error('Business migration failed. Check database availability, credentials and schema.');
  process.exitCode = 1;
} finally {
  await pool.end();
}
