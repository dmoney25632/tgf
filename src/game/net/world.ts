import type { NetTransport, PeerMeta } from "./transport";

/**
 * Main World matchmaking. Hosts of public squads advertise themselves in the
 * presence of one shared directory channel (`coop:WORLD`; the letter O is not
 * a room-code character, so no party can collide with it). "Join World"
 * reads the directory, joins the fullest open squad still in its lobby, or
 * opens a new public squad when none has room.
 */
export const WORLD_CHANNEL = "WORLD";
/** Public squads launch this long after opening (or right away when full). */
export const WORLD_COUNTDOWN_MS = 20_000;
/** Longest we listen to the directory before deciding (it usually answers with its first presence sync). */
export const WORLD_SCAN_MS = 1_600;
/** A freshly opened squad looks at the directory once more after this long, to merge into an older one. */
export const WORLD_RECHECK_MS = 2_500;

export type WorldListing = {
  /** Host's player id (presence key). */
  id: string;
  code: string;
  players: number;
  status: "lobby" | "playing";
  /** When the listing's lobby opened (ms epoch). */
  openedAt: number;
};

/** Presence payloads must be PeerMeta-shaped for the transports; listings ride along. */
export const listingMeta = (l: WorldListing) => l as unknown as PeerMeta;

export function readListings(t: NetTransport, selfId: string): WorldListing[] {
  return (t.peers() as unknown as Partial<WorldListing>[]).filter(
    (l): l is WorldListing =>
      typeof l.code === "string" && typeof l.id === "string" && l.id !== selfId && typeof l.players === "number" && (l.status === "lobby" || l.status === "playing"),
  );
}

const joinable = (l: WorldListing, maxPlayers: number, now: number) => l.status === "lobby" && l.players < maxPlayers && now - l.openedAt < WORLD_COUNTDOWN_MS - 2_000;

/**
 * Every squad worth trying, best first: fullest open lobby (fills squads),
 * then the one that launches soonest. Joiners fall through the list when a
 * squad launches or fills while they join.
 */
export function rankWorldRooms(list: WorldListing[], maxPlayers: number, now = Date.now(), skip: ReadonlySet<string> = new Set()): WorldListing[] {
  return list
    .filter((l) => joinable(l, maxPlayers, now) && !skip.has(l.code))
    .sort((a, b) => b.players - a.players || a.openedAt - b.openedAt || (a.code < b.code ? -1 : 1));
}

export function pickWorldRoom(list: WorldListing[], maxPlayers: number, now = Date.now()): WorldListing | null {
  return rankWorldRooms(list, maxPlayers, now)[0] ?? null;
}

/**
 * Two players who scan an empty directory at once both open a squad. On the
 * recheck the younger squad (later openedAt, then code) folds into the older
 * one, but only while its host is still alone, so nobody gets stranded.
 */
export function worldMergeTarget(list: WorldListing[], mine: Pick<WorldListing, "code" | "openedAt" | "players">, maxPlayers: number, now = Date.now()): WorldListing | null {
  if (mine.players > 1) return null;
  const older = (l: WorldListing) => l.openedAt < mine.openedAt || (l.openedAt === mine.openedAt && l.code < mine.code);
  return rankWorldRooms(list.filter((l) => l.code !== mine.code && older(l)), maxPlayers, now)[0] ?? null;
}

/** Resolves on the transport's first presence sync, or after `maxMs` if none comes. */
export function firstSync(t: Pick<NetTransport, "onPresence">, maxMs: number = WORLD_SCAN_MS): Promise<void> {
  return new Promise((resolve) => {
    let off: (() => void) | null = null;
    const done = () => {
      clearTimeout(timer);
      off?.();
      off = null;
      resolve();
    };
    const timer = setTimeout(done, maxMs);
    off = t.onPresence(() => done());
  });
}
