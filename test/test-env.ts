/** Environment for integration tests; runs before any application module is loaded. */
export const TEST_DATABASE = 'capacity_test';
export const ADMIN_DATABASE_URL =
  process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://capacity:capacity@localhost:5433/postgres';

process.env.DATABASE_URL = ADMIN_DATABASE_URL.replace(/\/[^/]+$/, `/${TEST_DATABASE}`);
process.env.JWT_SECRET = 'integration-test-secret-0123456789abcdef';
process.env.JWT_ISSUER = 'capacity-service-test';
process.env.JWT_AUDIENCE = 'capacity-service';
process.env.KAFKA_ENABLED = 'false';
