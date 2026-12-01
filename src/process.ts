import { spawn } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import { createReadStream } from "node:fs";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { ProcessError } from "./errors.js";
import { paint, useColor } from "./terminal.js";

export interface RunOptions { capture?: boolean; env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number; outputFd?: number }
export type Runner = (args: readonly string[], cwd: string, options?: RunOptions) => Promise<string>;
/** No host shell: argument arrays preserve spaces, quotes, dollar signs and proxy flags. */
export const run: Runner = async (args, cwd, options = {}) => {
  if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) throw new ProcessError("Process timeout must be positive.", 1);
  const [binary, ...rest] = args;
  if (!binary) throw new ProcessError("Cannot execute an empty command.", 1);
  return new Promise((resolve, reject) => {
    const child = spawn(binary, rest, { cwd, env: options.env ?? process.env, shell: false,
      stdio: options.outputFd !== undefined ? ["ignore", options.outputFd, options.outputFd]
        : options.input !== undefined ? ["pipe", options.capture ? "pipe" : "inherit", options.capture ? "pipe" : "inherit"]
        : options.capture ? ["ignore", "pipe", "pipe"] : "inherit" });
    let stdout = "", stderr = "", timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const timeout = options.timeoutMs === undefined ? undefined : setTimeout(() => {
      timedOut = true; child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 2000); killTimer.unref();
    }, options.timeoutMs);
    timeout?.unref();
    // A child may exit before reading stdin (for example an unsupported flag).
    child.stdin?.on("error", () => {});
    if (options.input !== undefined) child.stdin?.end(options.input);
    child.stdout?.on("data", (data: Buffer) => { stdout += data.toString(); });
    child.stderr?.on("data", (data: Buffer) => { stderr += data.toString(); });
    const forward = (signal: NodeJS.Signals) => { child.kill(signal); };
    const interrupt = () => forward("SIGINT");
    const terminate = () => forward("SIGTERM");
    process.on("SIGINT", interrupt); process.on("SIGTERM", terminate);
    const cleanup = () => { clearTimeout(timeout); clearTimeout(killTimer); process.off("SIGINT", interrupt); process.off("SIGTERM", terminate); };
    child.once("error", error => { cleanup(); reject(new ProcessError(`Cannot run ${binary}: ${error.message}`, 1)); });
    child.once("close", (code, signal) => {
      cleanup();
      if (timedOut) reject(new ProcessError(`${binary} timed out after ${options.timeoutMs}ms.`, 124, stdout, stderr));
      else if (code === 0) resolve(stdout);
      else reject(new ProcessError(`${binary} ${rest.slice(0, 2).join(" ")} failed${signal ? ` (${signal})` : ""}${stderr.trim() ? `: ${stderr.trim()}` : ""}`, code ?? (signal === "SIGINT" ? 130 : 143), stdout, stderr));
    });
  });
};

/** Finish the build before another process can use the terminal. */
export async function buildImages(args: readonly string[], cwd: string, runner: Runner, message: string, verbose = false): Promise<void> {
  if (verbose) {
    console.log(message);
    await runner(args, cwd, { input: "" });
    return;
  }

  const directory = await mkdtemp(join(tmpdir(), "ship-image-build-"));
  const path = join(directory, "build.log");
  try {
    const log = await open(path, "w+");
    const animate = process.stdin.isTTY && useColor() && process.env.CI === undefined;
    const frames = [..."⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"];
    let frame = 0, detail = "", reading = false, stopped = false, secondLine = false;
    const draw = () => {
      const lines = "\r\x1b[2K" + paint("cyan", frames[frame++ % frames.length]!) + " " + message;
      const width = Math.max(0, (process.stdout.columns ?? 80) - 3);
      const status = detail.slice(0, width);
      process.stdout.write(lines + (status || secondLine ? "\n\r\x1b[2K" + (status ? "  " + paint("dim", status) : "") + "\x1b[1A" : ""));
      secondLine ||= !!status;
    };
    const refresh = async () => {
      if (reading || stopped) return;
      reading = true;
      try {
        const { size } = await log.stat();
        const contents = Buffer.alloc(Math.min(size, 4096));
        await log.read(contents, 0, contents.length, size - contents.length);
        detail = stripVTControlCharacters(contents.toString()).split(/[\r\n]/).map(line => line.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim()).filter(Boolean).at(-1) ?? "";
        if (!stopped) draw();
      } catch { /* the log remains available for normal build diagnostics */ }
      finally { reading = false; }
    };
    let timer: NodeJS.Timeout | undefined;
    if (animate) {
      draw();
      timer = setInterval(() => void refresh(), 80);
    } else {
      console.log(message);
    }
    try {
      try {
        await runner(args, cwd, { outputFd: log.fd });
      } finally {
        if (timer) {
          stopped = true;
          clearInterval(timer);
          if (secondLine) process.stdout.write("\n\r\x1b[2K\x1b[1A");
          process.stdout.write("\r\x1b[2K" + message + "\n");
        }
        await log.close();
      }
    } catch (error) {
      await pipeline(createReadStream(path), process.stderr, { end: false }).catch(() => {});
      throw error;
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

type ComposeService = { build?: unknown; image?: string; pull_policy?: string };

async function overriddenServices(prefix: string[], cwd: string, service?: string, runner: Runner = run): Promise<Record<string, ComposeService> | undefined> {
  if (prefix.filter(arg => arg === "-f").length < 2) return;
  const model = await runner([...prefix, "config", "--no-env-resolution", "--format", "json", ...(service ? [service] : [])], cwd, { capture: true });
  return (JSON.parse(model) as { services: Record<string, ComposeService> }).services;
}

export async function runPullArgs(prefix: string[], cwd: string, service: string, runner?: Runner): Promise<string[]> {
  const services = await overriddenServices(prefix, cwd, service, runner);
  // An override can replace the generated build with an image that still needs to be pulled.
  return !services || services[service]?.build ? ["--pull", "never"] : [];
}

export async function startBuiltStack(prefix: string[], cwd: string, start: (args: string[]) => Promise<unknown>): Promise<void> {
  const services = await overriddenServices(prefix, cwd);
  // Match the --build pull policy for services with local builds and named images.
  const policies = Object.fromEntries(Object.entries(services ?? {}).filter(([, service]) =>
    service.build && service.image && service.pull_policy !== "never" && service.pull_policy !== "build",
  ).map(([name]) => [name, { pull_policy: "build" }]));
  if (!Object.keys(policies).length) {
    await start(prefix);
    return;
  }
  const directory = await mkdtemp(join(tmpdir(), "ship-compose-"));
  try {
    const overlay = join(directory, "built-images.json");
    await writeFile(overlay, JSON.stringify({ services: policies }));
    await start([...prefix, "-f", overlay]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
