import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "../dist/config.js";
import { buildCompose } from "../dist/compose.js";
import { selectPorts } from "../dist/ports.js";
import { startupTimeout, waitForStack } from "../dist/runtime.js";

const root = "/project";

test("explicit publishing selects renamed and production-only endpoints independently", () => {
  const config = parseConfig({
    publishPorts: true,
    services: { database: "postgres", testing: "selenium" },
    serviceNames: { app: "site", postgres: "db", "postgres-reporting": "reports" },
    additionalServices: [{ group: "database", service: "postgres", name: "reporting" }],
    processes: { events: { command: ["node", "events.mjs"], http: { port: 4000, role: "websocket" } } },
    portPublishing: { development: ["reports:5432", "selenium:4444"], production: ["events:4000"] },
  }, root);
  const dev = buildCompose(config, root, "development");
  assert.deepEqual(dev.services.reports.ports, ["127.0.0.1:${POSTGRES_REPORTING_HOST_PORT_5432:-5432}:5432"]);
  assert.deepEqual(dev.services.reports.volumes, ["postgres-reporting_data:/var/lib/postgresql"]);
  assert.deepEqual(dev.services.selenium.ports, ["127.0.0.1:${SELENIUM_HOST_PORT_4444:-4444}:4444"]);
  assert.equal(dev.services.db.ports, undefined);
  assert.equal(dev.services.site.ports, undefined);
  const prod = buildCompose(config, root, "production");
  assert.deepEqual(prod.services.events.ports, ["${EVENTS_HOST_PORT_4000:-4000}:4000"]);
  assert.equal(prod.services.site.ports, undefined);
  assert.equal(prod.services.selenium, undefined);
});

test("static production selects its container port and keeps the legacy app host port setting", () => {
  const config = parseConfig({ framework: "react", port: 5173, portPublishing: { development: ["app:5173"], production: ["app:8080"] } }, root);
  assert.deepEqual(buildCompose(config, root, "production").services.app.ports, ["${APP_PORT:-5173}:8080"]);
  assert.throws(() => buildCompose({ ...config, portPublishing: { development: [], production: ["app:5173"] } }, root, "production"), /Unknown production published port app:5173/);
  assert.throws(() => parseConfig({ portPublishing: { development: ["app:65536"], production: [] } }, root), /portPublishing/);
});

test("port selection handles IPv6, existing interpolation and long Compose syntax", () => {
  const service = () => ({ ports: [
    "[::1]:${PUBLIC_PORT:-${PREVIOUS_PORT:-4789}}:4789/udp",
    { target: 5000, published: "5001", host_ip: "::1", protocol: "sctp", mode: "host" },
  ] });
  const dev = { services: { app: service() } };
  selectPorts(dev, "development", ["app:4789/udp", "app:5000/sctp"]);
  assert.deepEqual(dev.services.app.ports, [
    "127.0.0.1:${PUBLIC_PORT:-${PREVIOUS_PORT:-4789}}:4789/udp",
    { target: 5000, published: "${APP_HOST_PORT_5000_SCTP:-5001}", host_ip: "127.0.0.1", protocol: "sctp", mode: "host" },
  ]);
  const prod = { services: { app: service() } };
  selectPorts(prod, "production", ["app:4789/udp"]);
  assert.equal(prod.services.app.ports[0], "[::1]:${PUBLIC_PORT:-${PREVIOUS_PORT:-4789}}:4789/udp");
});

test("an unpublished development app is probed inside its container", async () => {
  const commands = [];
  const port = await waitForStack(["docker", "compose"], root, "site", 3000, async args => {
    commands.push(args);
    return args.includes("ps") ? JSON.stringify([{ Service: "site", State: "running" }]) : "";
  }, 1000, false);
  assert.equal(port, null);
  assert.deepEqual(commands[1].slice(0, 6), ["docker", "compose", "exec", "-T", "site", "node"]);
  assert.match(commands[1].at(-1), /127\.0\.0\.1:3000/);
});

test("health checks use runtime tools and custom process checks win", () => {
  const config = parseConfig({
    processes: {
      events: { command: ["node", "events.mjs"], http: { port: 4000, role: "websocket" } },
      workers: { command: "node workers.mjs", healthcheck: "test -n \"$WORKER\"" },
      scheduler: "node schedule.mjs",
    },
  }, root);
  const model = buildCompose(config, root, "production");
  assert.deepEqual(model.services.app.healthcheck.test.slice(0, 3), ["CMD", "node", "-e"]);
  assert.match(model.services.events.healthcheck.test.at(-1), /127\.0\.0\.1:4000/);
  assert.deepEqual(model.services.workers.healthcheck.test, ["CMD-SHELL", 'test -n "$$WORKER"']);
  assert.equal(model.services.scheduler.healthcheck, undefined);

  const staticModel = buildCompose(parseConfig({ framework: "react", basePath: "/docs/" }, root), root, "production");
  assert.deepEqual(staticModel.services.app.healthcheck.test.slice(0, 3), ["CMD", "sh", "-c"]);
  assert.equal(staticModel.services.app.healthcheck.test.at(-1), "http://127.0.0.1:8080/docs/");
});

test("startup waits accommodate slow services but exclude disabled checks and on-demand services", () => {
  const model = { services: {
    storage: { healthcheck: { start_period: "1m30s", interval: "15s", timeout: "5s", retries: 9 } },
    disabled: { healthcheck: { disable: true, start_period: "1h" } },
    cypress: { profiles: ["ship-testing"], healthcheck: { start_period: "1h" } },
  } };
  assert.equal(startupTimeout(model), 275_000);
});
