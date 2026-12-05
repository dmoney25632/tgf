import type * as THREE from "three";
import type { QualityPreset } from "../config";

/** Which GPU API draws the match. */
export type RenderBackend = "webgl" | "webgpu";

/** The render stats the F3 overlay reads (both renderers' `info` fit it). */
export interface PipelineInfo {
  render: { calls: number; triangles: number; points: number; lines: number };
  memory: { geometries: number; textures: number };
  programs?: unknown[] | null;
}

/**
 * What the engine needs from a renderer + post stack. RenderPipeline (WebGL2)
 * and WebGpuPipeline (WebGPU, TSL post) both implement it, so the engine never
 * touches a backend-specific renderer.
 */
export interface Pipeline {
  readonly backend: RenderBackend;
  readonly canvas: HTMLCanvasElement;
  readonly envMap: THREE.Texture;
  readonly info: PipelineInfo;
  /** Smoothed GPU ms per frame (-1 when unknown). */
  readonly gpuMs: number;
  readonly resolutionScale: number;
  readonly pixelRatio: number;
  readonly displayRefreshMs: number;
  /** Bumps whenever the drawing-buffer size changes. */
  readonly resolutionVersion: number;
  /** Whether the post stack draws the vignette (else the HUD's CSS one is used). */
  readonly postVignette: boolean;
  /** 0..1 aim-down-sights depth of field, set per frame. */
  focusBlur: number;
  getDrawingBufferSize(target: THREE.Vector2): THREE.Vector2;
  setQuality(q: QualityPreset): void;
  setSize(w: number, h: number): void;
  render(dt: number): void;
  dispose(): void;
}
