# Rendering

The game has two GPU pipelines behind one interface (`src/game/render/Pipeline.ts`). The engine talks only to that interface, so either one can draw a match.

| | **WebGL2** (default) | **WebGPU** (opt-in, in progress) |
| --- | --- | --- |
| Code | `render/RenderPipeline.ts` | `render/webgpu/WebGpuPipeline.ts` |
| Shaders | GLSL, patched into three.js materials (`onBeforeCompile`) | TSL node materials, compiled to WGSL |
| Anti-aliasing | MSAA, or FXAA, plus contrast-adaptive sharpening | **TRAA** (temporal reprojection) on the world; 4× MSAA on the gun |
| Ambient occlusion | Custom SSAO plus screen-space contact shadows | **GTAO** at half resolution |
| Bloom, tone map, grade | Custom chain: AgX plus a per-map grade | `BloomNode`, AgX, the same per-map grade in TSL |
| GPU timer | `EXT_disjoint_timer_query_webgl2` | Timestamp queries |
| Who gets it | Everyone | Players who add `?renderer=webgpu` (remembered in `localStorage`) and have a WebGPU adapter. Anyone else falls back to WebGL. |

WebGL players never download the WebGPU code: `rendererChoice.ts` imports it only when it's asked for and the browser has an adapter.

## A frame on WebGPU

```
world pass ── MRT: colour · normal · velocity · depth
   │
   ├─► GTAO (half res) ──► colour × AO
   ├─► god rays (High: raymarched through the sun's shadow map) ──► + in-scattered sunlight
   │                          │
   │                          ▼
   │                        TRAA (jittered camera + reprojected history)
   │                          │
                            ADS focus blur (periphery only, while aiming)
                              │
viewmodel pass (4× MSAA) ─────┤  composited over the world, never reprojected (no ghosting on the gun)
                              ▼
                            bloom ─► AgX ─► sRGB ─► per-map grade ─► vignette + film grain
```

Quality toggles (AO, bloom) are uniforms, so switching presets never recompiles a shader. Dynamic resolution (`render/dynamicResolution.ts`) is shared by both pipelines.

## WebGPU port status

WebGPU can't run GLSL. `webgpu/materials.ts` handles every material when a match loads:

| Status | What |
| --- | --- |
| ✅ Ported to TSL | Sky dome and clouds, terrain splat (gravel, ground and mud blend), roofed-interior **sky occlusion**, **baked light** (sky visibility and sun bounce) on every lit world material, and **every combat effect**: sparks, debris, smoke, fire and fireball particles, tracers, bullet-hole decals, smoke-grenade volumes, blob shadows (`webgpu/fxMaterials.ts`) |
| ✅ Post | God rays (High), aim-down-sights focus blur |
| ⚠️ Draws as stock material | Grass and leaf wind, soldier, face and arm detail shaders, viewmodel "uber" shader, grime and weathering, baked sun occlusion |
| ⛔ Not drawn yet | Ambient dust motes. GLSL `ShaderMaterial`s without a port get an invisible stand-in; the console lists them once (`[webgpu] hidden until ported: …`). |
| ⬜ Not carried over | Eye adaptation, the far shadow cascade blend |

**Before WebGPU can become the default**, port the viewmodel and soldier detail shaders, then foliage wind, and compare frame times on real GPUs. Each port builds a node material from the original's uniforms: world materials in `webgpu/materials.ts`, effects in `webgpu/fxMaterials.ts`. Effects tag their GLSL material with `userData.fx` (the live uniform objects the port should read), so the effect code itself never branches on the renderer.

Particles draw differently on WebGPU: GPU points are always one pixel there, so each pool draws as an instanced sprite (one camera-facing quad per particle) that reads the pool's own buffers.

## What's next for image quality

three.js r187 ships more post nodes we can add to the WebGPU chain, roughly in order of payoff for a military shooter:

| Node | Gives | Cost / catch |
| --- | --- | --- |
| `SSRNode` | Screen-space reflections on wet ground, glass, metal | Needs metalness/roughness in the MRT; High/Ultra only |
| `TAAUNode` / `FSR1Node` | Render below native and upscale temporally | Big frame-time win at 1440p/4K; pairs with dynamic resolution |
| `SSGINode` | Screen-space bounce light | Expensive; an "Ultra" preset at most |
| `lensDirt`, `ChromaticAberrationNode` | Cinematic lens look on explosions and the sun | Cheap; easy to overdo |
| `Lut3DNode` | Per-map colour grading from a LUT authored in any grading tool | Replaces the hand-tuned grade constants |

## Lighting model (both pipelines)

- **Sun** with a near shadow cascade fitted to the view and a far cascade refreshed rarely (`Atmosphere.ts`).
- **Per-vertex light bake** (`world/lighting/`): sky visibility and sun bounce, traced on the CPU when the map loads.
- **Sky occlusion volumes** (`SkyOcclusion.ts`): rooms under roofs lose sky light, so interiors read dim and contrasty, the way real ones do.
- **Image-based light** from the map's own sky, or the HDRI on Medium and High.
- **Flash lights:** a small pool of point lights for muzzle flashes and explosions.

## Working on graphics

1. Run `npm run dev` and open `/play/iron-horizon`. Use `?renderer=webgpu` or `?renderer=webgl` to pick the pipeline.
2. Press **F3** to see fps, GPU ms, draw calls, triangles, resolution scale and the active renderer.
3. Compare both renderers on the same map and spot before and after a change.
4. Keep shader work out of the per-frame path. Precompile behind the loading screen (`compileAsync`), and make quality steps uniforms rather than defines.
