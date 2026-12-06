import { useEffect } from "react";
import { useLocation } from "react-router";
import { cn } from "@agentflow/ui";
import { CodeBlock } from "../components/CodeBlock.js";
import { container, lede, section, sectionTitle } from "../lib/ui.js";

const ic = "font-mono text-[12.5px] text-foreground";
/** Numbered steps: the counter draws "01", "02"… in a hairline circle. */
const stepItem =
  "relative grid gap-3 pl-12 [counter-increment:step] before:absolute before:left-0 before:top-0 before:flex before:size-7 before:items-center before:justify-center before:rounded-full before:border before:border-border before:font-mono before:text-[11px] before:text-muted-foreground before:content-[counter(step,decimal-leading-zero)]";

// README §13–14, condensed. Commands are copied verbatim; README stays authoritative.

const TOKEN_GENERATOR = `node -e "const c=require('crypto');const t=c.randomBytes(32).toString('hex');console.log('token:',t);console.log(JSON.stringify([{id:'local-owner',tokenHash:c.createHash('sha256').update(t).digest('hex'),roles:['research-reviewer','operator']}]))"
$env:AGENTFLOW_AUTH_CREDENTIALS = '<JSON array printed above>'`;

const SECTIONS = [
  { id: "run-locally", title: "Run it locally" },
  { id: "use-it", title: "Run the reference workflow" },
  { id: "tests", title: "Run the tests" },
  { id: "evaluation", title: "Reproduce the evidence" },
] as const;

export function Docs() {
  const { hash } = useLocation();
  useEffect(() => {
    if (!hash) return;
    document.getElementById(decodeURIComponent(hash.slice(1)))?.scrollIntoView();
  }, [hash]);

  return (
    <div>
      <header className={cn(container, "pb-12 pt-16 md:pt-20")}>
        <h1 className="text-display text-[44px] md:text-[56px]">Docs</h1>
        <p className={cn(lede, "mt-5")}>
          From a clean checkout to a run that survives a killed worker. Requires Node.js 24 or later, pnpm 11.9 or later, and
          Docker for PostgreSQL 17 and Redis 7. Commands are written for PowerShell; the README has the full reference.
        </p>
        <nav aria-label="On this page" className="mt-8">
          <ol className="m-0 flex list-none flex-wrap gap-2 p-0">
            {SECTIONS.map((entry, index) => (
              <li key={entry.id}>
                <a href={`#${entry.id}`} className="inline-flex items-center gap-2 rounded-full border border-border px-3 py-1 text-[13px] transition-colors hover:border-foreground">
                  <span className="font-mono text-[11px] text-muted-foreground">{String(index + 1).padStart(2, "0")}</span>
                  {entry.title}
                </a>
              </li>
            ))}
          </ol>
        </nav>
      </header>

      <section id="run-locally" className={cn(section, "scroll-mt-16")} aria-labelledby="run-locally-title">
        <div className={container}>
        <h2 id="run-locally-title" className={sectionTitle}>
          Run it locally
        </h2>
        <ol className="m-0 mt-10 flex list-none flex-col gap-10 p-0 [counter-reset:step]">
          <li className={stepItem}>
            <h3 className="pt-0.5 text-[16px] font-medium tracking-tight">Install and start PostgreSQL and Redis</h3>
            <p className="text-[14px] leading-relaxed text-muted-foreground">A fresh volume also creates the test and evaluation databases.</p>
            <CodeBlock
              label="Install, start the databases, copy the environment file"
              code={`pnpm install\ndocker compose up -d postgres redis\ncopy .env.example .env`}
            />
          </li>
          <li className={stepItem}>
            <h3 className="pt-0.5 text-[16px] font-medium tracking-tight">Create credentials</h3>
            <p className="text-[14px] leading-relaxed text-muted-foreground">
              The console signs in with a password; the CLI and runners use a bearer token, provisioned as its SHA-256 hash.
              The API starts once either is set: <code className={ic}>AGENTFLOW_ADMIN_PASSWORD</code> or a credential in{" "}
              <code className={ic}>AGENTFLOW_AUTH_CREDENTIALS</code>.
            </p>
            <CodeBlock label="Console password, in .env" code={`AGENTFLOW_ADMIN_PASSWORD="ChooseYourSecurePassword"\nAGENTFLOW_ADMIN_USERNAME="admin"`} />
            <CodeBlock label="Generate a bearer token and its hash" code={TOKEN_GENERATOR} />
          </li>
          <li className={stepItem}>
            <h3 className="pt-0.5 text-[16px] font-medium tracking-tight">Migrate</h3>
            <CodeBlock label="Apply the SQL migrations in order" code="pnpm db:migrate" />
          </li>
          <li className={stepItem}>
            <h3 className="pt-0.5 text-[16px] font-medium tracking-tight">Start the API, the worker and the console</h3>
            <p className="text-[14px] leading-relaxed text-muted-foreground">
              One terminal each. The console is at <code className={ic}>http://localhost:4173</code> and proxies <code className={ic}>/api</code> to the API
              on port 3000.
            </p>
            <CodeBlock label="Three terminals" code={`pnpm dev:api\npnpm dev:worker\npnpm dev:web`} />
          </li>
          <li className={stepItem}>
            <h3 className="pt-0.5 text-[16px] font-medium tracking-tight">Optional: a live provider</h3>
            <p className="text-[14px] leading-relaxed text-muted-foreground">
              Without a key, runs use the scripted provider: no cost, deterministic. A worker registers Gemini or Groq only when
              its key is set.
            </p>
            <CodeBlock
              label="Gemini or Groq keys, in .env"
              code={`GEMINI_API_KEY="your-gemini-api-key"\nGEMINI_MODEL="gemini-3.5-flash"\nGROQ_API_KEY="your-groq-api-key"\nGROQ_MODEL="openai/gpt-oss-120b"`}
            />
          </li>
        </ol>
        </div>
      </section>

      <section id="use-it" className={cn(section, "scroll-mt-16")} aria-labelledby="use-it-title">
        <div className={container}>
        <h2 id="use-it-title" className={sectionTitle}>
          Run the reference workflow
        </h2>
        <p className={cn(lede, "mt-4")}>
          From the console: New run, Cloud comparison, Scripted. From the terminal, the <code className={ic}>agentflow</code> CLI does the
          same over HTTP and exits with a code a script can act on.
        </p>
        <ol className="m-0 mt-10 flex list-none flex-col gap-10 p-0 [counter-reset:step]">
          <li className={stepItem}>
            <h3 className="pt-0.5 text-[16px] font-medium tracking-tight">Log in and start a run</h3>
            <CodeBlock
              label="Start and watch; the run stops at the approval gate (exit 12)"
              code={`"<token>" | pnpm agentflow login --token --url http://localhost:3000\n$version = pnpm --silent agentflow workflows reference -q\npnpm agentflow runs start $version --input input.json --watch`}
            />
          </li>
          <li className={stepItem}>
            <h3 className="pt-0.5 text-[16px] font-medium tracking-tight">Approve the exact payload</h3>
            <p className="text-[14px] leading-relaxed text-muted-foreground">The CLI recomputes the proposal's hashes and refuses to sign if they differ from the server's.</p>
            <CodeBlock label="Approve, then watch to the end" code={`pnpm agentflow approvals list\npnpm agentflow approvals approve <approval-id>\npnpm agentflow runs watch <run-id>`} />
          </li>
          <li className={stepItem}>
            <h3 className="pt-0.5 text-[16px] font-medium tracking-tight">Kill the worker mid-run</h3>
            <p className="text-[14px] leading-relaxed text-muted-foreground">
              Stop <code className={ic}>pnpm dev:worker</code> while a step runs, then start it again. The lease expires, the step is
              re-claimed at the next fencing epoch, and committed steps stay committed. <code className={ic}>runs history</code> shows the
              lease expiry and the retry.
            </p>
            <CodeBlock label="Inspect what happened" code={`pnpm agentflow runs history <run-id>\npnpm agentflow runs show <run-id>`} />
          </li>
          <li className={stepItem}>
            <h3 className="pt-0.5 text-[16px] font-medium tracking-tight">Resolve an UNKNOWN effect</h3>
            <p className="text-[14px] leading-relaxed text-muted-foreground">
              Only an <code className={ic}>operator</code> can, and nothing is resent: confirm the receiver's receipt, or fail the run.
            </p>
            <CodeBlock label="Reconcile" code={`pnpm agentflow tools reconcile <id> --succeeded --receiver <id> --receipt <file>\npnpm agentflow tools reconcile <id> --fail`} />
          </li>
        </ol>
        </div>
      </section>

      <section id="tests" className={cn(section, "scroll-mt-16")} aria-labelledby="tests-title">
        <div className={container}>
        <h2 id="tests-title" className={sectionTitle}>
          Run the tests
        </h2>
        <p className={cn(lede, "mt-4")}>
          Integration tests truncate <code className={ic}>agentflow_test</code> and refuse any database whose name does not end in{" "}
          <code className={ic}>_test</code>. Console smoke tests start their own isolated stack.
        </p>
        <div className="mt-8" />
        <CodeBlock
          label="Unit, integration, console smoke tests, typecheck"
          code={`pnpm exec vitest run tests/unit\npnpm test:integration\npnpm test:e2e\npnpm typecheck`}
        />
        </div>
      </section>

      <section id="evaluation" className={cn(section, "scroll-mt-16")} aria-labelledby="evaluation-title">
        <div className={container}>
        <h2 id="evaluation-title" className={sectionTitle}>
          Reproduce the evidence
        </h2>
        <p className={cn(lede, "mt-4")}>
          Real campaigns spawn separate API, worker and baseline processes and need PostgreSQL databases whose names end in{" "}
          <code className={ic}>_eval</code>. Each writes a manifest, raw events, the receiver ledger and a summary.
        </p>
        <ol className="m-0 mt-10 flex list-none flex-col gap-10 p-0 [counter-reset:step]">
          <li className={stepItem}>
            <h3 className="pt-0.5 text-[16px] font-medium tracking-tight">The acceptance demo</h3>
            <CodeBlock label="One run, two crash boundaries, a pending approval across restarts" code="pnpm eval:demo" />
          </li>
          <li className={stepItem}>
            <h3 className="pt-0.5 text-[16px] font-medium tracking-tight">The primary matrix and the A0 ablation</h3>
            <CodeBlock
              label="Measured campaigns"
              code={`node --import tsx packages/evaluation/src/real-runner.ts --systems B0,B1,A1 --scenarios E0,E1,E2,E3,E4,E5,E6,E7 --trials 5 --lease-ms 1000 --output evaluation-results/real-primary-matrix\nnode --import tsx packages/evaluation/src/real-runner.ts --systems A0 --scenarios E0,E5,E6 --trials 5 --lease-ms 1000 --output evaluation-results/real-a0-ablation`}
            />
          </li>
          <li className={stepItem}>
            <h3 className="pt-0.5 text-[16px] font-medium tracking-tight">DBOS and the multi-call workload</h3>
            <CodeBlock
              label="Reference and workload campaigns"
              code={`pnpm eval:dbos\npnpm eval:run --workload tool-research --systems A1,A1-nojournal,C1,C1-step,C2,DBOS --scenarios E0,E1,E2,E2B --trials 5`}
            />
          </li>
          <li className={stepItem}>
            <h3 className="pt-0.5 text-[16px] font-medium tracking-tight">The simulator</h3>
            <p className="text-[14px] leading-relaxed text-muted-foreground">Model output only. It is reported apart from the measured campaigns.</p>
            <CodeBlock
              label="Seeded simulator sweeps"
              code={`node --import tsx packages/evaluation/src/cli.ts --systems B0,B1,A0,A1 --scenarios E5 --trials 1000 --output evaluation-results/e5-safety-1000\nnode --import tsx packages/evaluation/src/cli.ts --systems A1 --scenarios E0,E1,E5 --granularity 1,2,4 --trials 100 --output evaluation-results/granularity-ablation`}
            />
          </li>
          <li className={stepItem}>
            <h3 className="pt-0.5 text-[16px] font-medium tracking-tight">Live providers</h3>
            <p className="text-[14px] leading-relaxed text-muted-foreground">Project the cost first, then run under a hard token ceiling.</p>
            <CodeBlock
              label="Dry run, then a capped live campaign"
              code={`node --import tsx packages/evaluation/src/real-runner.ts --provider groq --systems A1,DBOS,C1,C2 --scenarios E2,E2B,E8 --trials 30 --context minimal --dry-run\nnode --import tsx packages/evaluation/src/real-runner.ts --provider groq --systems A1,DBOS,C1,C2 --scenarios E2,E2B,E8 --trials 30 --context minimal --max-campaign-tokens 400000 --min-trial-interval-ms 2000`}
            />
          </li>
        </ol>
        </div>
      </section>
    </div>
  );
}
