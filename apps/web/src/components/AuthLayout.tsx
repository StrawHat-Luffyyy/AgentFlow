import type { ReactNode } from "react";
import { Link } from "react-router";
import { BrandMark } from "../design/index.js";

export const authLinkClass = "rounded-sm font-medium text-foreground underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring";

export const BackToSignIn = () => <Link to="/login" className={authLinkClass}>Back to sign in</Link>;

/** The page around everything someone does before they are signed in. */
export function AuthLayout({ title, description, children, footer }: { title: string; description: ReactNode; children: ReactNode; footer?: ReactNode }) {
  return (
    <main className="relative grid min-h-svh place-items-center bg-background px-6 py-12">
      {/* A soft monochrome floor under the card, echoing the framed preview on the public site. */}
      <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-1/2 bg-[radial-gradient(60%_80%_at_50%_100%,color-mix(in_oklab,var(--foreground)_10%,transparent),transparent)]" />
      <div className="relative flex w-full max-w-[380px] flex-col gap-6">
        <div className="flex items-center justify-center gap-2 text-[17px] font-semibold tracking-[-0.03em]"><BrandMark size={28} /><span className="leading-none"><span className="text-foreground">Agent</span><span className="text-muted-foreground">Flow</span></span></div>
        <section className="flex flex-col gap-6 rounded-2xl border border-border bg-card p-7 shadow-frame" aria-labelledby="auth-title">
          <header className="flex flex-col gap-1.5">
            <h1 id="auth-title" className="type-display text-[28px]">{title}</h1>
            <p className="text-[13px] leading-relaxed text-muted-foreground">{description}</p>
          </header>
          {children}
        </section>
        {footer && <p className="text-center text-xs text-muted-foreground">{footer}</p>}
      </div>
    </main>
  );
}
