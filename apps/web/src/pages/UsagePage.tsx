import {
  ChartContainer, ChartLegend, ChartLegendContent, ChartTooltip, ChartTooltipContent,
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow, cn, type ChartConfig,
} from "@agentflow/ui";
import { BarChart3 } from "lucide-react";
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";
import { useMemo } from "react";
import { useSearchParams } from "react-router";
import { api, type OwnerUsageSeries } from "../api.js";
import { Badge, Card, EmptyState, ErrorState, Select, Skeleton, Tooltip } from "../design/index.js";
import { formatNumber, formatTokens } from "../lib/format.js";
import { useNow, usePolling } from "../lib/session.js";
import { breakdown, isUsageRange, niceMax, savedShare, usageRanges, usageWindow, type UsageRange } from "../lib/usage.js";
import { useBreadcrumbs } from "../shell/AppShell.js";
import { LiveIndicator, PageHeader, numCell, pageClass, tableCell, tableHead } from "./common.js";

const chartConfig = {
  billed: { label: "Billed", color: "var(--chart-1)" },
  savedByReplay: { label: "Avoided · journal replay", color: "var(--chart-3)" },
  savedByCache: { label: "Avoided · response cache", color: "var(--chart-4)" },
} satisfies ChartConfig;

const seriesKeys = ["billed", "savedByReplay", "savedByCache"] as const;

function plural(count: number, noun: string): string {
  return `${formatNumber(count)} ${noun}${count === 1 ? "" : "s"}`;
}

function formatDay(day: string, withYear = false): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", {
    month: "short", day: "numeric", timeZone: "UTC", ...(withYear ? { year: "numeric" } : {}),
  });
}

/** Stacked tokens per UTC day. Monochrome: the three series differ by lightness (ink → mid gray → light gray). */
function UsageChart({ data }: { data: OwnerUsageSeries }) {
  const bars = data.days.map((day) => ({ day: day.day, ...breakdown(day) }));
  const max = niceMax(Math.max(0, ...bars.map((bar) => bar.billed + bar.savedByReplay + bar.savedByCache)));
  const first = formatDay(bars[0]?.day ?? "");
  const last = formatDay(bars.at(-1)?.day ?? "");

  return (
    <div className="flex flex-col gap-3">
      <div role="img" aria-label={`Tokens per day, ${first} to ${last}. The figures for each day are in the table that follows.`}>
        <ChartContainer config={chartConfig} className="aspect-auto h-[260px] w-full">
          <BarChart data={bars} margin={{ top: 8, right: 4, bottom: 0, left: 0 }} barCategoryGap="22%" accessibilityLayer={false}>
            <CartesianGrid vertical={false} strokeDasharray="3 3" />
            <XAxis dataKey="day" tickLine={false} axisLine={false} tickMargin={8} minTickGap={28} tickFormatter={(day: string) => formatDay(day)} />
            <YAxis tickLine={false} axisLine={false} width={48} domain={[0, max]} ticks={[0, max / 2, max]} tickFormatter={(value: number) => formatTokens(value)} />
            <ChartTooltip cursor={{ fill: "var(--accent)" }} content={<ChartTooltipContent labelFormatter={(day) => formatDay(String(day), true)} />} />
            <ChartLegend content={<ChartLegendContent />} />
            {seriesKeys.map((key, index) => (
              <Bar
                key={key}
                dataKey={key}
                stackId="tokens"
                fill={`var(--color-${key})`}
                radius={index === seriesKeys.length - 1 ? [3, 3, 0, 0] : 0}
                isAnimationActive={false}
              />
            ))}
          </BarChart>
        </ChartContainer>
      </div>
      <table className="sr-only">
        <caption>Tokens per UTC day</caption>
        <thead><tr><th scope="col">Day</th>{seriesKeys.map((key) => <th key={key} scope="col">{chartConfig[key].label}</th>)}</tr></thead>
        <tbody>
          {bars.map((bar) => (
            <tr key={bar.day}><th scope="row">{formatDay(bar.day, true)}</th>{seriesKeys.map((key) => <td key={key}>{formatNumber(bar[key])}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function UsagePage() {
  useBreadcrumbs([{ label: "Usage" }]);
  const [params, setParams] = useSearchParams();
  const rangeParam = params.get("range");
  const range: UsageRange = isUsageRange(rangeParam) ? rangeParam : "30d";
  const now = useNow();
  // Recompute the window only when the range changes, not every clock tick.
  const span = useMemo(() => usageWindow(range, Date.now()), [range]);
  const usage = usePolling(() => api.getOwnerUsage(span.from, span.to), [span.from, span.to], 15_000);
  const data = usage.data;
  const totals = data ? breakdown(data.totals) : null;
  const share = totals ? savedShare(totals) : null;
  const calls = data ? data.totals.billedCalls + data.totals.replayedCalls + data.totals.cacheHitCalls : 0;
  const provenance = data?.provenance;
  // Scripted-provider counts are word-count estimates, never billed; say so wherever they appear.
  const billedLabel = !provenance || provenance.estimated === 0
    ? "Billed tokens"
    : provenance.reported > 0 ? "Billed tokens (some estimated)" : "Billed tokens (estimated)";

  return (
    <div className={pageClass}>
      <PageHeader
        title="Usage"
        description="Tokens billed by providers across all your runs, and the calls AgentFlow avoided by replaying its journal or answering from the response cache. Avoided tokens were never billed."
        actions={(
          <>
            <LiveIndicator updatedAt={usage.updatedAt} refreshing={usage.refreshing} error={usage.error} now={now} />
            <Select
              label="Range"
              value={range}
              onChange={(next) => setParams(next === "30d" ? new URLSearchParams() : new URLSearchParams({ range: next }), { replace: true })}
              options={(Object.keys(usageRanges) as UsageRange[]).map((key) => ({ value: key, label: usageRanges[key].label }))}
            />
          </>
        )}
      />

      {usage.loading ? (
        <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-5" aria-busy="true"><Skeleton height={16} width="30%" /><Skeleton height={220} /></div>
      ) : usage.error && !data ? (
        <ErrorState title="Usage could not be loaded" message={usage.error} onRetry={() => void usage.refresh()} />
      ) : !data || !totals || calls === 0 ? (
        <div className="rounded-xl border border-border bg-card">
          <EmptyState icon={<BarChart3 size={20} />} title={`No LLM calls in the ${usageRanges[range].label.toLowerCase()}`}>
            Usage appears here once a run with an agent step has called a provider.
          </EmptyState>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(210px,1fr))] gap-3">
            <div className="metric flex flex-col gap-1 rounded-xl border border-border bg-card p-5">
              <span className="metric-label text-xs text-muted-foreground">{billedLabel}</span>
              <span className="metric-value text-display text-[28px] tabular-nums">{formatNumber(totals.billed)}</span>
              <span className="metric-detail text-xs text-muted-foreground">{plural(data.totals.billedCalls, "provider call")} · {formatNumber(data.totals.billedInputTokens)} in · {formatNumber(data.totals.billedOutputTokens)} out</span>
            </div>
            <div className="metric flex flex-col gap-1 rounded-xl border border-border bg-card p-5">
              <span className="metric-label text-xs text-muted-foreground">Avoided by journal replay</span>
              <span className="metric-value text-display text-[28px] tabular-nums">{formatNumber(totals.savedByReplay)}</span>
              <span className="metric-detail text-xs text-muted-foreground">{plural(data.totals.replayedCalls, "call")} not repeated after a crash or retry</span>
            </div>
            <div className="metric flex flex-col gap-1 rounded-xl border border-border bg-card p-5">
              <span className="metric-label text-xs text-muted-foreground">Avoided by response cache</span>
              <span className="metric-value text-display text-[28px] tabular-nums">{formatNumber(totals.savedByCache)}</span>
              <span className="metric-detail text-xs text-muted-foreground">{plural(data.totals.cacheHitCalls, "identical request")} answered from earlier responses</span>
            </div>
            <div className="metric flex flex-col gap-1 rounded-xl border border-border bg-card p-5">
              <span className="metric-label text-xs text-muted-foreground">Share avoided</span>
              <span className="metric-value text-display text-[28px] tabular-nums">{share === null ? "—" : `${(share * 100).toFixed(1)}%`}</span>
              <span className="metric-detail text-xs text-muted-foreground">Of billed plus avoided tokens</span>
            </div>
          </div>

          <Card title="Tokens per day" meta={`${usageRanges[range].label} · UTC`}>
            <UsageChart data={data} />
            {provenance && (
              <p className="mt-4 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                Token counts by provenance:{" "}
                <Tooltip content="Counts the provider returned with the response"><span tabIndex={0}><Badge tone="success">{provenance.reported} reported</Badge></span></Tooltip>{" "}
                <Tooltip content="Estimated locally, e.g. by the scripted evaluation provider"><span tabIndex={0}><Badge tone="accent">{provenance.estimated} estimated</Badge></span></Tooltip>{" "}
                <Badge tone="neutral">{provenance.unknown} unknown</Badge>
                {data.totals.unreportedCalls > 0 && ` · ${data.totals.unreportedCalls} calls reported no counts and are excluded, never estimated.`}
              </p>
            )}
          </Card>

          <Card title="By model" padded={false}>
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className={tableHead}>Provider</TableHead>
                  <TableHead className={tableHead}>Model</TableHead>
                  <TableHead className={cn(tableHead, numCell)}>Calls</TableHead>
                  <TableHead className={cn(tableHead, numCell)}>Billed in</TableHead>
                  <TableHead className={cn(tableHead, numCell)}>Billed out</TableHead>
                  <TableHead className={cn(tableHead, numCell)}>Avoided · replay</TableHead>
                  <TableHead className={cn(tableHead, numCell)}>Avoided · cache</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.byModel.map((row) => {
                  const value = breakdown(row);
                  return (
                    <TableRow key={`${row.provider}/${row.model}`} className="h-11">
                      <TableCell className={tableCell}>{row.provider}</TableCell>
                      <TableCell className={cn(tableCell, "font-mono text-xs")}>{row.model}</TableCell>
                      <TableCell className={cn(tableCell, numCell)}>{formatNumber(row.billedCalls)}</TableCell>
                      <TableCell className={cn(tableCell, numCell)}>{formatNumber(row.billedInputTokens)}</TableCell>
                      <TableCell className={cn(tableCell, numCell)}>{formatNumber(row.billedOutputTokens)}</TableCell>
                      <TableCell className={cn(tableCell, numCell)}>{formatNumber(value.savedByReplay)}</TableCell>
                      <TableCell className={cn(tableCell, numCell)}>{formatNumber(value.savedByCache)}</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </Card>
        </>
      )}
    </div>
  );
}
