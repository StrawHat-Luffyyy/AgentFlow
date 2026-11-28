import { Link } from "react-router";
import { evidence } from "../data.js";
import { measuredCampaign } from "../../evidence/derive.js";
import { campaignUrl } from "../lib/format.js";
import { scanRows } from "../lib/slip.js";

export function TrackingSlip() {
  const trace = evidence.demo;
  const campaign = measuredCampaign(evidence, trace.dir);
  const rows = scanRows(trace);

  return (
    <article className="slip" aria-labelledby="slip-title">
      <div className="slip-form">
        <h1 id="slip-title" className="form-title">
          <span className="form-title-line">Every step postmarked</span>
          <span className="form-title-line">No write blindly resent</span>
        </h1>
        <p className="form-lede">
          AgentFlow is a durable workflow runtime for AI agents. Each step commits to PostgreSQL before the next one starts,
          so a killed worker loses at most the step in flight, never the steps already committed.
        </p>

        <div className="slip-actions slip-actions--lead">
          <Link className="field-button field-button--primary" to="/docs#run-locally">
            Run it locally
          </Link>
          <Link className="field-button" to="/evidence">
            Read the evidence
          </Link>
        </div>

        <table className="scan-history">
          <caption>
            Scan history of one measured run: {trace.steps.length} steps, {trace.faults} injected SIGKILLs, read from{" "}
            <a href={campaignUrl(trace.dir)} rel="noreferrer">
              evaluation-results/{trace.dir}
            </a>{" "}
            ({campaign.provider} provider, {trace.recordedOn}).
          </caption>
          <thead>
            <tr>
              <th scope="col">No. · epoch</th>
              <th scope="col">Step</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id} className={`scan scan--${row.tone}`}>
                <td className="scan-edge">
                  <span className="scan-ordinal">{row.ordinal}</span>
                  {row.epoch !== null ? <span className="scan-epoch">e{row.epoch}</span> : null}
                </td>
                <th scope="row" className="scan-step">
                  <code>{row.step}</code>
                  {row.note ? <span className="scan-note">{row.note}</span> : null}
                </th>
                <td className="scan-status">{row.status}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <RegistrationLabel />
    </article>
  );
}

function RegistrationLabel() {
  const trace = evidence.demo;
  return (
    <aside className="reg-label" aria-label="Receiver ledger for this run">
      <div className="reg-head">
        <span className="reg-mark" aria-hidden="true">
          R
        </span>
        <div>
          <p className="reg-kind">Registered write</p>
          <p className="reg-number">
            <code>{trace.idempotencyKeyTail}</code>
          </p>
        </div>
      </div>
      <p className="reg-statement">The publication carries one idempotency key, so the receiver records it once however often it arrives.</p>
      <dl className="reg-ledger">
        <div>
          <dt>Deliveries</dt>
          <dd>{trace.publishAttempts}</dd>
        </div>
        <div>
          <dt>Effects recorded</dt>
          <dd>{trace.receiverEffects}</dd>
        </div>
        <div>
          <dt>Duplicates</dt>
          <dd>{trace.duplicates === 0 ? <span className="ledger-empty" aria-label="none" /> : trace.duplicates}</dd>
        </div>
      </dl>
      <div className="receipt-card">
        <p className="receipt-text">
          Return receipt
          <br />
          <span>
            Approved by
            <br />
            <span className="receipt-role">{trace.reviewerRole}</span>
          </span>
        </p>
        <p className="stamp" role="img" aria-label={`Receipt ${trace.receiverStatus.toLowerCase()} on ${trace.recordedOn}`}>
          <span className="stamp-top">Receipt</span>
          <span className="stamp-mid">{trace.receiverStatus}</span>
          <span className="stamp-date">{trace.recordedOn}</span>
        </p>
      </div>
    </aside>
  );
}
