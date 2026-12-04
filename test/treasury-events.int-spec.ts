import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { RejectedEventError, parseTreasuryEvent } from '../src/treasury/treasury-events';
import { Harness, createHarness } from './harness';

describe('Treasury events', () => {
  let h: Harness;
  let auth: [string, string];

  beforeAll(async () => {
    h = await createHarness();
    auth = ['Authorization', `Bearer ${h.token()}`];
  });
  afterAll(() => h.close());
  beforeEach(() => h.reset());

  const http = () => request(h.app.getHttpServer());
  const capacity = async (programId = 'P1') =>
    (await http().get(`/programs/${programId}/capacity`).set(...auth).expect(200)).body;
  const reserve = (invoiceId: string, amount: string) =>
    http().post('/programs/P1/reservations').set(...auth).send({ invoiceId, amount, currency: 'USD' }).expect(201);
  const reservation = async (invoiceId: string) =>
    (await http().get(`/programs/P1/reservations/${invoiceId}`).set(...auth).expect(200)).body;
  const at = (iso: string) => ({ occurredAt: iso });
  /** A point in time safely after everything done so far in the test, by the database clock. */
  const dbNow = async (offsetSeconds = 0) =>
    (
      await h.db.query<{ t: Date }>(`SELECT now() + make_interval(secs => $1) AS t`, [offsetSeconds])
    ).rows[0].t.toISOString();

  describe('PROGRAM_CAPACITY_UPDATED', () => {
    it('creates a program and later changes its limit', async () => {
      const limit = (creditLimit: string, occurredAt: string) =>
        h.treasury('PROGRAM_CAPACITY_UPDATED', { programId: 'P1', currency: 'USD', creditLimit }, at(occurredAt));

      expect(await limit('1000.00', '2026-01-01T00:00:00Z')).toBe('APPLIED');
      expect(await limit('5000.00', '2026-01-02T00:00:00Z')).toBe('APPLIED');
      expect(await capacity()).toMatchObject({ creditLimit: '5000.00', limitAsOf: '2026-01-02T00:00:00.000Z' });
    });

    it('ignores a redelivered event', async () => {
      const eventId = randomUUID();
      const payload = { programId: 'P1', currency: 'USD', creditLimit: '1000.00' };
      expect(await h.treasury('PROGRAM_CAPACITY_UPDATED', payload, { eventId })).toBe('APPLIED');
      expect(await h.treasury('PROGRAM_CAPACITY_UPDATED', { ...payload, creditLimit: '9.00' }, { eventId })).toBe(
        'DUPLICATE',
      );
      expect((await capacity()).creditLimit).toBe('1000.00');
    });

    it('ignores an event older than the limit already held', async () => {
      const payload = { programId: 'P1', currency: 'USD' };
      await h.treasury('PROGRAM_CAPACITY_UPDATED', { ...payload, creditLimit: '5000.00' }, at('2026-01-02T00:00:00Z'));
      expect(
        await h.treasury('PROGRAM_CAPACITY_UPDATED', { ...payload, creditLimit: '1000.00' }, at('2026-01-01T00:00:00Z')),
      ).toBe('STALE');
      expect((await capacity()).creditLimit).toBe('5000.00');
    });

    it('keeps existing reservations when the limit drops below them, but accepts no new ones', async () => {
      await h.treasury('PROGRAM_CAPACITY_UPDATED', { programId: 'P1', currency: 'USD', creditLimit: '1000.00' });
      await reserve('INV-1', '800.00');
      await h.treasury('PROGRAM_CAPACITY_UPDATED', { programId: 'P1', currency: 'USD', creditLimit: '500.00' });

      expect(await capacity()).toMatchObject({
        creditLimit: '500.00',
        reserved: '800.00',
        available: '0.00',
        overCommitted: true,
      });
      const res = await http()
        .post('/programs/P1/reservations')
        .set(...auth)
        .send({ invoiceId: 'INV-2', amount: '0.01', currency: 'USD' })
        .expect(409);
      expect(res.body.code).toBe('INSUFFICIENT_CAPACITY');
    });

    it('rejects an attempt to change a program currency', async () => {
      await h.treasury('PROGRAM_CAPACITY_UPDATED', { programId: 'P1', currency: 'USD', creditLimit: '1000.00' });
      await expect(
        h.treasury('PROGRAM_CAPACITY_UPDATED', { programId: 'P1', currency: 'EUR', creditLimit: '1000.00' }),
      ).rejects.toBeInstanceOf(RejectedEventError);
      expect((await capacity()).currency).toBe('USD');
    });
  });

  describe('PROGRAM_RECONCILIATION', () => {
    const reconcile = (
      asOf: string,
      reservations: Array<Record<string, unknown>>,
      creditLimit = '1000.00',
      overrides: Record<string, unknown> = {},
    ) =>
      h.treasury(
        'PROGRAM_RECONCILIATION',
        { programId: 'P1', currency: 'USD', creditLimit, asOf, reservations },
        overrides,
      );

    beforeEach(async () => {
      await h.treasury(
        'PROGRAM_CAPACITY_UPDATED',
        { programId: 'P1', currency: 'USD', creditLimit: '1000.00' },
        at('2026-01-01T00:00:00Z'),
      );
    });

    it('creates an unknown program from the snapshot', async () => {
      await h.treasury('PROGRAM_RECONCILIATION', {
        programId: 'P-NEW',
        currency: 'EUR',
        creditLimit: '500.00',
        asOf: '2026-02-01T00:00:00Z',
        reservations: [{ invoiceId: 'INV-A', amount: '120.00' }],
      });
      expect(await capacity('P-NEW')).toMatchObject({
        currency: 'EUR',
        creditLimit: '500.00',
        reserved: '120.00',
        available: '380.00',
        reconciledAsOf: '2026-02-01T00:00:00.000Z',
      });
    });

    it('brings limit and reservations in line with treasury', async () => {
      await reserve('INV-KEEP', '100.00');
      await reserve('INV-WRONG-AMOUNT', '200.00');
      await reserve('INV-GONE', '300.00');

      const outcome = await reconcile(
        await dbNow(1),
        [
          { invoiceId: 'INV-KEEP', amount: '100.00' },
          { invoiceId: 'INV-WRONG-AMOUNT', amount: '250.00' },
          { invoiceId: 'INV-ONLY-TREASURY', amount: '108.50', invoiceCurrency: 'EUR', invoiceAmount: '100.00' },
        ],
        '2000.00',
      );
      expect(outcome).toBe('APPLIED');

      expect(await capacity()).toMatchObject({ creditLimit: '2000.00', reserved: '458.50', available: '1541.50' });
      expect(await reservation('INV-KEEP')).toMatchObject({ status: 'ACTIVE', source: 'API', reservedAmount: '100.00' });
      expect(await reservation('INV-WRONG-AMOUNT')).toMatchObject({ status: 'ACTIVE', reservedAmount: '250.00' });
      expect(await reservation('INV-GONE')).toMatchObject({ status: 'RELEASED', releaseReason: 'RECONCILIATION' });
      expect(await reservation('INV-ONLY-TREASURY')).toMatchObject({
        status: 'ACTIVE',
        source: 'TREASURY',
        reservedAmount: '108.50',
        invoiceAmount: '100.00',
        invoiceCurrency: 'EUR',
      });
    });

    it('repairs a reserved total that has drifted', async () => {
      await reserve('INV-1', '100.00');
      await h.db.query(`UPDATE programs SET reserved_amount = 77777 WHERE id = 'P1'`);
      await reconcile(await dbNow(1), [{ invoiceId: 'INV-1', amount: '100.00' }]);
      expect((await capacity()).reserved).toBe('100.00');
    });

    it('preserves reservations made after the snapshot was taken', async () => {
      const asOf = await dbNow(-60);
      await reserve('INV-AFTER-SNAPSHOT', '100.00');
      await reconcile(asOf, []);
      expect(await reservation('INV-AFTER-SNAPSHOT')).toMatchObject({ status: 'ACTIVE' });
      expect((await capacity()).reserved).toBe('100.00');
    });

    it('preserves releases made after the snapshot was taken', async () => {
      await reserve('INV-1', '100.00');
      const asOf = await dbNow(-60);
      await http().post('/programs/P1/reservations/INV-1/release').set(...auth).expect(200);
      // The snapshot predates our release, so it still lists the invoice.
      await reconcile(asOf, [{ invoiceId: 'INV-1', amount: '100.00' }]);
      expect(await reservation('INV-1')).toMatchObject({ status: 'RELEASED', releaseReason: 'REPAID' });
      expect((await capacity()).reserved).toBe('0.00');
    });

    it('re-activates a reservation treasury still holds after our release', async () => {
      await reserve('INV-1', '100.00');
      await http().post('/programs/P1/reservations/INV-1/release').set(...auth).expect(200);
      await reconcile(await dbNow(1), [{ invoiceId: 'INV-1', amount: '100.00' }]);
      expect(await reservation('INV-1')).toMatchObject({ status: 'ACTIVE', releasedAt: null, releaseReason: null });
      expect((await capacity()).reserved).toBe('100.00');
    });

    it('ignores duplicates and snapshots older than the last one applied', async () => {
      const eventId = randomUUID();
      const newer = await dbNow(10);
      const older = await dbNow(5);
      expect(await reconcile(newer, [{ invoiceId: 'INV-A', amount: '10.00' }], '1000.00', { eventId })).toBe('APPLIED');
      expect(await reconcile(newer, [], '1000.00', { eventId })).toBe('DUPLICATE');
      expect(await reconcile(older, [], '1.00')).toBe('STALE');
      expect(await capacity()).toMatchObject({ creditLimit: '1000.00', reserved: '10.00' });
    });

    it('does not let an old snapshot overwrite a newer limit', async () => {
      await h.treasury(
        'PROGRAM_CAPACITY_UPDATED',
        { programId: 'P1', currency: 'USD', creditLimit: '9000.00' },
        at('2026-06-01T00:00:00Z'),
      );
      await reconcile('2026-03-01T00:00:00Z', [], '1234.00');
      expect(await capacity()).toMatchObject({
        creditLimit: '9000.00',
        reconciledAsOf: '2026-03-01T00:00:00.000Z',
      });
    });

    it('handles a large snapshot', async () => {
      const reservations = Array.from({ length: 5000 }, (_, i) => ({ invoiceId: `INV-${i}`, amount: '0.10' }));
      await reconcile(await dbNow(1), reservations);
      expect((await capacity()).reserved).toBe('500.00');
    });

    it('applies nothing when the snapshot is rejected', async () => {
      await reserve('INV-1', '100.00');
      await expect(
        h.treasury('PROGRAM_RECONCILIATION', {
          programId: 'P1',
          currency: 'EUR',
          creditLimit: '1.00',
          asOf: await dbNow(1),
          reservations: [],
        }),
      ).rejects.toBeInstanceOf(RejectedEventError);
      expect(await capacity()).toMatchObject({ creditLimit: '1000.00', reserved: '100.00', reconciledAsOf: null });
    });
  });

  describe('FX_RATE_UPDATED', () => {
    it('keeps the most recent rate regardless of arrival order', async () => {
      const rate = (value: string, occurredAt: string) =>
        h.treasury('FX_RATE_UPDATED', { baseCurrency: 'EUR', quoteCurrency: 'USD', rate: value }, at(occurredAt));
      expect(await rate('1.10', '2026-01-02T00:00:00Z')).toBe('APPLIED');
      expect(await rate('1.05', '2026-01-01T00:00:00Z')).toBe('STALE');
      expect(await rate('1.20', '2026-01-03T00:00:00Z')).toBe('APPLIED');
      const { rows } = await h.db.query(`SELECT rate FROM fx_rates WHERE base_currency = 'EUR'`);
      expect(rows).toEqual([{ rate: '1.2000000000' }]);
    });
  });

  describe('message validation', () => {
    const envelope = (type: string, payload: unknown) =>
      JSON.stringify({ eventId: 'e-1', type, occurredAt: '2026-01-01T00:00:00Z', payload });

    it.each([
      ['an empty message', ''],
      ['invalid JSON', '{nope'],
      ['a JSON array', '[]'],
      ['a missing eventId', JSON.stringify({ type: 'FX_RATE_UPDATED', occurredAt: '2026-01-01T00:00:00Z' })],
      ['a bad timestamp', JSON.stringify({ eventId: 'e', type: 'FX_RATE_UPDATED', occurredAt: 'yesterday' })],
      ['a numeric amount', envelope('PROGRAM_CAPACITY_UPDATED', { programId: 'P1', currency: 'USD', creditLimit: 10 })],
      ['a negative limit', envelope('PROGRAM_CAPACITY_UPDATED', { programId: 'P1', currency: 'USD', creditLimit: '-1' })],
      ['an unknown currency', envelope('PROGRAM_CAPACITY_UPDATED', { programId: 'P1', currency: 'ZZZ', creditLimit: '1' })],
      ['a zero rate', envelope('FX_RATE_UPDATED', { baseCurrency: 'EUR', quoteCurrency: 'USD', rate: '0' })],
      ['a same-currency rate', envelope('FX_RATE_UPDATED', { baseCurrency: 'EUR', quoteCurrency: 'EUR', rate: '1' })],
      [
        'a snapshot listing an invoice twice',
        envelope('PROGRAM_RECONCILIATION', {
          programId: 'P1',
          currency: 'USD',
          creditLimit: '1.00',
          asOf: '2026-01-01T00:00:00Z',
          reservations: [
            { invoiceId: 'A', amount: '1.00' },
            { invoiceId: 'A', amount: '2.00' },
          ],
        }),
      ],
      [
        'a snapshot with a zero-amount reservation',
        envelope('PROGRAM_RECONCILIATION', {
          programId: 'P1',
          currency: 'USD',
          creditLimit: '1.00',
          asOf: '2026-01-01T00:00:00Z',
          reservations: [{ invoiceId: 'A', amount: '0.00' }],
        }),
      ],
    ])('rejects %s', (_name, raw) => {
      expect(() => parseTreasuryEvent(raw)).toThrow(RejectedEventError);
    });

    it('ignores event types it does not know', () => {
      expect(parseTreasuryEvent(envelope('SOMETHING_NEW', {}))).toBeNull();
    });
  });
});
