import { FileText } from "lucide-react";
import type { RunDetail, ServerUsageSummary, UsageRecord } from "./api.js";
import { Card, CodeBlock } from "./design/index.js";

const label = "text-xs text-muted-foreground";
import { extractReport, reuseDetail, summarizeUsage, usageDetail } from "./new-run.js";

/** Report and final output of a succeeded run; token lines come only from persisted usage records. */
export function ResultPanel({ run, usage, usageSummary }: {
  run: RunDetail;
  usage: UsageRecord[];
  usageSummary?: ServerUsageSummary | null;
}) {
  if (run.publicStatus !== "SUCCEEDED") return null;
  const report = extractReport(run.steps);
  const finalStep = run.steps.at(-1);
  const totals = summarizeUsage(usage);
  return (
    <Card title="Result" meta="Committed output of the succeeded run" actions={<FileText size={16} aria-hidden="true" />} >
      <div className="flex flex-col gap-5">
      {report && (
        <article className="flex flex-col gap-2" aria-label="Report">
          <h3 className="text-sm font-medium">{report.title}</h3>
          <pre className="m-0 max-h-[360px] overflow-auto whitespace-pre-wrap rounded-xl border border-border bg-muted/40 p-4 font-sans text-[13px] leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-ring" tabIndex={0}>{report.content}</pre>
          {report.citations.length > 0 && (
            <div className="flex flex-wrap items-baseline gap-2">
              <span className={label}>Citations</span>
              <ul className="m-0 flex list-none flex-wrap gap-1 p-0">{report.citations.map((citation) => <li key={citation}><code className="rounded-md border border-border px-1.5 py-0.5 font-mono text-[11px]">{citation}</code></li>)}</ul>
            </div>
          )}
        </article>
      )}
      {finalStep && (
        <div className="flex flex-col gap-2">
          <span className={label}>Final output · <code className="font-mono">{finalStep.nodeKey}</code></span>
          <CodeBlock value={finalStep.acceptedOutput} empty="No output committed." maxHeight={280} />
        </div>
      )}
      <footer className="flex flex-col gap-0.5 border-t border-border pt-3 text-xs text-muted-foreground">
        <strong className="font-medium text-foreground">{usageDetail(totals)}</strong>
        {totals?.groups.map((group) => (
          <span key={group.label}>
            {group.label}: {group.input.toLocaleString()} in · {group.output.toLocaleString()} out
            {group.unreported > 0 ? ` + ${group.unreported} unreported` : ""} ({group.provenances.join(", ")})
          </span>
        ))}
        {reuseDetail(usageSummary).map((line) => <span key={line}>{line}</span>)}
      </footer>
      </div>
    </Card>
  );
}
