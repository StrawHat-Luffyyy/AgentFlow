import { shaderMaterial } from "@react-three/drei";
import { Canvas, extend, useThree, type ThreeElement } from "@react-three/fiber";
import { useEffect, useRef, useState } from "react";
import { Color, type ShaderMaterial } from "three";

/*
 * Hero backdrop: slow monochrome ink drifting in the floor under the framed preview.
 * Lazy-loaded (its own chunk), aria-hidden, never mounted under prefers-reduced-motion or without WebGL
 * (see useHeroBackdrop). It sits on top of the static CSS gradient and only adds a faint moving texture
 * inside the same radial floor, so the fallback and this layer look the same at rest.
 */

const InkMaterial = shaderMaterial(
  { uTime: 0, uAspect: 1, uInk: new Color("#0a0a0a"), uPaper: new Color("#ffffff") },
  /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = vec4(position.xy, 0.0, 1.0);
    }
  `,
  /* glsl */ `
    uniform float uTime;
    uniform float uAspect;
    uniform vec3 uInk;
    uniform vec3 uPaper;
    varying vec2 vUv;

    float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
    float noise(vec2 p) {
      vec2 i = floor(p);
      vec2 f = fract(p);
      vec2 u = f * f * (3.0 - 2.0 * f);
      return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
    }
    float fbm(vec2 p) {
      float value = 0.0;
      float amplitude = 0.5;
      for (int i = 0; i < 5; i++) {
        value += amplitude * noise(p);
        p = p * 2.03 + vec2(1.7, 9.2);
        amplitude *= 0.5;
      }
      return value;
    }

    void main() {
      vec2 p = vec2((vUv.x - 0.5) * uAspect, vUv.y);
      // The same radial floor as the static gradient: darkest at bottom centre.
      float floorMask = 1.0 - smoothstep(0.0, 0.85, length(vec2(p.x / 1.25, vUv.y * 1.05)));
      float t = uTime * 0.035;
      vec2 q = vec2(fbm(p * 1.6 + vec2(t, -t * 0.6)), fbm(p * 1.6 + vec2(-t * 0.8, t) + 4.1));
      float ink = fbm(p * 2.2 + q * 1.4 + vec2(0.0, -t));
      // Swirls lighten and darken around the gradient; strength follows the floor so the edges stay paper-white.
      float swing = (ink - 0.5) * 2.0;
      vec3 colour = swing > 0.0 ? uInk : uPaper;
      float alpha = clamp(abs(swing) * 0.24 * floorMask, 0.0, 0.28);
      gl_FragColor = vec4(colour, alpha);
    }
  `,
);

extend({ InkMaterial });

declare module "@react-three/fiber" {
  interface ThreeElements {
    inkMaterial: ThreeElement<typeof InkMaterial>;
  }
}

/** Reads the theme's ink and paper, so the shader stays monochrome with whatever the tokens say. */
function themeColour(variable: string, fallback: string): Color {
  const value = getComputedStyle(document.documentElement).getPropertyValue(variable).trim();
  try {
    return new Color(value || fallback);
  } catch {
    return new Color(fallback);
  }
}

function InkPlane({ running }: { running: boolean }) {
  const material = useRef<ShaderMaterial>(null);
  const { size, invalidate } = useThree();

  useEffect(() => {
    const uniforms = material.current?.uniforms;
    if (!uniforms) return;
    uniforms.uInk!.value = themeColour("--foreground", "#0a0a0a");
    uniforms.uPaper!.value = themeColour("--background", "#ffffff");
    invalidate();
  }, [invalidate]);

  useEffect(() => {
    const uniforms = material.current?.uniforms;
    if (uniforms) uniforms.uAspect!.value = size.width / Math.max(1, size.height);
    invalidate();
  }, [size, invalidate]);

  // frameloop="demand": we ask for ~24 frames a second while visible, and none when off-screen or hidden.
  useEffect(() => {
    if (!running) return;
    const started = performance.now() - (material.current?.uniforms.uTime!.value ?? 0) * 1000;
    const timer = window.setInterval(() => {
      const uniforms = material.current?.uniforms;
      if (uniforms) uniforms.uTime!.value = (performance.now() - started) / 1000;
      invalidate();
    }, 1000 / 24);
    return () => window.clearInterval(timer);
  }, [running, invalidate]);

  return (
    <mesh frustumCulled={false}>
      <planeGeometry args={[2, 2]} />
      <inkMaterial ref={material} transparent depthWrite={false} />
    </mesh>
  );
}

export default function HeroBackdrop() {
  const host = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(true);
  const [pageVisible, setPageVisible] = useState(() => document.visibilityState === "visible");

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry?.isIntersecting ?? false));
    observer.observe(element);
    const onVisibility = () => setPageVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  return (
    <div
      ref={host}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 animate-in fade-in-0 duration-[1600ms] ease-out"
    >
      <Canvas
        frameloop="demand"
        dpr={[1, 1.5]}
        gl={{ antialias: false, alpha: true, powerPreference: "low-power" }}
        style={{ pointerEvents: "none" }}
        tabIndex={-1}
      >
        <InkPlane running={visible && pageVisible} />
      </Canvas>
    </div>
  );
}
