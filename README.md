# Program Capacity & Invoice Reservation

NestJS / TypeScript service that tracks the credit capacity of financing programs: it reserves capacity when an invoice is approved, releases it on repayment, exposes availability, and consumes treasury events (limits, FX rates, bulk reconciliation) from Kafka. Programs and invoices may be in different currencies. Every endpoint requires a JWT.

Stack: NestJS 10, PostgreSQL 16 (plain SQL via `pg`), Kafka (`kafkajs`), Jest.

## Run

Requirements: Docker, Node 20+.

```bash
cp .env.example .env
npm install
docker compose up -d --wait postgres kafka   # Postgres on :5433, Kafka on :9092
npm run start:dev                            # API on :3000, migrations run on startup
```

Programs come from treasury, so publish sample events, then call the API:

```bash
npm run produce:sample                       # PROG-USD-1, PROG-EUR-1 and FX rates
TOKEN=$(npm run -s token)

curl -s -H "Authorization: Bearer $TOKEN" localhost:3000/programs/PROG-USD-1/capacity

curl -s -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"invoiceId":"INV-1001","amount":"100000.00","currency":"EUR"}' \
  localhost:3000/programs/PROG-USD-1/reservations

curl -s -X POST -H "Authorization: Bearer $TOKEN" \
  localhost:3000/programs/PROG-USD-1/reservations/INV-1001/release

npm run produce:sample -- reconcile          # bulk reconciliation snapshot
npm run produce:sample -- poison             # malformed event, goes to the DLQ
```

Tests: `npm test` (integration tests need Postgres running; they use a separate `capacity_test` database).

## API

Amounts are decimal strings in major units (`"1250.75"`).

| Method & path | Scope |
|---|---|
| `GET /programs/:programId/capacity` | `capacity:read` |
| `POST /programs/:programId/reservations` — body `{ invoiceId, amount, currency }` | `capacity:write` |
| `GET /programs/:programId/reservations/:invoiceId` | `capacity:read` |
| `POST /programs/:programId/reservations/:invoiceId/release` | `capacity:write` |

Reserve returns `201`, or `200` when replaying an existing reservation. Release is idempotent. Errors are `{ statusCode, code, message }`, e.g. `INSUFFICIENT_CAPACITY` (409), `FX_RATE_UNAVAILABLE` (422).

## Kafka

Topic `treasury.capacity-events`, keyed by `programId`. Envelope: `{ eventId, type, occurredAt, payload }`.

| `type` | `payload` |
|---|---|
| `PROGRAM_CAPACITY_UPDATED` | `{ programId, currency, creditLimit }` |
| `PROGRAM_RECONCILIATION` | `{ programId, currency, creditLimit, asOf, reservations: [{ invoiceId, amount }] }` |
| `FX_RATE_UPDATED` | `{ baseCurrency, quoteCurrency, rate }` |

## Design

- **No oversubscription.** Every write runs in one transaction that first locks the program row, so the limit check and the update are atomic per program.
- **Idempotent.** `(program, invoice)` is unique for the API; Kafka event ids are recorded in the same transaction as their effects, so redeliveries are skipped.
- **Out-of-order events** are detected by treasury timestamps and ignored.
- **Reconciliation.** Treasury is authoritative up to the snapshot's `asOf`; reservations and releases made here after `asOf` are kept. The reserved total is then rebuilt from the reservation rows.
- **Money.** Integer minor units (`bigint`), no floats. Invoices are converted to the program currency at reservation time, rounded up; release returns exactly the amount reserved.
- **Bad messages** go to `treasury.capacity-events.dlq`; transient failures are retried.
- **Auth.** A global guard verifies an HS256 JWT on every route, with per-route scopes.

## Assumptions and trade-offs

- Treasury owns programs and limits; there is no REST endpoint to create them.
- A program's currency never changes.
- One reservation per invoice, released in full; no partial repayments.
- A limit may drop below what is reserved: existing reservations stand, new ones are refused.
- Reconciliation compares treasury's `asOf` with the database clock, so a reservation treasury has not yet seen can be released by a snapshot. Production would want a grace window or sequence numbers.
- This service does not publish its own reservations to Kafka (an outbox would be the next step).
- A snapshot is a single Kafka message; FX rates have no staleness check.
- HS256 with a shared secret is for local use; production would verify tokens from an identity provider.
- No health endpoint, since all endpoints must be authenticated.
