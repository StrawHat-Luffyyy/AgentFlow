import { describe, expect, it } from "vitest";
import { allowedModels, loadConfig, trustedProxies } from "../../packages/config/src/index.js";

const production = { NODE_ENV: "production", DATABASE_URL: "postgresql://db/app", REDIS_URL: "redis://cache:6379" };

describe("configuration", () => {
  it("refuses to start production on default connection settings", () => {
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow("DATABASE_URL and REDIS_URL");
    expect(() => loadConfig({ ...production, REDIS_URL: "" })).toThrow("REDIS_URL");
    expect(loadConfig(production).DATABASE_URL).toBe("postgresql://db/app");
  });

  it("allows only the configured models in production unless a list is given", () => {
    expect(allowedModels(loadConfig({}))).toBeUndefined();
    expect(allowedModels(loadConfig({ ...production, GEMINI_MODEL: "g", GROQ_MODEL: "q" }))).toEqual(["gemini/g", "groq/q"]);
    expect(allowedModels(loadConfig({ ...production, AGENTFLOW_ALLOWED_MODELS: "gemini/*, groq/x/y" }))).toEqual(["gemini/*", "groq/x/y"]);
    expect(() => loadConfig({ AGENTFLOW_ALLOWED_MODELS: "gemini" })).toThrow("AGENTFLOW_ALLOWED_MODELS");
  });

  it("reads trusted proxies as a hop count or addresses, and trusts none by default", () => {
    expect(trustedProxies(loadConfig({}))).toBeUndefined();
    expect(trustedProxies(loadConfig({ AGENTFLOW_TRUST_PROXY: "2" }))).toBe(2);
    expect(trustedProxies(loadConfig({ AGENTFLOW_TRUST_PROXY: "10.0.0.1,loopback" }))).toEqual(["10.0.0.1", "loopback"]);
  });
});
