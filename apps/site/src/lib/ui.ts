// Shared layout classes for the site. Colours and type come from @agentflow/ui's theme.

/** The one content width, like the reference's centred frame. */
export const container = "mx-auto w-full max-w-[1120px] px-5 md:px-8";

/** Section rhythm: generous whitespace, a hairline between sections. */
export const section = "border-t border-border py-20 md:py-24";

export const sectionTitle = "type-display max-w-3xl text-balance text-[34px] md:text-[46px]";
export const lede = "type-body max-w-2xl text-muted-foreground";
export const foot = "type-meta max-w-3xl";

/** Prose cards carry no figures, so they get a tint instead of a border; bordered frames are reserved for evidence. */
export const proseCard = "rounded-xl bg-muted/50 p-5";

/** Inline links inside running text. */
export const textLink = "font-medium text-foreground underline decoration-border-strong underline-offset-4 transition-colors hover:decoration-foreground";
