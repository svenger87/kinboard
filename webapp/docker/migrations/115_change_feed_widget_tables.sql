-- migrations/115_change_feed_widget_tables.sql — tickers, vehicles and media
-- players announce their changes like every other table a screen follows.
--
-- The three are configured in Settings and shown by widgets (the stonks
-- ticker, the vehicle card, the media player) that do not poll. Without the
-- change-feed trigger (migrations/084_change_feed.sql) a symbol added, a car
-- renamed or a player removed on the phone reached the wall screen only when
-- it reloaded, which on a kiosk can be weeks. The trigger announces only
-- `id` and the family (the payload's keep list has no entry for these
-- tables), so nothing in `config` ever leaves the database this way; each
-- screen refetches through its own token.
--
-- A trigger of its own on each table, not an entry in 084's loop: 084 is
-- checksummed and cannot change (e2e/realtime-change-feed.spec.ts reads
-- both shapes).
--
-- Additive and idempotent: DROP IF EXISTS / CREATE for each trigger, so a
-- second run lands on the same three. An older image ignores the
-- notifications for tables it does not follow.

BEGIN;
SELECT pg_advisory_xact_lock(hashtext('tiedenwerk.115_change_feed_widget_tables'));

DROP TRIGGER IF EXISTS tiedenwerk_change_feed ON public.tickers;
CREATE TRIGGER tiedenwerk_change_feed AFTER INSERT OR UPDATE OR DELETE ON public.tickers
  FOR EACH ROW EXECUTE FUNCTION public.tiedenwerk_notify_change();

DROP TRIGGER IF EXISTS tiedenwerk_change_feed ON public.vehicles;
CREATE TRIGGER tiedenwerk_change_feed AFTER INSERT OR UPDATE OR DELETE ON public.vehicles
  FOR EACH ROW EXECUTE FUNCTION public.tiedenwerk_notify_change();

DROP TRIGGER IF EXISTS tiedenwerk_change_feed ON public.media_players;
CREATE TRIGGER tiedenwerk_change_feed AFTER INSERT OR UPDATE OR DELETE ON public.media_players
  FOR EACH ROW EXECUTE FUNCTION public.tiedenwerk_notify_change();

COMMIT;
