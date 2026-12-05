"use client";

import { createContext, useContext } from "react";
import type { PartyInfo } from "@/game/net/partyState";

export type { PartyInfo };

/**
 * The current party, for the friends panel (components/social): who's in it,
 * plus hooks to join a friend's party or start one to invite them into.
 * Provided by IronHorizonClient; small on purpose so it doesn't pull the
 * co-op screens into the lobby bundle.
 */
export type PartyContextValue = {
  /** null when not in a party (or still connecting). */
  party: PartyInfo | null;
  /** Why online parties are unavailable here, or null. */
  unavailable: string | null;
  /** Join a party by code (leaves the current one first). */
  joinParty: (code: string) => void;
  /** Start a private party (no-op when already in one). */
  createParty: () => void;
};

const PartyContext = createContext<PartyContextValue>({
  party: null,
  unavailable: "Parties aren't available here.",
  joinParty: () => {},
  createParty: () => {},
});

export const PartyProvider = PartyContext.Provider;

export function useParty(): PartyContextValue {
  return useContext(PartyContext);
}
