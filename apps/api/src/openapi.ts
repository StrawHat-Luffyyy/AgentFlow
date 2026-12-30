// The OpenAPI document of /v1, generated from the table the routes are built from.
import { errorSchema, namedSchemas, operations, webhookEventSchema, type Operation } from "@agentflow/shared/contract";
import { z } from "zod";

export type JsonObject = { [key: string]: unknown };

const refTo = (id: string) => `#/components/schemas/${id}`;

function toJsonSchemaOptions(io: "input" | "output") {
  return {
    io,
    unrepresentable: "any",
    override: ({ zodSchema, jsonSchema }: { zodSchema: z.core.$ZodTypes; jsonSchema: z.core.JSONSchema.BaseSchema }) => {
      const { type } = zodSchema._zod.def;
      if (type === "date") Object.assign(jsonSchema, { type: "string", format: "date-time" });
      // The format says it already, and more readably.
      if (jsonSchema.format === "uuid" || jsonSchema.format === "date-time") delete jsonSchema.pattern;
      if (type === "record") delete jsonSchema.propertyNames;
      if (type === "object") {
        // Requests may not hold fields the document does not name. Answers may: a later version adds some.
        if (io === "output") {
          if (jsonSchema.additionalProperties === false) delete jsonSchema.additionalProperties;
        } else jsonSchema.additionalProperties ??= false;
      }
    },
  } as const;
}

function withoutIds({ $schema: _schema, $id: _id, ...schema }: JsonObject): JsonObject {
  return schema;
}

const requestSchema = (schema: z.ZodType) => withoutIds(z.toJSONSchema(schema, toJsonSchemaOptions("input")) as JsonObject);

/** What any operation may answer besides its result. */
const failures = {
  "400": "The request is not valid. `details` says why.",
  "401": "No valid credential.",
  "403": "The caller may not do this.",
  "404": "It does not exist, or belongs to another tenant.",
  "409": "It conflicts with the current state.",
  "413": "The body is larger than 1 MB.",
  "429": "A limit is reached. `RATE_LIMITED` names the wait in `Retry-After`.",
  "503": "Temporarily unavailable. Try again after `Retry-After` seconds.",
  default: "Any other failure.",
};

function describeOperation(name: string, operation: Operation): JsonObject {
  const parameters: JsonObject[] = [{ $ref: "#/components/parameters/Environment" }];
  if (operation.path.includes("{id}")) {
    parameters.push({ name: "id", in: "path", required: true, schema: operation.id ? requestSchema(operation.id) : { type: "string", format: "uuid" } });
  }
  if (operation.query) {
    const { properties, required = [] } = requestSchema(operation.query) as { properties: Record<string, JsonObject>; required?: string[] };
    for (const [key, { description, deprecated, ...schema }] of Object.entries(properties)) {
      parameters.push({
        name: key, in: "query", required: required.includes(key),
        ...(description ? { description } : {}), ...(deprecated ? { deprecated } : {}), schema,
      });
    }
  }
  const responseId = namedSchemas.get(operation.response)?.id;
  if (!responseId) throw new Error(`The response of ${name} has no name`);
  return {
    operationId: name,
    tags: [operation.path.split("/")[1]],
    summary: operation.summary,
    ...(operation.description ? { description: operation.description } : {}),
    // OpenAPI has no field for the scope of a plain bearer token.
    "x-required-scope": operation.scope,
    parameters,
    ...(operation.body ? {
      requestBody: {
        required: !operation.body.safeParse({}).success,
        content: { "application/json": { schema: requestSchema(operation.body) } },
      },
    } : {}),
    responses: {
      [String(operation.status ?? 200)]: {
        description: "Done.", content: { "application/json": { schema: { $ref: refTo(responseId) } } },
      },
      ...Object.fromEntries(Object.keys(failures).map((status) => [status, { $ref: `#/components/responses/${status}` }])),
    },
  };
}

export function openApiDocument(): JsonObject {
  const paths: Record<string, JsonObject> = {};
  for (const [name, operation] of Object.entries(operations)) {
    (paths[operation.path] ??= {})[operation.method] = describeOperation(name, operation);
  }
  const { schemas } = z.toJSONSchema(namedSchemas, { ...toJsonSchemaOptions("output"), uri: refTo });
  return {
    openapi: "3.1.0",
    info: {
      title: "AgentFlow API",
      version: "1",
      license: { name: "Apache-2.0", identifier: "Apache-2.0" },
      description: [
        "Within `/v1` changes are additive. An answer may gain fields, and a value marked `x-extensible-enum` may be one that is not listed, " +
          "so accept both. Fields that are not in this document can change at any time.",
        "A request with a field or a query parameter that is not in this document is refused.",
        "`x-required-scope` names the scope the caller must hold, if any.",
        "Every answer carries an `X-Request-Id`, which helps the operator find it in the logs.",
      ].join("\n\n"),
    },
    servers: [{ url: "/v1" }],
    security: [{ bearer: [] }],
    paths,
    webhooks: {
      event: {
        post: {
          summary: "What happened, sent to the environment's webhook endpoints.",
          description: "Answer 2xx within 10 seconds; anything else is tried again for about a day. The headers `webhook-id`, `webhook-timestamp` " +
            "and `webhook-signature` follow Standard Webhooks (https://www.standardwebhooks.com). Verify them before trusting the body.",
          security: [],
          requestBody: { required: true, content: { "application/json": { schema: { $ref: refTo(namedSchemas.get(webhookEventSchema)!.id) } } } },
          responses: { "2XX": { description: "Received." } },
        },
      },
    },
    components: {
      securitySchemes: {
        bearer: { type: "http", scheme: "bearer", description: "An API key (`af_...`), or a credential the operator configured." },
      },
      parameters: {
        Environment: {
          name: "X-AgentFlow-Environment", in: "header", required: false,
          description: "The environment to act in, for a caller who belongs to several. An API key always acts in its own.",
          schema: { type: "string", format: "uuid" },
        },
      },
      responses: Object.fromEntries(Object.entries(failures).map(([status, description]) =>
        [status, { description, content: { "application/json": { schema: { $ref: refTo(namedSchemas.get(errorSchema)!.id) } } } }])),
      schemas: Object.fromEntries(Object.entries(schemas).map(([id, schema]) => [id, withoutIds(schema as JsonObject)])),
    },
  };
}
