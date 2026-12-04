/**
 * Money handling.
 *
 * Amounts are held as integer minor units (cents, yen, fils...) in `bigint`,
 * never as floating point. The API and Kafka contracts carry amounts as
 * decimal strings in major units ("1000.50") so no precision is lost in JSON.
 */

export class MoneyError extends Error {}

const SUPPORTED_CURRENCIES = new Set(Intl.supportedValuesOf('currency'));
const exponentCache = new Map<string, number>();

/** Largest value a Postgres BIGINT column can hold. */
const MAX_MINOR_UNITS = 9_223_372_036_854_775_807n;
/** Integer digits accepted on input; leaves headroom below BIGINT for any ISO exponent. */
const MAX_INTEGER_DIGITS = 13;
/** Decimal places kept for FX rates (matches NUMERIC(20,10) in the database). */
export const FX_RATE_SCALE = 10;

export function isSupportedCurrency(code: unknown): code is string {
  return typeof code === 'string' && SUPPORTED_CURRENCIES.has(code);
}

/** Number of minor-unit digits for an ISO 4217 currency (USD 2, JPY 0, KWD 3). */
export function currencyExponent(currency: string): number {
  let exponent = exponentCache.get(currency);
  if (exponent === undefined) {
    if (!isSupportedCurrency(currency)) {
      throw new MoneyError(`Unsupported currency "${currency}"`);
    }
    exponent =
      new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
        .maximumFractionDigits ?? 2;
    exponentCache.set(currency, exponent);
  }
  return exponent;
}

/** Parses a major-unit decimal string into minor units. Rejects excess precision rather than rounding. */
export function parseAmount(value: string, currency: string): bigint {
  const exponent = currencyExponent(currency);
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value);
  if (!match) {
    throw new MoneyError(`"${value}" is not a valid non-negative decimal amount`);
  }
  const [, integerPart, fractionPart = ''] = match;
  if (integerPart.replace(/^0+/, '').length > MAX_INTEGER_DIGITS) {
    throw new MoneyError(`Amount "${value}" is too large`);
  }
  if (fractionPart.length > exponent) {
    throw new MoneyError(`${currency} amounts allow at most ${exponent} decimal place(s)`);
  }
  return BigInt(integerPart + fractionPart.padEnd(exponent, '0'));
}

/** Formats minor units as a major-unit decimal string. */
export function formatAmount(minor: bigint, currency: string): string {
  const exponent = currencyExponent(currency);
  const sign = minor < 0n ? '-' : '';
  const digits = (minor < 0n ? -minor : minor).toString().padStart(exponent + 1, '0');
  if (exponent === 0) {
    return sign + digits;
  }
  return `${sign}${digits.slice(0, -exponent)}.${digits.slice(-exponent)}`;
}

/** Parses a positive FX rate string into an integer scaled by 10^FX_RATE_SCALE. */
export function parseRate(rate: string): bigint {
  const match = /^(\d{1,10})(?:\.(\d+))?$/.exec(rate);
  if (!match) {
    throw new MoneyError(`"${rate}" is not a valid FX rate`);
  }
  const [, integerPart, fractionPart = ''] = match;
  if (fractionPart.length > FX_RATE_SCALE) {
    throw new MoneyError(`FX rates allow at most ${FX_RATE_SCALE} decimal places`);
  }
  const scaled = BigInt(integerPart + fractionPart.padEnd(FX_RATE_SCALE, '0'));
  if (scaled <= 0n) {
    throw new MoneyError('FX rate must be greater than zero');
  }
  return scaled;
}

function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator;
}

/**
 * Converts minor units of `from` into minor units of `to`.
 *
 * `rate` is the price of one unit of the rate's base currency in its quote
 * currency. With `inverse = false` the rate is quoted from→to and we multiply;
 * with `inverse = true` it is quoted to→from and we divide.
 *
 * The result is rounded UP to the next minor unit: a reservation must never
 * consume less capacity than the invoice is worth.
 */
export function convertAmount(
  amount: bigint,
  from: string,
  to: string,
  rate: string,
  inverse = false,
): bigint {
  const scaledRate = parseRate(rate);
  const rateScale = 10n ** BigInt(FX_RATE_SCALE);
  const fromScale = 10n ** BigInt(currencyExponent(from));
  const toScale = 10n ** BigInt(currencyExponent(to));

  const converted = inverse
    ? ceilDiv(amount * rateScale * toScale, scaledRate * fromScale)
    : ceilDiv(amount * scaledRate * toScale, rateScale * fromScale);

  if (converted > MAX_MINOR_UNITS) {
    throw new MoneyError('Converted amount is too large');
  }
  return converted;
}
