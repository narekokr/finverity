import { Client } from 'pg';
import { ADMIN_DATABASE_URL, TEST_DATABASE } from './test-env';

/** Recreates an empty test database so every run starts from the migrations. */
export default async function globalSetup(): Promise<void> {
  const admin = new Client({ connectionString: ADMIN_DATABASE_URL });
  try {
    await admin.connect();
  } catch (err) {
    throw new Error(
      `Integration tests need Postgres. Start it with "docker compose up -d postgres". (${(err as Error).message})`,
    );
  }
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DATABASE} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${TEST_DATABASE}`);
  await admin.end();
}
