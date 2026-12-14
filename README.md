# JavaScript Ship

[![Quality and npm packaging](https://github.com/ship-ecosystem/js-ship/actions/workflows/quality.yml/badge.svg?branch=main&event=push)](https://github.com/ship-ecosystem/js-ship/actions/workflows/quality.yml?query=branch%3Amain+event%3Apush)
[![Docker integration](https://github.com/ship-ecosystem/js-ship/actions/workflows/docker.yml/badge.svg?branch=main&event=push)](https://github.com/ship-ecosystem/js-ship/actions/workflows/docker.yml?query=branch%3Amain+event%3Apush)
[![Release transfer](https://github.com/ship-ecosystem/js-ship/actions/workflows/release-transfer.yml/badge.svg?branch=main&event=push)](https://github.com/ship-ecosystem/js-ship/actions/workflows/release-transfer.yml?query=branch%3Amain+event%3Apush)

Docker development environments and portable production releases for JavaScript
and TypeScript. Part of the [Ship ecosystem](https://github.com/ship-ecosystem),
alongside [PHP Ship](https://github.com/ship-ecosystem/php-ship) and Python Ship.
The packages share the `ship.json` vocabulary, container workflow and
[`ship-release` contract](https://github.com/ship-ecosystem/spec/blob/main/docs/release-contract.md).
Language adapters supply the differences in runtime, build output and console tools.

See [ecosystem compatibility](docs/ecosystem-parity.md) for the shared
configuration and release contracts.

## Contents

- [Requirements](#requirements)
- [Quick start](#quick-start)
- [Commands](#commands)
  - [Image build output](#image-build-output)
- [Services](#services)
  - [Framework adapters](#framework-adapters)
- [Configuration (`ship.json`)](#configuration-shipjson)
- [Production releases](#production-releases)
- [HTTPS / TLS](#https--tls)
- [Backing up data volumes](#backing-up-data-volumes)
- [Development servers and file ownership](#development-servers-and-file-ownership)
- [Faster file sync](#faster-file-sync)
- [Running more than one project](#running-more-than-one-project)
- [Customizing the stack](#customizing-the-stack)
- [Extending Ship](#extending-ship)
- [Architecture](#architecture)
- [Contributing](#contributing)
- [License](#license)

## Requirements

- Patched Node 22.23.5+, 24.22.3+ or 26.13.1+ within those majors on the host.
- Docker Engine/Desktop with Linux containers and Compose 2.24.0+.
- An application package.json and one committed npm, pnpm or Yarn lockfile.
- A pinned package manager: npm, pnpm or Yarn 4 with the node_modules linker.

Ship itself is compiled ESM; consumers need no TypeScript runner. It reads project
manifests/configuration as data and runs application tools inside containers.
Explicit [extension modules](docs/extensions.md) execute trusted host code.
Use Bun as the application runtime for [generic or Hono servers](#framework-adapters).
Install dependencies with npm, pnpm, or Yarn 4 with the node_modules linker.
Framework/version/platform limits are listed in [frameworks](docs/frameworks.md).

## Quick start

From this checkout:

```sh
npm ci
npm run build
node dist/cli.js --project-directory /absolute/path/to/app init
node dist/cli.js --project-directory /absolute/path/to/app up
```

To install the latest published version from your application directory, run:

```sh
npm install --save-dev --save-exact @shipecosystem/js-ship
npx ship init
npx ship up
```
The examples below call that executable `ship`. You can copy `examples/node` to a
temporary directory for a minimal project.

`init` offers a rich terminal wizard: application name, workspace/framework,
runtime/package manager, service categories/providers, named instances, production
processes, external networks and Compose service names. Ctrl+U goes back; Ctrl+C cancels. Plain terminals
get numbered prompts. A final summary and file preview precede writes. Re-running
init retains settings and edited templates; `--force` explicitly replaces templates.
See [initialization and diagnostics](docs/usability.md).

Automation uses the same planner without questions:

```sh
ship init --no-interaction --name my-app --framework generic \
  --database postgres --cache redis --service mail=mailpit
ship up
ship npm install zod
ship down
```

Init publishes `ship.json`, Dockerfiles, entrypoints, offline editor schema and
framework helpers under `docker/ship/` and a project-root `ship` launcher. Commit these and the lockfile. Init fills in
development defaults and prepares production settings from the production stack.
Set any `CHANGE_ME` values in `.env.production` before building. Init preserves
custom settings and comments while updating Ship-managed connection endpoints.
Do not commit `.env`, `.env.production`, private registry configuration or build secrets.

### Upgrading the project layout

Move any old `ship/` directory aside, then run `npx ship init` to publish
`docker/ship/` and create the project launcher. Reapply customizations and
update old paths in `ship.json`, Compose overrides, and Gatsby configuration
before rebuilding. Replace any `publishPorts` setting with explicit
`portPublishing` lists and run `ship check`. Keep the existing project name to
reuse its Docker volumes.

## Commands

| Command | What it does |
| --- | --- |
| `ship init [--force] [--no-interaction]` | Configure services/runtime/processes and publish generated files |
| `ship up` | Build development images, then start services, refresh dependencies, and wait for HTTP |
| `ship down [--volumes]` | Stop development; `--volumes` also deletes persisted data/dependencies |
| `ship ps [OPTIONS] [SERVICE...]` | Show development containers and their published ports |
| `ship run [--env NAME=value] [--] COMMAND...` | Run a setup command in a disposable container, including before the stack starts |
| `ship exec SERVICE COMMAND...` | Run an arbitrary command in a running service |
| `ship shell [SERVICE]` | Open sh; defaults to app |
| `ship logs [SERVICE] [-f]` | Show or follow logs |
| `ship db [INSTANCE]` | Open the selected database's client shell |
| `ship npm\|pnpm\|yarn ARGUMENTS...` | Proxy the selected package manager inside app |
| `ship package-manager TOOL[@VERSION] [--yes] [--force]` | Switch or update the pinned tool from a disposable development container |
| `ship test [-- ARGUMENTS...]` | Run the selected browser testing tool after `ship up` |
| `ship check` | Validate project, templates, both Compose models and production credentials without Docker. |
| `ship doctor [--json]` | Diagnose Docker/Compose, effective configuration and service state without changing the project |
| `ship build [--no-cache]` | Build every unique project-owned production image |
| `ship release --tag TAG [--no-env] [--force]` | Build the production images and assemble the portable release |

`--project-directory PATH` goes before the command. Proxies forward flags and exit
codes unchanged. Non-terminal execution disables Compose TTY allocation. Package
manager proxies refuse a tool that conflicts with the selected lockfile. Node
framework consoles and ORM commands use package scripts (`ship npm run migrate`,
for example); PHP-only artisan/composer shortcuts have no JS equivalent to expose.

### Image build output

Ship shows a spinner and the latest Docker activity while images build. CI
and noninteractive runs show a plain progress line. Docker still uses its cache.
Successful build logs are hidden by default. A failed build prints Docker's
diagnostics and returns Docker's exit code.

Once the build finishes, `ship up` shows Compose's container startup progress.
The same build display applies to production `build` and `release`, and to
`ship test` when it builds the Cypress image. Test output streams live.

To stream the full build log, put `-v` or `--verbose` before the command:

```sh
ship -v up
ship -v build
```

## Services

| Group | Choices |
| --- | --- |
| database | PostgreSQL, MySQL, MariaDB, MongoDB, SQL Server, ClickHouse |
| cache | Redis, Valkey, Memcached |
| storage | SeaweedFS, Garage, RustFS, Silo |
| search | Meilisearch, Elasticsearch, Typesense |
| mail | Mailpit |
| broker | RabbitMQ |
| broadcasting | Centrifugo, Mercure |
| testing | Playwright, Cypress, Selenium |
| queue-dashboard | Bull Board |

Each group has one primary provider. `additionalServices` adds named instances;
`serviceNames` changes Compose names without changing persistent resource identity.
Containers expose connection settings; applications install their own client SDKs.
See [services](docs/services.md) for provider settings, storage provisioning,
SQL Server licensing/architecture and browser test instructions. MongoDB supports
authenticated standalone or single-member replica sets; the latter supports
transactions/change streams but provides no redundancy. See [MongoDB](docs/mongodb.md).
Hosted databases need no local selection: see [external services](docs/external-services.md).

BullMQ workers and Socket.IO/ws servers are app-owned `processes` sharing the app
image. See [processes](docs/processes.md) for lifecycle and packaging guidance. Bull Board and Centrifugo are independently managed services. WebdriverIO
connects to Selenium as a runner/client. Octane, Reverb and Dusk are PHP-specific
and are not included. Browser tools never enter production releases.

### Framework adapters

| Adapter key | Development/build defaults | Production |
| --- | --- | --- |
| `generic` | `dev`, optional `build` | `start` script in Node or Bun |
| `expressjs`, `fastify` | `dev`, optional `build` | `start` script in Node |
| `hono` | `dev`, optional `build` | `start` script in Node or Bun |
| `nestjs` | `start:dev`, `build` | `start:prod` script in Node |
| `react`, `vue`, `svelte` | Vite `dev` and `build` scripts | Static `dist/`, SPA routing, unprivileged Nginx |
| `vitepress` | `docs:dev`/`docs:build` (or `dev`/`build`) | Generated HTML, proper 404s, unprivileged Nginx |
| `next` | `dev`, `build` | Standalone Node or static export |
| `nuxt` | `dev`, `build` or `generate` | Nitro Node output or generated HTML |
| `sveltekit` | `dev`, `build` | Node or static adapter output |
| `astro` | `dev`, `build` | Static or standalone Node output |
| `angular` | `ng serve`/`ng build` package scripts | Modern Angular static/SSR output |
| `tanstack-start` | `dev`, `build` | Nitro/Vite Node output |
| `gatsby` | `gatsby develop`/`gatsby build` scripts | Static output with generated Gatsby adapter |

Specific framework detection wins over base libraries: Next.js before React,
Nuxt/VitePress before Vue, SvelteKit before Svelte, and NestJS before its HTTP
transport. An explicit `--framework` selection takes precedence. Choose modes
using `ship init --deployment node|static`. Gatsby is static-only; TanStack Start
currently targets Node through Nitro/Vite. Framework-specific adapter configuration
remains in the application's own config; Ship validates expected output during builds.

Node server adapters run your existing scripts. The application must listen on
`0.0.0.0` and honor `PORT`; Ship supplies `HOST` and `PORT` but does not rewrite
Express/Fastify/NestJS application source.

For a generic or Hono server, choose Bun with `ship init --runtime bun`.
The image contains a pinned Bun binary and Ship runs the application's
`dev` and `start` scripts with it. The project's npm, pnpm, or Yarn lockfile
still controls dependency installation. Use `ship bun` in a running Bun app
or `ship run bun` for a setup command before startup.

Vite adapters currently require a direct Vite dev script and a build script
ending in `vite build` (e.g. `vue-tsc -b && vite build`). SSR builds require a
server adapter. VitePress scripts must directly invoke `vitepress dev`/`build`
with the same literal root directory. Custom output directories are explicit in
`ship.json`; configuration JavaScript is never evaluated for detection.

## Configuration (`ship.json`)

```json
{
  "$schema": "./docker/ship/ship.schema.json",
  "name": "my-app",
  "framework": "generic",
  "deployment": "node",
  "node": "24",
  "packageManager": "npm",
  "packageManagerVersion": "12.2.2",
  "scripts": { "dev": "dev", "build": "build", "start": "start" },
  "port": 3000,
  "services": { "database": "postgres", "cache": "redis" },
  "additionalServices": [{ "group": "database", "service": "mysql", "name": "analytics" }],
  "processes": {
    "worker": ["npm", "run", "worker"],
    "events": {
      "command": ["node", "dist/events.js"],
      "http": { "port": 4000, "role": "websocket", "health": "/ready", "urlSetting": "EVENTS_URL" }
    }
  },
  "deployCommands": [["npm", "run", "db:migrate"]],
  "externalNetwork": ["proxy", "observability"]
}
```

Use the application's real script names and existing compiled process files. For
Node apps without compilation, use `scripts.build: null`. Process commands accept
shell strings, argv arrays, or objects with `command`, optional `healthcheck` and
optional `http`. Deploy commands accept strings or argv. No commands run implicitly.
Processes start in production, not automatically during development.

`name` is a stable identity. Existing JavaScript Ship production project names retain the
`-production` suffix; do not change a deployed project's name without migrating its
volumes. Named instance variables use uppercase prefixes such as `ANALYTICS_`.
PostgreSQL uses `DB_DATABASE`/`DB_USERNAME`; additional provider settings are documented in
[services](docs/services.md). Secrets belong in environment files, not ship.json.

The local editor profile is generated from supported JS capabilities; unmodified
canonical shared schemas are bundled under `schema/canonical/`. Editor hints never
replace `ship check`. See [configuration](docs/configuration.md).

Workspaces select `workspace.app` and ordered `buildDependencies` paths at the
repository root. Root lockfile authority is preserved. See [workspaces](docs/workspaces.md)
for isolated SSR packaging and limits, and [Yarn](docs/yarn.md) for linker requirements.

Static adapters build with Node and copy output into unprivileged Nginx (port
8080). SPA routing and generated HTML routing differ; missing assets return 404.
Static runtimes contain no Node, workers or deployment commands and receive no
infrastructure credentials. See [framework modes](docs/frameworks.md).

## Production releases

Development and production are separate: `ship up` never deploys production.
Keep an explicit stable `name` in ship.json. Create `.env.production` from the generated example, replace every placeholder
with real credentials and run:

```sh
ship check
ship build
ship release --tag v1.0.0
# To provision secrets separately on the destination:
ship release --tag v1.0.1 --no-env
```

### `.env.production`

The production file is required when selected services or adapter requirements
need settings; secret-free apps can omit it. Built-in development credentials are
rejected. Public build values, temporary BuildKit secrets and private npm/pnpm
registry credentials have separate boundaries: see [build environment](docs/build-environment.md)
and [environment settings](docs/environment.md). Runtime `.env` cannot change
frontend values compiled into JavaScript. Build secrets never enter release files.

### Release artifact contents

```text
dist/ship/TAG/
├── release.json          # canonical ship-release; written last
├── docker-compose.yml    # no builds or source mounts
├── images/*.tar          # project-built images, once per unique image
├── .env                  # optional; production secrets, mode 0600
├── deploy-commands.sh    # only when configured; mode 0755
└── README.md             # instructions for this particular artifact
```

The manifest describes image IDs, archive hashes, platform, source revision,
services/volumes, HTTP endpoints, environment names, external networks, deployment
commands and console prefixes. Third-party images are pinned by digest and pulled
from their registries on the destination. The default artifact is not a fully
offline bundle. Project-built infrastructure such as Garage/MongoDB is archived.

No source checkout, Ship installation or build is needed on the destination.
It needs Docker/Compose, a compatible platform, external networks and appropriate
settings. Follow the artifact's README to load archives, pull registry images,
run deployment commands and start services. Commands run once after infrastructure
and stop on failure. Nothing automatically runs migrations on every app boot.

Releases are staged in private directories and published only when complete.
Existing tags are refused unless `--force` explicitly requests replacement; the
previous folder is retained until the replacement has been assembled successfully.
Keep artifacts private when they contain settings. `--no-env` retains variable
names in metadata but omits values/files; provision destination settings yourself.
See [ecosystem compatibility](docs/ecosystem-parity.md) for local conformance checks.

Production app/worker images run unprivileged with init, foreground commands,
`restart: unless-stopped` and a 60-second shutdown grace period. The supervisor
forwards signals to child process groups. Static images run as UID 101. Review
custom template edits and use `ship init --force` to adopt template format 9.

### CI/CD

Use `ship check` and `ship release --tag TAG --no-env` on a runner with Docker
and Compose. Verify the resulting folder against the shared release contract
and provision production settings on the destination. See [verification](docs/verification.md)
for the test commands and release-transfer workflow.

## HTTPS / TLS

Terminate TLS at your reverse proxy (for example Caddy, Traefik or Nginx). Ship
records the container port and role of every declared HTTP entry point, including
WebSocket processes and dashboards. Create the external networks first and attach
the proxy and the relevant Ship services. `externalNetwork` accepts one name or a
list. Use `portPublishing.production` to publish a port for a proxy on the host.

When projects share a network, use the **Compose service names** prompt in
`ship init` to give each app a distinct name. Enter overrides such as
`app=billing-app, redis=billing-cache` to set `serviceNames` in `ship.json`.
Enter keeps current names, `app=app` restores the app default, and `none`
restores all listed service defaults.

Route to the actual Compose service name and container port; enable WebSocket
upgrades where required. Configure public URL settings and compile frontend public
URLs for the final domain. A proxy does not make an unauthenticated dashboard
private: configure appropriate access control. External database TLS remains the
application client's responsibility.

## Backing up data volumes

Persistent data survives normal `ship down` and redeployment. `--volumes` deletes
it. Keep tested backups outside Docker and outside release folders; image archives
are not database backups. Use provider-native consistent backups rather than
copying live database files. From a production release directory, PostgreSQL can
be backed up with:

```sh
umask 077
docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB"' > postgres.sql
```

Use the configured service name for renamed/named instances. Test restoration in
an isolated stack. Back up storage data and metadata together; changing passwords
in an environment file does not rotate credentials already stored in a volume.
See [recovery](docs/recovery.md) and [MongoDB operations](docs/mongodb.md).

## Development servers and file ownership

Adapters bind to `0.0.0.0` inside containers and publish HTTP on host loopback.
Vite adapters configure HMR through the published port; app-owned servers must
honor `HOST`/`PORT`. See [frameworks](docs/frameworks.md) for supported modes and
[testing](docs/verification.md) for browser checks.

Development uses the host UID/GID on Linux by default (`hostUser: false` opts out).
Node processes run unprivileged. Host node_modules is replaced by container-managed
dependency volumes; startup performs frozen/immutable installs and refreshes after
branch switches. Every explicit `ship up` recreates app to run that install;
infrastructure follows normal Compose change detection. Package lifecycle scripts
run inside containers according to package-manager policy.

## Faster file sync

`SHIP_MUTAGEN=1 ship up` optionally replaces bind mounts with a synchronized source
volume on machines where Docker Desktop filesystem performance is slow. Ship waits
for initial sync before installing dependencies and starting the app; `ship down`
terminates its session. Mutagen must already be installed. Production files,
secrets and host dependencies are excluded. See [sync](docs/sync.md).

## Running more than one project

Use distinct stable `name` values and available `APP_PORT` values in each project's
`.env`. Dashboard ports also have provider-specific settings. Docker project names
isolate networks/volumes; named instances have their own resource and variable
prefixes. Prefer loopback development ports and external proxy routing in production.

Init can select host port mappings independently for development and production.
Use the generated Compose name and container port, such as `app:3000` or
`postgres:5432`. An empty list publishes nothing. Development binds to
loopback. When omitted, development uses the default mappings and production
publishes no ports. Replace any old `publishPorts` setting with explicit
service and port lists before running Ship.

```sh
ship init --no-interaction --database postgres \
  --publish-development app:3000 --publish-development postgres:5432 \
  --publish-production none
```

Set host ports in the corresponding environment file. For this example use
`APP_PORT` and `POSTGRES_HOST_PORT_5432` in `.env`. A static production site
uses `app:8080` for its container port. Append `/udp` or `/sctp` for mappings
with those protocols.

<a id="customizing-and-extending-ship"></a>

## Customizing the stack

`ship up` uses the first existing `docker-compose.override.yml` or
`compose.override.yaml`; production releases ignore development overrides. Use
an override for additional mounts, tooling or development-only watch processes.
Generated Compose files are disposable; edit ship.json or the override instead.
Generated templates retain edits until an explicit `--force` refresh.

Custom boot commands belong in an app-owned wrapper/entrypoint kept in the image.
Use `deployCommands` for once-per-deployment work. Ensure worker/migration files
and dependencies are included in isolated framework outputs through `runtimeFiles`
and the documented packaging strategy.

## Extending Ship

[Extension API v1](docs/extensions.md) loads explicit local modules containing
framework adapters, services, owned volumes and namespaced templates. Optional
capabilities describe HTTP endpoints, required settings, console prefixes and
process suggestions. PHP-only runtime acceleration/debugging integrations are
replaced by Node/framework tooling rather than unrelated always-on containers.

## Architecture

- Configuration/parser and schemas validate authored settings and preserve ecosystem meanings.
- Framework adapters describe commands and Node/static/isolated output packaging.
- Service definitions contribute containers, settings, volumes and optional HTTP metadata.
- Compose planning owns dependency ordering, names, networks and environment boundaries.
- Init separates planning and confirmation from file publication; prompt rendering is replaceable.
- Release assembly shares deployment metadata with its executable script and stages artifacts atomically.
- A shell-free process runner forwards arguments, signals and exit status.

The package is TypeScript compiled to ESM with declarations. The pinned Clack
prompt dependency is loaded only for rich interaction; schema validators and browser
test tools remain development dependencies. See [implementation spec](docs/spec.md)
and [runtime maintenance](docs/runtime-maintenance.md).

## Contributing

```sh
npm run check
npm run check:spec -- ../com.ship.spec
npm run test:package
npm run test:docker
npm run test:browser
npm run test:transfer
npm run check:release -- /path/to/dist/ship/TAG
```

See [testing](docs/verification.md) for suite setup, [npm releases](docs/npm-release.md)
for publication, and [the security policy](SECURITY.md) for reporting vulnerabilities.

## License

MIT. See [LICENSE.md](LICENSE.md).
