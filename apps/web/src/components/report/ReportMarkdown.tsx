import { cn } from "@agentflow/ui";
import { Info } from "lucide-react";
import type { ComponentProps } from "react";
import Markdown, { type Components } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import { CopyButton } from "../../design/index.js";

// Loaded on demand (see ReportBody): react-markdown and the highlighter stay out of the main chunk.

interface HastNode { type: string; value?: string; children?: HastNode[] }

function hastText(node: HastNode | undefined): string {
  if (!node) return "";
  if (node.type === "text") return node.value ?? "";
  return (node.children ?? []).map(hastText).join("");
}

function languageOf(node: HastNode | undefined): string | null {
  const code = node?.children?.find((child) => (child as { tagName?: string }).tagName === "code") as
    { properties?: { className?: unknown } } | undefined;
  const classes = code?.properties?.className;
  const match = Array.isArray(classes) ? classes.map(String).find((name) => name.startsWith("language-")) : undefined;
  return match ? match.slice("language-".length) : null;
}

const components: Components = {
  // Fenced code: bordered, scrolls horizontally inside itself only, with a copy action.
  pre({ node, children }) {
    const text = hastText(node as HastNode | undefined).replace(/\n$/, "");
    const language = languageOf(node as HastNode | undefined);
    return (
      <div className="report-code not-prose my-5 overflow-hidden rounded-lg border border-border bg-muted/50">
        <div className="flex h-8 items-center justify-between border-b border-border px-3">
          <span className="font-mono text-[11px] text-muted-foreground">{language ?? "text"}</span>
          <span className="print:hidden"><CopyButton text={text} label="Copy code" /></span>
        </div>
        <pre tabIndex={0} className="m-0 overflow-x-auto p-4 font-mono text-xs leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
          {children}
        </pre>
      </div>
    );
  },
  // Blockquotes in reports are notices ("Evaluation artifact only…"): render them as a quiet callout.
  blockquote({ children }) {
    return (
      <aside className="report-callout not-prose my-5 flex gap-3 rounded-lg border border-border bg-muted/50 px-4 py-3 text-[13px] leading-relaxed text-subtle-foreground" role="note">
        <Info size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-muted-foreground" />
        <div className="min-w-0 [&_p]:m-0">{children}</div>
      </aside>
    );
  },
  table({ children }) {
    return <div className="report-table my-5 overflow-x-auto"><table className="my-0">{children}</table></div>;
  },
  // Reports are model output. Loading an image would send whatever the model put in its URL to that
  // server, so the address is shown as text instead.
  img({ alt, src }) {
    return <span className="break-all text-muted-foreground">[Image not loaded: {alt ? `${alt}, ` : ""}{String(src ?? "")}]</span>;
  },
  a({ children, href }) {
    return <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>;
  },
};

export default function ReportMarkdown({ content, className }: { content: string; className?: string } & Pick<ComponentProps<"div">, "id">) {
  return (
    <div className={cn("report-prose prose prose-sm max-w-none", className)}>
      <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[[rehypeHighlight, { detect: false }]]} components={components}>
        {content}
      </Markdown>
    </div>
  );
}
