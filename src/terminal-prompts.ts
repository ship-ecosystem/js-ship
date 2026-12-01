import { createInterface, emitKeypressEvents } from "node:readline";
import type { AskInit } from "./interactive.js";
import { BACK } from "./wizard.js";
import { ProcessError } from "./errors.js";
import { heading, detail, terminalText, useColor } from "./terminal.js";

export interface TerminalPrompter { ask: AskInit; inform(message: string): void; close(): void }
export const richTerminal = (): boolean => !!process.stdin.isTTY && useColor();
const initTitle = "Ship · Initialize project";
function choiceLabel(question: Parameters<AskInit>[0], value: string): string {
  const labels = question.choiceLabels;
  if (labels && Object.hasOwn(labels, value)) return terminalText(labels[value]!);
  return value === "yes" ? "Yes" : value === "no" ? "No" : terminalText(value);
}

export async function terminalInitPrompter(title = initTitle): Promise<TerminalPrompter> {
  const wizard = title === initTitle;
  const cancelled = wizard ? "Initialization cancelled; no files written." : "Cancelled; no files written.";
  if (!richTerminal()) return plainPrompter(title, wizard, cancelled);
  const prompts = await import("@clack/prompts");
  const wasRaw = !!process.stdin.isRaw, wasPaused = process.stdin.isPaused();
  let closed = false, active: AbortController | undefined, backwards = false, terminated = false;
  const restore = () => {
    if (closed) return;
    closed = true;
    process.stdout.write("\x1b[?25h\x1b[?1049l");
    process.stdin.off("keypress", keypress);
    process.off("exit", restore); process.off("SIGTERM", terminate);
    if (process.stdin.isTTY) process.stdin.setRawMode(wasRaw);
    if (wasPaused) process.stdin.pause();
  };
  const keypress = (_text: string, key: { ctrl?: boolean; name?: string }) => { if (wizard && key?.ctrl && key.name === "u") { backwards = true; active?.abort(); } };
  const terminate = () => { terminated = true; active?.abort(); };
  process.stdout.write("\x1b[?1049h\x1b[2J\x1b[H");
  emitKeypressEvents(process.stdin);
  process.stdin.on("keypress", keypress);
  process.on("exit", restore); process.on("SIGTERM", terminate);
  prompts.intro(title);
  if (wizard) prompts.log.info("Configure your development and production environment. Ctrl+U to go back · Ctrl+C to cancel.");
  return {
    inform: message => message.startsWith("WARNING: ") ? prompts.log.warn(message.slice(9)) : prompts.log.info(message),
    ask: async question => {
      if (terminated) throw new ProcessError(cancelled, 143);
      backwards = false;
      active = new AbortController();
      if (question.hint) prompts.log.info(question.hint);
      const common = { message: terminalText(question.label), signal: active.signal };
      const choices = question.choices?.map(value => ({ value, label: choiceLabel(question, value) }));
      let answer: string | string[] | symbol;
      try {
        if (question.multiple && choices) answer = await prompts.multiselect({ ...common, required: false,
          options: choices, initialValues: question.defaultValue === "none" ? [] : question.defaultValue.split(",").filter(v => question.choices!.includes(v)) });
        else if (choices) answer = await prompts.select({ ...common,
          options: wizard ? [...choices, { value: BACK, label: "← Back" }] : choices, initialValue: question.defaultValue });
        else answer = await prompts.text({ ...common, initialValue: question.defaultValue,
          validate: value => !question.validate || question.validate(value || question.defaultValue) || value === BACK ? undefined : "Enter a valid value." });
      } finally { active = undefined; }
      if (backwards) return BACK;
      if (terminated) throw new ProcessError(cancelled, 143);
      if (prompts.isCancel(answer)) throw new ProcessError(cancelled, 130);
      return Array.isArray(answer) ? answer.join(",") || "none" : String(answer);
    },
    close: restore,
  };
}
function plainPrompter(title: string, wizard: boolean, cancelled: string): TerminalPrompter {
  const terminal = createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY && process.env.TERM !== "dumb" });
  const lines = terminal[Symbol.asyncIterator]();
  let interrupted = false;
  terminal.on("SIGINT", () => { interrupted = true; terminal.close(); });
  heading(title);
  if (wizard) detail("Enter accepts the default. Type :back to go back or press Ctrl+C to cancel.");
  return {
    inform: message => detail(message),
    ask: async question => {
      if (question.hint) detail(question.hint);
      if (question.choices?.length) process.stdout.write(question.choices.map((choice, i) =>
        `  ${i + 1}. ${choiceLabel(question, choice)}${choice === question.defaultValue ? " (default)" : ""}`).join("\n") + "\n");
      process.stdout.write(`${terminalText(question.label)}${question.multiple ? " (comma-separated numbers or none)" : ""} [${terminalText(question.defaultValue)}]: `);
      const line = await lines.next();
      if (line.done) throw new ProcessError(interrupted ? cancelled : `Input closed. ${cancelled}`, interrupted ? 130 : 1);
      const value = line.value.trim();
      if (!question.choices || !value || value === BACK || value === "none") return value;
      return value.split(",").map(part => /^\d+$/.test(part.trim()) ? question.choices![Number(part.trim()) - 1] ?? part.trim() : part.trim()).join(",");
    },
    close: () => terminal.close(),
  };
}
