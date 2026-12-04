import { formatAmount } from '../common/money';
import { ProgramRow, ReservationRow } from './capacity.repository';

export interface CapacityView {
  programId: string;
  currency: string;
  creditLimit: string;
  reserved: string;
  /** Capacity open for new reservations; never negative. */
  available: string;
  /** True when treasury lowered the limit below what is already reserved. */
  overCommitted: boolean;
  limitAsOf: string;
  reconciledAsOf: string | null;
  updatedAt: string;
}

export interface ReservationView {
  id: string;
  programId: string;
  invoiceId: string;
  invoiceAmount: string;
  invoiceCurrency: string;
  /** Capacity consumed, in the program's currency. */
  reservedAmount: string;
  programCurrency: string;
  fxPair: string | null;
  fxRate: string | null;
  status: ReservationRow['status'];
  source: ReservationRow['source'];
  releaseReason: ReservationRow['release_reason'];
  createdAt: string;
  releasedAt: string | null;
}

export function toCapacityView(program: ProgramRow): CapacityView {
  const limit = BigInt(program.credit_limit);
  const reserved = BigInt(program.reserved_amount);
  const headroom = limit - reserved;
  return {
    programId: program.id,
    currency: program.currency,
    creditLimit: formatAmount(limit, program.currency),
    reserved: formatAmount(reserved, program.currency),
    available: formatAmount(headroom > 0n ? headroom : 0n, program.currency),
    overCommitted: headroom < 0n,
    limitAsOf: program.limit_as_of.toISOString(),
    reconciledAsOf: program.reconciled_as_of?.toISOString() ?? null,
    updatedAt: program.updated_at.toISOString(),
  };
}

export function toReservationView(row: ReservationRow, programCurrency: string): ReservationView {
  return {
    id: row.id,
    programId: row.program_id,
    invoiceId: row.invoice_id,
    invoiceAmount: formatAmount(BigInt(row.invoice_amount), row.invoice_currency),
    invoiceCurrency: row.invoice_currency,
    reservedAmount: formatAmount(BigInt(row.reserved_amount), programCurrency),
    programCurrency,
    fxPair: row.fx_pair,
    fxRate: row.fx_rate,
    status: row.status,
    source: row.source,
    releaseReason: row.release_reason,
    createdAt: row.created_at.toISOString(),
    releasedAt: row.released_at?.toISOString() ?? null,
  };
}
