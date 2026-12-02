-- migrations/107_integration_sync.sql — full-state sync through the
-- Integration API, with guards: a pocket-money ledger kept in an outside
-- app, and a shopping list kept in an outside app (#648, #651).
--
-- Both endpoints take the outside app's FULL state and make Tiedenwerk
-- match it. A full-state push is only as safe as what it is allowed to
-- touch, so the rules live here, in one transaction per push, and not in
-- the route:
--
--   * Owned rows only. A push changes or removes only rows it created
--     itself or explicitly adopted, remembered in a pairing table. A row a
--     family member booked or added on a screen, the allowance and interest
--     the server books, a redeemed request, an item from Bring!: never
--     touched.
--   * No absolute balances. Every money movement is book_pocket_money()
--     (migrations/063_pocket_money_booking.sql) or its reversal below, both
--     moving the balance by a delta under the account's row lock and never
--     below zero. A push and the allowance cron overlapping both keep
--     their part.
--   * One push, one transaction, serialised per family by an advisory lock:
--     it applies whole or not at all, and two pushes never interleave.
--   * Dry run: the same code runs and is rolled back (a subtransaction),
--     so what it reports is exactly what a real push would do.
--   * Mass-removal guard: a push that would remove more than a few owned
--     rows, or all of them, or that sends an account with no entries, is
--     refused unless the caller says `allow_mass_delete`.
--   * Every applied push that changed something leaves a row in
--     integration_sync_runs (token, counts), kept 90 days.
--
-- Tables (all server-only: row-level security on, the family policy for
-- form's sake, and nothing for anon or authenticated — the service role
-- reads and writes them; rls-matrix.spec.ts lists them as SERVER_ONLY):
--
--   ledger_sync_mirror      which pocket_money_transactions row an outside
--                           ledger entry is, and the entry as last pushed
--                           (so the next push can tell an edit from a
--                           no-op). `adopted` marks a row that existed
--                           before the sync and was taken over on a strict
--                           match — only a row a parent could have booked by
--                           hand (pocket_money_hand_booked()). A push may
--                           change its note and day, never its type or
--                           amount, and never reverses it: an entry the
--                           ledger drops only releases it.
--   shopping_sync_items     which shopping_items row an outside list's item
--                           is, per caller-chosen `source`, and the item as
--                           last pushed: a tick made on the board survives
--                           until the outside app itself changes the item.
--   integration_sync_runs   the audit of applied pushes.
--
-- Deleting the transaction or the shopping item deletes its pairing
-- (ON DELETE CASCADE): what a family member removes on a screen is simply
-- no longer owned, and the next push adds the entry afresh.
--
-- Functions (SECURITY INVOKER, EXECUTE for service_role only):
--
--   reverse_pocket_money_transaction(family, transaction, manual_only)
--       deletes one transaction and moves the balance (and
--       lifetime_saved_cents, by what the booking added) back by exactly
--       its amount, never below zero. With manual_only it refuses anything
--       a parent could not have booked by hand: interest, allowance, an
--       adjustment, a withdrawal for a goal or an approved withdrawal
--       request, and an entry a ledger sync owns.
--   book_pocket_money_dated(…, created_at)
--       book_pocket_money() plus the entry's own date, in one call.
--   ledger_sync_apply(…) / shopping_sync_apply(…)
--       the two full-state pushes.
--
-- pocket-money-grants.spec.ts lets a migration after 075 name the
-- pocket_money_* tables only if it grants nothing to a browser role and
-- creates no pocket_money_* table; this one grants to service_role alone.
--
-- Additive and idempotent: IF NOT EXISTS, DROP POLICY IF EXISTS, CREATE OR
-- REPLACE. One transaction under a lock, so two runners can't interleave.

BEGIN;
SELECT pg_advisory_xact_lock(hashtext('tiedenwerk.107_integration_sync'));

-- ── tables ──────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.ledger_sync_mirror (
    family_id       uuid NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
    account_id      uuid NOT NULL REFERENCES public.pocket_money_accounts(id) ON DELETE CASCADE,
    ledger_entry_id bigint NOT NULL,
    transaction_id  uuid NOT NULL REFERENCES public.pocket_money_transactions(id) ON DELETE CASCADE,
    amount_cents    integer NOT NULL,
    note            text,
    entry_date      date NOT NULL,
    auto            boolean NOT NULL DEFAULT false,
    adopted         boolean NOT NULL DEFAULT false,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (family_id, account_id, ledger_entry_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS ledger_sync_mirror_transaction
    ON public.ledger_sync_mirror (transaction_id);

CREATE TABLE IF NOT EXISTS public.shopping_sync_items (
    family_id        uuid NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
    source           text NOT NULL CHECK (length(source) BETWEEN 1 AND 100),
    external_id      text NOT NULL CHECK (length(external_id) BETWEEN 1 AND 300),
    shopping_item_id uuid NOT NULL REFERENCES public.shopping_items(id) ON DELETE CASCADE,
    name             text NOT NULL,
    checked          boolean NOT NULL DEFAULT false,
    adopted          boolean NOT NULL DEFAULT false,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (family_id, source, external_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS shopping_sync_items_item
    ON public.shopping_sync_items (shopping_item_id);

CREATE TABLE IF NOT EXISTS public.integration_sync_runs (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    family_id   uuid NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
    kind        text NOT NULL CHECK (kind IN ('ledger', 'shopping')),
    token_id    uuid,
    token_name  text,
    counts      jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS integration_sync_runs_family
    ON public.integration_sync_runs (family_id, created_at);

ALTER TABLE public.ledger_sync_mirror ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shopping_sync_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.integration_sync_runs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ledger_sync_mirror_family_scope ON public.ledger_sync_mirror;
CREATE POLICY ledger_sync_mirror_family_scope ON public.ledger_sync_mirror
    USING (family_id = public.current_family_id())
    WITH CHECK (family_id = public.current_family_id());
DROP POLICY IF EXISTS shopping_sync_items_family_scope ON public.shopping_sync_items;
CREATE POLICY shopping_sync_items_family_scope ON public.shopping_sync_items
    USING (family_id = public.current_family_id())
    WITH CHECK (family_id = public.current_family_id());
DROP POLICY IF EXISTS integration_sync_runs_family_scope ON public.integration_sync_runs;
CREATE POLICY integration_sync_runs_family_scope ON public.integration_sync_runs
    USING (family_id = public.current_family_id())
    WITH CHECK (family_id = public.current_family_id());

REVOKE ALL ON TABLE public.ledger_sync_mirror FROM PUBLIC;
REVOKE ALL ON TABLE public.shopping_sync_items FROM PUBLIC;
REVOKE ALL ON TABLE public.integration_sync_runs FROM PUBLIC;
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ledger_sync_mirror', 'shopping_sync_items', 'integration_sync_runs'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon', t);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM authenticated', t);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.ledger_sync_mirror TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.shopping_sync_items TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.integration_sync_runs TO service_role;
  END IF;
END $$;

-- ── what a parent could have booked by hand ─────────────────────────────────
--
-- A deposit or a withdrawal that is not a goal's and not an approved
-- withdrawal request's (decide_pocket_money_withdrawal() books in the same
-- transaction it marks the request, so both carry the same now()). The one
-- definition both the reversal (manual_only) and the ledger sync's adoption
-- use, so the two can't drift: interest, the allowance, adjustments and
-- redemptions are never reversed by hand and never adopted by a sync.
CREATE OR REPLACE FUNCTION public.pocket_money_hand_booked(p_txn public.pocket_money_transactions)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT p_txn.type IN ('manual_deposit', 'withdrawal')
     AND p_txn.related_goal_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM public.pocket_money_withdrawal_requests r
                      WHERE r.account_id = p_txn.account_id AND r.status = 'approved'
                        AND r.parent_decided_at = p_txn.created_at
                        AND r.amount_cents = -p_txn.amount_cents);
$$;

-- ── one transaction, reversed ───────────────────────────────────────────────
--
-- Answers jsonb:
--   { ok: true, balance_cents, transaction: {…the deleted row…} }
--   { ok: false, error: 'not_found' }            no such transaction in this family
--   { ok: false, error: 'not_reversible' }       manual_only, and not a hand booking
--   { ok: false, error: 'ledger_sync' }          manual_only, and a ledger sync owns it
--   { ok: false, error: 'insufficient_funds' }   the money is already spent; nothing changed
CREATE OR REPLACE FUNCTION public.reverse_pocket_money_transaction(
  p_family_id UUID,
  p_transaction_id UUID,
  p_manual_only BOOLEAN DEFAULT true
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_txn public.pocket_money_transactions;
  v_account public.pocket_money_accounts;
  v_balance INTEGER;
BEGIN
  SELECT t.* INTO v_txn
    FROM public.pocket_money_transactions t
    JOIN public.pocket_money_accounts a ON a.id = t.account_id
   WHERE t.id = p_transaction_id AND a.family_id = p_family_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_found');
  END IF;

  -- The account's row lock first, as every booking takes it, then the row
  -- again: a reversal racing another one of the same row finds it gone.
  SELECT * INTO v_account FROM public.pocket_money_accounts WHERE id = v_txn.account_id FOR UPDATE;
  SELECT * INTO v_txn FROM public.pocket_money_transactions WHERE id = p_transaction_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_found');
  END IF;

  IF p_manual_only THEN
    IF NOT public.pocket_money_hand_booked(v_txn) THEN
      RETURN jsonb_build_object('ok', false, 'error', 'not_reversible');
    END IF;
    IF EXISTS (SELECT 1 FROM public.ledger_sync_mirror m WHERE m.transaction_id = v_txn.id) THEN
      RETURN jsonb_build_object('ok', false, 'error', 'ledger_sync');
    END IF;
  END IF;

  UPDATE public.pocket_money_accounts
     SET balance_cents = balance_cents - v_txn.amount_cents,
         lifetime_saved_cents = GREATEST(0, lifetime_saved_cents
           - CASE WHEN v_txn.amount_cents > 0 AND v_txn.type <> 'adjustment' THEN v_txn.amount_cents ELSE 0 END)
   WHERE id = v_txn.account_id
     AND balance_cents - v_txn.amount_cents >= 0
  RETURNING balance_cents INTO v_balance;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'insufficient_funds');
  END IF;

  DELETE FROM public.pocket_money_transactions WHERE id = v_txn.id;
  RETURN jsonb_build_object('ok', true, 'balance_cents', v_balance, 'transaction', to_jsonb(v_txn));
END;
$$;

-- ── one booking, on its own day ─────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.book_pocket_money_dated(
  p_family_id UUID,
  p_account_id UUID,
  p_amount_cents INTEGER,
  p_type TEXT,
  p_note TEXT,
  p_created_at TIMESTAMPTZ
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_result JSONB;
  v_txn public.pocket_money_transactions;
BEGIN
  v_result := public.book_pocket_money(p_family_id, p_account_id, p_amount_cents, p_type, p_note);
  IF NOT (v_result->>'ok')::BOOLEAN OR p_created_at IS NULL THEN
    RETURN v_result;
  END IF;
  UPDATE public.pocket_money_transactions
     SET created_at = p_created_at
   WHERE id = (v_result->'transaction'->>'id')::UUID
  RETURNING * INTO v_txn;
  RETURN v_result || jsonb_build_object('transaction', to_jsonb(v_txn));
END;
$$;

-- ── the ledger push ─────────────────────────────────────────────────────────
--
-- p_accounts: [{ account_id, entries: [{ entry_id, amount_cents, note,
-- entry_date, auto }] }], already checked for shape by the route
-- (lib/integration-pocket-money-sync.ts). p_time_zone: the family's zone;
-- an entry is dated noon of its day there.
--
-- Answers jsonb:
--   { ok: true, dry_run, adopted, inserted, updated, deleted, released,
--     unchanged, ambiguous: [{account_id, entry_ids}], accounts: [{account_id,
--     balance_cents, adopted, inserted, updated, deleted, released, owned}] }
--   (deleted: rows the sync booked, reversed; released: adopted rows left
--   as they are and no longer paired)
--   { ok: false, error: 'adopted_amount', account_id, entry_id }
--                                           an adopted row's amount would
--                                           change; nothing changed
--   { ok: false, error: 'unknown_account', account_id }
--   { ok: false, error: 'mass_delete', accounts: [{account_id, reason,
--     removing, owned}] }                     nothing changed
--   { ok: false, error: 'insufficient_funds', account_id }   nothing changed
CREATE OR REPLACE FUNCTION public.ledger_sync_apply(
  p_family_id UUID,
  p_time_zone TEXT,
  p_accounts JSONB,
  p_dry_run BOOLEAN DEFAULT false,
  p_allow_mass_delete BOOLEAN DEFAULT false,
  p_token_id UUID DEFAULT NULL,
  p_token_name TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  -- A ledger loses an entry now and then; it does not lose several.
  c_max_removals CONSTANT INTEGER := 5;
  v_account JSONB;
  v_account_id UUID;
  v_entries JSONB;
  v_owned INTEGER;
  v_removing INTEGER;
  v_refusals JSONB := '[]'::jsonb;
  v_result JSONB;
  v_ops JSONB;
  v_op JSONB;
  v_booked JSONB;
  v_new_tx UUID;
  e RECORD;
  m public.ledger_sync_mirror;
  t public.pocket_money_transactions;
  v_type TEXT;
  v_book_type TEXT;
  v_adopt JSONB;
  v_amb JSONB;
  v_ambiguous JSONB := '[]'::jsonb;
  v_summaries JSONB := '[]'::jsonb;
  n_adopted INTEGER; n_inserted INTEGER; n_updated INTEGER; n_deleted INTEGER; n_unchanged INTEGER; n_released INTEGER;
  t_adopted INTEGER := 0; t_inserted INTEGER := 0; t_updated INTEGER := 0; t_deleted INTEGER := 0; t_unchanged INTEGER := 0;
  t_released INTEGER := 0;
  v_balance INTEGER;
BEGIN
  PERFORM now() AT TIME ZONE p_time_zone;  -- an unknown zone raises here

  -- Every account is the family's, or nothing happens.
  FOR v_account IN SELECT value FROM jsonb_array_elements(p_accounts) LOOP
    IF NOT EXISTS (SELECT 1 FROM public.pocket_money_accounts
                    WHERE id = (v_account->>'account_id')::UUID AND family_id = p_family_id) THEN
      RETURN jsonb_build_object('ok', false, 'error', 'unknown_account', 'account_id', v_account->>'account_id');
    END IF;
  END LOOP;

  -- One push per family at a time, and every account's row lock in one
  -- order, so a push and a cron booking queue rather than deadlock.
  PERFORM pg_advisory_xact_lock(hashtextextended('tiedenwerk.ledger_sync:' || p_family_id::text, 0));
  PERFORM 1 FROM public.pocket_money_accounts
    WHERE id IN (SELECT (value->>'account_id')::UUID FROM jsonb_array_elements(p_accounts))
    ORDER BY id FOR UPDATE;

  -- The guard, before anything is written.
  FOR v_account IN SELECT value FROM jsonb_array_elements(p_accounts) LOOP
    v_account_id := (v_account->>'account_id')::UUID;
    v_entries := v_account->'entries';
    SELECT count(*) INTO v_owned FROM public.ledger_sync_mirror
     WHERE family_id = p_family_id AND account_id = v_account_id;
    SELECT count(*) INTO v_removing FROM public.ledger_sync_mirror mm
     WHERE mm.family_id = p_family_id AND mm.account_id = v_account_id
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_entries) x
                        WHERE (x.value->>'entry_id')::BIGINT = mm.ledger_entry_id);
    IF NOT p_allow_mass_delete THEN
      IF jsonb_array_length(v_entries) = 0 THEN
        v_refusals := v_refusals || jsonb_build_object('account_id', v_account_id, 'reason', 'no_entries',
                                                       'removing', v_removing, 'owned', v_owned);
      ELSIF v_removing > 0 AND (v_removing = v_owned OR v_removing > c_max_removals
                                OR (v_removing > 1 AND v_removing * 4 > v_owned)) THEN
        v_refusals := v_refusals || jsonb_build_object('account_id', v_account_id, 'reason', 'too_many_removals',
                                                       'removing', v_removing, 'owned', v_owned);
      END IF;
    END IF;
  END LOOP;
  IF jsonb_array_length(v_refusals) > 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'mass_delete', 'accounts', v_refusals, 'dry_run', p_dry_run);
  END IF;

  BEGIN
    FOR v_account IN SELECT value FROM jsonb_array_elements(p_accounts) ORDER BY value->>'account_id' LOOP
      v_account_id := (v_account->>'account_id')::UUID;
      v_entries := v_account->'entries';
      v_ops := '[]'::jsonb;
      n_adopted := 0; n_inserted := 0; n_updated := 0; n_deleted := 0; n_unchanged := 0; n_released := 0;

      -- Adoption, strictly: an entry no row is paired with takes over a row
      -- no sync owns only when amount, type and day all match, and only
      -- when as many such entries as such rows exist (then they are
      -- indistinguishable, and are paired in order). Anything else is
      -- inserted, and named in `ambiguous` when rows of that key exist.
      WITH pending AS (
        SELECT (x.value->>'entry_id')::BIGINT AS entry_id,
               (x.value->>'amount_cents')::INTEGER AS amount_cents,
               CASE WHEN (x.value->>'auto')::BOOLEAN THEN 'allowance'
                    WHEN (x.value->>'amount_cents')::INTEGER >= 0 THEN 'manual_deposit'
                    ELSE 'withdrawal' END AS type,
               (x.value->>'entry_date')::DATE AS day
          FROM jsonb_array_elements(v_entries) x
         WHERE NOT EXISTS (SELECT 1 FROM public.ledger_sync_mirror mm
                            WHERE mm.family_id = p_family_id AND mm.account_id = v_account_id
                              AND mm.ledger_entry_id = (x.value->>'entry_id')::BIGINT)
      ), entries AS (
        SELECT p.*, row_number() OVER w AS rn, count(*) OVER (PARTITION BY amount_cents, type, day) AS n
          FROM pending p WINDOW w AS (PARTITION BY amount_cents, type, day ORDER BY entry_id)
      ), candidates AS (
        SELECT tx.id, tx.amount_cents, tx.type, (tx.created_at AT TIME ZONE p_time_zone)::DATE AS day,
               row_number() OVER (PARTITION BY tx.amount_cents, tx.type, (tx.created_at AT TIME ZONE p_time_zone)::DATE
                                  ORDER BY tx.created_at, tx.id) AS rn,
               count(*) OVER (PARTITION BY tx.amount_cents, tx.type, (tx.created_at AT TIME ZONE p_time_zone)::DATE) AS n
          FROM public.pocket_money_transactions tx
         WHERE tx.account_id = v_account_id
           AND NOT EXISTS (SELECT 1 FROM public.ledger_sync_mirror mm WHERE mm.transaction_id = tx.id)
           AND public.pocket_money_hand_booked(tx)
           AND (tx.amount_cents, tx.type, (tx.created_at AT TIME ZONE p_time_zone)::DATE)
               IN (SELECT amount_cents, type, day FROM pending)
      )
      SELECT (SELECT coalesce(jsonb_object_agg(en.entry_id::TEXT, c.id), '{}'::jsonb)
                FROM entries en JOIN candidates c
                  ON c.amount_cents = en.amount_cents AND c.type = en.type AND c.day = en.day
                 AND c.rn = en.rn AND c.n = en.n),
             (SELECT coalesce(jsonb_agg(en.entry_id ORDER BY en.entry_id), '[]'::jsonb)
                FROM entries en
               WHERE EXISTS (SELECT 1 FROM candidates c
                              WHERE c.amount_cents = en.amount_cents AND c.type = en.type AND c.day = en.day
                                AND c.n <> en.n))
        INTO v_adopt, v_amb;
      IF jsonb_array_length(v_amb) > 0 THEN
        v_ambiguous := v_ambiguous || jsonb_build_object('account_id', v_account_id, 'entry_ids', v_amb);
      END IF;

      FOR e IN SELECT (x.value->>'entry_id')::BIGINT AS entry_id,
                      (x.value->>'amount_cents')::INTEGER AS amount_cents,
                      NULLIF(x.value->>'note', '') AS note,
                      (x.value->>'entry_date')::DATE AS entry_date,
                      (x.value->>'auto')::BOOLEAN AS auto
                 FROM jsonb_array_elements(v_entries) x ORDER BY 1 LOOP
        v_type := CASE WHEN e.auto THEN 'allowance' WHEN e.amount_cents >= 0 THEN 'manual_deposit' ELSE 'withdrawal' END;
        SELECT * INTO m FROM public.ledger_sync_mirror
         WHERE family_id = p_family_id AND account_id = v_account_id AND ledger_entry_id = e.entry_id;
        IF FOUND THEN
          IF m.amount_cents = e.amount_cents AND m.note IS NOT DISTINCT FROM e.note
             AND m.entry_date = e.entry_date AND m.auto = e.auto THEN
            n_unchanged := n_unchanged + 1;
            CONTINUE;
          END IF;
          SELECT * INTO t FROM public.pocket_money_transactions WHERE id = m.transaction_id;
          -- An adopted row keeps its type; the sync's own follow the entry.
          v_book_type := CASE WHEN m.adopted THEN t.type ELSE v_type END;
          IF t.amount_cents = e.amount_cents AND t.type = v_book_type THEN
            UPDATE public.pocket_money_transactions
               SET note = e.note, created_at = (e.entry_date + TIME '12:00') AT TIME ZONE p_time_zone
             WHERE id = t.id;
            UPDATE public.ledger_sync_mirror
               SET amount_cents = e.amount_cents, note = e.note, entry_date = e.entry_date, auto = e.auto, updated_at = now()
             WHERE family_id = p_family_id AND account_id = v_account_id AND ledger_entry_id = e.entry_id;
          ELSIF m.adopted THEN
            -- An adopted row was booked by someone, not by the sync: its
            -- money is never moved by a push. Change it on the board.
            v_result := jsonb_build_object('ok', false, 'error', 'adopted_amount', 'account_id', v_account_id,
                                           'entry_id', e.entry_id, 'dry_run', p_dry_run);
            RAISE EXCEPTION 'ledger sync refused' USING ERRCODE = 'TWREF';
          ELSE
            -- A new amount is a new booking: the old one reversed, the new
            -- one booked, each through the functions that move balances.
            v_ops := v_ops
              || jsonb_build_object('op', 'reverse', 'tx', t.id, 'delta', -t.amount_cents)
              || jsonb_build_object('op', 'book', 'entry_id', e.entry_id, 'amount', e.amount_cents, 'type', v_book_type,
                                    'note', e.note, 'date', e.entry_date, 'auto', e.auto, 'delta', e.amount_cents);
          END IF;
          n_updated := n_updated + 1;
        ELSIF v_adopt ? e.entry_id::TEXT THEN
          INSERT INTO public.ledger_sync_mirror
            (family_id, account_id, ledger_entry_id, transaction_id, amount_cents, note, entry_date, auto, adopted)
          VALUES (p_family_id, v_account_id, e.entry_id, (v_adopt->>e.entry_id::TEXT)::UUID,
                  e.amount_cents, e.note, e.entry_date, e.auto, true);
          -- Taken over as it stands: amount, type and day already match,
          -- and nothing about the row is rewritten. Later edits in the
          -- ledger follow it (keeping its type).
          n_adopted := n_adopted + 1;
        ELSE
          v_ops := v_ops || jsonb_build_object('op', 'book', 'entry_id', e.entry_id, 'amount', e.amount_cents, 'type', v_type,
                                               'note', e.note, 'date', e.entry_date, 'auto', e.auto, 'delta', e.amount_cents);
          n_inserted := n_inserted + 1;
        END IF;
      END LOOP;

      -- Entries the ledger no longer has: their own rows go, nothing else.
      FOR m IN SELECT * FROM public.ledger_sync_mirror mm
                WHERE mm.family_id = p_family_id AND mm.account_id = v_account_id
                  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_entries) x
                                   WHERE (x.value->>'entry_id')::BIGINT = mm.ledger_entry_id) LOOP
        IF m.adopted THEN
          -- Only rows the sync booked are ever reversed; an adopted row
          -- stays as it was booked, and is simply no longer the sync's.
          DELETE FROM public.ledger_sync_mirror
           WHERE family_id = p_family_id AND account_id = v_account_id AND ledger_entry_id = m.ledger_entry_id;
          n_released := n_released + 1;
        ELSE
          SELECT * INTO t FROM public.pocket_money_transactions WHERE id = m.transaction_id;
          v_ops := v_ops || jsonb_build_object('op', 'reverse', 'tx', t.id, 'delta', -t.amount_cents);
          n_deleted := n_deleted + 1;
        END IF;
      END LOOP;

      -- Money in before money out, so a push that ends at or above zero
      -- never dips below it on the way.
      FOR v_op IN SELECT value FROM jsonb_array_elements(v_ops) ORDER BY (value->>'delta')::INTEGER DESC LOOP
        IF v_op->>'op' = 'reverse' THEN
          v_booked := public.reverse_pocket_money_transaction(p_family_id, (v_op->>'tx')::UUID, false);
        ELSE
          v_booked := public.book_pocket_money_dated(
            p_family_id, v_account_id, (v_op->>'amount')::INTEGER, v_op->>'type', v_op->>'note',
            ((v_op->>'date')::DATE + TIME '12:00') AT TIME ZONE p_time_zone);
          IF (v_booked->>'ok')::BOOLEAN THEN
            v_new_tx := (v_booked->'transaction'->>'id')::UUID;
            INSERT INTO public.ledger_sync_mirror
              (family_id, account_id, ledger_entry_id, transaction_id, amount_cents, note, entry_date, auto, adopted)
            VALUES (p_family_id, v_account_id, (v_op->>'entry_id')::BIGINT, v_new_tx, (v_op->>'amount')::INTEGER,
                    v_op->>'note', (v_op->>'date')::DATE, (v_op->>'auto')::BOOLEAN, false)
            ON CONFLICT (family_id, account_id, ledger_entry_id) DO UPDATE
              SET transaction_id = EXCLUDED.transaction_id, amount_cents = EXCLUDED.amount_cents,
                  note = EXCLUDED.note, entry_date = EXCLUDED.entry_date, auto = EXCLUDED.auto,
                  adopted = false, updated_at = now();
          END IF;
        END IF;
        IF NOT (v_booked->>'ok')::BOOLEAN THEN
          v_result := jsonb_build_object('ok', false, 'error', coalesce(v_booked->>'error', 'failed'),
                                         'account_id', v_account_id, 'dry_run', p_dry_run);
          RAISE EXCEPTION 'ledger sync refused' USING ERRCODE = 'TWREF';
        END IF;
      END LOOP;

      SELECT balance_cents INTO v_balance FROM public.pocket_money_accounts WHERE id = v_account_id;
      SELECT count(*) INTO v_owned FROM public.ledger_sync_mirror WHERE family_id = p_family_id AND account_id = v_account_id;
      v_summaries := v_summaries || jsonb_build_object(
        'account_id', v_account_id, 'balance_cents', v_balance, 'owned', v_owned,
        'adopted', n_adopted, 'inserted', n_inserted, 'updated', n_updated, 'deleted', n_deleted, 'unchanged', n_unchanged,
        'released', n_released);
      t_adopted := t_adopted + n_adopted; t_inserted := t_inserted + n_inserted; t_updated := t_updated + n_updated;
      t_deleted := t_deleted + n_deleted; t_unchanged := t_unchanged + n_unchanged; t_released := t_released + n_released;
    END LOOP;

    v_result := jsonb_build_object(
      'ok', true, 'dry_run', p_dry_run,
      'adopted', t_adopted, 'inserted', t_inserted, 'updated', t_updated, 'deleted', t_deleted, 'unchanged', t_unchanged,
      'released', t_released,
      'ambiguous', v_ambiguous, 'accounts', v_summaries);

    IF p_dry_run THEN
      RAISE EXCEPTION 'dry run' USING ERRCODE = 'TWDRY';
    END IF;
  EXCEPTION
    WHEN SQLSTATE 'TWDRY' OR SQLSTATE 'TWREF' THEN
      -- Everything in the block is undone; v_result says what it found.
      RETURN v_result;
  END;

  IF t_adopted + t_inserted + t_updated + t_deleted + t_released > 0 THEN
    INSERT INTO public.integration_sync_runs (family_id, kind, token_id, token_name, counts)
    VALUES (p_family_id, 'ledger', p_token_id, p_token_name,
            v_result - 'ok' - 'dry_run' - 'accounts' - 'ambiguous');
    DELETE FROM public.integration_sync_runs
     WHERE family_id = p_family_id AND created_at < now() - INTERVAL '90 days';
  END IF;
  RETURN v_result;
END;
$$;

-- ── the shopping push ───────────────────────────────────────────────────────
--
-- p_items: [{ external_id, name, checked }] in the outside app's order,
-- checked for shape by the route (lib/integration-shopping-sync.ts).
-- p_source names the outside app; items are owned per (family, source).
-- p_adopt: an item no row is paired with may take over ONE unticked-or-not
-- row of the same name that no sync owns and Bring! does not link — only
-- when exactly one such row exists. Off unless the caller asks.
--
-- An owned item is changed only when the push differs from what was last
-- pushed for it, so a tick made on the board stays until the outside app
-- changes that item itself. Nothing is renamed by position.
--
-- Answers jsonb:
--   { ok: true, dry_run, adopted, inserted, updated, deleted, unchanged, owned }
--   { ok: false, error: 'mass_delete', removing, owned }    nothing changed
CREATE OR REPLACE FUNCTION public.shopping_sync_apply(
  p_family_id UUID,
  p_source TEXT,
  p_items JSONB,
  p_dry_run BOOLEAN DEFAULT false,
  p_allow_mass_delete BOOLEAN DEFAULT false,
  p_adopt BOOLEAN DEFAULT false,
  p_token_id UUID DEFAULT NULL,
  p_token_name TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  -- RFC "integration API" §4 Phase 2: at most 20 removals per push, and
  -- never a whole list of more than five at once, without the flag.
  c_max_removals CONSTANT INTEGER := 20;
  c_whole_list CONSTANT INTEGER := 5;
  v_owned INTEGER;
  v_removing INTEGER;
  v_result JSONB;
  i RECORD;
  m public.shopping_sync_items;
  v_row UUID;
  v_adopting BOOLEAN;
  v_count INTEGER;
  v_base TIMESTAMPTZ := clock_timestamp();
  n_adopted INTEGER := 0; n_inserted INTEGER := 0; n_updated INTEGER := 0; n_deleted INTEGER := 0; n_unchanged INTEGER := 0;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('tiedenwerk.shopping_sync:' || p_family_id::text, 0));

  SELECT count(*) INTO v_owned FROM public.shopping_sync_items WHERE family_id = p_family_id AND source = p_source;
  SELECT count(*) INTO v_removing FROM public.shopping_sync_items s
   WHERE s.family_id = p_family_id AND s.source = p_source
     AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_items) x WHERE x.value->>'external_id' = s.external_id);
  IF NOT p_allow_mass_delete AND v_removing > 0
     AND (v_removing > c_max_removals OR (v_removing = v_owned AND v_owned > c_whole_list)) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'mass_delete', 'removing', v_removing, 'owned', v_owned,
                              'dry_run', p_dry_run);
  END IF;

  BEGIN
    FOR i IN SELECT x.value->>'external_id' AS external_id, x.value->>'name' AS name,
                    (x.value->>'checked')::BOOLEAN AS checked, x.ordinality AS pos
               FROM jsonb_array_elements(p_items) WITH ORDINALITY x ORDER BY x.ordinality LOOP
      SELECT * INTO m FROM public.shopping_sync_items
       WHERE family_id = p_family_id AND source = p_source AND external_id = i.external_id;
      IF FOUND THEN
        IF m.name = i.name AND m.checked = i.checked THEN
          n_unchanged := n_unchanged + 1;
          CONTINUE;
        END IF;
        UPDATE public.shopping_items
           SET name = CASE WHEN m.name IS DISTINCT FROM i.name THEN i.name ELSE name END,
               checked = CASE WHEN m.checked IS DISTINCT FROM i.checked THEN i.checked ELSE checked END
         WHERE id = m.shopping_item_id AND family_id = p_family_id;
        UPDATE public.shopping_sync_items SET name = i.name, checked = i.checked, updated_at = now()
         WHERE family_id = p_family_id AND source = p_source AND external_id = i.external_id;
        n_updated := n_updated + 1;
        CONTINUE;
      END IF;

      v_row := NULL;
      IF p_adopt THEN
        SELECT count(*), min(si.id::TEXT)::UUID INTO v_count, v_row
          FROM public.shopping_items si
         WHERE si.family_id = p_family_id
           AND lower(btrim(si.name)) = lower(btrim(i.name))
           AND si.bring_item_id IS NULL
           AND NOT EXISTS (SELECT 1 FROM public.shopping_sync_items s WHERE s.shopping_item_id = si.id);
        IF v_count <> 1 THEN v_row := NULL; END IF;
      END IF;

      v_adopting := v_row IS NOT NULL;
      IF v_adopting THEN
        UPDATE public.shopping_items SET checked = i.checked WHERE id = v_row AND checked IS DISTINCT FROM i.checked;
        n_adopted := n_adopted + 1;
      ELSE
        -- In the pushed order on the board (newest first): the first item
        -- gets the latest stamp.
        INSERT INTO public.shopping_items (family_id, name, checked, created_at)
        VALUES (p_family_id, i.name, i.checked, v_base - (i.pos * INTERVAL '1 millisecond'))
        RETURNING id INTO v_row;
        n_inserted := n_inserted + 1;
      END IF;
      INSERT INTO public.shopping_sync_items (family_id, source, external_id, shopping_item_id, name, checked, adopted)
      VALUES (p_family_id, p_source, i.external_id, v_row, i.name, i.checked, v_adopting);
    END LOOP;

    -- Items the outside app no longer has: its own rows go, nothing else.
    DELETE FROM public.shopping_items si
     USING public.shopping_sync_items s
     WHERE s.shopping_item_id = si.id AND s.family_id = p_family_id AND s.source = p_source
       AND si.family_id = p_family_id
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_items) x WHERE x.value->>'external_id' = s.external_id);
    GET DIAGNOSTICS n_deleted = ROW_COUNT;

    SELECT count(*) INTO v_owned FROM public.shopping_sync_items WHERE family_id = p_family_id AND source = p_source;
    v_result := jsonb_build_object(
      'ok', true, 'dry_run', p_dry_run, 'adopted', n_adopted, 'inserted', n_inserted, 'updated', n_updated,
      'deleted', n_deleted, 'unchanged', n_unchanged, 'owned', v_owned);
    IF p_dry_run THEN
      RAISE EXCEPTION 'dry run' USING ERRCODE = 'TWDRY';
    END IF;
  EXCEPTION
    WHEN SQLSTATE 'TWDRY' THEN
      RETURN v_result;
  END;

  IF n_adopted + n_inserted + n_updated + n_deleted > 0 THEN
    INSERT INTO public.integration_sync_runs (family_id, kind, token_id, token_name, counts)
    VALUES (p_family_id, 'shopping', p_token_id, p_token_name,
            v_result - 'ok' - 'dry_run' || jsonb_build_object('source', p_source));
    DELETE FROM public.integration_sync_runs
     WHERE family_id = p_family_id AND created_at < now() - INTERVAL '90 days';
  END IF;
  RETURN v_result;
END;
$$;

DO $$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.pocket_money_hand_booked(public.pocket_money_transactions)',
    'public.reverse_pocket_money_transaction(UUID, UUID, BOOLEAN)',
    'public.book_pocket_money_dated(UUID, UUID, INTEGER, TEXT, TEXT, TIMESTAMPTZ)',
    'public.ledger_sync_apply(UUID, TEXT, JSONB, BOOLEAN, BOOLEAN, UUID, TEXT)',
    'public.shopping_sync_apply(UUID, TEXT, JSONB, BOOLEAN, BOOLEAN, BOOLEAN, UUID, TEXT)'
  ] LOOP
    EXECUTE 'REVOKE ALL ON FUNCTION ' || f || ' FROM PUBLIC';
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      EXECUTE 'REVOKE ALL ON FUNCTION ' || f || ' FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
      EXECUTE 'REVOKE ALL ON FUNCTION ' || f || ' FROM authenticated';
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.pocket_money_hand_booked(public.pocket_money_transactions) TO service_role;
    GRANT EXECUTE ON FUNCTION public.reverse_pocket_money_transaction(UUID, UUID, BOOLEAN) TO service_role;
    GRANT EXECUTE ON FUNCTION public.book_pocket_money_dated(UUID, UUID, INTEGER, TEXT, TEXT, TIMESTAMPTZ) TO service_role;
    GRANT EXECUTE ON FUNCTION public.ledger_sync_apply(UUID, TEXT, JSONB, BOOLEAN, BOOLEAN, UUID, TEXT) TO service_role;
    GRANT EXECUTE ON FUNCTION public.shopping_sync_apply(UUID, TEXT, JSONB, BOOLEAN, BOOLEAN, BOOLEAN, UUID, TEXT) TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
