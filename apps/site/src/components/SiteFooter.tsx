import { Wordmark, cn } from "@agentflow/ui";
import { Link } from "react-router";
import { REPOSITORY_URL } from "../lib/format.js";
import { container } from "../lib/ui.js";

const footLink = "text-[13px] text-muted-foreground transition-colors hover:text-foreground";

export function SiteFooter() {
  return (
    <footer className="mt-auto border-t border-border">
      <div className={cn(container, "flex flex-col gap-6 py-10 md:flex-row md:items-start md:justify-between")}>
        <div className="flex max-w-xl flex-col gap-3">
          <Wordmark size={20} className="text-sm" />
          <p className="type-meta max-w-xl leading-relaxed">
            Every figure on this site is read from <code className="font-mono text-[12px] text-foreground">evaluation-results/</code> when the
            site is built. Measured campaigns and the seeded simulator are labelled apart.
          </p>
        </div>
        <nav aria-label="Footer" className="flex gap-6">
          <Link className={footLink} to="/evidence">Evidence</Link>
          <Link className={footLink} to="/docs">Docs</Link>
          <a className={footLink} href={REPOSITORY_URL} rel="noreferrer">GitHub</a>
        </nav>
      </div>
    </footer>
  );
}
