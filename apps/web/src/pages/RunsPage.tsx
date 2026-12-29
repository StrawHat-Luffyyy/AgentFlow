import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, cn } from "@agentflow/ui";
import { Inbox, Plus, SearchX } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { api, type RunSummary, type WorkflowSummary } from "../api.js";
import { Button, EmptyState, ErrorState, ProgressBar, Select, Skeleton, StatusPill, Tooltip, statusTone } from "../design/index.js";
import { formatAbsolute, formatCost, formatRelative, formatSpan, formatTokens, shortId } from "../lib/format.js";
import {
  isFiltered, parseRunListQuery, rangePresets, serializeRunListQuery, statusPresets, toApiFilters,
  type RangePreset, type RunListQuery, type StatusPreset,
} from "../lib/run-filters.js";
import { useNow, usePolling, useSession } from "../lib/session.js";
import { NewRunDrawer } from "../NewRunDrawer.js";
import { useBreadcrumbs } from "../shell/AppShell.js";
import { LiveIndicator, PageHeader, ProviderBadge, greeting, numCell, pageClass, tableCell, tableHead } from "./common.js";

function TokensCell({ run }: { run: RunSummary }) {
  const total = run.inputTokens + run.outputTokens;
  if (!run.providers?.length) return <span className="text-muted-foreground">—</span>;
  return (
    <Tooltip content={`${run.inputTokens.toLocaleString("en-US")} input · ${run.outputTokens.toLocaleString("en-US")} output (persisted usage records)`}>
      <span tabIndex={0}>{formatTokens(total)}</span>
    </Tooltip>
  );
}

function SavedCell({ run }: { run: RunSummary }) {
  if (!run.providers?.length) return <span className="text-muted-foreground">—</span>;
  const replay = run.savedByReplayTokens ?? 0;
  const cache = run.savedByCacheTokens ?? 0;
  if (replay + cache === 0) return <span className="text-muted-foreground">0</span>;
  return (
    <Tooltip content={`${replay.toLocaleString("en-US")} journal replay · ${cache.toLocaleString("en-US")} response cache (tokens not re-billed)`}>
      <span tabIndex={0}>{formatTokens(replay + cache)}</span>
    </Tooltip>
  );
}

function BudgetCell({ run }: { run: RunSummary }) {
  const parts = [
    run.maxTokens ? `${formatTokens(run.maxTokens)} tok` : null,
    run.maxCostUsd ? formatCost(run.maxCostUsd) : null,
  ].filter(Boolean);
  return parts.length ? <span>{parts.join(" · ")}</span> : <span className="text-muted-foreground">—</span>;
}

function SkeletonRows() {
  return (
    <>
      {Array.from({ length: 8 }, (_, index) => (
        <TableRow key={index} aria-hidden="true" className="h-14 hover:bg-transparent">
          <TableCell className={tableCell}><Skeleton width={84} height={20} radius={999} /></TableCell>
          <TableCell className={tableCell}><div className="flex flex-col gap-1.5"><Skeleton width="70%" /><Skeleton width={64} height={10} /></div></TableCell>
          <TableCell className={tableCell}><Skeleton width={64} height={20} /></TableCell>
          <TableCell className={tableCell}><Skeleton width={72} /></TableCell>
          <TableCell className={tableCell}><Skeleton width={48} /></TableCell>
          <TableCell className={tableCell}><Skeleton width={96} height={4} /></TableCell>
          <TableCell className={tableCell}><Skeleton width={40} /></TableCell>
          <TableCell className={tableCell}><Skeleton width={40} /></TableCell>
          <TableCell className={tableCell}><Skeleton width={56} /></TableCell>
        </TableRow>
      ))}
    </>
  );
}

export function RunsPage() {
  useBreadcrumbs([{ label: "Runs" }]);
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const query = parseRunListQuery(params);
  const queryKey = serializeRunListQuery(query).toString();
  const now = useNow();
  const { principal } = useSession();
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const runs = usePolling(() => api.listRuns(toApiFilters(query, Date.now())), [queryKey]);
  const drawerOpen = params.get("new") === "1";
  const startedRef = useRef(false);

  useEffect(() => { api.listWorkflows().then((body) => setWorkflows(body.workflows)).catch(() => setWorkflows([])); }, []);

  const update = (patch: Partial<RunListQuery>) => setParams(serializeRunListQuery({ ...query, ...patch }, params), { replace: true });
  const setDrawer = (open: boolean) => {
    const next = new URLSearchParams(params);
    if (open) next.set("new", "1"); else next.delete("new");
    setParams(next);
  };

  const workflowOptions = useMemo(() => [
    { value: "all", label: "All workflows" },
    ...workflows.map((workflow) => ({ value: workflow.id, label: workflow.name })),
  ], [workflows]);

  const list = runs.data?.runs ?? [];
  const total = runs.data?.total ?? 0;
  const openRun = (id: string) => navigate(`/runs/${id}`);
  const onRowKey = (event: KeyboardEvent<HTMLTableRowElement>, id: string) => {
    if (event.key === "Enter") openRun(id);
  };

  return (
    <div className={pageClass}>
      <PageHeader
        eyebrow={principal ? `${greeting()}, ${principal.username ?? principal.id}.` : undefined}
        title="Runs"
        description="Durable workflow runs, newest first. Status is derived from PostgreSQL state, never from the queue."
        actions={(
          <>
            <LiveIndicator updatedAt={runs.updatedAt} refreshing={runs.refreshing} error={runs.error} now={now} />
            <Button variant="primary" icon={<Plus size={16} />} onClick={() => setDrawer(true)}>New run</Button>
          </>
        )}
      />

      <div className="flex flex-wrap items-center gap-2" role="search" aria-label="Filter runs">
        <Select label="Status" size="sm" value={query.status} onChange={(value) => update({ status: value as StatusPreset })}
          options={Object.entries(statusPresets).map(([value, preset]) => ({ value, label: preset.label }))} />
        <Select label="Workflow" size="sm" value={query.workflow || "all"} onChange={(value) => update({ workflow: value === "all" ? "" : value })}
          options={workflowOptions} />
        <Select label="Created" size="sm" value={query.range} onChange={(value) => update({ range: value as RangePreset })}
          options={Object.entries(rangePresets).map(([value, preset]) => ({ value, label: preset.label }))} />
        {isFiltered(query) && <Button variant="ghost" size="sm" onClick={() => setParams(new URLSearchParams(), { replace: true })}>Clear filters</Button>}
        <span className="ml-auto text-xs text-muted-foreground tabular">{runs.data ? `${list.length}${total > list.length ? ` of ${total.toLocaleString("en-US")}${runs.data.totalCapped ? "+" : ""}` : ""} runs` : ""}</span>
      </div>

      <div className="overflow-hidden rounded-xl border border-border bg-card">
        {runs.error && !runs.data ? (
          <ErrorState title="Runs could not be loaded" message={runs.error} onRetry={() => void runs.refresh()} />
        ) : runs.data && list.length === 0 ? (
          isFiltered(query)
            ? <EmptyState icon={<SearchX size={20} />} title="No runs match these filters" action={<Button size="sm" onClick={() => setParams(new URLSearchParams())}>Clear filters</Button>}>Try a wider date range or another status.</EmptyState>
            : <EmptyState icon={<Inbox size={20} />} title="No runs yet" action={<Button variant="primary" size="sm" icon={<Plus size={16} />} onClick={() => setDrawer(true)}>Start a run</Button>}>
                Start a scripted run (no API key, no cost) or a live Gemini/Groq run. Runs created from the CLI or API appear here too.
              </EmptyState>
        ) : (
          <div className="max-h-[calc(100svh-260px)] overflow-auto">
            <Table className="runs-table">
              <caption className="sr-only">Workflow runs</caption>
              <TableHeader className="sticky top-0 z-[1] bg-card">
                <TableRow className="hover:bg-transparent">
                  <TableHead scope="col" className={tableHead}>Status</TableHead>
                  <TableHead scope="col" className={tableHead}>Workflow</TableHead>
                  <TableHead scope="col" className={tableHead}>Provider</TableHead>
                  <TableHead scope="col" className={tableHead}>Started</TableHead>
                  <TableHead scope="col" className={cn(tableHead, "text-right")}>Duration</TableHead>
                  <TableHead scope="col" className={tableHead}>Progress</TableHead>
                  <TableHead scope="col" className={cn(tableHead, "text-right")}>Tokens</TableHead>
                  <TableHead scope="col" className={cn(tableHead, "text-right")}>Saved</TableHead>
                  <TableHead scope="col" className={tableHead}>Budget</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {!runs.data ? <SkeletonRows /> : list.map((run) => (
                  <TableRow
                    key={run.id}
                    className="h-14 cursor-pointer outline-none hover:bg-accent/60 focus-visible:bg-accent focus-visible:shadow-[inset_2px_0_0_var(--foreground)]"
                    tabIndex={0}
                    onClick={() => openRun(run.id)}
                    onKeyDown={(event) => onRowKey(event, run.id)}
                    aria-label={`${run.workflowName} run ${shortId(run.id)}, ${run.publicStatus}`}
                  >
                    <TableCell className={tableCell}><StatusPill value={run.publicStatus} size="sm" /></TableCell>
                    <TableCell className={tableCell}>
                      <div className="flex min-w-48 max-w-90 flex-col gap-0.5">
                        <Link to={`/runs/${run.id}`} className="truncate font-medium text-foreground" onClick={(event) => event.stopPropagation()} tabIndex={-1}>{run.workflowName}</Link>
                        <code className="font-mono text-[11px] text-muted-foreground">{shortId(run.id)} · v{run.workflowVersion}</code>
                      </div>
                    </TableCell>
                    <TableCell className={tableCell}><ProviderBadge providers={run.providers} /></TableCell>
                    <TableCell className={cn(tableCell, "text-muted-foreground")}><time dateTime={run.createdAt} title={formatAbsolute(run.createdAt)}>{formatRelative(run.createdAt, now)}</time></TableCell>
                    <TableCell className={cn(tableCell, numCell)}>{formatSpan(run.createdAt, run.finishedAt, now)}</TableCell>
                    <TableCell className={tableCell}>
                      <span className="flex min-w-32 items-center gap-2.5 text-xs text-muted-foreground">
                        <ProgressBar value={run.completedStepCount} total={run.stepCount} label={`${run.workflowName} progress`} tone={statusTone(run.publicStatus)} />
                        <span className="tabular">{run.completedStepCount}/{run.stepCount}</span>
                      </span>
                    </TableCell>
                    <TableCell className={cn(tableCell, numCell)}><TokensCell run={run} /></TableCell>
                    <TableCell className={cn(tableCell, numCell, "runs-saved")}><SavedCell run={run} /></TableCell>
                    <TableCell className={cn(tableCell, "text-muted-foreground")}><BudgetCell run={run} /></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </div>

      <NewRunDrawer
        open={drawerOpen}
        // After a start, the drawer closes itself; navigating to the new run already
        // dropped ?new=1, so rewriting the params here would navigate back to /runs.
        onClose={() => { if (!startedRef.current) setDrawer(false); startedRef.current = false; }}
        onStarted={(id) => { startedRef.current = true; navigate(`/runs/${id}`); }}
        onSessionExpired={() => navigate("/login")}
        {...(query.workflow ? { initialWorkflowId: query.workflow } : {})}
      />
    </div>
  );
}
