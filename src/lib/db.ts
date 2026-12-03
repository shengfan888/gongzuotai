import { readFile, readdir, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Database, Sql } from './contracts';
import { appMode, dataDir } from './config';

declare global { var shengfanDatabase: Promise<Database> | undefined; }

export async function migrate(db: Database) {
  const exists=(await db.query("SELECT to_regclass('public.schema_migrations') AS name")).rows[0];
  if(!exists?.name)await db.query('CREATE TABLE schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())');
  for (const name of (await readdir(resolve('migrations'))).filter(n => n.endsWith('.sql')).sort()) {
    if ((await db.query('SELECT name FROM schema_migrations WHERE name=$1', [name])).rows.length) continue;
    await db.transaction(async tx => {
      await tx.query(await readFile(resolve('migrations', name), 'utf8'));
      await tx.query('INSERT INTO schema_migrations(name) VALUES($1)', [name]);
    });
  }
}

export async function createDatabase(options: { memory?: boolean; seed?: boolean; migrate?: boolean } = {}): Promise<Database> {
  let db: Database;
  if (process.env.DATABASE_URL && !options.memory) {
    const pg = await import('pg');
    pg.types.setTypeParser(20, value => Number(value));
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 8 });
    db = {
      query: async (sql, params) => ({ rows: (await pool.query(sql, params)).rows }),
      transaction: async fn => {
        const client = await pool.connect();
        try { await client.query('BEGIN'); const result = await fn({ query: async (sql, params) => ({ rows: (await client.query(sql,params)).rows }) }); await client.query('COMMIT'); return result; }
        catch (error) { await client.query('ROLLBACK'); throw error; }
        finally { client.release(); }
      },
      close: () => pool.end(),
    };
  } else {
    if (appMode() === 'live' && !options.memory) throw new Error('Live mode requires a configured PostgreSQL DATABASE_URL.');
    const { PGlite } = await import('@electric-sql/pglite');
    await mkdir(dataDir(), { recursive: true });
    const connection = new PGlite(options.memory ? 'memory://' : resolve(dataDir(), 'postgres'));
    await connection.waitReady;
    const normalize = (result: any) => ({ rows: (result.rows || []).map((row: any) => Object.fromEntries(Object.entries(row).map(([k,v]) => [k,typeof v === 'bigint' ? Number(v) : v]))) });
    const adapter = (client: any): Sql => ({ query: async (sql, params) => {
      if (!params && sql.includes(';')) { const values = await client.exec(sql); return normalize(values.at(-1) || {rows:[]}); }
      return normalize(await client.query(sql, params));
    } });
    db = { ...adapter(connection), transaction: fn => connection.transaction(tx => fn(adapter(tx))), close: () => connection.close() };
  }
  if (options.migrate !== false && process.env.MIGRATIONS_MODE !== 'external') await migrate(db);
  return db;
}

export function getDatabase(): Promise<Database> {
  if (!globalThis.shengfanDatabase) {
    globalThis.shengfanDatabase = (async () => {
      const db = await createDatabase();
      const { seedResourceCategories } = await import('./resources'); await seedResourceCategories(db);
      if (appMode() === 'demo') {
        const { seedDemo,seedDemoReviewer } = await import('./seed'); await seedDemo(db); await seedDemoReviewer(db);
        const { seedResources } = await import('./resources'); await seedResources(db);
        const { seedParticipation } = await import('./participation'); await seedParticipation(db);
      }
      const { seedReportTemplates } = await import('./reports'); await seedReportTemplates(db);
      return db;
    })().catch(error => { globalThis.shengfanDatabase = undefined; throw error; });
  }
  return globalThis.shengfanDatabase;
}
