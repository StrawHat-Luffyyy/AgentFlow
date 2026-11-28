import { Link } from "react-router";
import { REPOSITORY_URL } from "../lib/format.js";

export function SiteFooter() {
  return (
    <footer className="site-footer">
      <p>
        Every figure on this site is read from <code>evaluation-results/</code> when the site is built. Measured campaigns
        and the seeded simulator are labelled apart.
      </p>
      <nav aria-label="Footer">
        <Link to="/evidence">Evidence</Link>
        <Link to="/docs">Docs</Link>
        <a href={REPOSITORY_URL} rel="noreferrer">
          GitHub
        </a>
      </nav>
    </footer>
  );
}
