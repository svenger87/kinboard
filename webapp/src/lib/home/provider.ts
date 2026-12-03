/**
 * The home provider seam — RFC-013 §4.
 *
 * A family's smart home is Home Assistant or openHAB (§5: one at a time,
 * chosen with the `home_provider` setting, absent meaning Home Assistant).
 * Everything server-side that reads or drives a device goes through a
 * `HomeProvider`, built per family per request from the family's settings and
 * secret, never shared between families.
 *
 * **The shape on the wire is Home Assistant's.** A provider answers with
 * `HaState`s — `entity_id` as `<domain>.<id>`, a state string, attributes
 * under Home Assistant's names — and takes `domain`/`service` calls. For Home
 * Assistant that is the identity, so every request it receives is byte for
 * byte what it was before the seam; the openHAB adapter translates its items
 * into that shape and those calls into openHAB commands (RFC-013 §6.1). This
 * is the RFC's "raw" path taken for every card at once: the cards, the
 * catalogue, the danger gate and the assistant policy keep working unchanged
 * for both providers, and moving them onto provider-neutral kinds (§4.2,
 * §4.3) stays possible one card at a time later.
 *
 * Pure: no I/O, so the specs import it.
 */

import type { HaState } from "@/lib/home/ha-client";

export const HOME_PROVIDERS = ["ha", "openhab"] as const;
export type HomeProviderId = (typeof HOME_PROVIDERS)[number];

export function isHomeProviderId(value: unknown): value is HomeProviderId {
  return typeof value === "string" && (HOME_PROVIDERS as readonly string[]).includes(value);
}

/** The stored `home_provider` value as a provider; anything else, or nothing, is Home Assistant. */
export function homeProviderFromSetting(value: unknown): HomeProviderId {
  return isHomeProviderId(value) ? value : "ha";
}

export type HomeConnectionTest =
  | { ok: true; name: string; version: string }
  | { ok: false; error: string; status?: number };

export interface HomeProvider {
  readonly id: HomeProviderId;
  /** Asks the provider who it is. Never throws. */
  testConnection(): Promise<HomeConnectionTest>;
  /** Every device the provider offers, for pickers and the catalogue. */
  listStates(): Promise<HaState[]>;
  /** The given devices, in the order asked; one the provider does not know is absent. */
  getStates(ids: readonly string[]): Promise<Map<string, HaState>>;
  /** One device, or undefined when the provider does not know it. */
  getState(id: string): Promise<HaState | undefined>;
  /**
   * One action on one device. A network failure or timeout is
   * `{ ok: false, status: 0 }`: the action may or may not have happened.
   */
  callService(
    domain: string,
    service: string,
    entityId: string,
    data: Record<string, unknown>,
  ): Promise<{ ok: boolean; status: number }>;
}
