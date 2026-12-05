import type { OperatorId } from "../survival/config";
import { NET, type HostEvent, type JoinRequestPayload, type SnapshotPayload } from "./protocol";
import type { NetTransport, PeerMeta, RoomSettings, RosterEntry } from "./transport";

/**
 * Late join and match-end reasons, for the lobby. No Three.js in here: the
 * lobby imports it statically, while CoopSurvivalNet loads with the engine.
 *
 * Flow: the joiner's lobby calls requestLateJoin(); the host's net admits
 * them into a free slot (automatically, or through the lobby's
 * onJoinRequest → net.admit) and announces the roster in its snapshots; the
 * helper hands back a launch with the joiner in the roster, and the lobby
 * starts the game exactly like a rejoin.
 */

/** Why a match ended under a client (shown by the lobby). */
export type NetEndReason = "host-left" | "host-lost";

export const NET_END_TEXT: Record<NetEndReason, string> = {
  "host-left": "Host left: back to the party lobby.",
  "host-lost": "Lost connection to the host: back to the party lobby.",
};

/** Same shape as coop-game's CoopLaunch. */
export type MatchLaunch = { matchId: string; roster: RosterEntry[]; settings: RoomSettings; hostId: string };

export type HostRoom = NonNullable<PeerMeta["room"]>;

/**
 * Where the local player stands with the host's match:
 *  - "member": in the roster (launch or rejoin straight away);
 *  - "open": a match is running and has (or may have) a free slot: offer "Join match";
 *  - "full": four players, all still here;
 *  - "none": no match running.
 * `present` (the presence list) lets slots of players who left count as free,
 * as the host counts them; the host's answer is the one that matters.
 */
export function matchJoinState(room: HostRoom | undefined, selfId: string, present?: readonly PeerMeta[]): "member" | "open" | "full" | "none" {
  if (!room || room.status !== "playing" || !room.matchId || !Array.isArray(room.roster)) return "none";
  if (room.roster.some((r) => r.id === selfId)) return "member";
  if (room.roster.length < NET.MAX_PLAYERS) return "open";
  if (present && room.roster.some((r) => !present.some((p) => p.id === r.id))) return "open";
  return "full";
}

/** A launch for the local player from the host's presence, when they're in its roster. */
export function launchFromRoom(host: PeerMeta | undefined, selfId: string): MatchLaunch | null {
  const room = host?.room;
  if (!host || !room || room.status !== "playing" || !room.matchId || !Array.isArray(room.roster)) return null;
  if (!room.roster.some((r) => r.id === selfId)) return null;
  return { matchId: room.matchId, roster: room.roster, settings: room, hostId: host.id };
}

const OPERATOR_ID = /^[a-z][a-z0-9_-]{0,23}$/;

/** A roster from the wire, or null when it isn't one. */
export function parseRoster(raw: unknown): RosterEntry[] | null {
  if (!Array.isArray(raw) || raw.length > NET.MAX_PLAYERS) return null;
  const out: RosterEntry[] = [];
  const slots = new Set<number>();
  for (const e of raw) {
    if (!e || typeof e !== "object") return null;
    const { id, name, slot, operator, look } = e as Record<string, unknown>;
    if (typeof id !== "string" || !id || typeof name !== "string") return null;
    if (typeof slot !== "number" || !Number.isInteger(slot) || slot < 0 || slot >= NET.MAX_PLAYERS || slots.has(slot)) return null;
    slots.add(slot);
    out.push({
      id, name: name.slice(0, 24), slot,
      operator: (typeof operator === "string" && OPERATOR_ID.test(operator) ? operator : "ridge") as OperatorId,
      ...(look !== undefined ? { look: look as RosterEntry["look"] } : {}),
    });
  }
  return out;
}

export type LateJoinOptions = {
  /** Resend the request this often until admitted (ms). */
  retryMs?: number;
};

/**
 * Joiner: ask the host for a slot in its running match and wait for the
 * answer. Resends every `retryMs` (requests are idempotent on the host) and
 * watches both the host's snapshots (roster event) and its presence
 * (`room.roster`). Calls `onAdmitted` once with a launch that has us in the
 * roster, then stops. Returns a cancel function.
 */
export function requestLateJoin(
  transport: NetTransport,
  host: PeerMeta,
  onAdmitted: (launch: MatchLaunch) => void,
  opts: LateJoinOptions = {},
): () => void {
  const room = host.room;
  if (!room?.matchId) return () => {};
  const matchId = room.matchId;
  const selfId = transport.selfId;
  let done = false;
  const offs: (() => void)[] = [];
  const stop = () => {
    done = true;
    clearInterval(timer);
    for (const off of offs) off();
    offs.length = 0;
  };
  const admitted = (roster: RosterEntry[]) => {
    if (done || !roster.some((r) => r.id === selfId)) return;
    stop();
    onAdmitted({ matchId, roster, settings: room, hostId: host.id });
  };
  const ask = () => {
    const req: JoinRequestPayload = { m: matchId, f: selfId, j: 1 };
    transport.send("s", req);
  };
  offs.push(transport.on("snap", (p) => {
    const sp = p as SnapshotPayload & { m?: string };
    if (!sp || sp.m !== matchId || sp.f !== host.id || !Array.isArray(sp.e)) return;
    for (const ev of sp.e as HostEvent[]) {
      if (ev?.k !== "roster") continue;
      const r = parseRoster(ev.r);
      if (r) admitted(r);
    }
  }));
  offs.push(transport.onPresence((list) => {
    const h = list.find((m) => m.id === host.id);
    if (h?.room?.matchId === matchId && Array.isArray(h.room.roster)) {
      const r = parseRoster(h.room.roster);
      if (r) admitted(r);
    }
  }));
  const timer = setInterval(ask, opts.retryMs ?? 1000);
  ask();
  return stop;
}
