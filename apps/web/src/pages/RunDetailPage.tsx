import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, cn } from "@agentflow/ui";
import { History as HistoryIcon, Maximize2, Minimize2, Pause, Play, RotateCcw, ShieldCheck, Square, Wrench } from "lucide-react";
import { useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import {
  ApiError, api, type Approval, type Attempt, type HistoryEvent, type RunDetail, type ServerUsageSummary,
  type Step, type StepUsageSummary, type ToolExecution, type UsageRecord,
} from "../api.js";
import {
  Badge, Button, Card, CodeBlock, Dialog, EmptyState, ErrorState, IconButton, IdChip, InlineAlert, KeyValue,
  Skeleton, StatusPill, TabPanel, Tabs, Tag, Timeline, Tooltip, buttonClass, statusTone, terminalStatuses, useToast,
} from "../design/index.js";
import { formatAbsolute, formatClock, formatCost, formatNumber, formatRelative, formatSpan, formatTokens, humanize, shortId } from "../lib/format.js";
import { deriveRecoveryEvents, historyTone } from "../lib/recovery.js";
import { errorMessage, useNow, usePolling, useSession } from "../lib/session.js";
import { ApprovalCard } from "../components/ApprovalCard.js";
import { DataView } from "../components/StructuredData.js";
import { ReconcileAction } from "../components/ReconcileAction.js";
import { ResultPanel } from "../ResultPanel.js";
import { useBreadcrumbs } from "../shell/AppShell.js";
import { LiveIndicator, ProviderBadge, stepType, pageClass } from "./common.js";

interface RunBundle {
  run: RunDetail;
  attempts: Attempt[];
  approvals: Approval[];
  history: HistoryEvent[];
  usage: UsageRecord[];
  summary: ServerUsageSummary | null;
  tools: ToolExecution[];
}

async function loadRun(id: string): Promise<RunBundle> {
  const [run, attempts, approvals, history, usage, tools] = await Promise.all([
    api.getRun(id), api.getAttempts(id), api.getApprovals(id), api.getHistory(id), api.getUsage(id), api.getToolExecutions(id),
  ]);
  return {
    run, attempts: attempts.attempts, approvals: approvals.approvals, history: history.events,
    usage: usage.usage, summary: usage.summary ?? null, tools: tools.executions,
  };
}

const inspectorTabs = ["input", "output", "attempts", "usage", "tools", "raw"] as const;
type InspectorTab = (typeof inspectorTabs)[number];

function stepTokens(summary: StepUsageSummary | undefined): number | null {
  if (!summary || summary.billedCalls === 0) return null;
  return summary.billedInputTokens + summary.billedOutputTokens;
}

/* ------------------------------------------------------------- Token panel */
function TokenPanel({ summary, usage }: { summary: ServerUsageSummary | null; usage: UsageRecord[] }) {
  const provenances = [...new Set(usage.map((record) => record.provenance))].sort();
  if (!summary || (summary.billedCalls ?? 0) + summary.replayedCalls + summary.cacheHitCalls === 0) {
    return <Card title="Tokens" meta="From persisted usage records"><p className="text-[13px] text-muted-foreground">No LLM calls in this run yet.</p></Card>;
  }
  const billed = (summary.billedInputTokens ?? 0) + (summary.billedOutputTokens ?? 0);
  const replayed = summary.savedByReplayInputTokens + summary.savedByReplayOutputTokens;
  const cached = summary.savedByCacheInputTokens + summary.savedByCacheOutputTokens;
  const budget = summary.budget;
  return (
    <Card title="Tokens" meta={`Provenance: ${provenances.join(", ") || "—"}`}>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(180px,1fr))] gap-3">
        <div className="metric flex flex-col gap-1 rounded-xl border border-border bg-background p-4">
          <span className="metric-label text-xs text-muted-foreground">Billed</span>
          <span className="metric-value font-mono text-[22px] tabular">{formatNumber(billed)}</span>
          <span className="metric-detail text-xs text-muted-foreground tabular">{formatNumber(summary.billedInputTokens)} in · {formatNumber(summary.billedOutputTokens)} out · {summary.billedCalls ?? 0} calls</span>
        </div>
        <div className="metric flex flex-col gap-1 rounded-xl border border-border bg-background p-4">
          <span className="metric-label text-xs text-muted-foreground">Cached input</span>
          <span className="metric-value font-mono text-[22px] tabular">{formatNumber(summary.billedCachedInputTokens)}</span>
          <span className="metric-detail text-xs text-muted-foreground">Provider-side cache, part of billed input</span>
        </div>
        <div className={cn("metric flex flex-col gap-1 rounded-xl border border-border bg-background p-4", replayed > 0 && "border-foreground")}>
          <span className="metric-label text-xs text-muted-foreground">Saved by journal replay</span>
          <span className="metric-value font-mono text-[22px] tabular">{formatNumber(replayed)}</span>
          <span className="metric-detail text-xs text-muted-foreground tabular">{summary.replayedCalls} calls not repeated after recovery</span>
        </div>
        <div className={cn("metric flex flex-col gap-1 rounded-xl border border-border bg-background p-4", cached > 0 && "border-foreground")}>
          <span className="metric-label text-xs text-muted-foreground">Saved by response cache</span>
          <span className="metric-value font-mono text-[22px] tabular">{formatNumber(cached)}</span>
          <span className="metric-detail text-xs text-muted-foreground tabular">{summary.cacheLookups.hits} hits · {summary.cacheLookups.misses} misses · scope {summary.cacheScope ?? "run"}</span>
        </div>
      </div>
      {(summary.unreportedCalls ?? 0) > 0 && (
        <p className="mt-3 text-xs text-muted-foreground">{summary.unreportedCalls} call(s) returned no usage from the provider; they are excluded, not estimated.</p>
      )}
      {budget && (
        <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-1 border-t border-border pt-3 text-[13px]">
          <span className="text-xs text-muted-foreground">Budget</span>
          {budget.maxTokens !== null && (
            <span className="tabular">{formatNumber(budget.tokensUsed)} / {formatNumber(budget.maxTokens)} tokens</span>
          )}
          {budget.maxCostUsd !== null && (
            <span className="tabular">{formatCost(budget.costUsd)} / {formatCost(budget.maxCostUsd)}</span>
          )}
        </div>
      )}
    </Card>
  );
}

/* --------------------------------------------------------------- Inspector */
function StepInspector({
  step, tab, onTab, attempts, usage, stepSummary, tools, now, onChanged, wide, onToggleWide,
}: {
  step: Step;
  tab: InspectorTab;
  onTab: (tab: InspectorTab) => void;
  attempts: Attempt[];
  usage: UsageRecord[];
  stepSummary: StepUsageSummary | undefined;
  tools: ToolExecution[];
  now: number;
  onChanged: () => void;
  wide: boolean;
  onToggleWide: () => void;
}) {
  const type = stepType(step.kind);
  return (
    <aside className="inspector min-w-0 overflow-y-auto overflow-x-hidden rounded-xl border border-border bg-card xl:sticky xl:top-20 xl:max-h-[calc(100svh-6rem)]" aria-label={`Step ${step.nodeKey}`}>
      <header className="flex flex-col gap-2 px-5 pb-3 pt-4">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex text-muted-foreground" aria-hidden="true">{type.icon}</span>
          <h2 className="truncate text-base font-medium tracking-tight">{step.nodeKey}</h2>
          <StatusPill value={step.status} size="sm" />
          <span className="ml-auto hidden xl:inline-flex">
            <IconButton label={wide ? "Narrow step panel" : "Widen step panel"} size="sm" onClick={onToggleWide} aria-pressed={wide}>
              {wide ? <Minimize2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
            </IconButton>
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground [&_code]:font-mono">
          <Tag>{type.label}</Tag>
          <code>{step.handler}</code>
          <span className="tabular">attempt {step.attemptCount}/{step.maxAttempts}</span>
          {step.leaseEpoch !== undefined && (
            <Tooltip content="Fencing epoch: completions from older epochs are rejected"><span className="tabular" tabIndex={0}>epoch {step.leaseEpoch}</span></Tooltip>
          )}
          {step.leaseOwner && (
            <Tooltip content={`Lease holder${step.leaseExpiresAt ? `, lease expires ${formatAbsolute(step.leaseExpiresAt)}` : ""}`}>
              <code tabIndex={0}>{step.leaseOwner}</code>
            </Tooltip>
          )}
          {step.completedAt && <span title={formatAbsolute(step.completedAt)}>checkpointed {formatRelative(step.completedAt, now)}</span>}
        </div>
      </header>
      <div className="px-5 pb-5">
      <Tabs
        label="Step data"
        value={tab}
        onChange={onTab}
        tabs={[
          { value: "input", label: "Input" },
          { value: "output", label: "Output" },
          { value: "attempts", label: "Attempts", count: attempts.length },
          { value: "usage", label: "Usage" },
          { value: "tools", label: "Tools", count: tools.length },
          { value: "raw", label: "Raw" },
        ]}
      >
        <TabPanel value="input"><DataView value={step.input} empty="No input recorded." /></TabPanel>
        <TabPanel value="output">
          {step.failure !== null && <div className="mb-3 flex flex-col gap-2"><InlineAlert>Step failed</InlineAlert><CodeBlock value={step.failure} label="Failure" /></div>}
          <DataView value={step.acceptedOutput} empty="No output committed yet." receipt />
        </TabPanel>
        <TabPanel value="attempts">
          {attempts.length === 0 ? <p className="text-[13px] text-muted-foreground">No worker attempts yet.</p> : (
            <ol className="m-0 flex list-none flex-col gap-3 p-0">
              {attempts.map((attempt) => (
                <li key={attempt.id} className="flex flex-col gap-3 rounded-xl border border-border p-4">
                  <div className="flex flex-wrap items-center gap-2 text-[13px]">
                    <strong className="font-medium">Attempt {attempt.attemptNo}</strong>
                    <StatusPill value={attempt.status} size="sm" />
                    <span className="ml-auto text-xs text-muted-foreground tabular" title={formatAbsolute(attempt.startedAt)}>{formatClock(attempt.startedAt)} · {formatSpan(attempt.startedAt, attempt.finishedAt, now)}</span>
                  </div>
                  <KeyValue columns={2} items={[
                    { label: "Worker", value: <code>{attempt.workerId}</code> },
                    { label: "Epoch", value: attempt.epoch },
                    { label: "Error class", value: attempt.errorClass ? humanize(attempt.errorClass) : "—" },
                    { label: "Retryable", value: attempt.retryable === null ? "—" : attempt.retryable ? "Yes" : "No" },
                  ]} />
                  {attempt.error !== null && <CodeBlock value={attempt.error} maxHeight={180} />}
                </li>
              ))}
            </ol>
          )}
        </TabPanel>
        <TabPanel value="usage">
          {usage.length === 0 && !stepSummary?.replayedCalls && !stepSummary?.cacheHitCalls ? <p className="text-[13px] text-muted-foreground">This step made no LLM calls.</p> : (
            <>
              {stepSummary && (
                <KeyValue columns={2} items={[
                  { label: "Billed input", value: formatNumber(stepSummary.billedInputTokens) },
                  { label: "Billed output", value: formatNumber(stepSummary.billedOutputTokens) },
                  { label: "Cached input", value: formatNumber(stepSummary.billedCachedInputTokens) },
                  { label: "Reasoning", value: formatNumber(stepSummary.billedReasoningTokens) },
                  { label: "Journal replays", value: `${stepSummary.replayedCalls} · ${formatNumber(stepSummary.savedByReplayInputTokens + stepSummary.savedByReplayOutputTokens)} saved` },
                  { label: "Cache hits", value: `${stepSummary.cacheHitCalls} · ${formatNumber(stepSummary.savedByCacheInputTokens + stepSummary.savedByCacheOutputTokens)} saved` },
                ]} />
              )}
              <div className="mt-4 overflow-hidden rounded-xl border border-border">
                <Table className="text-xs">
                  <TableHeader><TableRow className="hover:bg-transparent">
                    <TableHead className="h-8 px-3 text-xs font-normal text-muted-foreground">Model</TableHead>
                    <TableHead className="h-8 px-3 text-xs font-normal text-muted-foreground">Provenance</TableHead>
                    <TableHead className="h-8 px-3 text-right text-xs font-normal text-muted-foreground">In</TableHead>
                    <TableHead className="h-8 px-3 text-right text-xs font-normal text-muted-foreground">Out</TableHead>
                    <TableHead className="h-8 px-3 text-right text-xs font-normal text-muted-foreground">Cached</TableHead>
                  </TableRow></TableHeader>
                  <TableBody>{usage.map((record) => (
                    <TableRow key={record.id}>
                      <TableCell className="max-w-36 truncate px-3 font-mono">{record.model}</TableCell>
                      <TableCell className="px-3"><Badge tone={record.provenance === "reported" ? "success" : "neutral"}>{record.provenance}</Badge></TableCell>
                      <TableCell className="px-3 text-right tabular">{formatNumber(record.inputTokens)}</TableCell>
                      <TableCell className="px-3 text-right tabular">{formatNumber(record.outputTokens)}</TableCell>
                      <TableCell className="px-3 text-right tabular">{formatNumber(record.cachedInputTokens)}</TableCell>
                    </TableRow>
                  ))}</TableBody>
                </Table>
              </div>
            </>
          )}
        </TabPanel>
        <TabPanel value="tools">
          {tools.length === 0 ? <p className="text-[13px] text-muted-foreground">This step made no side-effecting tool calls.</p> : (
            <ol className="m-0 flex list-none flex-col gap-3 p-0">
              {tools.map((tool) => (
                <li key={tool.id} className="flex flex-col gap-3 rounded-xl border border-border p-4">
                  <div className="flex flex-wrap items-center gap-2 text-[13px]">
                    <strong className="font-medium">{tool.toolName}</strong>
                    <StatusPill value={tool.invocationStatus} size="sm" />
                    <Badge tone={tool.effectClass === "UNSAFE_WRITE" ? "accent" : "neutral"}>{humanize(tool.effectClass)}</Badge>
                  </div>
                  <KeyValue items={[
                    { label: "Receiver id", value: tool.receiverId ? <code>{tool.receiverId}</code> : "—" },
                    { label: "Idempotency key", value: <code title={tool.idempotencyKey}>{tool.idempotencyKey.slice(0, 28)}…</code> },
                    { label: "Request hash", value: <code title={tool.requestHash}>{tool.requestHash.slice(0, 16)}…</code> },
                    { label: "Sent", value: tool.sentAt ? formatAbsolute(tool.sentAt) : "—" },
                  ]} />
                  {tool.invocationStatus === "UNKNOWN" && <ReconcileAction tool={tool} onResolved={onChanged} />}
                  {tool.receipt !== null && <CodeBlock value={tool.receipt} label="Receipt" maxHeight={200} />}
                </li>
              ))}
            </ol>
          )}
        </TabPanel>
        <TabPanel value="raw"><CodeBlock value={step} /></TabPanel>
      </Tabs>
      </div>
    </aside>
  );
}

function HistoryDot({ tone }: { tone: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "size-1.5 flex-none rounded-full",
        tone === "danger" || tone === "warning" ? "bg-foreground ring-2 ring-foreground/20" : tone === "success" ? "bg-foreground" : tone === "info" ? "border border-foreground" : "bg-border-strong",
      )}
    />
  );
}

/* -------------------------------------------------------------------- Page */
export function RunDetailPage() {
  const { id = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const toast = useToast();
  const now = useNow();
  const bundle = usePolling(() => loadRun(id), [id], 1_500);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [wideInspector, setWideInspector] = useState(() => window.localStorage.getItem("agentflow.inspector") === "wide");
  const toggleWide = () => setWideInspector((current) => {
    window.localStorage.setItem("agentflow.inspector", current ? "narrow" : "wide");
    return !current;
  });

  const data = bundle.data;
  const run = data?.run;
  useBreadcrumbs([{ label: "Runs", to: "/runs" }, { label: run?.workflowName ?? "Run" }, { label: <code>{shortId(id)}</code> }]);

  const selectedStep = useMemo(() => {
    if (!run) return null;
    const requested = params.get("step");
    return run.steps.find((step) => step.id === requested) ?? run.steps.find((step) => step.status === "RUNNING") ?? run.steps.at(-1) ?? null;
  }, [run, params]);
  const requestedTab = params.get("tab");
  const tab: InspectorTab = (inspectorTabs as readonly string[]).includes(requestedTab ?? "") ? requestedTab as InspectorTab : "output";
  const setUrl = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(patch)) next.set(key, value);
    setParams(next, { replace: true });
  };

  const recovery = useMemo(() => deriveRecoveryEvents(data?.history ?? []), [data?.history]);
  const stepModels = useMemo(() => {
    const models = new Map<string, Set<string>>();
    for (const record of data?.usage ?? []) models.set(record.stepId, (models.get(record.stepId) ?? new Set()).add(record.model));
    return models;
  }, [data?.usage]);

  if (bundle.error && !data) {
    const missing = bundle.error.includes("(404)");
    return (
      <div className={pageClass}>
        {missing
          ? <EmptyState title="Run not found" action={<Link to="/runs" className={buttonClass("secondary", "sm")}>Back to runs</Link>}>It may belong to another owner, or the ID is wrong.</EmptyState>
          : <ErrorState title="Run could not be loaded" message={bundle.error} onRetry={() => void bundle.refresh()} />}
      </div>
    );
  }
  if (!data || !run) {
    return (
      <div className={pageClass} aria-busy="true" aria-label="Loading run">
        <Skeleton width="32%" height={24} />
        <Skeleton width="56%" height={12} />
        <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_420px]"><Skeleton height={420} /><Skeleton height={420} /></div>
      </div>
    );
  }

  const pending = data.approvals.filter((approval) => approval.status === "PENDING");
  const unknownTool = data.tools.find((tool) => tool.invocationStatus === "UNKNOWN");
  const committed = run.steps.filter((step) => step.status === "SUCCEEDED").length;
  const summaryByStep = new Map((data.summary?.byStep ?? []).map((item) => [item.stepId, item]));

  async function control(command: "pause" | "resume" | "cancel") {
    setMutating(true);
    try {
      await api.controlRun(id, command);
      toast.show({ tone: "success", title: command === "cancel" ? "Cancellation requested" : command === "pause" ? "Pause requested" : "Run resumed" });
      await bundle.refresh();
    } catch (cause) {
      toast.show({ tone: "danger", title: "Action failed", description: cause instanceof ApiError ? cause.message : errorMessage(cause) });
    } finally {
      setMutating(false);
    }
  }

  return (
    <div className={pageClass}>
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-2">
          <div className="run-title flex flex-wrap items-center gap-3">
            <h1 className="type-display text-[32px] md:text-[40px]">{run.workflowName ?? "Workflow run"}</h1>
            <StatusPill value={run.publicStatus} />
            <ProviderBadge providers={run.providers} />
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground tabular">
            <IdChip value={run.id} display={shortId(run.id)} />
            <span title={formatAbsolute(run.createdAt)}>Started {formatRelative(run.createdAt, now)}</span>
            <span className="tabular">{run.finishedAt ? "Took" : "Running for"} {formatSpan(run.createdAt, run.finishedAt, now)}</span>
            {!run.finishedAt && <span title={formatAbsolute(run.deadlineAt)}>Deadline {formatRelative(run.deadlineAt, now)}</span>}
            <span className="tabular">{committed}/{run.steps.length} steps committed</span>
            <span className="tabular">revision {run.stateRevision}</span>
            {(run.maxTokens || run.maxCostUsd) && (
              <span className="tabular">Budget {[run.maxTokens ? `${formatTokens(run.maxTokens)} tokens` : null, run.maxCostUsd ? formatCost(run.maxCostUsd) : null].filter(Boolean).join(" · ")}</span>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <LiveIndicator updatedAt={bundle.updatedAt} refreshing={bundle.refreshing} error={bundle.error} now={now} />
          {pending.length > 0 && <a className={buttonClass("primary")} href={`#approval-${pending[0]!.id}`}><ShieldCheck aria-hidden="true" /><span>Review approval</span></a>}
          {unknownTool && run.lifecycle === "OPEN" && (
            <Button variant="primary" icon={<Wrench size={16} />} onClick={() => setUrl({ step: unknownTool.stepId, tab: "tools" })}>Resolve unknown effect</Button>
          )}
          {run.lifecycle === "OPEN" && run.control === "RUN" && <Button icon={<Pause size={16} />} disabled={mutating} onClick={() => void control("pause")}>Pause</Button>}
          {run.lifecycle === "OPEN" && run.control === "PAUSED" && <Button variant="primary" icon={<Play size={16} />} disabled={mutating} onClick={() => void control("resume")}>Resume</Button>}
          {run.lifecycle === "OPEN" && (
            <Button variant="danger" icon={<Square size={16} />} disabled={mutating || run.control === "CANCEL_REQUESTED"} onClick={() => setConfirmCancel(true)}>Cancel</Button>
          )}
        </div>
      </header>

      {run.failure !== null && terminalStatuses.has(run.publicStatus) && run.publicStatus !== "SUCCEEDED" && (
        <InlineAlert>
          <strong>{humanize(run.publicStatus)}</strong>
          {typeof run.failure === "object" && run.failure && "code" in run.failure ? ` · ${String((run.failure as { code: unknown }).code)}` : ""}
        </InlineAlert>
      )}

      {recovery.length > 0 && (
        <section className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-card px-4 py-3" aria-labelledby="recovery-title">
          <h2 id="recovery-title" className="inline-flex items-center gap-2 whitespace-nowrap text-[13px] font-normal text-muted-foreground"><RotateCcw size={16} aria-hidden="true" />Recovery events</h2>
          <ol className="m-0 flex list-none flex-wrap gap-2 p-0">
            {recovery.map((event) => {
              const step = run.steps.find((item) => item.id === event.stepId);
              return (
                <li key={event.id}>
                  <button type="button" data-tone={event.tone}
                    className="inline-flex h-7 items-center gap-2 rounded-full border border-border bg-muted/50 px-3 text-xs outline-none transition-colors enabled:hover:border-border-strong focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default"
                    disabled={!step} onClick={() => step && setUrl({ step: step.id })} title={event.description}>
                    <span className={cn("size-1.5 rounded-full", event.tone === "danger" || event.tone === "warning" ? "bg-foreground ring-2 ring-foreground/20" : event.tone === "success" ? "bg-foreground" : "border border-foreground")} aria-hidden="true" />
                    <span className="font-medium">{event.label}</span>
                    {step && <code className="font-mono text-[11px] text-muted-foreground">{step.nodeKey}</code>}
                    <time className="text-muted-foreground tabular" dateTime={event.createdAt}>{formatClock(event.createdAt)}</time>
                  </button>
                </li>
              );
            })}
          </ol>
        </section>
      )}

      {pending.map((approval) => <ApprovalCard key={approval.id} approval={approval} onDecided={() => void bundle.refresh()} />)}

      <div className={cn("grid items-start gap-4", wideInspector ? "xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]" : "xl:grid-cols-[minmax(0,1fr)_460px]")}>
        <div className="flex min-w-0 flex-col gap-4">
          <Card title="Steps" meta="Materialized as the run advances" padded={false}>
            <div className="p-2">
            <Timeline
              label="Workflow steps"
              items={run.steps.map((step) => {
                const type = stepType(step.kind);
                const tokens = stepTokens(summaryByStep.get(step.id));
                const models = [...(stepModels.get(step.id) ?? [])].join(", ");
                return {
                  id: step.id,
                  tone: statusTone(step.status),
                  selected: selectedStep?.id === step.id,
                  onSelect: () => setUrl({ step: step.id }),
                  title: (
                    <>
                      <span className="font-medium">{step.nodeKey}</span>
                      <Tag>{type.label}</Tag>
                      <StatusPill value={step.status} size="sm" />
                    </>
                  ),
                  meta: (
                    <>
                      <span>attempt {step.attemptCount}/{step.maxAttempts}</span>
                      <span>{formatSpan(step.createdAt, step.completedAt ?? run.finishedAt, now)}</span>
                      {tokens !== null && <span>{formatTokens(tokens)} tokens</span>}
                      {models && <code className="font-mono text-[11px]">{models}</code>}
                    </>
                  ),
                };
              })}
            />
            </div>
          </Card>

          <TokenPanel summary={data.summary} usage={data.usage} />
          <ResultPanel run={run} usage={data.usage} usageSummary={data.summary} />

          <Card title="History" meta={`${data.history.length} durable events`} actions={<HistoryIcon size={16} aria-hidden="true" />} padded={false}>
            {data.history.length === 0 ? <p className="p-5 text-[13px] text-muted-foreground">No events recorded.</p> : (
              <ol className="m-0 max-h-[420px] list-none overflow-y-auto p-0 py-2">
                {[...data.history].reverse().map((event) => {
                  const step = run.steps.find((item) => item.id === event.stepId);
                  return (
                    <li key={event.id} className="grid min-h-8 grid-cols-[44px_76px_minmax(0,1fr)_auto] items-center gap-3 px-5 text-xs hover:bg-accent/60">
                      <span className="text-muted-foreground tabular">#{event.sequence}</span>
                      <time className="text-muted-foreground tabular" dateTime={event.createdAt} title={formatAbsolute(event.createdAt)}>{formatClock(event.createdAt)}</time>
                      <span className="flex min-w-0 items-center gap-2 truncate font-medium"><HistoryDot tone={historyTone(event.type)} />{humanize(event.type)}</span>
                      <span className="flex items-center gap-2 text-muted-foreground [&_code]:font-mono">
                        {step && <button type="button" className="text-foreground underline-offset-4 hover:underline" onClick={() => setUrl({ step: step.id })}>{step.nodeKey}</button>}
                        {event.attemptId && <code>attempt {shortId(event.attemptId)}</code>}
                      </span>
                    </li>
                  );
                })}
              </ol>
            )}
          </Card>
        </div>

        {selectedStep && (
          <StepInspector
            step={selectedStep}
            tab={tab}
            onTab={(next) => setUrl({ step: selectedStep.id, tab: next })}
            attempts={data.attempts.filter((attempt) => attempt.stepId === selectedStep.id)}
            usage={data.usage.filter((record) => record.stepId === selectedStep.id)}
            stepSummary={summaryByStep.get(selectedStep.id)}
            tools={data.tools.filter((tool) => tool.stepId === selectedStep.id)}
            now={now}
            onChanged={() => void bundle.refresh()}
            wide={wideInspector}
            onToggleWide={toggleWide}
          />
        )}
      </div>

      <Dialog
        open={confirmCancel}
        onOpenChange={setConfirmCancel}
        title="Cancel this run?"
        description="Unfinished steps are cancelled and the run cannot be resumed. Committed steps and receiver effects are kept."
        footer={(
          <>
            <Button onClick={() => setConfirmCancel(false)} autoFocus>Keep running</Button>
            <Button variant="danger" loading={mutating} onClick={() => { setConfirmCancel(false); void control("cancel"); }}>Cancel run</Button>
          </>
        )}
      />
    </div>
  );
}
