// Shared layout classes for the site. Colours and type come from @agentflow/ui's theme.

/** The one content width, like the reference's centred frame. */
export const container = "mx-auto w-full max-w-[1120px] px-5 md:px-8";

/** Section rhythm: generous whitespace, a hairline between sections. */
export const section = "border-t border-border py-20 md:py-24";

export const sectionTitle = "text-display max-w-3xl text-[28px] text-balance md:text-[36px]";
export const lede = "max-w-2xl text-[15px] leading-relaxed text-muted-foreground";
export const foot = "max-w-3xl text-[13px] leading-relaxed text-muted-foreground";

/** Prose cards carry no figures, so they get a tint instead of a border; bordered frames are reserved for evidence. */
export const proseCard = "rounded-xl bg-muted/50 p-5";

/** Inline links inside running text. */
export const textLink = "font-medium text-foreground underline decoration-border-strong underline-offset-4 transition-colors hover:decoration-foreground";
