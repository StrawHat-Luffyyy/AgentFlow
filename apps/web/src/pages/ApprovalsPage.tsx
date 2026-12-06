import { ArrowRight, ShieldCheck } from "lucide-react";
import { Link } from "react-router";
import { api } from "../api.js";
import { ApprovalCard } from "../components/ApprovalCard.js";
import { EmptyState, ErrorState, Skeleton, buttonClass } from "../design/index.js";
import { formatAbsolute, formatRelative, shortId } from "../lib/format.js";
import { useNow, usePolling, useSession } from "../lib/session.js";
import { useBreadcrumbs } from "../shell/AppShell.js";
import { LiveIndicator, PageHeader, pageClass } from "./common.js";

/** Pending, unexpired approvals across the owner's runs that one of the viewer's roles can decide. */
export function ApprovalsPage() {
  useBreadcrumbs([{ label: "Approvals" }]);
  const { principal } = useSession();
  const now = useNow();
  const approvals = usePolling(() => api.listApprovals(), [], 3_000);
  const list = approvals.data?.approvals ?? [];
  const roles = principal?.roles ?? [];

  return (
    <div className={pageClass}>
      <PageHeader
        title="Approvals"
        description="Runs parked on a human checkpoint. A waiting run holds no worker; each decision is bound to the exact payload by its hash."
        actions={<LiveIndicator updatedAt={approvals.updatedAt} refreshing={approvals.refreshing} error={approvals.error} now={now} />}
        meta={<span className="inline-flex flex-wrap items-center gap-1.5">Shown for your roles: {roles.length ? roles.map((role) => <code key={role} className="rounded-md border border-border px-1.5 py-0.5 font-mono text-[11px] text-foreground">{role}</code>) : "none"}</span>}
      />
      {approvals.loading ? (
        <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-5" aria-busy="true"><Skeleton height={16} width="40%" /><Skeleton height={120} /></div>
      ) : approvals.error && !approvals.data ? (
        <ErrorState title="Approvals could not be loaded" message={approvals.error} onRetry={() => void approvals.refresh()} />
      ) : list.length === 0 ? (
        <div className="rounded-xl border border-border bg-card">
          <EmptyState icon={<ShieldCheck size={20} />} title="Nothing waiting for you"
            action={<Link to="/runs?status=attention" className={buttonClass("secondary", "sm")}><span>See waiting runs</span></Link>}>
            {roles.length === 0
              ? "You have no reviewer roles, so no approvals are routed to you."
              : "No pending approval needs one of your roles right now."}
          </EmptyState>
        </div>
      ) : (
        <div className="flex flex-col gap-8">
          {list.map((approval) => (
            <div key={approval.id} className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-3 text-[13px]">
                <Link to={`/runs/${approval.runId}`} className="inline-flex items-center gap-1 font-medium text-foreground underline-offset-4 hover:underline">
                  Run <code className="font-mono">{shortId(approval.runId)}</code><ArrowRight size={14} aria-hidden="true" />
                </Link>
                <span className="text-xs text-muted-foreground">Requested {formatRelative(approval.createdAt, now)}</span>
              </div>
              <ApprovalCard
                approval={approval}
                title="Publication approval"
                meta={`Expires ${formatAbsolute(approval.expiresAt)}`}
                onDecided={() => void approvals.refresh()}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
