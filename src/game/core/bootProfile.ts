/**
 * Match-start timing. Each step becomes a `performance.measure` ("boot:map",
 * "boot:pipeline", …) that shows in the DevTools Performance panel; with
 * `?profile` in the URL the totals are also printed as a console table.
 */
export function bootProfiler(scope = "boot") {
  const perf = typeof performance !== "undefined" ? performance : null;
  const rows: { step: string; ms: number }[] = [];
  let last = perf?.now() ?? 0;
  return {
    step(name: string) {
      if (!perf) return;
      const now = perf.now();
      rows.push({ step: name, ms: Math.round((now - last) * 10) / 10 });
      try {
        perf.measure(`${scope}:${name}`, { start: last, end: now });
      } catch {
        // measure() options need a modern browser; the table still works.
      }
      last = now;
    },
    done() {
      if (typeof window === "undefined" || !new URLSearchParams(window.location.search).has("profile")) return;
      const total = rows.reduce((s, r) => s + r.ms, 0);
      console.info(`[${scope}] ${total.toFixed(0)} ms`);
      console.table(rows);
    },
  };
}
