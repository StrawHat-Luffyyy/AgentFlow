import { ProvenancePanel, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, cn } from "@agentflow/ui";
import { evidence } from "../data.js";
import { repeatedCallsPerRun } from "../../evidence/derive.js";
import { count } from "../lib/format.js";
import { Provenance } from "./Provenance.js";
import { Tally } from "./Tally.js";
import { container, foot, lede, section, sectionTitle } from "../lib/ui.js";

const SYSTEM_NOTES: Record<string, string> = {
  A1: "AgentFlow: each LLM call journalled",
  C1: "Temporal-style: each call its own activity",
  "C1-step": "Temporal-style: agent loop as one activity",
  C2: "LangGraph-style: checkpoint per node",
  DBOS: "DBOS SDK: agent step as one step",
  "A1-nojournal": "AgentFlow with the journal switched off",
};

export function CallsLedger() {
  const result = repeatedCallsPerRun(evidence, "E2B");
  const calls = result.callsPerRun;
  const crashTurn = result.crashTurn;
  if (calls === null || crashTurn === null) throw new Error("tool-research manifest lacks callsPerRun/crashTurn");
  const rows = [...result.rows].sort((a, b) => a.perRun - b.perRun);

  return (
    <section className={section} aria-labelledby="calls-title">
      <div className={container}>
        <h2 id="calls-title" className={sectionTitle}>
          A crash in the middle of an agent loop costs only the call in flight, when each call is journalled
        </h2>
        <p className={cn(lede, "mt-4")}>
          One step makes {calls} LLM calls. The worker is killed after call {crashTurn} has been journalled. Each row is one
          system's run; a filled box is a call it had to make again.
        </p>
        <ProvenancePanel kind="measured" className="mt-10 overflow-hidden [&>div]:p-0">
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead scope="col" className="h-10 pl-5 text-xs font-normal text-muted-foreground">System</TableHead>
                  <TableHead scope="col" className="h-10 text-xs font-normal text-muted-foreground">
                    Calls 1–{calls}{" "}
                    <span className="ml-2 inline-flex items-center gap-1 text-muted-foreground">
                      <span aria-hidden="true" className="inline-block size-2.5 rounded-[3px] border-2 border-foreground" />
                      crash after call {crashTurn}
                    </span>
                  </TableHead>
                  <TableHead scope="col" className="h-10 pr-5 text-right text-xs font-normal text-muted-foreground">Repeated per run</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((row) => (
                  <TableRow key={row.system} className="hover:bg-transparent">
                    <TableHead scope="row" className="h-auto py-3 pl-5 align-middle font-normal text-foreground">
                      <code className="block font-mono text-[13px] font-medium">{row.system}</code>
                      <span className="block text-xs text-muted-foreground">{SYSTEM_NOTES[row.system] ?? ""}</span>
                    </TableHead>
                    <TableCell className="py-3">
                      <span className="flex flex-wrap gap-1" role="img" aria-label={`${count(row.perRun)} of ${calls} calls repeated`}>
                        {Array.from({ length: calls }, (_, index) => {
                          const call = index + 1;
                          const repeated = call <= crashTurn && call > crashTurn - row.perRun;
                          return (
                            <span
                              key={call}
                              className={cn(
                                "inline-block size-3.5 rounded-[3px] border",
                                repeated ? "border-foreground bg-foreground" : "border-border-strong bg-background",
                                call === crashTurn && "ring-2 ring-foreground ring-offset-1 ring-offset-background",
                              )}
                            />
                          );
                        })}
                      </span>
                    </TableCell>
                    <TableCell className="py-3 pr-5 text-right">
                      <Tally value={row.perRun} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <div className="border-t border-border px-5 py-4">
            <Provenance provenance="measured" source={result.source} />
          </div>
        </ProvenancePanel>
        <p className={cn(foot, "mt-8")}>
          C1 and C1-step differ only in how finely they record the loop, and they land on opposite sides. The saving comes from
          journal granularity, not from anything only AgentFlow can do: a Temporal or DBOS application that makes every LLM call
          its own activity or step gets the same result. Scripted provider, {result.rows[0]?.trials ?? 0} runs per system, token
          counts estimated.
        </p>
      </div>
    </section>
  );
}
