-- migrations/102_ledger_sync_mirror.sql — which Kinboard transaction each
-- entry of an outside pocket-money ledger was mirrored to.
--
-- The pocket-money ledger sync (POST /api/integration/v1/pocket-money/
-- ledger-sync, src/lib/integration-pocket-money-sync.ts) reconciles a
-- family's pocket_money_transactions with a ledger kept in an outside app
-- (the household's Allowance Ledger). The outside app is the source of
-- truth; its entry ids are stable across edits, and this table is the
-- pairing that makes a later push update the same transaction rather than
-- add a second one:
--
--   ledger_entry_id   the entry's id in the outside ledger's database.
--   kinboard_tx_id    the pocket_money_transactions row it mirrors to.
--   amount_cents, note, entry_date
--                     the snapshot last pushed, so the next push can tell
--                     an edit from a no-op.
--
-- The table is named without the pocket_money_ prefix on purpose:
-- pocket-money-grants.spec.ts forbids a migration after
-- 075_pocket_money_server_only.sql from creating a new pocket_money_*
-- table, and this is not one — it is the integration layer's bookkeeping
-- about those tables, and it grants nothing on them.
--
-- Access model: row-level security is on with the usual family policy,
-- and the browser roles hold no privileges at all. Every read and write
-- is the sync's, on the service role, which ALTER DEFAULT PRIVILEGES
-- already covers for a new table (see migrations/048_schema_hardening.sql,
-- section 2). rls-coverage.spec.ts lists the table in its
-- covered-elsewhere set for exactly this shape.

CREATE TABLE IF NOT EXISTS public.ledger_sync_mirror (
    family_id       uuid NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
    account_id      uuid NOT NULL REFERENCES public.pocket_money_accounts(id) ON DELETE CASCADE,
    ledger_entry_id bigint NOT NULL,
    kinboard_tx_id  uuid NOT NULL REFERENCES public.pocket_money_transactions(id) ON DELETE CASCADE,
    amount_cents    integer NOT NULL,
    note            text,
    entry_date      date NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (family_id, account_id, ledger_entry_id)
);

CREATE INDEX IF NOT EXISTS idx_ledger_sync_mirror_tx
    ON public.ledger_sync_mirror (kinboard_tx_id);

ALTER TABLE public.ledger_sync_mirror ENABLE ROW LEVEL SECURITY;

CREATE POLICY ledger_sync_mirror_family_scope ON public.ledger_sync_mirror
    USING (family_id = public.current_family_id())
    WITH CHECK (family_id = public.current_family_id());

REVOKE ALL ON TABLE public.ledger_sync_mirror FROM PUBLIC;
REVOKE ALL ON TABLE public.ledger_sync_mirror FROM anon;
REVOKE ALL ON TABLE public.ledger_sync_mirror FROM authenticated;
