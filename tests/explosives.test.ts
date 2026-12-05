import { test } from "node:test";
import assert from "node:assert/strict";
import { DRUM, DrumRules } from "../src/game/world/interaction/explosives";
import { BRENNHOLLOW } from "../src/game/world/maps/brennhollow";
import { GRENADE } from "../src/game/weapons/weapons";

test("a drum lights after DRUM.hp hits, burns, then goes off once", () => {
  const r = new DrumRules(1, () => 0);
  const out: number[] = [];
  for (let k = 1; k < DRUM.hp; k++) assert.equal(r.shot(0), false);
  assert.equal(r.shot(0), true, "the last hit lights it");
  assert.ok(r.burning(0));
  assert.deepEqual(r.step(DRUM.burn - 0.01, out), []);
  assert.deepEqual(r.step(0.02, out), [0]);
  assert.equal(r.drums[0].alive, false);
  assert.deepEqual(r.step(5, out), [], "a spent drum never fires again");
  assert.equal(r.shot(0), false);
});

test("shooting a burning drum hurries the fuse", () => {
  const r = new DrumRules(1, () => 0);
  for (let k = 0; k < DRUM.hp; k++) r.shot(0);
  const before = r.drums[0].fuse;
  r.shot(0);
  assert.ok(Math.abs(r.drums[0].fuse - (before - DRUM.hurry)) < 1e-9);
});

test("blasts chain drums in reach with a short fuse, not ones out of reach", () => {
  const r = new DrumRules(2, () => 0);
  r.blast(0, 1);
  r.blast(1, DRUM.chainRadius + 0.5);
  assert.ok(r.burning(0));
  assert.ok(r.drums[0].fuse <= DRUM.chainFuse[1] + 0.1);
  assert.equal(r.burning(1), false);
  // A blast never lengthens a fuse that's already short.
  r.drums[0].fuse = 0.05;
  r.blast(0, 0.5);
  assert.equal(r.drums[0].fuse, 0.05);
});

test("Brennhollow's drums sit inside the map and off the player spawn", () => {
  const drums = BRENNHOLLOW.explosives ?? [];
  assert.ok(drums.length >= 8);
  const s = BRENNHOLLOW.spawns[0];
  for (const d of drums) {
    assert.ok(Math.abs(d.x) < BRENNHOLLOW.size / 2 - 2 && Math.abs(d.z) < BRENNHOLLOW.size / 2 - 2);
    assert.ok(Math.hypot(d.x - s.x, d.z - s.z) > GRENADE.radius, "no drum blast reaches the spawn");
  }
});
