import { test } from "node:test";
import assert from "node:assert/strict";
import { firstSync, pickWorldRoom, rankWorldRooms, worldMergeTarget, WORLD_COUNTDOWN_MS, type WorldListing } from "../src/game/net/world";
import type { PeerMeta } from "../src/game/net/transport";
import { defaultCharacter, sanitizeCharacter, sanitizeLook } from "../src/game/character";

const L = (code: string, players: number, status: WorldListing["status"] = "lobby", openedAt = 1000): WorldListing => ({ id: code, code, players, status, openedAt });

test("Main World joins the fullest open lobby", () => {
  const now = 2000;
  assert.equal(pickWorldRoom([L("AAAAA", 1), L("BBBBB", 3), L("CCCCC", 2)], 4, now)?.code, "BBBBB");
});

test("Main World skips full, playing and about-to-launch squads", () => {
  const now = 1000 + WORLD_COUNTDOWN_MS - 500;
  assert.equal(pickWorldRoom([L("AAAAA", 4, "lobby", now), L("BBBBB", 1, "playing", now), L("CCCCC", 1)], 4, now), null);
});

test("Main World ranks every joinable squad so a joiner can fall through", () => {
  const now = 2000;
  const list = [L("AAAAA", 1), L("BBBBB", 3), L("CCCCC", 2), L("DDDDD", 1, "playing")];
  assert.deepEqual(rankWorldRooms(list, 4, now).map((l) => l.code), ["BBBBB", "CCCCC", "AAAAA"]);
  // BBBBB launched while we joined: the next try skips it.
  assert.deepEqual(rankWorldRooms(list, 4, now, new Set(["BBBBB"])).map((l) => l.code), ["CCCCC", "AAAAA"]);
});

test("two fresh Main World squads merge: the younger, still-alone host folds into the older", () => {
  const now = 3000;
  const older = L("AAAAA", 1, "lobby", 1000);
  const younger = L("BBBBB", 1, "lobby", 1500);
  // Each host sees only the other's listing (its own is filtered out by id).
  assert.equal(worldMergeTarget([older], younger, 4, now)?.code, "AAAAA");
  assert.equal(worldMergeTarget([younger], older, 4, now), null);
  // Same second: codes break the tie, so exactly one side moves.
  const twin = L("CCCCC", 1, "lobby", 1000);
  assert.equal(worldMergeTarget([twin], older, 4, now), null);
  assert.equal(worldMergeTarget([older], twin, 4, now)?.code, "AAAAA");
  // Someone already joined us: stay put rather than strand them.
  assert.equal(worldMergeTarget([older], { ...younger, players: 2 }, 4, now), null);
  // Not into a squad without room for us.
  assert.equal(worldMergeTarget([L("AAAAA", 4, "lobby", 1000)], younger, 4, now), null);
});

test("the directory scan ends on the first presence sync", async () => {
  let fire: ((p: PeerMeta[]) => void) | null = null;
  const t0 = Date.now();
  const done = firstSync({ onPresence: (cb) => ((fire = cb), () => (fire = null)) }, 5000);
  setTimeout(() => fire?.([]), 20);
  await done;
  assert.ok(Date.now() - t0 < 1000, "resolved by the sync, not the cap");
  assert.equal(fire, null, "unsubscribed");
  const t1 = Date.now();
  await firstSync({ onPresence: () => () => {} }, 30);
  assert.ok(Date.now() - t1 >= 25, "no sync: the cap");
});

test("character data from storage or peers is validated", () => {
  assert.deepEqual(sanitizeCharacter(null), defaultCharacter());
  const c = sanitizeCharacter({ operator: "wren", look: { uniform: 0x123456, gear: 99, skin: "red" } });
  assert.equal(c.operator, "wren");
  assert.equal(c.look.uniform, 0x123456);
  assert.equal(c.look.gear, defaultCharacter("wren").look.gear);
  assert.equal(c.look.skin, defaultCharacter("wren").look.skin);
  assert.equal(sanitizeLook({ accent: 0x1000000 }).accent, defaultCharacter().look.accent);
});
