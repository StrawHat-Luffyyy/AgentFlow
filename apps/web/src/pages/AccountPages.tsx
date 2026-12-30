import { Mail, User } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import { Navigate, useLocation, useNavigate } from "react-router";
import { api } from "../api.js";
import { AuthLayout, BackToSignIn } from "../components/AuthLayout.js";
import { PasswordInput } from "../components/PasswordInput.js";
import { Button, Field, InlineAlert, Input } from "../design/index.js";
import { errorMessage, useSession } from "../lib/session.js";

/** The token of an emailed link. It is in the fragment, which browsers do not send to any server. */
function useLinkToken(): string {
  return new URLSearchParams(useLocation().hash.slice(1)).get("token") ?? "";
}

/** Runs a form's request, keeping its progress and error. */
function useSubmit(send: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await send();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, submit: (event: FormEvent) => void submit(event) };
}

function AskForLink({ title, description, label, icon, type, button, sent, send }: {
  title: string; description: string; label: string; icon: ReactNode; type: "email" | "text"; button: string; sent: string; send: (value: string) => Promise<unknown>;
}) {
  const [value, setValue] = useState("");
  const [done, setDone] = useState(false);
  const { busy, error, submit } = useSubmit(async () => { await send(value.trim()); setDone(true); });
  return (
    <AuthLayout title={title} description={description} footer={<BackToSignIn />}>
      {done ? <InlineAlert tone="info">{sent}</InlineAlert> : (
        <form className="flex flex-col gap-4" onSubmit={submit}>
          {error && <InlineAlert>{error}</InlineAlert>}
          <Field label={label} htmlFor="login">
            <Input id="login" type={type} autoComplete={type === "email" ? "email" : "username"} required spellCheck={false} autoCapitalize="off"
              className="h-9" leading={icon} value={value} disabled={busy} onChange={(event) => setValue(event.target.value)} />
          </Field>
          <Button type="submit" variant="primary" loading={busy} disabled={!value.trim()} className="mt-1 h-9 w-full">{button}</Button>
        </form>
      )}
    </AuthLayout>
  );
}

export const SignUpPage = () => (
  <AskForLink title="Create an account" description="We send a link to your email address. Open it to choose a password."
    label="Email" icon={<Mail size={16} />} type="email" button="Send link" send={api.signUp}
    sent="Check your email. The link works once, for one hour." />
);

export const ForgotPasswordPage = () => (
  <AskForLink title="Reset your password" description="Enter your username or email address. If the account has a confirmed address, we send a link to it."
    label="Username or email" icon={<User size={16} />} type="text" button="Send link" send={api.requestPasswordReset}
    sent="If this account has a confirmed email address, a link is on its way. If nothing arrives, ask whoever runs this installation for a link." />
);

/** Where the links for a new account and for a reset lead. */
export function ChoosePasswordPage({ purpose }: { purpose: "sign-up" | "reset" }) {
  const token = useLinkToken();
  const { signIn } = useSession();
  const navigate = useNavigate();
  const [password, setPassword] = useState("");
  const { busy, error, submit } = useSubmit(async () => {
    const { user } = await (purpose === "sign-up" ? api.completeSignUp : api.completePasswordReset)(token, password);
    await signIn(user.username, password);
    void navigate("/runs", { replace: true });
  });
  return (
    <AuthLayout title={purpose === "sign-up" ? "Choose a password" : "Choose a new password"}
      description={purpose === "sign-up" ? "This finishes creating your account." : "Every session of this account is signed out."} footer={<BackToSignIn />}>
      {!token ? <InlineAlert>This link is incomplete. Copy the whole address from the email.</InlineAlert> : (
        <form className="flex flex-col gap-4" onSubmit={submit}>
          {error && <InlineAlert>{error}</InlineAlert>}
          <Field label="New password" htmlFor="new-password" help="At least 12 characters.">
            <PasswordInput id="new-password" autoComplete="new-password" value={password} onChange={setPassword} disabled={busy} />
          </Field>
          <Button type="submit" variant="primary" loading={busy} disabled={password.length < 12} className="mt-1 h-9 w-full">
            {purpose === "sign-up" ? "Create account" : "Set password"}
          </Button>
        </form>
      )}
    </AuthLayout>
  );
}

/** A button and not an automatic request, because mail scanners open links. */
export function ConfirmEmailPage() {
  const token = useLinkToken();
  const [email, setEmail] = useState<string | null>(null);
  const { busy, error, submit } = useSubmit(async () => { setEmail((await api.confirmEmail(token)).email); });
  if (email) return <Navigate to="/settings" replace state={{ emailConfirmed: email }} />;
  return (
    <AuthLayout title="Confirm your email" description="Password resets for the account you are signed in to will go to this address.">
      <form className="flex flex-col gap-4" onSubmit={submit}>
        {error && <InlineAlert>{error}</InlineAlert>}
        <Button type="submit" variant="primary" loading={busy} disabled={!token} className="h-9 w-full">Confirm address</Button>
      </form>
    </AuthLayout>
  );
}
