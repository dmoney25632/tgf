import type { RealtimeChannel, SupabaseClient } from "@supabase/supabase-js";
import { Emitter } from "./transport";
import {
  MAX_PRESENCE_SUBSCRIPTIONS,
  mergeInvite,
  parseInvite,
  pickPresence,
  pruneInvites,
  sortFriends,
  type AddFriendResult,
  type FoundPlayer,
  type Friend,
  type FriendPresence,
  type FriendsService,
  type PartyInvite,
} from "./friends";

type FriendRow = { id: string; callsign: string; status: "pending" | "accepted"; incoming: boolean };

const POLL_MS = 60_000;
const REFRESH_DEBOUNCE_MS = 300;

/**
 * Friends over Supabase (migration 20261205000000_friends.sql).
 * - List and mutations are RPCs; the DB pokes 'friends' on our topic when a
 *   friendship changes, and we also poll slowly in case a poke is missed.
 * - Our own private channel 'user:<me>': we track our presence there and
 *   receive 'invite' broadcasts (sent by a trigger, readable only by us).
 * - One presence-only subscription per accepted friend on 'user:<friend>'
 *   (RLS lets accepted friends read presence there and nothing else).
 */
export class SupabaseFriends implements FriendsService {
  readonly kind = "supabase" as const;
  private own: RealtimeChannel | null = null;
  private ownJoined = false;
  private readonly watched = new Map<string, RealtimeChannel>();
  private readonly presence = new Map<string, FriendPresence | null>();
  private rows: FriendRow[] = [];
  private inbox: PartyInvite[] = [];
  private status: FriendPresence | null = null;
  private readonly hub = new Emitter();
  private poll: ReturnType<typeof setInterval> | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  /** Bumped by close(): a start() still awaiting the session bails out. */
  private gen = 0;
  private snapshot: Friend[] = [];

  constructor(
    private readonly client: SupabaseClient,
    readonly selfId: string,
  ) {}

  async start() {
    this.closed = false;
    const gen = ++this.gen;
    const { data } = await this.client.auth.getSession();
    if (data.session?.access_token) await this.client.realtime.setAuth(data.session.access_token);
    if (this.closed || gen !== this.gen) return;

    const ch = this.client.channel(`user:${this.selfId}`, {
      config: { private: true, broadcast: { self: false, ack: false }, presence: { key: this.selfId, enabled: false } },
    });
    ch.on("broadcast", { event: "invite" }, (m) => {
      const inv = parseInvite(m.payload);
      if (!inv || !this.rows.some((r) => r.id === inv.fromId && r.status === "accepted")) return;
      this.inbox = mergeInvite(this.inbox, inv);
      this.emitInvites();
    });
    ch.on("broadcast", { event: "friends" }, () => this.scheduleRefresh());
    ch.subscribe((s) => {
      this.ownJoined = s === "SUBSCRIBED";
      if (this.ownJoined) {
        void this.publish();
        // Back after a drop: catch up on anything we missed.
        this.scheduleRefresh();
      }
    });
    this.own = ch;

    this.poll = setInterval(() => {
      this.scheduleRefresh();
      const before = this.inbox.length;
      this.inbox = pruneInvites(this.inbox);
      if (this.inbox.length !== before) this.emitInvites();
    }, POLL_MS);

    await this.refresh();
    await this.loadInvites();
  }

  private scheduleRefresh() {
    if (this.closed || this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refresh().catch((e) => console.warn("[friends] refresh failed", e));
    }, REFRESH_DEBOUNCE_MS);
  }

  private async rpc<T>(fn: string, args?: Record<string, unknown>): Promise<T> {
    const { data, error } = await this.client.rpc(fn, args);
    if (error) throw error;
    return data as T;
  }

  async refresh() {
    const rows = await this.rpc<FriendRow[]>("list_friends");
    if (this.closed) return;
    this.rows = Array.isArray(rows) ? rows : [];
    this.syncWatches();
    this.emitFriends();
  }

  private async loadInvites() {
    try {
      const rows = await this.rpc<unknown[]>("list_party_invites");
      if (this.closed || !Array.isArray(rows)) return;
      for (const r of rows.reverse()) {
        const inv = parseInvite(r);
        if (inv) this.inbox = mergeInvite(this.inbox, inv);
      }
      this.emitInvites();
    } catch (e) {
      console.warn("[friends] could not load invites", e);
    }
  }

  /** Subscribe to accepted friends' presence, drop channels for everyone else. */
  private syncWatches() {
    const want = new Set(
      this.rows
        .filter((r) => r.status === "accepted")
        .slice(0, MAX_PRESENCE_SUBSCRIPTIONS)
        .map((r) => r.id),
    );
    for (const [id, ch] of this.watched) {
      if (want.has(id)) continue;
      this.watched.delete(id);
      this.presence.delete(id);
      void this.client.removeChannel(ch);
    }
    for (const id of want) if (!this.watched.has(id)) this.watch(id);
  }

  private watch(id: string) {
    const ch = this.client.channel(`user:${id}`, {
      config: { private: true, presence: { key: this.selfId, enabled: true } },
    });
    ch.on("presence", { event: "sync" }, () => {
      const metas = ch.presenceState()[id] ?? [];
      this.presence.set(id, pickPresence(metas));
      this.emitFriends();
    });
    ch.subscribe((s) => {
      if (s === "CHANNEL_ERROR") {
        // Usually RLS: no longer friends. Stop retrying; the next refresh re-adds it if needed.
        if (this.watched.get(id) === ch) {
          this.watched.delete(id);
          this.presence.delete(id);
          void this.client.removeChannel(ch);
          this.emitFriends();
        }
      }
    });
    this.watched.set(id, ch);
  }

  private emitFriends() {
    this.snapshot = this.compute();
    this.hub.emit("friends", this.snapshot);
  }

  private emitInvites() {
    this.hub.emit("invites", this.inbox);
  }

  friends(): Friend[] {
    return this.snapshot;
  }

  private compute(): Friend[] {
    return sortFriends(
      this.rows.map((r) => ({
        id: r.id,
        callsign: r.callsign,
        status: r.status,
        incoming: !!r.incoming,
        presence: r.status === "accepted" ? (this.presence.get(r.id) ?? null) : null,
      })),
    );
  }

  onFriends(cb: (list: Friend[]) => void) {
    return this.hub.on("friends", (p) => cb(p as Friend[]));
  }

  async search(callsign: string): Promise<FoundPlayer | null> {
    const rows = await this.rpc<FoundPlayer[]>("find_player", { p_callsign: callsign.trim() });
    return Array.isArray(rows) && rows[0] ? rows[0] : null;
  }

  async add(callsign: string) {
    const r = await this.rpc<AddFriendResult>("send_friend_request", { p_callsign: callsign.trim() });
    await this.refresh();
    return r;
  }

  async accept(id: string) {
    await this.rpc("respond_friend_request", { p_other: id, p_accept: true });
    await this.refresh();
  }

  async decline(id: string) {
    await this.rpc("respond_friend_request", { p_other: id, p_accept: false });
    await this.refresh();
  }

  async remove(id: string) {
    await this.rpc("remove_friend", { p_other: id });
    this.inbox = this.inbox.filter((i) => i.fromId !== id);
    this.emitInvites();
    await this.refresh();
  }

  async invite(id: string, code: string) {
    await this.rpc("send_party_invite", { p_to: id, p_code: code });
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
    if (this.inbox.length !== before) this.emitInvites();
  }

  setMyStatus(p: FriendPresence | null) {
    if (JSON.stringify(p) === JSON.stringify(this.status)) return;
    this.status = p;
    void this.publish();
  }

  private async publish() {
    if (!this.own || !this.ownJoined) return;
    await this.own.track(this.status ?? { state: "online", players: 1, max: 1 }).catch(() => {});
  }

  close() {
    this.closed = true;
    this.gen++;
    if (this.poll) clearInterval(this.poll);
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.poll = this.refreshTimer = null;
    for (const ch of this.watched.values()) void this.client.removeChannel(ch);
    this.watched.clear();
    const own = this.own;
    this.own = null;
    this.ownJoined = false;
    if (own) {
      void own.untrack().catch(() => {});
      void this.client.removeChannel(own);
    }
    this.presence.clear();
    // Listeners stay so close() then start() (React StrictMode) keeps working.
  }
}
