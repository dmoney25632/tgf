# Contributing

Thanks for helping build Iron Horizon. This page covers how to make a change and how to add the most common things.

## The loop

```bash
npm install          # Node 22+ (see .nvmrc)
npm run dev          # http://localhost:3000; no Supabase needed for solo play
```

Before opening a pull request, run:

```bash
npm run typecheck && npm run lint && npm test
npm run build && npm run analyze   # if you touched imports, routes or anything bundle-related
```

If you changed anything you can see, check it in the browser on both renderers (`?renderer=webgl` and `?renderer=webgpu`) and with **F3** open. Include before and after screenshots, and the fps and draw calls, in the PR.

## House rules

- **The site imports the game, never the reverse.** `src/game` doesn't import React, Next or anything from `src/app` or `src/components`.
- **Three.js stays out of page bundles.** Only lazy imports reach the engine. `npm run analyze` enforces this.
- **Nothing allocates per frame** in the render, effects or AI hot paths. Pool objects and reuse vectors.
- **Tuning lives in data**, not in engine code: `survival/config.ts`, `weapons/weapons.ts`, the map files, `config.ts` for quality.
- **Co-op tables are append-only.** Weapons and enemy types are sent by index, so add new ones at the end.
- **New pure logic gets a test** in `tests/`. The tests run straight in Node with no browser.
- **Credit every asset** in `public/assets/CREDITS.md`, and follow the licence rules in [docs/ASSET_SOURCES.md](docs/ASSET_SOURCES.md): CC0 first, then CC BY with credit, nothing else without written permission.
- **Comments explain why**, not what.

## Add a map

1. Create `src/game/world/maps/<name>.ts` exporting a `MapDef`: boxes, spawns, and a `survival` layout if it's a survival map (enemy spawns, sniper perches, buy stations, ammo crates).
2. Optional: write a set dressing in `src/game/world/dressing/<name>.ts` for terrain, foliage and props. Register it in `dressing/index.ts` and point `MapDef.dressing` at it.
3. Register the map in `world/maps/registry.ts` and give it a catalog entry (name and lobby blurb) in `world/maps/catalog.ts`. `tests/mapCatalog.test.ts` checks the two agree.
4. For co-op, add it to `COOP_MAPS` in `src/game/net/ids.ts` and set `coop: true` in the catalog.
5. Add a test like `tests/brennhollow.test.ts`: spawns reachable on the nav grid, no stuck props.
6. Profile the build with `?profile` (see [docs/PERFORMANCE.md](docs/PERFORMANCE.md)).

## Add a weapon

1. Add an entry **at the end** of `WEAPONS` in `src/game/weapons/weapons.ts`: stats, slot, shop `price` and viewmodel `model`.
2. For a new look, add a builder to `GUN_BUILDERS` in `weapons/viewmodel/guns.ts`, or an original Blender model through `art/` ([art/README.md](art/README.md)).
3. It appears in the lobby and the armory by slot. To make it an operator's default, set it in `survival/config.ts`.

## Add a game mode

1. Implement `GameMode` (`src/game/core/GameMode.ts`).
2. Construct it in `Engine.ts` for its mode id.
3. Add the option to the lobby: `components/game/mode-summary.ts` (its label) and `mode-picker.tsx` (its tab).

## Port a shader to WebGPU

See the status table in [docs/RENDERING.md](docs/RENDERING.md). Each port is a function in `src/game/render/webgpu/materials.ts` that builds a TSL node material from the original material's uniforms. Use `skyMaterial` and `terrainMaterial` as templates.

## Commits and pull requests

- Write short commit subjects that say what changed for the player or the developer, e.g. "Doors: synthesized hinge, latch and thud sounds".
- Keep one topic per PR. Graphics, gameplay and infrastructure changes are easier to review on their own.
