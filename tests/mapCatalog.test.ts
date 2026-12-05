import { test } from "node:test";
import assert from "node:assert/strict";
import { MAP_CATALOG } from "../src/game/world/maps/catalog";
import { MAPS } from "../src/game/world/maps/registry";
import { COOP_MAPS } from "../src/game/net/ids";

test("map catalog matches the registry's definitions", () => {
  for (const info of MAP_CATALOG) {
    const entry = MAPS.find((m) => m.id === info.id);
    assert.ok(entry?.def, `${info.id} has a MapDef`);
    assert.equal(entry.def.id, info.id);
    assert.equal(entry.def.name, info.name, `${info.id} name`);
    assert.equal(Boolean(entry.def.survival), info.survival, `${info.id} survival flag`);
  }
  assert.equal(MAPS.length, MAP_CATALOG.length);
});

test("co-op flags match the co-op map list", () => {
  assert.deepEqual(
    MAP_CATALOG.filter((m) => m.coop).map((m) => m.id),
    COOP_MAPS.map((m) => m.id),
  );
});
