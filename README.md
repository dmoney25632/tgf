# TGF · Iron Horizon

**A modern military first-person shooter that runs in your browser.** No install, no launcher: open a link, pick an operator, and you're holding the line against waves of enemies, alone or with your squad.

Iron Horizon is the first game on **TGF**, a platform for browser-native FPS games built on Next.js and Three.js.

```
 ┌──────────────────────────────────────────────────────────────┐
 │  SURVIVAL   ·  hold the compound against escalating waves     │
 │  MISSIONS   ·  five story operations, including a stealth op  │
 │  CO-OP      ·  party up with friends over Supabase Realtime   │
 │  RANGE      ·  pop-up targets and steel plates out to 70 m    │
 └──────────────────────────────────────────────────────────────┘
```

---

## What's in it

| | |
| --- | --- |
| **8 maps** | A walled desert outpost, an oil refinery, a gravel works, a shelled hillside village, a five-storey favela, a bridge over a gorge, a misty night depot and a training yard |
| **5 missions** | A campaign against the Ashen Front, including a night-time stealth op |
| **28 weapons** | Rifles, SMGs, LMGs, shotguns, snipers, sidearms, melee and three grenade types, each with its own recoil, sound and viewmodel |
| **4 operators** | Assault, Support, Recon and Heavy, each with its own perk and starting kit |
| **Smart enemies** | Riflemen, Breachers, Juggernauts, Marksmen, Officers and The Warden mini-boss. They navigate, take cover, flinch and miss like people |
| **Co-op** | Host-authoritative netcode with client prediction, interpolation and server-side hit checks |
| **Every device** | Keyboard and mouse, gamepad, and phone touch controls. Quality presets that adapt to hold your display's refresh rate |
| **Two renderers** | WebGL2 by default, and an opt-in **WebGPU** renderer with temporal anti-aliasing (TAA) and GTAO ambient occlusion |

## Quick start

You need **Node 22+** (see `.nvmrc`).

```bash
npm install
npm run dev
```

Open <http://localhost:3000>, go to **Play**, and deploy.

That's all. Without Supabase keys the app runs in **offline mode**: you're a local guest and solo play works fully. You only need Supabase for accounts, the leaderboard and online co-op ([docs/SETUP.md](docs/SETUP.md)).

**Try the WebGPU renderer:** add `?renderer=webgpu` to the play URL. The browser remembers the choice; `?renderer=webgl` switches back. Press **F3** in a match for the debug overlay (fps, GPU time, draw calls, renderer).

## How it fits together

```
 Browser
 ├─ Next.js site (src/app, src/components)       landing · auth · lobby · leaderboard
 │     │  lazy import on "Deploy"
 │     ▼
 └─ Game engine (src/game)  ── framework-free TypeScript + Three.js
       Engine loop: input → 120 Hz physics → weapons → AI / game mode → effects → HUD → render
       ├─ render/    WebGL2 pipeline  |  webgpu/ WebGPU + TSL pipeline   (same Pipeline interface)
       ├─ world/     maps, set dressing, building kits, baked lighting, doors
       ├─ ai/        soldiers, navigation, mocap animation
       ├─ weapons/   ballistics, recoil, viewmodels
       ├─ survival/  missions/  net/   game modes and co-op
       └─ audio/     every sound is synthesized: no audio files

 Supabase (optional): auth · Postgres with row-level security · Realtime channels for co-op
```

Two rules keep it clean:

1. **Code flows one way.** `src/app` and `src/components` may import `src/game`, never the other way round.
2. **Three.js never ships with the website.** The engine is a lazy chunk that only `/play` loads. `npm run analyze` fails the build check if that ever breaks.

Full tour: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Project map

```
src/
  app/            Next.js routes: landing, auth, /play/[gameId], leaderboard, account, credits
  components/     React UI: lobby, loading screen, overlays, co-op room, shadcn primitives
  lib/            auth helpers, Supabase clients, game catalog
  game/           the engine (see docs/ARCHITECTURE.md for every folder)
tests/            46 Node test files covering game rules, maps, AI, netcode and input (no browser needed)
supabase/         database migrations and email templates
scripts/          build tools: bundle report, texture encoding, soldier and arm pipelines
art/              Blender Python scripts that generate the weapon models
public/assets/    models, textures, HDRIs, KTX2 and Basis files (licenses in public/assets/CREDITS.md)
docs/             everything below
```

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Dev server on :3000 |
| `npm test` | Runs every `tests/*.test.ts` in Node (≈45 s) |
| `npm run typecheck` · `npm run lint` | TypeScript and ESLint |
| `npm run build` then `npm run analyze` | Production build, then the JS size of each route. Fails if Three.js leaks into a page bundle |
| `npm run assets:optimize` | Re-encodes new JPEGs and writes 512 px variants for the Low preset (macOS) |
| `npm run assets:ktx2 -- --write` | GPU-compressed KTX2 textures and meshopt geometry |
| `npm run art:build` | Rebuilds the weapon models from Blender scripts ([art/README.md](art/README.md)) |

## Docs

| Doc | Read it when you want to… |
| --- | --- |
| [GAME.md](docs/GAME.md) | Know the modes, maps, missions, weapons, enemies and controls |
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | Find your way around the code and understand how a frame is made |
| [RENDERING.md](docs/RENDERING.md) | Work on graphics: the WebGL and WebGPU pipelines, and what's left to port |
| [PERFORMANCE.md](docs/PERFORMANCE.md) | Keep it fast: budgets, adaptive quality, asset delivery, how to profile |
| [SETUP.md](docs/SETUP.md) | Connect Supabase (accounts, co-op, leaderboard) and deploy to Vercel |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Add a map, weapon or mode, and get a change merged |
| [ASSET_SOURCES.md](docs/ASSET_SOURCES.md) | Check asset licenses and sourcing rules |

## Credits

Textures, models and HDRIs come from Poly Haven, ambientCG, Quaternius, Microsoft Rocketbox and individual Sketchfab artists, under CC0, CC BY and MIT. Several weapon models are original Blender work (`art/`). Full attributions: [public/assets/CREDITS.md](public/assets/CREDITS.md) and the in-game `/credits` page.
