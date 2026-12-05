import type { QualityPreset } from "../config";
const REFRESH_RATES = [60, 75, 90, 100, 120, 144, 165, 240];

/** Nearest common refresh interval (ms) at or above the measured frame interval. */
export function snapRefreshMs(avgMs: number) {
  const hz = 1000 / avgMs;
  let best = 60;
  for (const r of REFRESH_RATES) if (r <= hz * 1.04) best = r;
  return 1000 / best;
}

/** Highest frame rate dynamic resolution will trade pixels for. */
const MAX_CHASE_HZ = 144;

/**
 * Frame budget and resolution floor for dynamic resolution. The preset's
 * targetFrameMs (60 fps) is the hard budget: to hold it the scale may fall to
 * minResolutionScale. On faster displays the budget tightens to the refresh
 * interval (up to 144 Hz), but only gentle drops (to 80 % of the preset scale)
 * are spent chasing it, so a 120/144 Hz screen gets smoother motion without
 * turning blurry. Pure function (unit-tested).
 */
export function dynamicResolutionBudget(q: Pick<QualityPreset, "targetFrameMs" | "minResolutionScale" | "resolutionScale">, refreshMs: number, avgMs: number) {
  const hard = q.targetFrameMs;
  const soft = Math.max(refreshMs, 1000 / MAX_CHASE_HZ);
  if (soft >= hard * 0.93 || avgMs > hard * 1.1) return { target: hard, floor: q.minResolutionScale };
  return { target: soft, floor: Math.max(q.minResolutionScale, Math.round(q.resolutionScale * 0.8 * 20) / 20) };
}

/**
 * Steps the render scale down when real frames run over budget and back up
 * cautiously. The frame interval is the ground truth (a GPU timer can read
 * high when other GPU work shares the GPU, so it never forces a drop); the
 * timer only vetoes drops when the GPU clearly isn't the bottleneck and
 * shortens the wait before probing upward. Failed probes back off longer.
 * Shared by the WebGL and WebGPU pipelines.
 */
export class DynamicResolutionController {
  /** Current render scale (1 = preset resolution × 1). */
  scale = 1;
  private q: QualityPreset | null = null;
  private windowTime = 0;
  private windowSum = 0;
  private windowFrames = 0;
  private settle = 3;
  private upHold = 0;
  private upFails = 0;
  private lastUpAt = -1;
  private clock = 0;
  /** Starts at 60 Hz; learnt from frame pacing. */
  private refreshMs = 1000 / 60;

  /** New preset: back to its scale, forget backoff. */
  reset(q: QualityPreset) {
    this.q = q;
    this.scale = q.resolutionScale;
    this.settle = 3;
    this.upFails = 0;
    this.upHold = 0;
  }

  /** Learned display refresh interval (ms). */
  get displayRefreshMs() {
    return this.refreshMs;
  }

  /** Feeds one frame; returns true when the scale changed (resize needed). */
  update(dt: number, gpuMs: number): boolean {
    const q = this.q;
    if (!q || q.minResolutionScale >= q.resolutionScale) return false;
    this.clock += dt;
    if (this.settle > 0) {
      this.settle -= dt;
      return false;
    }
    const ms = dt * 1000;
    if (ms > 100) return false; // hitch (compile, tab switch): ignore
    this.windowSum += ms;
    this.windowFrames++;
    this.windowTime += dt;
    if (this.upHold > 0) this.upHold -= dt;
    if (this.windowTime < 0.5) return false;
    const avg = this.windowSum / this.windowFrames;
    this.windowSum = this.windowFrames = this.windowTime = 0;
    this.learnRefresh(avg);
    const gpu = gpuMs;
    const { target, floor } = dynamicResolutionBudget(q, this.refreshMs, avg);
    let next = this.scale;
    if (avg > target * 1.1 && this.scale > floor + 0.01) {
      if (gpu > 0 && gpu < target * 0.55) return false; // CPU-bound: fewer pixels won't help
      // Pixel cost ~ scale²: aim straight for the budget, at most one big step.
      next = Math.max(floor, this.scale * Math.max(0.85, Math.sqrt(target / avg)));
      if (this.clock - this.lastUpAt < 2.5) {
        this.upFails++;
        this.upHold = Math.min(60, 4 * 2 ** this.upFails);
      }
    } else if (this.upHold <= 0 && this.scale < q.resolutionScale && avg < (this.scale < floor - 0.01 ? q.targetFrameMs * 0.85 : target * 1.03)) {
      // Below the high-refresh floor only the 60 fps budget matters: climb back to it.
      next = Math.min(q.resolutionScale, this.scale + 0.05);
      this.lastUpAt = this.clock;
      this.upHold = gpu > 0 && gpu < target * 0.7 ? 1 : 3;
    }
    next = Math.round(next * 20) / 20;
    if (Math.abs(next - this.scale) < 0.01) return false;
    this.scale = next;
    this.settle = 0.3;
    return true;
  }

  /**
   * Learns the display's refresh rate from frame pacing: the fastest 0.5 s
   * average seen (frames can't come faster than vsync), snapped to a common
   * rate. Starts at 60 Hz, so a 120/144 Hz screen is found the first time the
   * game runs at full speed.
   */
  private learnRefresh(avgMs: number) {
    if (avgMs <= 0 || avgMs > this.refreshMs * 0.94) return;
    this.refreshMs = snapRefreshMs(avgMs);
  }
}
