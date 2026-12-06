import { useId, type ComponentProps } from "react";
import { cn } from "../lib/utils.js";

/*
 * The AgentFlow mark: an ink square with two committed steps (solid bars) and the step in flight (dashed outline),
 * staggered like a run advancing. The bars are cut out of the square with a mask, so they show whatever is behind
 * the mark: white-on-black in light mode, black-on-white in dark mode. Colour comes from currentColor.
 */
export function AgentFlowMark({ size = 24, className, ...rest }: Omit<ComponentProps<"svg">, "children"> & { size?: number }) {
  const mask = `af-mark-${useId().replace(/:/g, "")}`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      focusable="false"
      className={cn("shrink-0", className)}
      {...rest}
    >
      <mask id={mask} maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
        <rect width="24" height="24" rx="6" fill="white" />
        <rect x="5" y="6" width="9" height="3" rx="1.5" fill="black" />
        <rect x="8" y="10.5" width="9" height="3" rx="1.5" fill="black" />
        <rect x="11" y="15.3" width="8" height="2.4" rx="1.2" stroke="black" strokeWidth="1" pathLength={24} strokeDasharray="2.4 1.6" strokeLinecap="round" />
      </mask>
      <rect width="24" height="24" rx="6" fill="currentColor" mask={`url(#${mask})`} />
    </svg>
  );
}

/** Mark plus "AgentFlow": "Agent" in ink, "Flow" in the tertiary gray. The sans token at 600, tight tracking. */
export function Wordmark({ size = 24, className, ...rest }: ComponentProps<"span"> & { size?: number }) {
  return (
    <span className={cn("inline-flex items-center gap-2 font-semibold tracking-[-0.03em]", className)} {...rest}>
      <AgentFlowMark size={size} className="text-foreground" />
      <span className="leading-none">
        <span className="text-foreground">Agent</span>
        <span className="text-muted-foreground">Flow</span>
      </span>
    </span>
  );
}
