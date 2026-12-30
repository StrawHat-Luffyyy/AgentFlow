import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle, cn } from "@agentflow/ui";
import { ChevronDown, ChevronRight, Play } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ComponentProps, type FormEvent } from "react";
import { api, ApiError, type ProviderAvailability, type WorkflowSummary, type WorkflowVersionSummary } from "./api.js";
import {
  budgetFromText, deadlineMsFromMinutes, LIVE_PROVIDERS, liveProviderLabel, parseRunInput, readiness, referenceTemplate,
  SCRIPTED_PROVIDER, selectedVersionFor, type LiveProviderName,
} from "./new-run.js";
import { Button, InlineAlert } from "./design/index.js";

const REFERENCE = "reference";
const AVAILABILITY_POLL_MS = 5_000;

type Mode = "scripted" | "live";

function errorMessage(cause: unknown): string {
  if (cause instanceof ApiError) {
    if (cause.status === 0) return "AgentFlow API is unreachable";
    if (cause.status === 404) return "That workflow version no longer exists";
    return cause.message;
  }
  return cause instanceof Error ? cause.message : "Could not start the run";
}

export function NewRunDrawer({
  open,
  onClose,
  onStarted,
  onSessionExpired,
  initialWorkflowId,
}: {
  open: boolean;
  /** Preselects this workflow each time the drawer opens (e.g. from the Workflows page). */
  initialWorkflowId?: string;
  onClose: () => void;
  onStarted: (runId: string) => void;
  onSessionExpired: () => void;
}) {
  const ids = { title: useId(), workflow: useId(), version: useId(), provider: useId(), model: useId(), input: useId(), inputError: useId(), key: useId(), deadline: useId(), maxTokens: useId(), maxCost: useId() };

  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const [workflowId, setWorkflowId] = useState<string>(REFERENCE);
  const [loadedVersions, setLoadedVersions] = useState<{ workflowId: string; versions: WorkflowVersionSummary[] } | null>(null);
  const [versionId, setVersionId] = useState<string>("");
  const [mode, setMode] = useState<Mode>("scripted");
  const [liveProviderName, setLiveProviderName] = useState<LiveProviderName>(LIVE_PROVIDERS[0].name);
  const [model, setModel] = useState<string>(LIVE_PROVIDERS[0].fallbackModel);
  const [availability, setAvailability] = useState<ProviderAvailability | null>(null);
  const [inputText, setInputText] = useState(() => referenceTemplate(new Date()));
  const [inputDirty, setInputDirty] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [creationKey, setCreationKey] = useState("");
  const [deadline, setDeadline] = useState("5");
  const [maxTokens, setMaxTokens] = useState("");
  const [maxCost, setMaxCost] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isReference = workflowId === REFERENCE;
  const template = useCallback(() => (workflowId === REFERENCE ? referenceTemplate(new Date()) : "{}"), [workflowId]);

  // The parent re-renders every second; keep the callback stable so effects below don't refire.
  const sessionExpired = useRef(onSessionExpired);
  sessionExpired.current = onSessionExpired;
  const handleFailure = useCallback((cause: unknown) => {
    if (cause instanceof ApiError && cause.status === 401) {
      sessionExpired.current();
      return;
    }
    setError(errorMessage(cause));
  }, []);

  // Reset transient state each time the drawer opens; workflows may have changed meanwhile.
  useEffect(() => {
    if (!open) return;
    setError(null);
    setSubmitting(false);
    if (initialWorkflowId) setWorkflowId(initialWorkflowId);
    // Fresh timestamped publication target per opening unless the user edited the input.
    if (!inputDirty) setInputText(template());
    api.listWorkflows().then((body) => setWorkflows(body.workflows)).catch(handleFailure);
    // Intentionally runs only when the drawer opens, not on every input edit.
  }, [open, handleFailure, initialWorkflowId]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const load = () => api.runtimeProviders()
      .then((body) => { if (!cancelled) setAvailability(body); })
      .catch((cause: unknown) => {
        if (cause instanceof ApiError && cause.status === 401) sessionExpired.current();
        else if (!cancelled) setAvailability(null);
      });
    void load();
    const timer = window.setInterval(() => void load(), AVAILABILITY_POLL_MS);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [open]);

  useEffect(() => {
    setLoadedVersions(null);
    setVersionId("");
    if (!open || isReference) return;
    let cancelled = false;
    api.getWorkflow(workflowId).then((detail) => {
      if (cancelled) return;
      const sorted = [...detail.versions].sort((a, b) => b.version - a.version);
      setLoadedVersions({ workflowId, versions: sorted });
      setVersionId(sorted[0]?.id ?? "");
    }).catch((cause: unknown) => { if (!cancelled) handleFailure(cause); });
    return () => { cancelled = true; };
  }, [open, isReference, workflowId, handleFailure]);

  useEffect(() => {
    if (!inputDirty) setInputText(template());
  }, [template, inputDirty]);

  const liveModels = useMemo(() => {
    const advertised = availability?.providers.find((provider) => provider.name === liveProviderName)?.models ?? [];
    const fallback = LIVE_PROVIDERS.find((provider) => provider.name === liveProviderName)!.fallbackModel;
    return advertised.length > 0 ? advertised : [fallback];
  }, [availability, liveProviderName]);
  useEffect(() => {
    if (!liveModels.includes(model)) setModel(liveModels[0]!);
  }, [liveModels, model]);

  const versions = loadedVersions?.workflowId === workflowId ? loadedVersions.versions : [];
  const selectedVersion = selectedVersionFor(workflowId, loadedVersions, versionId);
  const required = isReference ? [mode === "live" ? liveProviderName : SCRIPTED_PROVIDER] : selectedVersion?.providers ?? [];
  const ready = readiness(required, availability);
  const parsedInput = parseRunInput(inputText);
  const parsedDeadline = deadlineMsFromMinutes(deadline);
  const parsedMaxTokens = budgetFromText(maxTokens, "tokens");
  const parsedMaxCost = budgetFromText(maxCost, "usd");
  const keyTooLong = creationKey.trim().length > 200;
  const missingVersion = !isReference && !selectedVersion;
  const canStart = parsedInput.ok && parsedDeadline.ok && parsedMaxTokens.ok && parsedMaxCost.ok && !keyTooLong && !ready.blocking && !missingVersion && !submitting;
  const liveProvider = isReference
    ? (mode === "live" ? liveProviderName : undefined)
    : (selectedVersion?.providers ?? []).find((name) => name !== SCRIPTED_PROVIDER);
  const liveLabel = liveProviderLabel(liveProvider);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!canStart || !parsedInput.ok || !parsedDeadline.ok || !parsedMaxTokens.ok || !parsedMaxCost.ok) return;
    setSubmitting(true);
    setError(null);
    try {
      const workflowVersionId = isReference
        ? (await api.setupReference(mode === "live" ? { mode: "live", provider: liveProviderName, model } : { mode: "scripted" })).workflowVersionId
        : versionId;
      const run = await api.createRun({
        workflowVersionId,
        input: parsedInput.value,
        deadlineMs: parsedDeadline.value,
        ...(creationKey.trim() ? { creationKey: creationKey.trim() } : {}),
        ...(parsedMaxTokens.value === undefined ? {} : { maxTokens: parsedMaxTokens.value }),
        ...(parsedMaxCost.value === undefined ? {} : { maxCostUsd: parsedMaxCost.value }),
      });
      setInputDirty(false);
      setCreationKey("");
      onStarted(run.id);
      onClose();
    } catch (cause) {
      if (isReference && cause instanceof ApiError && cause.status === 404) setError("The reference workflow is not installed on this server");
      else handleFailure(cause);
    } finally {
      setSubmitting(false);
    }
  }

  const readinessDot = ready.state === "ok" ? "bg-foreground" : ready.state === "unknown" ? "bg-border-strong" : ready.state === "warn-no-workers" ? "border border-foreground bg-background" : "bg-destructive";

  return (
    <Sheet open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <SheetContent side="right" className="flex w-full flex-col gap-0 p-0 sm:max-w-[520px]" aria-labelledby={ids.title}>
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={(event) => void submit(event)} noValidate>
          <SheetHeader className="gap-1 border-b border-border px-6 py-5">
            <SheetTitle id={ids.title} className="type-display text-xl">New run</SheetTitle>
            <SheetDescription className="text-[13px]">Start the reference workflow or any published version. The run is created in PostgreSQL before anything executes.</SheetDescription>
          </SheetHeader>

          <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-6 py-5">
            <div className={fieldClass}>
              <label htmlFor={ids.workflow} className={labelClass}>Workflow</label>
              <NativeSelect id={ids.workflow} value={workflowId} onChange={(event) => setWorkflowId(event.target.value)}>
                <option value={REFERENCE}>Cloud comparison (reference)</option>
                {workflows.filter((workflow) => !workflow.name.startsWith("cloud-comparison-")).map((workflow) => (
                  <option key={workflow.id} value={workflow.id} disabled={workflow.latestVersion === null}>
                    {workflow.name}{workflow.latestVersion === null ? " · no versions" : ` · v${workflow.latestVersion}`}
                  </option>
                ))}
              </NativeSelect>
            </div>

            {isReference ? (
              <fieldset className={fieldClass}>
                <legend className={cn(labelClass, "mb-1.5")}>Execution mode</legend>
                <div className="grid grid-cols-2 gap-2" role="radiogroup">
                  {([
                    ["scripted", "Scripted", "Deterministic evaluation provider · no API key, no cost"],
                    ["live", "Live", "Real provider calls (Gemini or Groq) · uses tokens"],
                  ] as const).map(([value, label, help]) => (
                    <label
                      key={value}
                      className={cn(
                        "flex cursor-pointer flex-col gap-1 rounded-xl border p-3 transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
                        mode === value ? "border-foreground bg-background" : "border-border hover:border-border-strong",
                      )}
                    >
                      <input className="sr-only" type="radio" name="mode" value={value} checked={mode === value} onChange={() => setMode(value)} />
                      <span className="flex items-center gap-2 text-[13px] font-medium">
                        <span aria-hidden="true" className={cn("size-3 rounded-full border", mode === value ? "border-[4px] border-foreground" : "border-border-strong")} />
                        {label}
                      </span>
                      <span className="text-xs leading-snug text-muted-foreground">{help}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
            ) : (
              <div className={fieldClass}>
                <label htmlFor={ids.version} className={labelClass}>Version</label>
                <NativeSelect id={ids.version} value={versionId} onChange={(event) => setVersionId(event.target.value)} disabled={versions.length === 0}>
                  {versions.length === 0 && <option value="">Loading versions…</option>}
                  {versions.map((version) => (
                    <option key={version.id} value={version.id}>
                      v{version.version} · {version.stepCount} steps · {version.providers.length ? version.providers.join(", ") : "no LLM"}
                    </option>
                  ))}
                </NativeSelect>
                <span className={helpClass}>Provider and model are fixed by the version's definition.</span>
              </div>
            )}

            {isReference && mode === "live" && (
              <div className="grid gap-4 sm:grid-cols-2">
                <div className={fieldClass}>
                  <label htmlFor={ids.provider} className={labelClass}>Provider</label>
                  <NativeSelect id={ids.provider} value={liveProviderName}
                    onChange={(event) => setLiveProviderName(event.target.value as LiveProviderName)}>
                    {LIVE_PROVIDERS.map((provider) => <option key={provider.name} value={provider.name}>{provider.label}</option>)}
                  </NativeSelect>
                </div>
                <div className={fieldClass}>
                  <label htmlFor={ids.model} className={labelClass}>Model</label>
                  <NativeSelect id={ids.model} value={model} onChange={(event) => setModel(event.target.value)}>
                    {liveModels.map((name) => <option key={name} value={name}>{name}</option>)}
                  </NativeSelect>
                </div>
              </div>
            )}

            <p className="flex items-center gap-2 rounded-lg bg-muted/60 px-3 py-2 text-xs text-subtle-foreground" role="status" aria-live="polite">
              <span className={cn("size-2 shrink-0 rounded-full", readinessDot)} aria-hidden="true" />
              {ready.message}
            </p>

            <div className={fieldClass}>
              <div className="flex items-center justify-between gap-2">
                <label htmlFor={ids.input} className={labelClass}>Input (JSON)</label>
                <button type="button" className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline" onClick={() => { setInputText(template()); setInputDirty(false); }}>
                  Reset to template
                </button>
              </div>
              <textarea
                id={ids.input}
                className={cn(
                  "min-h-56 w-full resize-y rounded-lg border bg-muted/40 px-3 py-2.5 font-mono text-xs leading-relaxed outline-none transition-[border-color,box-shadow] focus:border-foreground focus:ring-[3px] focus:ring-ring/10 focus-visible:outline-none",
                  parsedInput.ok ? "border-input" : "border-destructive",
                )}
                value={inputText}
                spellCheck={false}
                rows={12}
                aria-invalid={!parsedInput.ok}
                aria-describedby={ids.inputError}
                onChange={(event) => { setInputText(event.target.value); setInputDirty(true); }}
              />
              <span id={ids.inputError} className={parsedInput.ok ? helpClass : errorClass} aria-live="polite">
                {parsedInput.ok ? "Must be a JSON object." : parsedInput.error}
              </span>
            </div>

            <button type="button" className="flex w-fit items-center gap-1 text-[13px] font-medium text-foreground" aria-expanded={advanced} onClick={() => setAdvanced((value) => !value)}>
              {advanced ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
              Advanced
            </button>
            {advanced && (
              <div className="grid gap-4 sm:grid-cols-2">
                <div className={fieldClass}>
                  <label htmlFor={ids.key} className={labelClass}>Creation key</label>
                  <input id={ids.key} className={inputClass} value={creationKey} maxLength={200}
                    placeholder="Optional — repeats return the same run" onChange={(event) => setCreationKey(event.target.value)} />
                </div>
                <div className={fieldClass}>
                  <label htmlFor={ids.deadline} className={labelClass}>Deadline (minutes)</label>
                  <input id={ids.deadline} className={inputClass} inputMode="numeric" value={deadline}
                    aria-invalid={!parsedDeadline.ok} onChange={(event) => setDeadline(event.target.value)} />
                  {!parsedDeadline.ok && <span className={errorClass}>{parsedDeadline.error}</span>}
                </div>
                <div className={fieldClass}>
                  <label htmlFor={ids.maxTokens} className={labelClass}>Token budget</label>
                  <input id={ids.maxTokens} className={inputClass} inputMode="numeric" value={maxTokens}
                    placeholder="Optional — billed input + output tokens" aria-invalid={!parsedMaxTokens.ok}
                    onChange={(event) => setMaxTokens(event.target.value)} />
                  {!parsedMaxTokens.ok && <span className={errorClass}>{parsedMaxTokens.error}</span>}
                </div>
                <div className={fieldClass}>
                  <label htmlFor={ids.maxCost} className={labelClass}>Cost budget (USD)</label>
                  <input id={ids.maxCost} className={inputClass} inputMode="decimal" value={maxCost}
                    placeholder="Optional — needs configured model prices" aria-invalid={!parsedMaxCost.ok}
                    onChange={(event) => setMaxCost(event.target.value)} />
                  {!parsedMaxCost.ok && <span className={errorClass}>{parsedMaxCost.error}</span>}
                </div>
              </div>
            )}

            {error && <InlineAlert>{error}</InlineAlert>}
          </div>

          <SheetFooter className="flex-row justify-end gap-2 border-t border-border px-6 py-4">
            <Button type="button" variant="secondary" onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="primary" loading={submitting} disabled={!canStart} icon={<Play />}>
              {liveLabel ? `Start live run · ${liveLabel}` : "Start run"}
            </Button>
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  );
}

const fieldClass = "flex min-w-0 flex-col gap-1.5";
const labelClass = "text-[13px] font-medium";
const helpClass = "text-xs text-muted-foreground";
const errorClass = "text-xs text-destructive";
const inputClass =
  "h-8 w-full rounded-lg border border-input bg-background px-2.5 text-[13px] outline-none transition-[border-color,box-shadow] placeholder:text-muted-foreground hover:border-border-strong focus:border-foreground focus:ring-[3px] focus:ring-ring/10 focus-visible:outline-none aria-[invalid=true]:border-destructive";

/** Native <select> (robust with keyboard and form tooling), restyled to match the shadcn controls. */
function NativeSelect({ className, children, ...rest }: ComponentProps<"select">) {
  return (
    <div className="relative">
      <select
        className={cn(inputClass, "cursor-pointer appearance-none pr-8 disabled:cursor-not-allowed disabled:opacity-60", className)}
        {...rest}
      >
        {children}
      </select>
      <ChevronDown aria-hidden="true" size={14} className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
    </div>
  );
}
