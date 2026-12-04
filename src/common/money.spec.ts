import {
  MoneyError,
  convertAmount,
  currencyExponent,
  formatAmount,
  isSupportedCurrency,
  parseAmount,
  parseRate,
} from './money';

describe('money', () => {
  it('knows currency exponents', () => {
    expect(currencyExponent('USD')).toBe(2);
    expect(currencyExponent('JPY')).toBe(0);
    expect(currencyExponent('KWD')).toBe(3);
    expect(() => currencyExponent('XXY')).toThrow(MoneyError);
    expect(isSupportedCurrency('usd')).toBe(false);
  });

  it('parses major-unit strings into minor units', () => {
    expect(parseAmount('10000000', 'USD')).toBe(1_000_000_000n);
    expect(parseAmount('0.5', 'USD')).toBe(50n);
    expect(parseAmount('1000.50', 'USD')).toBe(100_050n);
    expect(parseAmount('1500', 'JPY')).toBe(1500n);
    expect(parseAmount('1.234', 'KWD')).toBe(1234n);
  });

  it('rejects malformed, over-precise and oversized amounts', () => {
    for (const bad of ['', '-1', '1e3', '1,000', ' 1', '1.', '.5', 'abc']) {
      expect(() => parseAmount(bad, 'USD')).toThrow(MoneyError);
    }
    expect(() => parseAmount('1.001', 'USD')).toThrow(/at most 2/);
    expect(() => parseAmount('1.5', 'JPY')).toThrow(/at most 0/);
    expect(() => parseAmount('1'.repeat(14), 'USD')).toThrow(/too large/);
  });

  it('formats minor units back to major-unit strings', () => {
    expect(formatAmount(100_050n, 'USD')).toBe('1000.50');
    expect(formatAmount(5n, 'USD')).toBe('0.05');
    expect(formatAmount(0n, 'USD')).toBe('0.00');
    expect(formatAmount(1500n, 'JPY')).toBe('1500');
    expect(formatAmount(-1234n, 'KWD')).toBe('-1.234');
  });

  it('validates FX rates', () => {
    expect(parseRate('1.085')).toBe(10_850_000_000n);
    for (const bad of ['0', '0.0', '-1', 'x', '1.00000000001']) {
      expect(() => parseRate(bad)).toThrow(MoneyError);
    }
  });

  it('converts across currencies with different exponents', () => {
    // 1000.00 EUR at 1.085 USD per EUR
    expect(convertAmount(100_000n, 'EUR', 'USD', '1.085')).toBe(108_500n);
    // 1,000,000 JPY at 0.0067 USD per JPY
    expect(convertAmount(1_000_000n, 'JPY', 'USD', '0.0067')).toBe(670_000n);
    // 100.00 USD into KWD (3 decimals) at 0.307
    expect(convertAmount(10_000n, 'USD', 'KWD', '0.307')).toBe(30_700n);
  });

  it('rounds conversions up so capacity is never under-reserved', () => {
    // 0.01 EUR * 1.085 = 0.01085 USD -> 0.02
    expect(convertAmount(1n, 'EUR', 'USD', '1.085')).toBe(2n);
    // 1 JPY * 0.0067 = 0.0067 USD -> 0.01
    expect(convertAmount(1n, 'JPY', 'USD', '0.0067')).toBe(1n);
  });

  it('supports inverse quotes', () => {
    // Rate quoted as USD per EUR = 1.25; converting 125.00 USD -> EUR = 100.00
    expect(convertAmount(12_500n, 'USD', 'EUR', '1.25', true)).toBe(10_000n);
    // 100.00 USD / 3 -> 33.333.. rounds up to 33.34
    expect(convertAmount(10_000n, 'USD', 'EUR', '3', true)).toBe(3_334n);
  });
});
