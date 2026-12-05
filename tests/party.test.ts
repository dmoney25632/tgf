// Party lobby rules (src/game/net/partyState.ts): host election and
// migration, the host's accepted roster, the join watchdog, ready/start,
// launch and host-tool authentication, version and duplicate-tab checks.
// The last tests run the rules over real LocalTransport presence.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BUILD_ID,
  PARTY,
  acceptLaunch,
  buildId,
  currentHost,
  duplicateTabVerdict,
  electHost,
  joinVerdict,
  launchRoster,
  nextAccepted,
  partyMembers,
  partyPath,
  readControl,
  rosterEntries,
  shouldClaimHost,
  shouldStepDown,
  startState,
} from "../src/game/net/partyState";
import { LocalTransport } from "../src/game/net/localTransport";
import type { PeerMeta, RoomMeta } from "../src/game/net/transport";
import { NET } from "../src/game/net/protocol";

const P = (id: string, joinedAt: number, extra: Partial<PeerMeta> = {}): PeerMeta => ({
  id,
  name: id.toUpperCase(),
  host: false,
  ready: false,
  operator: "ridge",
  primary: "m4a1",
  secondary: "m9",
  joinedAt,
  build: BUILD_ID,
  ...extra,
});
const ROOM: RoomMeta = { mapId: "brennhollow", difficulty: "regular", waveTarget: 10, startWave: 1, status: "lobby" };
const H = (id: string, joinedAt: number, room: Partial<RoomMeta> = {}, extra: Partial<PeerMeta> = {}) => P(id, joinedAt, { host: true, ready: true, room: { ...ROOM, ...room }, ...extra });
const shuffle = <T,>(a: T[]) => [...a].reverse();

test("build id is the co-op version plus the asset hash", () => {
  assert.equal(buildId(1, undefined), "1");
  assert.equal(buildId(1, "abc123"), "1.abc123");
  assert.equal(PARTY.MAX, NET.MAX_PLAYERS);
  assert.equal(partyPath("K7QX2"), "/play/iron-horizon?room=K7QX2");
});

test("presence picks one host: the most senior claimer; a named heir wins the swap", () => {
  const a = H("a", 100);
  const b = H("b", 200);
  assert.equal(currentHost([b, a])?.id, "a");
  assert.equal(currentHost([P("x", 1)]), null);
  // Same joinedAt: id breaks the tie the same way everywhere.
  assert.equal(currentHost([H("z", 5), H("m", 5)])?.id, "m");
  // a hands over to b: as soon as b claims, b is host, so a steps down rather than b.
  const abdicating = H("a", 100, {}, { handoff: "b" });
  assert.equal(currentHost([abdicating, b])?.id, "b");
  assert.equal(shouldStepDown("a", [abdicating, b]), true);
  assert.equal(shouldStepDown("b", [abdicating, b]), false);
  // Until b claims, a still hosts (and b is told to take over).
  assert.equal(currentHost([abdicating, P("b", 200)])?.id, "a");
  assert.equal(shouldClaimHost({ selfId: "b", peers: [abdicating, P("b", 200)], hostGoneMs: 0 }), true);
  assert.equal(shouldClaimHost({ selfId: "c", peers: [abdicating, P("b", 200), P("c", 300)], hostGoneMs: 99_999 }), false);
});

test("host leaves: every peer elects the same oldest player, after the grace period", () => {
  const left = [P("c", 300), P("b", 200), P("d", 400)];
  assert.equal(electHost(left), "b");
  assert.equal(electHost(shuffle(left)), "b");
  assert.equal(electHost([P("q", 7), P("p", 7)]), "p", "ties break by id");
  for (const self of ["b", "c", "d"]) {
    assert.equal(shouldClaimHost({ selfId: self, peers: left, hostGoneMs: PARTY.HOST_GRACE_MS - 1 }), false, `${self} waits out the grace`);
    assert.equal(shouldClaimHost({ selfId: self, peers: left, hostGoneMs: PARTY.HOST_GRACE_MS }), self === "b");
  }
  // A returning former host takes the room straight back if nobody hosts...
  assert.equal(shouldClaimHost({ selfId: "a", peers: [...left, P("a", 900)], hostGoneMs: 0, formerHost: true }), true);
  // ...but not once someone else leads.
  assert.equal(shouldClaimHost({ selfId: "a", peers: [H("b", 200), P("a", 900)], hostGoneMs: 0, formerHost: true }), false);
  // A successor named on the way out wins over seniority.
  assert.equal(electHost([P("b", 200, { handoff: "d" }), P("d", 400)]), "d");
});

test("accepted roster: capped, sticky, kicked and other builds stay out", () => {
  const peers = [H("h", 1), P("a", 50), P("b", 20), P("c", 30), P("d", 40), P("old", 10, { build: "0" })];
  const first = nextAccepted({ hostId: "h", peers });
  assert.deepEqual(first, ["h", "b", "c", "d"], "host, then newcomers by seniority, never past the cap");
  assert.equal(first.length, PARTY.MAX);
  // c leaves: a gets the slot; earlier members keep theirs.
  const second = nextAccepted({ hostId: "h", peers: peers.filter((p) => p.id !== "c"), prev: first });
  assert.deepEqual(second, ["h", "b", "d", "a"]);
  // Kicked players never come back in.
  assert.deepEqual(nextAccepted({ hostId: "h", peers, prev: second, kicked: ["b"] }), ["h", "d", "a", "c"]);
  // Mid-match a roster member reloading keeps their slot.
  assert.deepEqual(nextAccepted({ hostId: "h", peers: [H("h", 1), P("a", 50)], prev: ["h", "b"], hold: ["b"] }), ["h", "b", "a"]);
});

test("join watchdog: waiting, joined, full, timeout, not found, version, kicked", () => {
  const me = P("me", 500);
  const v = (peers: PeerMeta[], elapsedMs: number, o: { publicRoom?: boolean; formerHost?: boolean } = {}) => joinVerdict({ selfId: "me", peers: [me, ...peers], elapsedMs, ...o });
  const T = PARTY.JOIN_TIMEOUT_MS;
  assert.equal(v([], 100), "waiting", "presence may not have arrived yet");
  assert.equal(v([], T), "not-found");
  assert.equal(v([P("x", 1)], T), "waiting", "others but no host: migration in progress");
  assert.equal(v([P("x", 1)], T * 2), "not-found");
  assert.equal(v([H("h", 1, { accepted: ["h"] })], 100), "waiting");
  assert.equal(v([H("h", 1, { accepted: ["h", "me"] })], 100), "joined");
  const four = ["h", "a", "b", "c"];
  assert.equal(v([H("h", 1, { accepted: four })], T - 1), "waiting");
  assert.equal(v([H("h", 1, { accepted: four })], T), "full", "the host decides who's in, not our clock");
  assert.equal(v([H("h", 1, { accepted: ["h"] })], T), "timeout");
  assert.equal(v([H("h", 1, { accepted: ["h"] }, { build: "0.old" })], 0), "version");
  assert.equal(v([H("h", 1, { accepted: ["h"] }, { build: undefined })], 0), "version", "a host from before builds were sent");
  assert.equal(v([H("h", 1, { accepted: ["h"], kicked: ["me"] })], 0), "kicked");
  assert.equal(v([H("h", 1, { accepted: ["h"], status: "playing" })], 0, { publicRoom: true }), "launched");
  assert.equal(v([], PARTY.CLAIM_SETTLE_MS, { formerHost: true }), "claim");
  assert.equal(v([], PARTY.CLAIM_SETTLE_MS - 1, { formerHost: true }), "waiting");
});

test("start needs every accepted player ready; the launch roster is exactly who was let in", () => {
  const peers = [H("h", 1), P("a", 2, { ready: true }), P("b", 3), P("late", 4, { ready: true })];
  const accepted = ["h", "a", "b"];
  assert.deepEqual(startState("h", peers, accepted), { canStart: false, waiting: 1, players: 3 });
  peers[2] = { ...peers[2], ready: true };
  assert.deepEqual(startState("h", peers, accepted), { canStart: true, waiting: 0, players: 3 });
  const roster = rosterEntries(launchRoster("h", peers, accepted));
  assert.deepEqual(roster.map((r) => [r.id, r.slot]), [["h", 0], ["a", 1], ["b", 2]]);
  // Nobody past the cap, even if a stale accepted list were longer.
  const many = [H("h", 1), ...["a", "b", "c", "d", "e"].map((id, i) => P(id, i + 2, { ready: true }))];
  assert.equal(launchRoster("h", many, ["h", "a", "b", "c", "d", "e"]).length, PARTY.MAX);
  // Members, waiting joiners and other builds are told apart for the lobby.
  const m = partyMembers([...peers, P("odd", 9, { build: "x" })], H("h", 1, { accepted }));
  assert.deepEqual(m.inParty.map((p) => p.id), ["h", "a", "b"]);
  assert.deepEqual(m.pending.map((p) => p.id), ["late"]);
  assert.deepEqual(m.mismatched.map((p) => p.id), ["odd"]);
});

test("launch and host tools are honoured only from the current host", () => {
  const peers = [H("h", 1), P("me", 2), P("evil", 3)];
  const launch = (hostId: string, ids = ["h", "me"]) => ({ matchId: "m1", hostId, roster: ids.map((id, slot) => ({ id, slot })), settings: ROOM });
  assert.equal(acceptLaunch(launch("h"), "me", peers), true);
  assert.equal(acceptLaunch(launch("evil"), "me", peers), false, "spoofed launch");
  assert.equal(acceptLaunch(launch("h", ["h"]), "me", peers), false, "not in the roster");
  assert.equal(acceptLaunch({ hostId: "h" }, "me", peers), false, "malformed");
  assert.equal(acceptLaunch(launch("h"), "h", peers), false, "the host never launches itself from the wire");
  assert.equal(readControl({ t: "kick", id: "me", from: "h" }, "me", peers), "kicked");
  assert.equal(readControl({ t: "lead", id: "me", from: "h" }, "me", peers), "lead");
  assert.equal(readControl({ t: "kick", id: "me", from: "evil" }, "me", peers), null);
  assert.equal(readControl({ t: "kick", id: "other", from: "h" }, "me", peers), null);
  assert.equal(readControl({ t: "nuke", id: "me", from: "h" }, "me", peers), null);
});

test("two tabs on one account: the newer tab yields", () => {
  assert.equal(duplicateTabVerdict({ joinedAt: 200, tab: "b" }, [{ joinedAt: 100, tab: "a" }]), "yield");
  assert.equal(duplicateTabVerdict({ joinedAt: 100, tab: "a" }, [{ joinedAt: 200, tab: "b" }]), "keep");
  assert.equal(duplicateTabVerdict({ joinedAt: 100, tab: "b" }, [{ joinedAt: 100, tab: "a" }]), "yield", "tie: tab nonce decides");
  assert.equal(duplicateTabVerdict({ joinedAt: 100, tab: "a" }, [{ joinedAt: 50, tab: "a" }]), "keep", "our own echo");
});

// ---------------------------------------------------------------------------
// Over the LocalTransport loopback (BroadcastChannel; Node has one, but no window)
// ---------------------------------------------------------------------------
(globalThis as { window?: unknown }).window ??= { addEventListener() {}, removeEventListener() {} };

async function until(ok: () => boolean, what: string) {
  for (const t0 = Date.now(); !ok(); ) {
    if (Date.now() - t0 > 3000) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function peer(meta: PeerMeta, room: string) {
  const t = new LocalTransport(meta.id, room);
  await t.connect();
  t.track(meta);
  return t;
}

test("over presence, the remaining peers agree on one new host when the host leaves", async () => {
  const room = `PARTY${Date.now()}`;
  const host = await peer(H("h", 100, { accepted: ["h", "b", "c"] }), room);
  const b = await peer(P("b", 300), room);
  const c = await peer(P("c", 200), room);
  try {
    await until(() => [host, b, c].every((t) => t.peers().length === 3), "everyone sees everyone");
    assert.equal(currentHost(b.peers())?.id, "h");
    assert.equal(joinVerdict({ selfId: "b", peers: b.peers(), elapsedMs: 0 }), "joined");
    host.close();
    await until(() => b.peers().length === 2 && c.peers().length === 2, "the host's leave reaches both");
    assert.equal(currentHost(b.peers()), null);
    const winners = [b, c].filter((t) => shouldClaimHost({ selfId: t.selfId, peers: t.peers(), hostGoneMs: PARTY.HOST_GRACE_MS }));
    assert.deepEqual(winners.map((t) => t.selfId), ["c"], "exactly one peer, the oldest, takes over");
    c.track(H("c", 200));
    await until(() => currentHost(b.peers())?.id === "c", "b sees the new host");
  } finally {
    for (const t of [host, b, c]) t.close();
  }
});

test("over presence, a second tab on the same id is reported, not merged", async () => {
  const room = `DUPE${Date.now()}`;
  const first = await peer(P("me", 100, { tab: "t1" }), room);
  const friend = await peer(P("f", 150, { tab: "t3" }), room);
  const second = await peer(P("me", 200, { tab: "t2" }), room);
  try {
    await until(() => second.selfDuplicates().length === 1 && first.selfDuplicates().length === 1, "both tabs notice the other");
    assert.equal(duplicateTabVerdict({ joinedAt: 200, tab: "t2" }, second.selfDuplicates()), "yield");
    assert.equal(duplicateTabVerdict({ joinedAt: 100, tab: "t1" }, first.selfDuplicates()), "keep");
    // Each tab's own roster still lists itself once.
    assert.equal(first.peers().filter((p) => p.id === "me").length, 1);
    second.close();
    await until(() => first.selfDuplicates().length === 0, "the yielding tab's leave clears it");
  } finally {
    for (const t of [first, friend, second]) t.close();
  }
});
