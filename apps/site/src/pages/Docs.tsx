import { useEffect } from "react";
import { useLocation } from "react-router";
import { CodeBlock } from "../components/CodeBlock.js";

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
    <div className="docs-page">
      <header className="sheet docs-intro">
        <h1 className="form-title form-title--small">Docs</h1>
        <p className="form-lede">
          From a clean checkout to a run that survives a killed worker. Requires Node.js 24 or later, pnpm 11.9 or later, and
          Docker for PostgreSQL 17 and Redis 7. Commands are written for PowerShell; the README has the full reference.
        </p>
        <nav aria-label="On this page" className="docs-index">
          <ol>
            {SECTIONS.map((section) => (
              <li key={section.id}>
                <a href={`#${section.id}`}>{section.title}</a>
              </li>
            ))}
          </ol>
        </nav>
      </header>

      <section id="run-locally" className="sheet docs-section" aria-labelledby="run-locally-title">
        <h2 id="run-locally-title" className="sheet-title">
          Run it locally
        </h2>
        <ol className="fields">
          <li className="field">
            <h3>Install and start PostgreSQL and Redis</h3>
            <p>A fresh volume also creates the test and evaluation databases.</p>
            <CodeBlock
              label="Install, start the databases, copy the environment file"
              code={`pnpm install\ndocker compose up -d postgres redis\ncopy .env.example .env`}
            />
          </li>
          <li className="field">
            <h3>Create credentials</h3>
            <p>
              The console signs in with a password; the CLI and runners use a bearer token, provisioned as its SHA-256 hash.
              The API starts once either is set: <code>AGENTFLOW_ADMIN_PASSWORD</code> or a credential in{" "}
              <code>AGENTFLOW_AUTH_CREDENTIALS</code>.
            </p>
            <CodeBlock label="Console password, in .env" code={`AGENTFLOW_ADMIN_PASSWORD="ChooseYourSecurePassword"\nAGENTFLOW_ADMIN_USERNAME="admin"`} />
            <CodeBlock label="Generate a bearer token and its hash" code={TOKEN_GENERATOR} />
          </li>
          <li className="field">
            <h3>Migrate</h3>
            <CodeBlock label="Apply the SQL migrations in order" code="pnpm db:migrate" />
          </li>
          <li className="field">
            <h3>Start the API, the worker and the console</h3>
            <p>
              One terminal each. The console is at <code>http://localhost:4173</code> and proxies <code>/api</code> to the API
              on port 3000.
            </p>
            <CodeBlock label="Three terminals" code={`pnpm dev:api\npnpm dev:worker\npnpm dev:web`} />
          </li>
          <li className="field">
            <h3>Optional: a live provider</h3>
            <p>
              Without a key, runs use the scripted provider: no cost, deterministic. A worker registers Gemini or Groq only when
              its key is set.
            </p>
            <CodeBlock
              label="Gemini or Groq keys, in .env"
              code={`GEMINI_API_KEY="your-gemini-api-key"\nGEMINI_MODEL="gemini-3.5-flash"\nGROQ_API_KEY="your-groq-api-key"\nGROQ_MODEL="openai/gpt-oss-120b"`}
            />
          </li>
        </ol>
      </section>

      <section id="use-it" className="sheet docs-section" aria-labelledby="use-it-title">
        <h2 id="use-it-title" className="sheet-title">
          Run the reference workflow
        </h2>
        <p className="sheet-lede">
          From the console: New run, Cloud comparison, Scripted. From the terminal, the <code>agentflow</code> CLI does the
          same over HTTP and exits with a code a script can act on.
        </p>
        <ol className="fields">
          <li className="field">
            <h3>Log in and start a run</h3>
            <CodeBlock
              label="Start and watch; the run stops at the approval gate (exit 12)"
              code={`"<token>" | pnpm agentflow login --token --url http://localhost:3000\n$version = pnpm --silent agentflow workflows reference -q\npnpm agentflow runs start $version --input input.json --watch`}
            />
          </li>
          <li className="field">
            <h3>Approve the exact payload</h3>
            <p>The CLI recomputes the proposal's hashes and refuses to sign if they differ from the server's.</p>
            <CodeBlock label="Approve, then watch to the end" code={`pnpm agentflow approvals list\npnpm agentflow approvals approve <approval-id>\npnpm agentflow runs watch <run-id>`} />
          </li>
          <li className="field">
            <h3>Kill the worker mid-run</h3>
            <p>
              Stop <code>pnpm dev:worker</code> while a step runs, then start it again. The lease expires, the step is
              re-claimed at the next fencing epoch, and committed steps stay committed. <code>runs history</code> shows the
              lease expiry and the retry.
            </p>
            <CodeBlock label="Inspect what happened" code={`pnpm agentflow runs history <run-id>\npnpm agentflow runs show <run-id>`} />
          </li>
          <li className="field">
            <h3>Resolve an UNKNOWN effect</h3>
            <p>
              Only an <code>operator</code> can, and nothing is resent: confirm the receiver's receipt, or fail the run.
            </p>
            <CodeBlock label="Reconcile" code={`pnpm agentflow tools reconcile <id> --succeeded --receiver <id> --receipt <file>\npnpm agentflow tools reconcile <id> --fail`} />
          </li>
        </ol>
      </section>

      <section id="tests" className="sheet docs-section" aria-labelledby="tests-title">
        <h2 id="tests-title" className="sheet-title">
          Run the tests
        </h2>
        <p className="sheet-lede">
          Integration tests truncate <code>agentflow_test</code> and refuse any database whose name does not end in{" "}
          <code>_test</code>. Console smoke tests start their own isolated stack.
        </p>
        <CodeBlock
          label="Unit, integration, console smoke tests, typecheck"
          code={`pnpm exec vitest run tests/unit\npnpm test:integration\npnpm test:e2e\npnpm typecheck`}
        />
      </section>

      <section id="evaluation" className="sheet docs-section" aria-labelledby="evaluation-title">
        <h2 id="evaluation-title" className="sheet-title">
          Reproduce the evidence
        </h2>
        <p className="sheet-lede">
          Real campaigns spawn separate API, worker and baseline processes and need PostgreSQL databases whose names end in{" "}
          <code>_eval</code>. Each writes a manifest, raw events, the receiver ledger and a summary.
        </p>
        <ol className="fields">
          <li className="field">
            <h3>The acceptance demo</h3>
            <CodeBlock label="One run, two crash boundaries, a pending approval across restarts" code="pnpm eval:demo" />
          </li>
          <li className="field">
            <h3>The primary matrix and the A0 ablation</h3>
            <CodeBlock
              label="Measured campaigns"
              code={`node --import tsx packages/evaluation/src/real-runner.ts --systems B0,B1,A1 --scenarios E0,E1,E2,E3,E4,E5,E6,E7 --trials 5 --lease-ms 1000 --output evaluation-results/real-primary-matrix\nnode --import tsx packages/evaluation/src/real-runner.ts --systems A0 --scenarios E0,E5,E6 --trials 5 --lease-ms 1000 --output evaluation-results/real-a0-ablation`}
            />
          </li>
          <li className="field">
            <h3>DBOS and the multi-call workload</h3>
            <CodeBlock
              label="Reference and workload campaigns"
              code={`pnpm eval:dbos\npnpm eval:run --workload tool-research --systems A1,A1-nojournal,C1,C1-step,C2,DBOS --scenarios E0,E1,E2,E2B --trials 5`}
            />
          </li>
          <li className="field">
            <h3>The simulator</h3>
            <p>Model output only. It is reported apart from the measured campaigns.</p>
            <CodeBlock
              label="Seeded simulator sweeps"
              code={`node --import tsx packages/evaluation/src/cli.ts --systems B0,B1,A0,A1 --scenarios E5 --trials 1000 --output evaluation-results/e5-safety-1000\nnode --import tsx packages/evaluation/src/cli.ts --systems A1 --scenarios E0,E1,E5 --granularity 1,2,4 --trials 100 --output evaluation-results/granularity-ablation`}
            />
          </li>
          <li className="field">
            <h3>Live providers</h3>
            <p>Project the cost first, then run under a hard token ceiling.</p>
            <CodeBlock
              label="Dry run, then a capped live campaign"
              code={`node --import tsx packages/evaluation/src/real-runner.ts --provider groq --systems A1,DBOS,C1,C2 --scenarios E2,E2B,E8 --trials 30 --context minimal --dry-run\nnode --import tsx packages/evaluation/src/real-runner.ts --provider groq --systems A1,DBOS,C1,C2 --scenarios E2,E2B,E8 --trials 30 --context minimal --max-campaign-tokens 400000 --min-trial-interval-ms 2000`}
            />
          </li>
        </ol>
      </section>
    </div>
  );
}
