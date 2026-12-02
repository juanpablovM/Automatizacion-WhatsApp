import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import pg from 'pg';

const migrations = new URL('../../infra/postgres/migrations/', import.meta.url);
const productionDatabases = ['crm_whatsapp', 'crm_whatsapp_app', 'evolution_api'];
const historicalEndpoints = new Set([60, 63]);

// Keep migration-boundary assertions separate from the fully migrated CI database.
export async function withMigrationSnapshot(connection, through, verify) {
  if (!historicalEndpoints.has(through)) {
    throw new Error(`Unsupported lifecycle migration snapshot: ${through}`);
  }
  const files = (await fs.readdir(migrations))
    .filter((file) => /^\d{3}_.+\.sql$/.test(file) && Number(file.slice(0, 3)) <= through)
    .sort();
  if (Number(files.at(-1)?.slice(0, 3)) !== through) {
    throw new Error(`Missing lifecycle snapshot endpoint: ${through}`);
  }

  const database = `crm_test_m${through}_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client(connection);
  let created = false;
  try {
    await admin.connect();
    const { rows: [target] } = await admin.query(
      `SELECT current_database() AS database,
              EXISTS (SELECT 1 FROM pg_database WHERE datname = ANY($1::text[])) AS production`,
      [productionDatabases],
    );
    if (target.production || target.database !== connection.database) {
      throw new Error('Refusing to create a lifecycle snapshot outside the disposable test server');
    }
    await admin.query(`CREATE DATABASE "${database}" TEMPLATE template0`);
    created = true;
    const snapshot = new pg.Client({ ...connection, database });
    try {
      await snapshot.connect();
      for (const file of files) {
        await snapshot.query(await fs.readFile(new URL(file, migrations), 'utf8'));
      }
      return await verify(snapshot);
    } finally {
      await snapshot.end();
    }
  } finally {
    try {
      if (created) await admin.query(`DROP DATABASE "${database}"`);
    } finally {
      await admin.end();
    }
  }
}
