"use client";

import {
  DoorOpen,
  DoorClosed,
  Eye,
  EyeOff,
  Droplets,
  AlertTriangle,
  Lock,
  Unlock,
  Flame,
  Snowflake,
  PlugZap,
  Home,
  Sun,
  Moon,
  Volume2,
  VolumeX,
  Vibrate,
  BatteryLow,
  BatteryFull,
} from "lucide-react";
import type { HAEntity, RoomEntity } from "@/types/home-assistant";
import { formatDistanceToNow } from "date-fns";
import { binarySensorStateKey } from "@/lib/ha-entity-display";
import { useTranslations } from "next-intl";
import { useDateFnsLocale } from "@/hooks/use-intl-locale";

interface BinarySensorDisplayItemProps {
  roomEntity: RoomEntity;
  entity: HAEntity;
}

// Get icon based on device class and state
function getBinarySensorIcon(
  deviceClass: string | undefined,
  state: string
): React.ComponentType<{ className?: string }> {
  const isOn = state === "on";

  switch (deviceClass) {
    case "door":
    case "garage_door":
      return isOn ? DoorOpen : DoorClosed;

    case "window":
      return isOn ? DoorOpen : DoorClosed;

    case "motion":
    case "occupancy":
    case "presence":
      return isOn ? Eye : EyeOff;

    case "moisture":
    case "water":
      return Droplets;

    case "smoke":
    case "gas":
    case "carbon_monoxide":
      return AlertTriangle;

    case "lock":
      return isOn ? Unlock : Lock;

    case "heat":
      return Flame;

    case "cold":
      return Snowflake;

    case "plug":
    case "power":
      return PlugZap;

    case "light":
      return isOn ? Sun : Moon;

    case "sound":
      return isOn ? Volume2 : VolumeX;

    case "vibration":
      return Vibrate;

    case "battery":
    case "battery_charging":
      return isOn ? BatteryLow : BatteryFull;

    case "safety":
    case "problem":
    case "tamper":
      return AlertTriangle;

    default:
      return Home;
  }
}

// Get color based on device class and state.
//
// The motion/presence branch was already on the semantic tokens and its
// siblings were not — one function, two colour systems. The rest now match:
// alert for a triggered safety sensor, light for a door left open, on for a
// safe/closed state, off for inactive-but-reachable. Fixed hexes ignored
// light/dark, the monthly accent and the alternate palettes.
function getBinarySensorColor(
  deviceClass: string | undefined,
  state: string
): { bg: string; text: string } {
  const isOn = state === "on";
  const tint = (token: string) => ({
    bg: `hsl(var(--${token}) / 0.12)`,
    text: `hsl(var(--${token}))`,
  });

  // Safety-related sensors - solid alert when triggered, so it reads across a room
  if (
    [
      "smoke",
      "gas",
      "carbon_monoxide",
      "moisture",
      "water",
      "safety",
      "problem",
      "tamper",
    ].includes(deviceClass || "")
  ) {
    return isOn
      ? { bg: "hsl(var(--state-alert))", text: "hsl(var(--destructive-foreground))" }
      : tint("state-on");
  }

  // Door/window sensors
  if (["door", "window", "garage_door", "lock"].includes(deviceClass || "")) {
    return isOn ? tint("state-light") : tint("state-on");
  }

  // Motion/presence sensors
  if (["motion", "occupancy", "presence"].includes(deviceClass || "")) {
    return isOn ? tint("state-cool") : tint("state-off");
  }

  // Default
  return isOn ? tint("primary") : tint("state-off");
}

export function BinarySensorDisplayItem({
  roomEntity,
  entity,
}: BinarySensorDisplayItemProps) {
  const tState = useTranslations("homeAutomation.entityState");
  const tBinary = useTranslations("homeAutomation.binarySensorState");
  const dateLocale = useDateFnsLocale();
  const isUnavailable =
    entity.state === "unavailable" || entity.state === "unknown";
  const label = roomEntity.display_name || entity.name;
  const deviceClass = entity.attributes.device_class as string | undefined;

  const Icon = getBinarySensorIcon(deviceClass, entity.state);
  const colors = isUnavailable
    ? { bg: "hsl(var(--muted))", text: "hsl(var(--muted-foreground))" }
    : getBinarySensorColor(deviceClass, entity.state);

  const stateLabel = isUnavailable
    ? tState("unavailable")
    : tBinary(binarySensorStateKey(deviceClass, entity.state));

  // Format time since last change
  let timeSince = "";
  try {
    if (entity.last_changed && !isUnavailable) {
      timeSince = formatDistanceToNow(new Date(entity.last_changed), {
        addSuffix: true,
        locale: dateLocale,
      });
    }
  } catch {
    // Ignore date parsing errors
  }

  // Safety sensors get special styling when triggered
  const isSafetyAlert =
    entity.state === "on" &&
    [
      "smoke",
      "gas",
      "carbon_monoxide",
      "moisture",
      "water",
      "safety",
      "problem",
      "tamper",
    ].includes(deviceClass || "");

  return (
    <div
      className={`rounded-xl border p-3 transition-all ${
        isUnavailable ? "opacity-50" : ""
      } ${isSafetyAlert ? "border-state-alert animate-pulse" : "bg-card"}`}
      style={
        isSafetyAlert ? { backgroundColor: colors.bg } : undefined
      }
    >
      <div className="flex items-center gap-3">
        <div
          className="p-2 rounded-lg"
          style={{ backgroundColor: colors.bg, color: colors.text }}
        >
          {/* eslint-disable-next-line react-hooks/static-components -- getBinarySensorIcon() hands back one of a fixed set of module-level icons, never a new component */}
          <Icon className="size-4" />
        </div>

        <div className="flex-1 min-w-0">
          <p className="font-medium text-sm truncate">{label}</p>
          <p className="text-xs text-muted-foreground truncate">
            {timeSince || (deviceClass ? deviceClass.replace("_", " ") : tState("sensorFallback"))}
          </p>
        </div>

        <div className="text-right shrink-0">
          <p
            className={`font-semibold text-sm ${
              isSafetyAlert ? "text-white" : ""
            }`}
            style={{ color: isSafetyAlert ? undefined : colors.text }}
          >
            {stateLabel}
          </p>
        </div>
      </div>
    </div>
  );
}
