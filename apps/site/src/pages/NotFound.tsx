import { Link, useLocation } from "react-router";

export function NotFound() {
  const { pathname } = useLocation();
  return (
    <article className="slip slip--note" aria-labelledby="nf-title">
      <div className="slip-form">
        <h1 id="nf-title" className="form-title form-title--small">
          Return to sender
        </h1>
        <p className="form-lede">
          Nothing is registered at <code>{pathname}</code>. Check the address, or start from the run.
        </p>
        <div className="slip-actions">
          <Link className="field-button field-button--primary" to="/">
            Back to the run
          </Link>
          <Link className="field-button" to="/evidence">
            Read the evidence
          </Link>
        </div>
      </div>
    </article>
  );
}
