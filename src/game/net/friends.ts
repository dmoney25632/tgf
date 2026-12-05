import { Emitter, normalizeRoomCode } from "./transport";

/**
 * Friends, friend presence and party invites. Two implementations:
 * - SupabaseFriends (friendsSupabase.ts): RPCs from 20261205000000_friends.sql,
 *   presence on private Realtime topics 'user:<id>'.
 * - LocalFriends (below): DEV ONLY. Every other open tab of this browser shows
 *   up as a "nearby (dev)" friend over a BroadcastChannel, so invite and join
 *   can be tried without a Supabase project.
 */

export type FriendActivity = "online" | "in_party" | "in_match";

/** What a player publishes about themselves (and what friends see). */
export type FriendPresence = {
  state: FriendActivity;
  /** Room code, when in a party friends may join. */
  partyCode?: string;
  players: number;
  max: number;
  /** Build id, so the UI can warn about joining a different build. */
  build?: string;
};

export type Friend = {
  id: string;
  callsign: string;
  status: "pending" | "accepted";
  /** Pending and sent by them (so you can accept or decline). */
  incoming: boolean;
  /** Null when offline (or not yet known). */
  presence: FriendPresence | null;
  /** Dev-only tab-to-tab friend. */
  nearby?: boolean;
};

export type PartyInvite = {
  id: string;
  fromId: string;
  fromName: string;
  code: string;
  /** Epoch ms. */
  at: number;
  expiresAt: number;
};

export type AddFriendResult = "requested" | "accepted" | "pending" | "friends";

export type FoundPlayer = { id: string; callsign: string };

export interface FriendsService {
  readonly kind: "supabase" | "local";
  readonly selfId: string;
  /** May be called again after close(). */
  start(): Promise<void>;
  close(): void;
  /** Accepted friends and pending requests, with live presence. Same array until it changes. */
  friends(): Friend[];
  onFriends(cb: (list: Friend[]) => void): () => void;
  refresh(): Promise<void>;
  /** Exact, case-insensitive callsign lookup. */
  search(callsign: string): Promise<FoundPlayer | null>;
  add(callsign: string): Promise<AddFriendResult>;
  accept(id: string): Promise<void>;
  decline(id: string): Promise<void>;
  remove(id: string): Promise<void>;
  invite(id: string, code: string): Promise<void>;
  /** Same array until it changes. */
  invites(): PartyInvite[];
  onInvites(cb: (list: PartyInvite[]) => void): () => void;
  dismissInvite(id: string): void;
  /** Publish your own presence; null = online, not in a party. */
  setMyStatus(p: FriendPresence | null): void;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

export const CALLSIGN_RE = /^[A-Za-z0-9_-]{3,16}$/;
export const MAX_FRIENDS = 100;
/** Supabase caps channels per client; leave room for our own and the coop: ones. */
export const MAX_PRESENCE_SUBSCRIPTIONS = 90;
export const INVITE_TTL_MS = 5 * 60_000;

export const isCallsign = (s: string) => CALLSIGN_RE.test(s.trim());

const ACTIVITIES: readonly FriendActivity[] = ["online", "in_party", "in_match"];
const clampInt = (v: unknown, lo: number, hi: number) =>
  typeof v === "number" && Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : null;

/** Validates a presence payload from the wire (friends' clients are untrusted). */
export function parsePresence(raw: unknown): FriendPresence | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.state !== "string" || !ACTIVITIES.includes(r.state as FriendActivity)) return null;
  const max = clampInt(r.max, 1, 16) ?? 1;
  const players = Math.min(max, clampInt(r.players, 0, 16) ?? 1);
  const out: FriendPresence = { state: r.state as FriendActivity, players, max };
  const code = typeof r.partyCode === "string" ? normalizeRoomCode(r.partyCode) : null;
  if (code && out.state !== "online") out.partyCode = code;
  if (typeof r.build === "string" && r.build.length > 0 && r.build.length <= 40) out.build = r.build;
  return out;
}

const RANK: Record<FriendActivity, number> = { online: 0, in_party: 1, in_match: 2 };

/**
 * One account can be open in several tabs, each tracking its own presence
 * under the same key. Show the busiest one (a match beats a party beats idle).
 */
export function pickPresence(metas: readonly unknown[]): FriendPresence | null {
  let best: FriendPresence | null = null;
  for (const m of metas) {
    const p = parsePresence(m);
    if (p && (!best || RANK[p.state] > RANK[best.state])) best = p;
  }
  return best;
}

/** Validates an invite (DB trigger payload or dev BroadcastChannel message). */
export function parseInvite(raw: unknown, now = Date.now()): PartyInvite | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const code = typeof r.code === "string" ? normalizeRoomCode(r.code) : null;
  const fromId = typeof r.from_id === "string" ? r.from_id : null;
  const fromName = typeof r.from_name === "string" ? r.from_name.slice(0, 32) : null;
  if (!code || !fromId || !fromName) return null;
  const at = typeof r.created_at === "string" ? Date.parse(r.created_at) : typeof r.created_at === "number" ? r.created_at : now;
  const exp = typeof r.expires_at === "string" ? Date.parse(r.expires_at) : typeof r.expires_at === "number" ? r.expires_at : NaN;
  const expiresAt = Number.isFinite(exp) ? exp : (Number.isFinite(at) ? at : now) + INVITE_TTL_MS;
  if (expiresAt <= now) return null;
  return { id: String(r.id ?? `${fromId}:${code}:${at}`), fromId, fromName, code, at: Number.isFinite(at) ? at : now, expiresAt };
}

/**
 * Adds an invite to the inbox: newest first, one per sender (a fresh invite
 * replaces the old one), expired ones dropped.
 */
export function mergeInvite(list: readonly PartyInvite[], inv: PartyInvite, now = Date.now()): PartyInvite[] {
  const rest = list.filter((i) => i.fromId !== inv.fromId && i.expiresAt > now);
  return [inv, ...rest].slice(0, 10);
}

export const pruneInvites = (list: readonly PartyInvite[], now = Date.now()) => list.filter((i) => i.expiresAt > now);

/** Incoming requests first, then online (busiest first), then offline, then outgoing; A-Z within each. */
export function sortFriends(list: readonly Friend[]): Friend[] {
  const group = (f: Friend) => (f.status === "pending" ? (f.incoming ? 0 : 3) : f.presence ? 1 : 2);
  return [...list].sort(
    (a, b) =>
      group(a) - group(b) ||
      (b.presence ? RANK[b.presence.state] : -1) - (a.presence ? RANK[a.presence.state] : -1) ||
      a.callsign.localeCompare(b.callsign, undefined, { sensitivity: "base" }),
  );
}

export type MyParty = { code: string; players: number; max: number };

/** "In party 2/4", "In match", "Online", "Offline", "Request sent", … */
export function describeFriend(f: Friend): string {
  if (f.status === "pending") return f.incoming ? "Wants to be friends" : "Request sent";
  const p = f.presence;
  if (!p) return "Offline";
  if (p.state === "in_match") return "In match";
  if (p.state === "in_party") return `In party ${p.players}/${p.max}`;
  return "Online";
}

/** A friend's party you could join right now (not full, not your own, not mid-match). */
export function joinableCode(f: Friend, myParty?: MyParty | null): string | null {
  const p = f.presence;
  if (f.status !== "accepted" || !p || p.state !== "in_party" || !p.partyCode) return null;
  if (p.players >= p.max) return null;
  if (myParty && myParty.code === p.partyCode) return null;
  return p.partyCode;
}

/** Whether to offer "Invite": you have a party with room, they're online and not already in it. */
export function canInvite(f: Friend, myParty?: MyParty | null): boolean {
  if (!myParty || f.status !== "accepted" || !f.presence) return false;
  if (myParty.players >= myParty.max) return false;
  return f.presence.partyCode !== myParty.code;
}

/** Builds the presence you publish from what the lobby knows. */
export function myPresence(opts: { party?: MyParty | null; inMatch?: boolean; build?: string }): FriendPresence | null {
  const { party, inMatch, build } = opts;
  if (!party && !inMatch) return build ? { state: "online", players: 1, max: 1, build } : null;
  const p: FriendPresence = {
    state: inMatch ? "in_match" : "in_party",
    players: party?.players ?? 1,
    max: party?.max ?? 1,
  };
  if (party?.code) p.partyCode = party.code;
  if (build) p.build = build;
  return p;
}

/** Postgres / PostgREST error → one short line for the UI. */
export function friendlyError(e: unknown): string {
  const err = e as { code?: string; message?: string } | null;
  const msg = err?.message ?? (typeof e === "string" ? e : "");
  switch (err?.code) {
    case "P0002":
      return msg.includes("request") ? "That request is gone." : "No player with that callsign.";
    case "54000":
      return msg ? msg.charAt(0).toUpperCase() + msg.slice(1) + "." : "Slow down a little.";
    case "42501":
      return msg.includes("friends") ? "You can only invite friends." : "Sign in to use friends.";
    case "22023":
      return msg.includes("you") ? "That's you." : "That didn't look right.";
  }
  return msg || "Something went wrong.";
}

/**
 * Which implementation a page should use. Mirrors page.tsx's partyTransport:
 * Supabase for signed-in players, the tab loopback only for the offline
 * guest outside production, nothing for a guest on a live build.
 */
export function friendsKind(partyTransport: "supabase" | "local" | null, nodeEnv = process.env.NODE_ENV): "supabase" | "local" | null {
  if (partyTransport === "supabase") return "supabase";
  if (partyTransport === "local" && nodeEnv !== "production") return "local";
  return null;
}

// ---------------------------------------------------------------------------
// Local (dev) implementation
// ---------------------------------------------------------------------------

type LocalWire =
  | { t: "hello"; id: string; name: string; presence: FriendPresence | null }
  | { t: "bye"; id: string }
  | { t: "invite"; id: string; from: string; name: string; to: string; code: string; at: number };

export const LOCAL_FRIENDS_CHANNEL = "tgf-friends";

export type LocalFriendsOptions = { heartbeatMs?: number; timeoutMs?: number; channel?: string };

/**
 * DEV ONLY: other tabs (each a different "player") are friends automatically.
 * Presence is a heartbeat; invites are direct messages on the same channel.
 * Refuses to start in production builds.
 */
export class LocalFriends implements FriendsService {
  readonly kind = "local" as const;
  private bc: BroadcastChannel | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly hub = new Emitter();
  private readonly others = new Map<string, { name: string; presence: FriendPresence | null; seen: number }>();
  private readonly hidden = new Set<string>();
  private status: FriendPresence | null = null;
  private inbox: PartyInvite[] = [];
  private snapshot: Friend[] = [];
  private seq = 0;
  private readonly heartbeatMs: number;
  private readonly timeoutMs: number;
  private readonly channel: string;

  constructor(
    readonly selfId: string,
    readonly callsign: string,
    opts: LocalFriendsOptions = {},
  ) {
    this.heartbeatMs = opts.heartbeatMs ?? 1000;
    this.timeoutMs = opts.timeoutMs ?? 3500;
    this.channel = opts.channel ?? LOCAL_FRIENDS_CHANNEL;
  }

  async start() {
    if (process.env.NODE_ENV === "production") throw new Error("LocalFriends is dev-only");
    if (this.bc) return;
    this.bc = new BroadcastChannel(this.channel);
    this.bc.onmessage = (e: MessageEvent<LocalWire>) => this.receive(e.data);
    this.timer = setInterval(() => this.beat(), this.heartbeatMs);
    this.beat();
  }

  private receive(w: LocalWire) {
    if (!w || typeof w !== "object" || !("id" in w) || w.id === this.selfId) return;
    if (w.t === "hello") {
      if (typeof w.name !== "string") return;
      const isNew = !this.others.has(w.id);
      this.others.set(w.id, { name: w.name.slice(0, 32), presence: parsePresence(w.presence), seen: Date.now() });
      if (isNew) this.post(this.hello());
      this.emitFriends();
    } else if (w.t === "bye") {
      if (this.others.delete(w.id)) this.emitFriends();
    } else if (w.t === "invite" && w.to === this.selfId && !this.hidden.has(w.from)) {
      const inv = parseInvite({ id: w.id, from_id: w.from, from_name: w.name, code: w.code, created_at: w.at });
      if (!inv) return;
      this.inbox = mergeInvite(this.inbox, inv);
      this.hub.emit("invites", this.inbox);
    }
  }

  private hello(): LocalWire {
    return { t: "hello", id: this.selfId, name: this.callsign, presence: this.status };
  }

  private beat() {
    const now = Date.now();
    let changed = false;
    for (const [id, o] of this.others) {
      if (now - o.seen > this.timeoutMs) {
        this.others.delete(id);
        changed = true;
      }
    }
    const before = this.inbox.length;
    this.inbox = pruneInvites(this.inbox, now);
    if (this.inbox.length !== before) this.hub.emit("invites", this.inbox);
    this.post(this.hello());
    if (changed) this.emitFriends();
  }

  private post(w: LocalWire) {
    try {
      this.bc?.postMessage(w);
    } catch {
      // Closed mid-teardown.
    }
  }

  private emitFriends() {
    this.snapshot = this.compute();
    this.hub.emit("friends", this.snapshot);
  }

  /** Stable between changes (safe for useSyncExternalStore). */
  friends(): Friend[] {
    return this.snapshot;
  }

  private compute(): Friend[] {
    const list: Friend[] = [];
    for (const [id, o] of this.others) {
      if (this.hidden.has(id)) continue;
      list.push({ id, callsign: `${o.name} (dev)`, status: "accepted", incoming: false, presence: o.presence ?? { state: "online", players: 1, max: 1 }, nearby: true });
    }
    return sortFriends(list);
  }

  onFriends(cb: (list: Friend[]) => void) {
    return this.hub.on("friends", (p) => cb(p as Friend[]));
  }

  async refresh() {
    this.emitFriends();
  }

  async search(callsign: string): Promise<FoundPlayer | null> {
    const q = callsign.trim().toLowerCase();
    for (const [id, o] of this.others) if (o.name.toLowerCase() === q) return { id, callsign: o.name };
    return null;
  }

  async add(callsign: string): Promise<AddFriendResult> {
    const found = await this.search(callsign);
    if (!found) throw Object.assign(new Error("no player with that callsign"), { code: "P0002" });
    this.hidden.delete(found.id);
    this.emitFriends();
    return "friends";
  }

  async accept() {}

  async decline(id: string) {
    await this.remove(id);
  }

  async remove(id: string) {
    this.hidden.add(id);
    this.emitFriends();
  }

  async invite(id: string, code: string) {
    const c = normalizeRoomCode(code);
    if (!c) throw Object.assign(new Error("invalid party code"), { code: "22023" });
    if (!this.others.has(id) || this.hidden.has(id)) throw Object.assign(new Error("you can only invite friends"), { code: "42501" });
    this.post({ t: "invite", id: `${this.selfId}:${++this.seq}`, from: this.selfId, name: this.callsign, to: id, code: c, at: Date.now() });
  }

  invites() {
    return this.inbox;
  }

  onInvites(cb: (list: PartyInvite[]) => void) {
    return this.hub.on("invites", (p) => cb(p as PartyInvite[]));
  }

  dismissInvite(id: string) {
    const before = this.inbox.length;
    this.inbox = this.inbox.filter((i) => i.id !== id);
    if (this.inbox.length !== before) this.hub.emit("invites", this.inbox);
  }

  setMyStatus(p: FriendPresence | null) {
    this.status = p;
    this.post(this.hello());
  }

  close() {
    if (!this.bc) return;
    this.post({ t: "bye", id: this.selfId });
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.bc.close();
    this.bc = null;
    this.others.clear();
    // Listeners stay: close() then start() again (React StrictMode) keeps working.
    this.emitFriends();
  }
}
