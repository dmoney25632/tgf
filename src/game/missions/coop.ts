import { getMission } from "./campaign";

/**
 * Missions playable in co-op: everything except escorts (the VIP is a host-side
 * AI squadmate that clients don't replicate). Kept free of map data so the
 * lobby can import it.
 */
export const coopMission = (id: string | undefined) => {
  const m = id ? getMission(id) : undefined;
  return m && !m.objectives.some((o) => o.kind === "escort") ? m : undefined;
};
