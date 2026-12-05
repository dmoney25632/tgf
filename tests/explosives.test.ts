import { test } from "node:test";
import assert from "node:assert/strict";
import { DRUM, DrumRules } from "../src/game/world/interaction/explosives";
import { MAPS } from "../src/game/world/maps/registry";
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

test("every map's drums sit inside the map, clear of spawns and of solid boxes", () => {
  const withDrums = MAPS.filter((m) => m.def.explosives?.length);
  assert.ok(withDrums.some((m) => m.id === "brennhollow"));
  for (const { id, def } of withDrums) {
    const drums = def.explosives!;
    for (const [i, d] of drums.entries()) {
      const where = `${id} drum ${i} (${d.x}, ${d.z})`;
      assert.ok(Math.abs(d.x) < def.size / 2 - 1 && Math.abs(d.z) < def.size / 2 - 1, `${where} is inside the map`);
      for (const s of def.spawns) assert.ok(Math.hypot(d.x - s.x, d.z - s.z) > GRENADE.radius, `${where}: blast can't reach the spawn`);
      const y0 = d.y ?? 0;
      for (const b of def.boxes) {
        if (b.decor) continue;
        const by = b.y ?? 0;
        // Footprint vs box on the ground plane, only where their heights overlap.
        if (by >= y0 + DRUM.height - 0.02 || by + b.h <= y0 + 0.02) continue;
        const ox = DRUM.radius + b.w / 2 - Math.abs(d.x - b.x), oz = DRUM.radius + b.d / 2 - Math.abs(d.z - b.z);
        assert.ok(!(ox > 0.02 && oz > 0.02), `${where} overlaps a ${b.tag ?? "box"} at (${b.x}, ${b.z})`);
      }
    }
    // Drums are separate props: no two share a spot.
    for (let a = 0; a < drums.length; a++)
      for (let b = a + 1; b < drums.length; b++)
        assert.ok(Math.hypot(drums[a].x - drums[b].x, drums[a].z - drums[b].z) >= DRUM.radius * 2, `${id} drums ${a} and ${b} overlap`);
  }
});
