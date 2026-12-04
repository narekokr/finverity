import { HttpStatus, Injectable, PipeTransform } from '@nestjs/common';
import { ApiError } from './api-error';

/** External identifiers (program ids, invoice ids) are opaque strings owned by other systems. */
export const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

@Injectable()
export class IdentifierPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (typeof value !== 'string' || !IDENTIFIER_PATTERN.test(value)) {
      throw new ApiError(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_FAILED',
        'Identifiers must be 1-64 characters of letters, digits, ".", "_", ":" or "-"',
      );
    }
    return value;
  }
}
