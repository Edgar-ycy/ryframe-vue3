# RyFrame Vue3

[English](README.en.md)

RyFrame 的 Vue 3 管理端让管理员在同一界面管理用户、为角色分配菜单和操作权限，并在操作日志里查看变更记录。开发业务页面时，可以复用已有的登录会话、权限按钮和列表表单，通过 OpenAPI 契约连接 Rust 后端。

[本地启动](#安装与运行) · [添加业务页面](ARCHITECTURE.md#添加页面) · [Rust 后端](https://github.com/Edgar-ycy/ryframe)

![RyFrame 管理端的权限管理页，展示用户、角色和菜单的权限树](.github/images/permissions.jpg)

## 安装与运行

请将 `v1.0.0` 管理端与同版本的 RyFrame 后端配套使用。如果此前使用 `0.x` 开发版，请保留原数据库，并为稳定版初始化全新的隔离数据库。

先安装 `.node-version` 指定的 Node.js，并确认 Corepack 可用；缺少 Corepack 时按 [Corepack 官方安装说明](https://github.com/nodejs/corepack#how-to-install)安装。进入前端仓库根目录后，先运行下列版本核对命令：Node.js 应与 `.node-version` 一致，pnpm 应与 `package.json#packageManager` 固定版本一致。随后通过 Corepack 安装锁定依赖并启动开发服务器。

构建工具从当前 Node.js 的安装目录加载 Corepack。以 `node -p "process.execPath"` 输出的可执行文件所在目录为基准，Windows 上应有 `node_modules/corepack/dist/corepack.js`，Linux 上应有 `../lib/node_modules/corepack/dist/corepack.js`。若缺失，请在同一 Node.js 安装前缀下安装 Corepack。仅在其他目录提供可用的 Corepack 命令仍会导致构建失败。

```bash
node --version
corepack --version
corepack pnpm --version
corepack pnpm install --frozen-lockfile
corepack pnpm dev
```

开发服务器默认监听 `http://localhost:5173`，并将 `/api` 代理到文件配置的 `server.proxy_target`。联调前先启动后端 API。安装、启动、日常联调和可选的开发检查都无需手工创建 Git 忽略目录。依赖、构建产物和测试报告由对应工具生成。

后端初始化与文件配置请在其独立仓库按[下载后首次运行](https://github.com/Edgar-ycy/ryframe/blob/main/README.md#下载后首次运行)操作。本前端公共 TOML 仅放浏览器可公开配置；后端明文凭据留在后端私有配置目录。

若登录返回成功，但页面提示“登录会话信息与当前接口契约不一致”，检查后端源码、
前端 OpenAPI 和数据库访问目录是否配套。租户信息完整时，旧菜单权限码也可能使会话
校验失败；已有开发版数据库需审阅具体权限与菜单差异后显式修正，不能仅通过刷新页面解决。

登录返回 `403` 或消息连接失败时，核对浏览器地址栏中的协议、主机和端口。若开发服务器换了端口，请将实际页面来源加入后端私有配置的 `cors.allow_origins`，重启后端再试。这里填写页面来源，`server.proxy_target` 填写 API 地址。两者可能不同。

想从后端模型生成列表和表单，可按[订单页面示例](ARCHITECTURE.md#生成订单页面)联调。

## 运行配置

项目配置只从公开 TOML 文件读取，环境入口仅 `APP_ENV`，精确接受 `dev`、`test`、`prod`，缺省为 `dev`。Vite 的 `production` mode 不会自动选择 `prod`。公开应用配置不再读取 `.env*` 或 `VITE_*` 覆盖；Vite 内置 `DEV`、`MODE` 继续可用。

```powershell
$env:APP_ENV = "dev"
corepack pnpm dev
```

默认目录为前端根下 `config`。可选 `app.toml` 提供公共默认值，再深合并必需的 `app.<APP_ENV>.toml`；公共文件缺失时，环境文件必须独立提供全部字段。未知字段、数组、非法类型、链接和错误 UTF-8 均拒绝，报错不回显原文或字段值。

| TOML 字段             | 用途与默认值                                                                                         |
| --------------------- | ---------------------------------------------------------------------------------------------------- |
| `api_origin`          | 浏览器 API origin，默认空字符串，使用页面同源；非空仅允许 HTTP(S) origin，不含凭据、路径、查询或片段 |
| `server.host`         | 开发监听地址，默认 `localhost`                                                                       |
| `server.port`         | 开发端口，默认 `5173`，范围 `1..65535`                                                               |
| `server.proxy_target` | 开发代理 HTTP(S) origin，默认 `http://localhost:8080`                                                |

应用 TOML 使用 `smol-toml` 1.9.1 解析，拒绝 unsafe keys；超出安全整数范围的整数保留为 BigInt 并按既定字段类型拒绝，不做隐式转换。inline object/array 深度上限为 32；语法错误只投影安全的正整数行列位置，不输出原文。工具配置、构建身份和收据继续使用各自的 JSON 协议。

API 前缀继续只由 OpenAPI 生成的 `apiPrefix.generated.json` 提供。浏览器包仅包含 `{apiOrigin}` 公开投影，不能放入密码、E2E、恢复或契约工具凭据。

`config/tools.json` 的默认值是公开空对象 `{}`。需要选择另一份公开应用配置时，可在该文件的 `application_config_dir` 中填写工作树外的目录，例如 `{"application_config_dir":"D:/deployments/ryframe/frontend-config"}`。相对路径从前端根解析，公开配置只填写可交付给浏览器的信息。框架维护验收可选用优先级更高的 `.local-tests/frontend-tools.json`。两份工具文件都可缺省，存在但内容无效时会报错。请勿提交本机路径或私有凭据。使用 `--source-commit` 构建时，工作树必须干净，包括 `config/tools.json` 在内的受版本控制文件必须与指定提交一致。

构建前先确定浏览器访问 API 的地址。`server.proxy_target` 只用于开发代理。修改 `api_origin` 后须重新构建，前端配置中不要放入任何凭据。

- **同站分域**。后端的 `deploy/nginx/ryframe.conf` 模板把页面放在 `https://admin.example.com`，把 API 和 WebSocket 放在 `https://api.example.com`。按上文用 `application_config_dir` 选择仓外公开配置目录。首次设置时，复制前端 `config/app.toml` 和 `config/app.prod.toml` 到新目录，保留已有配置。在副本 `app.prod.toml` 顶层设置 `api_origin = "https://api.example.com"`，不要附加 `/api/v1`。两个 HTTPS 子域名须属于同一站点，以便浏览器发送 `SameSite=Lax` Cookie。若沿用空值，请求会落到页面站点的静态路由。
- **同源**。保持 `api_origin = ""`，使用在页面站点同时代理 API 的配置。先转发 `/api/v1/`，保留请求路径和浏览器的 `Origin`，并为 `/api/v1/ws` 启用 WebSocket 升级。保留登录、上传和普通请求的各自限流规则。

两种方式都将页面的实际来源填入后端 `cors.allow_origins`。分域时让代理放行 `OPTIONS` 预检，并在页面的内容安全策略中允许实际的 API 和 `wss://api.example.com` 地址。将示例域名替换为实际域名。

```powershell
$env:APP_ENV = "prod"
corepack pnpm build
```

将 `dist/` 中的公开静态文件部署到站点根目录，禁止公开 `.vite/`。直接打开并刷新 `/login`。只有未命中静态文件的页面导航才回退到 `index.html`，API 响应和缺失的静态资源应保留原状态。

在浏览器网络面板确认 `GET /api/v1/auth/csrf` 返回 `200` 和 JSON，登录、刷新会话正常，消息连接返回 `101`。收到 HTML 时先核对请求域名与路由。遇到 `403` 时核对浏览器发出的 `Origin`、后端允许列表和 Cookie，勿在代理上伪造来源。

浏览器同源读取挑战时可能省略 `Origin`。此时应保留浏览器发送的 `Referer`、`Sec-Fetch-Site` 和 `Sec-Fetch-Mode`。页面可设置 `Referrer-Policy: strict-origin-when-cross-origin`。登录、刷新和注销仍需要 `Origin`。

真实验收使用 `APP_ENV=test` 或显式选择的合适配置文件。`corepack pnpm build --real` 在执行前要求合并后的 `api_origin` 为空；否则修正报错所指的环境文件，构建工具不会覆盖或改写用户配置。

```powershell
$env:APP_ENV = "test"
corepack pnpm build --real
```

普通构建在固定受管 `.local-tests/build/source.json` 原子写入 `development` 身份。正式身份使用 `corepack pnpm build --real --source-commit <SHA>`，只接受目标干净 Git HEAD 的完整小写 SHA。身份不再从环境变量取得。`--plan` 仅解析参数、展示同一任务图，不读配置或 Git、不写身份、不派生进程。

显式传入 `--source-commit` 的构建，无论是否使用 `--real`，都会在任务前后核对完整源码、配置、身份和工具链；发生漂移时失败。发布使用的 `corepack pnpm build --source-commit <SHA>` 同样执行此核对，只有 `--real` 签发恢复构建收据。

真实构建签发 v3 收据，绑定三域源码、工具链、实际配置与工具文件路径/摘要、身份来源和全部产物；失败不签发，已有收据拒绝覆盖，构建中来源漂移拒绝。preview 只核验现有产物，不重建；它按收据保存的 `APP_ENV` 重读配置，不要求当前 shell 的选择相同。旧 v2 前端构建收据不再接受，需重新构建。

## 管理端使用说明

管理端使用 TypeScript、Vite、Element Plus、Pinia 和 TanStack Query。 支持用户、角色、菜单权限、产品套餐、多租户、监控、消息、调度、配置迁移、数据迁移和导入导出。个人中心提供资料、密码、头像和登录会话管理。基础管理遵循权限控制，通知公告和租户主动消息发布可按套餐启停；关闭不删除历史数据，也不关闭系统通知、调度、导入导出或备份恢复。

编辑公告时，如果其他人已保存了更新，保存会提示冲突，并保留当前表单中的未保存内容。请查看最新公告，确认需要保留的改动后再编辑提交。

权限诊断区分授权缓存当前、版本落后、版本异常超前、缺失、未启用和不可用。缓存未启用不作为故障警告；异常超前时检查数据库恢复与缓存作用域，不能把它当成版本落后。

普通新账号初始密码为 `123456`，管理员初始密码由后端初始化时显式设置。首次登录进入强制改密页，改密前不加载业务路由或连接消息中心；改密成功后重新登录。旧开发版普通账号密码未知时，由管理员在用户管理中发起密码重置，用户通过一次性链接自行设置密码；重置不会自动启用停用账号，成功改密后其他旧重置链接失效。登录与密码页面采用桌面左右布局，移动端单列，并随系统主题显示。

支持导出的列表可以勾选若干行，或点击“全选当前页”后导出；全选只包含当前页。翻页、刷新和切换会话会清空选择。未勾选时按最后一次成功应用的筛选导出所有匹配数据；筛选为空会提示“当前已应用筛选为空，将导出你有权查看的全部匹配数据。数据量可能较大，是否继续？”，确认后才创建导出任务。

## 常用开发命令

```bash
corepack pnpm dev
corepack pnpm check
corepack pnpm build
corepack pnpm generate
```

`corepack pnpm dev` 启动开发服务器，`corepack pnpm check` 核验当前 OpenAPI 与派生契约，`corepack pnpm build` 完成类型检查和生产构建，`corepack pnpm generate` 预览派生文件差异；写入需显式 `--write`。

`corepack pnpm check --full` 依次检查契约、静态规则、测试类型、单元覆盖率和生产构建。 静态阶段同时检查中英文文档配对、语言切换、本地章节引用和命令示例。
`--stage contract|static|unit|build` 可单独运行相应阶段，`--plan` 输出同一任务图且不执行任务。

`unit` 和 `--full` 包含使用本机临时 HTTP 夹具的首页浏览器测试。Windows 使用已安装的 Chrome。Linux 上在运行前执行 `corepack pnpm exec playwright install --with-deps chromium` 安装锁定版本的 Chromium 和系统依赖。
跨仓消费者检查显式使用 `corepack pnpm check --stage contract --consumer-context <file>`（也可配合 `--full`），先验证契约，再执行真实 Node→Rust 收据证明；上下文绑定本次前后端目录、后端原生工具与配置摘要。普通单仓检查无需后端或 Python。`--plan` 不读取上下文，也不写文件或启动任务。
浏览器 smoke 使用 `corepack pnpm check --stage browser`；真实后端联调使用隔离资源与对应的 real 配置。每次 smoke 将 HTML 报告和测试附件分别保存在 `.local-tests/playwright/report/<dev或preview>/<代次UUID>/` 与 `.local-tests/playwright/results/<dev或preview>/<代次UUID>/`，失败时保留截图、视频和 trace，重跑不会覆盖之前的代次。
Windows 首次运行需要录像的浏览器验收前，先执行 `corepack pnpm exec playwright install ffmpeg` 安装项目锁定的录像组件。
完整 CI 分阶段执行检查，并保留 Windows 检查。普通提交会按改动选择检查，具体范围见[架构说明](ARCHITECTURE.md)。

### 框架维护验收

下列真实浏览器验收配置使用已登记的隔离运行环境。工具读取 `config/tools.json` 及优先级更高的维护验收文件 `.local-tests/frontend-tools.json`，顶层字段按文件覆盖，嵌套配置整体替换。浏览器工具和契约同步工具要求公共文件省略 `real_browser` 或将其设为 `{}`，即使维护验收文件会覆盖该节也一样。完整的真实浏览器配置只放在后者。示例数值须与所绑定后端的实际限流配置一致：

```json
{
  "real_browser": {
    "scopeId": "acceptance-local",
    "tenantId": "system",
    "username": "admin",
    "password": "<isolated-account-password>",
    "workerTool": {
      "root": "D:/project/rustProject/ryframe/tool-source",
      "binding": {
        "path": "D:/project/rustProject/ryframe/tool-source/.local-tests/frontend-origin-tool.json",
        "bytes": 1234,
        "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      }
    },
    "backendDir": "D:/project/rustProject/ryframe/ryframe",
    "runtimeDir": "D:/project/rustProject/ryframe/ryframe/.local-tests/acceptance-local",
    "requestCapacity": 100,
    "requestWindowSeconds": 60,
    "loginCapacity": 5,
    "loginWindowSeconds": 60,
    "loginBudgetState": "D:/project/rustProject/ryframe/ryframe/.local-tests/acceptance-local/login-budget.json",
    "channel": "chrome"
  },
  "browser_smoke": { "serverMode": "dev", "channel": "chrome" }
}
```

`real_browser.workerTool` 必须独立登记工具实际编译来源根 `root`，以及该根固定 `.local-tests/frontend-origin-tool.json` 的实际原始字节数 `binding.bytes` 和小写 SHA256 `binding.sha256`；示例的长度和摘要仅为格式示意，必须替换为主控登记文件的真实值，文件上限 4 MiB。工具来源可与业务后端不同。普通验收的 `backendDir`、`runtimeDir` 和 `scopeId` 指向被测业务环境。Worker 控制、导入 fixture、导出对象快照与删除复核、业务迁移门及历史保留期维护在调用前后复核完整工具源码、程序和固定绑定，并调用同一程序的原生来源核验以确认实际编译根；导出对象和迁移维护直接执行已绑定的原生程序，不隐式调用 Cargo 编译；长时间运行的迁移门先完成精确关闭，再复核来源。缺字段、漂移或未知结果均失败，不提供旧字段回退或自动重放。

```powershell
corepack pnpm check --stage browser --real --fixture core --server dev
corepack pnpm check --stage browser --real --fixture core --server dev --generated
corepack pnpm check --stage browser --real --fixture core --server dev --generated --spec generated-catalog-page.spec.ts
corepack pnpm check --stage browser --real --fixture core --server dev --generated --spec generated-tenant-migration.spec.ts
corepack pnpm check --stage browser --real --fixture business --server preview --plan
```

`permission-theme.spec.ts` 使用现有真实 core 浏览器入口和管理员 `real_browser` 配置，不拦截或伪造 API：核对权限诊断菜单 SVG、成功的权限树 GET、可见行与展开子行的操作布局，以及桌面/手机暗黑标签和树的对比度、横向滚动和 axe。仅打开新增对话框、选择本地父项并取消，不提交新增、同步、修改或删除权限。主题过渡结束后，通过 Playwright `info.outputPath` 保存暗黑列表/树 JPEG 和无凭据观察 JSON；该真实后端连线验收与原 `tests/browser/permission-theme.spec.ts` 的固定 fixture 场景分别保留。

`--spec` 只与 `browser --generated --real` 的 core 验收组合，接受小写字母、数字及连字符组成的单个 `.spec.ts` 文件名，不接受路径；省略时执行完整 generated 套件，无匹配测试仍失败。

真实浏览器验收将 HTML 报告与附件分别保存在 `.local-tests/playwright-real/report/<fixture>/<serverMode>/<产物代次>/` 和 `.local-tests/playwright-real/results/<fixture>/<serverMode>/<产物代次>/`。显式配置的 `runId` 用作产物代次，core 省略时使用本次运行控制器的 UUID。正式入口在启动 Playwright 前检查两个目录，已有目录或链接时停止并保留原产物。

恢复验收会自动创建并核对当前用户专用的证据目录。Windows 使用绑定的后端工具核对目录所有者和访问控制，Unix 要求目录归当前用户所有且权限为 `0700`。目录已存在但权限不符时，工具会保留原件并停止，请使用干净的独立检出。恢复报告、截图、视频、trace 和 `.local-tests/playwright-real/private-<UUID>/` 内的原始输出可能含登录信息。仅在受限环境内查看，对外只提供脱敏摘要。

仅 Windows 正式恢复验收要求在系统的 `Program Files` 目录下安装 64 位 Git for Windows。控制器核对 `Git\cmd\git.exe` 和 `Git\mingw64\bin\git.exe` 及其上级目录，拒绝重解析点。后端核验工具所在目录和工作目录均不得含有同名 `git.exe`。控制器只把 `Git\cmd` 加入目标核验进程的 `PATH`，不沿用父进程的搜索路径。

Windows 恢复验收需要支持 `__frontend-origin hold-sources` 的同一份后端工具。控制器通过只接受本机连接的命名管道为本轮 Playwright 和 worker 核验来源。启动和结束时完整复核，运行期间逐次核对代次、文件身份、目录成员和绑定。控制器失联、发现漂移或终检失败时本轮无效。私有目录内的临时 `window.json` 仅供本轮使用，禁止复制或复用。

`--generated` 仅用于 `browser --real` 的 core 验收，通过 `playwright.generated.config.ts` 独立选择 `tests/browser-generated/`。使用提供所选生成页面及匹配 API 的隔离环境：订单场景需要包含精确金额和 owner 数据范围的 `order` 模型，目录场景需要包含 JSON、可空 JSON 和布尔字段的系统租户专用 `catalog` 模型；完整套件需要两种模型。core 文件提供当前凭据和实际限流配置，不配置 `restore` 或 `credentialEndpoint`。入口保留原受管控制器、网络约束、预算和身份清理；提供所选生成页面与租户边界的定向证据，不签发原 business 四场景的整套迁移或恢复证明，也不执行这些原场景。`--plan` 只检查参数并展示任务图，配置限制在实际执行前校验。

`generated-tenant-migration.spec.ts` 需要多租户和已完成 up/verify 的 `shared-control`、`shared`、`dedicated-a`、`dedicated-b` 目标。它以原 owner 页面和会话核对三条完整订单的非空迁移，共享场景另验证跨租户拒绝及普通租户不能访问全局 Catalog。场景禁用自动重试，创建响应先留存再断言；新租户、套餐与迁移登记意图及实际标识，订单保留完整响应和行像。资源标记 `retained_for_fixture_teardown`，保留待主控核对，当前尚未绑定自动清理消费者；来源遵守自然 168 小时保留期及正式 finalize 的备份与归属条件，不自动重放未知写入、改时间或按前缀删除。

运行参数使用 `real_browser` 的 `fixture`、`serverMode`、`port`（默认 4174）、`runId`、`baseURL`、`gateEndpoint`、`previewResponseAudit` 和 `captchaCode`。业务套件和生成订单非空迁移验收都必须显式提供全新的 `runId`。正式业务 preview 还必须提供绝对 `previewResponseAudit` 路径。`baseURL` 只接受带端口的本机 HTTP 原点，外部服务的 IPC 通过绝对 `gateEndpoint` 显式绑定。`channel` 可用 `chrome`、`msedge` 及其 beta/dev/canary 通道；`chromium` 选择 Playwright 内置浏览器，缺省本机用 Chrome、CI 用内置浏览器。

直建候选完成恢复并取得运行收据后，主控可在隔离的验收检出根目录执行 `node scripts/restore-configuration-create.ts --input <registration.json> --tool <xtask> --write`。两项路径都须为本机绝对路径。程序须由主控事先核准且与站点登记一致。登记文件直接放在已受保护的 `.local-tests` 内，Windows 目录仅允许当前所有者完全控制且权限向下继承，其他系统须为当前用户所有且权限为 `0700`。

登记 JSON 使用 `format_version` 1 和 `kind` 值 `restore-browser-configuration`。填写检出与提交 `runnerRoot`、`runnerSha`、`coordinatorDir`、`coordinatorSha`、`verifierDir`、`verifierSha`，受管导出目录 `runtimeDir` 和登录预算路径 `loginBudgetState`。按 `{path, bytes, sha256}` 登记 `toolBinding`、`bindings`、`runtimeReceipt`、`targetPlan` 和激活审计 `activationAudit`（`verification/audit/dataset-redis-expiry.json`）。工具从运行收据取地址，按原始激活记录读取已改密凭据并核对 11 个租户。禁止另传地址或通过参数、环境变量及登记 JSON 传密码。成功时只创建 `.local-tests/frontend-tools.json` 的 `real_browser` 配置。已有配置、控制文件或在用锁时保留现场并拒绝写入。

已取得恢复运行收据后，可在前端验收检出根目录运行 `node scripts/restore-configuration-check.ts`。它只读核对本地的站点、工具、运行和备份收据，以及登录租户与 11 个租户的密码映射。已有浏览器控制文件时会拒绝执行。成功只显示租户数量，失败只显示检查阶段及脱敏原因。该命令不启动浏览器或后端，不签发验收证明。

恢复验收使用 `corepack pnpm check --stage browser --real --fixture core --server preview`。`real_browser.baseURL` 指向运行收据登记的受管生产站点。在 `real_browser.restore` 中完整提供 `bindings`、`runtimeReceipt`、`targetPlan`、`coordinatorDir`、`coordinatorSha`、`verifierDir`、`verifierSha` 和 `runnerSha`。路径必须为规范绝对路径，三项 SHA 必须为完整小写提交。协调后端、核验源码和测试 runner 分别核对各自的干净工作树；`verifierDir` 必须与 `real_browser.workerTool.root` 一致。协调后端保留原运行账本和证据，核验工具可以来自另一工作树。原生程序的路径、字节数和 SHA-256 必须与恢复启动时的登记一致。恢复租户密码放入 `real_browser.restorePasswords`，以租户 ID 为键。

恢复演练中，`backendDir` 仍指向业务后端。`runtimeDir` 使用维护流程在 `coordinatorDir` 的 `.local-tests` 下提供的独立可写收据子目录。导出对象快照与删除复核在协调根执行，绑定 `runtimeReceipt` 和 `targetPlan`。恢复快照额外包含 `runtime_sha256` 和 `target_plan_sha256`，普通验收拒绝这两个字段。

登录前，测试 runner 使用 `real_browser.workerTool` 绑定的原生程序只读核验并冻结来源与目标的数据绑定。Windows 通过本轮受管管道提交 `authority`、`snapshot` 和 `verify-deleted` 请求，分别核对数据权威、导出快照与删除结果。管道连接限时 5 秒，数据权威请求总限时 300 秒，导出请求每次总限时 45 秒。认证或核验失败时停止，保留现场，不切换命令或重发。其他平台继续用 `__source-evidence` 和原导出核验命令。

已有数据场景在 11 个参考租户中读取页面，再调用同一程序的 `__restore-dataset-verify-existing` 核验全部登记岗位样本和 256 个对象。核验仅读取业务数据和对象，登录和注销会修改会话。

业务测试前后，报告器重新绑定 `real_browser.workerTool`，在已登记的协调后端目录执行该程序的 `check recovery runtime verify`，核对运行收据、三端运行身份和完整前端产物。每次原生调用前后复核工具绑定。测试收据分别记录协调后端、核验源码与前端测试 runner 的根目录和提交，业务证明绑定该收据摘要；`verifier_sha` 指向核验源码提交。使用 `cargo xtask data restore verify`，通过 `--coordinator-root` 和 `--coordinator-sha` 绑定原协调证据，由登记的核验源码独立核验。

报告器把运行收据副本、测试收据和业务证明暂存在本轮私有目录。Playwright 正常退出后，父控制器核对三份暂存件。私有目录权限终检、Windows 来源窗口收口和控制文件清理全部成功后，父控制器再次核对原件，依次发布两份收据和业务证明。任一步骤失败时，请保留私有现场核查，禁止手工发布暂存件或自动重试。

双侧恢复比较的 B0 基线使用原前端提交 `0087ea2ecf62530d042b9e52f5c950fb34c66d78`。测试 runner 通过同一恢复入口读取后端运行收据中登记的 `restore-legacy-b0-frontend-build`，由后端原生核验绑定目标计划、原基线来源和完整构建产物。B1 及其他使用 `--real` 的恢复构建会签发 v3 构建收据。普通发布构建核验精确源码身份，不签发恢复构建收据。

统一检查通过 `scripts/run-browser.ts` 传递 CLI 选项，在固定忽略路径 `.local-tests/browser-control.json` 独占登记控制器、代次、工具文件摘要和无凭据参数。工具文件运行期间漂移即失败；任务结束只清理自己未被替换的控制文件，异常遗留文件须先核查任务身份。`--plan` 只显示任务，不创建控制文件或启动进程。旧项目环境变量与浏览器通道环境覆盖不再读取；`APP_ENV` 继续只选择应用配置，操作系统与第三方工具环境仍可使用。

后端原生 DevEx 首页测量通过 `scripts/devex-homepage.ts` 调用前端浏览器工具。该入口只接收控制器通过标准输入传入的 JSON，不读取项目配置环境变量，也不连接共享浏览器。控制器必须绑定本机 HTTP 原点、身份与固定客户地址、已建立的产物目录及其中的 `identity-selection.json`、当前前端 runner 的源码指纹；绑定不符或运行期间漂移会失败。Windows 使用本机 Chrome，Linux 使用已安装的 Playwright Chromium。测量账号须事先完成首次改密，验收环境须关闭验证码。每个身份使用独立上下文，登录后测量冷缓存或先预热再测量暖缓存，记录真实导航、LCP 和首页账号区可见耗时。冷场中每个已确认静态资源的首次测量读取须从网络取得，暖场须观测到至少一个本轮预热的同源资源被浏览器缓存复用。结果中的 `static_cache` 只记录这三项计数，不保存资源 URL。标准输出仅包含单个 JSON 结果；失败项保留阶段与固定诊断码，不输出密码、请求正文或原始浏览器异常。此入口由 DevEx 控制器调度，不能替代正式业务验收。

## 同步 API 契约

按已提交的后端来源正式同步时，在前端运行下列命令；默认只校验和预览，显式 `--write` 才替换正式契约与来源清单。来源只能是完整的 40 字符提交 SHA。提供绝对 `--backend-worktree` 时只读取该 SHA 的 Git 对象，不读取工作区中的未提交文件；省略工作树时读取 GitHub 固定提交。`--openapi-path` 可指定不含路径穿越的仓库相对 JSON 路径，默认 `openapi/openapi.json`。

```powershell
node scripts/sync-api-contract.ts --backend-repository owner/backend --backend-commit <SHA> --backend-worktree D:/project/rustProject/ryframe/ryframe
node scripts/sync-api-contract.ts --backend-repository owner/backend --backend-commit <SHA> --backend-worktree D:/project/rustProject/ryframe/ryframe --write
node scripts/sync-api-contract.ts --verify-local
node scripts/sync-api-contract.ts --verify-upstream --backend-worktree D:/project/rustProject/ryframe/ryframe
```

同样的来源可写入工具文件的 `api_contract` 对象：`backend_repository`、`backend_commit`、`backend_worktree`、`openapi_path`；显式 CLI 值优先。校验模式不接受来源替换或 `--write`，上游核验始终使用正式 `openapi/source.json` 的来源。缺少固定来源、Git 对象不可读或上游正文不一致时失败，不回退到分支或工作区文件。

本地校验若报告候选标记与契约或正式来源不一致，请先确认并保留仍需使用的候选内容。要恢复正式契约，用上面的同步命令指定已确认的后端提交，先预览，再加 `--write`。正式同步成功后会移除旧候选标记，此时可再次运行本地和上游校验。

后端 DTO 或接口变化后，在后端仓库根目录运行：

```powershell
cargo xtask generate api --write
```

命令会更新 OpenAPI 快照、前端请求描述和派生类型。同步后在 `src/api/modules/` 中接入对应 operation。

开发自有业务时，后端 `cargo generate -- resource` 或启用 `schema-import` 的 `import` 可通过 `generator.sync_frontend=true` / `--sync-frontend` 同步本批契约与标准列表、表单和路由。先安装前端依赖；生成器在候选副本完成类型与 lint 检查后，只有 `--write` 才统一安装两仓文件。默认预览保持正式源码原样，`--no-sync-frontend` 可临时关闭同步；前端目录在后端工具配置中指定。

页面、API、状态、路由和测试的开发方式见 [ARCHITECTURE.md](ARCHITECTURE.md)。

多租户登录通过名称搜索并选择租户，同名选项同时显示标识。租户列表加载失败可在选择框中重试；单租户模式自动使用系统租户。

后端新配置默认单租户，登录页及导航栏不显示租户选择；租户和套餐管理不注册为可访问页面，配置迁移与数据维护仍可用。全局业务页面只允许系统租户访问，即使其他租户具备通配权限也不能显示菜单或通过直接地址访问。模式获取失败时显示重试，不猜测模式。亮暗主题采用统一语义色，支持响应式认证布局和单行权限操作列。
