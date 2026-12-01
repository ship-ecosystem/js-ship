import type { WriteStream } from "node:tty";
import { stripVTControlCharacters, styleText } from "node:util";

type Style = Parameters<typeof styleText>[0];

export function useColor(stream: WriteStream = process.stdout): boolean {
  return !!stream.isTTY && process.env.TERM !== "dumb" && process.env.NO_COLOR === undefined;
}

export function paint(style: Style, value: string, stream: WriteStream = process.stdout): string {
  return useColor(stream) ? styleText(style, value, { validateStream: false }) : value;
}

export function terminalText(value: string): string {
  return stripVTControlCharacters(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
}

export function heading(title: string, stream: WriteStream = process.stdout): void {
  stream.write(`\n${paint(["bold", "cyan"], title, stream)}\n`);
}

export function detail(message: string, stream: WriteStream = process.stdout): void {
  const line = message.split(/(`[^`]+`)/g).map((part, index) =>
    index % 2 ? paint(["bold", "cyan"], terminalText(part.slice(1, -1)), stream) : terminalText(part)).join("");
  stream.write(`  ${line}\n`);
}

export function success(message: string): void {
  console.log(`${paint(["bold", "green"], "[OK]")} ${message}`);
}

export function warning(message: string): void {
  console.error(`${paint(["bold", "yellow"], "ship: warning:", process.stderr)} ${message}`);
}

export function failure(message: string): void {
  console.error(`${paint(["bold", "red"], "ship:", process.stderr)} ${message}`);
}

export function diagnostics(title: "Problems" | "Warnings", messages: readonly string[]): void {
  if (!messages.length) return;
  const stream = process.stderr;
  const color = title === "Problems" ? "redBright" : "yellowBright";
  stream.write(`\n${paint(["bold", color], title, stream)}\n`);
  const bullet = paint(color, "-", stream);
  for (const message of messages) stream.write(`  ${bullet} ${message.split("\n").map(terminalText).join("\n    ")}\n`);
}

const statusStyles: Readonly<Partial<Record<string, Style>>> = {
  OK: "green", WARNING: "yellow", ERROR: "red",
  Added: ["bold", "greenBright"], Updated: ["bold", "yellowBright"], Removed: ["bold", "redBright"], Unchanged: "dim",
  running: "green", healthy: "green", unhealthy: "red", missing: "red", dead: "red", exited: "red",
  starting: "yellow", paused: "yellow", restarting: "yellow", created: "yellow", "—": "dim",
};

function wrap(value: string, width: number): string[] {
  const lines: string[] = [];
  while (value.length > width) {
    const space = value.lastIndexOf(" ", width);
    const end = space > 0 ? space : width;
    lines.push(value.slice(0, end));
    value = value.slice(end).trimStart();
  }
  return [...lines, value];
}

/** Render human-readable data on a terminal or in a redirected plain-text report. */
export function table(title: string, headers: readonly string[], rows: readonly (readonly string[])[]): void {
  heading(title);
  if (!rows.length) {
    detail("None.");
    return;
  }
  const available = Math.max(20, (process.stdout.isTTY ? process.stdout.columns || 80 : 110) - 4);
  const cells = rows.map(row => row.map(terminalText));
  const widths = headers.map((header, column) => cells.reduce(
    (width, row) => Math.max(width, Math.min(available, row[column]?.length ?? 0)), header.length));
  const minimums = headers.map((header, column) => Math.min(widths[column]!, Math.max(12, header.length)));
  const total = (sizes: readonly number[]) => sizes.reduce((sum, size) => sum + size, (headers.length - 1) * 2);
  const statusColumn = headers.indexOf("Status");
  const styled = (column: number, row: readonly string[], value: string) => {
    if (column === 0) {
      const change = row[statusColumn];
      return paint(change === "Updated" || change === "Removed"
        ? statusStyles[change]! : ["bold", "cyanBright"], value);
    }
    const source = row[column]!;
    const status = ["Status", "State", "Health"].includes(headers[column]!) && Object.hasOwn(statusStyles, source) ? statusStyles[source] : undefined;
    return status ? paint(status, value) : value;
  };
  if (total(minimums) > available) {
    for (const row of cells) {
      for (const line of wrap(row[0]!, available)) console.log(`  ${styled(0, row, line)}`);
      for (let column = 1; column < headers.length; column++) {
        const header = headers[column]!;
        const inline = header.length + 18 <= available + 4;
        const indent = " ".repeat(inline ? header.length + 6 : 6);
        const [first, ...rest] = wrap(row[column]!, Math.max(10, available + 4 - indent.length));
        if (inline) {
          console.log(`    ${paint("dim", header)}  ${styled(column, row, first!)}`);
        } else {
          console.log(`    ${paint("dim", header)}`);
          console.log(`${indent}${styled(column, row, first!)}`);
        }
        for (const line of rest) console.log(`${indent}${styled(column, row, line)}`);
      }
    }
    return;
  }
  while (total(widths) > available) {
    const column = widths.reduce((largest, width, index) =>
      width - minimums[index]! > widths[largest]! - minimums[largest]! ? index : largest, 0);
    widths[column]!--;
  }
  console.log(`  ${paint(["bold", "cyan"], headers.map((header, column) => header.padEnd(widths[column]!)).join("  ").trimEnd())}`);
  console.log(`  ${paint("dim", widths.map(width => "-".repeat(width)).join("  "))}`);
  for (const row of cells) {
    const wrapped = row.map((value, column) => wrap(value, widths[column]!));
    for (let line = 0; line < Math.max(...wrapped.map(cell => cell.length)); line++) {
      console.log("  " + wrapped.map((cell, column) =>
        styled(column, row, (cell[line] ?? "").padEnd(column === headers.length - 1 ? 0 : widths[column]!))).join("  "));
    }
  }
}
