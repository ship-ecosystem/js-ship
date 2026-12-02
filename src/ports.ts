import type { ComposeModel, Environment } from "./contracts.js";
import { ConfigError } from "./errors.js";
import { createServer } from "node:net";
import { createSocket } from "node:dgram";

export interface PublishedPort {
  variable: string;
  defaultPort: number;
  protocol: string;
  mapping: string | Record<string, unknown>;
  label?: string;
}

const portLabels = new Map([
  ["clickhouse:8123", "ClickHouse HTTP"], ["clickhouse:9000", "ClickHouse native SQL"],
  ["garage:3900", "Garage S3 API"], ["garage:3903", "Garage admin UI and API"],
  ["seaweedfs:8333", "SeaweedFS S3 API"], ["seaweedfs:8888", "SeaweedFS filer UI"],
  ["meilisearch:7700", "Meilisearch API and search preview"],
]);

export function portNumber(value: unknown): number | undefined {
  const text = String(value);
  if (!/^[0-9]{1,5}(?![\s\S])/.test(text)) return;
  const number = Number(text);
  if (number > 0 && number <= 65535) return number;
}

/** Detect the common case of another local process already using a development port. */
export function localPortAvailable(port: number, protocol: string): Promise<boolean> {
  if (protocol === "sctp" || process.env.DOCKER_HOST || process.env.DOCKER_CONTEXT) return Promise.resolve(true);
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") resolve(false);
      else if (error.code === "EACCES" || error.code === "EPERM") resolve(true);
      else reject(error);
    };
    if (protocol === "udp") {
      const socket = createSocket("udp4");
      socket.once("error", error => { socket.close(); onError(error); });
      socket.bind(port, "127.0.0.1", () => socket.close(() => resolve(true)));
    } else {
      const server = createServer();
      server.once("error", onError);
      server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
    }
  });
}

/** Colons inside bracketed IPv6 addresses and Compose expressions are data. */
function portSegments(mapping: string): string[] {
  const parts: string[] = [];
  let start = 0, depth = 0, bracketed = false;
  for (let index = 0; index < mapping.length; index++) {
    const character = mapping[index];
    if (character === "$" && mapping[index + 1] === "{") { depth++; index++; }
    else if (character === "}" && depth) depth--;
    else if (!depth) {
      if (character === "[") bracketed = true;
      else if (character === "]") bracketed = false;
      else if (character === ":" && !bracketed) {
        parts.push(mapping.slice(start, index));
        start = index + 1;
      }
    }
  }
  return depth || bracketed ? [] : [...parts, mapping.slice(start)];
}

const setting = /^\$\{([A-Za-z_][A-Za-z0-9_]*):-(.+)\}$/;

function defaultNumber(value: string): number | undefined {
  const expression = setting.exec(value);
  return expression ? defaultNumber(expression[2]!) : portNumber(value);
}

function describePort(service: string, source: unknown, environment: Environment): [string, PublishedPort] | undefined {
  let host = "", target = "", address = "", protocol = "tcp";
  const long = source && typeof source === "object" && !Array.isArray(source) ? source as Record<string, unknown> : undefined;
  if (long) {
    target = String(long.target ?? "");
    host = String(long.published ?? "");
    protocol = String(long.protocol ?? "tcp");
  } else if (typeof source === "string" || typeof source === "number") {
    const segments = portSegments(String(source));
    if (segments.length < 1 || segments.length > 3) return;
    const specifiedProtocol = /\/(tcp|udp|sctp)$/.exec(segments.at(-1)!);
    if (specifiedProtocol) protocol = specifiedProtocol[1]!;
    target = segments.at(-1)!.slice(0, specifiedProtocol?.index);
    host = segments.at(-2) ?? "";
    address = segments.length === 3 ? segments[0]! : "";
  } else return;
  const containerPort = defaultNumber(target);
  const defaultPort = host && host !== "0" ? defaultNumber(host) : containerPort;
  if (!containerPort || !defaultPort || !["tcp", "udp", "sctp"].includes(protocol)) return;
  const suffix = protocol === "tcp" ? "" : `/${protocol}`;
  const variable = setting.exec(host)?.[1] ??
    `${service.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_HOST_PORT_${containerPort}${suffix.replace("/", "_").toUpperCase()}`;
  const published = setting.test(host) ? host : `\${${variable}:-${defaultPort}}`;
  const bind = environment === "development" ? "127.0.0.1" : address;
  const mapping = long ? { ...long, published, ...(environment === "development" ? { host_ip: "127.0.0.1" } : {}) }
    : `${bind ? `${bind}:` : ""}${published}:${target}${suffix}`;
  const label = portLabels.get(`${service.split("-")[0]}:${containerPort}`);
  return [`${service}:${containerPort}${suffix}`, { variable, defaultPort, protocol, mapping, ...(label ? { label } : {}) }];
}

export function availablePorts(model: ComposeModel, environment: Environment, serviceNames: Record<string, string> = {}, publishedOnly = false): Map<string, PublishedPort> {
  const result = new Map<string, PublishedPort>();
  const sources = new Map(Object.entries(serviceNames).map(([source, name]) => [name, source]));
  for (const [name, service] of Object.entries(model.services)) {
    for (const field of publishedOnly ? ["ports"] : ["ports", "expose"]) {
      const entries = service[field];
      if (entries === undefined) continue;
      if (!Array.isArray(entries)) {
        if (publishedOnly) continue;
        throw new ConfigError([`Service ${name} ${field} must be a Compose list.`]);
      }
      for (const value of entries) {
        const port = describePort(sources.get(name) ?? name, value, environment);
        if (!port) continue;
        const id = name + port[0].slice(port[0].indexOf(":"));
        if (!result.has(id)) result.set(id, port[1]);
      }
    }
  }
  return result;
}

export function selectPorts(model: ComposeModel, environment: Environment, ids: readonly string[], serviceNames?: Record<string, string>): void {
  const available = availablePorts(model, environment, serviceNames);
  for (const service of Object.values(model.services)) delete service.ports;
  for (const id of ids) {
    const port = available.get(id);
    if (!port) throw new ConfigError([`Unknown ${environment} published port ${id}. Available: ${[...available.keys()].join(", ") || "none"}.`]);
    const service = model.services[id.slice(0, id.indexOf(":"))]!;
    ((service.ports ??= []) as unknown[]).push(port.mapping);
  }
}
