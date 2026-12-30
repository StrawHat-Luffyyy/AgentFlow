import { useEffect, useState, type FormEvent } from "react";
import { useLocation, useSearchParams } from "react-router";
import { ApiError, api } from "../api.js";
import { Button, Card, Dialog, Field, InlineAlert, Input, KeyValue, useToast } from "../design/index.js";
import { errorMessage, usePolling } from "../lib/session.js";
import { PasswordInput } from "./PasswordInput.js";
import { providerNotice } from "../lib/provider-notice.js";

type Change = "password" | "email" | "connect" | "disconnect";

/** Password, email address and connected provider of the person signed in. */
export function AccountCard() {
  const { data: account, error, refresh } = usePolling(() => api.account(), [], 0);
  const [change, setChange] = useState<Change | null>(null);
  const [params] = useSearchParams();
  const confirmed = (useLocation().state as { emailConfirmed?: string } | null)?.emailConfirmed;
  const outcome = params.get("provider");

  if (!account) return error ? <InlineAlert>{error}</InlineAlert> : null;
  const { provider } = account;
  const providerName = provider?.name ?? "";
  const changeable = account.password === "set";
  return (
    <Card title="Account" id="account">
      <div className="flex flex-col gap-4">
        {confirmed && <InlineAlert tone="info">{confirmed} is confirmed.</InlineAlert>}
        {outcome && <InlineAlert tone={outcome === "connected" ? "info" : "danger"}>{providerNotice(outcome, providerName)}</InlineAlert>}
        <KeyValue items={[
          { label: "Password", value: account.password === "operator" ? "Set by the operator with AGENTFLOW_ADMIN_PASSWORD"
            : account.password === "none" ? "None. To set one, use Forgot password on the sign-in page." : "Set" },
          ...(account.email || account.emailAvailable ? [{ label: "Email", value: account.email ?? "None, so only the operator can reset your password" }] : []),
          ...(provider ? [{ label: provider.name, value: provider.connected ? "Connected" : "Not connected" }] : []),
        ]} />
        <div className="flex flex-wrap gap-2">
          {changeable && <Button size="sm" onClick={() => setChange("password")}>Change password</Button>}
          {changeable && account.emailAvailable && <Button size="sm" onClick={() => setChange("email")}>{account.email ? "Change email" : "Add email"}</Button>}
          {provider && account.password !== "none" && (
            <Button size="sm" onClick={() => setChange(provider.connected ? "disconnect" : "connect")}>{provider.connected ? "Disconnect" : "Connect"} {provider.name}</Button>
          )}
        </div>
      </div>
      {change && <ChangeDialog change={change} providerName={providerName} onClose={() => { setChange(null); void refresh(); }} />}
    </Card>
  );
}

function ChangeDialog({ change, providerName, onClose }: { change: Change; providerName: string; onClose: () => void }) {
  const toast = useToast();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setError(null), [current, next]);

  const text = {
    password: { title: "Change password", description: "Your other sessions are signed out.", button: "Change password" },
    email: { title: "Email address", description: "We send a link to the new address. It counts once you have opened it.", button: "Send link" },
    connect: { title: `Connect ${providerName}`, description: "You go to the provider to sign in there, and can use it to sign in here from then on.", button: "Continue" },
    disconnect: { title: `Disconnect ${providerName}`, description: "From then on, you sign in with your password only.", button: "Disconnect" },
  }[change];
  const ready = current !== "" && (change === "password" ? next.length >= 12 : change === "email" ? next.includes("@") : true);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    try {
      if (change === "connect") {
        window.location.assign((await api.connectProvider(current)).url);
        return;
      }
      if (change === "password") await api.changePassword(current, next);
      else if (change === "email") await api.changeEmail(next.trim(), current);
      else await api.disconnectProvider(current);
      toast.show({ title: { password: "Password changed", email: "Link sent", disconnect: `${providerName} disconnected` }[change], tone: "success" });
      onClose();
    } catch (cause) {
      setError(cause instanceof ApiError && cause.message.startsWith("The current password") ? "The current password is not right." : errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }} title={text.title} description={text.description}>
      <form className="flex flex-col gap-4" onSubmit={(event) => void submit(event)}>
        {error && <InlineAlert>{error}</InlineAlert>}
        {change === "email" && (
          <Field label="New email address" htmlFor="account-email">
            <Input id="account-email" type="email" autoComplete="email" required className="h-9" value={next} disabled={busy} onChange={(event) => setNext(event.target.value)} />
          </Field>
        )}
        <Field label="Current password" htmlFor="account-current">
          <PasswordInput id="account-current" autoComplete="current-password" value={current} onChange={setCurrent} disabled={busy} />
        </Field>
        {change === "password" && (
          <Field label="New password" htmlFor="account-new" help="At least 12 characters.">
            <PasswordInput id="account-new" autoComplete="new-password" value={next} onChange={setNext} disabled={busy} />
          </Field>
        )}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" loading={busy} disabled={!ready}>{text.button}</Button>
        </div>
      </form>
    </Dialog>
  );
}
