# RyFrame Vue3 开发指南

[English](ARCHITECTURE.en.md)

本文说明在 RyFrame Vue3 中添加页面、接入 API、管理状态、注册路由和编写测试的常用方式。

## 阅读导航

| 你想完成的事               | 从这里开始                    | 继续阅读                                         |
| -------------------------- | ----------------------------- | ------------------------------------------------ |
| 判断代码应该放在哪个目录   | [选择代码位置](#选择代码位置) | [管理状态](#管理状态)                            |
| 新增标准或手写页面         | [添加页面](#添加页面)         | [接入 API](#接入-api)、[会话与路由](#会话与路由) |
| 调用后端接口或同步 OpenAPI | [接入 API](#接入-api)         | [导入与状态边界](#导入与状态边界)                |
| 修改查询、会话或路由行为   | [管理状态](#管理状态)         | [会话与路由](#会话与路由)                        |
| 构建、测试或排查 CI        | [构建入口](#构建入口)         | [编写与运行测试](#编写与运行测试)                |

第一次开发页面时按“选择代码位置 → 添加页面 → 接入 API → 会话与路由”阅读。构建验收、恢复收据和来源绑定位于文档后半部分，属于框架维护内容。

会话上下文严格校验 `password_change_required`；受限会话不能携带业务授权。该标志参与会话范围指纹，并由被动 User Store 保存投影，路由守卫引导到 `/change-password`，消息运行时停止业务连接。登录、首次改密和密码重置通过 `AuthLayout` 复用响应式布局。

## 选择代码位置

| 目录                            | 职责                                                |
| ------------------------------- | --------------------------------------------------- |
| `src/views/`                    | 页面壳与页面交互                                    |
| `src/components/`               | 跨页面复用的展示组件                                |
| `src/hooks/`                    | 可复用的页面查询与交互编排                          |
| `src/app/`                      | 会话、消息、租户上下文、导出等跨页面流程            |
| `src/stores/`                   | 客户端跨页面状态                                    |
| `src/features/`                 | 页面、能力、权限和变体声明                          |
| `src/router/`                   | 导航守卫与运行时路由                                |
| `src/api/generated/operations/` | 按 core/system/platform/monitor 生成的 typed caller |
| `src/api/modules/`              | 只组织规范化、幂等、分页、校验和 raw session 策略   |
| `src/shared/`                   | HTTP、查询、安全和其他通用能力                      |
| `src/styles/`                   | 设计 token 与全局布局                               |

开发页面时通常从 `views/` 开始。页面内可复用的异步流程放入同目录 composable 或
`hooks/`，跨页面流程放入 `app/`，纯展示组件放入 `components/`。服务端请求从
`api/modules/` 调用，通用传输和查询能力位于 `shared/`。

页面或组件专属样式放在对应 Vue 的 `<style scoped lang="scss">` 中；多个组件共享的样式
保留独立 SCSS 文件。全局主题、布局、响应式规则与通用组件覆盖位于 `src/styles/`，
通过 `src/styles/index.scss` 统一引入。

全局入口先加载 Element Plus 官方暗黑变量，再应用项目语义色。主题切换会重新计算主色阶，深色背景向页面底色混合；标签保留各状态的语义色，树的悬浮态与选中态使用统一填充色。

## 添加页面

### 生成订单页面

以下示例使用并列检出的后端和 `../ryframe-vue3`，前端已按[直接运行](README.md#直接运行)安装依赖。后端的 `config/tools.toml` 默认关闭前端同步。每次生成时加 `--sync-frontend`，即可同时更新契约、类型和页面。

从后端根目录执行 `cargo generate -- new-business order-business --write`。按[订单模型示例](https://github.com/Edgar-ycy/ryframe/blob/main/docs/api.md#生成订单接口)在 `crates/order-business/src/resources/mod.rs` 中定义并登记 `Order`。使用下面两条命令预览和写入，先审阅差异再执行第二条。

```powershell
cargo generate -- resource --package order-business --model Order --sync-frontend
cargo generate -- resource --package order-business --model Order --sync-frontend --write
```

在前端查看 `src/generated/resources/order/` 下的 `page.vue` 和 `registration.ts`。`src/features/registry.ts` 会自动发现页面，无需再手写路由或权限声明。在前端根目录运行 `corepack pnpm check --stage contract` 核验契约。

对已初始化的开发库，先停止相关 API 和 Worker，再在后端根目录检查两个迁移账本。本例使用开发目标 `shared-control`，迁移程序固定读取后端的 `config/app.toml`。

```powershell
cargo migrate -- control status
cargo migrate -- tenant-data status --target shared-control
```

审阅待执行的迁移后，按[后端直接运行指南](https://github.com/Edgar-ycy/ryframe/blob/main/README.md#直接运行)依次执行 `control up`、`control verify` 和租户数据的 `up`、`verify`，再启动后端和前端。控制库迁移同步菜单和权限，租户数据迁移更新业务表。给测试角色授予所需权限后重新登录，用具备注册文件中 `permissionCode` 所列权限的账号打开订单页面，验证查询和允许的写操作，再用无权账号核对菜单隐藏和接口拒绝。

要增加可空备注，在模型末尾追加 `pub remark: Option<String>,`，重复上面的资源生成和迁移步骤，检查新字段能否保存和回显。保留历史迁移，涉及删列或重命名时先阅读[模型结构演进](https://github.com/Edgar-ycy/ryframe/blob/main/docs/development.md#模型结构演进)。

### 手写页面

1. 在 `src/views/` 对应业务目录创建页面和局部组件。
2. 将表单转换、状态文案等纯逻辑提取到 model 或 presentation 文件。
3. 将列表查询、保存、删除等页面流程提取到 composable。
4. 在 `src/features/core/pages.ts`、`system/pages.ts` 或 `platform/pages.ts` 添加页面声明。
5. 业务能力页面在对应的 `src/features/<feature>/manifest.ts` 中填写 route key、路径、权限和
   capability。基础管理页面不登记套餐能力，业务写权限通过领域页面清单独立维护。
   首批可选能力为公告和主动消息，`standard` 变体配置必须是严格空对象；目录与编辑器不一致时禁止保存。
6. 启动开发服务器，用具备相应权限的会话打开菜单并验证加载、空数据、失败和保存流程。

页面声明会汇入 `src/features/registry.ts`，会话加载后由路由投影生成可访问菜单和动态路由。
租户和套餐管理页面声明 `requiresMultiTenancy`，路由投影与直接地址访问使用同一运行模式限制；配置迁移和数据维护在单租户仍可用。全局业务页面声明 `requiresSystemTenant`，菜单投影和直接地址访问读取权威会话的租户标识，缺少身份或非系统租户时拒绝访问，权限通配符不能绕过。模式由后端版本接口确定，未成功获取前不假定多租户已开启。
排查页面无法打开时，可依次检查服务端菜单的 route key、页面声明、权限、capability 和当前
租户上下文。

## 接入 API

`scripts/api-artifact-manifest.json` 是 OpenAPI 派生文件的跨仓清单事实源。前端生成器与后端 Rust 契约事务读取版本 1 的 `files` 数组，并拒绝重复字段、重复路径及越界路径；新增派生文件时同步该清单和生成器，不能只增加文件而遗漏 ownership。

API 生成的暂存目录始终位于当前前端工作区的 `target/`。Windows 深层隔离目录通过文件系统调用边界的 namespace 路径创建临时目录，业务路径及 manifest 仍使用普通路径表达；暂存校验、备份恢复及后端受管文件事务保持原有边界，不改用系统临时目录。

后端接口变化后先在后端仓库运行 `cargo xtask generate api --write`。同步完成后：

`/business/` 接口及引用模型归入延迟加载的 `system` 分片，业务请求使用该领域的 typed caller。标准资源整数的位宽、符号和传输类型来自后端契约；生成前验证范围约束和有限枚举，越界或非规范十进制值会阻止生成。字符串传输的 `i64/u64` 使用文本或枚举控件，正文与查询保留十进制字符串，不经过 Number；数字控件在生成前被拒绝。此类字段的非空 minimum/maximum 也使用规范十进制字符串，生成前以 BigInt 校验完整类型范围及大小关系，数字边界和非法字符串均拒绝。Decimal 使用文本控件和十进制字符串，保留后端声明的精确值；超出列容量由服务端拒绝，禁止转换为 Number 或自动舍入。业务模型改变后通过后端生成器同步本次候选契约及页面，类型和 lint 通过后统一写入；业务页面 ownership 保存在 `.ryframe/generated.toml`，路由沿用生成目录的注册发现。默认页面使用同目录的 page.vue，`frontend_page` 可指定手写扩展页面。

`tenant_data` 生成资源在注册清单中声明 create/update/delete 三项 `businessWritePermissions`，与领域页面和可选能力清单汇总后复用既有业务维护停写规则；读取权限及 `control_row` 资源不因该生成规则受限。

`tenant_data` 的资源定义同时标记 storage。列表、详情的自动查询和显式刷新仅在原页面、认证及读取权限有效且租户上下文 loaded、业务数据 active 时执行；维护、准备和失败状态暂停读取，active 的新 scope 在原页面恢复查询。旧 scope 请求仍取消且不得回写，控制库资源保持原读取行为；暂停原因使用全局业务状态横幅说明。

标准表单中创建后不可修改的文本、数字和枚举字段在新建时可以输入，编辑时禁用并阻止更新事件回写；允许更新的字段仍可编辑。

公共 CRUD 契约与渲染器使用相同的控件类型约束：text 用于字符串、整数或 Decimal，textarea 用于字符串，number 用于整数，switch 用于布尔值，date、date_time、json 分别用于对应类型；select 必须提供有效有限枚举，hidden 不可编辑。字符串传输的精确数值仍禁止 number，JSON 保持原生 JSON 传输，nullable 与创建、更新的可选语义继续严格校验。

`scripts/resource-render/` 提供标准 CRUD 页面的纯渲染模块，模板与 TypeScript 表单转换逻辑在前端仓库维护。内部 `cli.ts` 从标准输入读取版本为 1 的资源 IR 批次，只在标准输出返回确定排序的完整资产 JSON，不直接写入源码、ownership 或契约；输入上限为 16 MiB，结果上限为 64 MiB。每批显式绑定生成器版本，框架聚合入口由 `aggregate` 指定；重复资源、字段不完整或版本不支持时整批失败。后端候选生成流程负责资源校验、契约同步、审阅及受管文件安装。模板测试逐字节核对 Post、Notice，并验证宽模型拆分和严格 TypeScript 类型及运行时转换。

1. 在 `src/api/generated/operations/` 对应领域文件查找 typed caller。
2. JSON、multipart、文本和 Blob 传输由契约媒体类型自动绑定；媒体类型不唯一时生成会失败。
3. 业务只需在 `src/api/modules/` 中保留规范化、幂等键、分页、响应校验或 raw session 策略；
   没有这些策略时可直接调用生成 caller。
4. 从 `src/api/contract.ts` 取得 operation 的请求与响应类型。
5. 在页面 composable 或应用用例中调用请求函数。
6. 按当前项目可用的验证入口检查受影响模块。

可参考 `src/api/modules/post.ts` 中的导出筛选规范化。业务模块不得手写 URL、HTTP method，
也不得直接调用 `operationRequest`。OpenAPI 派生文件由后端生成接口统一更新。

## 导入与状态边界

脚本中的 Vue Router、Pinia、Element Plus 服务和类型必须显式导入。自动导入只覆盖 Vue
composition primitives；模板组件仍由 Vite 自动解析，组件类型写入 `src/components.d.ts`。

所有 `defineStore` 必须位于 `src/stores/`。Store 保持被动，不运行时导入 app、router、业务
API、QueryClient 或其他 Store；也不以 type-only import 引入 Vue Router、TanStack Query 或
Element Plus。权限 Store 只保存 `src/shared/navigation/routeProjection.ts` 定义的中立路由投影，
`src/router/routeProjectionAdapter.ts` 负责在 Router 边界转换。跨状态副作用放入 `src/app/`
coordinator。API module 不直接依赖外部 package，也不依赖 Router、Store、Query 或 UI；
`src/shared/http/` 只依赖 Axios 和同层纯模块。

## 管理状态

服务端列表、详情和 mutation 使用 TanStack Query。已认证服务端状态统一通过
`useServerStateQuery()` 和 `useServerStateMutation()` 接入；组件外的命令式 mutation 使用
`executeServerStateMutation()`，不要直接用原始 `useQuery()` / `useMutation()` 自建租户级缓存。Query Key
固定为 `server-state / tenantId / subjectId / sessionEpoch / resource / params`；业务代码只通过
`serverStateScopePrefix()`、`serverStateResourcePrefix()` 和完整 Key helper 操作缓存，不切片或手写前缀。
普通 access token 轮换不改变 `sessionEpoch`，主体、租户、授权或运行 epoch、角色、权限、capability
与菜单投影变化时才进入新一代范围。

切换会话时先中止旧 scope 的 signal，再递增 `sessionEpoch`、清理旧 Query/Mutation，应用已校验的
用户、租户与权限投影，最后发布新 scope。HTTP 请求同时绑定调用方 signal 与会话 signal；旧 epoch
响应不能更新上下文，旧 epoch 的 401 不能借用新 token 刷新或重放。Mutation 开始时捕获 scope，
完成后再次校验；过期 Mutation 统一按取消处理，不执行成功或失败回调、提示、缓存写入和失效操作。
请求在服务端仍可能已经提交，客户端保证的是旧结果不会写回新会话。

Pinia 适合主题、标签页和客户端投影等跨页面状态。登录、刷新、租户切换、消息连接和导出任务
这类包含多个状态源的流程，可放入 `src/app/` 由 coordinator 组织。

标准 CRUD 的 list/detail 查询除 active/authenticated 外还须满足当前读取权限，辅助树与角色选项使用各自接口权限；`useFlatCrudResource(resource, readPermission)` 的必需第二参数由受管页面传入 `presentation.value.permissions.list`，不以按钮可见性代替查询资格。页面筛选可拆成表单草稿、已应用查询和最后一次成功查询。需要从已应用筛选创建导出时，复用
`src/shared/query/useAppliedListQuery.ts` 和 `src/app/exports/` 中的现有流程。

普通请求错误由全局提示展示。页面需要内联错误或处理特定状态码时，在请求选项中使用静默模式，
并在页面中展示对应状态；用户取消可直接结束当前交互。

## 会话与路由

登录和刷新响应直接携带同构的 `SessionContext`；`GET /auth/context` 返回相同结构，用于恢复或重新
校验当前会话。客户端只在完整快照校验通过后原子更新用户、租户、权限和动态路由。
从 `SessionContext` 出发，运行时路由由页面声明与服务端菜单共同投影：

1. 校验权限与 capability。
2. 用 route key 查找页面声明。
3. 构建菜单和动态路由。
4. 注册路由并更新标签页。

会话流程位于 `src/app/session/`，路由投影位于 `src/features/navigation/`，运行时注册位于
`src/router/`。开发身份或租户切换流程时，可在这些目录中分别定位会话编排、路由计算和路由
运行时处理。

路由页面所需文案由 `src/i18n/routeCatalogRegistry.ts` 按 route namespace 选择。首屏同步安装
`core`、`shell` 和全局导出中心文案，其余 catalog 与页面组件并行加载；同一 catalog 的并发请求
共享 pending promise，失败后清除 pending，下一次导航可以重试。每个 catalog 同时包含中英文，
因此已加载页面的语言切换保持同步，无需再次请求资源。新增业务页面时，应把默认 catalog 登记到
对应 namespace；跨域页面只显式追加确有需要的 catalog。

按钮展示可使用 `v-perm`，页面可访问性由页面声明中的权限和 capability 参与计算。403、功能
不可用和 404 页面可用于分别验证权限不足、能力缺失和未知路由。

## 构建入口

`corepack pnpm dev` 启动 Vite，`corepack pnpm build` 先执行 Vue TypeScript 检查，再构建生产产物。
`corepack pnpm check` 校验当前契约与派生文件；`--full` 执行契约、静态检查、类型检查、工具测试、
单测覆盖率及生产构建，`--plan` 只展示同一任务图。独立阶段使用 `--stage contract|static|unit|build|browser`。
`corepack pnpm generate --check` 只读检查派生文件，显式 `--write` 才更新；后端契约同步使用上述正式入口。

[CI 工作流](.github/workflows/ci.yml) 对手动运行和匹配 `v*.*.*` 的版本标签执行完整检查，浏览器检查单独运行。验证正式候选时，请在候选的精确提交上手动运行完整 CI。

发往 `main` 的拉取请求默认执行完整检查。仅在同仓请求触发 `opened`、`reopened` 或 `synchronize` 时，CI 才会考虑只检查说明文字。正式工作流、事件和 `refs/pull/N/merge` 必须一致，完整检出的合并提交必须依次以目标提交和请求分支头为双亲。从目标提交到合并结果、从共同祖先到请求分支头，两段差异都只能修改说明文字。

CI 还会匿名查询 GitHub Actions，核对当前请求与运行记录，并确认同一工作流在当前运行开始前已对该目标提交的 `main` 推送完成全量检查。规划、来源核验、静态检查、单测、构建、浏览器、Windows 和 Required 必须在同一轮实际通过。无法读取记录、证据不全或任一条件不符时，CI 执行完整检查。

普通推送到 `main` 时，CI 同时检查本次推送和各项作业上次成功以来的累计变更。上次推送取消后，即使这次只补充说明，之前尚未验证的代码仍会触发检查。

- 仅修改说明文字时，CI 检查双语文档、引用和格式，并运行文档测试。修改命令或代码示例会触发完整检查。
- 仅更新 `openapi/source.json` 中的 `backend_commit` 时，`contract-source` 模式核对后端提交的 OpenAPI 原始字节、生成契约和静态规则，重新构建 Linux 和 Windows 产物，核验提交身份及 Linux 包体预算，省去单测和浏览器检查。
- 混合改动或范围不明确时，CI 执行完整检查。涉及契约来源时，两端还需核验产物身份。若无法核实历史范围，两端会分别执行普通构建和指定提交的构建。

Required 独立重算检查范围，复核证据摘要和实际结果。已选择的完整检查不会降级。精简检查的依据失效，或必需项失败、取消或漏跑，都会阻止检查通过。

`--consumer-context <file>` 仅用于 contract/full。`scripts/consumer-context.ts` 严格读取 UTF-8 JSON v1 的六字段协议：`format_version`、`arguments`、`backend_root`、`frontend_root`、`origin_tool_binding`、`tool_configuration`；拒绝重复、未知及旧解释器字段，前端根必须等于当前工作目录。五对参数继续校验消费契约，来源绑定固定为后端 `.local-tests/frontend-origin-tool.json`，工具配置按后端实际存在的 `config/tools.toml`、`.local-tests/tools.toml` 排序绑定。配置、上下文、来源绑定和来源路径拒绝 ParentDir、链接和祖先重解析点；任务前后核对上下文摘要、绑定字节数/摘要、配置存在性集合/摘要，以及实际程序身份/SHA。Node 严格解析并完整保留固定来源数组，不在高频钩子逐文件扫描；完整来源内容、集合和编译根由父 Rust 持续读保护及原生入口前后复核，前端不改写绑定。带上下文的任务图为 contract→consumer-proof；full 继续执行原有静态、unit 和构建任务。`--plan` 只展示相同任务图，不读上下文或派生进程。普通单仓 unit/contract/full 不读取后端绑定。

跨仓证明位于 `scripts/contract-tests/frontend-native-receipt.ts`，不在 unit 通配符中；实际 Node 生产者→Rust 消费者场景保留配置、身份、完整产物、Unicode、畸形输入和链接边界。入口只接受 `--consumer-context`，使用已绑定程序执行 `__frontend-build-contract --frontend-dir <absolute-path>`，通过 stdin 传递 `frontend_inventories`、`backend_inventories`，上限 16 MiB。原生入口复核自身编译来源闭包；缺少来源绑定或发生漂移时失败，不跳过证明，不使用解释器、PATH 猜测或编译回退。真实浏览器恢复验收通过它登记的协调后端核验运行收据和数据来源。

真实浏览器的 `real_browser.workerTool={root,binding:{path,bytes,sha256}}` 单独标识工具来源；`binding.path` 只能位于该根的 `.local-tests/frontend-origin-tool.json`。业务 `backendDir/runtimeDir/scopeId` 不随工具根改变，Worker 请求的 `arguments.backend` 与 cwd 保持业务后端。`scripts/worker-tool.ts` 在完整 policy 集合、普通无链接路径、文件身份和摘要双读之外，再核固定绑定的 raw bytes/SHA；用受限工具环境和 `APP_ENV=test` 执行绑定程序的 `__frontend-origin verify-sources`，stdin 为 `{format_version:1,root,sources}`，60 秒超时且响应有界。严格 token 字段、来源计数和前后相同 token 共同约束真实编译根及完整来源；`verifyUnchanged` 重做这些检查。控制仍使用原 Worker 协议，实际业务进程、配置、scope 与收据由 Rust runtime 核验；未知结果不重放。普通验收的导出对象快照与删除复核、业务迁移门和历史保留期维护复用同一绑定程序，cwd、runtime 与 scope 保持业务来源。导出对象和历史操作每次执行前后核验，长活迁移门在 spawn 前绑定，并在精确关闭 child 后复核。来源核验与执行或清理同时失败时保留双方原因，不重放未知写入。协议单元 mock 仅证明前端边界，跨来源成功和同字节错根拒绝须有真实原生验收。

恢复导出核验在 `restore.coordinatorDir` 执行，`runtimeDir` 指向协调根下独立的受管收据目录。调用前及成功返回后按预检冻结的 `restoreDatasetAuthority` 核对运行收据和目标计划的路径、长度与摘要。

恢复选择预检、Playwright 全局准备、已有数据 worker 和报告器终检分别根据可信浏览器配置绑定该工具。全局准备在派发业务用例前核对本轮报告器身份、三份证明的输出路径、源码、数据血缘及运行状态。报告器缺失或重复、输出已存在或核验失败时，停止派发。核验结果仅在同一进程内交给本轮报告器，结束时重新核验并独占创建证明文件。绑定结果携带只读工具来源根，`restore.verifierDir/verifierSha` 必须匹配该根及其干净提交；`restore.coordinatorDir/coordinatorSha` 独立绑定协调证据，测试 runner 保持第三份来源。测试收据的 `sources.coordinator`、`sources.verifier` 和 `sources.runner` 分别记录根与 SHA，业务证明通过测试收据摘要绑定全部来源，顶层 `verifier_sha` 只表示核验源码。恢复数据权威、已有数据和运行产物核验直接调用登记程序，在原协调后端目录保留原输入和超时，每次调用前后复核工具来源。

现行 [DevEx 前端快速检查工具](scripts/devex-fast.ts) 可以对已登记的 B0 和 B1 测量工作树使用同一入口验证计划。在现行前端检出运行 `node scripts/devex-fast.ts --root <absolute-frontend-root> --arm <b0|b1> --cache-root <absolute-cache-root> --plan`，工具只输出任务 JSON。省略 `--plan` 时执行检查，并在测量工作树的 `.local-tests` 子目录按需创建隔离缓存。两侧覆盖同一九项逻辑检查，使用相同的源码规模规则。B1 的导入检查在同一次 AST 扫描中核验 operation 规则。已登记的正式共同工具链测量继续使用冻结检出中的 `node scripts/devex-fast.mjs` 入口。

## 编写与运行测试

- `tests/unit/`：纯模型、composable、Store、应用用例和组件测试。
- `tests/browser/`：使用确定性 fixture 的登录、权限、CRUD、导出和租户上下文测试源码。
- `tests/browser-business/`：在隔离业务 crate 夹具上，通过正式 API 准备业务样本，使用 Chrome 的平台页面验证跨库迁移、保留期、取消和崩溃恢复。运行 `corepack pnpm check --stage browser --real --fixture business --server preview`；运行绑定、构建收据和静态响应审计必须完整，缺少场景或发生重试时验收失败。
- `tests/browser-generated/`：演进订单生成页面的独立真实验收，使用 `corepack pnpm check --stage browser --real --fixture core --server dev --generated`。专用 config 复用 real base 已解析环境，只覆盖测试目录；拒绝 restore 和凭据端点，复用 core 身份、预算、网络与清理约束，不纳入四场景迁移收据或恢复证明。

公开应用配置由 `scripts/application-config.ts` 统一读取唯一的 `config/app.toml`，Vite、客户端与构建来源共用该事实。`envDir:false` 与 `envPrefix:[]` 禁止旧项目环境自动读取及暴露，仅保留 Vite 内置的 `DEV`、`MODE`；运行模式来自配置文件根字段 `environment`，不再读取 `APP_ENV`，也不存在按环境拆分的多份文件。读取时校验普通文件、祖先重解析点、严格 UTF-8、字段类型和读取期间漂移。TOML 由 `smol-toml` 1.9.1 解析，拒绝 unsafe keys，保留超大整数并拒绝既定字段不支持的类型，错误只显示安全的行列位置。工具目录选择来自 `config/tools.json` 与优先级更高的忽略文件 `.local-tests/frontend-tools.json`，允许 `application_config_dir`、`api_contract`、`real_browser` 与 `browser_smoke`；公开配置与私有测试控制输入保持分离。

运行时只读取强类型 `__RYFRAME_PUBLIC_CONFIG__={apiOrigin}`，API 前缀继续由唯一生成契约提供，HTTP 与 socket 共用原有地址规范化逻辑。配置字段与示例见 [README](README.md#配置)。

Vite 直接或间接导入的公开配置、工具配置选择、身份及 JSON 解析实现同时计入产品与工具来源摘要；只修改验收脚本仍只改变工具摘要。显式 `--source-commit` 的普通发布构建也执行任务前后来源核对。外部恢复构建在同源检查后将已验证配置与采集上下文再次比较，配置漂移时不派生 Vite。

构建身份由 `scripts/build-identity.ts` 读取固定 `.local-tests/build/source.json`；普通包装入口写入 development，显式 `--source-commit <SHA>` 核对干净 Git HEAD 后写入正式值。v3 前端构建收据的上下文只含 `command/mode/target/toolchain/configuration/identity`；配置绑定 `config/app.toml`、工具文件的有序路径和摘要，身份绑定提交与来源文件。构建前后核对来源、配置与身份，产物 `build-identity.json` 必须匹配。核验按收据绑定的文件核对完整产物，不继承当前 shell 环境，也不接受旧 v2 前端构建收据；其他运行收据版本保持既有协议。

恢复 B0 继续使用原前端源码和完整旧构建收据。测试 runner 将后端原产品身份与登记的精确适配执行身份分开核对，目标计划必须携带同一固定合同、组合补丁的路径标识、长度、摘要及完整重建树；内嵌后端构建的完整、产品与工具来源域必须与执行源码一致。旧后端构建或另一侧收据不能代替当前适配构建。

真实 preview 先运行 `corepack pnpm build --real`，在类型检查和 Vite 构建前后核验来源，并把完整产物摘要写入忽略的生产目录。`corepack pnpm build --real --plan` 只展示同一任务图；普通 `corepack pnpm build` 保持类型检查与生产构建行为。

- `tests/browser-real/`：在明确登记的隔离 API、MySQL、Redis 和对象存储环境中执行真实 Chrome 流程。
  会话竞争测试准备普通账号时，`createOrdinaryUser` 在已登记的独立浏览器上下文中使用 `123456` 登录，验证受限上下文和强制改密路由，再通过页面改为 `Valid!Session123`，不使用管理员重置代替首次改密。`password-lifecycle.spec.ts` 单独覆盖这条正常路径及管理员发起重置、同源链接片段消费、页面重置、旧密码和旧会话失效、新密码登录。账号和角色继续通过 `sessionResources` 登记并按权威 ID 清理；同一固定客户的页面共用请求预算，六次登录（包含两次预期 `401`）均使用实际配置的共享登录账本，等待窗口不通过换地址或提高容量绕过。

`corepack pnpm check --stage unit` 执行工具测试、测试类型检查和单测覆盖率；
`corepack pnpm check --stage browser` 执行确定性浏览器 smoke。真实环境按登记配置执行
`corepack pnpm check --stage browser --real --fixture core --server dev`；恢复验收使用后端统一入口提供来源与资源绑定。

Element Plus 通过 `pnpm-workspace.yaml` 的 `patchedDependencies` 应用精确版本的 TreeSelect ARIA 补丁，补丁摘要进入锁文件；安装继续使用 `corepack pnpm install --frozen-lockfile`，不手改依赖目录。补丁仅在 TreeSelect 私有实例上下文中启用：弹层为唯一 tree 根，combobox 控制该根，内层容器与节点内容不再重复声明 listbox/option，选中、禁用与展开状态保留在 treeitem。原 DOM 焦点及方向键/选择处理不变；普通 Select、Option、Tree 和其他 Tooltip 不启用该分支。ESM、CJS和私有类型同步，未发布的 Vue/TS 源码不另造副本，已改模块不再引用过期上游 source map；本项目不消费的 CDN 预打包入口不在补丁范围。
