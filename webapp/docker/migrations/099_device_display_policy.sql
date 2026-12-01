-- migrations/099_device_display_policy.sql — a wall screen's display rules
-- (RFC-025 §7.2).
--
--   devices.display_policy   { night?: "off"|"clock"|"normal", from?: "HH:MM",
--                              to?: "HH:MM", dayOffAfter?: seconds|null },
--                            or NULL for the defaults. Every field left out
--                            follows the family: the night clock when the
--                            screensaver's night is on (else display off), the
--                            family's bedtime, 30 s without presence when the
--                            device has a presence sensor (else always on).
--                            src/lib/desktop-display-policy.ts reads it.
--
-- Set under Settings -> Devices; the webapp hands it to the desktop app, which
-- switches the display natively. So the rules live on the server, and nobody
-- has to go to the wall PC to change them.
--
-- WHO MAY WRITE IT. Only the server: PUT /api/devices/[id]/display, behind
-- the settings PIN. No grant to the browser roles: 077_device_owner.sql
-- narrowed their INSERT and UPDATE on devices to named columns and this one
-- is not among them, so one screen cannot switch another's display off.
-- Readable like the rest of the row (RLS: the family's devices).
--
-- Live updates: a running app must learn of a change without a reload, so the
-- change feed trigger of 097_desktop_device_changes.sql now also fires on
-- this column and on has_presence_sensor (which decides the day's default).
-- Neither is written by the heartbeat.
--
-- Additive and idempotent: ADD COLUMN IF NOT EXISTS, and the trigger dropped
-- and created again. An older image never reads the column.

ALTER TABLE public.devices
  ADD COLUMN IF NOT EXISTS display_policy JSONB;

COMMENT ON COLUMN public.devices.display_policy IS
  'A wall screen''s display rules (RFC-025 §7.2), or NULL for the defaults. '
  'Written only by the server (PUT /api/devices/[id]/display, settings PIN); the '
  'browser roles have no INSERT or UPDATE privilege on this column.';

DROP TRIGGER IF EXISTS kinboard_change_feed ON public.devices;
CREATE TRIGGER kinboard_change_feed
AFTER INSERT OR DELETE OR UPDATE OF is_kiosk, layout_id, has_presence_sensor, display_policy ON public.devices
FOR EACH ROW EXECUTE FUNCTION public.kinboard_notify_change();
