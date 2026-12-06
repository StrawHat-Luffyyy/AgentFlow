import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, cn } from "@agentflow/ui";
import { ArrowRight, ListChecks, Lock, Play, Workflow as WorkflowIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { api, type WorkflowVersionSummary } from "../api.js";
import { Badge, Card, CodeBlock, EmptyState, ErrorState, KeyValue, Skeleton, Tag, Tooltip, buttonClass } from "../design/index.js";
import { formatAbsolute, formatRelative, shortId } from "../lib/format.js";
import { useNow, usePolling } from "../lib/session.js";
import { useBreadcrumbs } from "../shell/AppShell.js";
import { PageHeader, ProviderBadge, numCell, pageClass, stepType, tableCell, tableHead } from "./common.js";

/** The reference workflow is started through the drawer's reference option, which (re)creates its version. */
const isReference = (name: string) => name.startsWith("cloud-comparison-");

function newRunLink(workflowId: string, name: string): string {
  return isReference(name) ? "/runs?new=1" : `/runs?workflow=${workflowId}&new=1`;
}

export function WorkflowsPage() {
  useBreadcrumbs([{ label: "Workflows" }]);
  const navigate = useNavigate();
  const now = useNow(30_000);
  const workflows = usePolling(() => api.listWorkflows(), [], 15_000);
  const list = workflows.data?.workflows ?? [];

  return (
    <div className={pageClass}>
      <PageHeader title="Workflows" description="Workflow definitions you own. Each version is immutable once created; runs pin the version they started on." />
      <div className="overflow-hidden rounded-xl border border-border bg-card">
        {workflows.loading ? (
          <div className="flex flex-col gap-3 p-5" aria-busy="true"><Skeleton height={14} width="50%" /><Skeleton height={14} width="70%" /><Skeleton height={14} width="40%" /></div>
        ) : workflows.error && !workflows.data ? (
          <ErrorState title="Workflows could not be loaded" message={workflows.error} onRetry={() => void workflows.refresh()} />
        ) : list.length === 0 ? (
          <EmptyState icon={<WorkflowIcon size={20} />} title="No workflows yet"
            action={<Link to="/runs?new=1" className={buttonClass("primary", "sm")}><Play aria-hidden="true" /><span>Start the reference workflow</span></Link>}>
            Starting the cloud-comparison reference run creates its workflow. Other workflows are created through the API or the CLI.
          </EmptyState>
        ) : (
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className={tableHead}>Name</TableHead>
                <TableHead className={tableHead}>Description</TableHead>
                <TableHead className={cn(tableHead, numCell)}>Latest</TableHead>
                <TableHead className={cn(tableHead, numCell)}>Versions</TableHead>
                <TableHead className={tableHead}>Created</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.map((workflow) => (
                <TableRow key={workflow.id} className="h-12 cursor-pointer hover:bg-accent/60" onClick={() => navigate(`/workflows/${workflow.id}`)}>
                  <TableCell className={tableCell}>
                    <span className="flex items-center gap-2">
                      <Link to={`/workflows/${workflow.id}`} className="font-medium text-foreground" onClick={(event) => event.stopPropagation()}>{workflow.name}</Link>
                      {isReference(workflow.name) && <Badge tone="neutral">Reference</Badge>}
                    </span>
                  </TableCell>
                  <TableCell className={cn(tableCell, "max-w-72 truncate text-muted-foreground")} title={workflow.description}>{workflow.description || "—"}</TableCell>
                  <TableCell className={cn(tableCell, numCell)}>{workflow.latestVersion === null ? "—" : `v${workflow.latestVersion}`}</TableCell>
                  <TableCell className={cn(tableCell, numCell)}>{workflow.versionCount}</TableCell>
                  <TableCell className={cn(tableCell, "text-muted-foreground")}><Tooltip content={formatAbsolute(workflow.createdAt)}><span tabIndex={0}>{formatRelative(workflow.createdAt, now)}</span></Tooltip></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </div>
    </div>
  );
}

function VersionSteps({ version }: { version: WorkflowVersionSummary }) {
  if (!version.steps) return <p className="text-[13px] text-muted-foreground">{version.stepCount} steps.</p>;
  return (
    <ol className="m-0 flex list-none flex-col overflow-hidden rounded-xl border border-border p-0">
      {version.steps.map((step, index) => {
        const type = stepType(step.kind);
        const { key, kind: _kind, handler, ...rest } = step;
        return (
          <li key={key} className="wf-step grid grid-cols-[24px_20px_minmax(0,1fr)] items-start gap-2 border-b border-border px-4 py-3 last:border-b-0">
            <span className="pt-0.5 font-mono text-xs text-muted-foreground tabular-nums">{index + 1}</span>
            <span className="flex pt-0.5 text-muted-foreground [&_svg]:size-4" aria-hidden="true">{type.icon}</span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2 text-[13px]"><code className="font-mono text-[12.5px] font-medium">{key}</code><Tag>{type.label}</Tag><span className="text-xs text-muted-foreground">{handler}</span></div>
              {Object.keys(rest).length > 0 && (
                <details className="mt-2 text-xs">
                  <summary className="mb-2 cursor-pointer text-muted-foreground hover:text-foreground">Configuration</summary>
                  <CodeBlock value={rest} maxHeight={240} />
                </details>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

export function WorkflowDetailPage() {
  const { id = "" } = useParams();
  const workflow = usePolling(() => api.getWorkflow(id), [id], 15_000);
  const detail = workflow.data;
  useBreadcrumbs([{ label: "Workflows", to: "/workflows" }, { label: detail?.name ?? shortId(id) }]);
  const versions = [...(detail?.versions ?? [])].sort((a, b) => b.version - a.version);
  const [selected, setSelected] = useState<string | null>(null);
  useEffect(() => { setSelected(null); }, [id]);
  const version = versions.find((entry) => entry.id === selected) ?? versions[0];

  if (workflow.loading) return <div className={pageClass} aria-busy="true"><Skeleton height={28} width="30%" /><Skeleton height={240} /></div>;
  if (!detail) {
    const notFound = workflow.error?.includes("(404)") || workflow.error?.includes("(400)");
    return (
      <div className={pageClass}>
        {notFound
          ? <div className="overflow-hidden rounded-xl border border-border bg-card"><EmptyState icon={<WorkflowIcon size={20} />} title="Workflow not found" action={<Link to="/workflows" className={buttonClass("secondary", "sm")}><span>All workflows</span></Link>}>It does not exist or belongs to another owner.</EmptyState></div>
          : <ErrorState title="Workflow could not be loaded" message={workflow.error ?? "Unknown error"} onRetry={() => void workflow.refresh()} />}
      </div>
    );
  }

  return (
    <div className={pageClass}>
      <PageHeader
        title={detail.name}
        description={detail.description || undefined}
        meta={<><code className="font-mono">{shortId(detail.id)}</code><span>Created {formatAbsolute(detail.createdAt)}</span></>}
        actions={(
          <>
            <Link to={`/runs?workflow=${detail.id}`} className={buttonClass("secondary")}><ListChecks aria-hidden="true" /><span>Runs</span></Link>
            {versions.length > 0 && (
              <Link to={newRunLink(detail.id, detail.name)} className={buttonClass("primary")}><Play aria-hidden="true" /><span>Start run</span></Link>
            )}
          </>
        )}
      />
      {versions.length === 0 ? (
        <div className="overflow-hidden rounded-xl border border-border bg-card"><EmptyState icon={<WorkflowIcon size={20} />} title="No versions yet">Create a version through the API or CLI before starting a run.</EmptyState></div>
      ) : (
        <div className="grid items-start gap-4 lg:grid-cols-[minmax(220px,300px)_minmax(0,1fr)]">
          <Card title="Versions" padded={false}>
            <ul className="m-0 list-none p-1.5" role="listbox" aria-label="Versions">
              {versions.map((entry) => (
                <li key={entry.id}>
                  <button type="button" role="option" aria-selected={entry.id === version?.id}
                    className={cn("grid w-full grid-cols-[1fr_auto] items-center gap-x-2 gap-y-0.5 rounded-lg px-3 py-2 text-left outline-none transition-colors hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring", entry.id === version?.id && "bg-accent")} onClick={() => setSelected(entry.id)}>
                    <span className="inline-flex items-center gap-2 text-[13px] font-medium">v{entry.version}{entry === versions[0] && <Badge tone="accent">Latest</Badge>}</span>
                    <ArrowRight size={14} aria-hidden="true" className="row-span-2 text-muted-foreground" />
                    <span className="text-xs text-muted-foreground">{entry.stepCount} steps · {formatAbsolute(entry.createdAt)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </Card>
          {version && (
            <Card title={`Version ${version.version}`} meta={<span className="inline-flex items-center gap-1"><Lock size={12} aria-hidden="true" />Immutable</span>}>
              <KeyValue columns={2} items={[
                { label: "Version id", value: <code>{shortId(version.id)}</code> },
                { label: "Providers", value: <ProviderBadge providers={version.providers} /> },
              ]} />
              <h3 className="mb-2 mt-6 text-xs font-medium text-muted-foreground">Steps</h3>
              <VersionSteps version={version} />
            </Card>
          )}
        </div>
      )}
    </div>
  );
}
