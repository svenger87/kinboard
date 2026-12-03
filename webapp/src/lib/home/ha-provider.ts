/**
 * Home Assistant as a `HomeProvider` (RFC-013 §4.1): provider #1, and a
 * wrapper only. Every method is the `ha-client.ts` call that existed before
 * the seam, with the same URL, headers, body and limits, so nothing Home
 * Assistant receives changes (`e2e/home-provider.spec.ts` compares the
 * requests).
 */

import {
  callHaService,
  getHaConfig,
  getHaState,
  getHaStates,
  listHaStates,
  type HaIo,
} from "@/lib/home/ha-client";
import type { HomeProvider } from "@/lib/home/provider";

export function haProvider(familyId: string, io: HaIo = {}): HomeProvider {
  return {
    id: "ha",
    testConnection: () => getHaConfig(familyId, io),
    listStates: () => listHaStates(familyId, io),
    getStates: (ids) => getHaStates(familyId, ids, io),
    getState: (id) => getHaState(familyId, id, io),
    callService: (domain, service, entityId, data) => callHaService(familyId, domain, service, entityId, data, io),
  };
}
