import { chmod, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { ComposeModel } from "./contracts.js";
import { exists } from "./config.js";
import { parseEnv } from "./production.js";

export function* composeVariables(text: string) {
  for (const match of text.matchAll(/\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(:[+?-]|[+?-]|(?=\}))|\$([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const name = match[1] ?? match[3];
    if (!name) continue;
    const braced = match[1] !== undefined;
    const start = match.index + match[0].length;
    const end = text.indexOf("}", start);
    if (braced && end < 0) continue;
    const operation = match[2];
    const fallback = operation === ":-" || operation === "-" ? text.slice(start, end) : "";
    // An empty outer value lets Compose evaluate a nested legacy setting at runtime.
    yield { name, braced, required: operation === ":?" || operation === "?", defaultValue: fallback.includes("${") ? "" : fallback };
  }
}

/** Names and development defaults, never inferred from the host's environment. */
export function environmentDefaults(model: ComposeModel): Record<string, string> {
  const values: Record<string, string> = {};
  function visit(value: unknown): void {
    if (typeof value === "string") for (const variable of composeVariables(value)) {
      if (variable.braced && !Object.hasOwn(values, variable.name)) values[variable.name] = variable.defaultValue;
    }
    else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === "object") Object.values(value).forEach(visit);
  }
  visit(model);
  return values;
}
/** Append missing names only. Project-owned values and comments are preserved. */
async function appendEnvironment(path: string, values: Record<string, string>, privateFile = false): Promise<void> {
  const current = await exists(path) ? await readFile(path, "utf8") : "";
  const declared = parseEnv(current);
  const entries = Object.entries(values).filter(([key]) => !Object.hasOwn(declared, key));
  if (!entries.length) return;
  const added = entries.sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join("\n");
  await writeFile(path, `${current}${current && !current.endsWith("\n") ? "\n" : ""}\n# JavaScript Ship — review values before use\n${added}\n`, { mode: privateFile ? 0o600 : 0o644 });
  if (privateFile) await chmod(path, 0o600);
}
export async function writeEnvironmentExamples(root: string, development: ComposeModel, production: ComposeModel, additionalRequired: readonly string[] = []): Promise<void> {
  const defaults = environmentDefaults(development);
  const required = new Set([...JSON.stringify(production).matchAll(/\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*):\?/g)].flatMap(m => m[1] ? [m[1]] : []));
  for (const key of additionalRequired) { required.add(key); defaults[key] ??= ""; }
  await appendEnvironment(resolve(root, ".env"), defaults, true);
  await appendEnvironment(resolve(root, ".env.example"), defaults);
  await appendEnvironment(resolve(root, ".env.production.example"), Object.fromEntries(Object.entries(defaults).map(([key, value]) => [key, required.has(key) ? "CHANGE_ME" : value])));
}

/** Update only the last assignment for settings explicitly chosen in the port wizard. */
export async function updateHostPorts(path: string, values: Record<string, string>, privateFile = false): Promise<void> {
  if (!Object.keys(values).length) return;
  await appendEnvironment(path, values, privateFile);
  const current = await readFile(path, "utf8");
  const parsed = parseEnv(current);
  let updated = current;
  for (const [key, value] of Object.entries(values)) {
    if (parsed[key] === value) continue;
    const matches = [...updated.matchAll(new RegExp(`^([\\uFEFF \\t]*(?:export[ \\t]+)?${key}[ \\t]*=[ \\t]*)([^\\r\\n]*)`, "gm"))];
    const last = matches.at(-1);
    if (last) {
      const comment = /[ \t]+#.*$/.exec(last[2]!)?.[0] ?? "";
      updated = updated.slice(0, last.index) + last[1] + JSON.stringify(value) + comment + updated.slice(last.index + last[0].length);
    }
  }
  if (updated !== current) await writeFile(path, updated);
}
