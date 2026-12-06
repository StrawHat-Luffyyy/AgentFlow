import { Button, cn } from "@agentflow/ui";
import { ArrowRight, Github } from "lucide-react";
import { Link, NavLink } from "react-router";
import { REPOSITORY_URL } from "../lib/format.js";
import { container } from "../lib/ui.js";
import { BrandMark } from "./Wordmark.js";

const navLink = ({ isActive }: { isActive: boolean }) =>
  cn("rounded-md px-2 py-1.5 text-[13px] sm:px-3 transition-colors hover:text-foreground", isActive ? "text-foreground" : "text-muted-foreground");

export function SiteBar() {
  return (
    <header className="sticky top-0 z-40 border-b border-transparent bg-background/90 backdrop-blur-md">
      <a className="sr-only z-50 rounded-md bg-foreground px-3 py-2 text-background focus:not-sr-only focus:fixed focus:left-3 focus:top-3" href="#main">
        Skip to content
      </a>
      <div className={cn(container, "flex h-16 items-center justify-between gap-2 md:grid md:grid-cols-[1fr_auto_1fr] md:gap-4")}>
        <Link to="/" className="flex w-fit items-center gap-2 rounded-md text-[17px] font-semibold tracking-tight" aria-label="AgentFlow, home">
          <BrandMark size={26} />
          <span className="hidden min-[400px]:inline">AgentFlow</span>
        </Link>
        <nav aria-label="Site" className="flex items-center gap-1">
          <NavLink to="/evidence" className={navLink}>Evidence</NavLink>
          <NavLink to="/docs" className={navLink}>Docs</NavLink>
        </nav>
        <div className="flex items-center justify-end gap-2">
          <a
            href={REPOSITORY_URL}
            rel="noreferrer"
            className="hidden h-8 items-center gap-1.5 rounded-full border border-border px-3 text-[13px] text-foreground transition-colors hover:bg-accent sm:inline-flex"
          >
            <Github className="size-3.5" aria-hidden="true" />
            GitHub
          </a>
          <Button asChild size="sm" className="h-8 rounded-lg px-3 text-[13px] shadow-none">
            <Link to="/docs#run-locally">
              <span className="hidden sm:inline">Run it locally</span>
              <span className="sm:hidden">Run</span>
              <ArrowRight aria-hidden="true" />
            </Link>
          </Button>
        </div>
      </div>
    </header>
  );
}
