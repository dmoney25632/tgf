// Late join into a running co-op match, host-authority hardening and the
// host-left outcome. Real CoopSurvivalNet peers talk over the LocalTransport
// (BroadcastChannel) loopback, attached to stubbed game modes; avatars are
// stubbed (no WebGL / canvas in Node) but counted.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import { CollisionWorld } from "../src/game/world/Collision";
import { CoopSurvivalNet } from "../src/game/net/CoopSurvivalNet";
import { LocalTransport } from "../src/game/net/localTransport";
import type { PeerMeta, RoomSettings, RosterEntry } from "../src/game/net/transport";
import { WEAPON_IDS } from "../src/game/net/ids";
import { launchFromRoom, matchJoinState, NET_END_TEXT, parseRoster, requestLateJoin, type MatchLaunch } from "../src/game/net/lateJoin";
import { encodePlayerState, NET, SnapshotDecoder, SnapshotEncoder, type HostEvent, type PlayerVitals } from "../src/game/net/protocol";
import { PlayerState } from "../src/game/survival/PlayerState";
import { Wallet } from "../src/game/survival/ShopSystem";
import { ECONOMY } from "../src/game/survival/config";
import { toBase64 } from "../src/game/net/codec";

// LocalTransport listens for pagehide; Node has BroadcastChannel but no window.
(globalThis as { window?: unknown }).window ??= { addEventListener() {}, removeEventListener() {} };

const SETTINGS: RoomSettings = { mapId: "brennhollow", difficulty: "regular", waveTarget: 10, startWave: 1 };
const SPAWN = new THREE.Vector3(5, 0, 5);
const entry = (id: string, slot: number): RosterEntry => ({ id, name: id.toUpperCase(), slot, operator: "ridge" });

async function until(ok: () => boolean, what: string) {
  for (const t0 = Date.now(); !ok(); ) {
    if (Date.now() - t0 > 3000) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));

function meta(id: string, room?: PeerMeta["room"]): PeerMeta {
  return { id, name: id.toUpperCase(), host: id === "h", ready: true, operator: "ridge", primary: WEAPON_IDS[0], secondary: WEAPON_IDS[1], joinedAt: 0, ...(room ? { room } : {}) };
}

async function connect(id: string, room: string) {
  const t = new LocalTransport(id, room);
  await t.connect();
  return t;
}

/** One peer: a real CoopSurvivalNet attached to a stubbed mode + engine context. */
function side(transport: LocalTransport, roster: RosterEntry[], phase = "combat", wave = 3) {
  const id = transport.selfId;
  const log = { banners: [] as string[], spawns: [] as [number, number][], ended: null as boolean | null, gone: null as string | null, rosters: [] as RosterEntry[][], avatars: [] as string[], disposed: [] as string[] };
  const net = new CoopSurvivalNet({
    transport, matchId: "m", hostId: "h", roster, settings: SETTINGS,
    onHostGone: (r) => (log.gone = r),
    onRosterChange: (r) => log.rosters.push(r),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const n = net as any;
  n.createAvatar = (e: RosterEntry) => {
    log.avatars.push(e.id);
    return { buffer: { push() {} }, actions: { observe() {}, reset() {} }, dispose: () => log.disposed.push(e.id), position: new THREE.Vector3(), visible: false };
  };
  const collision = new CollisionWorld();
  collision.add(new THREE.Box3(new THREE.Vector3(-50, -1, -50), new THREE.Vector3(50, 0, 50)));
  const feet = new THREE.Vector3();
  const mode = {
    state: new PlayerState(), wallet: new Wallet(), ended: false, config: { difficulty: "regular" }, mission: undefined, canShop: false,
    loadout: { maxHealth: 100 },
    nav: { nearestWalkable: () => -1 },
    agents: { active: [], enemiesAlive: 0, explode() {}, net: null as null | { targets: unknown[] } },
    waves: { wave, phase, timer: 0, target: 10, queue: [] as string[], remaining: () => 0, skip() {} },
    end(victory: boolean) {
      mode.ended = true;
      log.ended = victory;
    },
  };
  const ctx = {
    map: { collision }, scene: new THREE.Scene(), callsign: id,
    spawnPoint: (out: THREE.Vector3) => (out.copy(SPAWN), { yaw: 0 }),
    camera: { position: new THREE.Vector3() },
    hud: { killfeed() {}, hurt() {} }, effects: { explosion() {} },
    sfx: { explosion() {}, hurt() {}, waveStart() {}, waveClear() {} }, shake: { add() {} }, emit() {},
    input: { isDown: () => false }, grenades: { throwProgress: -1 },
    player: {
      feetPosition: feet, position: feet, yaw: 0, pitch: 0, crouching: false, sliding: false, sprinting: false, grounded: true, downed: false,
      spawn: (at: THREE.Vector3) => {
        feet.copy(at);
        log.spawns.push([at.x, at.z]);
      },
    },
    weapons: { stats: { shotsFired: 0 }, active: { def: { id: WEAPON_IDS[0] } }, adsAmount: 0, reloading: false, lockSlot: -1 },
  };
  const bridge = { shud: { showBanner: (t: string) => log.banners.push(t), moneyPop() {} }, crateUsed: [], countKill() {} };
  net.attach(mode as never, ctx as never, bridge as never);
  return {
    net, n, mode, log, transport,
    /** Host: one frame of simulation, then a snapshot. */
    frame: (dt = 0.05) => {
      n.hostSimulate(dt);
      n.sendSnapshot(performance.now());
    },
    /** Client: one state message. */
    sendState: () => transport.send("s", n.buildState(performance.now())),
    /** Client: wait for `count` snapshots, then apply them. */
    drain: async (count = 1) => {
      await until(() => n.snapQueue.length >= count, `${count} snapshot(s) on ${id}`);
      n.drainSnapshots(performance.now());
    },
    heardFrom: (slot: number) => (n.peers.get(slot)?.last?.seq ?? 0) as number,
    vitals: () => n.myVitals as PlayerVitals | null,
    close: () => {
      net.dispose();
      transport.close();
    },
  };
}

// ---------------------------------------------------------------------------
// Lobby helpers (no Three.js)
// ---------------------------------------------------------------------------

test("lobby helpers: join state, launch from the host's presence, roster parsing", () => {
  const roster = [entry("h", 0), entry("c", 1)];
  const room = { ...SETTINGS, status: "playing" as const, matchId: "m", roster };
  assert.equal(matchJoinState(undefined, "j"), "none");
  assert.equal(matchJoinState({ ...room, status: "lobby" }, "j"), "none");
  assert.equal(matchJoinState(room, "c"), "member");
  assert.equal(matchJoinState(room, "j"), "open");
  const full = { ...room, roster: [entry("h", 0), entry("a", 1), entry("b", 2), entry("c", 3)] };
  assert.equal(matchJoinState(full, "j"), "full");
  assert.equal(matchJoinState(full, "j", [meta("h"), meta("a"), meta("b")]), "open", "c left: their slot can be reused");

  assert.equal(launchFromRoom(meta("h", room), "j"), null);
  assert.deepEqual(launchFromRoom(meta("h", room), "c"), { matchId: "m", roster, settings: room, hostId: "h" });

  assert.deepEqual(parseRoster(JSON.parse(JSON.stringify(roster))), roster);
  assert.equal(parseRoster([entry("a", 1), entry("b", 1)]), null, "duplicate slots");
  assert.equal(parseRoster([{ id: "a", name: "A", slot: 9, operator: "ridge" }]), null, "slot out of range");
  assert.equal(parseRoster("nope"), null);
  assert.equal(parseRoster([{ id: "a", name: "A", slot: 1, operator: "<script>" }])?.[0].operator, "ridge");
  assert.match(NET_END_TEXT["host-left"], /Host left: back to the party lobby/);
});

test("vitals carry the late-join flag in a spare bit; older records decode the same", () => {
  const v = (over: Partial<PlayerVitals> = {}): PlayerVitals => ({
    slot: 2, downed: true, dead: true, beingRevived: false, connected: true, ready: false,
    health: 0, maxHealth: 100, armor: 0, bleed: 0, revive: 0, selfRevives: 0, money: 1800, ...over,
  });
  const enc = new SnapshotEncoder();
  const dec = new SnapshotDecoder();
  const snap = dec.apply(enc.encode({ time: 1, wave: 3, phase: 1, timer: 0, remaining: 0, players: [v({ joining: true }), v({ slot: 1 })], enemies: [] }))!;
  assert.deepEqual(snap.players[0], v({ joining: true }));
  assert.deepEqual(snap.players[1], v({ slot: 1 }), "no `joining` key when it's off");
});

// ---------------------------------------------------------------------------
// Late join over the loopback
// ---------------------------------------------------------------------------

test("late join mid-wave: slot, roster and avatar everywhere, full state, spawn at the wave break", async () => {
  const room = "lj1";
  const roster = [entry("h", 0), entry("c", 1)];
  const ht = await connect("h", room), ct = await connect("c", room), jt = await connect("j", room);
  const hostRoom = { ...SETTINGS, status: "playing" as const, matchId: "m", roster };
  ht.track(meta("h", hostRoom));
  ct.track(meta("c"));
  jt.track(meta("j"));
  const host = side(ht, roster), client = side(ct, roster);
  let joiner: ReturnType<typeof side> | null = null;
  let cancel = () => {};
  try {
    assert.throws(() => side(jt, roster), /Not in this match's roster/, "outsiders still can't build a net");
    await until(() => ht.peers().some((p) => p.id === "j"), "the joiner's presence on the host");
    // Clients in the room start talking, so the host has heard everyone.
    client.sendState();
    await until(() => host.heardFrom(1) > 0, "the client's state");
    assert.equal(client.net.rates.stateHz, 20, "two players: full rates");

    // The joiner's lobby asks; the host admits automatically and announces the roster.
    let launch: MatchLaunch | null = null;
    cancel = requestLateJoin(jt, meta("h", hostRoom), (l) => (launch = l), { retryMs: 50 });
    await until(() => host.net.roster.length === 3, "the host to admit the joiner");
    assert.deepEqual(host.net.roster.map((r) => [r.id, r.slot]), [["h", 0], ["c", 1], ["j", 2]]);
    assert.deepEqual(host.log.rosters.at(-1)?.map((r) => r.id), ["h", "c", "j"], "the host lobby gets the roster to republish");
    assert.equal(host.net.rates.stateHz, 12, "three players: rates step down for the message budget");
    assert.equal(host.mode.agents.net!.targets.length, 2, "the AI can target the joiner (once they're up)");

    host.frame();
    await client.drain();
    await until(() => launch !== null, "the joiner to see itself in the roster");
    assert.deepEqual(launch!.roster.map((r) => r.id), ["h", "c", "j"]);
    assert.equal(launch!.hostId, "h");
    assert.ok(client.log.avatars.includes("j"), "the other client builds the joiner's avatar");
    assert.equal(client.net.roster.length, 3);
    assert.equal(client.net.rates.stateHz, 12, "and adopts the three-player rates");
    assert.deepEqual(client.log.rosters.at(-1)?.map((r) => r.id), ["h", "c", "j"]);

    // The joiner builds its net like a rejoin and says hello.
    joiner = side(jt, launch!.roster, "prematch", 1);
    assert.equal(joiner.net.slot, 2);
    assert.deepEqual(joiner.log.avatars.sort(), ["c", "h"], "the joiner sees both teammates");
    joiner.sendState();
    await until(() => host.heardFrom(2) > 0, "the joiner's first state");
    host.frame();
    await joiner.drain();
    assert.ok(joiner.n.decoder.isSynced, "a keyframe came first");
    assert.equal(joiner.mode.waves.wave, 3, "wave mirrored");
    assert.equal(joiner.mode.waves.phase, "combat");
    assert.equal(joiner.net.lateJoinState, "waiting", "mid-wave: wait for the break");
    assert.ok(joiner.log.banners.includes("JOINING AT THE NEXT WAVE"));
    assert.equal(joiner.vitals()?.money, ECONOMY.startMoney + ECONOMY.catchUpPerWave * 2, "catch-up funds for the waves missed");
    assert.equal(joiner.vitals()?.dead, true, "sits out as KIA");
    assert.equal(host.n.peers.get(2).combatant.targetable, false, "the AI leaves a waiting joiner alone");

    // Wave clears: the joiner deploys at the team spawn.
    host.mode.waves.phase = "intermission";
    const spawnsBefore = joiner.log.spawns.length;
    host.frame();
    await joiner.drain();
    assert.equal(joiner.net.lateJoinState, null);
    assert.equal(joiner.log.spawns.length, spawnsBefore + 1, "respawned by the host");
    const [x, z] = joiner.log.spawns.at(-1)!;
    assert.ok(Math.hypot(x - SPAWN.x, z - SPAWN.z) < 2.5, `near the team spawn (${x}, ${z})`);
    assert.equal(joiner.vitals()?.dead, false);
    assert.ok(host.n.peers.get(2).combatant.targetable, "in the fight now");

    // A repeated request from a member is harmless.
    jt.send("s", { m: "m", f: "j", j: 1 });
    await settle();
    assert.equal(host.net.roster.length, 3);
  } finally {
    cancel();
    joiner?.close();
    client.close();
    host.close();
  }
});

test("late join between waves deploys right away; a full room refuses; a departed player's slot is reused", async () => {
  const room = "lj2";
  const roster = [entry("h", 0), entry("a", 1), entry("b", 2), entry("c", 3)];
  const ht = await connect("h", room), jt = await connect("j", room), at = await connect("a", room);
  ht.track(meta("h"));
  at.track(meta("a"));
  jt.track(meta("j"));
  const host = side(ht, roster, "intermission");
  try {
    await until(() => ht.peers().some((p) => p.id === "j") && ht.peers().some((p) => p.id === "a"), "presence");
    // b and c never showed up in the room, but haven't left either: no free slot... until c says bye.
    host.n.peers.get(2).connected = true;
    host.n.peers.get(3).connected = true;
    assert.equal(host.net.admit("j"), null, "four players: full");
    host.n.onBye({ id: "c", m: "m" });
    const e = host.net.admit("j");
    assert.deepEqual(e && [e.id, e.slot], ["j", 3], "c's slot goes to the joiner");
    assert.equal(host.net.roster.length, 4);
    assert.ok(host.log.disposed.includes("c"), "the old avatar is gone");
    assert.equal(host.net.admit("h"), null, "the host can't admit itself");

    const joiner = side(jt, host.net.roster.slice(), "prematch", 1);
    try {
      joiner.sendState();
      await until(() => host.heardFrom(3) > 0, "the joiner's state");
      host.frame();
      await joiner.drain();
      assert.equal(joiner.net.lateJoinState, null, "between waves: no waiting");
      assert.equal(joiner.vitals()?.dead, false);
      assert.ok(joiner.log.spawns.length >= 2, "attach spawn, then the host's respawn");
    } finally {
      joiner.close();
    }
  } finally {
    at.close();
    host.close();
  }
});

// ---------------------------------------------------------------------------
// Host authority
// ---------------------------------------------------------------------------

test("snapshots and host events are accepted only from the host; state only from its roster owner", async () => {
  const room = "lj3";
  const roster = [entry("h", 0), entry("c", 1), entry("d", 2)];
  const ht = await connect("h", room), ct = await connect("c", room), rogue = await connect("d", room);
  const host = side(ht, roster), client = side(ct, roster);
  try {
    // A forged snapshot: valid bytes, an "end" event, claiming every sender id but the host's.
    const enc = new SnapshotEncoder();
    const bytes = toBase64(enc.encode({ time: 1, wave: 9, phase: 4, timer: 0, remaining: 0, players: [], enemies: [] }));
    const end: HostEvent = { k: "end", victory: true, earned: [] };
    for (const f of ["d", "c", undefined, "x"]) rogue.send("snap", { m: "m", f, b: bytes, e: [end], h: bytes });
    // Forged player state: an outsider, a member posing as another slot, and no sender id.
    const state = (slot: number) => toBase64(encodePlayerState({
      slot, seq: 5, time: 1, x: 0, y: 0, z: 0, yaw: 0, pitch: 0, crouch: false, sprint: false, slide: false, grounded: true,
      ads: false, downed: false, selfReviving: false, ready: true, weapon: 0, shots: 30, reviveTarget: 255,
    }));
    rogue.send("s", { m: "m", f: "x", b: state(2) });
    rogue.send("s", { m: "m", f: "d", b: state(1) });
    rogue.send("s", { m: "m", b: state(1) });
    rogue.send("s", { m: "m", f: "d", b: state(2), c: [[1, 9999, 0, 0, 0, 1]] });
    await until(() => host.heardFrom(2) > 0, "d's own state");
    await settle();
    assert.equal(client.n.snapQueue.length, 0, "no forged snapshot was queued");
    assert.equal(client.heardFrom(0), 0, "no forged host pose either");
    assert.equal(host.heardFrom(1), 0, "nobody speaks for slot 1 but c");
    assert.equal(client.heardFrom(1), 0);
    assert.equal(host.heardFrom(2), 5, "d's own state counts");

    host.frame();
    await client.drain();
    assert.equal(client.mode.ended, false, "the forged end never landed");
    assert.equal(client.mode.waves.wave, 3);
    assert.ok(client.heardFrom(0) > 0, "the real host's pose is heard");
  } finally {
    rogue.close();
    client.close();
    host.close();
  }
});

// ---------------------------------------------------------------------------
// Host leaves
// ---------------------------------------------------------------------------

test("host leaves mid-match: clients end with the host-left reason, not a connection error", async () => {
  const room = "lj4";
  const roster = [entry("h", 0), entry("c", 1)];
  const ht = await connect("h", room), ct = await connect("c", room);
  const host = side(ht, roster), client = side(ct, roster);
  try {
    host.frame();
    await client.drain();
    // A teammate's bye is not the host's.
    ht.send("bye", { id: "x", m: "m" });
    host.close();
    await until(() => client.mode.ended, "the client to end the match");
    assert.equal(client.net.endReason, "host-left");
    assert.equal(client.log.gone, "host-left");
    assert.equal(client.log.ended, false);
    assert.ok(client.log.banners.includes("THE HOST LEFT"));
  } finally {
    client.close();
  }
});

test("host goes silent: the watchdog ends with host-lost", async () => {
  const ct = await connect("c", "lj5");
  const client = side(ct, [entry("h", 0), entry("c", 1)]);
  try {
    client.n.lastSnapAt = performance.now() - NET.HOST_TIMEOUT_MS - 1;
    client.n.clientWatchdog(performance.now());
    assert.equal(client.net.endReason, "host-lost");
    assert.equal(client.log.gone, "host-lost");
    assert.ok(NET_END_TEXT["host-lost"].length > 0);
  } finally {
    client.close();
  }
});
