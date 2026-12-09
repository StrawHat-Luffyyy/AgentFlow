import { ArrowLeft, Printer } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { api, type RunDetail } from "../api.js";
import { ReportBody, ReportSources } from "../components/report/ReportView.js";
import { Button, buttonClass } from "../design/index.js";
import { formatAbsolute } from "../lib/format.js";
import { errorMessage } from "../lib/session.js";
import { extractReport } from "../new-run.js";

/**
 * Print-only report (/runs/:id/report): no app chrome, black on white. The API's PDF renderer
 * waits for [data-report-ready]; with ?print=1 the page opens the browser's print dialog itself.
 */
export function ReportPrintPage() {
  const { id = "" } = useParams();
  const [params] = useSearchParams();
  const [run, setRun] = useState<RunDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let active = true;
    api.getRun(id).then((value) => { if (active) setRun(value); }).catch((cause) => { if (active) setError(errorMessage(cause)); });
    return () => { active = false; };
  }, [id]);

  const report = run ? extractReport(run.steps) : null;
  const onRendered = useCallback(() => setReady(true), []);
  const autoPrint = params.get("print") === "1";

  useEffect(() => {
    if (!report) return;
    const previous = document.title;
    document.title = `agentflow-report-${id}`;
    return () => { document.title = previous; };
  }, [report, id]);

  useEffect(() => {
    if (!ready || !autoPrint) return;
    // Fonts must be loaded before printing, or the dialog snapshots fallback faces.
    void document.fonts.ready.then(() => window.print());
  }, [ready, autoPrint]);

  return (
    <main className="report-print min-h-svh">
      <div className="mx-auto flex max-w-[78ch] flex-col gap-6 px-6 py-10 print:max-w-none print:p-0" data-report-ready={ready || undefined}>
        <nav className="flex items-center justify-between gap-3 print:hidden">
          <Link to={`/runs/${id}`} className={buttonClass("ghost", "sm")}><ArrowLeft aria-hidden="true" />Back to run</Link>
          <Button size="sm" icon={<Printer size={14} />} disabled={!ready} onClick={() => window.print()}>Print / Save as PDF</Button>
        </nav>
        {error && <p role="alert" className="text-[13px]">{error}</p>}
        {run && !report && <p className="text-[13px]">This run has no report.</p>}
        {run && report && (
          <article className="flex flex-col gap-6">
            <header className="flex flex-col gap-1.5 border-b border-border pb-4">
              <p className="m-0 text-xs text-muted-foreground">AgentFlow report</p>
              <h1 className="type-display m-0 text-[28px]">{report.title}</h1>
              <dl className="m-0 flex flex-wrap gap-x-6 gap-y-1 text-xs text-muted-foreground">
                <div className="flex gap-1.5"><dt>Run</dt><dd className="m-0 font-mono text-foreground">{run.id}</dd></div>
                <div className="flex gap-1.5"><dt>Completed</dt><dd className="m-0 text-foreground">{formatAbsolute(run.finishedAt)}</dd></div>
                {run.workflowName && <div className="flex gap-1.5"><dt>Workflow</dt><dd className="m-0 text-foreground">{run.workflowName}</dd></div>}
              </dl>
            </header>
            <ReportBody content={report.content} title={report.title} onRendered={onRendered} />
            <ReportSources citations={report.citations} />
          </article>
        )}
      </div>
    </main>
  );
}
