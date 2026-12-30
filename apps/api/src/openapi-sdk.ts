// The SDK's types and methods, generated from the OpenAPI document (ARCHITECTURE.md, Decision 15). The output
// imports nothing at run time, so the SDK needs neither zod nor a package of this workspace.
import type { JsonObject } from "./openapi.js";

type Schema = { [keyword: string]: any };

/** Names that would hide a global. */
const renamed: Record<string, string> = { Error: "ApiFailure" };
const nameOf = (reference: string) => {
  const name = reference.split("/").at(-1)!;
  return renamed[name] ?? name;
};
const capitalised = (name: string) => name[0]!.toUpperCase() + name.slice(1);
const literal = (value: unknown) => JSON.stringify(value);

// What a type can express, and what it leaves to the API to check. Any other keyword stops the
// generator, so that a new one in the contract cannot quietly become a type that is wrong.
const understood = new Set([
  "$ref", "type", "properties", "required", "additionalProperties", "items", "anyOf", "enum", "const", "x-extensible-enum",
  "description", "deprecated", "default", "format", "pattern", "minLength", "maxLength", "minItems", "maxItems", "minimum", "maximum", "exclusiveMinimum",
]);

function comment(lines: ReadonlyArray<string | false | undefined>, indent: string): string {
  const text = lines.filter(Boolean).join("\n").replaceAll("*/", "* /").split("\n");
  if (text.join("") === "") return "";
  return text.length === 1 ? `${indent}/** ${text[0]} */\n` : `${indent}/**\n${text.map((line) => `${indent} * ${line}\n`).join("")}${indent} */\n`;
}

/** `answer`: whether the API sends the value, rather than takes it. */
function typeOf(schema: Schema, answer: boolean, indent = ""): string {
  const unknown = Object.keys(schema).filter((keyword) => !understood.has(keyword));
  if (unknown.length > 0) throw new Error(`The SDK generator does not know the schema keyword ${unknown.join(", ")}`);
  if (schema.$ref) return nameOf(schema.$ref);
  if ("const" in schema) return literal(schema.const);
  if (schema.enum) return schema.enum.map(literal).join(" | ");
  // `string & {}` keeps the known values as suggestions and still accepts others.
  if (schema["x-extensible-enum"]) return [...schema["x-extensible-enum"].map(literal), "(string & {})"].join(" | ");
  if (schema.anyOf) {
    const types = [...new Set<string>(schema.anyOf.map((entry: Schema) => typeOf(entry, answer, indent)))];
    return types.map((type) => type === "string" && types.some((other) => other.startsWith('"')) ? "(string & {})" : type).join(" | ");
  }
  if (Array.isArray(schema.type)) return schema.type.map((type: string) => typeOf({ ...schema, type }, answer, indent)).join(" | ");
  switch (schema.type) {
    case undefined: return answer ? "JsonValue" : "unknown";
    case "string": case "boolean": case "null": return schema.type;
    case "integer": case "number": return "number";
    case "array": {
      const entry = typeOf(schema.items, answer, indent);
      return /^\w+$/.test(entry) ? `${entry}[]` : `Array<${entry}>`;
    }
    case "object": return objectType(schema, answer, indent);
    default: throw new Error(`The SDK generator does not know the type ${schema.type}`);
  }
}

function objectType({ properties = {}, required = [], additionalProperties }: Schema, answer: boolean, indent: string): string {
  const inner = `${indent}  `;
  const fields = Object.entries<Schema>(properties).map(([name, field]) => {
    const optional = !required.includes(name);
    return comment([
      field.description, !answer && "default" in field && `Default: ${literal(field.default)}`, field.deprecated && "@deprecated",
    ], inner) + `${inner}${/^\w+$/.test(name) ? name : literal(name)}${optional ? "?" : ""}: ${typeOf(field, answer, inner)}${optional && !answer ? " | undefined" : ""};\n`;
  });
  if (additionalProperties) {
    const others = typeOf(additionalProperties, answer, inner);
    // An interface does not fit an index signature, and callers have interfaces for their data.
    if (fields.length === 0 && others === "unknown") return "object";
    fields.push(`${inner}[field: string]: ${others}${required.length < fields.length ? " | undefined" : ""};\n`);
  }
  return `{\n${fields.join("")}${indent}}`;
}

export function sdkSource(document: JsonObject): string {
  const { paths, components } = document as { paths: Record<string, Record<string, Schema>>; components: { schemas: Record<string, Schema> } };
  const types = Object.entries(components.schemas).map(([name, schema]) => `export interface ${nameOf(name)} ${typeOf(schema, true)}\n`);
  const requests: string[] = [];
  const methods: string[] = [];
  for (const [path, byMethod] of Object.entries(paths)) {
    for (const [method, operation] of Object.entries(byMethod)) {
      const name: string = operation.operationId;
      const parameters: Schema[] = operation.parameters.filter((parameter: Schema) => parameter.in);
      const query = parameters.filter((parameter) => parameter.in === "query");
      const body: Schema | undefined = operation.requestBody;
      const taken: string[] = [];
      const passed: string[] = [];
      if (path.includes("{id}")) {
        taken.push("id: string");
        passed.push("id");
      }
      const take = (kind: "query" | "body", typeName: string, schema: Schema, required: boolean) => {
        requests.push(`export type ${typeName} = ${typeOf(schema, false)};\n`);
        taken.push(`${kind}${required ? "" : "?"}: ${typeName}`);
        passed.push(kind);
      };
      if (query.length > 0) {
        const required = query.filter((parameter) => parameter.required).map((parameter) => parameter.name);
        take("query", `${capitalised(name)}Query`, {
          type: "object", required,
          properties: Object.fromEntries(query.map(({ name: key, schema, description, deprecated }) =>
            [key, { ...schema, ...(description ? { description } : {}), ...(deprecated ? { deprecated } : {}) }])),
        }, required.length > 0);
      }
      if (body) take("body", `${capitalised(name)}Request`, body.content["application/json"].schema, body.required);
      taken.push("options?: RequestOptions");
      const success = Object.keys(operation.responses).find((status) => status.startsWith("2"))!;
      const answer = nameOf(operation.responses[success].content["application/json"].schema.$ref);
      const scope: string | null = operation["x-required-scope"];
      methods.push(comment([`${operation.summary}.`, operation.description, scope !== null && `Needs the scope \`${scope}\`.`], "  ") +
        `  ${name}(${taken.join(", ")}): Promise<${answer}> {\n` +
        `    return this.send(${[literal(method.toUpperCase()), literal(path), `{ ${passed.join(", ")} }`.replace("{  }", "{}"), "options"].join(", ")});\n  }\n`);
    }
  }
  return [
    "// Generated from apps/api/openapi.v1.json by `pnpm openapi`. Do not edit.\n" +
      'import type { RequestOptions } from "./client.js";\n',
    "export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };\n",
    ...types,
    ...requests,
    "/** Every operation of the `/v1` API. */\nexport abstract class Operations {\n" +
      "  protected abstract send<Answer>(\n    method: string, path: string, given: { id?: string; query?: object | undefined; body?: object | undefined }, options?: RequestOptions,\n  ): Promise<Answer>;\n\n" +
      `${methods.join("\n")}}\n`,
  ].join("\n");
}
