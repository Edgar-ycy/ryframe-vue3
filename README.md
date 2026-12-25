# RyFrame Vue 3 管理端

[English](README.en.md) · [Rust 后端](https://github.com/Edgar-ycy/ryframe)

RyFrame Vue 3 是与 RyFrame Rust 后端配套的管理端，使用 TypeScript、Vue 3、Vite、Element Plus、Pinia 和 TanStack Query。

## 直接运行

### 1. 准备前端环境

安装 Node.js 24.21 或更高版本并启用 Corepack。进入前端仓库根目录：

```powershell
node --version
corepack enable
corepack pnpm --version
corepack pnpm install --frozen-lockfile
```

不要直接使用全局 `pnpm`。项目通过 `package.json#packageManager` 固定 pnpm 版本。

### 2. 启动后端

后端是独立仓库，按其 [README](https://github.com/Edgar-ycy/ryframe/blob/main/README.md) 创建 MySQL 数据库并执行：

```powershell
cargo migrate -- control up
cargo migrate -- tenant-data up --target shared-control
cargo serve dev
```

后端默认监听 `http://localhost:8080`。

### 3. 启动前端

```powershell
corepack pnpm dev
```

打开 `http://localhost:5173`，使用 `admin` / `admin123` 登录。前端开发服务器默认将 `/api` 代理到 `http://localhost:8080`。

## 配置

前端只读取 `config/app.toml`。不设置 `APP_ENV`，也不再有 `app.dev.toml`、`app.test.toml`、`app.prod.toml`。

```toml
environment = 'dev'
api_origin = ''

[server]
host = 'localhost'
port = 5173
proxy_target = 'http://localhost:8080'
```

- `environment`：取值为 `dev`、`test` 或 `prod`，供构建收据和工具记录使用。
- `api_origin`：浏览器请求后端的 origin。留空表示使用页面同源；开发默认通过 Vite 代理访问后端。
- `server.host`、`server.port`、`server.proxy_target`：只影响开发服务器和 `/api` 代理。

修改 `api_origin` 后必须重新构建。前端配置会进入浏览器包，不能填写数据库密码、JWT 密钥或其他秘密。

生产部署时先确定页面和 API 的访问方式：

- 同源：保持 `api_origin = ''`，由 Web 服务器代理 `/api/v1/` 和 `/api/v1/ws`。
- 同站分域：例如页面使用 `https://admin.example.com`，把 `api_origin` 改为 `https://api.example.com`，并把页面实际来源加入后端 `config/app.toml` 的 `cors.allow_origins`。

静态站点应把未命中的页面导航回退到 `index.html`，API 请求和缺失的静态资源不要回退为 HTML。

## 检查与构建

```powershell
corepack pnpm check
corepack pnpm build
```

构建结果位于 `dist/`。`corepack pnpm build --plan` 只显示构建计划，不执行类型检查或打包。

## 跨平台打包

前端产物是静态文件，但依赖带有平台原生模块，因此应在目标操作系统或对应 CI runner 上安装依赖并构建；不要把 Windows 的 `node_modules` 复制到 Linux 或 macOS 使用。

Windows（PowerShell）：

```powershell
corepack pnpm install --frozen-lockfile
corepack pnpm build
Compress-Archive -Force -Path dist -DestinationPath dist-frontend-windows.zip
```

macOS / Linux：

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm build
tar -C dist -czf ../dist-frontend.tar.gz .
```

发布包只包含 `dist/` 中的静态文件。`node_modules/`、`.local-tests/`、开发日志和本地工具收据不进入发布包。

## 目录

| 路径 | 作用 |
| --- | --- |
| `src/` | Vue 3 页面、组件、路由、状态和 API 客户端 |
| `config/app.toml` | 唯一公开应用配置 |
| `public/` | 原样复制的静态资源 |
| `scripts/` | 类型检查、构建、OpenAPI 生成和验收脚本 |
| `tests/` | 单元测试、契约测试和浏览器验收 |
| `openapi/` | 后端 OpenAPI 快照及生成来源 |

## 常见问题

- 登录失败：先确认后端已启动、MySQL 已完成迁移，并确认用户和密码正确。
- 登录成功但会话校验失败：核对前后端版本和 OpenAPI 来源是否配套，已有开发库不要直接用于稳定版。
- 页面返回 403：核对浏览器地址、`api_origin`、后端 `cors.allow_origins` 和同站 Cookie 条件。
- 端口变化：同步修改 `server.port`；如代理地址变化，也修改 `server.proxy_target`。
