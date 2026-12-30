// The OpenAPI document of /v1, and the check that refuses changes which would break its clients (D-03).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { breakingChanges } from "../../apps/api/src/openapi-compat.ts";
import { openApiDocument } from "../../apps/api/src/openapi.ts";
import { operations, unknownFields } from "../../packages/shared/src/contract.ts";
import { createRunSchema, createWorkflowVersionSchema } from "../../packages/shared/src/index.ts";

const document = openApiDocument() as any;

describe("OpenAPI document", () => {
  it("is the one in the repository", () => {
    // Parsed, because a Windows checkout has other line endings.
    expect(JSON.parse(readFileSync(new URL("../../apps/api/openapi.v1.json", import.meta.url), "utf8")),
      "apps/api/openapi.v1.json is out of date. Run: pnpm openapi").toEqual(document);
  });

  it("describes every operation once, and refers only to what it defines", () => {
    const described = Object.values(document.paths).flatMap((methods: any) => Object.values(methods).map((operation: any) => operation.operationId));
    expect(described.sort()).toEqual(Object.keys(operations).sort());
    const references = [...new Set([...JSON.stringify(document).matchAll(/"\$ref":"#\/([^"]+)"/g)].map((match) => match[1]!))];
    expect(references.length).toBeGreaterThan(30);
    expect(references.filter((reference) => reference.split("/").reduce((node, key) => node?.[key], document) === undefined)).toEqual([]);
  });

  it("closes requests at every depth and leaves answers open", () => {
    const run = document.paths["/runs"].post.requestBody.content["application/json"].schema;
    expect([run.additionalProperties, run.properties.retryPolicy.additionalProperties]).toEqual([false, false]);
    expect(run.required).toEqual(["workflowVersionId", "input"]);
    expect(document.components.schemas.Run.additionalProperties).toBeUndefined();
    expect(document.paths["/api-keys/{id}/rotate"].post.requestBody.required).toBe(false);
  });
});

describe("breakingChanges", () => {
  const after = (change: (next: any) => void) => {
    const next = structuredClone(document);
    change(next);
    return breakingChanges(document, next);
  };
  const runBody = (next: any) => next.paths["/runs"].post.requestBody.content["application/json"].schema;
  const stepsOf = (next: any) => next.paths["/workflows/{id}/versions"].post.requestBody.content["application/json"].schema.properties.definition.properties.steps;
  const parameter = (next: any, name: string) => next.paths["/runs"].get.parameters.find((entry: any) => entry.name === name);

  it.each<[string, (next: any) => void]>([
    ["nothing", () => {}],
    ["a new operation", (next) => { next.paths["/webhooks"] = { get: { operationId: "listWebhooks" } }; }],
    ["a new method on a path", (next) => { next.paths["/runs"].delete = { operationId: "x" }; }],
    ["an optional field in a request", (next) => { runBody(next).properties.label = { type: "string" }; }],
    ["a field that is no longer required in a request", (next) => { runBody(next).required.pop(); }],
    ["a higher maximum in a request", (next) => { runBody(next).properties.deadlineMs.maximum *= 2; }],
    ["a dropped pattern in a request", (next) => { delete parameter(next, "status").schema.pattern; }],
    ["another accepted type", (next) => { runBody(next).properties.creationKey.type = ["string", "null"]; }],
    ["another kind of step", (next) => { stepsOf(next).items.anyOf.push({ type: "object", properties: { kind: { const: "CUSTOM" } } }); }],
    ["another handler in one kind of step", (next) => { stepsOf(next).items.anyOf[0].properties.handler.anyOf[0].enum.push("mine"); }],
    ["an optional query parameter", (next) => { next.paths["/runs"].get.parameters.push({ name: "label", in: "query", schema: { type: "string" } }); }],
    ["a field in an answer", (next) => { next.components.schemas.Run.properties.label = { type: "string" }; next.components.schemas.Run.required.push("label"); }],
    ["a value of an open enum", (next) => { next.components.schemas.Step.properties.kind["x-extensible-enum"].push("CUSTOM"); }],
    ["a field in what webhooks are sent", (next) => { next.components.schemas.WebhookEvent.properties.label = { type: "string" }; }],
    ["another failure", (next) => { next.paths["/runs"].get.responses["402"] = { description: "x" }; }],
    ["other wording", (next) => { next.paths["/runs"].get.summary = "x"; next.components.schemas.Error.properties.error.description = "x"; }],
  ])("allows %s", (_name, change) => expect(after(change)).toEqual([]));

  it.each<[string, (next: any) => void, string]>([
    ["a removed operation", (next) => { delete next.paths["/usage"]; }, "GET /usage: removed"],
    ["a renamed operation", (next) => { next.paths["/usage"].get.operationId = "x"; }, "operationId changed"],
    ["another scope", (next) => { next.paths["/usage"].get["x-required-scope"] = "audit:read"; }, "x-required-scope changed"],
    ["a field missing from what webhooks are sent", (next) => { delete next.components.schemas.WebhookEvent.properties.id; }, "webhook event.id: removed"],
    ["no more webhooks", (next) => { delete next.webhooks; }, "webhook event: removed"],
    ["another base path", (next) => { next.servers = [{ url: "/v2" }]; }, "servers changed"],
    ["another way to authenticate", (next) => { next.components.securitySchemes.bearer.scheme = "basic"; }, "security scheme bearer changed"],
    ["a removed request field", (next) => { delete runBody(next).properties.maxTokens; }, "body.maxTokens: removed"],
    ["a required request field", (next) => { runBody(next).properties.x = {}; runBody(next).required.push("x"); }, "body.x: now required"],
    ["a lower maximum in a request", (next) => { runBody(next).properties.deadlineMs.maximum /= 2; }, "body.deadlineMs: maximum changed"],
    ["a new limit in a request", (next) => { runBody(next).properties.input.maxProperties = 5; }, "body.input: maxProperties changed"],
    ["another default", (next) => { runBody(next).properties.deadlineMs.default = 1_000; }, "body.deadlineMs: default changed"],
    ["another type", (next) => { runBody(next).properties.creationKey.type = "integer"; }, "body.creationKey: type changed"],
    ["a removed kind of step", (next) => { stepsOf(next).items.anyOf.pop(); }, "the alternatives changed"],
    ["a removed handler", (next) => { stepsOf(next).items.anyOf[0].properties.handler.anyOf[0].enum.pop(); }, "the alternatives changed"],
    ["a body that becomes required", (next) => { next.paths["/api-keys/{id}/rotate"].post.requestBody.required = true; }, "body now required"],
    ["a removed query parameter", (next) => { next.paths["/runs"].get.parameters.pop(); }, "query parameter to removed"],
    ["a required query parameter", (next) => { parameter(next, "status").required = true; }, "query parameter status now required"],
    ["a removed field in an answer", (next) => { delete next.components.schemas.Run.properties.publicStatus; }, "GET /runs/{id}: answer 200.publicStatus: removed"],
    ["a field that can now be absent", (next) => { next.components.schemas.Run.required.shift(); }, "answer 200.id: no longer always present"],
    ["a field that can now be null", (next) => { next.components.schemas.Run.properties.workflowName.type = ["string", "null"]; }, "answer 200.workflowName: type changed"],
    ["another format in an answer", (next) => { next.components.schemas.Run.properties.id.format = "ulid"; }, "answer 200.id: format changed"],
    ["a removed value of an open enum", (next) => { next.components.schemas.Step.properties.kind["x-extensible-enum"].pop(); }, "value REMOTE removed"],
    ["another success status", (next) => { const { responses } = next.paths["/runs"].post; responses["202"] = responses["201"]; delete responses["201"]; }, "answer 201 removed"],
    ["a keyword it does not know", (next) => { runBody(next).properties.input.not = {}; }, "body.input: not changed"],
  ])("refuses %s", (_name, change, message) => expect(after(change).join("\n")).toContain(message));
});

describe("unknownFields", () => {
  const paths = (schema: { parse(value: unknown): unknown }, given: unknown) =>
    unknownFields(given, schema.parse(given)).map((issue) => [...issue.path, ...(issue as { keys: string[] }).keys].join("."));
  const run = { workflowVersionId: "6f1c1b0e-6d0c-4c55-9d2f-0f6f6b0e6a11" };

  it("finds them at any depth", () => {
    expect(paths(createRunSchema, { ...run, input: {}, maxToken: 5, retryPolicy: { maxAttempt: 1 } })).toEqual(["maxToken", "retryPolicy.maxAttempt"]);
    expect(paths(createWorkflowVersionSchema, { version: 1, definition: { steps: [{ key: "a", handler: "finalize", retries: 2 }] } })).toEqual(["definition.steps.0.retries"]);
  });

  it("leaves a run's own input alone", () => {
    expect(paths(createRunSchema, { ...run, input: { any: { thing: [{ goes: null }] } } })).toEqual([]);
  });
});
