export interface Migration {
  id: string;
  sql: string;
}

/**
 * Ordered, append-only list of schema migrations. Never edit an entry that
 * has shipped — add a new one.
 *
 * All monetary columns are BIGINT minor units of the row's currency.
 */
export const MIGRATIONS: Migration[] = [
  {
    id: '001_initial_schema',
    sql: `
      CREATE TABLE programs (
        id               TEXT PRIMARY KEY,
        currency         TEXT        NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
        credit_limit     BIGINT      NOT NULL CHECK (credit_limit >= 0),
        -- Denormalised sum of ACTIVE reservations; only ever changed in the
        -- same transaction as the reservation rows, under the program row lock.
        reserved_amount  BIGINT      NOT NULL DEFAULT 0 CHECK (reserved_amount >= 0),
        -- Treasury timestamp of the event that last set credit_limit.
        limit_as_of      TIMESTAMPTZ NOT NULL,
        -- Treasury timestamp of the last applied reconciliation snapshot.
        reconciled_as_of TIMESTAMPTZ,
        created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
      );

      CREATE TABLE reservations (
        id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        program_id       TEXT        NOT NULL REFERENCES programs (id),
        invoice_id       TEXT        NOT NULL,
        invoice_currency TEXT        NOT NULL CHECK (invoice_currency ~ '^[A-Z]{3}$'),
        invoice_amount   BIGINT      NOT NULL CHECK (invoice_amount > 0),
        -- Capacity consumed, in the PROGRAM's currency, fixed at reservation time.
        reserved_amount  BIGINT      NOT NULL CHECK (reserved_amount > 0),
        fx_pair          TEXT,
        fx_rate          NUMERIC(20, 10),
        status           TEXT        NOT NULL CHECK (status IN ('ACTIVE', 'RELEASED')),
        source           TEXT        NOT NULL CHECK (source IN ('API', 'TREASURY')),
        release_reason   TEXT        CHECK (release_reason IN ('REPAID', 'RECONCILIATION')),
        created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
        released_at      TIMESTAMPTZ,
        updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
        -- One reservation per invoice per program: this is the idempotency key.
        CONSTRAINT reservations_program_invoice_key UNIQUE (program_id, invoice_id),
        CONSTRAINT reservations_release_consistency CHECK (
          (status = 'ACTIVE' AND released_at IS NULL AND release_reason IS NULL) OR
          (status = 'RELEASED' AND released_at IS NOT NULL AND release_reason IS NOT NULL)
        )
      );

      CREATE INDEX reservations_active_idx ON reservations (program_id) WHERE status = 'ACTIVE';

      CREATE TABLE fx_rates (
        base_currency  TEXT            NOT NULL CHECK (base_currency ~ '^[A-Z]{3}$'),
        quote_currency TEXT            NOT NULL CHECK (quote_currency ~ '^[A-Z]{3}$'),
        -- Price of 1 unit of base_currency in quote_currency.
        rate           NUMERIC(20, 10) NOT NULL CHECK (rate > 0),
        as_of          TIMESTAMPTZ     NOT NULL,
        updated_at     TIMESTAMPTZ     NOT NULL DEFAULT now(),
        PRIMARY KEY (base_currency, quote_currency),
        CHECK (base_currency <> quote_currency)
      );

      -- Inbox for consumer idempotency: an event id is recorded in the same
      -- transaction as the event's effects.
      CREATE TABLE processed_events (
        event_id     TEXT PRIMARY KEY,
        event_type   TEXT        NOT NULL,
        processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `,
  },
];
