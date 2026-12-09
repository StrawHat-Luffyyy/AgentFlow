import { Suspense, lazy, useEffect, useId } from "react";
import { Skeleton } from "../../design/index.js";
import { withoutLeadingTitle } from "../../lib/structured.js";

const ReportMarkdown = lazy(() => import("./ReportMarkdown.js"));

/** The report body, rendered as markdown once the renderer chunk has loaded. */
export function ReportBody({ content, title, onRendered }: { content: string; title?: string; onRendered?: () => void }) {
  return (
    <Suspense fallback={<div className="flex flex-col gap-2" aria-busy="true"><Skeleton width="60%" /><Skeleton /><Skeleton width="80%" /></div>}>
      <ReportMarkdown content={withoutLeadingTitle(content, title)} />
      {onRendered && <Rendered onRendered={onRendered} />}
    </Suspense>
  );
}

/** Mounts only after the lazy renderer resolved, so it marks the report as fully rendered. */
function Rendered({ onRendered }: { onRendered: () => void }) {
  useEffect(() => { onRendered(); }, [onRendered]);
  return null;
}

/** Citation ids as chips that wrap onto as many lines as they need. */
export function ReportSources({ citations }: { citations: readonly string[] }) {
  const titleId = useId();
  if (citations.length === 0) return null;
  return (
    <section className="report-sources flex flex-col gap-2 border-t border-border pt-4" aria-labelledby={titleId}>
      <h4 id={titleId} className="text-xs font-medium text-muted-foreground">Cited sources <span className="font-mono tabular">{citations.length}</span></h4>
      <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
        {citations.map((citation) => (
          <li key={citation} className="min-w-0 max-w-full">
            <code className="inline-block max-w-full break-all rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] text-subtle-foreground">{citation}</code>
          </li>
        ))}
      </ul>
    </section>
  );
}
