import * as THREE from "three/webgpu";
import {
  Fn,
  attribute,
  clamp,
  dot,
  float,
  floor,
  fract,
  If,
  Break,
  max,
  mix,
  normalMap,
  normalize,
  diffuseColor,
  min,
  positionWorld,
  uniformArray,
  Loop,
  int,
  positionGeometry,
  positionLocal,
  pow,
  smoothstep,
  texture,
  uniform,
  vec2,
  vec3,
  vec4,
} from "three/tsl";
import type { Node } from "three/webgpu";
import { SKY_NAME } from "../Atmosphere";
import { BAKED_UNIFORMS, isBakePatched } from "../BakedLighting";
import { portFx } from "./fxMaterials";
import { MAX_SKY_VOLUMES, SKY_EDGE, SKY_FLOOR, SKY_OCCLUSION_UNIFORMS, SKY_RAMP } from "../SkyOcclusion";

/**
 * WebGPU material compatibility.
 *
 * WebGPURenderer converts stock materials (MeshStandardMaterial etc.) to node
 * materials on its own, but it cannot run GLSL: `onBeforeCompile` patches are
 * ignored (the material draws as stock) and ShaderMaterials don't draw at all.
 * This module ports the materials that matter most to TSL, and hides the
 * GLSL-only objects it hasn't ported yet so they can't break a frame.
 *
 * Ported: sky dome, terrain splat, roofed-interior sky occlusion, the
 * per-vertex light bake (sky visibility + sun bounce) on every lit material,
 * and every combat effect (particles, sparks/tracers, decals, smoke grenade
 * volumes, blob shadows: see fxMaterials.ts).
 * Hidden until ported: ambient dust motes.
 * Drawn as stock (hook ignored): grass/leaf wind, soldier/face/arms detail,
 * viewmodel uber shader, baked sun occlusion, weathering, grime.
 */

/** Objects already checked, so the periodic scan stays cheap. */
const seen = new WeakSet<THREE.Material>();
const hiddenKinds = new Map<string, number>();

/** What was hidden, by material name/type (for the F3 overlay and logs). */
export function hiddenSummary() {
  return [...hiddenKinds].map(([k, n]) => `${k}×${n}`).join(" ");
}

/**
 * Makes `root` drawable by WebGPU: swaps in TSL ports where they exist and
 * hides objects whose GLSL material has none. Idempotent; call again when
 * objects are added (pooled effects appear late).
 */
/** `worldLighting`: add sky occlusion + bake (world scene only; the viewmodel lives in its own space). */
export function adaptScene(root: THREE.Object3D, worldLighting = true) {
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    const mat = mesh.material as THREE.Material | THREE.Material[] | undefined;
    if (!mat) return;
    const list = Array.isArray(mat) ? mat : [mat];
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (seen.has(m)) continue;
      let next = portMaterial(o, m);
      if (!next && isGlslOnly(m)) {
        const drawnElsewhere = !!m.userData.fx; // particles: drawn by a child sprite
        // Effect pools toggle `visible` themselves, so swap in a material that
        // never draws instead of hiding the object. Their code keeps writing
        // the original's uniforms, harmlessly.
        next = placeholderFor(o);
        const k = m.name || o.name || o.type;
        if (!drawnElsewhere) hiddenKinds.set(k, (hiddenKinds.get(k) ?? 0) + 1);
      }
      if (!next) {
        seen.add(m);
        if (worldLighting) addIndirectLighting(m);
        continue;
      }
      seen.add(next);
      if (Array.isArray(mat)) mat[i] = next;
      else mesh.material = next;
    }
  });
}

function isGlslOnly(m: THREE.Material) {
  return (m as THREE.ShaderMaterial).isShaderMaterial === true && !(m as unknown as { isNodeMaterial?: boolean }).isNodeMaterial;
}

const placeholders = new Map<string, THREE.Material>();

/** A shared material of the right kind (points / lines / meshes) that is never drawn. */
function placeholderFor(o: THREE.Object3D) {
  const kind = (o as THREE.Points).isPoints ? "points" : (o as THREE.Line).isLine ? "line" : "mesh";
  let m = placeholders.get(kind);
  if (!m) {
    m = kind === "points" ? new THREE.PointsNodeMaterial() : kind === "line" ? new THREE.LineBasicNodeMaterial() : new THREE.MeshBasicNodeMaterial();
    m.visible = false;
    m.name = `webgpu-unported-${kind}`;
    placeholders.set(kind, m);
  }
  return m;
}

function portMaterial(o: THREE.Object3D, m: THREE.Material): THREE.Material | null {
  if (m.userData.fx) return portFx(o, m);
  if (m.userData.terrainUniforms) return terrainMaterial(m as THREE.MeshStandardMaterial);
  if (o.name === SKY_NAME || (m as THREE.ShaderMaterial).uniforms?.cover) return skyMaterial(m as THREE.ShaderMaterial);
  return null;
}

/** Keeps a texture node pointed at whatever the source currently holds (texture sets swap in late). */
function liveTexture(get: () => THREE.Texture | null) {
  const node = texture(get() ?? new THREE.Texture());
  node.onFrameUpdate(() => {
    const t = get();
    if (t && node.value !== t) node.value = t;
  });
  return node;
}

/**
 * Terrain: three-way splat (gravel / ground / mud) with noise-broken blends,
 * two-scale ground sampling to kill tiling, and blended normals: a direct port
 * of the GLSL patch in world/Terrain.ts.
 */
function terrainMaterial(src: THREE.MeshStandardMaterial) {
  const u = src.userData.terrainUniforms as Record<string, { value: unknown }>;
  const mat = new THREE.MeshStandardNodeMaterial({ roughness: src.roughness, metalness: src.metalness });
  mat.name = "ih-terrain-tsl";
  mat.color.copy(src.color);
  mat.fog = src.fog;

  const groundMap = liveTexture(() => src.map);
  const groundNormal = liveTexture(() => src.normalMap);
  const groundRough = liveTexture(() => src.roughnessMap);
  const gravelMap = liveTexture(() => u.gravelMap.value as THREE.Texture);
  const gravelNormal = liveTexture(() => u.gravelNormal.value as THREE.Texture);
  const gravelRough = liveTexture(() => u.gravelRough.value as THREE.Texture);
  const grime = liveTexture(() => u.grimeMap.value as THREE.Texture);
  const groundScale = uniform(u.groundScale.value as number).onFrameUpdate(() => u.groundScale.value as number);
  const gravelScale = uniform(u.gravelScale.value as number).onFrameUpdate(() => u.gravelScale.value as number);

  const splat = attribute("splat", "vec3");
  const wuv = vec2(positionLocal.x, positionLocal.z.negate());
  const macro = grime.sample(wuv.mul(0.011));
  const meso = grime.sample(wuv.mul(0.047));
  // Noise-sharpened splat weights for crisp, natural transitions.
  const wRaw = pow(max(splat.add(vec3(meso.g, meso.r, meso.b).sub(0.5).mul(0.45)), vec3(0)), vec3(2.5));
  const w = wRaw.div(max(wRaw.x.add(wRaw.y).add(wRaw.z), 1e-4)).toVar("splatW");
  const uvA = wuv.mul(groundScale).toVar("uvA");
  const uvB = vec2(uvA.x.mul(0.8).add(uvA.y.mul(0.6)), uvA.x.mul(-0.6).add(uvA.y.mul(0.8))).mul(0.37).add(0.31);
  const uvG = wuv.mul(gravelScale).toVar("uvG");

  const cA = mix(groundMap.sample(uvA).rgb, groundMap.sample(uvB).rgb, smoothstep(0.35, 0.65, macro.g));
  const cG = gravelMap.sample(uvG).rgb.mul(vec3(0.78, 0.76, 0.72));
  const cM = cA.mul(vec3(0.42, 0.36, 0.3));
  const alb = cG.mul(w.x).add(cA.mul(w.y)).add(cM.mul(w.z)).mul(mix(0.82, 1.12, macro.r));
  mat.colorNode = vec4(vec3(src.color.r, src.color.g, src.color.b).mul(alb), 1);

  mat.roughnessNode = float(src.roughness).mul(
    groundRough.sample(uvA).g.mul(w.y).add(gravelRough.sample(uvG).g.mul(w.x)).add(w.z.mul(0.42)),
  );

  const nTex = groundNormal.sample(uvA).rgb.mul(w.y.add(w.z)).add(gravelNormal.sample(uvG).rgb.mul(w.x));
  const ns = src.normalScale;
  mat.normalNode = normalMap(vec4(nTex, 1), vec2(ns.x, ns.y).mul(float(1).sub(w.z.mul(0.75))));
  return mat;
}

const hash = Fn(([p]: [Node<"vec2">]) => {
  const q = fract(p.mul(vec2(123.34, 456.21))).toVar();
  q.addAssign(dot(q, q.add(45.32)));
  return fract(q.x.mul(q.y));
});

const vnoise = Fn(([p]: [Node<"vec2">]) => {
  const i = floor(p), f = fract(p);
  const uu = f.mul(f).mul(f.mul(-2).add(3));
  const a = hash(i), b = hash(i.add(vec2(1, 0))), c = hash(i.add(vec2(0, 1))), d = hash(i.add(vec2(1, 1)));
  return mix(mix(a, b, uu.x), mix(c, d, uu.x), uu.y);
});

const fbm = Fn(([p0]: [Node<"vec2">]) => {
  const p = vec2(p0).toVar();
  const s = float(0).toVar();
  let a = 0.5;
  // Unrolled (5 octaves, constant weights): no loop overhead in WGSL.
  for (let i = 0; i < 5; i++) {
    s.addAssign(vnoise(p).mul(a));
    p.assign(p.mul(2.03).add(vec2(1.7, 9.2)));
    a *= 0.5;
  }
  return s;
});

/**
 * Sky dome: gradient + drifting cloud deck + sun glow, a port of SKY_FRAG in
 * render/Atmosphere.ts. Reads the original material's uniform objects, so
 * Atmosphere's updates (sun direction, HDRI tints, time) carry over.
 */
function skyMaterial(src: THREE.ShaderMaterial) {
  const U = src.uniforms;
  const top = uniform(U.top.value as THREE.Color);
  const horizon = uniform(U.horizon.value as THREE.Color);
  const ground = uniform(U.ground.value as THREE.Color);
  const sunColor = uniform(U.sunColor.value as THREE.Color);
  const sunDir = uniform(U.sunDir.value as THREE.Vector3);
  const cover = uniform(U.cover.value as number).onFrameUpdate(() => U.cover.value as number);
  const t = uniform(0).onFrameUpdate(() => (U.time.value as number) ?? 0);

  const mat = new THREE.MeshBasicNodeMaterial({ side: THREE.BackSide, depthWrite: false, fog: false });
  mat.name = "ih-sky-tsl";
  mat.colorNode = Fn(() => {
    const d = normalize(positionGeometry);
    const h = d.y;
    const col = mix(horizon, top, pow(clamp(h, 0, 1), 0.6)).toVar();
    const uv = d.xz.div(max(h, 0).add(0.15));
    const wind = vec2(t.mul(0.006), t.mul(0.0025));
    const n = fbm(uv.mul(0.9).add(wind));
    const n2 = fbm(uv.mul(2.4).sub(wind.mul(1.7)).add(4));
    const c = smoothstep(float(1).sub(cover).sub(0.2), float(1).sub(cover).add(0.3), n.mul(0.75).add(n2.mul(0.25)));
    const cc = mix(horizon.mul(0.66), mix(horizon, vec3(1), 0.18), smoothstep(0.3, 0.75, n2));
    const above = mix(col, cc, c.mul(smoothstep(0, 0.2, h)));
    const below = mix(horizon, ground, smoothstep(0, -0.2, h));
    col.assign(h.greaterThan(0).select(above, below));
    const s = max(dot(d, sunDir), 0);
    col.addAssign(sunColor.mul(pow(s, 6).mul(0.08).add(pow(s, 48).mul(0.14))));
    col.assign(mix(col, horizon, float(1).sub(smoothstep(0, 0.1, h.abs())).mul(0.65)));
    return vec4(col, 1);
  })();
  return mat;
}

// -----------------------------------------------------------------------------
// Indirect lighting: sky occlusion + baked bounce (render/SkyOcclusion.ts and
// render/BakedLighting.ts, which patch three's GLSL light loop on WebGL).
// -----------------------------------------------------------------------------

/** Sun colour × intensity, for the baked bounce (the pipeline updates it). */
export const sunRadiance = uniform(new THREE.Color(1, 1, 1));

const U = SKY_OCCLUSION_UNIFORMS;
const volMin = uniformArray(U.skyVolMin.value, "vec3");
const volMax = uniformArray(U.skyVolMax.value, "vec3");
const volCount = uniform(0, "int").onFrameUpdate(() => U.skyVolCount.value);
const giParams = uniform(BAKED_UNIFORMS.ihGiParams.value);

/** Sky visibility at a world position: 1 outdoors, SKY_FLOOR deep inside a roofed room. */
const skyVisibility = Fn(([p]: [Node<"vec3">]) => {
  const occl = float(0).toVar();
  Loop(MAX_SKY_VOLUMES, ({ i }) => {
    If(int(i).greaterThanEqual(volCount), () => Break());
    const lo = volMin.element(i) as unknown as Node<"vec3">, hi = volMax.element(i) as unknown as Node<"vec3">;
    const d = min(min(p.x.sub(lo.x), hi.x.sub(p.x)), min(p.z.sub(lo.z), hi.z.sub(p.z)));
    const inside = smoothstep(-0.12, 0.04, d)
      .mul(float(1).sub(smoothstep(hi.y.add(0.02), hi.y.add(0.12), p.y)))
      .mul(smoothstep(lo.y.sub(0.3), lo.y, p.y));
    occl.assign(max(occl, inside.mul(mix(SKY_EDGE, 1, smoothstep(0, SKY_RAMP, d)))));
  });
  return mix(1, SKY_FLOOR, occl);
});

const done = new WeakSet<THREE.Material>();

/**
 * Gives a lit stock material the same indirect terms as on WebGL. Node
 * properties set on a stock material carry over when WebGPU converts it
 * (NodeLibrary.fromMaterial copies every key), so the original stays the one
 * the game mutates.
 */
function addIndirectLighting(m: THREE.Material) {
  const std = m as THREE.MeshStandardMaterial & { aoNode?: unknown; emissiveNode?: unknown };
  if (done.has(m) || !std.isMeshStandardMaterial || std.aoNode || std.emissiveNode) return;
  done.add(m);
  let sky: Node<"float"> = skyVisibility(positionWorld);
  if (isBakePatched(m)) {
    // Baked meshes: their own sky visibility replaces the volumes once the bake has landed.
    const gi = attribute("ihGi", "vec4");
    const bakeSky = mix(1, max(gi.a, 0.08), giParams.x);
    sky = mix(sky, 1, giParams.x).mul(bakeSky);
    // Sun bounce as indirect diffuse: irradiance × Lambert (diffuse / π).
    std.emissiveNode = gi.rgb.mul(gi.rgb).mul(giParams.y.mul(giParams.x)).mul(sunRadiance).mul(diffuseColor.rgb).mul(1 / Math.PI);
  }
  std.aoNode = sky;
}
