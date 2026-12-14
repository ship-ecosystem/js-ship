import { portableServices } from "./portable-services.js";
import { frozenMap } from "./collections.js";
import { NAME } from "./config-rules.js";
import { ConfigError } from "./errors.js";
import { IMAGES } from "./images.js";
import { SERVICE_IMAGES } from "./service-images.js";
import { resolve } from "node:path";
import type { Environment, ServiceContext, ServiceDefinition, ShipConfig } from "./contracts.js";

export function serviceContext(environment: Environment, key: string, instance: string | null, serviceName: string, options: { config?: ShipConfig; projectRoot?: string } = {}): ServiceContext {
  const envPrefix = instance ? `${instance.toUpperCase()}_` : "";
  return Object.freeze({ config: options.config ?? null, projectRoot: options.projectRoot ?? null, environment, serviceName, resourceName: instance ? `${key}-${instance}` : key, envPrefix,
    volume(name: string): string {
      if (!NAME.test(name)) throw new ConfigError(["Service volume suffix must be a valid name."]);
      return `${instance ? `${key}-${instance}` : key}_${name}`;
    },
    credential(name: string, fallback: string): string {
      const variable = envPrefix + name;
      return environment === "production" ? `\${${variable}:?${variable} is required in .env.production}` : `\${${variable}:-${fallback}}`;
    },
    setting: (name: string, fallback: string) => `\${${envPrefix}${name}:-${fallback}}`,
  });
}

const healthcheck = (test: string[]) => ({ test, interval: "5s", timeout: "5s", retries: 20, start_period: "10s" });
export const postgres: ServiceDefinition = {
  key: "postgres", label: "PostgreSQL", group: "database", volumes: ["data"],
  compose: c => ({ expose: [5432], build: { context: resolve(c.projectRoot ?? "."), dockerfile_inline: `FROM ${IMAGES.postgres}\nRUN apk upgrade --no-cache\n` }, environment: {
    POSTGRES_DB: c.setting("DB_DATABASE", c.setting("DB_NAME", "ship")), POSTGRES_USER: c.setting("DB_USERNAME", c.setting("DB_USER", "ship")), POSTGRES_PASSWORD: c.credential("DB_PASSWORD", "shipsecret"),
  }, volumes: [`${c.resourceName}_data:/var/lib/postgresql`],
  healthcheck: healthcheck(["CMD-SHELL", 'pg_isready -h 127.0.0.1 -U "$${POSTGRES_USER}" -d "$${POSTGRES_DB}"']), restart: "unless-stopped" }),
  appEnvironment: c => {
    const database = c.setting("DB_DATABASE", c.setting("DB_NAME", "ship"));
    const username = c.setting("DB_USERNAME", c.setting("DB_USER", "ship"));
    return { [`${c.envPrefix}DB_HOST`]: c.serviceName, [`${c.envPrefix}DB_PORT`]: "5432",
      [`${c.envPrefix}DB_DATABASE`]: database, [`${c.envPrefix}DB_USERNAME`]: username,
      [`${c.envPrefix}DB_NAME`]: database, [`${c.envPrefix}DB_USER`]: username,
      [`${c.envPrefix}DB_PASSWORD`]: c.credential("DB_PASSWORD", "shipsecret") };
  },
  databaseShell: () => ["sh", "-c", 'exec psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'],
};
export const redis: ServiceDefinition = {
  key: "redis", label: "Redis", group: "cache", volumes: ["data"],
  compose: c => ({ expose: [6379], image: IMAGES.redis, command: ["redis-server", "--appendonly", "yes"], volumes: [`${c.resourceName}_data:/data`],
    healthcheck: healthcheck(["CMD", "redis-cli", "ping"]), restart: "unless-stopped" }),
  appEnvironment: c => ({ [`${c.envPrefix}REDIS_URL`]: `redis://${c.serviceName}:6379/0`,
    [`${c.envPrefix}REDIS_HOST`]: c.serviceName, [`${c.envPrefix}REDIS_PORT`]: "6379" }),
};
export const mongodb: ServiceDefinition = {
  key: "mongodb", label: "MongoDB", group: "database", volumes: ["data", "config"],
  compose: c => ({ expose: [27017], build: { context: resolve(c.projectRoot ?? "."), dockerfile: "docker/ship/mongodb/Dockerfile" }, init: true,
    environment: { MONGO_INITDB_ROOT_USERNAME: c.setting("MONGODB_ROOT_USER", "shipadmin"), MONGO_INITDB_ROOT_PASSWORD: c.credential("MONGODB_ROOT_PASSWORD", "shiprootsecret"),
      MONGO_INITDB_DATABASE: c.setting("MONGODB_DATABASE", "ship"), SHIP_MONGO_USER: c.setting("MONGODB_USERNAME", c.setting("MONGODB_USER", "ship")), SHIP_MONGO_PASSWORD: c.credential("MONGODB_PASSWORD", "shipsecret"),
      SHIP_MONGO_MODE: c.config?.mongodbMode ?? "replica-set", SHIP_MONGO_HOST: c.serviceName },
    volumes: [`${c.resourceName}_data:/data/db`, `${c.resourceName}_config:/data/configdb`], restart: "unless-stopped",
    healthcheck: { test: ["CMD", "mongosh", "--nodb", "--quiet", "/usr/local/share/ship-mongo-health.js"], interval: "3s", timeout: "10s", retries: 40, start_period: "30s" } }),
  appEnvironment: c => ({ [`${c.envPrefix}MONGODB_HOST`]: c.serviceName, [`${c.envPrefix}MONGODB_PORT`]: "27017",
    [`${c.envPrefix}MONGODB_DATABASE`]: c.setting("MONGODB_DATABASE", "ship"),
    [`${c.envPrefix}MONGODB_USERNAME`]: c.setting("MONGODB_USERNAME", c.setting("MONGODB_USER", "ship")),
    [`${c.envPrefix}MONGODB_USER`]: c.setting("MONGODB_USERNAME", c.setting("MONGODB_USER", "ship")),
    [`${c.envPrefix}MONGODB_PASSWORD`]: c.credential("MONGODB_PASSWORD", "shipsecret"), [`${c.envPrefix}MONGODB_REPLICA_SET`]: (c.config?.mongodbMode ?? "replica-set") === "replica-set" ? "rs0" : "",
    // Explicit empty overrides .env.production so the root password cannot leak via env_file.
    [`${c.envPrefix}MONGODB_ROOT_PASSWORD`]: "", [`${c.envPrefix}MONGODB_ROOT_USER`]: "" }),
  databaseShell: () => ["sh", "-c", 'exec mongosh --host 127.0.0.1 --username "$SHIP_MONGO_USER" --password "$SHIP_MONGO_PASSWORD" --authenticationDatabase "$MONGO_INITDB_DATABASE" "$MONGO_INITDB_DATABASE"'],
};
const clickHouseClient = 'exec clickhouse-client --host 127.0.0.1 --database "$CLICKHOUSE_DB" --user "$CLICKHOUSE_USER" --password "$CLICKHOUSE_PASSWORD"';

function clickHouseSettings(context: ServiceContext): Record<string, string> {
  return {
    CLICKHOUSE_DB: context.setting("CLICKHOUSE_DB", "analytics"),
    CLICKHOUSE_USER: context.setting("CLICKHOUSE_USER", "ship"),
    CLICKHOUSE_PASSWORD: context.credential("CLICKHOUSE_PASSWORD", "shipsecret"),
  };
}

const clickhouse: ServiceDefinition = {
  key: "clickhouse", label: "ClickHouse", group: "database", volumes: ["data"],
  compose: context => ({
    image: SERVICE_IMAGES.clickhouse,
    expose: [8123, 9000],
    environment: clickHouseSettings(context),
    volumes: [`${context.volume("data")}:/var/lib/clickhouse`],
    ulimits: { nofile: { soft: 262144, hard: 262144 } },
    healthcheck: { ...healthcheck(["CMD-SHELL", clickHouseClient.replaceAll("$", () => "$$") + " --query 'SELECT 1'"]), start_period: "20s" },
    restart: "unless-stopped",
  }),
  appEnvironment: context => Object.fromEntries(Object.entries({
    ...clickHouseSettings(context),
    CLICKHOUSE_HOST: context.serviceName,
    CLICKHOUSE_HTTP_URL: `http://${context.serviceName}:8123`,
    CLICKHOUSE_PORT: "9000",
  }).map(([key, value]) => [context.envPrefix + key, value])),
  databaseShell: () => ["sh", "-c", clickHouseClient],
};

export const builtinServices: ReadonlyMap<string, ServiceDefinition> = frozenMap(new Map([postgres, redis, mongodb, clickhouse, ...portableServices].map(service => [service.key, Object.freeze({ ...service, volumes: Object.freeze([...(service.volumes ?? [])]) })])));
