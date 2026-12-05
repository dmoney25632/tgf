import * as THREE from "three";
import type { CollisionWorld } from "../Collision";

/**
 * Explosive fuel drums.
 *
 * Maps place them as data (`MapDef.explosives`). Bullets that hit a drum
 * puncture it: after a few hits it catches fire, burns with a hiss of flame
 * and smoke for a couple of seconds (shoot it again to hurry it along), then
 * blows up through the engine's normal explosion path (damage, shake, sound,
 * fireball). Any blast nearby, a grenade or another drum, lights it with a
 * short fuse, so clusters chain.
 *
 * Drawing is one InstancedMesh (count = drums still standing, so a blown drum
 * leaves the raycast and draw lists instantly). Each drum also owns a
 * dynamic collision box so you can't walk through it or shoot past it.
 *
 * Online co-op (CoopSurvivalNet) is host-authoritative, like doors: every
 * peer builds the same drums from the MapDef (index = id). A client's bullet
 * only throws sparks and queues a request (`requests`); the host runs the
 * rules, chains and blast damage, and broadcasts `states()` (on `version`
 * change and now and then for late joiners), which clients `applyStates()`.
 * The explosion's fireball, sound and shake reach clients through the normal
 * explosion event, so a client never resolves drum damage.
 *
 * The pure rules (damage, fuses, chains) live in `DrumRules` and are tested
 * without three.js.
 */

export type MapExplosive = {
  x: number;
  z: number;
  /** Floor height (default: the collision floor under it). */
  y?: number;
};

export const DRUM = {
  radius: 0.29,
  height: 0.88,
  /** Bullet hits to light it (each hit does 1). */
  hp: 3,
  /** Burn time once lit, seconds (randomised up to +35%). */
  burn: 1.7,
  /** Each extra hit while burning shortens the fuse by this much. */
  hurry: 0.4,
  /** A blast this close lights it with a short fuse (a cluster chains; the next cluster over doesn't). */
  chainRadius: 4.0,
  chainFuse: [0.18, 0.45] as const,
  /** Players take this share of a grenade's self-damage from a drum blast. */
  selfScale: 0.5,
};

export type DrumState = { hp: number; fuse: number; alive: boolean };

/** Wire codes for one drum in `ExplosiveDrums.states()` (append only). */
export const DRUM_STANDING = 0, DRUM_BURNING = 1, DRUM_GONE = 2;
/** A client mirrors a burning drum with this fuse: it never counts down there (the host says when it blows). */
const MIRROR_FUSE = 1e9;
/** Drum hit requests a client queues between two state messages. */
export const MAX_DRUM_REQUESTS = 16;

/** Pure drum rules: no three.js, so tests can drive them. */
export class DrumRules {
  readonly drums: DrumState[];

  constructor(count: number, private readonly rand: () => number = Math.random) {
    this.drums = Array.from({ length: count }, () => ({ hp: DRUM.hp, fuse: -1, alive: true }));
  }

  /** A bullet hit drum i. Returns true when this hit lit it. */
  shot(i: number) {
    const d = this.drums[i];
    if (!d?.alive) return false;
    if (d.fuse >= 0) {
      d.fuse = Math.max(0.05, d.fuse - DRUM.hurry);
      return false;
    }
    d.hp -= 1;
    if (d.hp > 0) return false;
    d.fuse = DRUM.burn * (1 + this.rand() * 0.35);
    return true;
  }

  /** A blast at distance `dist` from drum i: lights it with a short fuse (or shortens a long one). */
  blast(i: number, dist: number) {
    const d = this.drums[i];
    if (!d?.alive || dist > DRUM.chainRadius) return;
    const [a, b] = DRUM.chainFuse;
    const f = a + (b - a) * (dist / DRUM.chainRadius) + this.rand() * 0.1;
    d.fuse = d.fuse >= 0 ? Math.min(d.fuse, f) : f;
  }

  /** Advance fuses; returns the indices that went off this step (out is reused). */
  step(dt: number, out: number[]) {
    out.length = 0;
    for (let i = 0; i < this.drums.length; i++) {
      const d = this.drums[i];
      if (!d.alive || d.fuse < 0) continue;
      d.fuse -= dt;
      if (d.fuse <= 0) {
        d.alive = false;
        out.push(i);
      }
    }
    return out;
  }

  burning(i: number) {
    const d = this.drums[i];
    return d.alive && d.fuse >= 0;
  }

  /** Wire code for drum i (DRUM_STANDING / DRUM_BURNING / DRUM_GONE). */
  code(i: number) {
    const d = this.drums[i];
    return !d.alive ? DRUM_GONE : d.fuse >= 0 ? DRUM_BURNING : DRUM_STANDING;
  }
}

/** Particle emitters the drums need (EffectsPool's systems satisfy this). */
type Emitter = {
  spawn(x: number, y: number, z: number, vx: number, vy: number, vz: number, r: number, g: number, b: number, life: number, size0: number, size1: number, alpha: number, gravity: number, drag: number, shape?: number): void;
};
export type DrumFx = { fire: Emitter; smoke: Emitter; sparks: Emitter };

export type DrumHooks = {
  /** A drum went off here (host / solo only: resolve the blast). */
  onExplode: (at: THREE.Vector3) => void;
  onIgnite?: (at: THREE.Vector3) => void;
  /** Flickering light while burning (FlashLights). */
  light?: (at: THREE.Vector3, intensity: number, ms: number) => void;
};

function drumTexture() {
  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 128;
  const g = c.getContext("2d")!;
  // Faded red paint, darker at the rims.
  const grad = g.createLinearGradient(0, 0, 0, 128);
  grad.addColorStop(0, "#5a1610");
  grad.addColorStop(0.08, "#8e2318");
  grad.addColorStop(0.92, "#8a2217");
  grad.addColorStop(1, "#4a120c");
  g.fillStyle = grad;
  g.fillRect(0, 0, 256, 128);
  // Yellow hazard band with a black flame diamond.
  // Weathered stencil band: thin, dull yellow, with small black flame marks.
  g.fillStyle = "#9c8230";
  g.fillRect(0, 57, 256, 13);
  g.fillStyle = "rgba(20,18,14,0.85)";
  for (const cx of [40, 168]) {
    g.beginPath();
    g.moveTo(cx, 58);
    g.lineTo(cx + 6, 63.5);
    g.lineTo(cx, 69);
    g.lineTo(cx - 6, 63.5);
    g.closePath();
    g.fill();
  }
  // Rust streaks and chipped paint.
  let s = 7;
  const r = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 120; i++) {
    const x = r() * 256, y = r() * 128, w = 1 + r() * 3, h = 4 + r() * 22;
    g.fillStyle = `rgba(${60 + r() * 40},${30 + r() * 20},${16},${0.15 + r() * 0.35})`;
    g.fillRect(x, y, w, h);
  }
  for (let i = 0; i < 60; i++) {
    g.fillStyle = `rgba(150,140,125,${0.2 + r() * 0.3})`;
    g.fillRect(r() * 256, r() * 128, 1 + r() * 4, 1 + r() * 3);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

function drumGeometry() {
  const R = DRUM.radius, H = DRUM.height;
  // Profile (radius, height): chime rim, two rolling hoops, lid recess.
  const p: [number, number][] = [
    [0, 0.012], [R - 0.02, 0.012], [R - 0.012, 0], [R + 0.004, 0.01], [R + 0.004, 0.035], [R - 0.004, 0.045],
    [R - 0.004, H * 0.3 - 0.02], [R + 0.012, H * 0.3], [R - 0.004, H * 0.3 + 0.02],
    [R - 0.004, H * 0.7 - 0.02], [R + 0.012, H * 0.7], [R - 0.004, H * 0.7 + 0.02],
    [R - 0.004, H - 0.045], [R + 0.004, H - 0.035], [R + 0.004, H - 0.01], [R - 0.012, H], [R - 0.022, H - 0.012], [0, H - 0.012],
  ];
  const geo = new THREE.LatheGeometry(p.map(([x, y]) => new THREE.Vector2(x, y)), 20);
  // Lathe V runs per profile point; map it to height so the label isn't stretched.
  const pos = geo.attributes.position, uv = geo.attributes.uv;
  for (let i = 0; i < uv.count; i++) uv.setY(i, pos.getY(i) / H);
  geo.computeVertexNormals();
  return geo;
}

export class ExplosiveDrums {
  readonly mesh: THREE.InstancedMesh;
  readonly rules: DrumRules;
  private readonly at: THREE.Vector3[];
  private readonly boxes: number[];
  /** Instance slot → drum index (slots are packed: only standing drums). */
  private readonly slotDrum: number[] = [];
  private readonly fired: number[] = [];
  private readonly emit: Float32Array;
  private readonly lightT: Float32Array;
  private readonly tmp = new THREE.Vector3();
  private readonly boom = new THREE.Vector3();
  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly one = new THREE.Vector3(1, 1, 1);
  private readonly yaw: number[];

  // ---- Online co-op (see the header) -------------------------------------------
  /** False on co-op clients: hits become `requests` and state comes from the host. */
  authority = true;
  /** Bumps whenever a drum lights or goes off (host broadcasts on change). */
  version = 0;
  /** Client → host: indices of drums this client's bullets hit since the last send. */
  readonly requests: number[] = [];
  /** Host: a drum's blast just resolved locally at `at` (teammates' damage). */
  onBlast: ((at: THREE.Vector3) => void) | null = null;

  constructor(
    parent: THREE.Object3D,
    private readonly collision: CollisionWorld,
    defs: MapExplosive[],
    private readonly fx: DrumFx,
    private readonly hooks: DrumHooks,
  ) {
    this.rules = new DrumRules(defs.length);
    this.at = defs.map((d) => new THREE.Vector3(d.x, d.y ?? collision.floorAt(d.x, d.z, 4, DRUM.radius * 0.5), d.z));
    this.yaw = defs.map((_, i) => (i * 2.399) % (Math.PI * 2));
    this.boxes = this.at.map((p) =>
      collision.addDynamic(new THREE.Box3(new THREE.Vector3(p.x - DRUM.radius, p.y, p.z - DRUM.radius), new THREE.Vector3(p.x + DRUM.radius, p.y + DRUM.height, p.z + DRUM.radius))),
    );
    // No canvas outside the browser (tests drive the class in Node).
    const mat = new THREE.MeshStandardMaterial({ map: typeof document === "undefined" ? null : drumTexture(), roughness: 0.55, metalness: 0.45 });
    this.mesh = new THREE.InstancedMesh(drumGeometry(), mat, Math.max(1, defs.length));
    this.mesh.name = "explosive-drums";
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    this.mesh.userData.surface = "metal";
    this.emit = new Float32Array(defs.length);
    this.lightT = new Float32Array(defs.length);
    this.repack();
    parent.add(this.mesh);
  }

  private repack() {
    this.slotDrum.length = 0;
    for (let i = 0; i < this.at.length; i++) {
      if (!this.rules.drums[i].alive) continue;
      this.q.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, this.yaw[i]);
      this.m.compose(this.at[i], this.q, this.one);
      this.mesh.setMatrixAt(this.slotDrum.length, this.m);
      this.slotDrum.push(i);
    }
    this.mesh.count = this.slotDrum.length;
    this.mesh.instanceMatrix.needsUpdate = true;
    this.mesh.computeBoundingSphere();
    this.mesh.visible = this.mesh.count > 0;
  }

  /** The standing drum whose shell contains this world point, or -1. */
  drumAt(p: THREE.Vector3) {
    const R = DRUM.radius + 0.06;
    for (let i = 0; i < this.at.length; i++) {
      if (!this.rules.drums[i].alive) continue;
      const a = this.at[i];
      const dx = p.x - a.x, dz = p.z - a.z;
      if (dx * dx + dz * dz < R * R && p.y > a.y - 0.05 && p.y < a.y + DRUM.height + 0.06) return i;
    }
    return -1;
  }

  get count() {
    return this.at.length;
  }

  /** Where drum i stands (its floor centre). */
  position(i: number): Readonly<THREE.Vector3> {
    return this.at[i];
  }

  /** A bullet hit something at `point`: if it was a drum, damage it (clients ask the host). */
  shot(point: THREE.Vector3) {
    const i = this.drumAt(point);
    if (i < 0) return false;
    if (this.authority) this.hit(i);
    else if (this.requests.length < MAX_DRUM_REQUESTS) this.requests.push(i);
    // Fuel spits out of the hole.
    for (let k = 0; k < 4; k++) this.fx.sparks.spawn(point.x, point.y, point.z, (Math.random() - 0.5) * 3, 1 + Math.random() * 2, (Math.random() - 0.5) * 3, 3, 1.6, 0.6, 0.35, 0.03, 0.01, 1, 9, 0.5);
    return true;
  }

  /** Host / solo: one bullet hit on drum i (a client's request lands here too). */
  hit(i: number) {
    if (!this.authority || !this.rules.drums[i]?.alive) return;
    if (this.rules.shot(i)) {
      this.version++;
      this.hooks.onIgnite?.(this.top(i));
    }
  }

  /** An explosion at `at`: light every standing drum in reach (host / solo: clients mirror the result). */
  blast(at: THREE.Vector3) {
    if (!this.authority) return;
    for (let i = 0; i < this.at.length; i++) {
      if (!this.rules.drums[i].alive) continue;
      const d = this.at[i].distanceTo(at);
      if (d < 0.05) continue; // its own blast
      const was = this.rules.burning(i);
      this.rules.blast(i, d);
      if (!was && this.rules.burning(i)) {
        this.version++;
        this.hooks.onIgnite?.(this.top(i));
      }
    }
  }

  /** Host: every drum's wire code, in map order (out is reused). */
  states(out: number[] = []) {
    out.length = this.at.length;
    for (let i = 0; i < this.at.length; i++) out[i] = this.rules.code(i);
    return out;
  }

  /**
   * Client: adopt the host's drum codes. A drum that went off just drops out
   * (the host's explosion event brings the fireball); a lit one starts
   * burning here and waits for the host to say it blew.
   */
  applyStates(codes: readonly unknown[]) {
    if (this.authority || !Array.isArray(codes)) return;
    let changed = false;
    const n = Math.min(codes.length, this.at.length);
    for (let i = 0; i < n; i++) {
      const c = codes[i];
      const d = this.rules.drums[i];
      if (!d.alive) continue;
      if (c === DRUM_GONE) {
        d.alive = false;
        d.fuse = -1;
        this.collision.setDynamicEnabled(this.boxes[i], false);
        changed = true;
      } else if (c === DRUM_BURNING && d.fuse < 0) {
        d.fuse = MIRROR_FUSE;
        this.hooks.onIgnite?.(this.top(i));
      } else if (c === DRUM_STANDING && d.fuse >= 0) d.fuse = -1;
    }
    if (changed) {
      this.version++;
      this.repack();
    }
  }

  /** Client: hit requests since the last call (net layer). */
  drainRequests() {
    return this.requests.splice(0);
  }

  private top(i: number) {
    return this.tmp.copy(this.at[i]).setY(this.at[i].y + DRUM.height);
  }

  update(dt: number) {
    if (dt <= 0) return;
    let changed = false;
    // Clients never count fuses down: the host's state says when a drum blows.
    if (this.authority) {
      for (const i of this.rules.step(dt, this.fired)) {
        this.collision.setDynamicEnabled(this.boxes[i], false);
        changed = true;
        this.version++;
        // Not `tmp`: the blast lights neighbours, and top() writes `tmp` mid-loop.
        const at = this.boom.copy(this.at[i]).setY(this.at[i].y + 0.4);
        this.hooks.onExplode(at);
        this.onBlast?.(this.boom.copy(this.at[i]).setY(this.at[i].y + 0.4));
      }
    }
    if (changed) this.repack();
    // Burning drums: a roaring flame out of the bung, black smoke, flicker light.
    for (let i = 0; i < this.at.length; i++) {
      if (!this.rules.burning(i)) continue;
      const a = this.at[i], y = a.y + DRUM.height;
      this.emit[i] += dt * 46;
      while (this.emit[i] >= 1) {
        this.emit[i] -= 1;
        const ox = (Math.random() - 0.5) * 0.3, oz = (Math.random() - 0.5) * 0.3;
        this.fx.fire.spawn(a.x + ox, y, a.z + oz, ox * 1.2, 1.6 + Math.random() * 1.6, oz * 1.2, 2.2, 1.15, 0.45, 0.45 + Math.random() * 0.25, 0.22, 0.5, 0.95, -1.5, 1.2);
        if (Math.random() < 0.16) this.fx.smoke.spawn(a.x + ox, y + 0.5, a.z + oz, ox * 0.6, 1.3 + Math.random() * 0.6, oz * 0.6, 0.16, 0.15, 0.14, 2.6, 0.35, 1.9, 0.45, -0.25, 0.7);
        if (Math.random() < 0.06) this.fx.sparks.spawn(a.x, y + 0.1, a.z, (Math.random() - 0.5) * 2, 3 + Math.random() * 3, (Math.random() - 0.5) * 2, 3, 1.5, 0.5, 0.8, 0.025, 0.01, 1, 6, 0.4);
      }
      this.lightT[i] -= dt;
      if (this.lightT[i] <= 0 && this.hooks.light) {
        this.lightT[i] = 0.09;
        this.hooks.light(this.top(i), 7 + Math.random() * 5, 140);
      }
    }
  }

  dispose() {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    const mat = this.mesh.material as THREE.MeshStandardMaterial;
    mat.map?.dispose();
    mat.dispose();
    this.mesh.dispose();
  }
}
