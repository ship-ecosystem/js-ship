import assert from "node:assert/strict";
import { test } from "node:test";
import { run } from "../dist/process.js";

const helper = new URL("../dist/process.js", import.meta.url).href;
const message = "Building development images for test-app…";

async function runBuild({ code = 0, verbose = false, ci = false, tty = false, noColor = false } = {}) {
  const child = 'process.stdout.write("#8 CACHED\\n"); process.stderr.write("Build details\\n"); process.exitCode = Number(process.argv[1]);';
  const program = [
    "import { buildImages, run } from " + JSON.stringify(helper) + ";",
    tty ? 'Object.defineProperty(process.stdin, "isTTY", { value: true }); Object.defineProperty(process.stdout, "isTTY", { value: true });' : "",
    "try {",
    "  await buildImages([process.execPath, '-e', " + JSON.stringify(child) + ", " + JSON.stringify(String(code)) + "], process.cwd(), run, " + JSON.stringify(message) + ", " + verbose + ");",
    "  console.log('Container app Starting');",
    "} catch (error) { process.exitCode = error.exitCode; }",
  ].join("\n");
  const env = { ...process.env, TERM: "xterm" };
  if (ci) env.CI = "true"; else delete env.CI;
  if (noColor) env.NO_COLOR = "1"; else delete env.NO_COLOR;
  return run([process.execPath, "--input-type=module", "-e", program], process.cwd(), { capture: true, env });
}

test("quiet cached builds show a plain line in pipes and CI", async () => {
  for (const options of [{}, { tty: true, ci: true }, { tty: true, noColor: true }]) {
    assert.equal(await runBuild(options), message + "\nContainer app Starting\n");
  }
});

test("build failure replays both streams and preserves the exit code", async () => {
  await assert.rejects(runBuild({ code: 37 }), error => {
    assert.equal(error.exitCode, 37);
    assert.match(error.stderr, /#8 CACHED/);
    assert.match(error.stderr, /Build details/);
    assert.equal(error.stdout, message + "\n");
    return true;
  });
});

test("verbose builds stream details before container progress", async () => {
  assert.equal(await runBuild({ verbose: true }), message + "\n#8 CACHED\nContainer app Starting\n");
});

test("the spinner clears before container progress", async () => {
  const output = await runBuild({ tty: true });
  assert.ok(output.includes("\r\x1b[2K\x1b[36m⠋\x1b[39m " + message));
  assert.ok(output.endsWith("\r\x1b[2K" + message + "\nContainer app Starting\n"));
});
