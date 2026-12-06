import { Button, cn } from "@agentflow/ui";
import { Link, useLocation } from "react-router";
import { container, lede } from "../lib/ui.js";

export function NotFound() {
  const { pathname } = useLocation();
  return (
    <article className={cn(container, "flex flex-col gap-5 py-28")} aria-labelledby="nf-title">
      <h1 id="nf-title" className="text-display text-[44px] md:text-[56px]">
        Return to sender
      </h1>
      <p className={lede}>
        Nothing is registered at <code className="font-mono text-[14px] text-foreground">{pathname}</code>. Check the address, or start
        from the run.
      </p>
      <div className="flex flex-wrap gap-3">
        <Button asChild className="h-9 rounded-lg px-4 shadow-none">
          <Link to="/">Back to the run</Link>
        </Button>
        <Button asChild variant="outline" className="h-9 rounded-lg px-4 shadow-none">
          <Link to="/evidence">Read the evidence</Link>
        </Button>
      </div>
    </article>
  );
}
