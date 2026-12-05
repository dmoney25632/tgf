# The game: Iron Horizon

A grounded modern military FPS. You fight the **Ashen Front** across eight maps: hold out against waves in Survival, run story operations in Missions, or squad up with friends.

All tuning lives in data files, so balancing never means hunting through engine code:

| Data | File |
| --- | --- |
| Enemies, waves, economy, difficulty, operators, perks | `src/game/survival/config.ts` |
| Weapons | `src/game/weapons/weapons.ts` |
| Maps | `src/game/world/maps/` (the lobby list is `catalog.ts`) |
| Missions | `src/game/missions/campaign.ts`, `operations.ts`, `stealth/` |
| Quality presets | `src/game/config.ts` |
| Key bindings | `src/game/ui/Settings.ts` |

---

## Modes

| Mode | What you do |
| --- | --- |
| **Survival** | Hold a position against escalating waves with up to three squadmates (AI or friends). Between waves, armories and ammo crates open. Clear 10, 15 or 20 waves to win, or play endless. You lose if the whole team is down at once. |
| **Missions** | Story operations with objectives, star ratings and fastest-clear leaderboards. Solo, or co-op for every mission except the escort. |
| **Main World** | A public, matchmade survival squad: drop in with whoever is online. |
| **Firing Range** | Pop-up targets and steel plates out to 70 m on Kestrel Yard. |

## Survival waves

| Waves | New threats |
| --- | --- |
| 1–3 | **Riflemen** |
| 4–6 | **Breachers** (shotgun rushers) and **Juggernauts** (armoured, 640 HP) |
| 7–9 | **Marksmen**: snipers on perches, with a laser telegraph before they fire |
| 10+ | **The Warden** mini-boss every 5 waves, plus **elites** (red armbands, 1.6× health, deadlier, bigger bounty) |

There are three difficulties: **Recruit**, **Regular** (the intended experience) and **Veteran** (accurate, durable enemies). Kills earn cash to spend between waves on weapons, ammo and perks: Quickdraw, Deadeye, Ironhide, Second Wind and Fast Hands.

## Maps

| Map | Where it is | Modes |
| --- | --- | --- |
| **Brennhollow** (main map) | Shelled hillside village with a statue square and a burning manor | Survival · co-op · default |
| **Dustfall Outpost** | Walled farm outpost under grey skies, with a watchtower and a container stack | Survival · co-op |
| **Cinder Flats Refinery** | Desert oil-field yard: tank farm, pump jacks, long lanes, low cover | Survival |
| **Saltpan Gantry** | Gravel works under a rusted gantry. Take the conveyor ramp for the high ground | Survival · co-op |
| **Morro Azul** | Hillside favela with five-storey houses, rooftop fights and narrow alleys | Survival · co-op |
| **Iron Crossing** | Truss bridge over the Vellen gorge, with the town of Brask and a bridgehead | Mission |
| **Greywater Depot** | Wired supply depot in a misty valley at night | Mission (stealth) |
| **Kestrel Yard** | Walled training yard | Firing Range, mission |

## Missions

| # | Mission | Operation | Map |
| --- | --- | --- | --- |
| 1 | Dry Season | Op Sandglass | Dustfall Outpost |
| 2 | Black Pipe | Op Copperline | Cinder Flats |
| 3 | Long Shadow | Op Long Shadow | Kestrel Yard |
| 4 | Iron Crossing | Op Keystone | Iron Crossing |
| 5 | Nightjar | Op Stillwater | Greywater Depot (stealth) |

## Operators

| Operator | Role | Kit | Edge |
| --- | --- | --- | --- |
| **Ridge** | Assault | M4A1 · M9 | Fast hands, quick to the sights, an extra frag |
| **Mason** | Support | M249 · Glock 17 | More ammo, cheaper resupply |
| **Wren** | Recon | M24 · M1911 | Harder headshots, lighter on her feet |
| **Bastion** | Heavy | Remington 870 · S&W 629 | Starts armoured, soaks hits |

You can change your soldier's look on the **Customize character** page.

## Arsenal

| Class | Weapons |
| --- | --- |
| Assault rifles | M4A1, AKM, M16A4, HK416, FN SCAR-L, G36, Steyr AUG A1 |
| SMGs | MP5A3, MP5SD3 (suppressed), Uzi, FN P90 |
| LMGs | M249 SAW, PKM |
| Shotguns | Remington 870, Benelli M4 |
| Snipers | M24 SWS, SVD Dragunov, Barrett M82A1 |
| Sidearms | Beretta M9, Glock 17, Colt M1911A1, S&W Model 629, Mk 23 (SD) |
| Melee | KA-BAR, rifle butt |
| Throwables | M67 frag, M84 stun, M18 smoke |

## Controls

**Keyboard and mouse.** You can rebind keys in Settings.

| Action | Key |
| --- | --- |
| Move · jump / mantle · sprint | WASD · Space · Shift |
| Crouch (toggle / hold) · slide | C / Ctrl · C while sprinting |
| Fire · aim | Left mouse · right mouse |
| Reload · interact / revive / armory | R · F |
| Melee · frag (hold to cook) · stun · smoke | V · G · T · H |
| Fire mode · swap · slots | B · Q · 1–4 / wheel |
| Scoreboard · ready up · full map | Tab · N · M |
| Pause · debug overlay | Esc · F3 |

**Gamepad**

| Action | Button |
| --- | --- |
| Fire · aim | RT · LT |
| Jump · crouch · swap | A · B · Y |
| Reload / interact | X (tap to reload, hold to interact) |
| Frag · stun · melee · sprint | RB · LB · R3 · L3 |
| Smoke · fire mode · scoreboard · ready | D-pad left · right · up · down |
| Map | View |

**Touch (phones and tablets).** On-screen sticks plus buttons for fire, aim, jump, crouch, reload, swap, frag, knife and use, with an optional left-hand fire button. Tap the minimap for the full map. You can change the layout in Settings.
