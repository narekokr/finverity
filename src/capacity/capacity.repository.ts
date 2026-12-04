import { Injectable } from '@nestjs/common';
import { Queryable } from '../database/database.service';

export type ReservationStatus = 'ACTIVE' | 'RELEASED';
export type ReservationSource = 'API' | 'TREASURY';
export type ReleaseReason = 'REPAID' | 'RECONCILIATION';

/** Row shapes as returned by pg: BIGINT/NUMERIC arrive as strings, TIMESTAMPTZ as Date. */
export interface ProgramRow {
  id: string;
  currency: string;
  credit_limit: string;
  reserved_amount: string;
  limit_as_of: Date;
  reconciled_as_of: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface ReservationRow {
  id: string;
  program_id: string;
  invoice_id: string;
  invoice_currency: string;
  invoice_amount: string;
  reserved_amount: string;
  fx_pair: string | null;
  fx_rate: string | null;
  status: ReservationStatus;
  source: ReservationSource;
  release_reason: ReleaseReason | null;
  created_at: Date;
  released_at: Date | null;
  updated_at: Date;
}

export interface SnapshotReservation {
  invoiceId: string;
  invoiceCurrency: string;
  invoiceAmount: bigint;
  reservedAmount: bigint;
}

/**
 * All SQL for programs and reservations. Methods take the Queryable to run on
 * so callers decide the transaction boundary.
 *
 * Locking protocol: every writer takes the program row lock FIRST
 * (lockProgram) and only then touches that program's reservations. A single
 * lock order means API writes and reconciliation cannot deadlock, and
 * `programs.reserved_amount` can never drift from the reservation rows.
 */
@Injectable()
export class CapacityRepository {
  async findProgram(q: Queryable, programId: string): Promise<ProgramRow | undefined> {
    const { rows } = await q.query<ProgramRow>('SELECT * FROM programs WHERE id = $1', [programId]);
    return rows[0];
  }

  async lockProgram(q: Queryable, programId: string): Promise<ProgramRow | undefined> {
    const { rows } = await q.query<ProgramRow>('SELECT * FROM programs WHERE id = $1 FOR UPDATE', [
      programId,
    ]);
    return rows[0];
  }

  /** Returns true if the program was created, false if it already existed. */
  async insertProgramIfAbsent(
    q: Queryable,
    program: { id: string; currency: string; creditLimit: bigint; limitAsOf: Date },
  ): Promise<boolean> {
    const { rowCount } = await q.query(
      `INSERT INTO programs (id, currency, credit_limit, limit_as_of)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO NOTHING`,
      [program.id, program.currency, program.creditLimit.toString(), program.limitAsOf],
    );
    return (rowCount ?? 0) > 0;
  }

  async setCreditLimit(q: Queryable, programId: string, creditLimit: bigint, asOf: Date): Promise<void> {
    await q.query(
      `UPDATE programs SET credit_limit = $2, limit_as_of = $3, updated_at = now() WHERE id = $1`,
      [programId, creditLimit.toString(), asOf],
    );
  }

  /** Applies a signed change to the program's reserved total. Caller must hold the program lock. */
  async adjustReserved(q: Queryable, programId: string, delta: bigint): Promise<ProgramRow> {
    const { rows } = await q.query<ProgramRow>(
      `UPDATE programs
          SET reserved_amount = reserved_amount + $2, updated_at = now()
        WHERE id = $1
    RETURNING *`,
      [programId, delta.toString()],
    );
    return rows[0];
  }

  async findReservation(
    q: Queryable,
    programId: string,
    invoiceId: string,
  ): Promise<ReservationRow | undefined> {
    const { rows } = await q.query<ReservationRow>(
      `SELECT *, fx_rate::text AS fx_rate FROM reservations WHERE program_id = $1 AND invoice_id = $2`,
      [programId, invoiceId],
    );
    return rows[0];
  }

  async insertReservation(
    q: Queryable,
    r: {
      programId: string;
      invoiceId: string;
      invoiceCurrency: string;
      invoiceAmount: bigint;
      reservedAmount: bigint;
      fxPair: string | null;
      fxRate: string | null;
    },
  ): Promise<ReservationRow> {
    const { rows } = await q.query<ReservationRow>(
      `INSERT INTO reservations
         (program_id, invoice_id, invoice_currency, invoice_amount, reserved_amount, fx_pair, fx_rate, status, source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'ACTIVE', 'API')
       RETURNING *, fx_rate::text AS fx_rate`,
      [
        r.programId,
        r.invoiceId,
        r.invoiceCurrency,
        r.invoiceAmount.toString(),
        r.reservedAmount.toString(),
        r.fxPair,
        r.fxRate,
      ],
    );
    return rows[0];
  }

  async markReleased(q: Queryable, reservationId: string, reason: ReleaseReason): Promise<ReservationRow> {
    const { rows } = await q.query<ReservationRow>(
      `UPDATE reservations
          SET status = 'RELEASED', released_at = now(), release_reason = $2, updated_at = now()
        WHERE id = $1 AND status = 'ACTIVE'
    RETURNING *, fx_rate::text AS fx_rate`,
      [reservationId, reason],
    );
    return rows[0];
  }

  // --- Reconciliation (set-based so a large snapshot is a handful of statements) ---

  /**
   * Makes every reservation in the treasury snapshot ACTIVE with treasury's amount.
   *  - unknown invoice            -> inserted (source TREASURY)
   *  - ACTIVE, different amount   -> amount corrected
   *  - RELEASED at/before `asOf`  -> re-activated (treasury saw it active later than our release)
   *  - RELEASED after `asOf`      -> left alone (our release is newer than the snapshot)
   * Returns the number of rows inserted or changed.
   */
  async upsertSnapshotReservations(
    q: Queryable,
    programId: string,
    snapshot: SnapshotReservation[],
    asOf: Date,
  ): Promise<number> {
    if (snapshot.length === 0) return 0;
    const { rowCount } = await q.query(
      `INSERT INTO reservations
         (program_id, invoice_id, invoice_currency, invoice_amount, reserved_amount, status, source)
       SELECT $1, s.invoice_id, s.invoice_currency, s.invoice_amount, s.reserved_amount, 'ACTIVE', 'TREASURY'
         FROM unnest($2::text[], $3::text[], $4::bigint[], $5::bigint[])
              AS s (invoice_id, invoice_currency, invoice_amount, reserved_amount)
       ON CONFLICT (program_id, invoice_id) DO UPDATE
          SET reserved_amount = EXCLUDED.reserved_amount,
              status = 'ACTIVE',
              released_at = NULL,
              release_reason = NULL,
              updated_at = now()
        WHERE (reservations.status = 'ACTIVE' AND reservations.reserved_amount <> EXCLUDED.reserved_amount)
           OR (reservations.status = 'RELEASED' AND reservations.released_at <= $6)`,
      [
        programId,
        snapshot.map((s) => s.invoiceId),
        snapshot.map((s) => s.invoiceCurrency),
        snapshot.map((s) => s.invoiceAmount.toString()),
        snapshot.map((s) => s.reservedAmount.toString()),
        asOf,
      ],
    );
    return rowCount ?? 0;
  }

  /**
   * Releases ACTIVE reservations that treasury no longer reports. Reservations
   * created after `asOf` are kept: the snapshot could not have known about them.
   */
  async releaseMissingFromSnapshot(
    q: Queryable,
    programId: string,
    snapshotInvoiceIds: string[],
    asOf: Date,
  ): Promise<number> {
    const { rowCount } = await q.query(
      `UPDATE reservations
          SET status = 'RELEASED', released_at = now(), release_reason = 'RECONCILIATION', updated_at = now()
        WHERE program_id = $1
          AND status = 'ACTIVE'
          AND created_at <= $3
          AND invoice_id <> ALL ($2::text[])`,
      [programId, snapshotInvoiceIds, asOf],
    );
    return rowCount ?? 0;
  }

  /** Rebuilds the reserved total from the reservation rows and stamps the reconciliation time. */
  async recomputeReserved(q: Queryable, programId: string, reconciledAsOf: Date): Promise<ProgramRow> {
    const { rows } = await q.query<ProgramRow>(
      `UPDATE programs
          SET reserved_amount = (SELECT COALESCE(SUM(reserved_amount), 0)
                                   FROM reservations
                                  WHERE program_id = $1 AND status = 'ACTIVE'),
              reconciled_as_of = $2,
              updated_at = now()
        WHERE id = $1
    RETURNING *`,
      [programId, reconciledAsOf],
    );
    return rows[0];
  }
}
