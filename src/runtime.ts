import { setTimeout as delay } from "node:timers/promises";
import type { Runner } from "./process.js";
import { ConfigError } from "./errors.js";

interface StatusRecord {
  Service?: string; State?: string; Health?: string; ExitCode?: number;
  Publishers?: { TargetPort?: number; PublishedPort?: number; URL?: string; Protocol?: string }[];
}
export function statusRecords(output: string): StatusRecord[] {
  const lines = output.trim().split(/\r?\n/).filter(Boolean);
  try {
    const parsed: unknown[] = lines.map(line => JSON.parse(line) as unknown);
    return (parsed.length === 1 && Array.isArray(parsed[0]) ? parsed[0] : parsed).filter((v): v is StatusRecord => typeof v === "object" && v !== null);
  } catch { throw new ConfigError(["Docker Compose returned invalid container status JSON."]); }
}

export function httpProbe(port: number, health?: string | null): string[] {
  const url = JSON.stringify(`http://127.0.0.1:${port}${health ?? "/"}`);
  return ["node", "-e", `fetch(${url}, { redirect: "manual", signal: AbortSignal.timeout(4000) }).then(r => process.exit(${health ? "r.ok ? 0 : 1" : "0"}), () => process.exit(1))`];
}

export async function waitForStack(prefix: readonly string[], root: string, app: string, port: number, runner: Runner, timeoutMs?: number): Promise<number>;
export async function waitForStack(prefix: readonly string[], root: string, app: string, port: number, runner: Runner, timeoutMs: number, requirePort: boolean): Promise<number | null>;
export async function waitForStack(prefix: readonly string[], root: string, app: string, port: number, runner: Runner, timeoutMs = 180_000, requirePort = true): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;
  let pending = "containers have not started";
  while (Date.now() < deadline) {
    const records = statusRecords(await runner([...prefix, "ps", "--all", "--format", "json"], root, { capture: true }));
    const fatal = records.filter(row => ["exited", "dead", "restarting"].includes(row.State ?? "") || row.Health === "unhealthy");
    if (fatal.length) throw new ConfigError(fatal.map(row => `${row.Service} is ${row.State} (${row.Health || "no healthcheck"}); run ship logs ${row.Service}.`));
    const appRecord = records.find(row => row.Service === app);
    const published = appRecord?.Publishers?.find(p => Number(p.TargetPort) === port && (p.Protocol ?? "tcp") === "tcp" && p.PublishedPort)?.PublishedPort;
    if (published && appRecord?.State === "running") {
      try {
        const response = await fetch(`http://127.0.0.1:${published}/`, { signal: AbortSignal.timeout(1500), redirect: "manual" });
        await response.body?.cancel();
        return published;
      } catch { pending = `app has not answered HTTP on port ${published}`; }
    } else if (!requirePort && appRecord?.State === "running") {
      try {
        await runner([...prefix, "exec", "-T", app, ...httpProbe(port)], root, { capture: true, timeoutMs: 5000 });
        return null;
      } catch (error) {
        if (!(error instanceof Error && "exitCode" in error) || error.exitCode === 130 || error.exitCode === 143) throw error;
        pending = "app has not answered HTTP inside its container";
      }
    } else pending = requirePort ? "app is not running with a published HTTP port" : "app is not running";
    await delay(500);
  }
  throw new ConfigError([`Stack did not become ready: ${pending}. Run ship logs.`]);
}
