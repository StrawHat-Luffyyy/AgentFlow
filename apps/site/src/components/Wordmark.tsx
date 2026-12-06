/** AgentFlow mark: stacked layers in an ink square, matching the console's brand mark. */
export function BrandMark({ size = 24 }: { size?: number }) {
  return (
    <span className="inline-grid flex-none place-items-center rounded-[6px] bg-foreground text-background" style={{ width: size, height: size }} aria-hidden="true">
      <svg width={size * 0.62} height={size * 0.62} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 2 2 7l10 5 10-5-10-5Z" />
        <path d="m2 17 10 5 10-5" />
        <path d="m2 12 10 5 10-5" />
      </svg>
    </span>
  );
}
