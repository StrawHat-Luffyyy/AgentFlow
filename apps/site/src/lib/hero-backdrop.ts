import { useEffect, useState } from "react";

function webGlAvailable(): boolean {
  try {
    const canvas = document.createElement("canvas");
    return Boolean(canvas.getContext("webgl2") ?? canvas.getContext("webgl"));
  } catch {
    return false;
  }
}

/**
 * Whether to mount the WebGL hero backdrop: only with motion allowed, WebGL present, and after the browser is idle,
 * so three.js never competes with first paint. Reacts if the user turns reduced motion on later.
 */
export function useHeroBackdrop(): boolean {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    let idle: number | undefined;
    let timer: number | undefined;
    const canIdle = typeof window.requestIdleCallback === "function";
    const decide = () => {
      if (reduce.matches || !webGlAvailable()) {
        setEnabled(false);
        return;
      }
      const start = () => setEnabled(true);
      if (canIdle) idle = window.requestIdleCallback(start, { timeout: 2_000 });
      else timer = globalThis.setTimeout(start, 600) as unknown as number;
    };
    decide();
    reduce.addEventListener("change", decide);
    return () => {
      reduce.removeEventListener("change", decide);
      if (idle !== undefined) window.cancelIdleCallback(idle);
      if (timer !== undefined) globalThis.clearTimeout(timer);
    };
  }, []);
  return enabled;
}
