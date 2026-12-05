import type { MapDef } from "../MapLoader";
import { DUSTFALL_OUTPOST } from "./dustfallOutpost";
import { CINDER_FLATS } from "./cinderFlats";
import { KESTREL_YARD } from "./kestrelYard";
import { SALTPAN_GANTRY } from "./saltpanGantry";
import { BRENNHOLLOW } from "./brennhollow";
import { MORRO_AZUL } from "./morroAzul";
import { IRON_CROSSING } from "./ironCrossing";
import { GREYWATER } from "./greywater";

import { MAP_CATALOG } from "./catalog";

/** Lobby / mission metadata for a playable map, with its full definition. */
export type MapEntry = { id: string; name: string; blurb: string; survival: boolean; def: MapDef };

const DEFS: Record<string, MapDef> = Object.fromEntries(
  [DUSTFALL_OUTPOST, CINDER_FLATS, SALTPAN_GANTRY, BRENNHOLLOW, MORRO_AZUL, IRON_CROSSING, GREYWATER, KESTREL_YARD].map((d) => [d.id, d]),
);

/**
 * Map registry: every playable map by id, in catalog order. Survival maps
 * (with a `survival` layout) appear in the lobby's map select; missions refer
 * to maps by id. Add new maps here and to maps/catalog.ts.
 */
export const MAPS: MapEntry[] = MAP_CATALOG.map((m) => ({ id: m.id, name: m.name, blurb: m.blurb, survival: m.survival, def: DEFS[m.id] }));

export const SURVIVAL_MAPS = MAPS.filter((m) => m.survival);

export function getMap(id: string | undefined): MapDef | undefined {
  return id ? MAPS.find((m) => m.id === id)?.def : undefined;
}
