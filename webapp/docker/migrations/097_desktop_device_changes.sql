-- RFC-025: a wall-screen flag or assigned layout changed in Settings must
-- reach an already-running desktop app through the family change feed.
-- Device heartbeats update other columns frequently, so only these changes
-- are announced. The existing function emits the device id, then each screen
-- refetches its own row under its normal session and row-level security.
DROP TRIGGER IF EXISTS kinboard_change_feed ON public.devices;
CREATE TRIGGER kinboard_change_feed
AFTER INSERT OR DELETE OR UPDATE OF is_kiosk, layout_id ON public.devices
FOR EACH ROW EXECUTE FUNCTION public.kinboard_notify_change();
