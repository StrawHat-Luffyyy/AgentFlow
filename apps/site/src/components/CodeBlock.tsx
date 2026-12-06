import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";

type CopyState = "idle" | "copied" | "failed";

export function CodeBlock({ code, label }: { code: string; label: string }) {
  const [state, setState] = useState<CopyState>("idle");
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setState("copied");
    } catch {
      setState("failed");
    }
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState("idle"), 2000);
  }

  return (
    <figure className="m-0 overflow-hidden rounded-xl border border-border bg-muted/40">
      <figcaption className="flex items-center justify-between gap-3 border-b border-border px-4 py-2 text-xs text-muted-foreground">
        <span className="truncate">{label}</span>
        <button
          type="button"
          onClick={copy}
          aria-live="polite"
          className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground outline-none transition-colors hover:bg-background hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          {state === "copied" ? <Check className="size-3.5" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
          {state === "copied" ? "Copied" : state === "failed" ? "Copy failed: select the text" : "Copy"}
        </button>
      </figcaption>
      <pre tabIndex={0} className="m-0 overflow-x-auto p-4 font-mono text-[12.5px] leading-relaxed text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        <code>{code}</code>
      </pre>
    </figure>
  );
}
