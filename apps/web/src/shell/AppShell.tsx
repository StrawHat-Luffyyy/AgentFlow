import {
  Badge as UiBadge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  SectionLabel,
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
  cn,
  useSidebar,
} from "@agentflow/ui";
import {
  ArrowUpRight, BarChart3, ChevronDown, ChevronRight, ListChecks, LogOut, Moon, PanelLeftClose, PanelLeftOpen,
  Search, Settings, ShieldCheck, Sun, Workflow,
} from "lucide-react";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link, Outlet, useLocation } from "react-router";
import { api } from "../api.js";
import { BrandMark, Kbd, Tooltip, useTheme } from "../design/index.js";
import { usePolling, useSession } from "../lib/session.js";
import { CommandPalette } from "./CommandPalette.js";

const SIDEBAR_KEY = "agentflow.sidebar";

function readCollapsed(): boolean {
  try { return window.localStorage.getItem(SIDEBAR_KEY) === "collapsed"; } catch { return false; }
}

export interface Crumb { label: ReactNode; to?: string }

/** Pages publish their breadcrumbs through this event so the top bar stays in the shell. */
export function useBreadcrumbs(crumbs: Crumb[]) {
  const key = JSON.stringify(crumbs.map((crumb) => [String(crumb.label), crumb.to ?? ""]));
  useEffect(() => {
    window.dispatchEvent(new CustomEvent("agentflow:breadcrumbs", { detail: crumbs }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
}

const navGroups = [
  {
    label: "Modules",
    items: [
      { to: "/runs", label: "Runs", icon: ListChecks },
      { to: "/approvals", label: "Approvals", icon: ShieldCheck },
      { to: "/workflows", label: "Workflows", icon: Workflow },
      { to: "/usage", label: "Usage", icon: BarChart3 },
    ],
  },
  { label: "Workspace", items: [{ to: "/settings", label: "Settings", icon: Settings }] },
] as const;

function HealthIndicator() {
  // Readiness is public (no auth) and cheap; poll slowly.
  const ready = usePolling(() => api.ready(), [], 10_000);
  const ok = ready.data?.status === "ready" && !ready.error;
  const label = ready.loading ? "Checking services" : ok ? "All systems operational" : "Degraded";
  const detail = ready.loading
    ? "Checking API, database and queue…"
    : ok
      ? `API ok · database ${ready.data?.database ?? "ok"} · queue ${ready.data?.queue ?? "ok"}`
      : `API, database or queue is not responding${ready.error ? `: ${ready.error}` : ""}`;
  return (
    <Tooltip content={detail} side="bottom">
      <span
        className="health inline-flex h-8 items-center gap-2 rounded-full px-2.5 text-xs text-muted-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
        data-state={ready.loading ? "checking" : ok ? "ok" : "down"}
        role="status"
        aria-label={`${label}. ${detail}`}
        tabIndex={0}
      >
        <span
          aria-hidden="true"
          className={cn(
            "size-2 rounded-full",
            ready.loading ? "bg-border-strong" : ok ? "bg-foreground" : "border border-foreground bg-background",
          )}
        />
        <span className="hidden lg:inline">{label}</span>
      </span>
    </Tooltip>
  );
}

function UserMenu() {
  const { principal, signOut } = useSession();
  if (!principal) return null;
  const name = principal.username ?? principal.id;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className="inline-flex h-8 items-center gap-2 rounded-full border border-border bg-background pl-1 pr-2.5 text-[13px] outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={`Account menu for ${name}`}
      >
        <span className="flex size-6 items-center justify-center rounded-full bg-foreground text-[11px] font-medium text-background" aria-hidden="true">
          {name.charAt(0).toUpperCase()}
        </span>
        <span className="hidden max-w-32 truncate sm:inline">{name}</span>
        <ChevronDown size={14} aria-hidden="true" className="text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={6} className="w-60 rounded-xl">
        <DropdownMenuLabel className="font-normal">
          <div className="text-xs text-muted-foreground">Signed in as</div>
          <div className="truncate text-[13px] font-medium">{name}</div>
          <div className="mt-2 flex flex-wrap gap-1">
            {principal.roles.length === 0
              ? <span className="text-xs text-muted-foreground">No roles</span>
              : principal.roles.map((role) => <UiBadge key={role} variant="secondary" className="font-mono text-[11px] font-normal">{role}</UiBadge>)}
          </div>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link to="/settings"><Settings aria-hidden="true" />Settings</Link>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={signOut}>
          <LogOut aria-hidden="true" />Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function PrimarySidebar({ pending }: { pending: number }) {
  const { state, toggleSidebar } = useSidebar();
  const { pathname } = useLocation();
  const collapsed = state === "collapsed";
  return (
    <Sidebar collapsible="icon" aria-label="Primary" className="sidebar border-r border-sidebar-border">
      <SidebarHeader className="h-14 justify-center px-3">
        <Link to="/runs" className="flex items-center gap-2 rounded-md px-1 outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label="AgentFlow home">
          <BrandMark size={24} />
          <span className="truncate text-[15px] font-semibold leading-none tracking-[-0.03em] group-data-[collapsible=icon]:hidden"><span className="text-foreground">Agent</span><span className="text-muted-foreground">Flow</span></span>
        </Link>
      </SidebarHeader>
      <SidebarContent className="gap-0 px-1">
        {navGroups.map((group) => (
          <SidebarGroup key={group.label} className="py-1">
            <SectionLabel className="group-data-[collapsible=icon]:hidden">{group.label}</SectionLabel>
            <SidebarGroupContent>
              <SidebarMenu className="gap-0.5">
                {group.items.map(({ to, label, icon: Icon }) => {
                  const active = pathname === to || pathname.startsWith(`${to}/`);
                  return (
                    <SidebarMenuItem key={to}>
                      <SidebarMenuButton
                        asChild
                        isActive={active}
                        tooltip={label}
                        className={cn(
                          "nav-item group/nav h-8 rounded-lg text-[13px] text-sidebar-foreground/75 data-[active=true]:font-normal data-[active=true]:text-sidebar-foreground",
                          active && "is-active",
                        )}
                      >
                        <Link to={to} aria-current={active ? "page" : undefined}>
                          <Icon aria-hidden="true" />
                          <span className="nav-label flex-1 truncate">{label}</span>
                          {to === "/approvals" && pending > 0 && (
                            <span
                              className="nav-count rounded-full bg-foreground px-1.5 font-mono text-[10.5px] leading-4 text-background tabular group-data-[collapsible=icon]:hidden"
                              aria-label={`${pending} pending`}
                            >
                              {pending}
                            </span>
                          )}
                          <span
                            aria-hidden="true"
                            className="flex size-4 items-center justify-center rounded-[4px] border border-border text-muted-foreground opacity-0 transition-opacity group-hover/nav:opacity-100 group-data-[active=true]/nav:opacity-100 group-data-[collapsible=icon]:hidden"
                          >
                            <ArrowUpRight className="size-3" />
                          </span>
                        </Link>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        ))}
      </SidebarContent>
      <SidebarFooter className="px-2 pb-3">
        <Tooltip content={collapsed ? "Expand sidebar" : "Collapse sidebar"} side="right">
          <Button variant="ghost" size="icon" className="size-8 text-muted-foreground" onClick={toggleSidebar} aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}>
            {collapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
          </Button>
        </Tooltip>
      </SidebarFooter>
    </Sidebar>
  );
}

export function AppShell() {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [crumbs, setCrumbs] = useState<Crumb[]>([]);
  const { resolved, toggle } = useTheme();
  const location = useLocation();
  const approvals = usePolling(() => api.listApprovals(), [], 5_000);
  const pending = approvals.data?.approvals.length ?? 0;
  const refreshApprovals = approvals.refresh;
  useEffect(() => {
    const onChanged = () => void refreshApprovals();
    window.addEventListener("agentflow:approvals-changed", onChanged);
    return () => window.removeEventListener("agentflow:approvals-changed", onChanged);
  }, [refreshApprovals]);

  const onSidebarOpenChange = useCallback((open: boolean) => {
    try { window.localStorage.setItem(SIDEBAR_KEY, open ? "expanded" : "collapsed"); } catch { /* optional */ }
    setCollapsed(!open);
  }, []);

  useEffect(() => {
    const onCrumbs = (event: Event) => setCrumbs((event as CustomEvent<Crumb[]>).detail);
    window.addEventListener("agentflow:breadcrumbs", onCrumbs);
    return () => window.removeEventListener("agentflow:breadcrumbs", onCrumbs);
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => { setPaletteOpen(false); }, [location.pathname]);

  return (
    <SidebarProvider open={!collapsed} onOpenChange={onSidebarOpenChange} className="shell">
      <a
        className="sr-only z-50 rounded-md bg-foreground px-3 py-2 text-background focus:not-sr-only focus:fixed focus:left-3 focus:top-3"
        href="#main"
      >
        Skip to content
      </a>
      <PrimarySidebar pending={pending} />

      <div className="flex min-w-0 flex-1 flex-col bg-background">
        <header className="topbar sticky top-0 z-20 flex h-14 items-center gap-3 bg-background/90 px-4 backdrop-blur md:px-8">
          <SidebarTrigger className="size-8 md:hidden" aria-label="Open navigation" />
          <nav className="min-w-0 flex-1" aria-label="Breadcrumb">
            <ol className="flex min-w-0 items-center gap-1 text-[13px] text-muted-foreground">
              {crumbs.map((crumb, index) => (
                <li key={index} className="flex min-w-0 items-center gap-1">
                  {index > 0 && <ChevronRight size={14} aria-hidden="true" className="shrink-0 text-border-strong" />}
                  {crumb.to && index < crumbs.length - 1
                    ? <Link to={crumb.to} className="truncate hover:text-foreground">{crumb.label}</Link>
                    : <span className="truncate text-foreground" aria-current={index === crumbs.length - 1 ? "page" : undefined}>{crumb.label}</span>}
                </li>
              ))}
            </ol>
          </nav>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              className="hidden h-8 w-64 items-center gap-2 rounded-lg border border-border bg-background px-2.5 text-[13px] text-muted-foreground outline-none transition-colors hover:border-border-strong focus-visible:ring-2 focus-visible:ring-ring md:flex"
              onClick={() => setPaletteOpen(true)}
              aria-label="Open command palette (Ctrl+K)"
            >
              <Search size={14} aria-hidden="true" />
              <span className="flex-1 text-left">Search or jump to…</span>
              <Kbd>Ctrl K</Kbd>
            </button>
            <Button variant="ghost" size="icon" className="size-8 md:hidden" onClick={() => setPaletteOpen(true)} aria-label="Open command palette">
              <Search />
            </Button>
            <HealthIndicator />
            <Tooltip content={resolved === "dark" ? "Light theme" : "Dark theme"} side="bottom">
              <Button variant="ghost" size="icon" className="size-8" onClick={toggle} aria-label={resolved === "dark" ? "Switch to light theme" : "Switch to dark theme"}>
                {resolved === "dark" ? <Sun /> : <Moon />}
              </Button>
            </Tooltip>
            <UserMenu />
          </div>
        </header>

        {/* Keyed by path: each page fades in (CSS only; the global reduced-motion rule turns it off). */}
        <main
          key={location.pathname}
          id="main"
          className="main min-w-0 flex-1 outline-none animate-in fade-in-0 slide-in-from-bottom-1 duration-200 ease-out"
          tabIndex={-1}
        >
          <Outlet />
        </main>
      </div>

      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />
    </SidebarProvider>
  );
}
