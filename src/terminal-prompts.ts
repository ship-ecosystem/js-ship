import { createInterface, emitKeypressEvents } from "node:readline";
import type { AskInit } from "./interactive.js";
import { BACK } from "./wizard.js";
import { ProcessError } from "./errors.js";
import { heading, detail, paint, terminalText, useColor } from "./terminal.js";
import { wizardFooter } from "./wizard-footer.js";

export interface TerminalPrompter { ask: AskInit; inform(message: string): void; close(): void }
export const richTerminal = (): boolean => !!process.stdin.isTTY && useColor();
const initTitle = "Ship · Initialize project";
function choiceLabel(question: Parameters<AskInit>[0], value: string): string {
  if (value === "none") return "None";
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
  process.stdout.write("\x1b[?1049h\x1b[2J\x1b[H");
  const footer = wizard ? wizardFooter() : undefined;
  const output = footer?.output ?? process.stdout;
  let closed = false, active: AbortController | undefined, backwards = false, terminated = false;
  const restore = () => {
    if (closed) return;
    closed = true;
    footer?.close();
    process.stdout.write("\x1b[?25h\x1b[?1049l");
    process.stdin.off("keypress", keypress);
    process.off("exit", restore); process.off("SIGTERM", terminate);
    if (process.stdin.isTTY) process.stdin.setRawMode(wasRaw);
    if (wasPaused) process.stdin.pause();
  };
  const keypress = (_text: string, key: { ctrl?: boolean; name?: string }) => {
    if (wizard && active && key?.ctrl && key.name === "u") {
      backwards = true;
      active.abort();
    }
  };
  const terminate = () => { terminated = true; active?.abort(); };
  emitKeypressEvents(process.stdin);
  process.stdin.on("keypress", keypress);
  process.on("exit", restore); process.on("SIGTERM", terminate);
  prompts.intro(title, { output });
  return {
    inform: message => message.startsWith("WARNING: ") ? prompts.log.warn(message.slice(9), { output }) : prompts.log.info(message, { output }),
    ask: async question => {
      if (terminated) throw new ProcessError(cancelled, 143);
      backwards = false;
      active = new AbortController();
      footer?.update(question.choices ? question.multiple ? "multiselect" : "select" : "text");
      if (footer && !footer.active) prompts.log.info("Ctrl+U Back · Ctrl+C Cancel", { output });
      if (question.hint) prompts.log.info(question.hint, { output });
      const common = { message: terminalText(question.label), signal: active.signal, output };
      const option = (value: string) => ({ value, label: choiceLabel(question, value) });
      const choices = question.choices?.map(option);
      let answer: string | string[] | symbol;
      try {
        if (question.multiple && choices) answer = await prompts.multiselect({ ...common, required: false, showInstructions: !footer?.active,
          options: choices, initialValues: question.defaultValue === "none" ? [] : question.defaultValue.split(",").filter(v => question.choices!.includes(v)) });
        else if (choices) {
          const groupedChoices = question.choiceGroups?.flatMap(({ label, choices }) => [
            { value: Symbol(label), label: paint(["bold", "cyanBright"], terminalText(label)), disabled: true },
            ...choices.map(option),
          ]);
          answer = await prompts.select<string | symbol>({ ...common,
            options: groupedChoices ?? choices, initialValue: question.defaultValue, showInstructions: !footer?.active });
        }
        else answer = await prompts.text({ ...common, initialValue: question.defaultValue === question.emptyValue ? "" : question.defaultValue,
          validate: value => !question.validate || question.validate(value?.trim() || question.emptyValue || question.defaultValue) ? undefined : "Enter a valid value." });
      } finally { active = undefined; }
      if (backwards) return BACK;
      if (terminated) throw new ProcessError(cancelled, 143);
      if (prompts.isCancel(answer)) throw new ProcessError(cancelled, 130);
      if (Array.isArray(answer)) return answer.join(",") || "none";
      const value = String(answer);
      return value.trim() || question.emptyValue === undefined ? value : question.emptyValue;
    },
    close: restore,
  };
}
function plainPrompter(title: string, wizard: boolean, cancelled: string): TerminalPrompter {
  const keyNavigation = !!process.stdin.isTTY && process.env.TERM !== "dumb";
  const terminal = createInterface({ input: process.stdin, output: process.stdout, terminal: keyNavigation });
  const lines = terminal[Symbol.asyncIterator]();
  let interrupted = false, waiting = false;
  terminal.on("SIGINT", () => { interrupted = true; terminal.close(); });
  if (wizard && keyNavigation) {
    const back = (_text: string, key: { ctrl?: boolean; name?: string }) => {
      if (waiting && key?.ctrl && key.name === "u") {
        process.stdout.write("\n");
        terminal.emit("line", BACK);
      }
    };
    process.stdin.on("keypress", back);
    terminal.once("close", () => process.stdin.off("keypress", back));
  }
  heading(title);
  if (wizard) detail(`Enter accepts the default. ${keyNavigation ? "Ctrl+U" : "Type :back"} to go back · Ctrl+C to cancel.`);
  return {
    inform: message => detail(message),
    ask: async question => {
      if (question.hint) detail(question.hint);
      if (question.choices?.length) {
        let number = 0;
        const indent = question.choiceGroups ? "    " : "  ";
        const entry = (choice: string) =>
          `${indent}${++number}. ${choiceLabel(question, choice)}${choice === question.defaultValue ? " (default)" : ""}`;
        const menu = question.choiceGroups?.flatMap(({ label, choices }) => [`  ${terminalText(label)}`, ...choices.map(entry)])
          ?? question.choices.map(entry);
        process.stdout.write(menu.join("\n") + "\n");
      }
      const defaultValue = question.choices && question.defaultValue === "none" ? "None"
        : question.defaultValue === question.emptyValue ? "" : terminalText(question.defaultValue);
      const initial = keyNavigation && question.emptyValue !== undefined ? defaultValue : "";
      const instructions = question.multiple ? " (comma-separated numbers, - to clear)" :
        question.emptyValue && defaultValue && !initial ? " (- to clear)" : "";
      const suffix = defaultValue && !initial ? ` [${defaultValue}]` : "";
      process.stdout.write(`${terminalText(question.label)}${instructions}${suffix}: `);
      if (initial) terminal.write(initial);
      waiting = true;
      const line = await lines.next();
      waiting = false;
      if (line.done) throw new ProcessError(interrupted ? cancelled : `Input closed. ${cancelled}`, interrupted ? 130 : 1);
      const value = line.value.trim();
      if (value === "-" && (question.multiple || question.emptyValue)) return question.emptyValue ?? "none";
      if (!value && keyNavigation && question.emptyValue !== undefined) return question.emptyValue;
      if (value.toLowerCase() === "none" && (question.multiple || question.choices?.includes("none"))) return "none";
      if (!question.choices || !value || value === BACK || value === "none") return value;
      return value.split(",").map(part => /^\d+$/.test(part.trim()) ? question.choices![Number(part.trim()) - 1] ?? part.trim() : part.trim()).join(",");
    },
    close: () => terminal.close(),
  };
}
