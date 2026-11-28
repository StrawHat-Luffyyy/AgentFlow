import { Link } from "react-router";

/** Placeholder for routes built after the first-viewport review. */
export function Pending({ title }: { title: string }) {
  return (
    <article className="slip slip--note">
      <div className="slip-form">
        <h1 className="form-title form-title--small">{title}</h1>
        <p className="form-lede">This page is being built. The landing page shows the measured run in the meantime.</p>
        <div className="slip-actions">
          <Link className="field-button field-button--primary" to="/">
            Back to the run
          </Link>
        </div>
      </div>
    </article>
  );
}
