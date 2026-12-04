import { HttpStatus, Injectable } from '@nestjs/common';
import { ApiError } from '../common/api-error';
import { convertAmount } from '../common/money';
import { Queryable } from '../database/database.service';

export interface Conversion {
  /** Amount in the target currency, minor units. */
  amount: bigint;
  /** Pair the applied rate is quoted in, e.g. "EUR/USD"; null when no conversion was needed. */
  fxPair: string | null;
  fxRate: string | null;
}

interface FxRateRow {
  base_currency: string;
  quote_currency: string;
  rate: string;
}

@Injectable()
export class FxService {
  /**
   * Converts `amount` from one currency to another using the latest rate
   * published by treasury. A directly quoted pair is preferred; otherwise the
   * inverse quote is used. No triangulation through a third currency.
   */
  async convert(q: Queryable, amount: bigint, from: string, to: string): Promise<Conversion> {
    if (from === to) {
      return { amount, fxPair: null, fxRate: null };
    }

    const { rows } = await q.query<FxRateRow>(
      `SELECT base_currency, quote_currency, rate::text AS rate
         FROM fx_rates
        WHERE (base_currency = $1 AND quote_currency = $2)
           OR (base_currency = $2 AND quote_currency = $1)`,
      [from, to],
    );
    const quote = rows.find((r) => r.base_currency === from) ?? rows[0];
    if (!quote) {
      throw new ApiError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'FX_RATE_UNAVAILABLE',
        `No FX rate available to convert ${from} to ${to}`,
      );
    }

    const inverse = quote.base_currency !== from;
    return {
      amount: convertAmount(amount, from, to, quote.rate, inverse),
      fxPair: `${quote.base_currency}/${quote.quote_currency}`,
      fxRate: quote.rate,
    };
  }

  /** Stores a rate unless a newer one is already held. Returns whether it was applied. */
  async upsertRate(
    q: Queryable,
    rate: { baseCurrency: string; quoteCurrency: string; rate: string; asOf: Date },
  ): Promise<boolean> {
    const { rowCount } = await q.query(
      `INSERT INTO fx_rates (base_currency, quote_currency, rate, as_of)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (base_currency, quote_currency) DO UPDATE
          SET rate = EXCLUDED.rate, as_of = EXCLUDED.as_of, updated_at = now()
        WHERE fx_rates.as_of < EXCLUDED.as_of`,
      [rate.baseCurrency, rate.quoteCurrency, rate.rate, rate.asOf],
    );
    return (rowCount ?? 0) > 0;
  }
}
