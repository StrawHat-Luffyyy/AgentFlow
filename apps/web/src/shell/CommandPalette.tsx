import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@agentflow/ui";
import { ArrowRight, BarChart3, ListChecks, Moon, Plus, Settings, ShieldCheck, Workflow } from "lucide-react";
import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { api, type RunSummary } from "../api.js";
import { StatusPill, useTheme } from "../design/index.js";
import { formatRelative, shortId } from "../lib/format.js";

interface Command {
  id: string;
  group: "Runs" | "Navigate" | "Actions";
  label: ReactNode;
  keywords: string;
  icon: ReactNode;
  hint?: ReactNode;
  run: () => void;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Ctrl/Cmd+K: jump to a run by ID prefix or workflow name, go to a page, or run a quick action. */
export function CommandPalette({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const navigate = useNavigate();
  const { toggle, resolved } = useTheme();
  const [query, setQuery] = useState("");
  const [runs, setRuns] = useState<RunSummary[]>([]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    api.listRuns().then((body) => setRuns(body.runs)).catch(() => setRuns([]));
  }, [open]);

  const go = (path: string) => () => { onOpenChange(false); navigate(path); };

  // Our own matching (run ID prefixes, full UUIDs), so cmdk's fuzzy filter is off.
  const commands = useMemo<Command[]>(() => {
    const needle = query.trim().toLowerCase();
    const runCommands: Command[] = runs
      .filter((run) => !needle || run.id.startsWith(needle) || run.workflowName.toLowerCase().includes(needle))
      .slice(0, needle ? 8 : 5)
      .map((run) => ({
        id: `run:${run.id}`,
        group: "Runs",
        label: <><code className="font-mono text-xs text-muted-foreground">{shortId(run.id)}</code><span className="truncate">{run.workflowName}</span></>,
        keywords: `${run.id} ${run.workflowName}`,
        icon: <ListChecks />,
        hint: <><StatusPill value={run.publicStatus} size="sm" /><span className="text-xs text-muted-foreground">{formatRelative(run.createdAt, Date.now())}</span></>,
        run: go(`/runs/${run.id}`),
      }));
    if (UUID.test(needle) && !runs.some((run) => run.id === needle)) {
      runCommands.unshift({
        id: `run:${needle}`, group: "Runs", label: <>Open run <code className="font-mono text-xs">{shortId(needle)}</code></>, keywords: needle,
        icon: <ArrowRight />, run: go(`/runs/${needle}`),
      });
    }
    const pages: Command[] = [
      { id: "nav:runs", group: "Navigate", label: "Runs", keywords: "runs list", icon: <ListChecks />, run: go("/runs") },
      { id: "nav:approvals", group: "Navigate", label: "Approvals", keywords: "approvals review pending", icon: <ShieldCheck />, run: go("/approvals") },
      { id: "nav:workflows", group: "Navigate", label: "Workflows", keywords: "workflows versions", icon: <Workflow />, run: go("/workflows") },
      { id: "nav:usage", group: "Navigate", label: "Usage", keywords: "usage tokens cost", icon: <BarChart3 />, run: go("/usage") },
      { id: "nav:settings", group: "Navigate", label: "Settings", keywords: "settings preferences", icon: <Settings />, run: go("/settings") },
    ];
    const actions: Command[] = [
      { id: "act:new", group: "Actions", label: "Start a new run", keywords: "new run start create", icon: <Plus />, run: go("/runs?new=1") },
      { id: "act:theme", group: "Actions", label: `Switch to ${resolved === "dark" ? "light" : "dark"} theme`, keywords: "theme dark light toggle appearance", icon: <Moon />, run: () => { toggle(); onOpenChange(false); } },
    ];
    const matches = (command: Command) => !needle || command.keywords.includes(needle) || String(command.label).toLowerCase().includes(needle);
    return [...runCommands, ...pages.filter(matches), ...actions.filter(matches)];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, runs, resolved]);

  const groups = (["Runs", "Navigate", "Actions"] as const)
    .map((group) => ({ group, items: commands.filter((command) => command.group === group) }))
    .filter(({ items }) => items.length > 0);

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Command palette"
      description="Search runs, pages and actions"
      className="top-[18%] translate-y-0 rounded-xl sm:max-w-xl"
      shouldFilter={false}
      showCloseButton={false}
    >
      <CommandInput
        aria-label="Search runs, pages and actions"
        placeholder="Run ID prefix, workflow name, page or action…"
        value={query}
        onValueChange={setQuery}
      />
      <CommandList className="max-h-[min(420px,60vh)]">
        <CommandEmpty>No matches. Paste a full run ID to open it directly.</CommandEmpty>
        {groups.map(({ group, items }, index) => (
          <Fragment key={group}>
            {index > 0 && <CommandSeparator />}
            <CommandGroup heading={group}>
              {items.map((command) => (
                <CommandItem key={command.id} value={command.id} onSelect={command.run} className="gap-2.5 rounded-lg py-2 text-[13px]">
                  <span className="flex text-muted-foreground [&_svg]:size-4" aria-hidden="true">{command.icon}</span>
                  <span className="flex min-w-0 flex-1 items-center gap-2">{command.label}</span>
                  {command.hint && <span className="flex shrink-0 items-center gap-2">{command.hint}</span>}
                </CommandItem>
              ))}
            </CommandGroup>
          </Fragment>
        ))}
      </CommandList>
    </CommandDialog>
  );
}
