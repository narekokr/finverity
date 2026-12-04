import { IsString, Length, Matches } from 'class-validator';
import { IDENTIFIER_PATTERN } from '../../common/identifier.pipe';

export class ReserveDto {
  /** Caller's invoice identifier; also the idempotency key within a program. */
  @IsString()
  @Matches(IDENTIFIER_PATTERN, {
    message: 'invoiceId must be 1-64 characters of letters, digits, ".", "_", ":" or "-"',
  })
  invoiceId!: string;

  /** Invoice amount in major units as a decimal string, e.g. "1250.75". Never a JSON number. */
  @IsString()
  @Matches(/^\d+(\.\d+)?$/, { message: 'amount must be a decimal string such as "1250.75"' })
  amount!: string;

  /** ISO 4217 currency of the invoice; may differ from the program's currency. */
  @IsString()
  @Length(3, 3)
  currency!: string;
}
