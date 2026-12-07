<div align="center">

# 🎯 IRON HORIZON

### A modern military FPS that runs right in your browser.

No download. No launcher. **Open a link and you're in the fight.**

[![▶ Play now](https://img.shields.io/badge/▶_PLAY_NOW-tgf--nine.vercel.app-e4572e?style=for-the-badge)](https://tgf-nine.vercel.app)

[![Latest release](https://img.shields.io/github/v/release/dmoney25632/tgf?label=latest&color=e4572e)](https://github.com/dmoney25632/tgf/releases/latest)
[![CI](https://github.com/dmoney25632/tgf/actions/workflows/ci.yml/badge.svg)](https://github.com/dmoney25632/tgf/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)
![Three.js](https://img.shields.io/badge/Three.js-WebGL2_%2B_WebGPU-black?logo=threedotjs)
![Next.js](https://img.shields.io/badge/Next.js-16-black?logo=nextdotjs)

</div>

---

## 🕹️ What is it?

You're a soldier holding the line against the **Ashen Front**. Pick an operator, grab a loadout, and survive: alone, with AI squadmates, or with your friends online.

```
 ┌──────────────────────────────────────────────────────────────┐
 │  SURVIVAL   ·  hold the position against escalating waves     │
 │  MISSIONS   ·  five story operations, including a stealth op  │
 │  CO-OP      ·  party up with friends, join matches mid-game   │
 │  RANGE      ·  pop-up targets and steel plates out to 70 m    │
 └──────────────────────────────────────────────────────────────┘
```

| | |
| --- | --- |
| 🗺️ **8 maps** | A shelled hillside village, a five-storey favela, an oil refinery, a bridge over a gorge, a misty night depot and more |
| 🔫 **28 weapons** | Rifles, SMGs, LMGs, shotguns, snipers, sidearms, knives and three kinds of grenade, each with its own recoil and sound |
| 🪖 **4 operators** | Assault, Support, Recon and Heavy, each with a perk and starting kit |
| 🧠 **Smart enemies** | Riflemen, Breachers, Juggernauts, Marksmen, Officers and The Warden mini-boss. They navigate, take cover, flinch and miss like people |
| 💥 **Explosive drums** | Fuel drums on every map. Shoot them. |
| 👥 **Online co-op** | Squad up with friends, or drop into a public match already in progress |
| 📱 **Any device** | Keyboard and mouse, gamepad, or touch controls on your phone |
| 🔊 **Zero audio files** | Every gunshot, footstep and explosion is synthesized live in code |

## 🆕 What's new

**[v0.3.0 "Brennhollow"](https://github.com/dmoney25632/tgf/releases/tag/v0.3.0)**: a new home map, explosive fuel drums on every map, friends lists, parties that survive the host leaving, joining matches in progress, and an opt-in WebGPU renderer.

Every release: **[Releases](https://github.com/dmoney25632/tgf/releases)** · full history: **[CHANGELOG.md](CHANGELOG.md)**

---

## ▶️ Play in 10 seconds

1. Go to **[tgf-nine.vercel.app](https://tgf-nine.vercel.app)**
2. Click the rifle and make a free account (email, or GitHub / Google / Discord if shown)
3. Hit **Play**, pick a mode and map, and press **Deploy**

That's it. Your account keeps your stats, puts you on the leaderboard and lets you party up with friends.

> Rather not sign up? [Run it on your own computer](#-run-it-on-your-own-computer) and play as a guest, no account needed.

### Controls

| Do this | Keyboard & mouse | Gamepad |
| --- | --- | --- |
| Move · look | `WASD` · mouse | Left stick · right stick |
| Shoot · aim | Left click · right click | `RT` · `LT` |
| Jump / climb · sprint | `Space` · `Shift` | `A` · `L3` |
| Crouch · slide | `C` (or hold `Ctrl`) · `C` while sprinting | `B` |
| Reload · use / revive / shop | `R` · `F` | `X` (tap · hold) |
| Switch weapon | `Q` · `1`–`4` · scroll wheel | `Y` |
| Knife · frag · stun · smoke | `V` · `G` (hold to cook) · `T` · `H` | `R3` · `RB` · `LB` · D-pad ← |
| Scoreboard · ready up · map | `Tab` · `N` · `M` | D-pad ↑ · ↓ · View |
| Pause · performance overlay | `Esc` · `F3` | Menu |

On a phone you get on-screen sticks and buttons. Every key can be rebound in **Settings**. Full details in [docs/GAME.md](docs/GAME.md).

> **💡 Tip:** Got a newer GPU? Add `?renderer=webgpu` to the play URL for the WebGPU renderer with sharper anti-aliasing and ambient occlusion. `?renderer=webgl` switches back.

---

## 💻 Run it on your own computer

You need **[Node.js 22 or newer](https://nodejs.org)**. Then:

```bash
git clone https://github.com/dmoney25632/tgf.git
cd tgf
npm install
npm run dev
```

Open **<http://localhost:3000>** and play. 🎉

You don't need any accounts, keys or databases for this. Without them the game runs in **offline mode** and all of single-player works. Accounts, the leaderboard and online co-op use [Supabase](https://supabase.com) (free tier is plenty): see [docs/SETUP.md](docs/SETUP.md) when you want those.

---

## 🤝 Contribute

**This is an open-source game and we'd love your help.** You don't have to be an expert. Some great ways to start:

- 🐛 **Found a bug?** [Report it](https://github.com/dmoney25632/tgf/issues/new?template=bug_report.yml). A screenshot with `F3` open helps a lot.
- 💡 **Have an idea?** [Suggest it](https://github.com/dmoney25632/tgf/issues/new?template=feature_request.yml): a map, a weapon, a game mode, anything.
- 🛠️ **Want to code?** Grab a [`good first issue`](https://github.com/dmoney25632/tgf/labels/good%20first%20issue).
- 🗺️ **Build a map.** Maps are plain TypeScript files. [Here's how](CONTRIBUTING.md#add-a-map).
- 🔫 **Add a weapon.** It's mostly one entry in a list. [Here's how](CONTRIBUTING.md#add-a-weapon).
- 🎨 **Make art.** Weapon models are built from Blender scripts in [`art/`](art/README.md).

**The 5-step version:**

1. **Fork** this repo (button at the top right of GitHub)
2. **Clone** your fork and make a branch: `git checkout -b my-cool-change`
3. **Make your change** and run `npm run typecheck && npm run lint && npm test`
4. **Push** to your fork
5. **Open a pull request.** CI checks it automatically and a maintainer reviews it.

The full guide, with house rules and step-by-step recipes, is in **[CONTRIBUTING.md](CONTRIBUTING.md)**.

---

## 🧰 Under the hood

<details>
<summary><b>How it's built</b> (click to expand)</summary>

<br>

- **Next.js 16 + React 19** for the website: landing page, sign-in, lobby, leaderboard
- **Three.js** for the game, written as plain TypeScript with no framework
- **WebGL2** renderer by default, plus an opt-in **WebGPU** renderer (TAA and GTAO)
- **Supabase** (optional) for accounts, Postgres with row-level security, and Realtime channels for co-op
- **Co-op netcode** is host-authoritative, with client prediction, interpolation and hit checks on the host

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
2. **Three.js never ships with the website.** The engine is a lazy chunk that only `/play` loads. `npm run analyze` fails if that ever breaks.

</details>

<details>
<summary><b>Where things live</b></summary>

<br>

```
src/
  app/            Next.js routes: landing, auth, /play/[gameId], leaderboard, account, credits
  components/     React UI: lobby, loading screen, overlays, co-op room
  lib/            auth helpers, Supabase clients, game catalog
  game/           the engine (see docs/ARCHITECTURE.md for every folder)
tests/            366 tests for game rules, maps, AI, netcode and input (no browser needed)
supabase/         database migrations and email templates
scripts/          build tools: bundle report, texture encoding, asset pipelines
art/              Blender Python scripts that generate weapon models
public/assets/    models, textures and HDRIs (licenses in public/assets/CREDITS.md)
docs/             deep-dive docs (below)
```

</details>

<details>
<summary><b>All commands</b></summary>

<br>

| Command | What it does |
| --- | --- |
| `npm run dev` | Start the game at localhost:3000 |
| `npm test` | Run every test in Node (about 20 s) |
| `npm run typecheck` · `npm run lint` | TypeScript (generates Next route types first) and ESLint |
| `npm run build` then `npm run analyze` | Production build, then the JS size of each route. Fails if Three.js leaks into a page bundle |
| `npm run assets:optimize` | Re-encode new JPEGs and make 512 px versions for the Low preset (macOS) |
| `npm run assets:ktx2 -- --write` | GPU-compressed KTX2 textures and meshopt geometry |
| `npm run art:build` | Rebuild the weapon models from Blender scripts ([art/README.md](art/README.md)) |

</details>

### 📚 Docs

| Doc | Read it when you want to… |
| --- | --- |
| [GAME.md](docs/GAME.md) | Learn every mode, map, mission, weapon, enemy and control |
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | Find your way around the code and see how a frame gets made |
| [RENDERING.md](docs/RENDERING.md) | Work on graphics: the WebGL and WebGPU pipelines |
| [PERFORMANCE.md](docs/PERFORMANCE.md) | Keep it fast: budgets, adaptive quality, profiling |
| [SETUP.md](docs/SETUP.md) | Turn on accounts, co-op and the leaderboard, and deploy to Vercel |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Add a map, weapon or mode, and get your change merged |
| [ASSET_SOURCES.md](docs/ASSET_SOURCES.md) | Check asset licenses and sourcing rules |

---

## 📜 License

The code is **[MIT licensed](LICENSE)**: use it, fork it, learn from it, build your own game with it.

The art keeps its creators' licenses (CC0, CC BY and MIT). Textures, models and HDRIs come from Poly Haven, ambientCG, Quaternius, Microsoft Rocketbox and individual Sketchfab artists, and several weapon models are original Blender work. Full credits: [public/assets/CREDITS.md](public/assets/CREDITS.md) and the in-game `/credits` page.

<div align="center">

<br>

**[▶ Play Iron Horizon](https://tgf-nine.vercel.app)** · **[Releases](https://github.com/dmoney25632/tgf/releases)** · **[Report a bug](https://github.com/dmoney25632/tgf/issues/new/choose)** · **[Contribute](CONTRIBUTING.md)**

If you like it, drop a ⭐. It helps other people find the game.

</div>
