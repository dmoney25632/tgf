import * as THREE from "three";
import { rng, type BushPlacement } from "../Foliage";
import type { MapBox } from "../MapLoader";
import type { MeshBuilder } from "../MeshBuilder";
import type { Splat } from "../Terrain";
import { qualityName } from "../quality";
import { attachGrime, finishGrime, grimeBoxes } from "../architecture/grime";
import { skyline } from "../architecture/skyline";
import { clearOf, concertina, fbm2, poleLine, rubble, scatterTrees, smoothstep, type Dressing, type PoleSpot } from "./common";

const WALL = 40.5;

/** Kestrel Yard (firing range): gravel yard inside concrete walls, farmland beyond. */
export const kestrel: Dressing = (kit) => {
  const { def, builder: B } = kit;
  const r = rng(77);
  const boxes = def.boxes;
  const q = qualityName(kit.quality);
  // Dry: the "wet" rising-damp tide line reads as a white zig-zag on these long, plain walls.
  const grime = attachGrime(B, q, "dry");

  const height = (x: number, z: number) => {
    const d = Math.max(Math.abs(x), Math.abs(z));
    if (d <= 42) return 0;
    return smoothstep(42, 120, d) * (2 + 14 * fbm2(x * 0.01 - 4, z * 0.01 + 7, 4));
  };
  const splat = (x: number, z: number, o: Splat) => {
    const d = Math.max(Math.abs(x), Math.abs(z));
    const n = fbm2(x * 0.07, z * 0.07, 3);
    if (d < WALL) {
      o.gravel = 1;
      o.ground = smoothstep(WALL - 3, WALL - 0.5, d) + smoothstep(0.62, 0.75, n) * 0.5;
      o.mud = smoothstep(0.6, 0.72, fbm2(x * 0.15 + 3, z * 0.15, 2)) * 0.7;
    } else {
      o.gravel = 0.05;
      o.ground = 1;
      o.mud = smoothstep(0.58, 0.72, n) * 0.7;
    }
  };
  const grass = (x: number, z: number) => {
    const d = Math.max(Math.abs(x), Math.abs(z));
    if (d < WALL - 0.6) return d > WALL - 3 ? 0.55 : 0;
    if (d < WALL + 0.8 || Math.abs(z + 58) < 2.5) return 0; // wall foot, track under the power line
    // Farmland meadow: dense, thinning in worn patches.
    const n = fbm2(x * 0.05 + 11, z * 0.05 - 3, 3);
    return Math.min(1, 0.95 - smoothstep(0.62, 0.75, n) * 0.7);
  };
  const tallGrass = (x: number, z: number) => {
    const d = Math.max(Math.abs(x), Math.abs(z));
    if (d < WALL + 1.2 || Math.abs(z + 58) < 3) return 0;
    if (d < WALL + 3.5) return 0.7; // unmown strip against the wall
    const n = fbm2(x * 0.06 - 5, z * 0.06 + 9, 3);
    return smoothstep(0.48, 0.62, n) * 0.85;
  };

  for (const w of boxes.filter((b) => b.tag === "wall")) {
    const alongX = w.w > w.d;
    const len = alongX ? w.w : w.d;
    B.box("concrete", w.x, w.h + 0.08, w.z, alongX ? w.w : w.w + 0.16, 0.16, alongX ? w.d + 0.16 : w.d, 0xd2cec4);
    for (let a = -len / 2 + 3; a < len / 2 - 2; a += 6) {
      if (alongX) B.box("concrete_dirty", w.x + a, w.h / 2, w.z, 0.12, w.h, w.d + 0.06, 0x8f8b82);
      else B.box("concrete_dirty", w.x, w.h / 2, w.z + a, w.w + 0.06, w.h, 0.12, 0x8f8b82);
    }
    if (alongX) concertina(B, w.x - len / 2, w.z, w.x + len / 2, w.z, w.h + 0.45);
    else concertina(B, w.x, w.z - len / 2, w.x, w.z + len / 2, w.h + 0.45);
  }
  for (const b of boxes) if (b.tag === "container") freightContainer(B, b, r);
  rubble(B, -26, -27, 5, 20, r, boxes);
  rubble(B, 20, -18, 3, 8, r, boxes);

  const poles: PoleSpot[] = [];
  for (let x = -180; x <= 180; x += 32) poles.push({ x, y: height(x, -58), z: -58, rotY: Math.PI / 2 });
  poleLine(B, poles, r, 1.0);

  const trees = [...scatterTrees(130, 50, 180, r, (x, z) => Math.abs(z + 58) < 5), ...scatterTrees(45, 47, 85, r, (x, z) => Math.abs(z + 58) < 5)];
  const bushes: BushPlacement[] = [];
  for (let i = 0; i < 40; i++) {
    const a = (r() * 2 - 1) * 38;
    const side = Math.floor(r() * 4);
    const off = WALL - 1.3 - r() * 0.6;
    const [x, z] = side === 0 ? [a, -off] : side === 1 ? [a, off] : side === 2 ? [-off, a] : [off, a];
    if (clearOf(boxes, x, z, 1) && !(z > 20 && Math.abs(x) < 20)) bushes.push({ x, z, scale: 0.7 + r() * 0.4, dry: r() < 0.4 });
  }
  // ---- Weathering, and farmland to the horizon: farmsteads, silos, hedgerows, a ridge -----------
  grimeBoxes(grime, boxes, 17);
  skyline(B, {
    height,
    seed: 7711,
    quality: q,
    rMin: 200,
    rMax: 310,
    keepOut: (x, z) => Math.abs(z + 58) < 14, // the near power line track
    ridge: { r: 350, depth: 80, h: [16, 44], tint: 0x66704f, far: { r: 430, h: [34, 70], tint: 0x6f7a72 } },
    farms: 7,
    silos: 3,
    waterTowers: 1,
    masts: 1,
    trees: 90,
    treeTint: 0x48532f,
    pylons: { angle: -0.35, offset: 245 },
  });

  return {
    extras: finishGrime(B),
    terrain: { height, splat, inner: 60, outer: 700 },
    foliage: { grass, grassBounds: 75, trees, bushes, tallGrass, tallGrassBounds: 85 },
  };
};

/** Inset (m) of the first vertex row/column in from each container edge: just past the trim. */
const TRIM_INSET = 0.18;

/**
 * A shipping container for a collider-only map box (style "hidden", tag
 * "container"). Same look as the shared "container" box style, but the shell
 * is a pre-gridded box whose first vertex row/column sits just inside the
 * corner posts and rails. The style's plain shell has its only vertices on
 * the edges, buried inside the trim boxes the light bake treats as
 * occluders, so every side baked to zero sky light and drew pitch black.
 */
export function freightContainer(B: MeshBuilder, b: MapBox, r: () => number) {
  const y = b.y ?? 0;
  const seg = (len: number) => Math.max(3, Math.round(len / 1.2) + 2);
  const sx = seg(b.w), sy = seg(b.h), sz = seg(b.d);
  const geo = new THREE.BoxGeometry(b.w, b.h, b.d, sx, sy, sz);
  const P = geo.attributes.position as THREE.BufferAttribute;
  const grid = (c: number, len: number, n: number) => {
    const k = Math.round(((c + len / 2) / len) * n);
    if (k <= 0) return -len / 2;
    if (k >= n) return len / 2;
    return -len / 2 + TRIM_INSET + ((k - 1) * (len - 2 * TRIM_INSET)) / (n - 2);
  };
  for (let i = 0; i < P.count; i++) P.setXYZ(i, grid(P.getX(i), b.w, sx), grid(P.getY(i), b.h, sy), grid(P.getZ(i), b.d, sz));
  B.add(geo, new THREE.Matrix4().makeTranslation(b.x, y + b.h / 2, b.z), "metal_corrugated", b.color, { group: "decor", uvOffset: [r() * 5, 0] });
  geo.dispose();
  const dark = new THREE.Color(b.color).multiplyScalar(0.55);
  const p = 0.16;
  for (const sx2 of [-1, 1]) for (const sz2 of [-1, 1]) B.box("metal_painted", b.x + sx2 * (b.w / 2 - p / 2 + 0.03), y + b.h / 2, b.z + sz2 * (b.d / 2 - p / 2 + 0.03), p, b.h + 0.02, p, dark);
  for (const yy of [y + 0.08, y + b.h - 0.08]) {
    for (const s of [-1, 1]) B.box("metal_painted", b.x, yy, b.z + s * (b.d / 2 + 0.02), b.w, 0.16, 0.08, dark);
    for (const s of [-1, 1]) B.box("metal_painted", b.x + s * (b.w / 2 + 0.02), yy, b.z, 0.08, 0.16, b.d, dark);
  }
  // Door end: locking bars on one short face.
  const alongX = b.w >= b.d;
  const end = r() > 0.5 ? 1 : -1;
  for (let i = 0; i < 4; i++) {
    const off = (i - 1.5) * ((alongX ? b.d : b.w) / 4.4);
    if (alongX) B.box("metal_dark", b.x + end * (b.w / 2 + 0.05), y + b.h / 2, b.z + off, 0.04, b.h - 0.3, 0.04, 0x3a3a38);
    else B.box("metal_dark", b.x + off, y + b.h / 2, b.z + end * (b.d / 2 + 0.05), 0.04, b.h - 0.3, 0.04, 0x3a3a38);
  }
}
