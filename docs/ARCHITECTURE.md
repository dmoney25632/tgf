# Architecture

TGF is a thin **Next.js** site wrapped around a **framework-free game engine**. The site handles pages, accounts and the lobby. The engine is plain TypeScript plus Three.js: it owns a canvas and a `requestAnimationFrame` loop, and it doesn't know React exists.

```
src/app ─┐
         ├──► src/game          (never the other way round)
src/components ─┘
```

## From "Deploy" to the first frame

1. **`src/app/play/[gameId]/page.tsx`** is a Server Component. It checks the session (`requireUser`; offline mode returns a guest), looks up the game and renders the client host.
2. **`components/game/iron-horizon-client.tsx`** shows the lobby. While the player browses, `prefetch-engine.ts` downloads the engine chunk in idle time.
3. On **Deploy**, the host imports `@/game/core/Engine` (plus `render/rendererChoice.ts`, which brings in the WebGPU pipeline only when it was asked for) and constructs `GameEngine`.
4. **`core/Engine.ts`** builds the match:
   1. the map (`world/MapLoader.ts`: geometry, collision, set dressing, light bake);
   2. the viewmodel;
   3. the render pipeline;
   4. input, effects, weapons;
   5. the game mode: `SurvivalGameMode`, `MissionGameMode` or `RangeMode`.

   Each step is timed (`core/bootProfile.ts`; add `?profile` to the URL for a console table).
5. **`Engine.start()`** runs the loop. Each frame goes: input → mouse look → **fixed 120 Hz physics** (interpolated) → camera → grenades and weapons → `mode.update` (AI, waves, objectives) → doors → viewmodel → effects → HUD → **render**.

The loading screen follows real asset downloads through `ui/LoadProgress.ts`. Shaders compile behind it, so the first visible frames don't stutter.

## The engine, folder by folder

| Folder | What lives there |
| --- | --- |
| `core/` | `Engine` (the loop and wiring), the `GameMode` interface, `RangeMode`, `Input` (keyboard, mouse, gamepad, raw input), boot profiling |
| `render/` | **Both GPU pipelines** behind one `Pipeline` interface: `RenderPipeline.ts` (WebGL2) and `webgpu/` (WebGPU + TSL). Also atmosphere and sky, materials, procedural textures, baked lighting, sky occlusion, blob shadows, GPU warm-up and dynamic resolution. See [RENDERING.md](RENDERING.md). |
| `world/` | `MapLoader` turns a `MapDef` into meshes and collision. `maps/` holds map data plus `catalog.ts` (lobby metadata) and `registry.ts` (full definitions). `dressing/` adds per-map terrain, foliage and props. `architecture/` holds building kits. `lighting/` is the per-vertex light baker. `interaction/` handles doors. `overview/` draws minimap images. |
| `ai/` | `AgentManager` and `Agent` (behaviour, cover, aim error), `NavGrid` pathfinding, the `Humanoid` body, `soldier/` (mocap animation, gear), `heavy/` (the Juggernaut) |
| `weapons/` | Stats (`weapons.ts`), firing, recoil and spread (`WeaponSystem`), grenades, attachments and upgrades, `viewmodel/` (first-person guns and arms) |
| `player/` | Movement controller, traversal (mantle, slide), aim assist for gamepad and touch |
| `survival/` | Survival mode: waves, spawner, shop, player state, air support. **`config.ts` holds all the tuning.** |
| `missions/` | Mission mode: director, objectives, star rating, campaign data, the `stealth/` operation |
| `net/` | Co-op (see below) |
| `effects/` | Particles, tracers, decals, shell casings, smoke volumes, camera shake, all pooled with no runtime allocation |
| `audio/` | **Every sound is synthesized** with Web Audio. There are no audio files. |
| `ui/` | DOM HUDs drawn by the engine (`HUD`, `SurvivalHUD`, minimap, prompts), the settings model, load progress |
| `mobile/` | Touch layer, device detection, mobile quality presets |
| `vehicles/` | Attack helicopters |
| `assets/` | `AssetLoader` (glTF, meshopt, KTX2, HDRI, content-hashed URLs) and the asset manifest |
| `targets/`, `content/` | Firing-range targets; shared part geometry |

## Co-op

- **Transport:** `net/transport.ts` defines the interface. There are two implementations:
  - `supabaseTransport.ts` uses Supabase Realtime Broadcast and Presence on private `coop:<ROOM>` channels.
  - `localTransport.ts` uses a `BroadcastChannel` loopback for two tabs, plus the `/coop/dev` split-screen page in development.
- **Authority:** the host owns the simulation (`CoopSurvivalNet.ts`). Clients predict their own movement and shooting, and the host validates hits (`hitValidation.ts`). Remote players and enemies are interpolated (`interpolation.ts`).
- **Wire format:** `protocol.ts` and `codec.ts`. Weapons and enemy types travel as **indices**, so new entries must be appended to the end of their tables.

## Friends and presence

- **Service:** `net/friends.ts` defines `FriendsService` (list, add by callsign, accept, decline, remove, invite to party, incoming invites, `setMyStatus`) plus the pure helpers the UI and tests use. There are two implementations:
  - `friendsSupabase.ts` calls the RPCs from `20261205000000_friends.sql`. Each player tracks their presence (`online`, `in_party` with code and head count, `in_match`) on their own private Realtime topic `user:<id>` and subscribes, presence only, to each accepted friend's topic (capped at `MAX_PRESENCE_SUBSCRIPTIONS`).
  - `LocalFriends` (same file as the interface) uses a `BroadcastChannel` named `tgf-friends`: every other open tab is a "nearby (dev)" friend. It follows `page.tsx`'s party rule (offline guest, never in production) through `friendsKind()`.
- **Database:** `friendships` holds one row per pair (`user_low < user_high`), pending or accepted, readable by either player. `party_invites` rows can only be created between accepted friends by `send_party_invite()`; a trigger delivers each one with `realtime.send` as an `invite` broadcast on `user:<to_id>`, and another pokes both players with `friends` when a friendship changes, so open clients refetch `list_friends()`.
- **Realtime RLS:** on `user:<uid>`, the owner may read and write Broadcast and Presence; accepted friends (`is_friend()`) may read Presence only, so invites stay private.
- **UI:** `components/social/` has `useFriendsService()` (mounted once on the play page), `<FriendsPanel>` and `<InviteToast>`. Joining is the same `enterParty(code)` path as typing a room code.

## Data (Supabase)

The browser uses only the publishable key; row-level security does the rest.

- **Tables:** `profiles`, `player_stats`, `matches`, `loadouts`, `mission_runs`, `survival_bests`, `friendships`, `party_invites`.
- **Writes:** only through the RPCs `record_match()` and `record_mission_run()`, which take the user from the JWT.
- **Reads for boards:** public views and functions that expose only callsigns and totals.
- **Server actions:** in `src/app/play/[gameId]/actions.ts`.

Setup: [SETUP.md](SETUP.md).

## Where things are tested

`tests/*.test.ts` run the engine's pure modules directly in Node, with no browser and no GPU:

- wave and balance rules;
- weapon stats;
- every map's spawns, nav grid and collision;
- AI reloads and stealth detection;
- netcode codec, actions and smoothing;
- input and touch maths;
- settings;
- shader patch integrity;
- dynamic resolution;
- the map catalog.

Run them all with `npm test`. Anything that needs a real GPU is checked in the browser (see [PERFORMANCE.md](PERFORMANCE.md)).
