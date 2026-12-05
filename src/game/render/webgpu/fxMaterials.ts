import * as THREE from "three/webgpu";
import {
  Discard,
  Fn,
  If,
  attribute,
  cameraProjectionMatrix,
  cameraViewMatrix,
  clamp,
  cos,
  cross,
  dot,
  float,
  floor,
  fract,
  instancedDynamicBufferAttribute,
  length,
  max,
  min,
  mix,
  mod,
  modelViewMatrix,
  modelWorldMatrix,
  normalMap,
  normalView,
  positionLocal,
  normalize,
  positionGeometry,
  pow,
  select,
  sin,
  smoothstep,
  sqrt,
  texture,
  uniform,
  uv,
  varying,
  vec2,
  vec3,
  vec4,
} from "three/tsl";
import type { Node } from "three/webgpu";
import type { FxLightUniforms } from "../../effects/FxLighting";
import { FLIPBOOK } from "../../effects/ProceduralFx";

/**
 * TSL ports of the effect shaders (src/game/effects + blob shadows), so
 * shooting looks the same on WebGPU as on WebGL. Each effect tags its GLSL
 * material with `userData.fx` (what it is plus the live uniform objects it
 * keeps writing); `portFx` builds the matching node material from that, and
 * the ported uniforms read those same objects, so the effect code needs no
 * WebGPU branch.
 *
 * Particles are the one structural change: WebGPU points are always one
 * pixel, so each pool draws as an instanced sprite (a camera-facing quad per
 * particle) parented to the original Points object, reading its buffers.
 */

export type FxTag =
  | { kind: "particles"; style: "glow" | "chunk" | "smoke" | "fire" | "fireball"; rot: number; premul: boolean; additive: boolean; light: FxLightUniforms; map: THREE.Texture | null }
  | { kind: "streaks"; uniforms: { tailFade: { value: number }; core: { value: number }; minAngle: { value: number } } }
  | { kind: "decals"; life: { value: number }; light: FxLightUniforms; map: THREE.Texture; nmap: THREE.Texture; cols: number; rows: number }
  | { kind: "smoke"; light: FxLightUniforms }
  | { kind: "blobs"; opacity: { value: number } };

type V = Node<"vec3">;
type F = Node<"float">;
type V2 = Node<"vec2">;

/** Wraps a `{ value: number }` uniform object so the node follows it every frame. */
const live = (u: { value: number }) => uniform(u.value).onRenderUpdate(() => u.value);

const lights = new WeakMap<FxLightUniforms, { sunDir: V; sunColor: V; amb: V; time: F }>();
/** Shared light nodes per FxLighting (vectors/colours are mutated in place, so they're referenced). */
function lightNodes(l: FxLightUniforms) {
  let n = lights.get(l);
  if (!n) {
    n = {
      sunDir: uniform(l.fxSunDir.value) as unknown as V,
      sunColor: uniform(l.fxSunColor.value) as unknown as V,
      amb: uniform(l.fxAmbColor.value) as unknown as V,
      time: live(l.fxTime) as unknown as F,
    };
    lights.set(l, n);
  }
  return n;
}

const hash12 = (p: V2) => fract(sin(dot(p, vec2(127.1, 311.7))).mul(43758.5453));
const vnoise = Fn(([p]: [V2]) => {
  const i = floor(p);
  const f0 = fract(p);
  const f = f0.mul(f0).mul(f0.mul(-2).add(3));
  const a = mix(hash12(i), hash12(i.add(vec2(1, 0))), f.x);
  const b = mix(hash12(i.add(vec2(0, 1))), hash12(i.add(vec2(1, 1))), f.x);
  return mix(a, b, f.y);
});
const rot2 = (c: V2, a: F) => {
  const cs = cos(a);
  const sn = sin(a);
  return vec2(c.x.mul(cs).sub(c.y.mul(sn)), c.x.mul(sn).add(c.y.mul(cs)));
};
const viewSun = (sunDir: V) => normalize(cameraViewMatrix.mul(vec4(sunDir, 0)).xyz);

/** Node material (or sprite, for particles) replacing a tagged effect material on `o`; null if untagged. */
export function portFx(o: THREE.Object3D, m: THREE.Material): THREE.Material | null {
  const tag = m.userData.fx as FxTag | undefined;
  if (!tag) return null;
  switch (tag.kind) {
    case "particles":
      attachParticleSprite(o as THREE.Points, tag);
      return null; // the caller swaps the Points' own material for an invisible one
    case "streaks":
      return streakMaterial(tag);
    case "decals":
      return decalMaterial(tag);
    case "smoke":
      return smokeMaterial(tag);
    case "blobs":
      return blobMaterial(tag);
  }
}

// ---------------------------------------------------------------- particles

const PARTICLE_ATTRS = ["position", "color", "alpha", "size", "seed", "age"] as const;

function attachParticleSprite(points: THREE.Points, tag: Extract<FxTag, { kind: "particles" }>) {
  const geo = points.geometry;
  const capacity = (geo.attributes.alpha as THREE.BufferAttribute).count;
  // Instanced views of the pool's own arrays; versions are mirrored each frame.
  const pairs = PARTICLE_ATTRS.map((k) => {
    const src = geo.attributes[k] as THREE.BufferAttribute;
    const dst = new THREE.InstancedBufferAttribute(src.array as Float32Array, src.itemSize).setUsage(THREE.DynamicDrawUsage);
    return { src, dst };
  });
  const [pos, col, alpha, size, seed, age] = pairs.map((p) => instancedDynamicBufferAttribute(p.dst)) as unknown as [V, V, F, F, F, F];

  const L = lightNodes(tag.light);
  const mat = new THREE.PointsNodeMaterial({ transparent: true, depthWrite: false, sizeAttenuation: true, fog: false });
  mat.positionNode = pos;
  mat.sizeNode = size;
  if (tag.premul) {
    mat.blending = THREE.CustomBlending;
    mat.blendSrc = THREE.OneFactor;
    mat.blendDst = THREE.OneMinusSrcAlphaFactor;
    mat.blendEquation = THREE.AddEquation;
  } else mat.blending = tag.additive ? THREE.AdditiveBlending : THREE.NormalBlending;

  const s = fract(seed);
  const vRot = varying(s.mul(6.2831).add(age.mul(s.sub(0.5)).mul(tag.rot)));
  const mvZ = modelViewMatrix.mul(vec4(pos, 1)).z;
  const vNear = varying(smoothstep(0.12, size.mul(0.9).add(0.3), mvZ.negate()));
  const vColor = varying(col);
  const vAlpha = varying(alpha);
  const vSeed = varying(seed);
  const vAge = varying(age);
  const vSun = viewSun(L.sunDir);

  const map = tag.map;
  mat.colorNode = Fn(() => {
    // gl_PointCoord - 0.5 (y down), from the sprite's uv (y up).
    const c0 = vec2(uv().x.sub(0.5), float(0.5).sub(uv().y));
    const out = vec4(0).toVar();
    if (tag.style === "glow") {
      const d = dot(c0, c0).mul(4);
      If(d.greaterThan(1), () => Discard());
      const a = d.oneMinus().pow(2);
      out.assign(vec4(vColor.mul(a.mul(0.8).add(0.6)), vAlpha.mul(a)));
    } else if (tag.style === "chunk") {
      const c = rot2(c0, vRot).mul(2);
      const shape = floor(vSeed);
      const dFlake = max(c.x.add(c.y.mul(0.3)).abs(), c.y.abs()).mul(1.15);
      const nFlake = normalize(vec3(c.x.mul(0.4), c.y.mul(0.4).add(0.2), 1));
      const taper = smoothstep(-1, 1, c.x).mul(-0.6).add(1);
      const dSplinter = length(vec2(c.x, c.y.mul(4.5).div(taper)));
      const nSplinter = normalize(vec3(0, c.y.mul(3), 1));
      const dChip = length(c);
      const nChip = vec3(c, sqrt(max(0, dChip.mul(dChip).oneMinus())));
      const d = select(shape.greaterThan(1.5), dFlake, select(shape.greaterThan(0.5), dSplinter, dChip));
      const nrm = select(shape.greaterThan(1.5), nFlake, select(shape.greaterThan(0.5), nSplinter, nChip));
      If(d.greaterThan(1), () => Discard());
      const ndl = max(dot(nrm, vSun), 0);
      const light = L.amb.mul(nrm.y.mul(0.3).add(0.8)).add(L.sunColor.mul(ndl).mul(0.85));
      const grain = vnoise(c.mul(3).add(fract(vSeed).mul(13))).mul(0.24).add(0.88);
      out.assign(vec4(vColor.mul(light).mul(grain), vAlpha.mul(smoothstep(1, 0.7, d))));
    } else if (tag.style === "smoke") {
      const c = rot2(c0, vRot);
      const d = length(c).mul(2);
      If(d.greaterThan(1), () => Discard());
      const n = vnoise(c.mul(3.5).add(vSeed.mul(17))).mul(0.6).add(vnoise(c.mul(8).add(vSeed.mul(29)).add(vAge.mul(1.5))).mul(0.4));
      const a = smoothstep(1, 0.15, d.add(n.sub(0.5).mul(0.75)));
      const q = vec2(c0.x, c0.y.negate()).mul(2);
      const nrm = normalize(vec3(q.add(n.sub(0.5).mul(0.6)), sqrt(max(0.05, dot(q, q).oneMinus()))));
      const wrap = clamp(dot(nrm, vSun).add(0.45).div(1.45), 0, 1);
      const thick = mix(0.82, 1, d);
      const light = L.amb.mul(nrm.y.mul(0.25).add(0.85)).add(L.sunColor.mul(wrap).mul(0.62)).mul(thick);
      out.assign(vec4(vColor.mul(light), vAlpha.mul(a).mul(vNear)));
    } else if (tag.style === "fire") {
      const c = rot2(c0, vRot);
      const d = length(c).mul(2);
      If(d.greaterThan(1), () => Discard());
      const n = vnoise(c.mul(4).add(vSeed.mul(11)).add(vAge.mul(2))).mul(0.65).add(vnoise(c.mul(9).add(vSeed.mul(23))).mul(0.35));
      const a = smoothstep(1, 0.1, d.add(n.sub(0.5).mul(0.9)));
      const ramp0 = mix(vec3(1, 0.92, 0.7), vec3(1, 0.48, 0.12), smoothstep(0, 0.3, vAge.add(n.oneMinus().mul(0.15))));
      const ramp = mix(ramp0, vec3(0.45, 0.09, 0.02), smoothstep(0.3, 0.85, vAge));
      const core = d.oneMinus().mul(vAge.oneMinus()).mul(1.5).add(1);
      out.assign(vec4(ramp.mul(vColor).mul(core), vAlpha.mul(a).mul(vNear)));
    } else {
      // fireball: premultiplied flipbook.
      const c = rot2(c0, vRot);
      If(dot(c, c).greaterThan(0.25), () => Discard());
      const fuv = vec2(c.x, c.y.negate()).add(0.5);
      const last = FLIPBOOK.frames - 1;
      const cols = FLIPBOOK.cols;
      const f = clamp(vAge, 0, 1).mul(last);
      const f0 = floor(f);
      const f1 = min(f0.add(1), last);
      const cell0 = vec2(mod(f0, cols), floor(f0.div(cols)));
      const cell1 = vec2(mod(f1, cols), floor(f1.div(cols)));
      const inset = fuv.mul(1 - 2 / FLIPBOOK.px).add(1 / FLIPBOOK.px);
      const t = mix(texture(map!, inset.add(cell0).div(cols)), texture(map!, inset.add(cell1).div(cols)), f.sub(f0));
      const heat = t.r;
      const cov = t.g.mul(vAlpha).mul(vNear);
      const r0 = mix(vec3(0.55, 0.1, 0.02), vec3(1, 0.46, 0.1), smoothstep(0.08, 0.45, heat));
      const ramp = mix(r0, vec3(1, 0.9, 0.66), smoothstep(0.55, 0.95, heat));
      const emissive = ramp.mul(vColor).mul(heat).mul(heat.mul(2.6).add(1.4));
      const smoke = vec3(0.1, 0.092, 0.085).mul(L.amb.mul(0.9).add(L.sunColor.mul(t.b).mul(0.8)));
      out.assign(vec4(emissive.add(smoke.mul(heat.oneMinus())).mul(cov), cov.mul(heat.mul(-0.55).add(1))));
    }
    return out;
  })();

  const sprite = new THREE.Sprite(mat as unknown as THREE.SpriteMaterial);
  sprite.name = `${points.name || "particles"}-webgpu`;
  sprite.frustumCulled = false;
  sprite.renderOrder = points.renderOrder;
  sprite.count = 0;
  sprite.onBeforeRender = () => {
    // The pool shrinks its draw range to the live window and hides itself when idle.
    const n = geo.drawRange.count;
    sprite.count = Number.isFinite(n) ? Math.min(n, capacity) : capacity;
    sprite.renderOrder = points.renderOrder;
    for (const p of pairs) {
      if (p.dst.version === p.src.version) continue;
      p.dst.clearUpdateRanges();
      for (const r of p.src.updateRanges) p.dst.addUpdateRange(r.start, r.count);
      p.dst.version = p.src.version;
    }
  };
  points.add(sprite);
}

// ---------------------------------------------------------------- streaks

function streakMaterial(tag: Extract<FxTag, { kind: "streaks" }>) {
  const mat = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false });
  const minAngle = live(tag.uniforms.minAngle);
  const tailFade = live(tag.uniforms.tailFade);
  const core = live(tag.uniforms.core);
  const aHead = attribute("aHead", "vec3") as unknown as V;
  const aTail = attribute("aTail", "vec3") as unknown as V;
  const aColor = attribute("aColor", "vec4") as unknown as Node<"vec4">;
  const aWidth = attribute("aWidth", "float") as unknown as F;
  const quad = positionGeometry;

  const h = modelViewMatrix.mul(vec4(aHead, 1));
  const t = modelViewMatrix.mul(vec4(aTail, 1));
  const axis = h.xyz.sub(t.xyz);
  const L = length(axis);
  const dir = select(L.greaterThan(1e-6), axis.div(max(L, 1e-6)), vec3(0, 1, 0));
  const p0 = mix(t, h, quad.x);
  const side0 = cross(dir, normalize(p0.xyz));
  const sl = length(side0);
  const side = select(sl.greaterThan(1e-5), side0.div(max(sl, 1e-5)), vec3(1, 0, 0));
  const w = select(aWidth.greaterThan(0), max(aWidth, p0.z.negate().mul(minAngle)), float(0));
  const p = p0.xyz.add(side.mul(quad.y).mul(w).mul(0.5)).add(dir.mul(quad.x.mul(2).sub(1)).mul(w).mul(0.5));
  mat.vertexNode = cameraProjectionMatrix.mul(vec4(p, 1));

  const vQuad = varying(quad.xy);
  const vColor = varying(aColor);
  const vFade = varying(select(aWidth.greaterThan(0), clamp(aWidth.div(max(w, 1e-6)), 0.35, 1), float(0)));
  const across = vQuad.y.mul(vQuad.y).oneMinus();
  const along = mix(tailFade.oneMinus(), 1, vQuad.x);
  const a = across.mul(across).mul(along).mul(vColor.a).mul(vFade);
  mat.colorNode = vec4(vColor.rgb.mul(core.mul(pow(across, 3)).add(1)), a);
  return mat;
}

// ---------------------------------------------------------------- decals

function decalMaterial(tag: Extract<FxTag, { kind: "decals" }>) {
  const mat = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -4,
    fog: true,
  });
  const L = lightNodes(tag.light);
  const life = live(tag.life);
  const aTile = attribute("aTile", "float") as unknown as F;
  const aBorn = attribute("aBorn", "float") as unknown as F;
  const cell = vec2(mod(aTile, tag.cols), floor(aTile.div(tag.cols)));
  const vUv = varying(uv().add(cell).div(vec2(tag.cols, tag.rows)));
  const age = L.time.sub(aBorn);
  const vFade = varying(smoothstep(life.mul(0.7), life, age).oneMinus());
  const sunV = viewSun(L.sunDir);

  mat.colorNode = Fn(() => {
    const t = texture(tag.map, vUv);
    const a = t.a.mul(vFade);
    If(a.lessThan(0.01), () => Discard());
    // View-space shading. The crater normal uses a derivative-based tangent frame,
    // which saves the vertex inputs a second copy of the instance matrix would cost.
    const n = normalMap(texture(tag.nmap, vUv)) as unknown as V;
    const amb = dot(L.amb, vec3(0.333));
    const sun = dot(L.sunColor, vec3(0.333));
    const lit = amb.add(sun.mul(max(dot(n, sunV), 0)));
    const flat0 = amb.add(sun.mul(max(dot(normalView, sunV), 0)));
    const rel = clamp(lit.div(max(flat0, 0.05)), 0.45, 1.6);
    const level = clamp(amb.mul(1.1).add(sun.mul(0.45)), 0.12, 1.15);
    return vec4(t.rgb.mul(rel).mul(level), a);
  })();
  return mat;
}

// ---------------------------------------------------------------- smoke grenade volume

function smokeMaterial(tag: Extract<FxTag, { kind: "smoke" }>) {
  const mat = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, fog: true });
  const L = lightNodes(tag.light);
  // Instancing has already moved positionLocal by the puff's translation, so the
  // centre is that minus the quad corner.
  const centre = modelWorldMatrix.mul(vec4(positionLocal.sub(positionGeometry), 1)).xyz;
  const aPuff = attribute("aPuff", "vec4") as unknown as Node<"vec4">;
  const aShade = attribute("aShade", "float") as unknown as F;

  const mv0 = cameraViewMatrix.mul(vec4(centre, 1));
  const ang = aPuff.z.mul(6.2831).add(L.time.mul(0.04).mul(aPuff.z.sub(0.5)));
  const corner = rot2(positionGeometry.xy, ang);
  const mv = vec4(mv0.xy.add(corner.mul(aPuff.x)), mv0.z, mv0.w);
  mat.vertexNode = cameraProjectionMatrix.mul(mv);

  const vQ = varying(positionGeometry.xy.mul(2));
  const vAlpha = varying(aPuff.y.mul(smoothstep(0.15, aPuff.x.mul(0.35).add(0.4), mv0.z.negate())));
  const vSeed = varying(aPuff.z);
  const vShade = varying(aShade);
  const vSun = viewSun(L.sunDir);

  mat.colorNode = Fn(() => {
    const r2 = dot(vQ, vQ);
    If(r2.greaterThan(1), () => Discard());
    const drift = vec2(L.time.mul(0.05), L.time.mul(-0.08));
    const n = vnoise(vQ.mul(2.2).add(vSeed.mul(31)).add(drift))
      .mul(0.55)
      .add(vnoise(vQ.mul(5).add(vSeed.mul(57)).sub(drift.mul(1.7))).mul(0.3))
      .add(vnoise(vQ.mul(11).add(vSeed.mul(13))).mul(0.15));
    const a = smoothstep(1, 0.25, sqrt(r2).add(n.sub(0.5).mul(0.7)));
    If(a.mul(vAlpha).lessThan(0.004), () => Discard());
    const nrm = normalize(vec3(vQ.add(n.sub(0.5).mul(0.8)), sqrt(max(0.05, r2.oneMinus()))));
    const wrap = clamp(dot(nrm, vSun).add(0.5).div(1.5), 0, 1);
    const occl = vShade.mul(-0.45).add(1);
    const light = L.amb
      .mul(nrm.y.mul(0.3).add(0.8))
      .mul(occl)
      .add(L.sunColor.mul(wrap).mul(0.7).mul(vShade.mul(-0.6).add(1)));
    return vec4(vec3(0.8, 0.81, 0.79).mul(light), a.mul(vAlpha));
  })();
  return mat;
}

// ---------------------------------------------------------------- blob shadows

function blobMaterial(tag: Extract<FxTag, { kind: "blobs" }>) {
  const mat = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -4,
    fog: false,
  });
  mat.name = "blob-shadow";
  const opacity = live(tag.opacity);
  const strength = varying(attribute("aStrength", "float") as unknown as F);
  const d = length(uv().mul(2).sub(1));
  const a0 = smoothstep(0, 1, d).oneMinus();
  const a = a0.mul(a0).mul(smoothstep(0, 0.45, d).oneMinus().mul(0.4).add(0.6));
  mat.colorNode = vec4(0, 0, 0, a.mul(strength).mul(opacity));
  return mat;
}
