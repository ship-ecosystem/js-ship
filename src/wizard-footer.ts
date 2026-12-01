import { Writable } from "node:stream";
import { paint } from "./terminal.js";

type PromptKind = "text" | "select" | "multiselect";

function shortcutLines(kind: PromptKind, columns: number): string[] {
  const shortcuts = [
    ...(kind === "text" ? [] : ["↑↓ Move"]),
    ...(kind === "multiselect" ? ["Space Toggle"] : []),
    "Enter Continue", "Ctrl+U Back", "Ctrl+C Cancel",
  ];
  const lines: string[] = [];
  let line = "";
  for (const shortcut of shortcuts) {
    const next = line ? `${line} · ${shortcut}` : shortcut;
    if (next.length <= columns || !line) line = next;
    else {
      lines.push(line);
      line = shortcut;
    }
  }
  return [...lines, line];
}

/** Keep the guide outside the prompt's scroll area on the alternate screen. */
export function wizardFooter() {
  const terminal = process.stdout;
  let kind: PromptKind = "text", reserved = 0, footerStart = 0, queued = false, closed = false;
  const columns = () => terminal.columns || 80;
  const rows = () => terminal.rows || 24;
  const redraw = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (closed || !footerStart) return;
      const lines = shortcutLines(kind, columns() - 2);
      // Clack erases below the cursor when its frame shrinks. Paint the footer
      // again after the frame is written and return to the exact prompt position.
      let footer = "\x1b7";
      for (let index = 0; index < reserved; index++) {
        const line = lines[index - (reserved - lines.length)] ?? "";
        const left = Math.floor((columns() - line.length) / 2);
        footer += `\x1b[${footerStart + index};1H\x1b[2K${" ".repeat(left)}${paint("dim", line)}`;
      }
      terminal.write(footer + "\x1b8");
    });
  };
  const output = new Writable({
    write(chunk, encoding, callback) {
      terminal.write(chunk, encoding, callback);
      redraw();
    },
  });
  Object.defineProperties(output, {
    columns: { get: columns },
    rows: { get: () => rows() - reserved },
  });
  const resize = () => {
    const room = columns() >= 18 && rows() >= 10;
    let clear = "";
    if (footerStart) for (let line = footerStart; line < footerStart + reserved && line <= rows(); line++) {
      clear += `\x1b[${line};1H\x1b[2K`;
    }
    reserved = room ? shortcutLines("multiselect", columns() - 2).length : 0;
    footerStart = reserved ? rows() - reserved + 1 : 0;
    const margin = reserved ? `1;${rows() - reserved}` : "";
    terminal.write(`\x1b7${clear}\x1b[${margin}r\x1b8`);
    output.emit("resize");
    redraw();
  };
  terminal.on("resize", resize);
  resize();
  return {
    output,
    get active() { return reserved > 0; },
    update(value: PromptKind) { kind = value; redraw(); },
    close() {
      closed = true;
      terminal.off("resize", resize);
      terminal.write("\x1b[r");
    },
  };
}
