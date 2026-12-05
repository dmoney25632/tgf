import * as THREE from "three";
import { makeDataTexture } from "../../render/ProceduralTextures";
import { applyWeathering } from "../../render/Materials";
import type { MeshBuilder } from "../MeshBuilder";
import type { WorldExtra } from "./common";

/**
 * Morro Azul's painted render (reboco pintado): the skin of every painted
 * house. The shared photo plaster carries big dark damp blotches that turn
 * into camouflage under the favela's bright paints and repeat every few
 * metres, so the painted walls get their own tileable texture instead:
 * near-white so the vertex tint is the paint colour, fine sand-float grain,
 * soft trowel marks, faint rain wash and a few small paint chips. Generated
 * on the CPU once per size and cached as pixels.
 */

type Pixels = { size: number; albedo: Uint8Array; normal: Uint8Array; rough: Uint8Array };
const cache = new Map<number, Pixels>();

/** Metres per texture repeat. */
export const RENDER_TILE = 3;

function hash2(x: number, y: number, s = 0) {
  let h = Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(s, 2147483647);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
const mod = (a: number, n: number) => ((a % n) + n) % n;
const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const sstep = (a: number, b: number, x: number) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

/** Periodic value noise (period p cells). */
function pnoise(x: number, y: number, p: number, s = 0) {
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const fx = x - x0, fy = y - y0;
  const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
  const a = hash2(mod(x0, p), mod(y0, p), s), b = hash2(mod(x0 + 1, p), mod(y0, p), s);
  const c = hash2(mod(x0, p), mod(y0 + 1, p), s), d = hash2(mod(x0 + 1, p), mod(y0 + 1, p), s);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}
function pfbm(x: number, y: number, p: number, oct: number, s = 0) {
  let v = 0, a = 0.5, n = 0;
  for (let i = 0; i < oct; i++) {
    v += pnoise(x, y, p, s + i * 17) * a;
    n += a;
    x *= 2;
    y *= 2;
    p *= 2;
    a *= 0.5;
  }
  return v / n;
}

function generate(S: number): Pixels {
  const albedo = new Uint8Array(S * S * 4), normal = new Uint8Array(S * S * 4), rough = new Uint8Array(S * S * 4);
  const height = new Float32Array(S * S);
  for (let j = 0; j < S; j++) {
    const v = j / S;
    for (let i = 0; i < S; i++) {
      const u = i / S;
      // Sand-float grain (two scales) and broad trowel sweeps.
      const grain = pnoise(u * 220, v * 220, 220, 1) * 0.6 + pnoise(u * 90, v * 90, 90, 2) * 0.4;
      const trowel = pfbm(u * 5 + pnoise(u * 3, v * 3, 3, 3) * 0.8, v * 9, 5, 3, 4);
      // Paint chips: small, sparse, ragged.
      const chipN = pfbm(u * 7, v * 7, 7, 4, 7);
      const chip = sstep(0.715, 0.74, chipN);
      const lip = sstep(0.69, 0.715, chipN) * (1 - chip);
      // Rain wash: faint vertical streaks.
      const wash = pfbm(u * 26, v * 1.2, 26, 2, 9);
      // Broad tone drift (sun fade) so a wall never reads as one flat colour.
      const fade = pfbm(u * 2, v * 2, 2, 3, 11);
      let k = 0.86 + (fade - 0.5) * 0.1 + (grain - 0.5) * 0.06 + (trowel - 0.5) * 0.05 - sstep(0.55, 0.8, wash) * 0.05;
      k += lip * 0.05;
      // Under the paint: grey render (the tint still shades it, so keep it a darker, duller step).
      const r = k * (1 - chip * 0.3), g = k * (1 - chip * 0.31), b = k * (1 - chip * 0.28);
      const p = (j * S + i) * 4;
      albedo[p] = Math.round(clamp01(r) * 255);
      albedo[p + 1] = Math.round(clamp01(g) * 255);
      albedo[p + 2] = Math.round(clamp01(b) * 255);
      albedo[p + 3] = 255;
      const ro = 0.88 + (grain - 0.5) * 0.08 + chip * 0.08 - lip * 0.06;
      rough[p] = rough[p + 1] = rough[p + 2] = Math.round(clamp01(ro) * 255);
      rough[p + 3] = 255;
      height[j * S + i] = grain * 0.35 + trowel * 0.5 - chip * 0.45 + lip * 0.08;
    }
  }
  const strength = 3.2 * (S / 512);
  for (let j = 0; j < S; j++) {
    for (let i = 0; i < S; i++) {
      const hl = height[j * S + mod(i - 1, S)], hr = height[j * S + mod(i + 1, S)];
      const hd = height[mod(j - 1, S) * S + i], hu = height[mod(j + 1, S) * S + i];
      const nx = (hl - hr) * strength, ny = (hd - hu) * strength;
      const l = Math.hypot(nx, ny, 1);
      const p = (j * S + i) * 4;
      normal[p] = Math.round(((nx / l) * 0.5 + 0.5) * 255);
      normal[p + 1] = Math.round(((ny / l) * 0.5 + 0.5) * 255);
      normal[p + 2] = Math.round(((1 / l) * 0.5 + 0.5) * 255);
      normal[p + 3] = 255;
    }
  }
  return { size: S, albedo, normal, rough };
}

/** Lit, vertex-tinted painted-render material (caller disposes). */
export function renderMaterial(size: number, anisotropy: number) {
  let px = cache.get(size);
  if (!px) {
    px = generate(size);
    cache.set(size, px);
  }
  const map = makeDataTexture(px.albedo, size, true, anisotropy);
  const normalMap = makeDataTexture(px.normal, size, false, anisotropy);
  const roughnessMap = makeDataTexture(px.rough, size, false, anisotropy);
  for (const t of [map, normalMap, roughnessMap]) t.repeat.set(1 / RENDER_TILE, 1 / RENDER_TILE);
  const mat = new THREE.MeshStandardMaterial({ map, normalMap, roughnessMap, vertexColors: true, roughness: 1, metalness: 0 });
  mat.name = "ma-render";
  // Dust settles on the render like on every other wall of the map.
  applyWeathering(mat, 0.8);
  return { mat, dispose: () => [map, normalMap, roughnessMap, mat].forEach((d) => d.dispose()) };
}

/** Bakes a private MeshBuilder into meshes that share one material. */
export function renderLayer(builder: MeshBuilder, m: { mat: THREE.Material; dispose(): void }): WorldExtra {
  const group = new THREE.Group();
  group.name = "ma-render";
  let triangles = 0;
  const geos: THREE.BufferGeometry[] = [];
  for (const [g, list] of builder.build(() => m.mat)) {
    for (const mesh of list) {
      mesh.castShadow = !g.startsWith("far");
      mesh.receiveShadow = !g.startsWith("far");
      triangles += mesh.geometry.attributes.position.count / 3;
      geos.push(mesh.geometry);
      group.add(mesh);
    }
  }
  return {
    object: group,
    triangles,
    dispose: () => {
      geos.forEach((g) => g.dispose());
      m.dispose();
    },
  };
}
