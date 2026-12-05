// Fuel drums in online co-op: the host owns them. A client's bullets only
// queue requests, the host runs the rules and chains, and clients mirror the
// host's drum codes (burning, gone) without ever resolving a blast. The wire
// additions ride the existing JSON side channels. The second half drives real
// CoopSurvivalNet peers over the LocalTransport (BroadcastChannel) loopback,
// with the engine and game mode stubbed down to what the drum path touches.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import { CollisionWorld } from "../src/game/world/Collision";
import { DRUM, DRUM_BURNING, DRUM_GONE, DRUM_STANDING, ExplosiveDrums, MAX_DRUM_REQUESTS, type MapExplosive } from "../src/game/world/interaction/explosives";
import type { HostEvent, StatePayload } from "../src/game/net/protocol";
import { CoopSurvivalNet } from "../src/game/net/CoopSurvivalNet";
import { LocalTransport } from "../src/game/net/localTransport";
import type { RosterEntry } from "../src/game/net/transport";
import { WEAPON_IDS } from "../src/game/net/ids";
import { PlayerState } from "../src/game/survival/PlayerState";
import { Wallet } from "../src/game/survival/ShopSystem";
import { GRENADE } from "../src/game/weapons/weapons";

const noop = { spawn() {} };
const fx = { fire: noop, smoke: noop, sparks: noop };

/** Three drums: 0 and 1 in one cluster, 2 well out of chain reach. */
const DEFS: MapExplosive[] = [{ x: 0, z: 0 }, { x: 1.5, z: 0 }, { x: 20, z: 0 }];

function world() {
  const w = new CollisionWorld();
  w.add(new THREE.Box3(new THREE.Vector3(-50, -1, -50), new THREE.Vector3(50, 0, 50)));
  return w;
}

/** One peer's drums, wired the way Engine wires them (onExplode → blast). */
function peer(authority: boolean) {
  const w = world();
  const log = { explosions: 0, ignites: 0, blasts: 0 };
  const drums: ExplosiveDrums = new ExplosiveDrums(new THREE.Group(), w, DEFS, fx, {
    onExplode: (at) => {
      log.explosions++;
      drums.blast(at);
    },
    onIgnite: () => log.ignites++,
  });
  drums.authority = authority;
  drums.onBlast = () => log.blasts++;
  return { drums, log, w };
}

/** A bullet hitting drum i's shell. */
const shell = (i: number) => new THREE.Vector3(DEFS[i].x + DRUM.radius, 0.5, DEFS[i].z);
/** Host → client through JSON, as the snapshot side channel carries it. */
const wire = (host: ExplosiveDrums): HostEvent => JSON.parse(JSON.stringify({ k: "drums", s: host.states() }));
const apply = (client: ExplosiveDrums, ev: HostEvent) => {
  if (ev.k === "drums") client.applyStates(ev.s);
};
function run(d: ExplosiveDrums, seconds: number) {
  for (let t = 0; t < seconds; t += 1 / 60) d.update(1 / 60);
}

test("drum codes are fixed wire values", () => {
  assert.deepEqual([DRUM_STANDING, DRUM_BURNING, DRUM_GONE], [0, 1, 2]);
  const extras: StatePayload = { b: "AAAA", dh: [0, 0, 2] };
  assert.deepEqual(JSON.parse(JSON.stringify(extras)), extras);
});

test("a client's hit is a request: sparks only, no local ignition", () => {
  const client = peer(false);
  for (let k = 0; k < DRUM.hp + 2; k++) assert.equal(client.drums.shot(shell(0)), true);
  assert.equal(client.drums.rules.burning(0), false, "the client never runs the rules");
  assert.deepEqual(client.drums.drainRequests(), Array(DRUM.hp + 2).fill(0));
  assert.deepEqual(client.drums.requests, []);
  for (let k = 0; k < 40; k++) client.drums.shot(shell(1));
  assert.equal(client.drums.requests.length, MAX_DRUM_REQUESTS, "a flood of hits is capped per message");
});

test("host ignites from a client's hits, both sides burn, the host alone blows it up, once", () => {
  const host = peer(true), client = peer(false);
  for (let k = 0; k < DRUM.hp; k++) client.drums.shot(shell(2));
  const v0 = host.drums.version;
  for (const i of client.drums.drainRequests()) host.drums.hit(i);
  assert.ok(host.drums.rules.burning(2), "host lit it");
  assert.ok(host.drums.version > v0, "a change the host will broadcast");
  apply(client.drums, wire(host.drums));
  assert.ok(client.drums.rules.burning(2), "client mirrors the burn");
  assert.equal(client.log.ignites, 1, "client plays the ignition once");
  apply(client.drums, wire(host.drums));
  assert.equal(client.log.ignites, 1, "a repeated state doesn't replay it");

  // The client never counts the fuse down on its own.
  run(client.drums, DRUM.burn * 3);
  assert.ok(client.drums.rules.burning(2));
  assert.equal(client.log.explosions, 0, "no blast (and no damage) resolved on the client");

  run(host.drums, DRUM.burn * 1.4);
  assert.equal(host.log.explosions, 1, "the host resolves the blast once");
  assert.equal(host.log.blasts, 1, "teammates' damage hook runs once");
  assert.equal(host.drums.drumAt(shell(2)), -1);

  apply(client.drums, wire(host.drums));
  assert.equal(client.drums.rules.drums[2].alive, false, "gone on the client too");
  assert.equal(client.drums.drumAt(shell(2)), -1, "and out of its hit tests");
  assert.equal(client.drums.mesh.count, 2);
  assert.equal(client.log.explosions, 0, "the fireball comes from the host's fx event, not the drum state");
  // A late hit on a spent drum does nothing on the host.
  host.drums.hit(2);
  assert.equal(host.log.explosions, 1);
});

test("chains run on the host; a client's own blasts never light drums", () => {
  const host = peer(true), client = peer(false);
  client.drums.blast(new THREE.Vector3(0.7, 0.4, 0));
  assert.equal(client.drums.rules.burning(0) || client.drums.rules.burning(1), false);

  for (let k = 0; k < DRUM.hp; k++) host.drums.hit(0);
  run(host.drums, DRUM.burn * 1.4 + 1);
  assert.equal(host.log.explosions, 2, "drum 0 went off and took drum 1 with it");
  assert.equal(host.log.blasts, 2);
  assert.ok(host.drums.rules.drums[2].alive, "the far drum is out of chain reach");
  apply(client.drums, wire(host.drums));
  assert.deepEqual(client.drums.states(), [DRUM_GONE, DRUM_GONE, DRUM_STANDING]);
  assert.equal(client.drums.mesh.count, 1);
});

test("a late joiner adopts the drum state: gone ones are gone, burning ones burn", () => {
  const host = peer(true);
  for (let k = 0; k < DRUM.hp; k++) host.drums.hit(2);
  host.drums.rules.drums[0].alive = false; // spent earlier
  host.drums.rules.drums[0].fuse = -1;
  const late = peer(false);
  apply(late.drums, wire(host.drums));
  assert.deepEqual(late.drums.states(), [DRUM_GONE, DRUM_STANDING, DRUM_BURNING]);
  assert.equal(late.drums.mesh.count, 2);
  assert.equal(late.drums.drumAt(shell(0)), -1);
  // Garbage from the wire is ignored, and the host never adopts states.
  late.drums.applyStates(["x", null, 7]);
  assert.deepEqual(late.drums.states(), [DRUM_GONE, DRUM_STANDING, DRUM_BURNING]);
  host.drums.applyStates([DRUM_GONE, DRUM_GONE, DRUM_GONE]);
  assert.ok(host.drums.rules.drums[1].alive);
});

test("solo drums behave as before: authority by default, no requests", () => {
  const solo = peer(true);
  for (let k = 0; k < DRUM.hp; k++) solo.drums.shot(shell(2));
  assert.ok(solo.drums.rules.burning(2));
  assert.deepEqual(solo.drums.requests, []);
  run(solo.drums, DRUM.burn * 1.4);
  assert.equal(solo.log.explosions, 1);
});

// ---------------------------------------------------------------------------
// CoopSurvivalNet over the local transport
// ---------------------------------------------------------------------------

// LocalTransport listens for pagehide; Node has BroadcastChannel but no window.
(globalThis as { window?: unknown }).window ??= { addEventListener() {}, removeEventListener() {} };

const ROSTER: RosterEntry[] = [
  { id: "h", name: "Host", slot: 0, operator: "ridge" },
  { id: "c", name: "Client", slot: 1, operator: "ridge" },
  { id: "l", name: "Late", slot: 2, operator: "ridge" },
];
/** BroadcastChannel delivery is async: wait (up to 3 s) until `ok()` holds. */
async function until(ok: () => boolean, what: string) {
  for (const t0 = Date.now(); !ok(); ) {
    if (Date.now() - t0 > 3000) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/**
 * One peer: a real CoopSurvivalNet + ExplosiveDrums, with Engine's drum
 * wiring (onExplode → onExplosion: mode resolves unless the net took it, then
 * drums.blast) and attach()'s transport subscriptions, minus the avatars.
 */
async function side(id: string, room: string, at: [number, number]) {
  const transport = new LocalTransport(id, room);
  await transport.connect();
  const net = new CoopSurvivalNet({ transport, matchId: "m", hostId: "h", roster: ROSTER, settings: { mapId: "brennhollow", difficulty: "regular", waveTarget: 10, startWave: 1 } });
  const log = { drumBlasts: 0, resolved: 0, fx: 0, hurt: 0, ignites: 0, agentBlasts: 0 };
  const w = world();
  const drums: ExplosiveDrums = new ExplosiveDrums(new THREE.Group(), w, DEFS, fx, {
    onExplode: (p) => {
      log.drumBlasts++;
      if (!net.onExplosion(p)) log.resolved++; // SurvivalGameMode.onExplosion: host / solo resolve damage
      drums.blast(p);
    },
    onIgnite: () => log.ignites++,
  });
  net.bindDrums(drums);
  const feet = new THREE.Vector3(at[0], 0, at[1]);
  const state = new PlayerState();
  const mode = {
    state, wallet: new Wallet(), ended: false, config: { difficulty: "regular" }, mission: undefined,
    agents: { active: [], enemiesAlive: 0, explode: () => log.agentBlasts++ },
    waves: { wave: 1, phase: "combat", timer: 0, queue: [] as string[], remaining: () => 0 },
  };
  const ctx = {
    map: { collision: w }, camera: { position: new THREE.Vector3(at[0], 1.6, at[1]) },
    hud: { killfeed() {}, hurt: () => log.hurt++ }, effects: { explosion: () => log.fx++ },
    sfx: { explosion() {}, hurt() {} }, shake: { add() {} }, input: { isDown: () => false }, grenades: { throwProgress: -1 },
    player: { feetPosition: feet, position: feet, yaw: 0, pitch: 0, crouching: false, sliding: false, sprinting: false, grounded: true },
    weapons: { stats: { shotsFired: 0 }, active: { def: { id: WEAPON_IDS[0] } }, adsAmount: 0, reloading: false },
    callsign: id,
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const n = net as any;
  Object.assign(n, { mode, ctx, bridge: { shud: { showBanner() {}, moneyPop() {} }, crateUsed: [], countKill() {} } });
  transport.on("s", (p) => n.onState(p));
  transport.on("snap", (p) => {
    const sp = p as { m?: string; h?: string };
    if (net.role !== "client" || sp?.m !== "m") return;
    if (typeof sp.h === "string") n.onState({ m: sp.m, b: sp.h });
    n.snapQueue.push(sp);
    n.snapArrivals.push(performance.now());
  });
  return {
    net, drums, log, state, transport,
    /** Client: one state message (carries drum hits / grenade claims). */
    sendState: () => transport.send("s", n.buildState(performance.now())),
    /** Host: queue drum state, then one snapshot. */
    snapshot: () => {
      n.syncDrums(0);
      n.sendSnapshot(performance.now());
    },
    /** Host: resolve a teammate's queued grenade claims (hostSimulate does this every frame). */
    grenades: (slot: number) => n.applyExplosions(n.peers.get(slot)),
    /** Client: wait for `count` snapshots, then apply them (and their events). */
    drain: async (count = 1) => {
      await until(() => n.snapQueue.length >= count, `${count} snapshot(s) on ${id}`);
      n.drainSnapshots(performance.now());
    },
    /** Host: state messages heard from a slot so far. */
    heardFrom: (slot: number) => (n.peers.get(slot).last?.seq ?? 0) as number,
    peerHealth: (slot: number) => n.peers.get(slot).state.health as number,
    close: () => {
      net.dispose();
      transport.close();
    },
  };
}

/** The share of a grenade a player takes from a drum blast at distance d (the host's rule). */
const drumDamage = (d: number) => GRENADE.maxDamage * GRENADE.selfDamage * DRUM.selfScale * Math.pow(1 - d / GRENADE.radius, 1.15);

test("net: a client's shot reaches the host, which lights the drum; both see it burn and blow; damage lands once", async () => {
  const room = "dn1";
  // Client stands 2 m from the lone drum 2, the host far off.
  const host = await side("h", room, [-30, 0]);
  const client = await side("c", room, [DEFS[2].x + 2, 0]);
  try {
    for (let k = 0; k < DRUM.hp; k++) client.drums.shot(shell(2));
    assert.equal(client.drums.rules.burning(2), false, "the client doesn't light it itself");
    client.sendState();
    await until(() => host.heardFrom(1) > 0, "the client's state");
    assert.ok(host.drums.rules.burning(2), "the host lit it from the client's hits");
    assert.deepEqual(client.drums.requests, [], "requests went out with the state message");

    host.snapshot();
    await client.drain();
    assert.ok(client.drums.rules.burning(2), "the client mirrors the burn");
    assert.equal(client.log.ignites, 1);

    run(client.drums, DRUM.burn * 3);
    assert.equal(client.log.drumBlasts, 0, "the client never blows a drum up itself");
    run(host.drums, DRUM.burn * 1.4);
    assert.equal(host.log.drumBlasts, 1);
    assert.equal(host.log.resolved, 1, "the host resolves the blast (enemies, its own player) once");
    const expected = 100 - drumDamage(new THREE.Vector3(DEFS[2].x + 2, 0.9, 0).distanceTo(new THREE.Vector3(DEFS[2].x, 0.75, 0)));
    assert.ok(Math.abs(host.peerHealth(1) - expected) < 0.01, `teammate took one drum blast (${host.peerHealth(1)} vs ${expected})`);
    assert.equal(host.state.health, 100, "the far-off host is untouched");

    host.snapshot();
    host.snapshot();
    await client.drain(2);
    assert.equal(client.drums.rules.drums[2].alive, false, "gone on the client");
    assert.equal(client.drums.drumAt(shell(2)), -1);
    assert.equal(client.log.fx, 1, "the client plays the fireball once (the host's fx event)");
    assert.equal(client.log.hurt, 1, "and gets one hurt event");
    assert.equal(client.log.resolved, 0, "the client never resolves drum damage");
    assert.ok(Math.abs(host.peerHealth(1) - expected) < 0.01, "a resent drum state doesn't hurt again");
  } finally {
    host.close();
    client.close();
  }
});

test("net: chains run on the host and reach the client; a teammate's grenade lights drums", async () => {
  const room = "dn2";
  const host = await side("h", room, [-30, 0]);
  const client = await side("c", room, [-6, 6]);
  try {
    for (let k = 0; k < DRUM.hp; k++) client.drums.shot(shell(0));
    client.sendState();
    await until(() => host.heardFrom(1) > 0, "the client's state");
    run(host.drums, DRUM.burn * 1.4 + 1);
    assert.equal(host.log.drumBlasts, 2, "drum 0 took drum 1 with it");
    assert.ok(host.drums.rules.drums[2].alive, "the far drum is out of reach");

    // The client's grenade by drum 2: claimed to the host, which lights the drum.
    client.net.onExplosion(new THREE.Vector3(DEFS[2].x - 1, 0.2, 0));
    client.drums.blast(new THREE.Vector3(DEFS[2].x - 1, 0.2, 0)); // Engine does this too: a no-op on clients
    assert.equal(client.drums.rules.burning(2), false);
    const seen = host.heardFrom(1);
    client.sendState();
    await until(() => host.heardFrom(1) > seen, "the client's grenade claim");
    host.grenades(1);
    assert.ok(host.drums.rules.burning(2), "the teammate's grenade lit it on the host");

    host.snapshot();
    await client.drain();
    assert.deepEqual(client.drums.states(), [DRUM_GONE, DRUM_GONE, DRUM_BURNING]);
    assert.equal(client.drums.mesh.count, 1);
    assert.equal(client.log.fx, 2, "two drum fireballs (its own grenade's fx event is skipped)");
  } finally {
    host.close();
    client.close();
  }
});

test("net: a late joiner gets the drum state as soon as the host hears it", async () => {
  const room = "dn3";
  const host = await side("h", room, [-30, 0]);
  try {
    host.drums.rules.drums[0].alive = false;
    host.drums.version++;
    for (let k = 0; k < DRUM.hp; k++) host.drums.hit(2);
    host.snapshot(); // nobody's listening yet: this state is lost on the late joiner
    const late = await side("l", room, [-6, 6]);
    try {
      host.snapshot(); // unchanged, and the resend timer hasn't come round
      await late.drain();
      assert.deepEqual(late.drums.states(), [DRUM_STANDING, DRUM_STANDING, DRUM_STANDING], "no drum state in that one");
      late.sendState();
      await until(() => host.heardFrom(2) > 0, "the late joiner's state");
      host.snapshot(); // the host just heard a new peer: drum state goes out now
      await late.drain();
      assert.deepEqual(late.drums.states(), [DRUM_GONE, DRUM_STANDING, DRUM_BURNING]);
      assert.equal(late.drums.mesh.count, 2);
    } finally {
      late.close();
    }
  } finally {
    host.close();
  }
});
