// What a new version of the OpenAPI document would break for clients of the old one. It allows what is
// known to be additive and reports every other difference, so a kind of change nobody thought of fails.
import { isDeepStrictEqual } from "node:util";
import type { JsonObject } from "./openapi.js";

type Direction = "request" | "response";

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const objectOf = (value: unknown): JsonObject => (isObject(value) ? value : {});
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined ? [] : [value]);
const has = (list: unknown[], value: unknown) => list.some((entry) => isDeepStrictEqual(entry, value));

/** Text for people. */
const annotations = new Set(["title", "description", "summary", "deprecated", "examples", "example", "tags"]);
/** Keywords that allow more as their value grows, or as it shrinks. */
const upperBounds = new Set(["maximum", "exclusiveMaximum", "maxLength", "maxItems", "maxProperties"]);
const lowerBounds = new Set(["minimum", "exclusiveMinimum", "minLength", "minItems", "minProperties"]);

export function breakingChanges(before: JsonObject, after: JsonObject): string[] {
  const found: string[] = [];

  function resolve(document: JsonObject, value: unknown): JsonObject {
    let node = objectOf(value);
    while (typeof node.$ref === "string") {
      node = objectOf(node.$ref.slice(2).split("/").reduce<unknown>((parent, key) => objectOf(parent)[key], document));
    }
    return node;
  }

  /** Requests must accept all they did. Responses must hold nothing they did not. */
  function compareSchemas(oldSchema: unknown, newSchema: unknown, direction: Direction, at: string): string[] {
    const was = resolve(before, oldSchema), is = resolve(after, newSchema);
    const problems: string[] = [];

    if (was.anyOf !== undefined || is.anyOf !== undefined) {
      const { anyOf: oldBranches = [was], ...oldRest } = was, { anyOf: newBranches = [is], ...newRest } = is;
      const fits = (oldBranch: unknown, newBranch: unknown) => compareSchemas(oldBranch, newBranch, direction, at).length === 0;
      const olds = oldBranches as unknown[], news = newBranches as unknown[];
      const covered = direction === "request"
        ? olds.every((oldBranch) => news.some((newBranch) => fits(oldBranch, newBranch)))
        : news.every((newBranch) => olds.some((oldBranch) => fits(oldBranch, newBranch)));
      if (!covered) problems.push(`${at}: the alternatives changed`);
      // Beside `anyOf` on both sides there can be more keywords. With it on one side, they are in the branch.
      if (was.anyOf !== undefined && is.anyOf !== undefined) problems.push(...compareSchemas(oldRest, newRest, direction, at));
      return problems;
    }

    for (const key of new Set([...Object.keys(was), ...Object.keys(is)])) {
      if (annotations.has(key)) continue;
      const old = was[key], now = is[key];
      if (key === "properties") {
        const oldProperties = objectOf(old), newProperties = objectOf(now);
        for (const [name, schema] of Object.entries(oldProperties)) {
          if (newProperties[name] === undefined) problems.push(`${at}.${name}: removed`);
          else problems.push(...compareSchemas(schema, newProperties[name], direction, `${at}.${name}`));
        }
      } else if (key === "required") {
        const [demanded, given] = direction === "request" ? [listOf(now), listOf(old)] : [listOf(old), listOf(now)];
        for (const name of demanded.filter((entry) => !has(given, entry))) {
          problems.push(`${at}.${String(name)}: ${direction === "request" ? "now required" : "no longer always present"}`);
        }
      } else if (key === "items" || (key === "additionalProperties" && isObject(old) && isObject(now))) {
        problems.push(...compareSchemas(old, now, direction, `${at}[]`));
      } else if (key === "x-extensible-enum") {
        for (const value of listOf(old).filter((entry) => !has(listOf(now), entry))) problems.push(`${at}: value ${String(value)} removed`);
      } else if (isDeepStrictEqual(old, now)) {
        continue;
      } else if (key === "default") {
        // Leaving a field out would now mean something else. In an answer it says nothing.
        if (direction === "request") problems.push(`${at}: default changed`);
      } else {
        // Every other keyword narrows what is valid, so without it more is.
        const wider = now === undefined ||
          ((key === "type" || key === "enum") && old !== undefined && listOf(old).every((entry) => has(listOf(now), entry))) ||
          (upperBounds.has(key) && Number(now) >= Number(old)) || (lowerBounds.has(key) && Number(now) <= Number(old));
        const narrower = old === undefined ||
          ((key === "type" || key === "enum") && now !== undefined && listOf(now).every((entry) => has(listOf(old), entry))) ||
          (upperBounds.has(key) && Number(now) <= Number(old)) || (lowerBounds.has(key) && Number(now) >= Number(old));
        if (!(direction === "request" ? wider : narrower)) {
          problems.push(`${at}: ${key} changed from ${JSON.stringify(old)} to ${JSON.stringify(now)}`);
        }
      }
    }
    return problems;
  }

  function contentOf(document: JsonObject, value: unknown): unknown {
    return objectOf(objectOf(resolve(document, value).content)["application/json"]).schema;
  }

  function compareOperations(was: JsonObject, is: JsonObject, at: string): void {
    for (const key of ["operationId", "x-required-scope", "security"]) {
      if (!isDeepStrictEqual(was[key], is[key])) found.push(`${at}: ${key} changed`);
    }

    const keyed = (document: JsonObject, operation: JsonObject) => new Map(listOf(operation.parameters).map((entry) => {
      const parameter = resolve(document, entry);
      return [`${String(parameter.in)} parameter ${String(parameter.name)}`, parameter];
    }));
    const oldParameters = keyed(before, was), newParameters = keyed(after, is);
    for (const [name, parameter] of oldParameters) {
      const now = newParameters.get(name);
      if (!now) found.push(`${at}: ${name} removed`);
      else found.push(...compareSchemas(parameter.schema, now.schema, "request", `${at}: ${name}`));
    }
    for (const [name, parameter] of newParameters) {
      if (parameter.required === true && oldParameters.get(name)?.required !== true) found.push(`${at}: ${name} now required`);
    }

    const oldBody = resolve(before, was.requestBody), newBody = resolve(after, is.requestBody);
    if (newBody.required === true && oldBody.required !== true) found.push(`${at}: body now required`);
    if (was.requestBody !== undefined) {
      if (is.requestBody === undefined) found.push(`${at}: body removed`);
      else found.push(...compareSchemas(contentOf(before, was.requestBody), contentOf(after, is.requestBody), "request", `${at}: body`));
    }

    const oldResponses = objectOf(was.responses), newResponses = objectOf(is.responses);
    for (const status of Object.keys(oldResponses)) {
      if (newResponses[status] === undefined) found.push(`${at}: answer ${status} removed`);
      else {
        found.push(...compareSchemas(
          contentOf(before, oldResponses[status]), contentOf(after, newResponses[status]), "response", `${at}: answer ${status}`));
      }
    }
    for (const status of Object.keys(newResponses)) {
      if (status.startsWith("2") && oldResponses[status] === undefined) found.push(`${at}: answer ${status} is new`);
    }
  }

  for (const key of ["servers", "security"]) {
    if (!isDeepStrictEqual(before[key], after[key])) found.push(`${key} changed`);
  }
  for (const [name, scheme] of Object.entries(objectOf(objectOf(before.components).securitySchemes))) {
    const now = objectOf(objectOf(objectOf(after.components).securitySchemes)[name]);
    if (now.type !== objectOf(scheme).type || now.scheme !== objectOf(scheme).scheme) found.push(`security scheme ${name} changed`);
  }
  const newPaths = objectOf(after.paths);
  for (const [path, methods] of Object.entries(objectOf(before.paths))) {
    for (const [method, operation] of Object.entries(objectOf(methods))) {
      const at = `${method.toUpperCase()} ${path}`;
      const now = objectOf(newPaths[path])[method];
      if (now === undefined) found.push(`${at}: removed`);
      else compareOperations(objectOf(operation), objectOf(now), at);
    }
  }
  // What receivers are sent is like an answer: they must find everything they did before.
  for (const [name, methods] of Object.entries(objectOf(before.webhooks))) {
    const now = objectOf(objectOf(objectOf(after.webhooks)[name]).post);
    if (now.requestBody === undefined) found.push(`webhook ${name}: removed`);
    else found.push(...compareSchemas(contentOf(before, objectOf(objectOf(methods).post).requestBody), contentOf(after, now.requestBody), "response", `webhook ${name}`));
  }
  return [...new Set(found)];
}
