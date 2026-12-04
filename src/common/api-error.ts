import { HttpException, HttpStatus } from '@nestjs/common';

export type ApiErrorCode =
  | 'VALIDATION_FAILED'
  | 'PROGRAM_NOT_FOUND'
  | 'RESERVATION_NOT_FOUND'
  | 'INSUFFICIENT_CAPACITY'
  | 'RESERVATION_CONFLICT'
  | 'INVOICE_ALREADY_RELEASED'
  | 'FX_RATE_UNAVAILABLE';

/** HTTP error with a stable machine-readable `code` clients can branch on. */
export class ApiError extends HttpException {
  constructor(
    status: HttpStatus,
    readonly code: ApiErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super({ statusCode: status, code, message, ...(details ? { details } : {}) }, status);
  }
}
