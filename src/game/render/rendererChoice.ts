import type { RenderBackend } from "./Pipeline";

const KEY = "ih-renderer";

/**
 * Which renderer the player asked for. `?renderer=webgpu` (or `webgl`) in the
 * URL sets it and remembers it; WebGL stays the default while WebGPU is a spike.
 */
export function preferredBackend(): RenderBackend {
  if (typeof window === "undefined") return "webgl";
  try {
    const q = new URLSearchParams(window.location.search).get("renderer");
    if (q === "webgpu" || q === "webgl") window.localStorage.setItem(KEY, q);
    return window.localStorage.getItem(KEY) === "webgpu" ? "webgpu" : "webgl";
  } catch {
    return "webgl";
  }
}

export type WebGpuModule = typeof import("./webgpu/WebGpuPipeline");

/**
 * Loads the WebGPU pipeline when it was asked for and this browser has a
 * usable adapter; otherwise null (the engine falls back to WebGL). Kept out of
 * the engine chunk so WebGL players never download three/webgpu.
 */
export async function loadWebGpuPipeline(): Promise<WebGpuModule | null> {
  if (preferredBackend() !== "webgpu") return null;
  const gpu = (navigator as Navigator & { gpu?: { requestAdapter(o?: object): Promise<unknown> } }).gpu;
  if (!gpu) return null;
  try {
    if (!(await gpu.requestAdapter({ powerPreference: "high-performance" }))) return null;
    return await import("./webgpu/WebGpuPipeline");
  } catch (e) {
    console.warn("[webgpu] unavailable, using WebGL", e);
    return null;
  }
}
