import type { FrameworkAdapter } from "./contracts.js";

const builtinGroups = [
  ["Full-stack web apps", ["next", "nuxt", "sveltekit", "tanstack-start"]],
  ["Frontend apps", ["react", "vue", "svelte", "angular"]],
  ["Static site generators", ["vitepress", "gatsby", "astro"]],
  ["Backends and APIs", ["expressjs", "fastify", "hono", "nestjs", "generic"]],
] as const;

const frameworkNames = new Map([
  ["next", "Next.js"], ["nuxt", "Nuxt"], ["sveltekit", "SvelteKit"], ["astro", "Astro"],
  ["angular", "Angular"], ["tanstack-start", "TanStack Start"], ["gatsby", "Gatsby"],
]);

export function frameworkLabel(adapter: FrameworkAdapter): string {
  return adapter.label === adapter.key ? frameworkNames.get(adapter.key) ?? adapter.label : adapter.label;
}

export function frameworkGroups(keys: Iterable<string>): { label: string; choices: string[] }[] {
  const remaining = new Set(keys);
  const groups: { label: string; choices: string[] }[] = [];
  for (const [label, members] of builtinGroups) {
    const choices = members.filter(key => remaining.delete(key));
    if (choices.length) groups.push({ label, choices });
  }
  if (remaining.size) groups.push({ label: "Project extensions", choices: [...remaining] });
  return groups;
}
