import type { ProcessConfig, ProjectManifest, ShipConfig } from "./contracts.js";
import { scriptCommand } from "./package-managers.js";
export interface ProcessSuggestion { label: string; definition: ProcessConfig }
export interface ReleaseDescription { health?: string | null; urlSetting?: string | null; requiredEnv?: readonly string[]; console?: Readonly<Record<string, readonly string[]>> }
export function serverScriptCommand(config: ShipConfig, script: string | null): readonly string[] {
  return config.javascriptRuntime === "bun" && script ? ["bun", "run", "--bun", script] : scriptCommand(config, script);
}
export function scriptProcessSuggestions(config: ShipConfig, manifest: ProjectManifest): Record<string, ProcessSuggestion> {
  if (config.deployment === "static") return {};
  const queue = !!(manifest.dependencies?.bullmq || manifest.dependencies?.["@nestjs/bullmq"]);
  const suggestions: Record<string, ProcessSuggestion> = {};
  for (const script of Object.keys(manifest.scripts ?? {})) {
    const worker = /^(?:worker|queue:work(?:er)?|bullmq:work(?:er)?)(?::[a-z0-9_-]+)?$/.test(script);
    const scheduler = /^(?:schedule(?:r)?|(?:queue|bullmq):schedule(?:r)?)(?::[a-z0-9_-]+)?$/.test(script);
    const other = /^(?:queue|realtime|socket(?:s)?|ws)(?::[a-z0-9_-]+)?$/.test(script);
    if (!worker && !scheduler && !other) continue;
    const label = queue && (worker || scheduler) ? `BullMQ ${worker ? "worker" : "scheduler"} (${script})` : `package script ${script}`;
    suggestions[script.replaceAll(":", "-")] = { label, definition: serverScriptCommand(config, script) };
  }
  return suggestions;
}
