import type { RealtimeChannel, SupabaseClient } from "@supabase/supabase-js";
import { Emitter, NET_EVENTS, type NetEvent, type NetTransport, type PeerMeta, type TransportStatus } from "./transport";

/**
 * Private channels: Realtime checks RLS on realtime.messages (migration
 * 20261119110000_realtime_coop_channels.sql allows authenticated users on
 * 'coop:*'). Flip to false only to debug against a project without that
 * migration (and with public Realtime access enabled).
 */
export const COOP_PRIVATE_CHANNELS = true;

/** supabase-js retries forever; after this long reconnecting we call the link lost (it can still recover). */
const LOST_AFTER_MS = 12_000;

/**
 * Supabase Realtime transport: Broadcast for game traffic, Presence for the
 * roster, on topic `coop:<roomCode>`. supabase-js rejoins the channel by
 * itself after a socket drop; we surface that as "reconnecting".
 */
export class SupabaseTransport implements NetTransport {
  readonly kind = "supabase" as const;
  status: TransportStatus = "connecting";
  private channel: RealtimeChannel | null = null;
  private readonly events = new Emitter();
  private readonly presence = new Emitter();
  private readonly statusHub = new Emitter();
  private meta: PeerMeta | null = null;
  private roster: PeerMeta[] = [];
  private dups: PeerMeta[] = [];
  private joined = false;
  private lostTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly client: SupabaseClient,
    readonly selfId: string,
    readonly roomCode: string,
  ) {}

  async connect() {
    // Private channels authorize with the user's JWT, so hand it over first.
    const { data } = await this.client.auth.getSession();
    if (data.session?.access_token) await this.client.realtime.setAuth(data.session.access_token);

    const ch = this.client.channel(`coop:${this.roomCode}`, {
      config: {
        private: COOP_PRIVATE_CHANNELS,
        broadcast: { self: false, ack: false },
        presence: { key: this.selfId, enabled: true },
      },
    });
    for (const ev of NET_EVENTS) ch.on("broadcast", { event: ev }, (m) => this.events.emit(ev, m.payload));
    ch.on("presence", { event: "sync" }, () => {
      const state = ch.presenceState<PeerMeta>();
      const mine = this.meta?.tab;
      // Two tabs on one account share our presence key: keep our own entry
      // in the roster and report the others so the lobby can explain.
      const own = (state[this.selfId] ?? []).filter((m) => m && m.id);
      this.dups = own.filter((m) => m.tab !== mine);
      this.roster = Object.entries(state)
        .map(([key, list]) => (key === this.selfId ? (list.find((m) => m.tab === mine) ?? list[list.length - 1]) : list[list.length - 1]))
        .filter((m): m is PeerMeta & { presence_ref: string } => Boolean(m && m.id));
      this.presence.emit("sync", this.roster);
    });
    this.channel = ch;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      ch.subscribe((status, err) => {
        if (status === "SUBSCRIBED") {
          this.joined = true;
          this.clearLost();
          this.setStatus("connected");
          if (this.meta) void ch.track(this.meta);
          if (!settled) {
            settled = true;
            resolve();
          }
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          this.joined = false;
          this.setStatus(settled ? "reconnecting" : "error", err?.message);
          if (settled && !this.lostTimer) {
            this.lostTimer = setTimeout(() => {
              this.lostTimer = null;
              if (this.channel === ch && !this.joined) this.setStatus("error", "Connection lost");
            }, LOST_AFTER_MS);
          }
          if (!settled) {
            settled = true;
            reject(new Error(err?.message || `Realtime ${status.toLowerCase()}`));
          }
        } else if (status === "CLOSED") {
          this.joined = false;
          this.setStatus("closed");
        }
      });
    });
  }

  private clearLost() {
    if (this.lostTimer) clearTimeout(this.lostTimer);
    this.lostTimer = null;
  }

  private setStatus(s: TransportStatus, detail?: string) {
    this.status = s;
    this.statusHub.emit("status", { s, detail });
  }

  send(event: NetEvent, payload: unknown) {
    // Before the join completes supabase-js would fall back to REST; skip instead.
    if (!this.channel || !this.joined) return;
    void this.channel.send({ type: "broadcast", event, payload });
  }

  on(event: NetEvent, cb: (payload: unknown) => void) {
    return this.events.on(event, cb);
  }

  track(meta: PeerMeta) {
    this.meta = meta;
    if (this.channel && this.joined) void this.channel.track(meta);
  }

  peers() {
    return this.roster;
  }

  selfDuplicates() {
    return this.dups;
  }

  onPresence(cb: (peers: PeerMeta[]) => void) {
    return this.presence.on("sync", (p) => cb(p as PeerMeta[]));
  }

  onStatus(cb: (s: TransportStatus, detail?: string) => void) {
    return this.statusHub.on("status", (p) => {
      const { s, detail } = p as { s: TransportStatus; detail?: string };
      cb(s, detail);
    });
  }

  close() {
    const ch = this.channel;
    this.channel = null;
    this.joined = false;
    this.clearLost();
    if (ch) {
      void ch.untrack().catch(() => {});
      void this.client.removeChannel(ch);
    }
    this.events.clear();
    this.presence.clear();
    this.setStatus("closed");
    this.statusHub.clear();
  }
}
