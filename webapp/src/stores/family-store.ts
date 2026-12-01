import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import type { Family, Device, Person } from "@/types/database";

import { FAMILY_STORE_COOKIE, familyStoreCookieStorage } from "@/lib/family-store-cookie";

// Cookie-based storage that mimics localStorage API. It also finds the store
// under its old cookie name (until 2.0), so a device signed in before the
// rename stays signed in.
const cookieStorageApi = familyStoreCookieStorage();

interface FamilyState {
  // Current session
  family: Family | null;
  device: Device | null;
  people: Person[];

  // Actions
  setFamily: (family: Family | null) => void;
  setDevice: (device: Device | null) => void;
  setPeople: (people: Person[]) => void;
  clearSession: () => void;
}

export const useFamilyStore = create<FamilyState>()(
  persist(
    (set) => ({
      family: null,
      device: null,
      people: [],

      setFamily: (family) => set({ family }),
      setDevice: (device) => set({ device }),
      setPeople: (people) => set({ people }),
      clearSession: () => set({ family: null, device: null, people: [] }),
    }),
    {
      name: FAMILY_STORE_COOKIE,
      // Use cookie storage instead of localStorage so it's shared between PWAs
      storage: createJSONStorage(() => cookieStorageApi),
      partialize: (state) => ({
        family: state.family,
        device: state.device,
      }),
    }
  )
);
