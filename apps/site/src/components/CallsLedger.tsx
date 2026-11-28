import { evidence } from "../data.js";
import { repeatedCallsPerRun } from "../../evidence/derive.js";
import { count } from "../lib/format.js";
import { Provenance } from "./Provenance.js";
import { Tally } from "./Tally.js";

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
    <section className="sheet" aria-labelledby="calls-title">
      <h2 id="calls-title" className="sheet-title">
        A crash in the middle of an agent loop costs only the call in flight, when each call is journalled.
      </h2>
      <p className="sheet-lede">
        One step makes {calls} LLM calls. The worker is killed after call {crashTurn} has been journalled. Each row is one
        system's run; a filled box is a call it had to make again.
      </p>
      <table className="calls-ledger">
        <thead>
          <tr>
            <th scope="col">System</th>
            <th scope="col">
              Calls 1–{calls} <span className="calls-crash-key">crash after call {crashTurn}</span>
            </th>
            <th scope="col">Repeated per run</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.system}>
              <th scope="row">
                <code>{row.system}</code>
                <span className="calls-note">{SYSTEM_NOTES[row.system] ?? ""}</span>
              </th>
              <td>
                <span className="calls-boxes" role="img" aria-label={`${count(row.perRun)} of ${calls} calls repeated`}>
                  {Array.from({ length: calls }, (_, index) => {
                    const call = index + 1;
                    const repeated = call <= crashTurn && call > crashTurn - row.perRun;
                    return (
                      <span
                        key={call}
                        className={`call${repeated ? " call--repeated" : ""}${call === crashTurn ? " call--crash" : ""}`}
                      />
                    );
                  })}
                </span>
              </td>
              <td className="calls-count">
                <Tally value={row.perRun} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="sheet-foot">
        C1 and C1-step differ only in how finely they record the loop, and they land on opposite sides. The saving comes from
        journal granularity, not from anything only AgentFlow can do: a Temporal or DBOS application that makes every LLM call
        its own activity or step gets the same result. Scripted provider, {result.rows[0]?.trials ?? 0} runs per system, token
        counts estimated.
      </p>
      <Provenance provenance="measured" source={result.source} />
    </section>
  );
}
