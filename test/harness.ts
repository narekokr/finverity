import './test-env';
import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { DatabaseService } from '../src/database/database.service';
import { TreasuryEventProcessor } from '../src/treasury/treasury-event.processor';
import { TreasuryEvent, parseTreasuryEvent } from '../src/treasury/treasury-events';

export interface Harness {
  app: INestApplication;
  db: DatabaseService;
  processor: TreasuryEventProcessor;
  /** Runs a raw treasury message through the same parse + process path the Kafka consumer uses. */
  treasury(type: string, payload: Record<string, unknown>, overrides?: Record<string, unknown>): ReturnType<TreasuryEventProcessor['process']>;
  token(scopes?: string[], overrides?: { secret?: string; expiresIn?: string | number }): string;
  reset(): Promise<void>;
  close(): Promise<void>;
}

export async function createHarness(): Promise<Harness> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication();
  configureApp(app);
  await app.init();

  const db = app.get(DatabaseService);
  const processor = app.get(TreasuryEventProcessor);
  const jwt = new JwtService();

  return {
    app,
    db,
    processor,
    treasury(type, payload, overrides = {}) {
      const raw = JSON.stringify({
        eventId: randomUUID(),
        type,
        occurredAt: new Date().toISOString(),
        payload,
        ...overrides,
      });
      return processor.process(parseTreasuryEvent(raw) as TreasuryEvent);
    },
    token(scopes = ['capacity:read', 'capacity:write'], overrides = {}) {
      return jwt.sign(
        { scope: scopes.join(' ') },
        {
          secret: overrides.secret ?? process.env.JWT_SECRET,
          algorithm: 'HS256',
          subject: 'test-client',
          issuer: process.env.JWT_ISSUER,
          audience: process.env.JWT_AUDIENCE,
          expiresIn: overrides.expiresIn ?? '5m',
        },
      );
    },
    async reset() {
      await db.query('TRUNCATE reservations, programs, fx_rates, processed_events');
    },
    close: () => app.close(),
  };
}
