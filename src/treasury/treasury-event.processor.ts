import { Injectable, Logger } from '@nestjs/common';
import { CapacityRepository } from '../capacity/capacity.repository';
import { DatabaseService, Queryable } from '../database/database.service';
import { FxService } from '../fx/fx.service';
import {
  CapacityUpdatedEvent,
  FxRateUpdatedEvent,
  ReconciliationEvent,
  RejectedEventError,
  TreasuryEvent,
} from './treasury-events';

export type ProcessingOutcome =
  /** The event changed state. */
  | 'APPLIED'
  /** Already processed (redelivery); nothing done. */
  | 'DUPLICATE'
  /** Older than state we already hold; recorded but not applied. */
  | 'STALE';

/**
 * Applies treasury events to the database.
 *
 * Kafka delivers at least once, so each event's effects and its id are
 * committed in ONE transaction: a redelivered event finds its id in
 * `processed_events` and is skipped. Out-of-order events are detected by
 * comparing treasury timestamps, not arrival order.
 */
@Injectable()
export class TreasuryEventProcessor {
  private readonly logger = new Logger(TreasuryEventProcessor.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly repo: CapacityRepository,
    private readonly fx: FxService,
  ) {}

  process(event: TreasuryEvent): Promise<ProcessingOutcome> {
    return this.db.transaction(async (tx) => {
      const firstDelivery = await this.recordEvent(tx, event);
      if (!firstDelivery) return 'DUPLICATE';

      switch (event.type) {
        case 'PROGRAM_CAPACITY_UPDATED':
          return this.applyCapacityUpdate(tx, event);
        case 'PROGRAM_RECONCILIATION':
          return this.applyReconciliation(tx, event);
        case 'FX_RATE_UPDATED':
          return this.applyFxRate(tx, event);
      }
    });
  }

  private async recordEvent(tx: Queryable, event: TreasuryEvent): Promise<boolean> {
    const { rowCount } = await tx.query(
      `INSERT INTO processed_events (event_id, event_type) VALUES ($1, $2) ON CONFLICT (event_id) DO NOTHING`,
      [event.eventId, event.type],
    );
    return (rowCount ?? 0) > 0;
  }

  private async applyCapacityUpdate(tx: Queryable, event: CapacityUpdatedEvent): Promise<ProcessingOutcome> {
    const created = await this.repo.insertProgramIfAbsent(tx, {
      id: event.programId,
      currency: event.currency,
      creditLimit: event.creditLimit,
      limitAsOf: event.occurredAt,
    });
    if (created) {
      this.logger.log(`Program ${event.programId} created from treasury event ${event.eventId}`);
      return 'APPLIED';
    }

    const program = (await this.repo.lockProgram(tx, event.programId))!;
    assertSameCurrency(program.currency, event.currency, event.programId);
    if (event.occurredAt <= program.limit_as_of) {
      return 'STALE';
    }
    // The limit may drop below what is already reserved. Existing reservations
    // are honoured; the program simply accepts no new ones until it has room.
    await this.repo.setCreditLimit(tx, event.programId, event.creditLimit, event.occurredAt);
    return 'APPLIED';
  }

  /**
   * Brings a program fully in line with a treasury snapshot taken at `asOf`.
   *
   * Treasury is authoritative for everything up to `asOf`; changes this
   * service made after `asOf` are newer than the snapshot and are preserved.
   * Runs under the program row lock, so reservations arriving through the API
   * wait for it and then see the reconciled totals.
   */
  private async applyReconciliation(tx: Queryable, event: ReconciliationEvent): Promise<ProcessingOutcome> {
    const created = await this.repo.insertProgramIfAbsent(tx, {
      id: event.programId,
      currency: event.currency,
      creditLimit: event.creditLimit,
      limitAsOf: event.asOf,
    });
    const program = (await this.repo.lockProgram(tx, event.programId))!;
    assertSameCurrency(program.currency, event.currency, event.programId);

    if (program.reconciled_as_of && event.asOf <= program.reconciled_as_of) {
      return 'STALE';
    }
    // Only take the snapshot's limit if no newer limit update has been applied.
    if (!created && event.asOf >= program.limit_as_of) {
      await this.repo.setCreditLimit(tx, event.programId, event.creditLimit, event.asOf);
    }

    const upserted = await this.repo.upsertSnapshotReservations(
      tx,
      event.programId,
      event.reservations,
      event.asOf,
    );
    const released = await this.repo.releaseMissingFromSnapshot(
      tx,
      event.programId,
      event.reservations.map((r) => r.invoiceId),
      event.asOf,
    );
    const after = await this.repo.recomputeReserved(tx, event.programId, event.asOf);

    this.logger.log(
      `Reconciled program ${event.programId} as of ${event.asOf.toISOString()}: ` +
        `${event.reservations.length} in snapshot, ${upserted} created/corrected, ${released} released` +
        (after.reserved_amount !== program.reserved_amount
          ? `; reserved total corrected ${program.reserved_amount} -> ${after.reserved_amount} (minor units)`
          : ''),
    );
    return 'APPLIED';
  }

  private async applyFxRate(tx: Queryable, event: FxRateUpdatedEvent): Promise<ProcessingOutcome> {
    const applied = await this.fx.upsertRate(tx, {
      baseCurrency: event.baseCurrency,
      quoteCurrency: event.quoteCurrency,
      rate: event.rate,
      asOf: event.occurredAt,
    });
    return applied ? 'APPLIED' : 'STALE';
  }
}

function assertSameCurrency(held: string, incoming: string, programId: string): void {
  if (held !== incoming) {
    // Re-denominating a program would invalidate every stored amount; treat it
    // as a bad message and surface it on the DLQ rather than guess.
    throw new RejectedEventError(
      `Program ${programId} is denominated in ${held}; event says ${incoming}`,
    );
  }
}
