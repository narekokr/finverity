import request from 'supertest';
import { Harness, createHarness } from './harness';

describe('Capacity API', () => {
  let h: Harness;
  let http: ReturnType<typeof request>;
  let auth: [string, string];

  beforeAll(async () => {
    h = await createHarness();
    http = request(h.app.getHttpServer());
    auth = ['Authorization', `Bearer ${h.token()}`];
  });
  afterAll(() => h.close());

  beforeEach(async () => {
    await h.reset();
    await h.treasury('PROGRAM_CAPACITY_UPDATED', { programId: 'P1', currency: 'USD', creditLimit: '1000.00' });
  });

  const reserve = (invoiceId: string, amount: string, currency = 'USD', programId = 'P1') =>
    http.post(`/programs/${programId}/reservations`).set(...auth).send({ invoiceId, amount, currency });
  const capacity = async (programId = 'P1') =>
    (await http.get(`/programs/${programId}/capacity`).set(...auth).expect(200)).body;

  describe('authentication', () => {
    const routes: Array<['get' | 'post', string]> = [
      ['get', '/programs/P1/capacity'],
      ['post', '/programs/P1/reservations'],
      ['get', '/programs/P1/reservations/INV-1'],
      ['post', '/programs/P1/reservations/INV-1/release'],
    ];

    it.each(routes)('%s %s rejects anonymous callers', async (method, path) => {
      await http[method](path).expect(401);
    });

    it('rejects tokens that are malformed, expired or signed with another key', async () => {
      const path = '/programs/P1/capacity';
      await http.get(path).set('Authorization', 'Bearer not-a-jwt').expect(401);
      await http.get(path).set('Authorization', `Bearer ${h.token(undefined, { expiresIn: -10 })}`).expect(401);
      await http
        .get(path)
        .set('Authorization', `Bearer ${h.token(undefined, { secret: 'some-other-secret-0123456789abcdef!' })}`)
        .expect(401);
    });

    it('enforces scopes', async () => {
      const readOnly = `Bearer ${h.token(['capacity:read'])}`;
      await http.get('/programs/P1/capacity').set('Authorization', readOnly).expect(200);
      await http
        .post('/programs/P1/reservations')
        .set('Authorization', readOnly)
        .send({ invoiceId: 'INV-1', amount: '1.00', currency: 'USD' })
        .expect(403);
      await http.post('/programs/P1/reservations/INV-1/release').set('Authorization', readOnly).expect(403);
    });
  });

  describe('availability', () => {
    it('reports limit, reserved and available', async () => {
      await reserve('INV-1', '250.50').expect(201);
      expect(await capacity()).toMatchObject({
        programId: 'P1',
        currency: 'USD',
        creditLimit: '1000.00',
        reserved: '250.50',
        available: '749.50',
        overCommitted: false,
      });
    });

    it('returns 404 for an unknown program', async () => {
      const res = await http.get('/programs/NOPE/capacity').set(...auth).expect(404);
      expect(res.body.code).toBe('PROGRAM_NOT_FOUND');
    });
  });

  describe('reserving', () => {
    it('creates a reservation and consumes capacity', async () => {
      const res = await reserve('INV-1', '400.00').expect(201);
      expect(res.body).toMatchObject({
        programId: 'P1',
        invoiceId: 'INV-1',
        invoiceAmount: '400.00',
        invoiceCurrency: 'USD',
        reservedAmount: '400.00',
        programCurrency: 'USD',
        status: 'ACTIVE',
        source: 'API',
      });
      expect((await capacity()).available).toBe('600.00');
    });

    it('is idempotent per invoice: a replay returns 200 and reserves nothing more', async () => {
      const first = await reserve('INV-1', '400.00').expect(201);
      const replay = await reserve('INV-1', '400.00').expect(200);
      expect(replay.body.id).toBe(first.body.id);
      expect((await capacity()).reserved).toBe('400.00');
    });

    it('replays succeed even when the program is now full', async () => {
      await reserve('INV-1', '1000.00').expect(201);
      await reserve('INV-1', '1000.00').expect(200);
    });

    it('rejects reuse of an invoice id with different terms', async () => {
      await reserve('INV-1', '400.00').expect(201);
      const res = await reserve('INV-1', '401.00').expect(409);
      expect(res.body.code).toBe('RESERVATION_CONFLICT');
      expect((await capacity()).reserved).toBe('400.00');
    });

    it('rejects a reservation that exceeds available capacity', async () => {
      await reserve('INV-1', '600.00').expect(201);
      const res = await reserve('INV-2', '400.01').expect(409);
      expect(res.body).toMatchObject({
        code: 'INSUFFICIENT_CAPACITY',
        details: { currency: 'USD', requested: '400.01', available: '400.00' },
      });
      await reserve('INV-3', '400.00').expect(201);
      expect((await capacity()).available).toBe('0.00');
    });

    it.each([
      ['a JSON number amount', { invoiceId: 'INV-1', amount: 100, currency: 'USD' }],
      ['a negative amount', { invoiceId: 'INV-1', amount: '-5.00', currency: 'USD' }],
      ['a zero amount', { invoiceId: 'INV-1', amount: '0.00', currency: 'USD' }],
      ['more decimals than the currency has', { invoiceId: 'INV-1', amount: '1.005', currency: 'USD' }],
      ['an unknown currency', { invoiceId: 'INV-1', amount: '1.00', currency: 'ZZZ' }],
      ['a missing invoice id', { amount: '1.00', currency: 'USD' }],
      ['unexpected fields', { invoiceId: 'INV-1', amount: '1.00', currency: 'USD', reservedAmount: '0.01' }],
    ])('rejects %s', async (_name, body) => {
      const res = await http.post('/programs/P1/reservations').set(...auth).send(body).expect(400);
      expect(res.body.code).toBe('VALIDATION_FAILED');
      expect((await capacity()).reserved).toBe('0.00');
    });

    it('never oversubscribes the limit under concurrent requests', async () => {
      // 40 invoices of 100.00 race for 1000.00 of capacity: exactly 10 can win.
      const results = await Promise.all(
        Array.from({ length: 40 }, (_, i) => reserve(`INV-${i}`, '100.00').then((r) => r.status)),
      );
      expect(results.filter((s) => s === 201)).toHaveLength(10);
      expect(results.filter((s) => s === 409)).toHaveLength(30);
      expect(await capacity()).toMatchObject({ reserved: '1000.00', available: '0.00' });
    });

    it('reserves once when the same invoice is submitted concurrently', async () => {
      const results = await Promise.all(
        Array.from({ length: 10 }, () => reserve('INV-SAME', '100.00').then((r) => r.status)),
      );
      expect(results.filter((s) => s === 201)).toHaveLength(1);
      expect(results.filter((s) => s === 200)).toHaveLength(9);
      expect((await capacity()).reserved).toBe('100.00');
    });
  });

  describe('multi-currency', () => {
    beforeEach(async () => {
      await h.treasury('FX_RATE_UPDATED', { baseCurrency: 'EUR', quoteCurrency: 'USD', rate: '1.085' });
    });

    it('converts the invoice into the program currency and records the rate used', async () => {
      const res = await reserve('INV-EUR', '100.00', 'EUR').expect(201);
      expect(res.body).toMatchObject({
        invoiceAmount: '100.00',
        invoiceCurrency: 'EUR',
        reservedAmount: '108.50',
        programCurrency: 'USD',
        fxPair: 'EUR/USD',
        fxRate: '1.0850000000',
      });
      expect((await capacity()).reserved).toBe('108.50');
    });

    it('uses the inverse quote when only the opposite pair is published', async () => {
      await h.treasury('PROGRAM_CAPACITY_UPDATED', { programId: 'P-EUR', currency: 'EUR', creditLimit: '1000.00' });
      const res = await reserve('INV-USD', '108.50', 'USD', 'P-EUR').expect(201);
      expect(res.body).toMatchObject({ reservedAmount: '100.00', programCurrency: 'EUR', fxPair: 'EUR/USD' });
    });

    it('checks the limit against the converted amount', async () => {
      // 925.00 EUR = 1003.63 USD > 1000.00 USD limit
      const res = await reserve('INV-EUR', '925.00', 'EUR').expect(409);
      expect(res.body.details).toMatchObject({ requested: '1003.63', available: '1000.00' });
    });

    it('releases the amount originally reserved even if the rate has moved', async () => {
      await reserve('INV-EUR', '100.00', 'EUR').expect(201);
      await h.treasury('FX_RATE_UPDATED', { baseCurrency: 'EUR', quoteCurrency: 'USD', rate: '1.50' });
      await http.post('/programs/P1/reservations/INV-EUR/release').set(...auth).expect(200);
      expect(await capacity()).toMatchObject({ reserved: '0.00', available: '1000.00' });
    });

    it('refuses to reserve when no rate is available', async () => {
      const res = await reserve('INV-GBP', '100.00', 'GBP').expect(422);
      expect(res.body.code).toBe('FX_RATE_UNAVAILABLE');
    });
  });

  describe('releasing', () => {
    it('returns the capacity to the program', async () => {
      await reserve('INV-1', '400.00').expect(201);
      const res = await http.post('/programs/P1/reservations/INV-1/release').set(...auth).expect(200);
      expect(res.body).toMatchObject({ status: 'RELEASED', releaseReason: 'REPAID' });
      expect(res.body.releasedAt).toEqual(expect.any(String));
      expect(await capacity()).toMatchObject({ reserved: '0.00', available: '1000.00' });
    });

    it('is idempotent, including under concurrency', async () => {
      await reserve('INV-1', '400.00').expect(201);
      await reserve('INV-2', '100.00').expect(201);
      const statuses = await Promise.all(
        Array.from({ length: 8 }, () =>
          http.post('/programs/P1/reservations/INV-1/release').set(...auth).then((r) => r.status),
        ),
      );
      expect(statuses.every((s) => s === 200)).toBe(true);
      expect((await capacity()).reserved).toBe('100.00');
    });

    it('returns 404 for an invoice with no reservation', async () => {
      const res = await http.post('/programs/P1/reservations/NOPE/release').set(...auth).expect(404);
      expect(res.body.code).toBe('RESERVATION_NOT_FOUND');
    });

    it('does not allow a released invoice to be reserved again', async () => {
      await reserve('INV-1', '400.00').expect(201);
      await http.post('/programs/P1/reservations/INV-1/release').set(...auth).expect(200);
      const res = await reserve('INV-1', '400.00').expect(409);
      expect(res.body.code).toBe('INVOICE_ALREADY_RELEASED');
    });

    it('exposes a reservation by invoice id', async () => {
      await reserve('INV-1', '400.00').expect(201);
      const res = await http.get('/programs/P1/reservations/INV-1').set(...auth).expect(200);
      expect(res.body).toMatchObject({ invoiceId: 'INV-1', status: 'ACTIVE' });
      await http.get('/programs/P1/reservations/NOPE').set(...auth).expect(404);
    });
  });
});
