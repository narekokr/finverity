import { IDENTIFIER_PATTERN } from '../common/identifier.pipe';
import { MoneyError, isSupportedCurrency, parseAmount, parseRate } from '../common/money';
import { SnapshotReservation } from '../capacity/capacity.repository';

/**
 * Contract for messages on the treasury topic. Every message is a JSON envelope:
 *
 *   { "eventId": "...", "type": "...", "occurredAt": "<ISO-8601>", "payload": { ... } }
 *
 * Amounts are decimal strings in major units. Messages for a program must be
 * keyed by programId so Kafka preserves their order.
 */
export type TreasuryEvent = CapacityUpdatedEvent | ReconciliationEvent | FxRateUpdatedEvent;

interface EventBase {
  eventId: string;
  occurredAt: Date;
}

/** The program's credit limit was set or changed. Creates the program if unknown. */
export interface CapacityUpdatedEvent extends EventBase {
  type: 'PROGRAM_CAPACITY_UPDATED';
  programId: string;
  currency: string;
  creditLimit: bigint;
}

/** Full snapshot of a program: its limit and every reservation active as of `asOf`. */
export interface ReconciliationEvent extends EventBase {
  type: 'PROGRAM_RECONCILIATION';
  programId: string;
  currency: string;
  creditLimit: bigint;
  asOf: Date;
  reservations: SnapshotReservation[];
}

/** 1 unit of baseCurrency costs `rate` units of quoteCurrency. */
export interface FxRateUpdatedEvent extends EventBase {
  type: 'FX_RATE_UPDATED';
  baseCurrency: string;
  quoteCurrency: string;
  rate: string;
}

/**
 * A message that can never be processed however often it is retried
 * (malformed, or contradicting state we hold). It is routed to the DLQ.
 */
export class RejectedEventError extends Error {}

type Json = Record<string, unknown>;

function object(value: unknown, what: string): Json {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RejectedEventError(`${what} must be an object`);
  }
  return value as Json;
}

function string(source: Json, key: string): string {
  const value = source[key];
  if (typeof value !== 'string' || value === '') {
    throw new RejectedEventError(`"${key}" must be a non-empty string`);
  }
  return value;
}

function identifier(source: Json, key: string): string {
  const value = string(source, key);
  if (!IDENTIFIER_PATTERN.test(value)) {
    throw new RejectedEventError(`"${key}" is not a valid identifier`);
  }
  return value;
}

function timestamp(source: Json, key: string): Date {
  const date = new Date(string(source, key));
  if (Number.isNaN(date.getTime())) {
    throw new RejectedEventError(`"${key}" must be an ISO-8601 timestamp`);
  }
  return date;
}

function currency(source: Json, key: string): string {
  const value = string(source, key);
  if (!isSupportedCurrency(value)) {
    throw new RejectedEventError(`"${key}" is not a supported ISO 4217 currency`);
  }
  return value;
}

function amount(source: Json, key: string, ccy: string): bigint {
  try {
    return parseAmount(string(source, key), ccy);
  } catch (err) {
    if (err instanceof MoneyError) throw new RejectedEventError(`"${key}": ${err.message}`);
    throw err;
  }
}

function positiveAmount(source: Json, key: string, ccy: string): bigint {
  const value = amount(source, key, ccy);
  if (value <= 0n) throw new RejectedEventError(`"${key}" must be greater than zero`);
  return value;
}

/**
 * Parses and validates a raw Kafka message value.
 * Returns null for event types this service does not know, so treasury can
 * add new types to the topic without breaking the consumer.
 */
export function parseTreasuryEvent(raw: Buffer | string | null): TreasuryEvent | null {
  if (raw === null || raw.length === 0) {
    throw new RejectedEventError('Message has no value');
  }
  let json: unknown;
  try {
    json = JSON.parse(raw.toString());
  } catch {
    throw new RejectedEventError('Message is not valid JSON');
  }

  const envelope = object(json, 'Message');
  const type = string(envelope, 'type');
  const base: EventBase = {
    eventId: string(envelope, 'eventId'),
    occurredAt: timestamp(envelope, 'occurredAt'),
  };
  if (base.eventId.length > 128) {
    throw new RejectedEventError('"eventId" must be at most 128 characters');
  }

  switch (type) {
    case 'PROGRAM_CAPACITY_UPDATED': {
      const payload = object(envelope.payload, 'payload');
      const ccy = currency(payload, 'currency');
      return {
        ...base,
        type,
        programId: identifier(payload, 'programId'),
        currency: ccy,
        creditLimit: amount(payload, 'creditLimit', ccy),
      };
    }

    case 'PROGRAM_RECONCILIATION': {
      const payload = object(envelope.payload, 'payload');
      const ccy = currency(payload, 'currency');
      if (!Array.isArray(payload.reservations)) {
        throw new RejectedEventError('"reservations" must be an array');
      }
      const seen = new Set<string>();
      const reservations = payload.reservations.map((item, index): SnapshotReservation => {
        const entry = object(item, `reservations[${index}]`);
        const invoiceId = identifier(entry, 'invoiceId');
        if (seen.has(invoiceId)) {
          throw new RejectedEventError(`Invoice ${invoiceId} appears more than once in the snapshot`);
        }
        seen.add(invoiceId);

        // `amount` is the capacity consumed in the program's currency. The
        // original invoice amount/currency are optional detail.
        const reservedAmount = positiveAmount(entry, 'amount', ccy);
        const hasInvoiceDetail = entry.invoiceCurrency !== undefined || entry.invoiceAmount !== undefined;
        const invoiceCurrency = hasInvoiceDetail ? currency(entry, 'invoiceCurrency') : ccy;
        const invoiceAmount = hasInvoiceDetail
          ? positiveAmount(entry, 'invoiceAmount', invoiceCurrency)
          : reservedAmount;
        return { invoiceId, invoiceCurrency, invoiceAmount, reservedAmount };
      });
      return {
        ...base,
        type,
        programId: identifier(payload, 'programId'),
        currency: ccy,
        creditLimit: amount(payload, 'creditLimit', ccy),
        asOf: timestamp(payload, 'asOf'),
        reservations,
      };
    }

    case 'FX_RATE_UPDATED': {
      const payload = object(envelope.payload, 'payload');
      const baseCurrency = currency(payload, 'baseCurrency');
      const quoteCurrency = currency(payload, 'quoteCurrency');
      if (baseCurrency === quoteCurrency) {
        throw new RejectedEventError('baseCurrency and quoteCurrency must differ');
      }
      const rate = string(payload, 'rate');
      try {
        parseRate(rate);
      } catch (err) {
        if (err instanceof MoneyError) throw new RejectedEventError(`"rate": ${err.message}`);
        throw err;
      }
      return { ...base, type, baseCurrency, quoteCurrency, rate };
    }

    default:
      return null;
  }
}
