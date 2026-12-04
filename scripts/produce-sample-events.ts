/**
 * Publishes sample treasury events to Kafka for local runs, playing the part
 * of the external treasury system.
 *
 *   npm run produce:sample              # limits + FX rates
 *   npm run produce:sample -- reconcile # a reconciliation snapshot for PROG-USD-1
 *   npm run produce:sample -- poison    # a malformed message (ends up on the DLQ)
 */
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import { Kafka, logLevel } from 'kafkajs';
import { loadConfig } from '../src/config/configuration';

config();

const { kafka: kafkaConfig } = loadConfig(process.env);

const envelope = (type: string, payload: Record<string, unknown>) => ({
  eventId: randomUUID(),
  type,
  occurredAt: new Date().toISOString(),
  payload,
});

type Keyed = { key: string; value: unknown };

const scenarios: Record<string, () => Keyed[]> = {
  seed: () => [
    {
      key: 'PROG-USD-1',
      value: envelope('PROGRAM_CAPACITY_UPDATED', {
        programId: 'PROG-USD-1',
        currency: 'USD',
        creditLimit: '10000000.00',
      }),
    },
    {
      key: 'PROG-EUR-1',
      value: envelope('PROGRAM_CAPACITY_UPDATED', {
        programId: 'PROG-EUR-1',
        currency: 'EUR',
        creditLimit: '2500000.00',
      }),
    },
    {
      key: 'EUR/USD',
      value: envelope('FX_RATE_UPDATED', { baseCurrency: 'EUR', quoteCurrency: 'USD', rate: '1.0850' }),
    },
    {
      key: 'GBP/USD',
      value: envelope('FX_RATE_UPDATED', { baseCurrency: 'GBP', quoteCurrency: 'USD', rate: '1.2700' }),
    },
    {
      key: 'USD/JPY',
      value: envelope('FX_RATE_UPDATED', { baseCurrency: 'USD', quoteCurrency: 'JPY', rate: '151.25' }),
    },
  ],
  reconcile: () => [
    {
      key: 'PROG-USD-1',
      value: envelope('PROGRAM_RECONCILIATION', {
        programId: 'PROG-USD-1',
        currency: 'USD',
        creditLimit: '12000000.00',
        asOf: new Date().toISOString(),
        reservations: [
          { invoiceId: 'INV-TREASURY-1', amount: '250000.00' },
          { invoiceId: 'INV-TREASURY-2', amount: '108500.00', invoiceCurrency: 'EUR', invoiceAmount: '100000.00' },
        ],
      }),
    },
  ],
  poison: () => [
    {
      key: 'PROG-USD-1',
      value: envelope('PROGRAM_CAPACITY_UPDATED', { programId: 'PROG-USD-1', currency: 'USD', creditLimit: -5 }),
    },
  ],
};

async function main(): Promise<void> {
  const name = process.argv[2] ?? 'seed';
  const scenario = scenarios[name];
  if (!scenario) {
    throw new Error(`Unknown scenario "${name}". Choose one of: ${Object.keys(scenarios).join(', ')}`);
  }

  const kafka = new Kafka({ clientId: 'sample-treasury', brokers: kafkaConfig.brokers, logLevel: logLevel.ERROR });
  const admin = kafka.admin();
  await admin.connect();
  if (!(await admin.listTopics()).includes(kafkaConfig.treasuryTopic)) {
    await admin.createTopics({ topics: [{ topic: kafkaConfig.treasuryTopic }] });
  }
  await admin.disconnect();

  const producer = kafka.producer();
  await producer.connect();
  const messages = scenario();
  await producer.send({
    topic: kafkaConfig.treasuryTopic,
    messages: messages.map((m) => ({ key: m.key, value: JSON.stringify(m.value) })),
  });
  await producer.disconnect();
  process.stdout.write(`Published ${messages.length} "${name}" event(s) to ${kafkaConfig.treasuryTopic}\n`);
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : err}\n`);
  process.exit(1);
});
