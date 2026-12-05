/**
 * Lightweight map catalog: ids, names and blurbs only, no layout data. The
 * lobby imports this; the full MapDefs (maps/registry.ts) load with the
 * engine or the mode picker. A test keeps it in step with the registry.
 */
export type MapInfo = {
  id: string;
  name: string;
  blurb: string;
  /** Appears in the lobby's survival map select. */
  survival: boolean;
  /** Playable in co-op survival rooms. */
  coop: boolean;
};

export const MAP_CATALOG: readonly MapInfo[] = [
  { id: "dustfall-outpost", name: "Dustfall Outpost", survival: true, coop: true, blurb: "Walled farm outpost under grey skies. Tight gates, a watchtower and a container stack." },
  { id: "cinder-flats", name: "Cinder Flats Refinery", survival: true, coop: false, blurb: "Desert oil-field yard: tank farm, pump jacks and pipe runs around a control shack. Long lanes, low cover." },
  { id: "saltpan-gantry", name: "Saltpan Gantry", survival: true, coop: true, blurb: "Sun-baked gravel works around a towering rusted gantry. Climb the conveyor ramp for the high ground; containers and silos below." },
  { id: "brennhollow", name: "Brennhollow", survival: true, coop: true, blurb: "Shelled hillside village: stone houses, a statue square and a burning manor. Tight streets, gardens and courtyards." },
  { id: "morro-azul", name: "Morro Azul", survival: true, coop: true, blurb: "Huge hillside favela: stacked brick houses up to five storeys, rooftop firefights, narrow becos, a walled futsal court. Climb inside for the high ground." },
  { id: "iron-crossing", name: "Iron Crossing", survival: false, coop: false, blurb: "Mission map: a three-span truss bridge over the Vellen gorge, the town of Brask on the south rim and a fortified bridgehead to the north." },
  { id: "greywater", name: "Greywater Depot", survival: false, coop: false, blurb: "Mission map: a wired supply depot in a misty valley at night, with watchtowers, a vehicle checkpoint and a two-level command house by the river." },
  { id: "kestrel-yard", name: "Kestrel Yard", survival: false, coop: false, blurb: "Walled training yard and firing range." },
];

export const SURVIVAL_MAP_INFO = MAP_CATALOG.filter((m) => m.survival);
export const COOP_MAP_INFO = MAP_CATALOG.filter((m) => m.coop);

export const mapInfo = (id: string | undefined) => (id ? MAP_CATALOG.find((m) => m.id === id) : undefined);
