# Sentry Miniapp SDK 开发指南

本文档介绍如何在开发过程中构建、测试和调试 `sentry-miniapp` SDK。

理解模块职责、数据流、生命周期约束和 Core 扩展取舍，请先阅读 [架构文档](ARCHITECTURE.md)。

## 🚀 快速开始

### 0. 环境要求

- **Node.js**：本仓库开发使用 20.x ≥ 20.19、22.x ≥ 22.13 或 ≥ 24。这是当前 Vite、Vitest、ESLint 与 Core 的共同要求；CI 使用 20.x、22.x、24.x。发布包的 `engines.node` 只声明 SDK 与 Core 的运行依赖范围，不能代替开发工具要求。
- **DOM 测试依赖**：jsdom 27 与配套类型定义保持同一 Node 基线。Dependabot 暂不自动升级它们的主版本；调整开发环境要求时，再统一评估 DOM 模拟器、类型定义与 CI 矩阵。
- **TypeScript**：编译器主版本需满足 ESLint 和声明生成工具的 peer 范围；Dependabot 自动更新限于兼容的次版本与补丁，主版本迁移单独评估整套工具链。
- **Vite**：SDK 构建使用根目录声明的版本；VitePress 的兼容 resolution 限于 `~6.4.5`，允许同一 minor 的修补版，实际版本由 `yarn.lock` 固定。uni-app 示例单独固定 Vite 补丁版本，并允许 Dependabot 提出补丁更新；版本变更须通过文档站与框架示例检查，不能用 SDK 构建成功代替。
- **Yarn 4**：项目通过 `package.json` 的 `packageManager` 字段固定 Yarn 版本，推荐用 [Corepack](https://nodejs.org/api/corepack.html) 自动对齐，无需全局手动安装：

  ```bash
  corepack enable   # 启用后，仓库内执行 yarn 会自动使用固定的 Yarn 4 版本
  ```

### 1. 安装依赖

```bash
yarn install
```

### 2. 开发与构建命令

| 命令 | 说明 |
|------|------|
| `yarn dev` | 监听主 SDK 源码并持续构建标准 ESM/CJS/UMD；不构建回放与 Node 工具入口 |
| `yarn build` | 构建主 SDK、可选回放、Node 工具与类型入口，检查同一 tarball 的安装和公开行为 |
| `yarn build:miniapp` | 构建微信示例的主 SDK 与可选回放 CommonJS 文件，并执行兼容性、体积与加载检查 |
| `yarn dev:miniapp` | 只持续构建微信示例主 SDK；修改录制器后重新执行 `yarn build:miniapp` |
| `yarn build:replay-example` | 构建并为回放示例生成标记，输出独立微信项目；默认发送到配置的 Sentry |
| `yarn build:replay-local` | 生成本地验证副本；SDK 遥测仅保留在内存，不请求 Sentry |
| `yarn replay:local` | 启动 PC 录制查看器，导入示例导出的 JSON；详见[回放验收](docs/wechat-page-replay-acceptance.md#无云端额度时的本地验证) |
| `yarn replay:benchmark` | 在 Node 下对已构建回放产物跑合成节点基准与脱敏校验（支持 `--acceptance-template` 生成验收模板，不替代真机测量） |
| `yarn doctor` | 运行项目接入诊断 CLI（检查依赖、入口初始化位置、废弃 1.x 配置，传入 `--dist`／`--wechat` 时联动 sourcemap doctor） |
| `yarn build:types` | 先构建运行时代码，再生成类型定义文件（d.ts） |
| `yarn test` | 运行单元测试（Vitest） |
| `yarn test:coverage` | 运行单元测试并检查覆盖率门槛 |
| `yarn test:shuffle` | 随机化用例顺序，排查测试状态污染与顺序依赖 |
| `yarn lint` | 运行 ESLint 检查 |
| `yarn format` | 使用 Prettier 格式化 `src/`、`scripts/` 和 `test/` 代码 |
| `yarn format:check` | 检查 `src/`、`scripts/` 和 `test/` 代码格式是否符合 Prettier 规范 |
| `yarn typecheck` | 严格检查源码、测试代码与脚本（`checkJs`）的 TypeScript 类型 |
| `yarn check:bundle-size` | 检查已构建主 SDK 与回放入口的原始 JS 字节预算，并报告 gzip 大小 |
| `yarn check:docs-links` | 校验全仓库 Markdown 相对路径、官网链接、自引用 GitHub 路径与标题锚点 |
| `yarn docs:dev` | 本地查看和编辑用户文档站 |
| `yarn docs:build` | 执行全仓库文档链接／锚点校验并构建文档站 |
| `yarn docs:preview` | 预览已经构建的文档站 |

---

## 🛠 开发与调试工作流

我们提供了一个完整的微信小程序示例项目（`examples/wxapp`），用于在真实环境中验证您的代码修改。

### 语法与标准库兼容

Vite 的 ES2015 target 负责语法降级，其中 async 的降级会生成 generator；Babel 的 generator 转换因此仍是必要步骤，`check:build-output` 拒绝产物中残留的 generator／yield 和外部 Babel runtime。语法降级不补齐运行时 API；`polyfills-bootstrap` 的 core-js 按需模块负责 Core 与 SDK 使用的标准方法，URLSearchParams 通过 core-js-pure 的公开入口安装以保留宿主 fetch／Request，宿主接口仍须特性检测或降级。新增 API 前同时检查内联 Core 的调用及实际 tarball，不能仅根据 Node 单测或构建成功判断兼容。

内联依赖的完整许可证保存在 `THIRD_PARTY_NOTICES.md`，构建同时把该内容放入每个独立 JS 的声明注释，覆盖 npm 安装和单文件下载两种分发。只列实际进入运行时的第三方代码，不列整个开发依赖树；新增内联依赖时核对所安装包的 LICENSE。core-js-pure 的版本补丁保存在 `.yarn/patches/`：pure 入口提供独立查询参数回退，跳过完整 URL 和 fetch／Request／Headers 的探测与包装，并复用同库 String.prototype.toWellFormed 规范化输入。升级时在未修补版本上复核[退出条件](docs/query-runtime-decision.md#补丁范围与维护规则)，上游修复后移除对应 patch，不机械续接。实际包消费检查同时覆盖冻结 Request 原型、只读的正常查询构造器及缺少 keys() 的部分实现。

### 构建体积与共享依赖

标准构建和小程序构建都会执行 JS 体积预算检查：主 SDK 与可选录制器分别约束，精确字节上限集中维护在[预算脚本](scripts/internal/check-bundle-size.mjs)，消费端探针上限见[tree-shaking 检查](scripts/internal/check-package-tree-shaking.mjs)。预算包含内联依赖和许可证注释，不包含 Source Map 或类型声明，实际门槛以[检查脚本](scripts/internal/check-bundle-size.mjs)为准。超限时先核对依赖重复、可选能力与构建输出；有必要的新增能力再在同一 PR 说明成本并调整预算。测量基线见[包体积审查](docs/reviews/bundle-size-review.md)，Core 11.9 的增量与取舍见[升级复核](docs/reviews/core-11.9-review.md)。

两种 core-js 模式共享基础模块的构建插件锁定在已审查版本。升级依赖时同时审查源码、间接依赖和可变模块状态，复核实际包在缺失／原生／只读宿主能力下的行为，再更新插件版本守卫；不能仅更新版本字符串通过检查。

`core-js` 与带 Yarn patch 的 `core-js-pure` 由维护者在同一 PR 成对升级，并复核补丁和共享模块的版本守卫。Dependabot 无法自动迁移本地补丁，因此不提出这两个包的常规版本更新；配置只过滤 `version-update` 类型，安全更新任务和漏洞告警继续启用。不要单独合并 `core-js` 的版本提升，以免两种模式失配。

### 示例产物

`examples/wxapp/lib/` 是本地生成目录，不进入版本控制。标准 `yarn build` 负责 npm 包产物；需要运行微信示例时，使用专用的小程序构建命令。回放自动标记另由 `build:replay-example`／`build:replay-local` 输出独立项目，不修改原始示例；修改 WXML 或录制器后须重新生成该副本。

### 调试步骤

1. **启动监听**：先运行 `yarn build:miniapp` 生成示例依赖，再运行 `yarn dev:miniapp` 监听主 SDK。
2. **修改源码**：在 `src/` 目录下修改 TypeScript 代码。保存后会自动重新生成 `examples/wxapp/lib/sentry-miniapp.js` 与 Source Map。
3. **微信开发者工具**：
   - 打开微信开发者工具，导入 `examples/wxapp` 目录。
   - 确认开发者工具已重新编译，观察修改后的行为；是否自动刷新取决于工具设置。
   - 开发版本默认开启了 **Source Map**，您可以在开发者工具的 Sources 面板中直接对 TS 源码打断点调试。
4. **Console 调试**：您也可以在源码中临时添加 `console.log('🐛 [DEBUG]', data)` 来快速验证。

---

## 📁 核心目录结构

```text
sentry-miniapp/
├── src/                          # 核心源码目录
│   ├── index.ts                  # SDK 主入口
│   ├── client.ts                 # Core Client 与宿主资源边界适配
│   ├── platform/                 # 宿主平台检测、系统信息与性能能力探测
│   ├── tracing/                  # 请求 span 创建与 trace header 注入
│   ├── integrations/             # 宿主异常、请求、页面、会话和性能采集
│   ├── replay/                   # 实验性微信布局录制器，独立子入口
│   └── transports/               # 宿主请求、同意门与离线存储适配
├── test/                         # 单元测试（Vitest，按 src/ 结构分目录）
│   ├── integrations/             # 集成插件单测与真实 Core 集成测试
│   ├── platform/                 # 跨端检测与平台契约测试
│   ├── replay/                   # 页面回放与构建筑桩测试
│   ├── transports/               # transport、同意门与离线缓存测试
│   └── support/                  # 真实 Core transport 与 envelope 测试辅助
├── examples/wxapp/               # 用于调试的微信小程序示例
│   ├── lib/                      # [自动生成] SDK 构建产物目录
│   ├── app.js                    # 小程序入口，SDK 初始化处
│   └── pages/                    # 概览、功能验证与回放页面
├── website/                      # 用户文档站
├── docs/                         # 设计补充、验收步骤与历史审查归档（reviews/）
├── scripts/                      # Source Map 工具与内部构建／验证工具
└── package.json
```

---

## 🧪 测试和质量保证

测试数量及覆盖率以当前 CI 结果为准，验证分为：

- **单元测试 (`yarn test`，Vitest)**：覆盖核心类、工具函数与集成插件（跨端兼容性、面包屑、去重、transport 等），用 mock 的平台全局对象跑通 init → 事件构建 → transport → `wx.request` 全链路。
- **真实 core 集成测试 (`test/**/*.realcore.test.ts`)**：不 mock `@sentry/core`，验证事件、span/v2、logs、metrics、session 与 client reports 的最终 envelope。自定义 transport 与 envelope 解析统一复用 `test/support/`。
- **发布包消费测试 (`yarn build`)**：把当前 npm tarball 解包到隔离目录，验证 CJS / ESM / UMD 与类型入口；七个平台还会分别在全局 `URL` 缺失和残缺时安装会复制请求参数的外层 wrapper，断言一次业务请求只能产生一次 Sentry envelope，防止 SDK 自请求递归。CJS／ESM 各在独立进程中运行公开行为场景，覆盖空会话的迟到操作、冻结／只读宿主、持久缓存重放、平台信号与可选能力 getter 降级、页面业务透明性、初始化中的 scope 变化，错误事件的 IP 推断开关、被忽略 HTTP 子 span 的传播，以及 async 栈帧的路径与 Debug ID；普通会话错误统计与 setup 后异步 span 保留有效绑定作为正向对照，避免通过关闭功能掩盖缺陷。场景清单与数量以 `scripts/internal/check-package-behavior.mjs` 为准。
- **类型检查 (`yarn typecheck`)**：源码使用 `tsconfig.json`，测试使用 `tsconfig.test.json`，构建与校验脚本使用 `tsconfig.scripts.json`（`checkJs`）；测试保留严格函数签名检查，仅放宽动态 fixture 的索引访问规则，`src/` 下通过 ESLint 禁止显式 `any`。

测试必须执行 `src/` 或仓库脚本中的生产逻辑；不要只调用测试文件里临时创建的 mock、示例重试函数或常量再断言自身行为。时间相关逻辑优先使用 Vitest fake timers，避免真实等待拖慢 CI。

`.github/workflows/framework-examples.yml` 在 SDK 源码、依赖、构建脚本、相关示例或 workflow 变化的 PR，以及每周定时和手动触发时，构建当前 SDK tarball，覆盖示例声明的发布版依赖后，先用 `scripts/internal/check-example-dependencies.mjs` 核对 override 声明的消费者实际解析版本，再执行 Taro／uni-app 的真实微信小程序构建和业务异常的原始源码内容、双向映射检查。已有安装锁可能保留旧依赖，因此不能用安装成功代替版本核对。无关改动不触发重型框架构建。

### Core 扩展边界与升级审查

当前职责边界、Core 接缝、保留原因和升级验证统一见[架构文档](ARCHITECTURE.md#7-core-的受控接缝与演进条件)。升级精确依赖前，先检查候选 Core 的签名、调用顺序、发送格式和离线行为，再运行对应真实 Core 与实际包回归，不能只依据类型检查通过。

同版本官方 SDK 的实现参考见[官方 SDK 实践](docs/sdk-official-practices.md)，查询参数兼容层的补丁退出条件见[依赖取舍](docs/query-runtime-decision.md)。按版本的审查、框架依赖记录和文章集中在[文档索引](docs/README.md)；目标设备问题请[提交缺陷反馈](https://github.com/lizhiyao/sentry-miniapp/issues/new/choose)，历史集中验收记录见 [#457（已关闭）](https://github.com/lizhiyao/sentry-miniapp/issues/457)。

在提交 Pull Request 前，请务必确保所有测试通过，且没有 Lint 错误：

```bash
yarn lint && yarn format:check && yarn typecheck && yarn test:coverage
```

---

## 文档维护

按[文档索引](docs/README.md)选择修改位置：用户操作放官网，README 保留概览与接入入口，实现原因放架构或设计补充，版本证据保留在审查记录。不要把临时验收流水复制进用户指南。

从实际源码、默认值与 `package.json` 核对示例；执行 `yarn docs:build`（包含 `yarn check:docs-links` 全仓库链接与锚点校验）并检查生成 HTML。中英文 README 同步修改并检查渲染。完整站点约定见 [website/README.md](website/README.md)。

## 发布流程 (Maintainers Only)

`master` 是唯一长期分支。发布分为准备版本、合并候选和推送 tag 三步；合并版本号不等于 npm 已发布。

1. 从最新 `master` 创建短分支，完成 lint、类型、测试与构建检查。
2. 在 release 分支生成候选提交。先将 `RELEASE_VERSION` 设为本次选定的完整版本；beta 使用明确的预发布号：

   ```bash
   yarn run release --release-as "$RELEASE_VERSION" --skip.tag \
     --releaseCommitMessageFormat 'chore(release): 准备 {{currentTag}} 发布候选'
   ```

   工具同步 `package.json` 与 `src/version.ts` 并创建提交；`--skip.tag` 将发布触发留到候选合并后。
3. 推送分支、创建 PR，核对版本常量和 CI。release PR 使用 **merge commit** 合并，保留候选提交身份，不使用 squash。
4. 确认发布版本与候选提交后，将 `RELEASE_COMMIT_SHA` 设为该完整 SHA，并替换 `vX.Y.Z`；创建 tag 前确认这个提交已经进入 `master` 历史：

   ```bash
   git tag vX.Y.Z "$RELEASE_COMMIT_SHA"
   git push origin vX.Y.Z
   ```

5. `v*` tag 触发 `.github/workflows/publish.yml`，验证并通过 npm OIDC 发布；预发布进入 `next`，正式版进入 `latest`。成功后创建 GitHub Release，附 UMD、Source Map、tarball 与来源摘要。
6. 核对 Actions 结果、npm 版本与 dist-tag、GitHub Release 资产。不要以 tag 推送成功或版本号已合并代替发布成功。

`yarn run release` 也支持直接生成本地 tag；使用这一路径时，仍须保留 release commit、先合并 PR，再推送 tag。已发布 tag 不移动或覆盖。

Release notes 由 GitHub 根据 tag 之间的 PR 生成。PR 标题与描述应准确说明最终改动，破坏性变化、迁移方式和兼容性限制须写清楚；不另维护一份 `CHANGELOG.md`。

### npm Trusted Publishing

发布工作流不使用长期 `NPM_TOKEN`。npm 包设置中的 Trusted Publisher 必须与仓库配置精确匹配：

- Provider：GitHub Actions
- Organization or user：`lizhiyao`
- Repository：`sentry-miniapp`
- Workflow filename：`publish.yml`
- Allowed actions：`npm publish`
- Environment：不设置

`.github/workflows/publish.yml` 使用 GitHub 托管 runner，并授予 `id-token: write`。npm CLI 会用 GitHub OIDC 身份换取仅对当前 workflow 有效的短期发布凭证，并自动生成 provenance；不要重新添加 `NODE_AUTH_TOKEN` 或发布权限 token。

首次 OIDC 发版验证成功后，应在 npm 的 Publishing access 中选择 **Require two-factor authentication and disallow tokens**，删除仓库中的 `NPM_TOKEN` Secret，并撤销 npm 账户里不再使用的发布 token。若发布报 `ENEEDAUTH`，优先检查 npm Trusted Publisher 的仓库名、workflow 文件名和可执行 action 是否完全一致。

### CI/CD 超时、诊断与发布包一致性

CI 与 CD 作业上限为 25 分钟，测试进程上限为 8 分钟、最多 2 个 worker。
`scripts/internal/run-diagnosed.mjs` 持续保存测试输出，每 15 秒记录进程树、CPU/RSS、Linux 内存和 cgroup OOM 计数；超时先采样，再向进程组发送 TERM，2 秒后强制 KILL，并以 124 退出。
产物包含 `output.log`、`resources.log`、`result.json` 和正常生成的 JUnit 报告。卡死时 JUnit 可能不完整，以持续日志和退出记录为准。
CD 在测试之后立即上传一次诊断，结束时再次保存发布证据；CI 诊断保留 14 天，CD 保留 30 天。runner 丢失或平台强制取消仍可能中断上传，不能将 `always()` 当作上传成功保证。

发布先解析 tag 对应的完整提交 SHA，并核对包名、tag、package.json、SDK_VERSION 与干净的已跟踪工作区；自动验证该提交已进入本仓库 master 历史。尚未合并的分支提交直接失败，不进入 fallback。允许 tag 指向已合并 release PR 的候选父提交，不要求它恰好是 master tip。

证据按两个组独立查询，均只接受本仓库、指定 workflow、**master push、精确发布 SHA**、completed/success，以及同一 run attempt 中完整成功的必需 job：

| 组 | 必需检查 | 缺少合格证据时 |
| --- | --- | --- |
| 核心 CI | Node 24 的 lint、格式、源码／测试类型、构建、文档、小程序 bundle、工作区与覆盖率；Node 20／22 的构建和随机顺序单测 | 两个独立 job 补 Node 20／22；发布 job 补 Node 24 的质量检查，无条件发布构建与 tarball 消费验收承担其 build 部分 |
| 框架 | Taro 与 uni-app 的真实监控／local replay 构建、依赖解析核对、自动标记和业务 Source Map 检查 | 调用同一个 Framework Examples 工作流，并固定 checkout 为发布 SHA，构建并安装该提交的 SDK 包 |

`scripts/internal/release-checks.mjs` 是核心 CI 与 fallback 共用的执行配方；`quality-fallback` 仅省去后续必定执行的发布构建。覆盖率单测已承担完整测试，不重复执行同配置普通单测。框架工作流在 master push 上运行完整矩阵；PR 可保留路径过滤，手动／定时运行不作为发布复用证据。

不使用 PR head／临时合并 SHA、不同祖先／后续提交或最近一次绿灯代替。证据查询失败、超时、运行未完成、必需作业缺失或不成功，都让对应组走完整 fallback；核心 CI 可复用也不能跳过缺失的框架组。两个 fallback 必须按需成功，失败／取消／意外跳过会阻断发布。`release-plan-<attempt>` 和发布 artifact 保存逐组 reused、run ID／attempt／URL 或回退原因，兼容性 fallback 另存诊断。

所有后续 job 固定 checkout 同一发布 SHA。候选父提交通常没有对应的 master push CI，此时正常完整回退；不要为了复用 CI 移动已发布 tag。发布前再次校验提交／tag／版本及工作区。

发布阶段执行 `yarn build:release` 一次，然后 `npm pack --ignore-scripts` 生成 tarball。
验收脚本接收该 tarball，在系统临时目录用 npm 安装真实生产依赖（禁用安装脚本），检查 CJS、ESM、UMD、类型入口、七平台降级和上述公开行为场景。`check-package-behavior.mjs` 只加载安装包声明的公共入口，不导入源码或 Core 私有文件；CD 保存两种入口的逐场景 JSON 证据。PR CI 也通过 `yarn build` 执行当前 tarball 的消费检查。
CD 核对 tag、package.json、SDK_VERSION、tarball 元数据，保存提交 SHA、CI 证据、SHA-256/SHA-512 摘要和安装锁文件，并只发布验收过的 tarball，显式禁用发布生命周期脚本以避免再次构建。
同版本已经存在时仅在 registry integrity 与本次 tarball 一致时跳过发布；网络或鉴权失败不会被当成“版本不存在”。
发布成功后 GitHub Release 额外附带 tarball 和来源清单；完整诊断、CI 证据与安装记录在 Actions artifact 中。

### 消费端按需打包检查

实际安装包检查还会把基础接入与显式启用 Performance API 的 ESM 项目重新打包：基础项目不能保留未引用的 Performance API／HTTP 上下文集成，性能项目必须仍能安装和清理 observer。两者都运行异常发送与 flush 检查，并按[消费探针脚本](scripts/internal/check-package-tree-shaking.mjs)中的原始 JS 门槛约束。探针含测试驱动代码，其数字不能直接当作任意框架项目的 SDK 增量；发布文件预算与消费端预算保护不同的打包边界。
