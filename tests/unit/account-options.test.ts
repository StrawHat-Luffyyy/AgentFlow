import { describe, expect, it } from "vitest";
import { smtpMailer } from "../../apps/api/src/mailer.ts";
import { accountOptions, loadConfig } from "../../packages/config/src/index.ts";
import { startSmtpSink } from "../support/smtp-sink.ts";

const options = (environment: Record<string, string>) => accountOptions(loadConfig(environment));
const smtp = { AGENTFLOW_SMTP_URL: "smtp://mail.example:587", AGENTFLOW_MAIL_FROM: "AgentFlow <no-reply@example.com>", AGENTFLOW_WEB_URL: "https://console.example/" };
const oidc = { AGENTFLOW_OIDC_ISSUER: "https://id.example", AGENTFLOW_OIDC_CLIENT_ID: "agentflow", AGENTFLOW_WEB_URL: "https://console.example/" };

describe("account options", () => {
  it("has everything off by default, also with the empty values of .env.example", () => {
    expect(options({})).toEqual({ signUp: { password: false, oidc: false } });
    expect(options({ AGENTFLOW_SIGN_UP: "", AGENTFLOW_SMTP_URL: "", AGENTFLOW_OIDC_ISSUER: "", AGENTFLOW_OIDC_NAME: "" })).toEqual({ signUp: { password: false, oidc: false } });
  });

  it("refuses a part without what it needs", () => {
    expect(() => options({ AGENTFLOW_SIGN_UP: "password", AGENTFLOW_MAX_DAILY_TOKENS: "1000" })).toThrow("AGENTFLOW_SMTP_URL");
    expect(() => options({ AGENTFLOW_SIGN_UP: "oidc", AGENTFLOW_MAX_DAILY_TOKENS: "1000" })).toThrow("AGENTFLOW_OIDC_ISSUER");
    expect(() => options({ ...smtp, AGENTFLOW_SIGN_UP: "password" })).toThrow("AGENTFLOW_MAX_DAILY_TOKENS");
    expect(() => options({ ...smtp, AGENTFLOW_MAIL_FROM: "" })).toThrow("AGENTFLOW_MAIL_FROM");
    expect(() => options({ ...smtp, AGENTFLOW_WEB_URL: "" })).toThrow("AGENTFLOW_WEB_URL");
    expect(() => options({ ...oidc, AGENTFLOW_OIDC_CLIENT_ID: "" })).toThrow("AGENTFLOW_OIDC_CLIENT_ID");
    expect(() => options({ ...oidc, AGENTFLOW_OIDC_ISSUER: "http://id.example" })).toThrow("https");
    expect(() => options({ AGENTFLOW_SIGN_UP: "everyone" })).toThrow("AGENTFLOW_SIGN_UP");
  });

  it("puts the parts together", () => {
    expect(options({ ...smtp, ...oidc, AGENTFLOW_SIGN_UP: "password, oidc", AGENTFLOW_SIGN_UP_DOMAINS: "@Corp.example", AGENTFLOW_MAX_DAILY_TOKENS: "1000" })).toEqual({
      webUrl: "https://console.example",
      signUp: { password: true, oidc: true, domains: ["corp.example"] },
      smtp: { url: smtp.AGENTFLOW_SMTP_URL, from: smtp.AGENTFLOW_MAIL_FROM, requireTls: false },
      oidc: { issuer: "https://id.example", clientId: "agentflow", name: "single sign-on", redirectUrl: "https://console.example/api/auth/oidc/callback" },
    });
    const production = { ...smtp, NODE_ENV: "production", DATABASE_URL: "postgresql://db/agentflow", REDIS_URL: "redis://redis" };
    expect(options(production).smtp?.requireTls).toBe(true);
  });
});

describe("the mailer", () => {
  it("delivers over SMTP, and refuses to where encryption is required and not offered", async () => {
    const received: Array<{ to: string; text: string }> = [];
    const sink = await startSmtpSink((message) => received.push(message));
    try {
      const url = `smtp://127.0.0.1:${sink.port}`, from = "AgentFlow <no-reply@example.com>";
      const text = `Open this:\n\nhttps://console.example/reset-password#token=aft_${"0123456789abcdef".repeat(4)}\n`;
      await smtpMailer({ url, from, requireTls: false }).send({ to: "ada@example.com", subject: "Hello", text });
      expect(received.map(({ to, text: body }) => ({ to, text: body.replaceAll("\r\n", "\n").trim() }))).toEqual([{ to: "ada@example.com", text: text.trim() }]);
      await expect(smtpMailer({ url, from, requireTls: true }).send({ to: "ada@example.com", subject: "Hello", text })).rejects.toThrow();
      expect(received).toHaveLength(1);
    } finally {
      sink.stop();
    }
  });
});
