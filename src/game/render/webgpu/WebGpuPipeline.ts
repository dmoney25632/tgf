import * as THREE from "three/webgpu";
import {
  Fn,
  agxToneMapping,
  clamp,
  colorToDirection,
  directionToColor,
  dot,
  float,
  fract,
  max,
  min,
  mix,
  mrt,
  normalView,
  output,
  pass,
  pow,
  sample,
  screenUV,
  sin,
  smoothstep,
  sRGBTransferOETF,
  uniform,
  vec2,
  vec3,
  vec4,
  velocity,
} from "three/tsl";
import { ao } from "three/addons/tsl/display/GTAONode.js";
import { bloom } from "three/addons/tsl/display/BloomNode.js";
import { traa } from "three/addons/tsl/display/TRAANode.js";
import { godrays } from "three/addons/tsl/display/GodraysNode.js";
import { gaussianBlur } from "three/addons/tsl/display/GaussianBlurNode.js";
import type { Node } from "three/webgpu";
import type { QualityPreset } from "../../config";
import { DEFAULT_GRADE, analyzeHdri, getAtmosphere, type GradeDef } from "../Atmosphere";
import { loadHdri } from "../../assets/AssetLoader";
import { DynamicResolutionController } from "../dynamicResolution";
import type { Pipeline } from "../Pipeline";
import { adaptScene, hiddenSummary, sunRadiance } from "./materials";

/** AgX maps mid-grey darker than three's ACES; same gain as the WebGL path. */
const AGX_EXPOSURE_GAIN = 1.45;
const ENV_CUBE_SIZE = 512;

const POST = {
  bloomStrength: 0.12,
  bloomRadius: 0.4,
  bloomThreshold: 0.9,
  aoRadius: 0.6,
  aoThickness: 1.5,
  aoScale: 1.1,
  vignette: 0.38,
  grain: 0.014,
  /** God rays: raymarch steps, and in-scattered sunlight per unit of haze density (× sun radiance). */
  shaftSteps: 40,
  shaftStrength: 0.08,
};

/** Frames between GPU timestamp readbacks. */
const TIMER_FRAMES = 10;

/** Rescans the scenes for new GLSL-only objects this often (frames). */
const ADAPT_EVERY = 30;

/** True when this browser can run the WebGPU pipeline. */
export function webGpuAvailable() {
  return typeof navigator !== "undefined" && "gpu" in navigator && !!(navigator as Navigator & { gpu?: unknown }).gpu;
}

/**
 * WebGPU renderer + TSL post stack (spike). Same contract as the WebGL
 * RenderPipeline (see Pipeline):
 *
 *   world pass (MRT: colour, normal, velocity)
 *     → GTAO (ground-truth AO) multiplied into the lit colour
 *     → TRAA (temporal AA: jittered camera + reprojected history)
 *   viewmodel pass (4× MSAA, no TAA so the gun never ghosts) composited on top
 *     → bloom → AgX → sRGB → per-map grade → vignette + grain
 *
 * The renderer initialises asynchronously; frames before that (and before the
 * first shader compile finishes) are skipped, like GpuWarmup's hold on WebGL.
 */
export class WebGpuPipeline implements Pipeline {
  readonly backend = "webgpu" as const;
  readonly renderer: THREE.WebGPURenderer;
  private readonly post: THREE.RenderPipeline;
  private ready = false;
  private disposed = false;
  private quality: QualityPreset | null = null;
  private width = 1;
  private height = 1;
  private basePixelRatio = 1;
  private readonly dyn = new DynamicResolutionController();
  private env: THREE.Texture | null = null;
  private hdriRequested = false;
  private frame = 0;
  private readonly exposure: number;
  private readonly envIntensity: number;
  private readonly exposureU = uniform(1);
  private readonly aoMix = uniform(1);
  private readonly bloomMix = uniform(1);
  private readonly grainSeed = uniform(0);
  private readonly focusU = uniform(0);
  private readonly shaftColor = uniform(new THREE.Color(1, 0.95, 0.85));
  /** The shadow map the god-ray pass was built against (null = built without shafts). */
  private shaftsFor: THREE.Texture | null = null;
  resolutionVersion = 0;
  focusBlur = 0;
  /** GPU timing: timestamp queries resolved every TIMER_FRAMES frames (when the adapter supports them). */
  private gpuSmoothed = -1;
  private timerFrames = 0;
  private timerPending = false;

  constructor(
    container: HTMLElement,
    private readonly scene: THREE.Scene,
    private readonly camera: THREE.PerspectiveCamera,
    private readonly viewScene: THREE.Scene,
    private readonly viewCamera: THREE.PerspectiveCamera,
    private readonly sun: THREE.DirectionalLight,
  ) {
    this.renderer = new THREE.WebGPURenderer({ antialias: false, powerPreference: "high-performance", alpha: false, trackTimestamp: true });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    // Tone mapping, grade and the sRGB encode happen in the post chain.
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    // Transparent clear so the viewmodel pass carries coverage in alpha.
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.info.autoReset = false;

    const atmo = getAtmosphere(scene);
    this.exposure = (atmo?.def.exposure ?? 1.05) * AGX_EXPOSURE_GAIN;
    this.exposureU.value = this.exposure;
    this.envIntensity = atmo?.def.envIntensity ?? 0.3;

    const canvas = this.renderer.domElement;
    canvas.style.cssText = "display:block;width:100%;height:100%;outline:none;";
    canvas.tabIndex = 0;
    canvas.dataset.engine = "1";
    canvas.dataset.backend = "webgpu";
    container.appendChild(canvas);

    adaptScene(scene);
    adaptScene(viewScene, false);
    this.post = new THREE.RenderPipeline(this.renderer);
    this.post.outputColorTransform = false;
    this.post.outputNode = this.buildPost();

    void this.init();
  }

  private async init() {
    await this.renderer.init();
    if (this.disposed) return;
    this.buildEnvironment();
    // The engine adds effect pools and props after constructing the pipeline.
    adaptScene(this.scene);
    adaptScene(this.viewScene, false);
    // Compile behind the loading screen instead of on visible frames. One scene
    // at a time: compileAsync keeps per-call state on the renderer and isn't reentrant.
    try {
      await this.renderer.compileAsync(this.scene, this.camera);
      if (!this.disposed) await this.renderer.compileAsync(this.viewScene, this.viewCamera);
    } catch (e) {
      console.warn("[webgpu] precompile failed", e);
    }
    if (this.disposed) return;
    this.ready = true;
    const hidden = hiddenSummary();
    if (hidden) console.info(`[webgpu] hidden until ported: ${hidden}`);
  }

  /** Image-based lighting from the map's own sky, like the WebGL path. */
  private buildEnvironment() {
    const atmo = getAtmosphere(this.scene);
    if (!atmo) return;
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    const envScene = new THREE.Scene();
    envScene.add(new THREE.Mesh(atmo.sky.geometry, atmo.sky.material));
    this.env = pmrem.fromScene(envScene, 0.02, 0.1, 1000, { size: ENV_CUBE_SIZE }).texture;
    pmrem.dispose();
    if (!this.scene.environment) {
      this.scene.environment = this.env;
      this.scene.environmentIntensity = this.envIntensity;
    }
    if (!this.viewScene.environment) this.viewScene.environment = this.env;
  }

  private requestHdri() {
    if (this.hdriRequested) return;
    this.hdriRequested = true;
    void loadHdri().then((tex) => {
      if (!tex || this.disposed) return;
      const atmo = getAtmosphere(this.scene);
      const info = analyzeHdri(tex);
      const lum = (c: THREE.Color) => c.r * 0.2126 + c.g * 0.7152 + c.b * 0.0722;
      const target = atmo ? lum(atmo.fog.color) : 0.45;
      const scale = THREE.MathUtils.clamp(target / Math.max(1e-4, lum(info.horizon)), 0.02, 50);
      // WebGPU PMREMs an equirect environment on its own.
      this.scene.background = tex;
      this.scene.backgroundIntensity = scale;
      this.scene.environment = tex;
      this.scene.environmentIntensity = this.envIntensity * scale;
      this.viewScene.environment = tex;
      this.viewScene.environmentIntensity = (this.viewScene.environmentIntensity || 1) * scale;
      if (atmo) {
        atmo.applyHdri(info.horizon.clone().multiplyScalar(scale), info.sky.clone().multiplyScalar(scale));
        if (info.hasSun) atmo.setSunAzimuth(info.sunAzimuth);
      }
    });
  }

  private buildPost() {
    const world = pass(this.scene, this.camera);
    world.setMRT(mrt({ output, normal: directionToColor(normalView), velocity }));
    const color = world.getTextureNode("output");
    const depth = world.getTextureNode("depth");
    const normalTex = world.getTextureNode("normal");
    const vel = world.getTextureNode("velocity");

    // GTAO at half resolution on the world only (the gun has its own lighting).
    const normal = sample((uv) => colorToDirection(normalTex.sample(uv)));
    const aoPass = ao(depth, normal, this.camera);
    aoPass.resolutionScale = 0.5;
    aoPass.radius.value = POST.aoRadius;
    aoPass.thickness.value = POST.aoThickness;
    aoPass.scale.value = POST.aoScale;
    const occlusion = mix(float(1), aoPass.getTextureNode().r, this.aoMix);
    let lit: Node<"vec4"> = vec4(color.rgb.mul(occlusion), 1);

    // God rays (High): raymarched through the sun's shadow map, so they only
    // exist once that map does. render() rebuilds this graph when it appears.
    const shadowDepth = this.shadowDepth();
    if (shadowDepth) {
      const shafts = godrays(depth, this.camera, this.sun);
      shafts.raymarchSteps.value = POST.shaftSteps;
      // The pass returns the lit-haze density along each view ray: add it as in-scattered sunlight.
      lit = vec4(lit.rgb.add(shafts.getTextureNode().r.mul(this.shaftColor)), 1);
    }
    this.shaftsFor = shadowDepth;

    const aa = traa(lit, depth, vel, this.camera);

    // Viewmodel: own pass, MSAA, never reprojected (no smearing on the gun).
    const vm = pass(this.viewScene, this.viewCamera, { samples: 4 });
    const vmColor = vm.getTextureNode("output");
    // Aim-down-sights focus: the periphery of the world softens while the gun stays sharp.
    const soft = gaussianBlur(aa, 1, 3, { resolutionScale: 0.5 });
    const r2 = dot(screenUV.sub(0.5), screenUV.sub(0.5));
    const focus = this.focusU.mul(smoothstep(0.04, 0.3, r2)).mul(mix(0.45, 0.8, smoothstep(0.04, 0.3, r2)));
    const focused = mix(aa.rgb, soft.rgb, clamp(focus, 0, 1));
    const composed = mix(focused, vmColor.rgb, clamp(vmColor.a, 0, 1));

    const glow = bloom(vec4(composed, 1), POST.bloomStrength, POST.bloomRadius, POST.bloomThreshold);
    const hdr = composed.add(glow.rgb.mul(this.bloomMix));

    const g: GradeDef = { ...DEFAULT_GRADE, ...getAtmosphere(this.scene)?.def.grade };
    const exposure = this.exposureU;
    const grainSeed = this.grainSeed;

    return Fn(() => {
      const mapped = agxToneMapping(hdr, exposure) as Node<"vec3">;
      const c = clamp(sRGBTransferOETF(mapped) as Node<"vec3">, 0, 1).toVar();
      // Grade (display-referred, sRGB): same controls as the WebGL final pass.
      const l = dot(c, vec3(0.2126, 0.7152, 0.0722));
      const chroma = max(c.r, max(c.g, c.b)).sub(min(c.r, min(c.g, c.b)));
      c.assign(max(mix(vec3(l), c, float(g.saturation).mul(float(1).add(float(g.vibrance).mul(float(1).sub(smoothstep(0, 0.45, chroma)))))), 0));
      c.mulAssign(mix(vec3(...g.shadowTint), vec3(...g.highlightTint), smoothstep(0.05, 0.8, l)));
      c.assign(pow(clamp(c, 0, 1), vec3(g.gamma)));
      c.assign(mix(c, c.mul(c).mul(c.mul(-2).add(3)), g.contrast));
      c.assign(c.mul(1 - g.lift).add(g.lift));
      // Vignette.
      const d = screenUV.sub(0.5).mul(vec2(1.25, 1));
      c.mulAssign(float(1).sub(smoothstep(0.35, 0.95, d.length()).mul(POST.vignette)));
      // Film grain, re-seeded at 24 Hz (per-frame noise reads as static at high refresh).
      const n = fract(sin(dot(screenUV.mul(vec2(1717.3, 913.7)).add(grainSeed), vec2(12.9898, 78.233))).mul(43758.5453)).sub(0.5);
      c.addAssign(n.mul(POST.grain).mul(float(1).sub(c.mul(0.6))));
      return vec4(c, 1);
    })();
  }

  /** The sun's shadow depth texture when this preset wants god rays and the map exists. */
  private shadowDepth(): THREE.Texture | null {
    if (!this.quality?.godRays || !this.quality.postProcessing || !this.sun.castShadow) return null;
    return (this.sun.shadow.map as unknown as { depthTexture?: THREE.Texture } | null)?.depthTexture ?? null;
  }

  get canvas() {
    return this.renderer.domElement;
  }

  get envMap() {
    return this.env as THREE.Texture;
  }

  get info() {
    return this.renderer.info;
  }

  /** Smoothed GPU ms per frame from timestamp queries (-1 if unsupported). */
  get gpuMs() {
    return this.gpuSmoothed;
  }

  private sampleGpuTime() {
    this.timerFrames++;
    if (this.timerPending || this.timerFrames < TIMER_FRAMES) return;
    const frames = this.timerFrames;
    this.timerFrames = 0;
    this.timerPending = true;
    this.renderer
      .resolveTimestampsAsync(THREE.TimestampQuery.RENDER)
      .then((ms) => {
        if (typeof ms !== "number" || !(ms > 0)) return;
        const per = ms / frames;
        this.gpuSmoothed = this.gpuSmoothed < 0 ? per : this.gpuSmoothed * 0.7 + per * 0.3;
      })
      .catch(() => {})
      .finally(() => (this.timerPending = false));
  }

  get resolutionScale() {
    return this.dyn.scale;
  }

  get pixelRatio() {
    return this.renderer.getPixelRatio();
  }

  get displayRefreshMs() {
    return this.dyn.displayRefreshMs;
  }

  /** The post stack always draws the vignette. */
  get postVignette() {
    return true;
  }

  getDrawingBufferSize(target: THREE.Vector2) {
    return this.renderer.getDrawingBufferSize(target);
  }

  setQuality(q: QualityPreset) {
    this.quality = q;
    if (q.hdri) this.requestHdri();
    this.dyn.reset(q);
    this.basePixelRatio = Math.min(window.devicePixelRatio, q.maxPixelRatio);
    this.renderer.setPixelRatio(this.basePixelRatio * this.dyn.scale);
    this.renderer.shadowMap.enabled = q.shadows;
    this.sun.castShadow = q.shadows;
    // WebGPU's shadow node resizes its own map when mapSize changes; dropping the
    // map (the WebGL idiom) would orphan it and the god-ray pass that samples it.
    this.sun.shadow.mapSize.set(q.shadowMapSize, q.shadowMapSize);
    // Quality toggles are uniforms, so switching presets never rebuilds shaders.
    this.aoMix.value = q.postProcessing && q.ambientOcclusion ? 1 : 0;
    this.bloomMix.value = q.postProcessing && q.bloom ? 1 : 0;
    this.setSize(this.width, this.height);
  }

  setSize(w: number, h: number) {
    if (!w || !h) return;
    this.width = w;
    this.height = h;
    this.renderer.setSize(w, h, false);
    this.resolutionVersion++;
  }

  render(dt = 1 / 60) {
    if (!this.ready || this.disposed) return;
    if (++this.frame % ADAPT_EVERY === 0) {
      adaptScene(this.scene);
      adaptScene(this.viewScene, false);
    }
    sunRadiance.value.copy(this.sun.color).multiplyScalar(this.sun.intensity);
    this.focusU.value = this.focusBlur;
    // Shafts take the sun's hue; their strength rides the sun so night maps stay dark.
    this.shaftColor.value.copy(this.sun.color).multiplyScalar(this.sun.intensity * POST.shaftStrength);
    // The god-ray pass binds the shadow map's texture: rebuild when it appears or is replaced.
    if (this.shadowDepth() !== this.shaftsFor) {
      this.post.outputNode = this.buildPost();
      this.post.needsUpdate = true;
    }
    this.grainSeed.value = (Math.floor((performance.now() / 1000) * 24) % 1000) * 0.618;
    this.renderer.info.reset();
    this.post.render();
    this.sampleGpuTime();
    if (this.dyn.update(dt, this.gpuSmoothed)) {
      this.renderer.setPixelRatio(this.basePixelRatio * this.dyn.scale);
      this.setSize(this.width, this.height);
    }
  }

  dispose() {
    this.disposed = true;
    this.post.dispose();
    this.env?.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}
