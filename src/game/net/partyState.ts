import { NET } from "./protocol";
import type { PeerMeta, RosterEntry } from "./transport";

/**
 * Party lobby rules, kept pure so they run in Node tests. Every decision here
 * is made from presence alone (the same list on every machine), so all peers
 * reach the same answer without talking to each other: who hosts, who is in,
 * whether a launch is genuine.
 */

export const PARTY = {
  MAX: NET.MAX_PLAYERS,
  /** A joiner waits this long for the host to let them in. */
  JOIN_TIMEOUT_MS: 6_000,
  /** No host for this long → the remaining peers elect one. */
  HOST_GRACE_MS: 3_000,
  /** A returning former host waits this long for presence before reclaiming the room. */
  CLAIM_SETTLE_MS: 1_500,
} as const;

/** Co-op wire version plus the asset hash: two builds only party up when both match. */
export function buildId(version: number = NET.VERSION, assets: string | undefined = process.env.NEXT_PUBLIC_ASSET_VERSION): string {
  return assets ? `${version}.${assets}` : String(version);
}
export const BUILD_ID = buildId();

/** Party summary for the friends panel and the URL. */
export type PartyInfo = { code: string; players: number; max: number; isHost: boolean; public: boolean; inMatch: boolean };

/** Older first: earlier joinedAt, then id. Every peer sorts the same way. */
export function bySeniority(a: Pick<PeerMeta, "joinedAt" | "id">, b: Pick<PeerMeta, "joinedAt" | "id">) {
  return a.joinedAt - b.joinedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * The host presence agrees on. Normally the most senior peer claiming the
 * role; while a host hands over (it names a successor in `handoff`), the
 * successor wins as soon as it claims, so the swap never flips back.
 */
export function currentHost(peers: readonly PeerMeta[]): PeerMeta | null {
  const claimers = peers.filter((p) => p.host).sort(bySeniority);
  for (const c of claimers) {
    const heir = c.handoff ? claimers.find((p) => p.id === c.handoff) : undefined;
    if (heir) return heir;
  }
  return claimers[0] ?? null;
}

/**
 * Who takes over when nobody hosts: a successor a stepping-down host named
 * (if they're still here), otherwise the most senior peer.
 */
export function electHost(peers: readonly PeerMeta[]): string | null {
  const here = new Set(peers.map((p) => p.id));
  const named = [...peers].sort(bySeniority).find((p) => p.handoff && here.has(p.handoff));
  if (named) return named.handoff!;
  const oldest = [...peers].sort(bySeniority)[0];
  return oldest?.id ?? null;
}

/**
 * Should this peer take the host role now? Immediately when it was named
 * successor or is the returning former host; otherwise only once the host
 * has been gone for the grace period and the election picks it.
 */
export function shouldClaimHost(o: { selfId: string; peers: readonly PeerMeta[]; hostGoneMs: number; formerHost?: boolean; graceMs?: number }): boolean {
  const h = currentHost(o.peers);
  // The host named us successor (the "lead" broadcast may have been lost).
  if (h) return h.id !== o.selfId && h.handoff === o.selfId;
  if (o.peers.some((p) => p.handoff === o.selfId)) return true;
  if (o.formerHost) return true;
  return o.hostGoneMs >= (o.graceMs ?? PARTY.HOST_GRACE_MS) && electHost(o.peers) === o.selfId;
}

/** Two peers claim host (a race, or a reclaim): the junior one steps down. */
export function shouldStepDown(selfId: string, peers: readonly PeerMeta[]): boolean {
  const h = currentHost(peers);
  return !!h && h.id !== selfId;
}

/**
 * The host's accepted roster. Keeps everyone already in (and, mid-match,
 * the match roster even while they reload), then lets newcomers in by
 * seniority until the room is full. Kicked players and other builds stay out.
 */
export function nextAccepted(o: {
  hostId: string;
  peers: readonly PeerMeta[];
  prev?: readonly string[];
  kicked?: readonly string[];
  /** Ids kept even while absent (the running match's roster). */
  hold?: readonly string[];
  build?: string;
  max?: number;
}): string[] {
  const max = o.max ?? PARTY.MAX;
  const build = o.build ?? BUILD_ID;
  const here = new Map(o.peers.map((p) => [p.id, p]));
  const kicked = new Set(o.kicked ?? []);
  const hold = new Set(o.hold ?? []);
  const out = [o.hostId];
  for (const id of o.prev ?? []) {
    if (out.length >= max) break;
    if (id === o.hostId || kicked.has(id) || out.includes(id)) continue;
    if (here.has(id) || hold.has(id)) out.push(id);
  }
  const newcomers = o.peers.filter((p) => !out.includes(p.id) && !kicked.has(p.id) && p.build === build).sort(bySeniority);
  for (const p of newcomers) {
    if (out.length >= max) break;
    out.push(p.id);
  }
  return out;
}

export type JoinVerdict =
  /** Still waiting for the host. */
  | "waiting"
  /** The host let us in. */
  | "joined"
  /** No host and we hosted this room before: take it back. */
  | "claim"
  /** The host runs another build. */
  | "version"
  | "kicked"
  | "full"
  | "not-found"
  /** The host is here but never let us in. */
  | "timeout"
  /** Main World: the squad launched while we were joining. */
  | "launched";

/** The join watchdog: what a joiner should do, from presence and elapsed time. */
export function joinVerdict(o: {
  selfId: string;
  peers: readonly PeerMeta[];
  elapsedMs: number;
  build?: string;
  timeoutMs?: number;
  max?: number;
  publicRoom?: boolean;
  formerHost?: boolean;
}): JoinVerdict {
  const timeout = o.timeoutMs ?? PARTY.JOIN_TIMEOUT_MS;
  const max = o.max ?? PARTY.MAX;
  const h = currentHost(o.peers.filter((p) => p.id !== o.selfId));
  if (!h) {
    if (o.formerHost && o.elapsedMs >= PARTY.CLAIM_SETTLE_MS) return "claim";
    if (o.elapsedMs < timeout) return "waiting";
    // Others but no host: the room is mid-migration, give it a moment longer.
    if (o.peers.some((p) => p.id !== o.selfId) && o.elapsedMs < timeout * 2) return "waiting";
    return "not-found";
  }
  if (h.build !== (o.build ?? BUILD_ID)) return "version";
  const room = h.room;
  if (room?.kicked?.includes(o.selfId)) return "kicked";
  // A host without an accepted list predates it; the build check already guards those.
  if (!room?.accepted || room.accepted.includes(o.selfId)) return "joined";
  if (o.publicRoom && room.status === "playing") return "launched";
  if (o.elapsedMs < timeout) return "waiting";
  return room.accepted.length >= max ? "full" : "timeout";
}

/** Who is in, who waits for a slot, who runs another build (host's view of presence). */
export function partyMembers(peers: readonly PeerMeta[], host: PeerMeta | null, build: string = BUILD_ID) {
  const accepted = host?.room?.accepted;
  const inParty: PeerMeta[] = [];
  const pending: PeerMeta[] = [];
  const mismatched: PeerMeta[] = [];
  for (const p of [...peers].sort(bySeniority)) {
    if (host && p.id === host.id) inParty.push(p);
    else if (p.build !== build) mismatched.push(p);
    else if (!accepted || accepted.includes(p.id)) inParty.push(p);
    else pending.push(p);
  }
  return { inParty, pending, mismatched };
}

/**
 * Launch roster: the host, then accepted players who are here, in accepted
 * order. Never more than max, and never anyone the host didn't let in, so
 * nobody is silently dropped at launch (an overflow joiner was already told
 * the room is full).
 */
export function launchRoster(hostId: string, peers: readonly PeerMeta[], accepted: readonly string[], max: number = PARTY.MAX): PeerMeta[] {
  const here = new Map(peers.map((p) => [p.id, p]));
  const ids = [hostId, ...accepted.filter((id) => id !== hostId)];
  const out: PeerMeta[] = [];
  for (const id of ids) {
    const p = here.get(id);
    if (p && out.length < max) out.push(p);
  }
  return out;
}

export function rosterEntries(list: readonly PeerMeta[]): RosterEntry[] {
  return list.map((p, slot) => ({ id: p.id, name: p.name, slot, operator: p.operator, look: p.look }));
}

/** Start rules: every other accepted player must be ready. */
export function startState(hostId: string, peers: readonly PeerMeta[], accepted: readonly string[], max: number = PARTY.MAX) {
  const roster = launchRoster(hostId, peers, accepted, max);
  const waiting = roster.filter((p) => p.id !== hostId && !p.ready).length;
  return { canStart: waiting === 0, waiting, players: roster.length };
}

/** Only the host presence agrees on may launch us, and only into a roster that includes us. */
export function acceptLaunch(l: unknown, selfId: string, peers: readonly PeerMeta[]): boolean {
  if (!l || typeof l !== "object") return false;
  const { hostId, roster, matchId } = l as { hostId?: unknown; roster?: unknown; matchId?: unknown };
  if (typeof hostId !== "string" || typeof matchId !== "string" || !Array.isArray(roster)) return false;
  const h = currentHost(peers);
  if (!h || h.id !== hostId || hostId === selfId) return false;
  return roster.some((r) => !!r && typeof r === "object" && (r as { id?: unknown }).id === selfId);
}

/** Host tools, sent on the "party" broadcast event. */
export type PartyControl = { t: "kick" | "lead"; id: string; from: string };

/** What a control message means for us, if it really came from the host. */
export function readControl(p: unknown, selfId: string, peers: readonly PeerMeta[]): "kicked" | "lead" | null {
  if (!p || typeof p !== "object") return null;
  const { t, id, from } = p as Partial<PartyControl>;
  if ((t !== "kick" && t !== "lead") || id !== selfId || typeof from !== "string") return null;
  if (currentHost(peers)?.id !== from) return null;
  return t === "kick" ? "kicked" : "lead";
}

/**
 * Two tabs on one account share a presence key. The older tab keeps the
 * seat; the newer one yields and says why instead of fighting over it.
 */
export function duplicateTabVerdict(self: Pick<PeerMeta, "joinedAt" | "tab">, others: readonly Pick<PeerMeta, "joinedAt" | "tab">[]): "keep" | "yield" {
  const mine = self.tab ?? "";
  for (const o of others) {
    const theirs = o.tab ?? "";
    if (theirs === mine) continue;
    if (o.joinedAt < self.joinedAt || (o.joinedAt === self.joinedAt && theirs < mine)) return "yield";
  }
  return "keep";
}

/** Path that drops you into a party after sign-in. */
export const partyPath = (code: string, base = "/play/iron-horizon") => `${base}?room=${encodeURIComponent(code)}`;
