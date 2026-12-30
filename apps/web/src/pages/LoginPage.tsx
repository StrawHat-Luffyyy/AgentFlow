import { User } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { Link, Navigate, useLocation, useSearchParams } from "react-router";
import { ApiError, api, type SignInMethods } from "../api.js";
import { AuthLayout, authLinkClass } from "../components/AuthLayout.js";
import { PasswordInput } from "../components/PasswordInput.js";
import { Button, Field, InlineAlert, Input } from "../design/index.js";
import { providerNotice } from "../lib/provider-notice.js";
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
  const [methods, setMethods] = useState<SignInMethods | null>(null);
  const [params] = useSearchParams();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Without an answer the page offers the password alone, which always works.
  useEffect(() => { api.signInMethods().then(setMethods, () => undefined); }, []);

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

  async function goToProvider() {
    setBusy(true);
    setError(null);
    try {
      window.location.assign((await api.startProviderSignIn()).url);
    } catch (cause) {
      setError(cause instanceof ApiError && cause.status === 429 ? signInError(cause) : "The provider could not be reached. Try again shortly.");
      setBusy(false);
    }
  }

  const outcome = params.get("provider");
  const failure = error ?? (outcome && providerNotice(outcome, methods?.provider?.name ?? ""));
  const message = failure ?? notice;
  return (
    <AuthLayout title="Sign in" description="Operate durable agent workflows: inspect runs, recover failures, approve publications."
      footer={methods?.signUp ? <>No account yet? <Link to="/sign-up" className={authLinkClass}>Create one</Link></>
        : "Sessions use an HTTP-only cookie. Bearer tokens are for the CLI and integrations."}>
      <form className="flex flex-col gap-4" onSubmit={(event) => void submit(event)}>
        {message && <InlineAlert tone={failure ? "danger" : "warning"}>{message}</InlineAlert>}
        <Field label={methods?.passwordReset ? "Username or email" : "Username"} htmlFor="username">
          <Input id="username" autoComplete="username" required spellCheck={false} autoCapitalize="off"
            className="h-9" leading={<User size={16} />} value={username} disabled={busy} invalid={Boolean(error)}
            onChange={(event) => setUsername(event.target.value)} />
        </Field>
        <Field label="Password" htmlFor="password"
          action={methods?.passwordReset && <Link to="/forgot-password" className="rounded-sm text-xs text-muted-foreground underline underline-offset-4 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">Forgot password?</Link>}>
          <PasswordInput id="password" autoComplete="current-password" value={password} onChange={setPassword} disabled={busy} invalid={Boolean(error)} />
        </Field>
        <Button type="submit" variant="primary" loading={busy} disabled={!username.trim() || !password} className="mt-1 h-9 w-full">
          {busy ? "Signing in…" : "Sign in"}
        </Button>
        {methods?.provider && (
          <Button className="h-9 w-full" disabled={busy} onClick={() => void goToProvider()}>Continue with {methods.provider.name}</Button>
        )}
      </form>
    </AuthLayout>
  );
}
