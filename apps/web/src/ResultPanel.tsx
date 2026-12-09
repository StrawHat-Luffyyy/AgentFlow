import { Dialog as UiDialog, DialogContent, DialogDescription, DialogTitle } from "@agentflow/ui";
import { Check, Copy, Download, Maximize2 } from "lucide-react";
import { useState } from "react";
import { api, type RunDetail, type ServerUsageSummary, type UsageRecord } from "./api.js";
import { ReportBody, ReportSources } from "./components/report/ReportView.js";
import { Button, Card, CodeBlock, useToast } from "./design/index.js";
import { errorMessage } from "./lib/session.js";
import { extractReport, reuseDetail, summarizeUsage, usageDetail } from "./new-run.js";

const label = "text-xs text-muted-foreground";

/** Path of the print-only report page (also what the server renders to PDF). */
export const reportPrintPath = (runId: string) => `/runs/${runId}/report`;

/**
 * Downloads the server-rendered PDF. Without a server renderer (503) it opens the print route,
 * which calls window.print() so the browser's "Save as PDF" produces the same layout.
 */
export async function downloadReportPdf(runId: string): Promise<"downloaded" | "printed"> {
  const pdf = await api.getReportPdf(runId);
  if (!pdf) {
    window.open(`${reportPrintPath(runId)}?print=1`, "_blank", "noopener");
    return "printed";
  }
  const url = URL.createObjectURL(pdf);
  const link = document.createElement("a");
  link.href = url;
  link.download = `agentflow-report-${runId}.pdf`;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return "downloaded";
}

/** Report and final output of a succeeded run; token lines come only from persisted usage records. */
export function ResultPanel({ run, usage, usageSummary }: {
  run: RunDetail;
  usage: UsageRecord[];
  usageSummary?: ServerUsageSummary | null;
}) {
  const toast = useToast();
  const [expanded, setExpanded] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [copied, setCopied] = useState(false);
  if (run.publicStatus !== "SUCCEEDED") return null;
  const report = extractReport(run.steps);
  const finalStep = run.steps.at(-1);
  const totals = summarizeUsage(usage);

  async function download() {
    setDownloading(true);
    try {
      const outcome = await downloadReportPdf(run.id);
      toast.show(outcome === "downloaded"
        ? { tone: "success", title: "PDF downloaded" }
        : { tone: "info", title: "Opened the print view", description: "Server PDF rendering is unavailable; use Save as PDF in the print dialog." });
    } catch (cause) {
      toast.show({ tone: "danger", title: "PDF export failed", description: errorMessage(cause) });
    } finally {
      setDownloading(false);
    }
  }

  async function copyMarkdown() {
    if (!report) return;
    await navigator.clipboard?.writeText(report.content);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1_500);
  }

  const actions = report && (
    <>
      <Button size="sm" variant="ghost" icon={copied ? <Check size={14} /> : <Copy size={14} />} onClick={() => void copyMarkdown()}>
        {copied ? "Copied" : "Copy markdown"}
      </Button>
      <Button size="sm" icon={<Download size={14} />} loading={downloading} onClick={() => void download()}>Download PDF</Button>
    </>
  );

  return (
    <Card title="Result" meta="Committed output of the succeeded run" actions={actions || undefined}>
      <div className="flex flex-col gap-5">
        {report && (
          <article className="flex flex-col gap-4" aria-label="Report">
            <div className="flex items-start justify-between gap-3">
              <h3 className="type-h3 min-w-0 text-lg">{report.title}</h3>
              <Button size="sm" variant="ghost" icon={<Maximize2 size={14} />} onClick={() => setExpanded(true)}>Expand</Button>
            </div>
            <div className="max-w-[72ch]">
              <ReportBody content={report.content} title={report.title} />
            </div>
            <ReportSources citations={report.citations} />
          </article>
        )}
        {finalStep && (
          <details className="group flex flex-col gap-2">
            <summary className={`${label} cursor-pointer select-none rounded outline-none focus-visible:ring-2 focus-visible:ring-ring`}>
              Final output · <code className="font-mono">{finalStep.nodeKey}</code>
            </summary>
            <div className="mt-2"><CodeBlock value={finalStep.acceptedOutput} empty="No output committed." maxHeight={280} /></div>
          </details>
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

      {report && (
        <UiDialog open={expanded} onOpenChange={setExpanded}>
          <DialogContent className="flex h-[calc(100svh-2rem)] w-[calc(100vw-2rem)] max-w-none flex-col gap-0 overflow-hidden rounded-xl p-0 sm:max-w-none">
            <header className="flex items-center justify-between gap-3 border-b border-border px-6 py-3 pr-14">
              <div className="flex min-w-0 flex-col">
                <DialogTitle className="truncate text-base font-medium tracking-tight">{report.title}</DialogTitle>
                <DialogDescription className="text-xs">Reading view · run <code className="font-mono">{run.id}</code></DialogDescription>
              </div>
              <div className="flex shrink-0 items-center gap-2">{actions}</div>
            </header>
            <div className="min-h-0 flex-1 overflow-y-auto">
              <div className="mx-auto flex max-w-[72ch] flex-col gap-6 px-6 py-8">
                <ReportBody content={report.content} title={report.title} />
                <ReportSources citations={report.citations} />
              </div>
            </div>
          </DialogContent>
        </UiDialog>
      )}
    </Card>
  );
}
