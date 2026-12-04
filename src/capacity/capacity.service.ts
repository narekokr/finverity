import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ApiError } from '../common/api-error';
import { MoneyError, formatAmount, isSupportedCurrency, parseAmount } from '../common/money';
import { DatabaseService } from '../database/database.service';
import { FxService } from '../fx/fx.service';
import { CapacityRepository } from './capacity.repository';
import { CapacityView, ReservationView, toCapacityView, toReservationView } from './capacity.views';

export interface ReserveCommand {
  invoiceId: string;
  amount: string;
  currency: string;
}

export interface ReserveResult {
  reservation: ReservationView;
  /** False when the call was an idempotent replay of an existing reservation. */
  created: boolean;
}

@Injectable()
export class CapacityService {
  private readonly logger = new Logger(CapacityService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly repo: CapacityRepository,
    private readonly fx: FxService,
  ) {}

  async getCapacity(programId: string): Promise<CapacityView> {
    const program = await this.repo.findProgram(this.db, programId);
    if (!program) throw programNotFound(programId);
    return toCapacityView(program);
  }

  async getReservation(programId: string, invoiceId: string): Promise<ReservationView> {
    const program = await this.repo.findProgram(this.db, programId);
    if (!program) throw programNotFound(programId);
    const reservation = await this.repo.findReservation(this.db, programId, invoiceId);
    if (!reservation) throw reservationNotFound(programId, invoiceId);
    return toReservationView(reservation, program.currency);
  }

  /**
   * Reserves capacity for an invoice.
   *
   * The whole check-and-reserve runs in one transaction holding the program
   * row lock, so concurrent requests are serialised per program and the
   * credit limit cannot be oversubscribed.
   *
   * Idempotent on (programId, invoiceId): repeating the same request returns
   * the existing reservation without consuming more capacity.
   */
  async reserve(programId: string, command: ReserveCommand): Promise<ReserveResult> {
    const invoiceAmount = parseInvoiceAmount(command.amount, command.currency);

    return this.db.transaction(async (tx) => {
      const program = await this.repo.lockProgram(tx, programId);
      if (!program) throw programNotFound(programId);

      const existing = await this.repo.findReservation(tx, programId, command.invoiceId);
      if (existing) {
        if (existing.status === 'RELEASED') {
          throw new ApiError(
            HttpStatus.CONFLICT,
            'INVOICE_ALREADY_RELEASED',
            `Invoice ${command.invoiceId} was already reserved and released on this program`,
          );
        }
        const sameRequest =
          existing.invoice_currency === command.currency &&
          BigInt(existing.invoice_amount) === invoiceAmount;
        if (!sameRequest) {
          throw new ApiError(
            HttpStatus.CONFLICT,
            'RESERVATION_CONFLICT',
            `Invoice ${command.invoiceId} already holds a reservation with a different amount or currency`,
          );
        }
        return { reservation: toReservationView(existing, program.currency), created: false };
      }

      const conversion = await this.fx.convert(tx, invoiceAmount, command.currency, program.currency);
      const available = BigInt(program.credit_limit) - BigInt(program.reserved_amount);
      if (conversion.amount > available) {
        throw new ApiError(
          HttpStatus.CONFLICT,
          'INSUFFICIENT_CAPACITY',
          `Program ${programId} does not have enough available capacity`,
          {
            currency: program.currency,
            requested: formatAmount(conversion.amount, program.currency),
            available: formatAmount(available > 0n ? available : 0n, program.currency),
          },
        );
      }

      const reservation = await this.repo.insertReservation(tx, {
        programId,
        invoiceId: command.invoiceId,
        invoiceCurrency: command.currency,
        invoiceAmount,
        reservedAmount: conversion.amount,
        fxPair: conversion.fxPair,
        fxRate: conversion.fxRate,
      });
      await this.repo.adjustReserved(tx, programId, conversion.amount);

      this.logger.log(
        `Reserved ${formatAmount(conversion.amount, program.currency)} ${program.currency} ` +
          `on program ${programId} for invoice ${command.invoiceId}`,
      );
      return { reservation: toReservationView(reservation, program.currency), created: true };
    });
  }

  /**
   * Releases an invoice's reservation back to the program (invoice repaid).
   * Returns exactly the amount that was reserved, so FX movements since the
   * reservation cannot leak or mint capacity. Idempotent: releasing an
   * already-released reservation returns it unchanged.
   */
  async release(programId: string, invoiceId: string): Promise<ReservationView> {
    return this.db.transaction(async (tx) => {
      const program = await this.repo.lockProgram(tx, programId);
      if (!program) throw programNotFound(programId);

      const existing = await this.repo.findReservation(tx, programId, invoiceId);
      if (!existing) throw reservationNotFound(programId, invoiceId);
      if (existing.status === 'RELEASED') {
        return toReservationView(existing, program.currency);
      }

      const released = await this.repo.markReleased(tx, existing.id, 'REPAID');
      await this.repo.adjustReserved(tx, programId, -BigInt(existing.reserved_amount));

      this.logger.log(
        `Released ${formatAmount(BigInt(existing.reserved_amount), program.currency)} ${program.currency} ` +
          `on program ${programId} for invoice ${invoiceId}`,
      );
      return toReservationView(released, program.currency);
    });
  }
}

function parseInvoiceAmount(amount: string, currency: string): bigint {
  if (!isSupportedCurrency(currency)) {
    throw new ApiError(HttpStatus.BAD_REQUEST, 'VALIDATION_FAILED', `Unsupported currency "${currency}"`);
  }
  let minor: bigint;
  try {
    minor = parseAmount(amount, currency);
  } catch (err) {
    if (err instanceof MoneyError) {
      throw new ApiError(HttpStatus.BAD_REQUEST, 'VALIDATION_FAILED', err.message);
    }
    throw err;
  }
  if (minor <= 0n) {
    throw new ApiError(HttpStatus.BAD_REQUEST, 'VALIDATION_FAILED', 'amount must be greater than zero');
  }
  return minor;
}

function programNotFound(programId: string): ApiError {
  return new ApiError(HttpStatus.NOT_FOUND, 'PROGRAM_NOT_FOUND', `Program ${programId} not found`);
}

function reservationNotFound(programId: string, invoiceId: string): ApiError {
  return new ApiError(
    HttpStatus.NOT_FOUND,
    'RESERVATION_NOT_FOUND',
    `No reservation for invoice ${invoiceId} on program ${programId}`,
  );
}
