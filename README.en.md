# RyFrame Vue 3 Admin Client

[中文](README.md) · [Rust backend](https://github.com/Edgar-ycy/ryframe)

The RyFrame Vue 3 client is the companion administration UI for the RyFrame Rust backend. It uses TypeScript, Vue 3, Vite, Element Plus, Pinia, and TanStack Query.

Choose by goal: start with [Run locally](#run-locally), connect the backend through [Configuration](#configuration), validate and ship with [Check and build](#check-and-build), or jump to [Troubleshooting](#troubleshooting). For code organization and extension guidance, see [Architecture and Development Guide](ARCHITECTURE.en.md).

## Run locally

### 1. Prepare the frontend toolchain

Install Node.js 24.21 or newer and enable Corepack. At the frontend repository root, run:

```powershell
node --version
corepack enable
corepack pnpm --version
corepack pnpm install --frozen-lockfile
```

Do not invoke a global `pnpm` directly. `package.json#packageManager` pins the project pnpm version.

### 2. Start the backend

The backend is a separate repository. Follow its [README](https://github.com/Edgar-ycy/ryframe/blob/main/README.en.md), create the MySQL database, and run:

```powershell
cargo migrate -- control up
cargo migrate -- tenant-data up --target shared-control
cargo serve dev
```

The backend listens on `http://localhost:8080` by default.

### 3. Start the frontend

```powershell
corepack pnpm dev
```

Open `http://localhost:5173` and sign in as `admin` / `admin123`. The development server proxies `/api` to `http://localhost:8080`.

## Configuration

The frontend reads only `config/app.toml`. Do not set `APP_ENV`; there are no `app.dev.toml`, `app.test.toml`, or `app.prod.toml` files.

```toml
environment = 'dev'
api_origin = ''

[server]
host = 'localhost'
port = 5173
proxy_target = 'http://localhost:8080'
```

- `environment`: `dev`, `test`, or `prod`; recorded by build receipts and tools.
- `api_origin`: browser-visible backend origin. Leave it empty for same-origin requests; development uses the Vite proxy.
- `server.host`, `server.port`, and `server.proxy_target`: development server and `/api` proxy settings only.

Rebuild after changing `api_origin`. Frontend configuration is shipped to browsers, so never put database passwords, JWT secrets, or other credentials in it.

For production, choose one of these layouts:

- Same origin: keep `api_origin = ''` and proxy `/api/v1/` plus `/api/v1/ws` through the web server.
- Same-site subdomains: for example, use `https://api.example.com` as `api_origin` when the UI is at `https://admin.example.com`, and add the actual page origin to `cors.allow_origins` in the backend `config/app.toml`.

Fall back to `index.html` only for unmatched page navigations. API calls and missing static assets must retain their original status.

## Check and build

```powershell
corepack pnpm check
corepack pnpm build
```

Build output is written to `dist/`. It is a static artifact that can be deployed to a web server on any operating system. `corepack pnpm build --plan` prints the task plan without type checking or building. Install dependencies and build again on the target system or a matching CI runner only when dependencies must be reinstalled; do not copy `node_modules` across operating systems.

## Layout

| Path              | Purpose                                                         |
| ----------------- | --------------------------------------------------------------- |
| `src/`            | Vue 3 pages, components, routes, state, and API clients         |
| `config/app.toml` | The only public application configuration                       |
| `public/`         | Static assets copied as-is                                      |
| `scripts/`        | Type checks, builds, OpenAPI generation, and acceptance scripts |
| `tests/`          | Unit, contract, and browser acceptance tests                    |
| `openapi/`        | Backend OpenAPI snapshots and generated source bindings         |

## Troubleshooting

- Login fails: confirm the backend is running, MySQL migrations completed, and the credentials are correct.
- Login succeeds but session validation fails: verify matching frontend/backend versions and OpenAPI source, and avoid reusing an old development database with the stable release.
- The page returns 403: check the browser origin, `api_origin`, backend `cors.allow_origins`, and same-site cookie requirements.
- The port changes: update `server.port`; update `server.proxy_target` when the backend proxy target changes.
