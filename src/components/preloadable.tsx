"use client";

import dynamic from "next/dynamic";
import { useState, type ComponentType } from "react";

/**
 * A client-only lazy component that can be warmed ahead of time.
 *
 * `next/dynamic` (React.lazy) always suspends on its first render, even when
 * the chunk is already in memory, and React holds a revealed Suspense
 * boundary back for ~300 ms. Calling `preload()` first (idle time, hover,
 * match start) keeps the resolved component here so it then renders on the
 * very first frame; before that it falls back to the regular dynamic import.
 * Which of the two a mounted instance uses is fixed at mount, so a load that
 * finishes mid-flight never remounts it.
 */
export function preloadable<P extends object>(load: () => Promise<ComponentType<P>>) {
  let ready: ComponentType<P> | null = null;
  let pending: Promise<ComponentType<P>> | null = null;
  const preload = () => {
    pending ??= load().then(
      (c) => (ready = c),
      (e: unknown) => {
        pending = null; // offline / failed chunk: let a later call retry
        throw e;
      },
    );
    return pending;
  };
  const Lazy = dynamic(preload, { ssr: false });
  function Preloadable(props: P) {
    const [Component] = useState<ComponentType<P>>(() => ready ?? Lazy);
    return <Component {...props} />;
  }
  return Object.assign(Preloadable, { preload: () => void preload().catch(() => {}) });
}

/** Runs `job` when the browser is idle (or after `fallbackMs` without requestIdleCallback). */
export function whenIdle(job: () => void, timeout = 4000, fallbackMs = 1500) {
  if (typeof window === "undefined") return () => {};
  if (typeof window.requestIdleCallback === "function") {
    const id = window.requestIdleCallback(job, { timeout });
    return () => window.cancelIdleCallback(id);
  }
  const id = window.setTimeout(job, fallbackMs);
  return () => window.clearTimeout(id);
}
