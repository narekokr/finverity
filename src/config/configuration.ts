export interface AppConfig {
  port: number;
  databaseUrl: string;
  jwt: { secret: string; issuer: string; audience: string };
  kafka: {
    enabled: boolean;
    brokers: string[];
    clientId: string;
    groupId: string;
    treasuryTopic: string;
    treasuryDlqTopic: string;
    createTopics: boolean;
  };
}

function required(env: Record<string, unknown>, key: string): string {
  const value = env[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`Missing required environment variable ${key}`);
  }
  return value.trim();
}

function optional(env: Record<string, unknown>, key: string, fallback: string): string {
  const value = env[key];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback;
}

function bool(env: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = optional(env, key, String(fallback)).toLowerCase();
  if (value !== 'true' && value !== 'false') {
    throw new Error(`${key} must be "true" or "false"`);
  }
  return value === 'true';
}

/**
 * Validates the environment once at boot so a misconfigured instance fails
 * fast instead of failing on the first request.
 */
export function loadConfig(env: Record<string, unknown>): AppConfig {
  const port = Number(optional(env, 'PORT', '3000'));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be a valid TCP port');
  }

  const secret = required(env, 'JWT_SECRET');
  if (secret.length < 32) {
    throw new Error('JWT_SECRET must be at least 32 characters');
  }

  const kafkaEnabled = bool(env, 'KAFKA_ENABLED', true);

  return {
    port,
    databaseUrl: required(env, 'DATABASE_URL'),
    jwt: {
      secret,
      issuer: optional(env, 'JWT_ISSUER', 'capacity-service-local'),
      audience: optional(env, 'JWT_AUDIENCE', 'capacity-service'),
    },
    kafka: {
      enabled: kafkaEnabled,
      brokers: (kafkaEnabled ? required(env, 'KAFKA_BROKERS') : optional(env, 'KAFKA_BROKERS', ''))
        .split(',')
        .map((b) => b.trim())
        .filter(Boolean),
      clientId: optional(env, 'KAFKA_CLIENT_ID', 'capacity-service'),
      groupId: optional(env, 'KAFKA_GROUP_ID', 'capacity-service'),
      treasuryTopic: optional(env, 'KAFKA_TREASURY_TOPIC', 'treasury.capacity-events'),
      treasuryDlqTopic: optional(env, 'KAFKA_TREASURY_DLQ_TOPIC', 'treasury.capacity-events.dlq'),
      createTopics: bool(env, 'KAFKA_CREATE_TOPICS', false),
    },
  };
}

export const APP_CONFIG = Symbol('APP_CONFIG');
