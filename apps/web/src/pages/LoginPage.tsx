import { Eye, EyeOff, Lock, User } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Navigate, useLocation } from "react-router";
import { ApiError } from "../api.js";
import { BrandMark, Button, Field, IconButton, InlineAlert, Input } from "../design/index.js";
import { useSession } from "../lib/session.js";

function signInError(cause: unknown): string {
  if (cause instanceof ApiError) {
    if (cause.status === 401) return "Invalid username or password.";
    if (cause.status === 0 || cause.status >= 500) return "The AgentFlow API could not be reached. Check that it is running.";
    if (cause.status === 404) return "The configured API address is not an AgentFlow API.";
    if (cause.status === 429) return "Too many sign-in attempts. Wait a moment and try again.";
  }
  return "Sign-in failed. Check your credentials and the API connection.";
}

export function LoginPage() {
  const { principal, signIn, notice } = useSession();
  const location = useLocation();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const from = (location.state as { from?: string } | null)?.from ?? "/runs";
  if (principal) return <Navigate to={from} replace />;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await signIn(username, password);
      setPassword("");
    } catch (cause) {
      setError(signInError(cause));
    } finally {
      setBusy(false);
    }
  }

  const message = error ?? notice;
  return (
    <main className="relative grid min-h-svh place-items-center bg-background px-6 py-12">
      {/* A soft monochrome floor under the card, echoing the framed preview on the public site. */}
      <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-1/2 bg-[radial-gradient(60%_80%_at_50%_100%,color-mix(in_oklab,var(--foreground)_10%,transparent),transparent)]" />
      <div className="relative flex w-full max-w-[380px] flex-col gap-6">
        <div className="flex items-center justify-center gap-2 text-[17px] font-semibold tracking-[-0.03em]"><BrandMark size={28} /><span className="leading-none"><span className="text-foreground">Agent</span><span className="text-muted-foreground">Flow</span></span></div>
        <section className="flex flex-col gap-6 rounded-2xl border border-border bg-card p-7 shadow-frame" aria-labelledby="sign-in-title">
          <header className="flex flex-col gap-1.5">
            <h1 id="sign-in-title" className="type-display text-[28px]">Sign in</h1>
            <p className="text-[13px] leading-relaxed text-muted-foreground">Operate durable agent workflows: inspect runs, recover failures, approve publications.</p>
          </header>
          <form className="flex flex-col gap-4" onSubmit={(event) => void submit(event)}>
            {message && <InlineAlert tone={error ? "danger" : "warning"}>{message}</InlineAlert>}
            <Field label="Username" htmlFor="username">
              <Input id="username" autoComplete="username" required spellCheck={false} autoCapitalize="off"
                className="h-9" leading={<User size={16} />} value={username} disabled={busy} invalid={Boolean(error)}
                onChange={(event) => setUsername(event.target.value)} />
            </Field>
            <Field label="Password" htmlFor="password">
              <Input id="password" type={revealed ? "text" : "password"} autoComplete="current-password" required
                className="h-9 pr-1" leading={<Lock size={16} />} value={password} disabled={busy} invalid={Boolean(error)}
                onChange={(event) => setPassword(event.target.value)}
                trailing={(
                  <IconButton size="sm" label={revealed ? "Hide password" : "Show password"} onClick={() => setRevealed((value) => !value)}>
                    {revealed ? <EyeOff size={16} /> : <Eye size={16} />}
                  </IconButton>
                )} />
            </Field>
            <Button type="submit" variant="primary" loading={busy} disabled={!username.trim() || !password} className="mt-1 h-9 w-full">
              {busy ? "Signing in…" : "Sign in"}
            </Button>
          </form>
        </section>
        <p className="text-center text-xs text-muted-foreground">Sessions use an HTTP-only cookie. Bearer tokens are for the CLI and integrations.</p>
      </div>
    </main>
  );
}
