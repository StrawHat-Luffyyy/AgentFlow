import { Suspense, lazy, type ReactNode } from "react";
import { BrowserRouter, Navigate, Route, Routes, useLocation } from "react-router";
import { BrandMark, ThemeProvider, ToastProvider, TooltipProvider } from "./design/index.js";
import { SessionProvider, useSession } from "./lib/session.js";
import { ChoosePasswordPage, ConfirmEmailPage, ForgotPasswordPage, SignUpPage } from "./pages/AccountPages.js";
import { LoginPage } from "./pages/LoginPage.js";
import { RunsPage } from "./pages/RunsPage.js";
import { AppShell } from "./shell/AppShell.js";

// Route-level code splitting: the runs list and login load first; heavier pages (the usage chart) load on demand.
const RunDetailPage = lazy(() => import("./pages/RunDetailPage.js").then((m) => ({ default: m.RunDetailPage })));
const ApprovalsPage = lazy(() => import("./pages/ApprovalsPage.js").then((m) => ({ default: m.ApprovalsPage })));
const SettingsPage = lazy(() => import("./pages/SettingsPage.js").then((m) => ({ default: m.SettingsPage })));
const ReportPrintPage = lazy(() => import("./pages/ReportPrintPage.js").then((m) => ({ default: m.ReportPrintPage })));
const UsagePage = lazy(() => import("./pages/UsagePage.js").then((m) => ({ default: m.UsagePage })));
const WorkflowsPage = lazy(() => import("./pages/WorkflowsPage.js").then((m) => ({ default: m.WorkflowsPage })));
const WorkflowDetailPage = lazy(() => import("./pages/WorkflowsPage.js").then((m) => ({ default: m.WorkflowDetailPage })));

function Lazy({ children }: { children: ReactNode }) {
  return <Suspense fallback={<div className="p-8" aria-busy="true" />}>{children}</Suspense>;
}

function RequireSession({ children }: { children: ReactNode }) {
  const { principal, checking } = useSession();
  const location = useLocation();
  if (checking) {
    return (
      <main className="grid min-h-svh place-items-center bg-background" aria-busy="true">
        <div className="flex flex-col items-center gap-3"><BrandMark size={28} /><p className="text-[13px] text-muted-foreground">Checking session…</p></div>
      </main>
    );
  }
  if (!principal) return <Navigate to="/login" replace state={{ from: `${location.pathname}${location.search}${location.hash}` }} />;
  return <>{children}</>;
}

/** /runs/new opens the New run drawer over the runs list; ?workflow=<id> preselects a workflow. */
function NewRunRedirect() {
  const params = new URLSearchParams(useLocation().search);
  params.set("new", "1");
  return <Navigate to={`/runs?${params.toString()}`} replace />;
}

export function App() {
  return (
    <ThemeProvider>
      <TooltipProvider delayDuration={400}>
        <ToastProvider>
          <SessionProvider>
            <BrowserRouter>
              <Routes>
                <Route path="/login" element={<LoginPage />} />
                {/* The API and pnpm reset-password write these addresses into links. */}
                <Route path="/sign-up" element={<SignUpPage />} />
                <Route path="/welcome" element={<ChoosePasswordPage purpose="sign-up" />} />
                <Route path="/forgot-password" element={<ForgotPasswordPage />} />
                <Route path="/reset-password" element={<ChoosePasswordPage purpose="reset" />} />
                <Route path="/confirm-email" element={<RequireSession><ConfirmEmailPage /></RequireSession>} />
                {/* Print-only report: signed in, but outside the app shell (also what the API renders to PDF). */}
                <Route path="/runs/:id/report" element={<RequireSession><Lazy><ReportPrintPage /></Lazy></RequireSession>} />
                <Route element={<RequireSession><AppShell /></RequireSession>}>
                  <Route index element={<Navigate to="/runs" replace />} />
                  <Route path="/runs" element={<RunsPage />} />
                  <Route path="/runs/new" element={<NewRunRedirect />} />
                  <Route path="/runs/:id" element={<Lazy><RunDetailPage /></Lazy>} />
                  <Route path="/approvals" element={<Lazy><ApprovalsPage /></Lazy>} />
                  <Route path="/workflows" element={<Lazy><WorkflowsPage /></Lazy>} />
                  <Route path="/workflows/:id" element={<Lazy><WorkflowDetailPage /></Lazy>} />
                  <Route path="/usage" element={<Lazy><UsagePage /></Lazy>} />
                  <Route path="/settings" element={<Lazy><SettingsPage /></Lazy>} />
                  <Route path="*" element={<Navigate to="/runs" replace />} />
                </Route>
              </Routes>
            </BrowserRouter>
          </SessionProvider>
        </ToastProvider>
      </TooltipProvider>
    </ThemeProvider>
  );
}
