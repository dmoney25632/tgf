// Friends: the pure presence / invite / list helpers, and the dev-only
// LocalFriends service driven over a real BroadcastChannel (Node has one).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LocalFriends,
  canInvite,
  describeFriend,
  friendlyError,
  friendsKind,
  isCallsign,
  joinableCode,
  mergeInvite,
  myPresence,
  parseInvite,
  parsePresence,
  pickPresence,
  pruneInvites,
  sortFriends,
  type Friend,
  type PartyInvite,
} from "../src/game/net/friends";

const friend = (over: Partial<Friend> = {}): Friend => ({ id: "f", callsign: "Ghost", status: "accepted", incoming: false, presence: null, ...over });

test("callsigns follow the profiles rule", () => {
  assert.ok(isCallsign("Ghost_1"));
  assert.ok(isCallsign("  abc  "));
  assert.ok(!isCallsign("ab"));
  assert.ok(!isCallsign("way-too-long-callsign"));
  assert.ok(!isCallsign("bad name"));
});

test("parsePresence validates and clamps untrusted payloads", () => {
  assert.equal(parsePresence(null), null);
  assert.equal(parsePresence({ state: "afk" }), null);
  assert.deepEqual(parsePresence({ state: "online", players: 1, max: 1 }), { state: "online", players: 1, max: 1 });
  // Codes are normalized; online players don't advertise a party.
  assert.deepEqual(parsePresence({ state: "in_party", partyCode: "k7qx-2", players: 2, max: 4 }), { state: "in_party", partyCode: "K7QX2", players: 2, max: 4 });
  assert.equal(parsePresence({ state: "online", partyCode: "K7QX2", players: 1, max: 4 })?.partyCode, undefined);
  assert.equal(parsePresence({ state: "in_party", partyCode: "IIIII", players: 2, max: 4 })?.partyCode, undefined);
  const wild = parsePresence({ state: "in_party", players: 99, max: 4, build: "x".repeat(100) })!;
  assert.equal(wild.players, 4);
  assert.equal(wild.build, undefined);
});

test("pickPresence shows the busiest tab of a multi-tab friend", () => {
  assert.equal(pickPresence([]), null);
  const p = pickPresence([{ state: "online", players: 1, max: 1 }, { state: "in_match", players: 3, max: 4 }, { state: "in_party", partyCode: "K7QX2", players: 2, max: 4 }, "junk"]);
  assert.equal(p?.state, "in_match");
});

test("parseInvite accepts the DB trigger payload and drops expired or bad ones", () => {
  const now = Date.parse("2026-12-05T12:00:00Z");
  const ok = parseInvite({ id: 7, from_id: "u1", from_name: "Ghost", code: "k7qx2", created_at: "2026-12-05T11:59:00Z", expires_at: "2026-12-05T12:04:00Z" }, now);
  assert.deepEqual(ok, { id: "7", fromId: "u1", fromName: "Ghost", code: "K7QX2", at: Date.parse("2026-12-05T11:59:00Z"), expiresAt: Date.parse("2026-12-05T12:04:00Z") });
  assert.equal(parseInvite({ id: 8, from_id: "u1", from_name: "Ghost", code: "K7QX2", expires_at: "2026-12-05T11:00:00Z" }, now), null);
  assert.equal(parseInvite({ from_id: "u1", from_name: "Ghost", code: "nope" }, now), null);
  assert.equal(parseInvite({ from_name: "Ghost", code: "K7QX2" }, now), null);
  // No expiry given: the default TTL applies from created_at.
  const dev = parseInvite({ id: "x", from_id: "u1", from_name: "Ghost", code: "K7QX2", created_at: now }, now)!;
  assert.ok(dev.expiresAt > now);
});

test("mergeInvite keeps one per sender, newest first, and prunes expired", () => {
  const now = 1_000_000;
  const inv = (id: string, fromId: string, expiresAt = now + 60_000): PartyInvite => ({ id, fromId, fromName: fromId, code: "K7QX2", at: now, expiresAt });
  let list: PartyInvite[] = [];
  list = mergeInvite(list, inv("1", "a"), now);
  list = mergeInvite(list, inv("2", "b"), now);
  list = mergeInvite(list, inv("3", "a"), now);
  assert.deepEqual(list.map((i) => i.id), ["3", "2"]);
  list = mergeInvite([inv("old", "c", now - 1), ...list], inv("4", "d"), now);
  assert.deepEqual(list.map((i) => i.id), ["4", "3", "2"]);
  assert.deepEqual(pruneInvites([inv("x", "a", now - 1), inv("y", "b")], now).map((i) => i.id), ["y"]);
});

test("friend labels, join and invite rules", () => {
  const party = { state: "in_party" as const, partyCode: "K7QX2", players: 2, max: 4 };
  assert.equal(describeFriend(friend()), "Offline");
  assert.equal(describeFriend(friend({ presence: { state: "online", players: 1, max: 1 } })), "Online");
  assert.equal(describeFriend(friend({ presence: party })), "In party 2/4");
  assert.equal(describeFriend(friend({ presence: { state: "in_match", players: 3, max: 4 } })), "In match");
  assert.equal(describeFriend(friend({ status: "pending", incoming: true })), "Wants to be friends");
  assert.equal(describeFriend(friend({ status: "pending" })), "Request sent");

  assert.equal(joinableCode(friend({ presence: party })), "K7QX2");
  assert.equal(joinableCode(friend({ presence: { ...party, players: 4 } })), null, "full");
  assert.equal(joinableCode(friend({ presence: { ...party, state: "in_match" } })), null, "mid-match");
  assert.equal(joinableCode(friend({ presence: party }), { code: "K7QX2", players: 2, max: 4 }), null, "already together");
  assert.equal(joinableCode(friend({ status: "pending", presence: party })), null);

  const mine = { code: "ABCDE", players: 1, max: 4 };
  assert.ok(canInvite(friend({ presence: { state: "online", players: 1, max: 1 } }), mine));
  assert.ok(!canInvite(friend(), mine), "offline");
  assert.ok(!canInvite(friend({ presence: { state: "online", players: 1, max: 1 } }), null), "no party");
  assert.ok(!canInvite(friend({ presence: { ...party, partyCode: "ABCDE" } }), mine), "already in it");
  assert.ok(!canInvite(friend({ presence: { state: "online", players: 1, max: 1 } }), { ...mine, players: 4 }), "full");
});

test("sortFriends: requests, online (busiest first), offline, outgoing", () => {
  const list = sortFriends([
    friend({ id: "1", callsign: "zed" }),
    friend({ id: "2", callsign: "Out", status: "pending" }),
    friend({ id: "3", callsign: "bravo", presence: { state: "online", players: 1, max: 1 } }),
    friend({ id: "4", callsign: "In", status: "pending", incoming: true }),
    friend({ id: "5", callsign: "alpha", presence: { state: "in_match", players: 2, max: 4 } }),
    friend({ id: "6", callsign: "Amy" }),
  ]);
  assert.deepEqual(list.map((f) => f.id), ["4", "5", "3", "6", "1", "2"]);
});

test("myPresence builds what you publish", () => {
  assert.equal(myPresence({}), null);
  assert.deepEqual(myPresence({ party: { code: "K7QX2", players: 2, max: 4 } }), { state: "in_party", partyCode: "K7QX2", players: 2, max: 4 });
  assert.equal(myPresence({ party: { code: "K7QX2", players: 2, max: 4 }, inMatch: true })?.state, "in_match");
  assert.deepEqual(myPresence({ build: "abc" }), { state: "online", players: 1, max: 1, build: "abc" });
});

test("friendsKind follows page.tsx's party rule and never goes local in production", () => {
  assert.equal(friendsKind("supabase", "production"), "supabase");
  assert.equal(friendsKind("local", "development"), "local");
  assert.equal(friendsKind("local", "production"), null);
  assert.equal(friendsKind(null, "development"), null);
});

test("friendlyError maps RPC errors to one line", () => {
  assert.equal(friendlyError({ code: "P0002", message: "no player with that callsign" }), "No player with that callsign.");
  assert.equal(friendlyError({ code: "54000", message: "friend list is full (100)" }), "Friend list is full (100).");
  assert.equal(friendlyError(new Error("boom")), "boom");
});

// ---------------------------------------------------------------------------
// LocalFriends over a real BroadcastChannel
// ---------------------------------------------------------------------------

async function until(ok: () => boolean, what: string) {
  for (const t0 = Date.now(); !ok(); ) {
    if (Date.now() - t0 > 3000) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

test("LocalFriends: tabs see each other, follow presence, invite and leave", async () => {
  const channel = `tgf-friends-test-${process.pid}`;
  const a = new LocalFriends("tab-a", "Alpha", { heartbeatMs: 50, timeoutMs: 400, channel });
  const b = new LocalFriends("tab-b", "Bravo", { heartbeatMs: 50, timeoutMs: 400, channel });
  try {
    let pushes = 0;
    const off = a.onFriends(() => pushes++);
    await a.start();
    await b.start();

    await until(() => a.friends().some((f) => f.id === "tab-b") && b.friends().some((f) => f.id === "tab-a"), "tabs to meet");
    const seen = a.friends().find((f) => f.id === "tab-b")!;
    assert.equal(seen.nearby, true);
    assert.equal(seen.status, "accepted");
    assert.match(seen.callsign, /Bravo/);
    assert.ok(pushes > 0);
    // Snapshot is stable between changes (useSyncExternalStore relies on it).
    assert.equal(a.friends(), a.friends());
    off();

    assert.deepEqual(await a.search("bravo"), { id: "tab-b", callsign: "Bravo" });
    assert.equal(await a.search("nobody"), null);
    await assert.rejects(a.add("nobody"), (e: { code?: string }) => e.code === "P0002");

    // Presence: b opens a party, a sees "In party 1/4" and can join.
    b.setMyStatus({ state: "in_party", partyCode: "K7QX2", players: 1, max: 4 });
    await until(() => a.friends().find((f) => f.id === "tab-b")?.presence?.state === "in_party", "party presence");
    assert.equal(joinableCode(a.friends().find((f) => f.id === "tab-b")!), "K7QX2");

    // Invite: a invites b to a's party; only b receives it.
    await assert.rejects(a.invite("tab-b", "bad"), (e: { code?: string }) => e.code === "22023");
    await assert.rejects(a.invite("tab-zzz", "ABCDE"), (e: { code?: string }) => e.code === "42501");
    await a.invite("tab-b", "abcde");
    await until(() => b.invites().length === 1, "invite delivery");
    const inv = b.invites()[0];
    assert.equal(inv.fromId, "tab-a");
    assert.equal(inv.fromName, "Alpha");
    assert.equal(inv.code, "ABCDE");
    assert.equal(a.invites().length, 0);
    b.dismissInvite(inv.id);
    assert.equal(b.invites().length, 0);

    // Remove hides the tab; invites from it are ignored; add brings it back.
    await b.remove("tab-a");
    assert.ok(!b.friends().some((f) => f.id === "tab-a"));
    await a.invite("tab-b", "ABCDE");
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(b.invites().length, 0);
    assert.equal(await b.add("Alpha"), "friends");
    assert.ok(b.friends().some((f) => f.id === "tab-a"));

    // Closing a tab says goodbye.
    b.close();
    await until(() => !a.friends().some((f) => f.id === "tab-b"), "goodbye");
  } finally {
    a.close();
    b.close();
  }
});

test("LocalFriends: a tab that vanishes without saying goodbye times out", async () => {
  const channel = `tgf-friends-test-timeout-${process.pid}`;
  const a = new LocalFriends("tab-a", "Alpha", { heartbeatMs: 30, timeoutMs: 150, channel });
  const ghost = new BroadcastChannel(channel);
  try {
    await a.start();
    ghost.postMessage({ t: "hello", id: "ghost", name: "Ghost", presence: null });
    await until(() => a.friends().some((f) => f.id === "ghost"), "ghost hello");
    // Presence defaults to online for a tab that hasn't published any.
    assert.equal(a.friends().find((f) => f.id === "ghost")?.presence?.state, "online");
    await until(() => !a.friends().some((f) => f.id === "ghost"), "ghost timeout");
  } finally {
    ghost.close();
    a.close();
  }
});
