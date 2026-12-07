# Changelog

Every playable milestone of Iron Horizon. Newest first.

Each version is also a [GitHub release](https://github.com/dmoney25632/tgf/releases). Versions follow [semantic versioning](https://semver.org): while we're in `0.x`, a new minor version (0.**4**.0) means new content, and a patch (0.3.**1**) means fixes.

## [Unreleased]

Changes merged to `main` that haven't shipped in a release yet go here.

## [0.3.0] "Brennhollow" · 2026-12-07

**Brennhollow becomes the home map, things blow up, and you can play with friends.**

### New
- 🏚️ **Brennhollow is the main map.** A shelled hillside village with a statue square and a burning manor, now the default for Survival and co-op.
- 🛢️ **Explosive fuel drums on every map,** in solo and in online co-op. Shoot one near a squad.
- 👥 **Friends.** Add players by callsign, see who's online, in a party or in a match, and join or invite them in one click.
- 🔁 **Seamless parties.** The party survives the host leaving, a page reload rejoins you, and you can **join matches already in progress**.
- ⚡ **WebGPU renderer (opt-in).** Add `?renderer=webgpu` for temporal anti-aliasing, GTAO ambient occlusion, god rays on High and aim-down-sights focus blur.
- 🔓 **Open source.** The code is now MIT licensed, with a contributor guide, issue templates and automatic checks on every pull request.

### Improved
- Every map got a polish pass: fixed floating props, unsupported stairs and pitch-black containers.
- Snappier menus and a lighter download before a match starts.
- Rewritten docs for players and contributors.

## [0.2.0] "Arsenal" · 2026-11-21

**Real guns, real soldiers, two new missions and a five-storey favela.**

### New
- 🔫 **28 weapons.** 22 real firearms with photo-textured models, five original Blender-built guns (P90, AUG, SCAR-L, M82, M16A4), a knife, and frag, stun and smoke grenades.
- 🌉 **Iron Crossing:** a bridge operation over the Vellen gorge, solo or co-op, with star ratings and fastest-clear leaderboards.
- 🌙 **Nightjar:** a night-time stealth assassination mission at Greywater Depot (solo, or 2–4 players in co-op).
- 🏘️ **Morro Azul:** a huge hillside favela with enterable multi-storey houses and rooftop fights.
- 🪖 **Mocap soldiers.** Enemies and teammates use realistic rigged bodies with motion-captured animation, unique faces and real kit.
- 🧗 **Mantle, vault and open doors.**
- 🗺️ **Minimap, full-screen map and radar,** plus Survival waves that arrive as timed squads from different directions.
- 🛒 **Armory upgrades** for your guns between waves.
- 🌍 **Main World matchmaking** and **character customization** (class, skin, headgear, uniform, colours).

### Improved
- Lighting: baked sky light and bounce, two-cascade shadows, contact shadows and muzzle-flash lights.
- Effects: surface-aware impacts, lit smoke, flipbook explosions, tracers with whizz and brass casings.
- Faster loading with GPU-compressed textures (KTX2) and compressed meshes.
- Performance: faster collision and bullets, fewer hitches, lower co-op lag.
- Leaderboards track your furthest wave per difficulty, plus fuller career stats.

## [0.1.0] "First Contact" · 2026-11-20

**The first playable version: hold the line, alone or with your squad.**

### New
- 🎯 **Survival mode** against escalating waves, with Riflemen, Breachers, Marksmen, Juggernauts, The Warden mini-boss and attack helicopters.
- 🗺️ **Maps:** Dustfall Outpost, Cinder Flats Refinery, Saltpan Gantry and the first version of Brennhollow.
- 🎖️ **Missions:** the Sarrow Basin campaign, with objectives and a mission director.
- 👥 **Online co-op** over Supabase Realtime, with host-authoritative netcode, prediction and hit validation.
- 🎮 **Every input:** keyboard and mouse, gamepad with aim assist, and phone touch controls. Rebind anything.
- 🔐 **Accounts and leaderboards:** email sign-up, password reset and a world leaderboard.
- 🔊 **Synthesized audio:** every sound is generated in code, with no audio files.
- ✨ A particle-rifle landing page, console-style HUD, loading screen and pause menus.

[Unreleased]: https://github.com/dmoney25632/tgf/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/dmoney25632/tgf/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/dmoney25632/tgf/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/dmoney25632/tgf/releases/tag/v0.1.0
