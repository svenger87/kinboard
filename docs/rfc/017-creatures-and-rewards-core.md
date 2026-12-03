# RFC-017 — Creatures and rewards outside pocket money

| | |
|---|---|
| **Status** | Implemented: shipped in 1.13.0 — step 1 #370 (rc.14), step 2 #371 (rc.15), the shop (step 3) #375 (rc.16), mood (step 4) #369 (rc.14); prices and stage thresholds per family #480 (1.16.0). Step 5 (dropping the old `pocket_money_accounts` columns) prepared: the app stops reading and writing them after 1.52.0-rc.2 (#686); the drop itself waits until that is the oldest release a rollback can land on, §7 |
| **Depends on** | RFC-016 (drawn creatures), #353 (points mode, rewards), #361 (server-only writes) |
| **Decisions taken** | 2026-10-06 by the maintainer, §2 |

## 1. Why

RFC-016 made each child's avatar a drawn creature that grows, moves, reacts
when a task is ticked off, and can be dressed by the child. It all still lives
on the child's *pocket-money account*: the species, the style, the look and the
stage are columns of `pocket_money_accounts`, and the rewards a child buys with
task points hang off that account too.

That no longer fits. The creature grows with **task points**, which every
family has, and the pocket-money page is just one place to see it. A family
that never uses pocket money should still be able to give a child a creature.
They should also be able to run rewards ("an hour of Minecraft for 50 points")
without setting up euro accounts.

## 2. Decisions

1. **A creature is switched on per child, by a parent.** It's not automatic.
   Settings → *Creatures & rewards* (Kreaturen & Belohnungen) has a switch per
   child, behind the settings PIN. Children without one see nothing of it.
2. **Points, rewards and the shop become core.** They no longer need the
   pocket-money plugin. Pocket money keeps the euros: allowance, interest,
   goals and withdrawals.
3. **The creature grows with task points by default.** Where the pocket-money
   plugin is on and the child has an account, a parent can choose *grows with
   saved money* instead, per child, as today's money mode does.

## 3. Data

### 3.1 `creatures`, one row per child that has one

| Column | |
|---|---|
| `person_id` | primary key, references `people` (deleted with the person) |
| `family_id` | for RLS, references `families` |
| `species`, `style`, `look` | as on the account today (RFC-016) |
| `best_tier`, `last_seen_tier` | as today; `best_tier` only climbs, capped at 8 |
| `grows_with` | `points` (default) or `money` |
| `shop_enabled` | default true |
| `created_at`, `updated_at` | |

A row means the creature is on. Switching it off deletes nothing: an
`enabled` flag keeps the creature, so switching it back on returns the same
creature at the same stage.

### 3.2 Rewards and purchases move from the account to the person

- `point_rewards` is already per family and stays as it is.
- `point_redemptions.account_id` becomes `person_id`.
- `point_purchases` (the shop, §5) is per person from the start.
- A child's points balance is per person:
  earned (`todo_point_awards`) − approved redemptions − purchases,
  never below zero, with pending redemptions held. Pocket money's euros are
  not involved.

### 3.3 Migration

1. Create `creatures`.
2. For every `pocket_money_accounts` row whose child has a drawn style, a
   look, a non-default species, or `reward_mode='points'`, create the
   creature with the account's values, `enabled=true`, and
   `grows_with = (reward_mode='points' ? 'points' : 'money')`. Classic
   dragons on accounts that never touched any of this get a creature too,
   since they have one today.
3. Re-key `point_redemptions` from account to person, using the account's
   `person_id`.
4. Leave the old account columns in place for one release (read-only, no
   longer written), then drop them in a later migration. This keeps a rollback
   to rc.13 working.

All idempotent, server-only writes as #361, and sorted before the
pocket-money revoke migration. The RLS and grants guards cover the new
tables.

## 4. Where the creatures live

| Place | What |
|---|---|
| **Dashboard widget "Creatures"** (new) | Every child's creature side by side, reacting live when a task is ticked (#367), with mood. The wall display's main place for them |
| **Tasks page** | The child's creature beside their name or column, cheering on their own ticks |
| **Child's profile** (family widget) | The creature, the points balance, a way to rewards and the shop |
| **Rewards page** `/rewards` (Belohnungen, new nav item) | Per child: the creature large, its stages, "Change look", the shop, the rewards to redeem, the balance |
| **Pocket-money page** | Still shows the creature next to the money, for families that use both |

The pocket-money widget keeps showing euros. The creature moves to its own
widget, so a family can have either or both on the dashboard.

## 5. The shop

As drafted in the mood/cosmetics plan: about twenty items (hats, glasses,
neckwear, backgrounds), drawn in code for every creature and style. The child
buys directly, with no PIN, from their own points. A parent can turn the shop
off per child and sees what was bought. Buying never shrinks the creature,
because the stage follows points earned. The worn items are slots in `look`,
and only owned items can be worn.

## 6. What stays where

| | Before | After |
|---|---|---|
| Creature (species, style, look, stage) | pocket-money account | `creatures`, per child |
| "Grows with" | `reward_mode` on the account | `creatures.grows_with` (money only offered with pocket money on) |
| Rewards catalogue | pocket-money settings | Settings → Creatures & rewards |
| Redemptions | per account | per child |
| Approving a redemption | settings PIN | unchanged |
| Euros, allowance, interest, goals, withdrawals | pocket money | unchanged |

## 7. Steps

1. **Data move**: `creatures`, the redemption re-key, reads switched over, and
   the settings page. No visible change for an existing family, apart from
   the new settings page.
2. **Surfaces**: the Creatures widget, the tasks page, the profile, the
   `/rewards` page with its nav item.
3. **Shop** (§5).
4. **Mood** is already in progress and moves with the creature; it does not
   depend on where the data lives.
5. A later release drops the old account columns.

   **What it drops.** On `pocket_money_accounts`: `avatar_species`,
   `avatar_style`, `avatar_look`, `best_tier`, `last_seen_tier`,
   `reward_mode`, with their CHECKs and the `best_tier` trigger and its
   function. On `point_redemptions`: `account_id` and the
   `point_redemptions_fill_keys` trigger that keeps it in step. The
   functions that exist only for them: `creatures_from_accounts()` and the
   account-keyed wrappers `point_account_totals()` and
   `request_point_redemption()`.

   **Why not at once (checked 2026-12-03).** A rollback runs the previous
   image on the new schema, so the drop has to wait until no image a
   rollback can land on touches these columns. 1.51.0 and 1.52.0-rc.2 still
   do, in the restore: the export is `select *`, so every backup carries
   them, and their `/api/import` writes them back onto the account and calls
   `creatures_from_accounts()` for a backup older than this RFC. On a
   dropped schema that restore fails on the first account row, and their
   demo seed fails the same way. Nothing else reads or writes them: no
   screen, no API route, no assistant tool, not the Home Assistant
   integration.

   **The order.** First a release whose import takes the columns off the
   account rows and derives an old backup's creatures itself, before
   anything is written, and whose demo seed writes `creatures` (#686, the
   first release after 1.52.0-rc.2). Then, once that release is the stable and the oldest image a
   rollback can land on, a migration drops the list above, `IF EXISTS`
   throughout, with `schema-expectations.json` and `database.generated.ts`
   following, and the specs that seed creatures through the account or test
   070/072/073 against these columns rewritten. Dry runs on 2026-12-03 of
   that drop, twice each, on a copy of the dev database and on a copy of the
   household's nightly dump: the columns and functions gone, every other
   table's row count unchanged, every child's account already has its
   creature.

## 8. Answered 2026-10-06

1. **The Rewards page appears in the navigation only once a child in the
   family has a creature.** A family that never switches one on never sees it.
2. **A child's own device opens straight to their creature.** Devices gain an
   optional *Belongs to* person under Settings → Devices. A device that belongs
   to a child with a creature starts on that child's Rewards page instead of
   the dashboard. A kiosk ignores this, since it's the family's screen. This is
   part of step 2.
