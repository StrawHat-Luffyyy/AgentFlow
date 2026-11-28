import { Link, NavLink } from "react-router";

export const REPOSITORY_URL = "https://github.com/StrawHat-Luffyyy/AgentFlow";

export function SiteBar() {
  return (
    <header className="site-bar">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <Link to="/" className="wordmark" aria-label="AgentFlow, home">
        AgentFlow
      </Link>
      <nav aria-label="Site">
        <NavLink to="/evidence">Evidence</NavLink>
        <NavLink to="/docs">Docs</NavLink>
        <a href={REPOSITORY_URL} rel="noreferrer">
          GitHub
        </a>
      </nav>
    </header>
  );
}
