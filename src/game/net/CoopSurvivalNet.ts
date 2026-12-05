import * as THREE from "three";
import type { EngineContext } from "../core/GameMode";
import type { HitPart } from "../core/types";
import type { Agent } from "../ai/Agent";
import type { KillInfo } from "../ai/AgentManager";
import type { Combatant } from "../ai/types";
import { DIFFICULTY, ECONOMY, ENEMIES, OPERATORS, PERKS, PLAYER, WAVES, type EnemyType } from "../survival/config";
import { PlayerState } from "../survival/PlayerState";
import { Wallet } from "../survival/ShopSystem";
import type { WavePhase } from "../survival/WaveManager";
import type { TeamRow } from "../ui/SurvivalHUD";
import { GRENADE, MELEE, WEAPONS, type WeaponDef, type WeaponId } from "../weapons/weapons";
import { maxTier, UPGRADE_TRACKS, upgradeWeapon, type UpgradeLevels, type UpgradeTrackId } from "../weapons/upgrades";
import { RemoteAvatar, RemoteEnemy } from "./avatars";
import { ACT_NONE, ACT_RELOAD, ACT_THROW, ActionSender } from "./actions";
import { fromBase64, toBase64 } from "./codec";
import { HitValidator, type Vec } from "./hitValidation";
import { ENEMY_TYPES, enemyTypeIndex, WEAPON_IDS, weaponIndex } from "./ids";
import { ClockSync } from "./interpolation";
import { parseRoster, type NetEndReason } from "./lateJoin";
import {
  AGENT_STATES, decodePlayerState, encodePlayerState, NET, NO_TARGET, PARTS, PHASES, phaseCode,
  SnapshotDecoder, SnapshotEncoder,
  type EnemyRec, type HitClaimWire, type HostEvent, type PlayerStateMsg, type PlayerVitals,
  type SnapshotPayload, type StatePayload, type NetRates, netRates,
} from "./protocol";
import type { NetTransport, RoomSettings, RosterEntry } from "./transport";
import type { CoopMode, MissionNet, SurvivalBridge, TeammateView } from "./types";
import type { MissionEvent, MissionState } from "../missions/types";
import type { MapBlip } from "../ui/Minimap";
import { DRUM, MAX_DRUM_REQUESTS, type ExplosiveDrums } from "../world/interaction/explosives";

export type CoopMatchSetup = {
  transport: NetTransport;
  matchId: string;
  hostId: string;
  roster: RosterEntry[];
  settings: RoomSettings;
  /**
   * Host: a player outside the roster asked to join the running match. The
   * lobby decides and calls `admit(peerId)`. Omit to admit automatically.
   */
  onJoinRequest?: (peerId: string) => void;
  /** Every peer: the roster changed (late join). The host's lobby republishes it as presence `room.roster`. */
  onRosterChange?: (roster: RosterEntry[]) => void;
  /** Client: the match ended because the host left or went silent (see `endReason`). */
  onHostGone?: (reason: NetEndReason) => void;
};

export type { NetEndReason };

const REVIVE_RANGE = 2.2;
const SPAWN_OFFSETS: [number, number][] = [[0, 0], [1.6, 0], [-1.6, 0], [0, 1.8]];
const MAX_CLAIMS_PER_MSG = 64;
/** Host resends the roster this often once someone joined mid-match. */
const ROSTER_EVERY = 2;
/** Host ignores repeated join requests from one id for this long (ms). */
const JOIN_REQUEST_GAP = 500;
/** Missions: full state resend interval and gunship pose rate. */
const MISSION_STATE_EVERY = 1;
const AIR_EVERY = 0.25;
/** Host resends door state this often (covers lost events / late joiners). */
const DOORS_EVERY = 2;
/** Door toggles a client may ask for per state message. */
const MAX_DOOR_REQUESTS = 8;
/** Host resends fuel drum state this often (covers lost events / late joiners). */
const DRUMS_EVERY = 2;
/** A client's drum hit counts only if the drum is within this range of where we last saw them. */
const DRUM_HIT_RANGE = 160;
/** Per-message cap on gunship hit claims and on one claim's damage. */
const MAX_HELI_HITS = 24;
const MAX_HELI_HIT = 240;

type Peer = {
  entry: RosterEntry;
  slot: number;
  name: string;
  avatar: RemoteAvatar | null;
  clock: ClockSync;
  last: PlayerStateMsg | null;
  lastHeard: number;
  connected: boolean;
  heard: boolean;
  pendingShots: number;
  /** Host: running total of the peer's reported shots (stealth noise). */
  shotsTotal: number;
  shotTimer: number;
  /** Latest vitals (host: computed from `state`; clients: from snapshots). */
  vitals: PlayerVitals;
  wasDowned: boolean;
  // ---- Host-authoritative copies ------------------------------------------------
  state: PlayerState;
  wallet: Wallet;
  combatant: Combatant | null;
  /** Latest reported position (host AI aims at this, not the delayed render). */
  pos: THREE.Vector3;
  speed: number;
  claims: HitClaimWire[];
  explosions: [number, number, number][];
  buys: [string, number][];
  /** Armory upgrades this player bought, per gun (host validates hits against the upgraded stats). */
  upgrades: Map<string, UpgradeLevels>;
  /** Upgraded defs, rebuilt when `upgrades` changes. */
  upgradedDefs: Map<string, WeaponDef>;
  /** Missions: holding interact at the objective; gunship hit claims. */
  interact: boolean;
  heliHits: [number, number, number, number][];
  lastRewardShot: number;
  lastExplosion: number;
  /** Host: admitted mid-match, sitting out (KIA) until it's safe to spawn. */
  joining: boolean;
  /** Said "bye": the slot can go to a late joiner. */
  left: boolean;
};

const blankVitals = (slot: number): PlayerVitals => ({
  slot, downed: false, dead: false, beingRevived: false, connected: true, ready: false,
  health: 100, maxHealth: 100, armor: 0, bleed: 0, revive: 0, selfRevives: 0, money: ECONOMY.startMoney,
});

/** Lag-compensation history: 8 samples 70 ms apart ≈ the last 0.56 s. */
const HISTORY_LEN = 8;
const HISTORY_STEP = 0.07;

/**
 * Online co-op for Survival, host-authoritative.
 *
 * Host: runs the full simulation (AI, waves, damage, economy). Keeps a
 * PlayerState + Wallet per remote player, lets the AI target them, validates
 * their hit claims (lag-compensated against recent enemy positions), and
 * broadcasts delta snapshots at 8–12 Hz (rates scale with party size).
 * Clients: predict their own movement and shooting, render host enemies as
 * interpolated proxies ~100–190 ms in the past, send state + hit claims at 6–20 Hz,
 * and mirror waves/vitals/wallet from snapshots.
 * Everyone renders teammates as full soldiers with name tags.
 */
export class CoopSurvivalNet implements MissionNet {
  readonly role: "host" | "client";
  readonly slot: number;
  private readonly peers = new Map<number, Peer>();
  private mode!: CoopMode;
  private ctx!: EngineContext;
  private bridge!: SurvivalBridge;
  private readonly offs: (() => void)[] = [];

  // Local player.
  private stateAcc = 0;
  private stateSeq = 0;
  private lastShots = 0;
  /** Local reload / grenade throw, sent on our state so teammates' avatars play it. */
  private readonly localActions = new ActionSender();
  private localReady = false;
  private reviveTarget = NO_TARGET;
  private readonly claims: HitClaimWire[] = [];
  private readonly explosions: [number, number, number][] = [];
  private readonly buys: [string, number][] = [];
  private readonly heliHits: [number, number, number, number][] = [];
  private msAcc = 0;
  private airAcc = 0;
  private doorsAcc = 0;
  private doorsVersion = -1;
  /** Fuel drums (Engine binds them; null on maps without drums). */
  private drums: ExplosiveDrums | null = null;
  private drumsAcc = 0;
  private drumsVersion = -1;

  // Host.
  private readonly encoder: SnapshotEncoder;
  private lastKeyRequest = -1e9;
  private readonly validator = new HitValidator();
  private snapAcc = 0;
  private readonly events: HostEvent[] = [];
  private endEvent: HostEvent | null = null;
  private endRepeats = 0;
  private attributing = -1;
  private attributingWeapon = "";
  private lastPhase: WavePhase = "prematch";
  private lastWave = 0;
  private readonly agentById = new Map<number, Agent>();
  /**
   * Lag compensation: recent aim points per enemy (ring of HISTORY_LEN samples,
   * ~HISTORY_STEP apart). A client shot at where the enemy was on its screen
   * (render delay + latency ago), so line of sight is also tested against those.
   */
  private readonly history = new Map<number, { pts: Float32Array; head: number; n: number }>();
  private historyAcc = 0;
  private readonly shotsBy = new Map<number, number>();

  // Client.
  private readonly decoder = new SnapshotDecoder();
  /** Decoder dropped a delta (gap / reorder) and is waiting for a keyframe. */
  private get wantKeyframe() {
    return this.decoder.dropped > 0 && !this.decoder.isSynced;
  }
  private readonly hostClock = new ClockSync();
  private readonly snapQueue: SnapshotPayload[] = [];
  /** Arrival time (performance.now) of each queued snapshot, for clock sync. */
  private readonly snapArrivals: number[] = [];
  private readonly proxies = new Map<number, RemoteEnemy>();
  private myVitals: PlayerVitals | null = null;
  private lastSnapAt = 0;
  private hostGoneSince = -1;
  private ended = false;
  private statusBannerAt = 0;
  private laserGeo: THREE.BoxGeometry | null = null;
  private laserMat: THREE.MeshBasicMaterial | null = null;

  private readonly tmp = new THREE.Vector3();
  private readonly tmp2 = new THREE.Vector3();
  private readonly tmp3 = new THREE.Vector3();

  /**
   * Built for a roster member only. A late joiner first gets a slot from the
   * host (lateJoin.ts requestLateJoin → host admit), then builds its net from
   * the roster that now lists it, like a rejoin.
   */
  constructor(private readonly setup: CoopMatchSetup) {
    const self = setup.roster.find((r) => r.id === setup.transport.selfId);
    if (!self) throw new Error("Not in this match's roster");
    this.slot = self.slot;
    this.role = setup.transport.selfId === setup.hostId ? "host" : "client";
    this.rosterList = setup.roster.slice(0, NET.MAX_PLAYERS);
    this._rates = netRates(this.rosterList.length);
    this.encoder = new SnapshotEncoder(this._rates.keyframeEvery);
    for (const entry of this.rosterList) if (entry.slot !== this.slot) this.addPeer(entry);
  }

  private _rates: NetRates;
  /** Send rates for this room size, within NET.MSG_BUDGET (see protocol.ts); recomputed when someone joins. */
  get rates(): NetRates {
    return this._rates;
  }

  /** The match roster, late joiners included. */
  private readonly rosterList: RosterEntry[];
  get roster(): readonly RosterEntry[] {
    return this.rosterList;
  }
  /** Bumped on every late join; the roster rides snapshots once it's non-zero. */
  private rosterVersion = 0;
  private rosterSentVersion = 0;
  private rosterAcc = 0;
  private readonly peerById = new Map<string, Peer>();
  private readonly joinAsks = new Map<string, number>();
  /** Host: the AI's list of remote player targets (late joiners are added to it). */
  private aiTargets: Combatant[] | null = null;

  /** Set when the match ended under a client because the host is gone. */
  endReason: NetEndReason | null = null;

  /**
   * This player's own late-join state: "waiting" while the host keeps them
   * out until the next wave break (they show as KIA), else null.
   */
  get lateJoinState(): "waiting" | null {
    return this.myVitals?.joining ? "waiting" : null;
  }

  get playerCount() {
    return this.rosterList.length;
  }

  get busy() {
    return this.reviveTarget !== NO_TARGET;
  }

  get teammatesUp() {
    for (const p of this.peers.values()) if (p.connected && !p.vitals.downed && !p.vitals.dead) return true;
    return false;
  }

  /** Diagnostics for the debug overlay / dev tools. */
  get stats() {
    return {
      role: this.role, slot: this.slot, proxies: this.proxies.size, decoderDropped: this.decoder.dropped,
      hostJitterMs: Math.round(this.hostClock.jitterMs), hostDelayMs: Math.round(this.hostClock.delayFor(this.streamDelay(this.rates.snapshotHz))),
      hitsAccepted: this.validator.accepted, hitsRejected: this.validator.rejected,
      peers: [...this.peers.values()].map((p) => ({ slot: p.slot, name: p.name, connected: p.connected, heard: p.heard })),
    };
  }

  // ---------------------------------------------------------------------------
  // Wiring
  // ---------------------------------------------------------------------------

  attach(mode: CoopMode, ctx: EngineContext, bridge: SurvivalBridge) {
    this.mode = mode;
    this.ctx = ctx;
    this.bridge = bridge;
    const t = this.setup.transport;
    // Doors: the host owns them; clients predict their own toggles and ask.
    if (ctx.map.doors) ctx.map.doors.authority = this.role === "host";

    // Spread the squad around the spawn point.
    const [ox, oz] = SPAWN_OFFSETS[this.slot % SPAWN_OFFSETS.length];
    const { yaw } = ctx.spawnPoint(this.tmp2);
    this.spawnLocal(this.tmp2.x + ox, this.tmp2.z + oz, yaw);

    for (const p of this.peers.values()) this.preparePeer(p);
    if (this.role === "host") {
      this.aiTargets = [...this.peers.values()].map((p) => p.combatant!);
      mode.agents.net = {
        targets: this.aiTargets,
        onShot: (ag) => this.shotsBy.set(ag.id, (this.shotsBy.get(ag.id) ?? 0) + 1),
      };
      this.lastPhase = mode.waves.phase;
      this.lastWave = mode.waves.wave;
    }

    this.offs.push(t.on("s", (p) => this.onState(p as StatePayload & { m?: string; j?: number })));
    this.offs.push(t.on("snap", (p) => this.onSnap(p as SnapshotPayload & { m?: string })));
    this.offs.push(t.on("bye", (p) => this.onBye(p as { id: string; m?: string })));
    this.offs.push(t.onPresence((list) => {
      if (this.role !== "client") return;
      const here = list.some((m) => m.id === this.setup.hostId);
      if (here) this.hostGoneSince = -1;
      else if (this.hostGoneSince < 0) this.hostGoneSince = performance.now();
    }));
    this.lastSnapAt = performance.now();
  }

  /** Client: queue a snapshot, only from this match's host. */
  private onSnap(sp: SnapshotPayload & { m?: string }) {
    if (this.role !== "client" || !sp || sp.m !== this.setup.matchId || sp.f !== this.setup.hostId || typeof sp.b !== "string") return;
    if (typeof sp.h === "string") this.onState({ m: sp.m, f: sp.f, b: sp.h }); // host pose
    this.snapQueue.push(sp);
    this.snapArrivals.push(performance.now());
  }

  private addPeer(entry: RosterEntry): Peer {
    const p: Peer = {
      entry, slot: entry.slot, name: entry.name, avatar: null, clock: new ClockSync(), last: null,
      lastHeard: performance.now(), connected: true, heard: false, pendingShots: 0, shotsTotal: 0, shotTimer: 0,
      vitals: blankVitals(entry.slot), wasDowned: false,
      state: new PlayerState(), wallet: new Wallet(), combatant: null, pos: new THREE.Vector3(), speed: 0,
      claims: [], explosions: [], buys: [], upgrades: new Map(), upgradedDefs: new Map(), interact: false, heliHits: [], lastRewardShot: -1, lastExplosion: -1e9,
      joining: false, left: false,
    };
    this.peers.set(entry.slot, p);
    this.peerById.set(entry.id, p);
    this.peerOrder.length = 0;
    return p;
  }

  /** Avatar, and on the host the authoritative vitals + AI combatant (once attached). */
  private preparePeer(p: Peer) {
    p.avatar = this.createAvatar(p.entry);
    if (this.role === "host") {
      const op = OPERATORS[p.entry.operator] ?? OPERATORS.ridge;
      p.state.reset(op.maxHealth, op.startArmor);
      p.combatant = this.makeCombatant(p);
    }
  }

  /** Overridable so tests can run without WebGL / canvas. */
  protected createAvatar(entry: RosterEntry): RemoteAvatar {
    return new RemoteAvatar(this.ctx.scene, entry.name, entry.operator, entry.look);
  }

  /** Drop a peer whose slot went to someone else. */
  private removePeer(p: Peer) {
    p.avatar?.dispose();
    p.avatar = null;
    if (this.peers.get(p.slot) === p) this.peers.delete(p.slot);
    if (this.peerById.get(p.entry.id) === p) this.peerById.delete(p.entry.id);
    if (this.aiTargets && p.combatant) {
      const i = this.aiTargets.indexOf(p.combatant);
      if (i >= 0) this.aiTargets.splice(i, 1);
    }
    this.peerOrder.length = 0;
  }

  /** Put `entry` into the roster (replacing whoever held its slot) and build its peer. */
  private setRosterEntry(entry: RosterEntry): Peer {
    const old = this.peers.get(entry.slot);
    if (old) this.removePeer(old);
    const i = this.rosterList.findIndex((r) => r.slot === entry.slot);
    if (i >= 0) this.rosterList[i] = entry;
    else this.rosterList.push(entry);
    this.rosterList.sort((a, b) => a.slot - b.slot);
    const p = this.addPeer(entry);
    if (this.ctx) {
      this.preparePeer(p);
      if (this.aiTargets && p.combatant) this.aiTargets.push(p.combatant);
    }
    this._rates = netRates(this.rosterList.length);
    this.encoder.setKeyframeEvery(this._rates.keyframeEvery);
    this.rosterVersion++;
    return p;
  }

  // ---------------------------------------------------------------------------
  // Late join
  // ---------------------------------------------------------------------------

  /**
   * Host: give `peerId` (a player in the room's presence) a free slot in the
   * running match. Returns their roster entry (also when they already have
   * one), or null: not the host, match over, unknown peer or no free slot.
   *
   * The new peer gets an avatar everywhere (roster event), a keyframe plus
   * doors, drums and mission state as soon as their net is heard, and spawns
   * at the team spawn once it's safe: right away between waves and in
   * missions (next to the host), else at the next wave break. Until then
   * they sit out as KIA (vitals `joining`).
   */
  admit(peerId: string): RosterEntry | null {
    if (this.role !== "host" || !this.mode || this.mode.ended || this.ended) return null;
    if (peerId === this.setup.transport.selfId) return null;
    const known = this.peerById.get(peerId);
    if (known && !known.left) return known.entry;
    const meta = this.setup.transport.peers().find((m) => m.id === peerId);
    if (!meta) return null;
    const slot = this.freeSlot();
    if (slot < 0) return null;
    const entry: RosterEntry = {
      id: peerId,
      name: String(meta.name ?? "Operator").slice(0, 24),
      slot,
      operator: meta.operator in OPERATORS ? meta.operator : "ridge",
      ...(meta.look ? { look: meta.look } : {}),
    };
    const p = this.setRosterEntry(entry);
    p.joining = true;
    p.state.dead = true; // sits out until spawnJoiner
    p.state.health = 0;
    // Funds they'd have earned by now, like skipping waves at launch.
    if (!this.mode.mission) p.wallet.money += ECONOMY.catchUpPerWave * Math.max(0, this.mode.waves.wave - 1);
    this.fillVitals(p.vitals, p.state, p.wallet, p.slot, true, false, true);
    this.ctx.hud.killfeed(p.name, "", "JOINING", false);
    this.setup.onRosterChange?.(this.rosterList.slice());
    return entry;
  }

  /** Lowest unused slot, else the slot of someone who left and isn't in the room any more. */
  private freeSlot() {
    for (let s = 0; s < NET.MAX_PLAYERS; s++) if (s !== this.slot && !this.peers.has(s)) return s;
    const present = this.setup.transport.peers();
    for (const p of this.peers.values()) {
      if ((p.left || !p.connected) && !present.some((m) => m.id === p.entry.id)) return p.slot;
    }
    return -1;
  }

  /** Host: a player outside the roster asks to join. */
  private onJoinRequest(id: string) {
    if (this.role !== "host" || !this.mode || this.mode.ended) return;
    const member = this.peerById.get(id);
    if (member && !member.left) {
      // Already in: they may have missed the roster, send it again.
      this.rosterSentVersion = -1;
      return;
    }
    const now = performance.now();
    if (now - (this.joinAsks.get(id) ?? -1e9) < JOIN_REQUEST_GAP) return;
    this.joinAsks.set(id, now);
    if (this.setup.onJoinRequest) this.setup.onJoinRequest(id);
    else this.admit(id);
  }

  /** Survival spawns joiners between waves only; missions have no breaks, so right away. */
  private canSpawnJoiner() {
    return !!this.mode.mission || this.mode.waves.phase !== "combat";
  }

  /** Host: put a waiting late joiner on their feet at a safe spot. */
  private spawnJoiner(p: Peer) {
    const op = OPERATORS[p.entry.operator] ?? OPERATORS.ridge;
    p.joining = false;
    p.state.reset(op.maxHealth, op.startArmor);
    const [ox, oz] = SPAWN_OFFSETS[p.slot % SPAWN_OFFSETS.length];
    let x: number, z: number;
    if (this.mode.mission && this.mode.state.alive) {
      // Missions: next to the host, wherever the squad has got to.
      x = this.ctx.player.position.x + ox;
      z = this.ctx.player.position.z + oz;
    } else {
      this.ctx.spawnPoint(this.tmp2);
      x = this.tmp2.x + ox;
      z = this.tmp2.z + oz;
    }
    p.pos.set(x, p.pos.y, z);
    this.events.push({ k: "respawn", to: p.slot, x, z });
  }

  private spawnLocal(x: number, z: number, yaw: number) {
    const nav = this.mode.nav;
    const cell = nav.nearestWalkable(x, z);
    if (cell >= 0) this.tmp.set(nav.cx(cell), nav.floor[cell], nav.cz(cell));
    else this.tmp.set(x, 0, z);
    this.ctx.player.spawn(this.tmp, yaw);
  }

  private makeCombatant(p: Peer): Combatant & { downed: boolean; yaw: number } {
    const isEnded = () => this.mode.ended;
    return {
      team: "player",
      get name() {
        return p.name;
      },
      get targetable() {
        return p.connected && p.heard && p.state.alive && !isEnded();
      },
      get downed() {
        return p.state.downed;
      },
      get yaw() {
        return p.last?.yaw ?? 0;
      },
      position: p.pos,
      aimPoint: (out) => out.set(p.pos.x, p.pos.y + (p.last?.crouch ? 0.95 : 1.3), p.pos.z),
      get moveSpeed() {
        return p.speed;
      },
      get crouched() {
        return p.last?.crouch ?? false;
      },
      takeFire: (amount, from) => this.damageRemote(p, amount, from),
      isPlayer: true,
    };
  }

  dispose() {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.setup.transport.send("bye", { id: this.setup.transport.selfId, m: this.setup.matchId, f: this.setup.transport.selfId });
    for (const p of this.peers.values()) p.avatar?.dispose();
    for (const e of this.proxies.values()) {
      if (e.laser) this.ctx.scene.remove(e.laser);
      e.dispose();
    }
    this.proxies.clear();
    this.laserGeo?.dispose();
    this.laserMat?.dispose();
    if (this.mode?.agents) this.mode.agents.net = null;
  }

  /**
   * Fuel drums: the host owns them (rules, chains, blast damage); clients
   * send their hits and mirror the host's drum state.
   */
  bindDrums(drums: ExplosiveDrums) {
    this.drums = drums;
    drums.authority = this.role === "host";
    if (this.role === "host") drums.onBlast = (at) => this.drumBlastPeers(at);
  }

  // ---------------------------------------------------------------------------
  // Inbound
  // ---------------------------------------------------------------------------

  /**
   * Player state from a roster member (also the host's pose out of its
   * snapshots). Anything else is dropped before decoding: wrong match, no
   * sender id, a sender outside the roster, or a slot that isn't theirs.
   */
  private onState(payload: StatePayload & { m?: string; j?: number }) {
    if (!payload || payload.m !== this.setup.matchId || typeof payload.f !== "string") return;
    if (payload.j === 1) return this.onJoinRequest(payload.f);
    const p = this.peerById.get(payload.f);
    if (!p || typeof payload.b !== "string") return;
    let msg: PlayerStateMsg | null = null;
    try {
      msg = decodePlayerState(fromBase64(payload.b));
    } catch {
      return;
    }
    if (!msg || msg.slot !== p.slot) return;
    if (p.last && ((msg.seq - p.last.seq) & 0xffff) > 0x8000) return; // stale
    const now = performance.now();
    if (this.role === "host" && (!p.connected || !p.heard)) {
      // A (re)joining peer gets everything on the next snapshot: keyframe, drums, doors, mission, roster.
      this.encoder.forceKeyframe();
      this.drumsVersion = -1;
      this.doorsVersion = -1;
      this.msAcc = MISSION_STATE_EVERY;
      if (this.rosterVersion > 0) this.rosterSentVersion = -1;
      p.left = false;
    }
    if (!p.connected) {
      this.ctx.hud.killfeed(p.name, "", "RECONNECTED", false);
      p.avatar?.actions.reset();
    }
    // Movement estimate for the AI's accuracy model.
    if (p.last) {
      const dtS = Math.max(0.01, (msg.time - p.last.time) / 1000);
      p.speed = Math.min(12, Math.hypot(msg.x - p.last.x, msg.z - p.last.z) / dtS);
    }
    p.last = msg;
    p.lastHeard = now;
    p.connected = true;
    p.heard = true;
    p.pos.set(msg.x, msg.y, msg.z);
    p.clock.observe(msg.time, now);
    p.avatar?.buffer.push(msg.time, [msg.x, msg.y, msg.z, msg.yaw, msg.pitch]);
    p.avatar?.actions.observe(msg.time, msg.act ?? ACT_NONE, msg.actSeq ?? 0, msg.weapon);
    p.pendingShots = Math.min(30, p.pendingShots + msg.shots);
    p.shotsTotal += Math.min(60, msg.shots);
    if (this.role === "host") {
      if (Array.isArray(payload.c)) for (const c of payload.c.slice(0, MAX_CLAIMS_PER_MSG)) if (Array.isArray(c) && c.length === 6) p.claims.push(c);
      if (Array.isArray(payload.x)) for (const x of payload.x.slice(0, 4)) if (Array.isArray(x) && x.length === 3) p.explosions.push(x);
      if (Array.isArray(payload.buy)) for (const b of payload.buy.slice(0, 16)) if (Array.isArray(b) && typeof b[0] === "string") p.buys.push(b);
      p.interact = payload.i === 1;
      if (Array.isArray(payload.hh)) for (const h of payload.hh.slice(0, MAX_HELI_HITS)) if (Array.isArray(h) && h.length === 4) p.heliHits.push(h);
      if (Array.isArray(payload.dr)) this.applyDoorRequests(p, payload.dr);
      if (Array.isArray(payload.dh)) this.applyDrumHits(p, payload.dh);
      // A client's delta decoder lost sync: heal with a keyframe (rate-limited).
      if (payload.k === 1 && now - this.lastKeyRequest > 250) {
        this.lastKeyRequest = now;
        this.encoder.forceKeyframe();
      }
    }
  }

  private onBye(p: { id: string; m?: string }) {
    if (!p || p.m !== this.setup.matchId || typeof p.id !== "string") return;
    if (p.id === this.setup.hostId && this.role === "client") {
      this.hostLost("host-left");
      return;
    }
    const peer = this.peerById.get(p.id);
    if (!peer) return;
    peer.left = true;
    if (peer.connected) {
      peer.connected = false;
      this.ctx.hud.killfeed(peer.name, "", "LEFT", false);
    }
  }

  // ---------------------------------------------------------------------------
  // Frame
  // ---------------------------------------------------------------------------

  update(dt: number) {
    const now = performance.now();
    if (this.role === "client") this.drainSnapshots(now);
    else this.hostSimulate(dt);
    // Every frame, so even a short action between two sends gets reported.
    this.localActions.track(this.ctx.grenades.throwProgress >= 0 ? ACT_THROW : this.ctx.weapons.reloading ? ACT_RELOAD : ACT_NONE);

    // Liveness.
    for (const p of this.peers.values()) {
      if (p.connected && p.heard && now - p.lastHeard > NET.PEER_TIMEOUT_MS) {
        p.connected = false;
        this.ctx.hud.killfeed(p.name, "", "CONNECTION LOST", false);
      }
    }

    this.updateAvatars(dt, now);
    if (this.role === "client") this.updateProxies(dt, now);
    this.watchPeerDowns();

    if (this.role === "host") {
      // The host's own pose rides inside its snapshots (saves a broadcast).
      const iv = 1 / this.rates.snapshotHz;
      this.snapAcc += dt;
      if (this.snapAcc >= iv || this.endRepeats > 0) {
        this.snapAcc = Math.min(Math.max(0, this.snapAcc - iv), iv);
        this.sendSnapshot(now);
      }
    } else {
      const iv = 1 / this.rates.stateHz;
      this.stateAcc += dt;
      if (this.stateAcc >= iv) {
        this.stateAcc = Math.min(this.stateAcc - iv, iv);
        this.setup.transport.send("s", this.buildState(now));
      }
      this.clientWatchdog(now);
    }
  }

  private buildState(now: number): StatePayload & { m: string } {
    const ctx = this.ctx;
    const p = ctx.player;
    const s = this.mode.state;
    const shots = ctx.weapons.stats.shotsFired;
    const msg: PlayerStateMsg = {
      slot: this.slot,
      seq: (this.stateSeq = (this.stateSeq + 1) & 0xffff),
      time: now,
      // Frame-interpolated feet: sampled at exactly `now`, so remote interpolation sees an even path.
      x: p.feetPosition.x, y: p.feetPosition.y, z: p.feetPosition.z,
      yaw: p.yaw, pitch: p.pitch,
      crouch: p.crouching || p.sliding, sprint: p.sprinting, slide: p.sliding, grounded: p.grounded,
      ads: ctx.weapons.adsAmount > 0.5,
      downed: s.downed,
      selfReviving: s.downed && !s.dead && s.selfRevives > 0 && ctx.input.isDown("KeyF"),
      ready: this.localReady,
      weapon: weaponIndex(ctx.weapons.active.def.id),
      shots: Math.max(0, shots - this.lastShots),
      reviveTarget: this.reviveTarget,
      ...this.localActions.wire(),
    };
    this.lastShots = shots;
    const payload: StatePayload & { m: string } = { m: this.setup.matchId, f: this.setup.transport.selfId, b: toBase64(encodePlayerState(msg)) };
    if (this.claims.length) payload.c = this.claims.splice(0, MAX_CLAIMS_PER_MSG);
    if (this.explosions.length) payload.x = this.explosions.splice(0);
    if (this.buys.length) payload.buy = this.buys.splice(0);
    if (this.mode.mission?.holdingInteract) payload.i = 1;
    if (this.heliHits.length) payload.hh = this.heliHits.splice(0, MAX_HELI_HITS);
    const doors = this.ctx.map.doors;
    if (this.role === "client" && doors?.requests.length) payload.dr = doors.drainRequests().slice(-MAX_DOOR_REQUESTS) as [number, number][];
    if (this.role === "client" && this.drums?.requests.length) payload.dh = this.drums.drainRequests();
    if (this.role === "client" && this.wantKeyframe) payload.k = 1;
    return payload;
  }

  // ---------------------------------------------------------------------------
  // Host
  // ---------------------------------------------------------------------------

  private hostSimulate(dt: number) {
    const mode = this.mode;
    this.agentById.clear();
    for (const a of mode.agents.active) this.agentById.set(a.id, a);
    this.recordHistory(dt);

    for (const p of this.peers.values()) {
      this.applyClaims(p);
      this.applyExplosions(p);
      this.applyBuys(p);
      this.applyHeliHits(p);
      // Remote vitals: downed / bleed-out / revive, same rules as the local player.
      if (p.heard && !mode.ended) {
        const reviving = this.isBeingRevived(p.slot);
        const self = !reviving && !!p.last?.selfReviving && p.state.downed && p.state.selfRevives > 0;
        const res = p.state.update(dt, reviving || self, self ? PLAYER.selfReviveTime : PLAYER.reviveTime);
        if (res === "revived" && self) p.state.selfRevives = Math.max(0, p.state.selfRevives - 1);
      }
      // Late joiners come in once their net is up and it's safe.
      if (p.joining && p.heard && p.connected && !mode.ended && this.canSpawnJoiner()) this.spawnJoiner(p);
      this.fillVitals(p.vitals, p.state, p.wallet, p.slot, p.connected, !!p.last?.ready, p.joining);
    }

    // Wave flow side effects for remote players.
    const w = mode.waves;
    if (w.phase !== this.lastPhase || w.wave !== this.lastWave) {
      if (w.phase === "combat" && this.lastPhase !== "combat") this.onWaveStart();
      if (this.lastPhase === "combat" && (w.phase === "intermission" || w.phase === "victory")) this.onWaveCleared(w.wave);
      if (w.phase !== this.lastPhase) this.localReady = false;
      this.lastPhase = w.phase;
      this.lastWave = w.wave;
    }

    // Everyone ready → skip the countdown.
    if ((w.phase === "prematch" || w.phase === "intermission") && this.localReady) {
      let all = true;
      for (const p of this.peers.values()) if (p.connected && p.heard && !p.last?.ready) all = false;
      if (all) w.skip();
    }

    // Doors: broadcast on change, and now and then for anyone who missed it.
    const doors = this.ctx.map.doors;
    if (doors) {
      this.doorsAcc += dt;
      if (doors.version !== this.doorsVersion || this.doorsAcc >= DOORS_EVERY) {
        this.doorsAcc = 0;
        this.doorsVersion = doors.version;
        for (let i = this.events.length - 1; i >= 0; i--) if (this.events[i].k === "doors") this.events.splice(i, 1);
        this.events.push({ k: "doors", o: doors.states() });
      }
    }

    this.syncDrums(dt);
    this.syncRoster(dt);

    // Missions: resend the full state now and then (covers lost events / late snapshots), stream gunships.
    if (mode.mission) {
      this.msAcc += dt;
      if (this.msAcc >= MISSION_STATE_EVERY) {
        this.msAcc = 0;
        this.missionState(mode.mission.snapshot());
      }
      this.airAcc += dt;
      if (this.airAcc >= AIR_EVERY) {
        this.airAcc = 0;
        this.pushAir();
      }
    }

    if (mode.ended && !this.endEvent) {
      let n = this.slot + 1;
      for (const p of this.peers.values()) n = Math.max(n, p.slot + 1);
      const earned = new Array(n).fill(0);
      earned[this.slot] = mode.wallet.earned;
      for (const p of this.peers.values()) earned[p.slot] = p.wallet.earned;
      this.endEvent = { k: "end", victory: mode.mission ? mode.mission.victory : w.phase === "victory", earned };
      this.endRepeats = 3;
    }
  }

  private fillVitals(v: PlayerVitals, s: PlayerState, wallet: Wallet, slot: number, connected: boolean, ready: boolean, joining = false) {
    v.slot = slot;
    if (joining) v.joining = true;
    else if (v.joining) delete v.joining;
    v.downed = s.downed;
    v.dead = s.dead;
    v.beingRevived = s.downed && !s.dead && this.isBeingRevived(slot);
    v.connected = connected;
    v.ready = ready;
    v.health = s.health;
    v.maxHealth = s.maxHealth;
    v.armor = s.armor;
    v.bleed = s.bleed;
    v.revive = s.revive;
    v.selfRevives = s.selfRevives;
    v.money = wallet.money;
  }

  private positionOf(slot: number, out: THREE.Vector3) {
    if (slot === this.slot) return out.copy(this.ctx.player.position);
    const p = this.peers.get(slot);
    return p ? (this.role === "host" ? out.copy(p.pos) : out.copy(p.avatar?.position ?? p.pos)) : null;
  }

  /** Host: someone alive stands next to `slot` holding F on them. */
  private isBeingRevived(slot: number) {
    const target = this.positionOf(slot, this.tmp3);
    if (!target) return false;
    const near = (pos: THREE.Vector3) => Math.hypot(pos.x - target.x, pos.z - target.z) < REVIVE_RANGE + 0.8;
    if (slot !== this.slot && this.reviveTarget === slot && this.mode.state.alive && near(this.ctx.player.position)) return true;
    for (const p of this.peers.values()) {
      if (p.slot === slot || !p.connected || !p.last || p.last.reviveTarget !== slot) continue;
      if (p.state.alive && near(p.pos)) return true;
    }
    return false;
  }

  private damageRemote(p: Peer, amount: number, from: THREE.Vector3) {
    if (this.mode.ended || !p.state.alive) return;
    const before = p.state.health + p.state.armor;
    p.state.damage(amount);
    const taken = before - (p.state.health + p.state.armor);
    if (taken > 0) this.events.push({ k: "hurt", to: p.slot, a: Math.round(taken * 10) / 10, x: Math.round(from.x * 10) / 10, z: Math.round(from.z * 10) / 10 });
  }

  private recordHistory(dt: number) {
    if ((this.historyAcc += dt) < HISTORY_STEP) return;
    this.historyAcc = 0;
    for (const id of this.history.keys()) if (!this.agentById.has(id)) this.history.delete(id);
    for (const a of this.agentById.values()) {
      let h = this.history.get(a.id);
      if (!h) this.history.set(a.id, (h = { pts: new Float32Array(HISTORY_LEN * 3), head: 0, n: 0 }));
      const q = a.aimPoint(this.tmp3);
      h.pts[h.head * 3] = q.x;
      h.pts[h.head * 3 + 1] = q.y;
      h.pts[h.head * 3 + 2] = q.z;
      h.head = (h.head + 1) % HISTORY_LEN;
      h.n = Math.min(HISTORY_LEN, h.n + 1);
    }
  }

  private applyClaims(p: Peer) {
    if (!p.claims.length) return;
    const now = performance.now() / 1000;
    const last = p.last;
    const eye: Vec = last ? { x: last.x, y: last.y + (last.crouch ? 1.0 : 1.6), z: last.z } : { x: 0, y: 0, z: 0 };
    const eyeV = new THREE.Vector3(eye.x, eye.y, eye.z);
    const world = this.ctx.map.collision;
    const los = (a: Vec, b: Vec) => world.lineOfSight(this.tmp.set(a.x, a.y, a.z), this.tmp2.set(b.x, b.y, b.z));
    for (const [id, d10, partIdx, srcIdx, wIdx, shotId] of p.claims) {
      const agent = this.agentById.get(id);
      const part = PARTS[partIdx] ?? "body";
      const melee = srcIdx === 1;
      const weapon = melee ? null : this.peerWeapon(p, WEAPON_IDS[wIdx]);
      if (!melee && !weapon) continue;
      const pts: Vec[] = [];
      if (agent) {
        const a = agent.aimPoint(new THREE.Vector3());
        pts.push({ x: a.x, y: a.y, z: a.z }, { x: a.x, y: a.y + 0.4, z: a.z }, { x: agent.position.x, y: agent.position.y + 0.7, z: agent.position.z });
        const h = this.history.get(id);
        if (h) for (let k = 0; k < h.n; k++) pts.push({ x: h.pts[k * 3], y: h.pts[k * 3 + 1], z: h.pts[k * 3 + 2] });
      }
      const verdict = this.validator.validate({
        now, shooterId: p.slot, shooterEye: eye,
        shooterCanFire: !!last && p.connected && !p.state.dead && !this.mode.ended,
        targetAlive: !!agent && agent.alive && agent.team === "enemy",
        targetPoints: pts, weapon, part, damage: d10 / 10, los,
      });
      if (!verdict.ok || !agent) continue;
      this.attributing = p.slot;
      this.attributingWeapon = melee ? MELEE.name : weapon!.name;
      const res = agent.applyDamage(verdict.damage, part, eyeV, melee ? "melee" : "");
      this.attributing = -1;
      if (res.counts && !res.killed && shotId !== p.lastRewardShot) {
        p.lastRewardShot = shotId;
        p.wallet.add(ECONOMY.hit * DIFFICULTY[this.mode.config.difficulty].reward);
      }
    }
    p.claims.length = 0;
  }

  private applyExplosions(p: Peer) {
    if (!p.explosions.length) return;
    const now = performance.now();
    for (const [cx, cy, cz] of p.explosions) {
      const at = new THREE.Vector3(cx / 100, cy / 100, cz / 100);
      // A grenade lands within throwing distance, and not faster than the cooldown.
      if (at.distanceTo(p.pos) > 50 || now - p.lastExplosion < GRENADE.cooldown * 600 || p.state.dead) continue;
      p.lastExplosion = now;
      this.attributing = p.slot;
      this.attributingWeapon = GRENADE.name;
      this.mode.agents.explode(at, GRENADE.radius, GRENADE.maxDamage);
      this.attributing = -1;
      // Thrower self-damage, like the local rule.
      this.tmp.set(p.pos.x, p.pos.y + 0.9, p.pos.z);
      this.tmp2.copy(at);
      this.tmp2.y += 0.35;
      const d = this.tmp.distanceTo(this.tmp2);
      if (d < GRENADE.radius && this.ctx.map.collision.lineOfSight(this.tmp2, this.tmp)) {
        this.damageRemote(p, GRENADE.maxDamage * GRENADE.selfDamage * Math.pow(1 - d / GRENADE.radius, 1.15), at);
      }
      this.playExplosion(at);
      this.events.push({ k: "fx", by: p.slot, x: Math.round(cx), y: Math.round(cy), z: Math.round(cz) });
      // A teammate's grenade lights drums like ours does.
      this.drums?.blast(at);
    }
    p.explosions.length = 0;
  }

  /** Host: queue the drum state on change, and now and then for anyone who missed it (same rhythm as doors). */
  private syncDrums(dt: number) {
    const drums = this.drums;
    if (!drums) return;
    this.drumsAcc += dt;
    if (drums.version === this.drumsVersion && this.drumsAcc < DRUMS_EVERY) return;
    this.drumsAcc = 0;
    this.drumsVersion = drums.version;
    for (let i = this.events.length - 1; i >= 0; i--) if (this.events[i].k === "drums") this.events.splice(i, 1);
    this.events.push({ k: "drums", s: drums.states() });
  }

  /** Host: once anyone joined mid-match, the roster rides snapshots on change and every couple of seconds. */
  private syncRoster(dt: number) {
    if (this.rosterVersion === 0) return;
    this.rosterAcc += dt;
    if (this.rosterSentVersion === this.rosterVersion && this.rosterAcc < ROSTER_EVERY) return;
    this.rosterAcc = 0;
    this.rosterSentVersion = this.rosterVersion;
    for (let i = this.events.length - 1; i >= 0; i--) if (this.events[i].k === "roster") this.events.splice(i, 1);
    this.events.push({ k: "roster", r: this.rosterList });
  }

  /** Host: a client's bullets hit drums. Only drums within gun range of where we last saw them. */
  private applyDrumHits(p: Peer, list: unknown[]) {
    const drums = this.drums;
    if (!drums || p.state.dead) return;
    for (const i of list.slice(0, MAX_DRUM_REQUESTS)) {
      if (typeof i !== "number" || !Number.isInteger(i) || i < 0 || i >= drums.count) continue;
      const at = drums.position(i);
      if (Math.hypot(at.x - p.pos.x, at.z - p.pos.z) > DRUM_HIT_RANGE) continue;
      drums.hit(i);
    }
  }

  /**
   * Host: a drum blast resolved locally (enemies, gunships, our own player);
   * teammates in reach take the same falloff, with occlusion.
   */
  private drumBlastPeers(at: THREE.Vector3) {
    if (this.mode.ended) return;
    this.tmp2.copy(at);
    this.tmp2.y += 0.35;
    for (const p of this.peers.values()) {
      if (!p.connected || !p.heard || !p.state.alive) continue;
      this.tmp.set(p.pos.x, p.pos.y + 0.9, p.pos.z);
      const d = this.tmp.distanceTo(this.tmp2);
      if (d >= GRENADE.radius || !this.ctx.map.collision.lineOfSight(this.tmp2, this.tmp)) continue;
      this.damageRemote(p, GRENADE.maxDamage * GRENADE.selfDamage * DRUM.selfScale * Math.pow(1 - d / GRENADE.radius, 1.15), at);
    }
  }

  /** The claimed gun with that player's armory upgrades. */
  private peerWeapon(p: Peer, id: WeaponId | undefined): WeaponDef | null {
    if (!id || !(id in WEAPONS)) return null;
    let d = p.upgradedDefs.get(id);
    if (!d) p.upgradedDefs.set(id, (d = upgradeWeapon(WEAPONS[id], p.upgrades.get(id))));
    return d;
  }

  private applyBuys(p: Peer) {
    if (!p.buys.length) return;
    for (const [id, rawPrice] of p.buys) {
      const price = Math.max(0, Math.min(5000, Math.round(Number(rawPrice) || 0)));
      const pay = Math.min(price, p.wallet.money);
      p.wallet.money -= pay;
      p.wallet.spent += pay;
      if (id === "armor") p.state.addArmor(ECONOMY.armorPlate);
      else if (id === "perk:secondwind") p.state.selfRevives++;
      else if (id.startsWith("upgrade:")) {
        const [, wid, track] = id.split(":");
        if (!(wid in WEAPONS) || !(track in UPGRADE_TRACKS)) continue;
        const lv = p.upgrades.get(wid) ?? {};
        const k = track as UpgradeTrackId;
        p.upgrades.set(wid, { ...lv, [k]: Math.min(maxTier(k), (lv[k] ?? 0) + 1) });
        p.upgradedDefs.delete(wid);
      }
      else if (id === "perk:ironhide") {
        const hp = PERKS.ironhide.maxHealth ?? 0;
        p.state.maxHealth += hp;
        p.state.health += hp;
      }
    }
    p.buys.length = 0;
  }

  private onWaveStart() {
    const spawn = this.ctx.spawnPoint(this.tmp2);
    // Bled-out players come back for the next wave.
    const s = this.mode.state;
    if (s.dead) {
      s.reset(this.mode.loadout.maxHealth, 0);
      this.ctx.player.downed = false;
      this.ctx.weapons.lockSlot = -1;
      const [ox, oz] = SPAWN_OFFSETS[this.slot % 4];
      this.spawnLocal(this.tmp2.x + ox, this.tmp2.z + oz, spawn.yaw);
    }
    for (const p of this.peers.values()) {
      if (!p.state.dead) continue;
      if (p.joining) {
        // Not loaded in yet: they spawn once heard (hostSimulate).
        if (p.heard) this.spawnJoiner(p);
        continue;
      }
      p.state.reset(p.state.maxHealth, 0);
      const [ox, oz] = SPAWN_OFFSETS[p.slot % 4];
      this.events.push({ k: "respawn", to: p.slot, x: this.tmp2.x + ox, z: this.tmp2.z + oz });
    }
  }

  private onWaveCleared(wave: number) {
    const bonus = (ECONOMY.waveBonusBase + ECONOMY.waveBonusPerWave * wave) * DIFFICULTY[this.mode.config.difficulty].reward;
    for (const p of this.peers.values()) {
      p.wallet.add(bonus);
      p.state.heal();
    }
  }

  // ---------------------------------------------------------------------------
  // Missions (host API, called by MissionGameMode)
  // ---------------------------------------------------------------------------

  /** Host: replicate the mission state (latest wins within one snapshot). */
  missionState(s: MissionState) {
    if (this.role !== "host") return;
    for (let i = this.events.length - 1; i >= 0; i--) if (this.events[i].k === "ms") this.events.splice(i, 1);
    this.events.push({ k: "ms", s });
  }

  /** Host: replicate a discrete mission event. */
  missionEvent(e: MissionEvent) {
    if (this.role !== "host" || e.type === "end") return; // the end rides the regular "end" event
    this.events.push({ k: "mev", e });
  }

  /**
   * Host: put remote players back on their feet at (x, z) — everyone after a
   * checkpoint rollback, or only bled-out players when a new section starts.
   */
  respawnTeam(x: number, z: number, onlyDead: boolean) {
    if (this.role !== "host") return;
    for (const p of this.peers.values()) {
      if (onlyDead && !p.state.dead) continue;
      if (p.joining && !p.heard) continue;
      p.joining = false;
      p.state.reset(p.state.maxHealth, onlyDead ? 0 : (OPERATORS[p.entry.operator] ?? OPERATORS.ridge).startArmor);
      const [ox, oz] = SPAWN_OFFSETS[p.slot % SPAWN_OFFSETS.length];
      this.events.push({ k: "respawn", to: p.slot, x: x + ox, z: z + oz });
    }
  }

  /** Client: replicated hostiles still alive. */
  get enemiesAlive() {
    let n = 0;
    for (const e of this.proxies.values()) if (e.active && e.alive) n++;
    return n;
  }

  /** Offset for the local player when the squad spawns together. */
  get spawnOffset(): [number, number] {
    return SPAWN_OFFSETS[this.slot % SPAWN_OFFSETS.length];
  }

  /** Host: remote players (for objective zones, extraction and gunship targets). */
  teammates(out: TeammateView[]) {
    out.length = 0;
    for (const p of this.peers.values()) {
      if (!p.connected || !p.heard) continue;
      out.push({
        x: p.pos.x, z: p.pos.z, up: p.state.alive && !p.state.downed, interact: p.interact, combatant: p.combatant,
        slot: p.slot, shots: p.shotsTotal, weapon: WEAPON_IDS[p.last?.weapon ?? 0], sprint: !!p.last?.sprint,
      });
    }
    return out;
  }

  /** Client: render position of a replicated enemy. */
  enemyPosition(id: number, out: THREE.Vector3) {
    const px = this.proxies.get(id);
    if (!px || !px.model.root.visible) return false;
    out.copy(px.position);
    return true;
  }

  private pushAir() {
    const m = this.mode.mission;
    if (!m) return;
    const h: [number, number, number, number, number, number, number][] = [];
    let any = false;
    for (const heli of m.helis.helis) {
      const st = heli.alive ? 1 : heli.flightState === "dying" ? 2 : 0;
      if (st) any = true;
      const p = heli.position;
      h.push([Math.round(p.x * 10), Math.round(p.y * 10), Math.round(p.z * 10), Math.round(heli.heading() * 100), Math.round(heli.health), Math.round(heli.maxHealth), st]);
    }
    // Idle skies: one empty update after the last bird, then nothing.
    if (any || this.airWasActive) this.events.push({ k: "air", h });
    this.airWasActive = any;
  }
  private airWasActive = false;

  private applyHeliHits(p: Peer) {
    const m = this.mode.mission;
    if (!p.heliHits.length || !m) {
      p.heliHits.length = 0;
      return;
    }
    if (!p.state.dead && p.connected && !this.mode.ended) {
      let budget = MAX_HELI_HIT * 4;
      for (const [idx, d10, partIdx, src] of p.heliHits) {
        const heli = m.helis.helis[idx];
        const dmg = Math.min(MAX_HELI_HIT, Math.max(0, d10 / 10), budget);
        if (!heli || !heli.targetable || dmg <= 0) continue;
        // Must be within gun range of the shooter.
        if (heli.position.distanceTo(p.pos) > 180) continue;
        budget -= dmg;
        this.attributing = p.slot;
        this.attributingWeapon = src === 1 ? GRENADE.name : WEAPONS[WEAPON_IDS[p.last?.weapon ?? 0]]?.name ?? "";
        heli.applyDamage(dmg, PARTS[partIdx] ?? "body", p.pos, src === 1 ? "grenade" : "");
        this.attributing = -1;
      }
    }
    p.heliHits.length = 0;
  }

  /** Host: who's credited for the heli kill happening right now (-1 = local). */
  get creditSlot() {
    return this.attributing;
  }
  creditName(slot: number) {
    return this.nameOf(slot);
  }

  private applyAir(h: [number, number, number, number, number, number, number][]) {
    const m = this.mode.mission;
    if (!m || !Array.isArray(h)) return;
    const list = m.helis.helis;
    for (let i = 0; i < list.length; i++) {
      const heli = list[i];
      const r = h[i];
      if (!heli.remote) heli.remote = (amount, part, source) => this.queueHeliHit(i, amount, part, source);
      if (!Array.isArray(r) || r.length !== 7) continue;
      const [x, y, z, yaw, hp, max, st] = r;
      if (st === 1) heli.puppetTo(x / 10, y / 10, z / 10, yaw / 100, hp, Math.max(1, max));
      else if (st === 2) heli.puppetKill();
      else if (heli.alive) heli.hide();
    }
  }

  private queueHeliHit(index: number, amount: number, part: HitPart, source: string) {
    if (this.heliHits.length >= MAX_HELI_HITS * 2) return;
    this.heliHits.push([index, Math.round(amount * 10), Math.max(0, PARTS.indexOf(part)), source === "grenade" ? 1 : 0]);
  }

  private slotOfCombatant(c: Combatant | null) {
    if (!c) return NO_TARGET;
    if (c.isPlayer && !this.isPeerCombatant(c)) return this.slot;
    for (const p of this.peers.values()) if (p.combatant === c) return p.slot;
    return NO_TARGET;
  }
  private isPeerCombatant(c: Combatant) {
    for (const p of this.peers.values()) if (p.combatant === c) return true;
    return false;
  }

  private sendSnapshot(now: number) {
    const mode = this.mode;
    const players: PlayerVitals[] = [];
    const mine = blankVitals(this.slot);
    this.fillVitals(mine, mode.state, mode.wallet, this.slot, true, this.localReady);
    players.push(mine);
    for (const p of this.peers.values()) players.push(p.vitals);

    const enemies: EnemyRec[] = [];
    for (const a of mode.agents.active) {
      if (a.state === "inactive") continue;
      enemies.push({
        id: a.id,
        type: enemyTypeIndex(a.spec.role),
        elite: a.elite,
        maxHealth: a.maxHealth,
        x: a.position.x, y: a.position.y, z: a.position.z,
        yaw: a.yaw, pitch: a.aimPitch,
        state: Math.max(0, AGENT_STATES.indexOf(a.state)),
        crouched: a.crouched,
        aiming: a.hasLos && a.target !== null,
        health: a.health,
        target: this.slotOfCombatant(a.target),
        charge: a.aimCharge > 0 ? a.aimCharge : 0,
        shots: this.shotsBy.get(a.id) ?? 0,
      });
    }
    this.shotsBy.clear();
    const w = mode.waves;
    const bytes = this.encoder.encode({
      time: now, wave: w.wave, phase: phaseCode(w.phase), timer: w.timer,
      remaining: w.remaining(mode.agents.enemiesAlive), players, enemies,
    });
    const payload: SnapshotPayload & { m: string } = { m: this.setup.matchId, f: this.setup.transport.selfId, b: toBase64(bytes), h: this.buildState(now).b };
    const events = this.events.splice(0);
    if (this.endEvent && this.endRepeats > 0) {
      events.push(this.endEvent);
      this.endRepeats--;
    }
    if (events.length) payload.e = events;
    this.setup.transport.send("snap", payload);
  }

  // ---------------------------------------------------------------------------
  // Client
  // ---------------------------------------------------------------------------

  private drainSnapshots(now: number) {
    const q = this.snapQueue;
    const n = q.length;
    for (let i = 0; i < n; i++) {
      const payload = q[i];
      const arrived = this.snapArrivals[i] ?? now;
      this.lastSnapAt = now;
      let snap = null;
      try {
        snap = this.decoder.apply(fromBase64(payload.b));
      } catch {
        snap = null;
      }
      if (snap) {
        // Arrival time, not this frame's time: frame quantisation would read as jitter.
        this.hostClock.observe(snap.time, arrived);
        this.applyWaves(snap.wave, snap.phase, snap.timer, snap.remaining);
        for (const v of snap.players) {
          if (v.slot === this.slot) {
            if (v.joining && !this.myVitals?.joining) this.bridge.shud.showBanner(this.mode.mission ? "JOINING THE SQUAD" : "JOINING AT THE NEXT WAVE", "YOU DEPLOY WHEN IT'S SAFE", 4, "#86c7ff");
            this.myVitals = v;
          }
          else {
            const p = this.peers.get(v.slot);
            if (p) p.vitals = v;
          }
        }
        for (const e of snap.enemies.values()) this.applyEnemy(e, snap.time);
        for (const id of snap.removed) this.proxies.get(id)?.deactivate();
      }
      // Events are independent of delta sync.
      if (Array.isArray(payload.e)) for (const ev of payload.e) this.onHostEvent(ev);
    }
    q.length = 0;
    this.snapArrivals.length = 0;
  }

  private applyWaves(wave: number, phaseIdx: number, timer: number, remaining: number) {
    const w = this.mode.waves;
    const phase = (PHASES[phaseIdx] ?? "prematch") as WavePhase;
    const prev = w.phase;
    w.wave = wave;
    w.timer = timer;
    // remaining() = queue + alive; clients have no AI, so mirror it through the queue.
    if (w.queue.length !== remaining) {
      w.queue.length = 0;
      for (let i = 0; i < remaining; i++) w.queue.push("rifleman");
    }
    if (this.mode.ended) return;
    w.phase = phase;
    if (phase === prev) return;
    const ctx = this.ctx;
    const shud = this.bridge.shud;
    this.localReady = false;
    if (phase === "combat") {
      this.bridge.crateUsed.fill(false);
      ctx.sfx.waveStart();
      shud.showBanner(`WAVE ${wave}`, `${remaining} HOSTILES INBOUND`, 3, "#f2efe6");
      ctx.emit({ type: "phase", phase: "combat", wave });
    } else if (prev === "combat" && phase === "intermission") {
      ctx.sfx.waveClear();
      const bonus = Math.round((ECONOMY.waveBonusBase + ECONOMY.waveBonusPerWave * wave) * DIFFICULTY[this.mode.config.difficulty].reward);
      shud.moneyPop(bonus, "WAVE BONUS");
      shud.showBanner(`WAVE ${wave} CLEARED`, `+$${bonus}  ·  ARMORIES ONLINE`, 3, "#9be070");
      ctx.emit({ type: "phase", phase: "intermission", wave });
    } else if (phase === "victory") {
      ctx.sfx.waveClear();
      shud.showBanner("OUTPOST HELD", `ALL ${w.target} WAVES CLEARED`, 4, "#9be070");
    }
  }

  private applyEnemy(e: EnemyRec, time: number) {
    const type = ENEMY_TYPES[e.type] ?? "rifleman";
    let px = this.proxies.get(e.id);
    if (px && px.type !== type) {
      px.dispose();
      px = undefined;
    }
    if (!px) {
      px = new RemoteEnemy(this.ctx.scene, e.id, type, (en, amount, part, source) => this.queueClaim(en, amount, part, source));
      this.proxies.set(e.id, px);
    }
    px.apply(e);
    px.buffer.push(time, [e.x, e.y, e.z, e.yaw, e.pitch]);
  }

  /** Host: a client toggled doors. Only doors within reach of where we last saw them. */
  private applyDoorRequests(p: Peer, list: unknown[]) {
    const doors = this.ctx.map.doors;
    if (!doors) return;
    for (const r of list.slice(0, MAX_DOOR_REQUESTS)) {
      if (!Array.isArray(r) || typeof r[0] !== "number" || !Number.isInteger(r[0]) || r[0] < 0 || r[0] >= doors.count) continue;
      const d = doors.def(r[0]);
      if (Math.hypot(d.x - p.pos.x, d.z - p.pos.z) > d.w + 4) continue;
      doors.set(r[0], r[1] === 1, "remote");
    }
  }

  private queueClaim(e: RemoteEnemy, amount: number, part: HitPart, source: string) {
    if (this.claims.length >= 256) return;
    const w = this.ctx.weapons;
    this.claims.push([e.id, Math.round(amount * 10), Math.max(0, PARTS.indexOf(part)), source === "melee" ? 1 : 0, weaponIndex(w.active.def.id), w.stats.shotsFired]);
  }

  private onHostEvent(ev: HostEvent) {
    if (!ev || typeof ev !== "object") return;
    const ctx = this.ctx;
    switch (ev.k) {
      case "hurt": {
        if (ev.to !== this.slot) return;
        const p = ctx.player;
        const dx = ev.x - p.position.x, dz = ev.z - p.position.z;
        const fx = -Math.sin(p.yaw), fz = -Math.cos(p.yaw);
        const rx = Math.cos(p.yaw), rz = -Math.sin(p.yaw);
        const angle = Math.hypot(dx, dz) > 0.5 ? Math.atan2(dx * rx + dz * rz, dx * fx + dz * fz) : null;
        ctx.hud.hurt(ev.a, angle);
        ctx.sfx.hurt(ev.a > 20);
        ctx.shake.add(Math.min(0.22, ev.a / 90));
        this.mode.state.damageTaken += ev.a;
        return;
      }
      case "kill": {
        const def = ENEMIES[ENEMY_TYPES[ev.t] ?? "rifleman"];
        ctx.hud.killfeed(this.nameOf(ev.by), ev.w, def.name, ev.hd);
        if (ev.by === this.slot) {
          this.bridge.shud.moneyPop(ev.$, ev.hd ? "HEADSHOT" : def.type === "warden" ? "BOSS" : "");
          this.bridge.countKill(def.type, ev.hd ? "head" : "body", ev.src);
          if (def.type === "warden") this.bridge.shud.showBanner("WARDEN DOWN", `+$${ev.$}`, 3, "#ffc845");
        }
        return;
      }
      case "fx": {
        if (ev.by === this.slot) return;
        this.playExplosion(this.tmp.set(ev.x / 100, ev.y / 100, ev.z / 100));
        return;
      }
      case "respawn": {
        if (ev.to !== this.slot) return;
        this.spawnLocal(ev.x, ev.z, this.ctx.player.yaw);
        ctx.player.downed = false;
        ctx.weapons.lockSlot = -1;
        this.mode.mission?.onRespawn();
        return;
      }
      case "ms": {
        if (ev.s && typeof ev.s === "object" && ev.s.missionId) this.mode.mission?.applySnapshot(ev.s);
        return;
      }
      case "mev": {
        if (ev.e && typeof ev.e === "object") this.mode.mission?.remoteEvent(ev.e);
        return;
      }
      case "air": {
        this.applyAir(ev.h);
        return;
      }
      case "doors": {
        if (Array.isArray(ev.o)) ctx.map.doors?.applyStates(ev.o);
        return;
      }
      case "drums": {
        if (Array.isArray(ev.s)) this.drums?.applyStates(ev.s);
        return;
      }
      case "roster": {
        this.applyRoster(ev.r);
        return;
      }
      case "wv": {
        if (typeof ev.t === "string") this.bridge.shud.showBanner(ev.t, String(ev.s ?? ""), 3.4, typeof ev.c === "string" ? ev.c : "#f2efe6");
        return;
      }
      case "sq": {
        if (typeof ev.x === "number" && typeof ev.z === "number") this.bridge.incoming?.(ev.x, ev.z, String(ev.l ?? "SQUAD"), !!ev.h, Math.max(0, Math.min(30, Number(ev.eta) || 0)));
        return;
      }
      case "end": {
        if (this.mode.ended) return;
        this.mode.wallet.earned = ev.earned?.[this.slot] ?? this.mode.wallet.earned;
        this.mode.end(ev.victory);
        return;
      }
    }
  }

  private playExplosion(at: THREE.Vector3) {
    const ctx = this.ctx;
    ctx.effects.explosion(at);
    const dist = at.distanceTo(ctx.camera.position);
    ctx.sfx.explosion(at, dist);
    ctx.shake.add(Math.max(0, 0.6 * (1 - dist / 36)));
  }

  private nameOf(slot: number) {
    if (slot === this.slot) return this.ctx.callsign;
    return this.peers.get(slot)?.name ?? "Squad";
  }

  /** Client: adopt the host's roster (late joiners get an avatar; a reused slot swaps its player). */
  private applyRoster(raw: unknown) {
    const list = parseRoster(raw);
    if (!list) return;
    let changed = false;
    for (const entry of list) {
      if (entry.slot === this.slot || entry.id === this.setup.transport.selfId) continue;
      const cur = this.peers.get(entry.slot);
      if (cur && cur.entry.id === entry.id) continue;
      const elsewhere = this.peerById.get(entry.id);
      if (elsewhere) this.removePeer(elsewhere);
      this.setRosterEntry(entry);
      changed = true;
    }
    if (changed) this.setup.onRosterChange?.(this.rosterList.slice());
  }

  /** Client: the host is gone. The lobby shows `NET_END_TEXT[reason]` (lateJoin.ts). */
  private hostLost(reason: NetEndReason) {
    if (this.ended || this.mode.ended) return;
    this.ended = true;
    this.endReason = reason;
    this.bridge.shud.showBanner(reason === "host-left" ? "THE HOST LEFT" : "LOST CONNECTION TO THE HOST", "BACK TO THE PARTY LOBBY", 4, "#ff8a6a");
    this.setup.onHostGone?.(reason);
    this.mode.end(false);
  }

  private clientWatchdog(now: number) {
    if (this.mode.ended) return;
    const silent = now - this.lastSnapAt;
    if (silent > NET.HOST_TIMEOUT_MS) return this.hostLost("host-lost");
    if (this.hostGoneSince >= 0 && now - this.hostGoneSince > 3000 && silent > 1500) return this.hostLost("host-left");
    if (silent > 1500 && now - this.statusBannerAt > 2500) {
      this.statusBannerAt = now;
      this.bridge.shud.showBanner("CONNECTION INTERRUPTED", "RECONNECTING…", 2, "#ffc845");
    }
  }

  clientVitals(): "revived" | "downed" | null {
    const v = this.myVitals;
    if (!v) return null;
    const s = this.mode.state;
    const wasDowned = s.downed;
    s.health = v.health;
    s.maxHealth = v.maxHealth;
    s.armor = v.armor;
    s.bleed = v.bleed;
    s.revive = v.revive;
    s.selfRevives = v.selfRevives;
    s.downed = v.downed || v.dead;
    s.dead = v.dead;
    this.mode.wallet.money = v.money;
    if (!wasDowned && s.downed) {
      s.timesDowned++;
      return "downed";
    }
    if (wasDowned && !s.downed) return "revived";
    return null;
  }

  // ---------------------------------------------------------------------------
  // Rendering remote entities
  // ---------------------------------------------------------------------------

  private updateAvatars(dt: number, now: number) {
    const canShop = this.mode.canShop;
    for (const p of this.peers.values()) {
      const av = p.avatar;
      if (!av) continue;
      const v = p.vitals;
      const status = !p.connected ? "OFFLINE" : v.dead ? "KIA" : v.downed ? "DOWN" : canShop && p.last?.ready ? "READY" : "";
      const as = this.avatarState;
      as.crouched = !!p.last?.crouch;
      as.downed = v.downed && !v.dead;
      as.dead = v.dead;
      as.connected = p.connected && p.heard;
      as.status = status;
      av.update(dt, p.clock.renderTime(now, this.streamDelay(p.entry.id === this.setup.hostId ? this.rates.snapshotHz : this.rates.stateHz)), as);
      if (!av.visible) {
        p.pendingShots = 0;
        continue;
      }
      if (p.pendingShots > 0) {
        p.shotTimer -= dt;
        if (p.shotTimer <= 0) {
          p.pendingShots--;
          const hz = p.entry.id === this.setup.hostId ? this.rates.snapshotHz : this.rates.stateHz;
          p.shotTimer = 1 / hz / Math.max(1, p.pendingShots + 1);
          this.teammateShot(p);
        }
      }
    }
  }

  private readonly avatarState = { crouched: false, downed: false, dead: false, connected: false, status: "" };

  /**
   * Minimum interpolation delay for a stream sent at `hz`: one send interval
   * plus a little slack. ClockSync raises it when the link is jittery, so a
   * calm connection shows teammates/enemies with the least possible lag.
   */
  private streamDelay(hz: number) {
    return Math.ceil(1000 / hz) + NET.INTERP_SLACK_MS;
  }

  private teammateShot(p: Peer) {
    const av = p.avatar!;
    const ctx = this.ctx;
    av.model.fire();
    const m = av.muzzle(this.tmp);
    const dir = av.aimDir(this.tmp2);
    const far = ctx.map.collision.raycast(m.x, m.y, m.z, dir.x, dir.y, dir.z, 120);
    const end = this.tmp3.copy(dir).multiplyScalar(far === Infinity ? 120 : far).add(m);
    ctx.effects.tracer(m, end, false);
    ctx.effects.muzzlePuff(m, dir);
    const wid = WEAPON_IDS[p.last?.weapon ?? 0];
    const heavy = wid && WEAPONS[wid].pellets > 1 ? 1.4 : 1;
    ctx.sfx.enemyShot(m, heavy, m.distanceTo(ctx.camera.position));
  }

  private updateProxies(dt: number, now: number) {
    const rt = this.hostClock.renderTime(now, this.streamDelay(this.rates.snapshotHz));
    for (const e of this.proxies.values()) {
      if (!e.active) continue;
      e.update(dt, rt);
      if (!e.alive) {
        e.pendingShots = 0;
        if (e.laser) e.laser.visible = false;
        continue;
      }
      if (e.type === "sniper") this.sniperLaser(e);
      if (e.pendingShots > 0) {
        e.shotTimer -= dt;
        if (e.shotTimer <= 0) {
          e.pendingShots--;
          e.shotTimer = 1 / this.rates.snapshotHz / Math.max(1, e.pendingShots + 1);
          this.enemyShot(e);
        }
      }
    }
  }

  private targetPoint(slot: number, out: THREE.Vector3) {
    if (slot === this.slot) {
      const p = this.ctx.player;
      return out.set(p.position.x, p.position.y + p.colliderHeight * 0.72, p.position.z);
    }
    const peer = this.peers.get(slot);
    if (!peer?.avatar?.visible) return null;
    return out.copy(peer.avatar.position).setY(peer.avatar.position.y + 1.25);
  }

  private enemyShot(e: RemoteEnemy) {
    const ctx = this.ctx;
    e.model.fire();
    const m = e.model.muzzle.getWorldPosition(this.tmp);
    let end = this.targetPoint(e.target, this.tmp2);
    if (!end) {
      const cp = Math.cos(e.pitch);
      end = this.tmp2.set(Math.sin(e.yaw) * cp, Math.sin(e.pitch), Math.cos(e.yaw) * cp).multiplyScalar(40).add(m);
    }
    end.x += (Math.random() - 0.5) * 1.2;
    end.y += (Math.random() - 0.5) * 0.8;
    end.z += (Math.random() - 0.5) * 1.2;
    ctx.effects.tracer(m, end, true);
    const dir = this.tmp3.subVectors(end, m).normalize();
    ctx.effects.muzzlePuff(m, dir);
    ctx.sfx.enemyShot(m, e.def.weapon.heavy, m.distanceTo(ctx.camera.position));
  }

  private sniperLaser(e: RemoteEnemy) {
    if (!this.laserGeo) {
      this.laserGeo = new THREE.BoxGeometry(1, 1, 1).translate(0, 0, 0.5);
      this.laserMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(4, 0.3, 0.2), transparent: true, opacity: 0.55, blending: THREE.AdditiveBlending, depthWrite: false, fog: false });
    }
    if (!e.laser) {
      e.laser = new THREE.Mesh(this.laserGeo, this.laserMat!);
      e.laser.frustumCulled = false;
      this.ctx.scene.add(e.laser);
    }
    const target = e.charge > 0 ? this.targetPoint(e.target, this.tmp2) : null;
    if (!target) {
      e.laser.visible = false;
      return;
    }
    const m = e.model.muzzle.getWorldPosition(this.tmp);
    const len = m.distanceTo(target);
    e.laser.position.copy(m);
    e.laser.lookAt(target);
    const thick = 0.02 + e.charge * 0.025;
    e.laser.scale.set(thick, thick, len);
    e.laser.visible = true;
  }

  /** Killfeed + banner when a teammate goes down (every machine). */
  private watchPeerDowns() {
    for (const p of this.peers.values()) {
      const down = p.vitals.downed && !p.vitals.dead;
      if (down && !p.wasDowned && p.connected) {
        this.ctx.hud.killfeed("Hostiles", "", p.name, false);
        this.bridge.shud.showBanner(`${p.name.toUpperCase()} IS DOWN`, "HOLD [F] NEXT TO THEM TO REVIVE", 2.4, "#ff8a6a");
      }
      p.wasDowned = down;
    }
  }

  // ---------------------------------------------------------------------------
  // SurvivalNet hooks
  // ---------------------------------------------------------------------------

  revivingMe() {
    if (this.role === "host") return this.isBeingRevived(this.slot);
    return !!this.myVitals?.beingRevived;
  }

  teamWiped() {
    if (this.role !== "host") return false;
    const out = (s: PlayerState) => s.dead || (s.downed && s.selfRevives === 0);
    if (!out(this.mode.state)) return false;
    for (const p of this.peers.values()) if (p.connected && p.heard && !out(p.state)) return false;
    return true;
  }

  interact(_dt: number, holdingF: boolean) {
    this.reviveTarget = NO_TARGET;
    if (!this.mode.state.alive || this.mode.ended) return null;
    const me = this.ctx.player.position;
    let best: Peer | null = null;
    let bestD = REVIVE_RANGE;
    for (const p of this.peers.values()) {
      const v = p.vitals;
      if (!p.connected || !v.downed || v.dead || !p.avatar?.visible) continue;
      const d = Math.hypot(p.avatar.position.x - me.x, p.avatar.position.z - me.z);
      if (d < bestD) {
        bestD = d;
        best = p;
      }
    }
    if (!best) return null;
    if (holdingF) this.reviveTarget = best.slot;
    return { prompt: `HOLD [F] REVIVE ${best.name.toUpperCase()}  (${Math.ceil(best.vitals.bleed)}s)`, progress: best.vitals.revive };
  }

  ready() {
    if (!this.mode.canShop) return;
    if (!this.localReady) {
      this.localReady = true;
      const others = [...this.peers.values()].filter((p) => p.connected && p.heard);
      const waiting = others.filter((p) => !p.last?.ready).length;
      this.bridge.shud.showBanner("READY", waiting ? `WAITING FOR ${waiting} TEAMMATE${waiting > 1 ? "S" : ""}` : "", 1.6, "#9be070");
    }
  }

  killCredit(k: KillInfo) {
    if (this.role !== "host") return false;
    const type = k.agent.spec.role as EnemyType;
    const def = ENEMIES[type];
    const t = enemyTypeIndex(type);
    if (this.attributing < 0) {
      const w = k.source === "melee" ? MELEE.name : k.source === "grenade" ? GRENADE.name : this.ctx.weapons.active.def.name;
      this.events.push({ k: "kill", by: this.slot, t, hd: k.part === "head" && !k.source, src: k.source, w, $: 0 });
      return false;
    }
    const p = this.peers.get(this.attributing);
    if (!p) return false;
    const diff = DIFFICULTY[this.mode.config.difficulty];
    const base = def.reward * diff.reward * (k.agent.elite ? WAVES.elite.reward : 1);
    const money = k.source === "melee" ? ECONOMY.meleeKill * diff.reward + base * 0.5 : k.source === "grenade" ? base + 30 : base + (k.part === "head" ? ECONOMY.headshotBonus : 0);
    const got = p.wallet.add(money);
    const head = k.part === "head" && !k.source;
    this.ctx.hud.killfeed(p.name, this.attributingWeapon, def.name, head);
    this.events.push({ k: "kill", by: p.slot, t, hd: head, src: k.source, w: this.attributingWeapon, $: got });
    if (type === "warden") this.bridge.shud.showBanner("WARDEN DOWN", `${p.name.toUpperCase()} TOOK IT`, 3, "#ffc845");
    return true;
  }

  onExplosion(at: THREE.Vector3) {
    const q: [number, number, number] = [Math.round(at.x * 100), Math.round(at.y * 100), Math.round(at.z * 100)];
    if (this.role === "client") {
      this.explosions.push(q);
      return true;
    }
    this.events.push({ k: "fx", by: this.slot, x: q[0], y: q[1], z: q[2] });
    return false;
  }

  onBuy(id: string, price: number) {
    if (this.role === "client" && price > 0) this.buys.push([id, price]);
  }

  collectTargets(out: THREE.Object3D[]) {
    if (this.role !== "client") return;
    for (const e of this.proxies.values()) {
      if (!e.alive || e.predictedDead) continue;
      const h = e.model.hitboxes;
      for (let i = 0; i < h.length; i++) out.push(h[i]);
    }
  }

  private readonly peerOrder: Peer[] = [];

  /** Minimap: teammates; on clients with radar also the replicated hostiles. */
  mapBlips(out: MapBlip[], radar: boolean) {
    for (const p of this.peers.values()) {
      if (!p.connected) continue;
      const v = p.vitals;
      if (v.dead) continue;
      const pos = p.avatar?.position ?? p.pos;
      if (!pos) continue;
      out.push({ x: pos.x, z: pos.z, kind: v.downed ? "downed" : "ally", yaw: p.avatar?.yaw, label: p.name });
    }
    if (radar && this.role === "client") {
      for (const e of this.proxies.values()) {
        if (!e.alive) continue;
        out.push({ x: e.position.x, z: e.position.z, kind: e.type === "warden" ? "boss" : e.elite ? "elite" : "enemy" });
      }
    }
  }

  /** Host: an incoming squad (clients show the alert and the radar marker). */
  squadIncoming(x: number, z: number, label: string, heavy: boolean, eta: number) {
    if (this.role !== "host") return;
    this.events.push({ k: "sq", x: Math.round(x), z: Math.round(z), l: label, h: heavy, eta: Math.round(eta * 10) / 10 });
  }

  /** Host: a wave banner for clients (sent after the snapshot's own phase banner, so it wins). */
  waveBanner(title: string, sub: string, color: string) {
    if (this.role !== "host") return;
    this.events.push({ k: "wv", t: title, s: sub, c: color });
  }

  teamRows(out: TeamRow[]) {
    const canShop = this.mode.canShop;
    if (this.peerOrder.length !== this.peers.size) {
      this.peerOrder.length = 0;
      for (const p of this.peers.values()) this.peerOrder.push(p);
      this.peerOrder.sort((a, b) => a.slot - b.slot);
    }
    for (const p of this.peerOrder) {
      const v = p.vitals;
      out.push({
        name: p.name,
        health: v.health,
        max: v.maxHealth,
        status: !p.connected ? "OFFLINE" : v.joining ? "JOINING" : v.dead ? "KIA" : v.downed ? `DOWN ${Math.ceil(v.bleed)}s` : canShop && v.ready ? "READY" : "",
      });
    }
  }
}
