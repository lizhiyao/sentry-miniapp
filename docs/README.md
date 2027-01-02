# 文档索引

接入和日常使用以[文档站](https://sentry-miniapp.pages.dev/)为主；仓库文档补充开发、设计取舍和审查记录。常规接入面向 2.x 正式版，1.x 入口见[版本选择](https://sentry-miniapp.pages.dev/guide/migration-2.0#version-choice)。实验性微信页面回放从 2.1.0 提供，Taro／uni-app 自动构建插件从 2.2.0 提供；接入时核对实际安装版本。

## 按任务阅读

| 任务 | 入口 |
| --- | --- |
| 了解能力、安装并发出第一个事件 | [中文 README](../README.md) / [English README](README.en.md) |
| 接入原生小程序、Taro、uni-app 或小游戏 | [快速接入](https://sentry-miniapp.pages.dev/guide/getting-started)、[框架与示例](https://sentry-miniapp.pages.dev/guide/examples) |
| 配置 Source Map、隐私同意、性能或排查没有数据 | [用户文档站](https://sentry-miniapp.pages.dev/) |
| 体验微信页面回放或在 PC 查看本地录制 | [实验性接入与本地验证](https://sentry-miniapp.pages.dev/guide/page-replay) |
| 理解模块职责、生命周期、Core 接缝与设计原因 | [架构文档](../ARCHITECTURE.md) |
| 构建、调试、验证或发布 SDK | [开发指南](../DEVELOPMENT.md)、[贡献指南](../CONTRIBUTING.md) |
| 为智能代理配置项目规则和接入能力 | [AGENTS.md](../AGENTS.md)、[SDK skill](../.agents/skills/sentry-miniapp-sdk/SKILL.md) |
| 查阅对外文章和配图 | [文章存档](articles/README.md) |
| 私下报告安全漏洞 | [安全政策](../SECURITY.md) |

## 当前设计的补充说明

以下文档解释仍在使用的实现及其取舍，与架构文档一起维护：

- [微信页面回放设计](wechat-page-replay-design.md)：公开节点采样、隐私、独立入口、生命周期及后台验收边界。
- [微信页面回放验收步骤](wechat-page-replay-acceptance.md)：组件、真机、弱网、隐私与开销的复核方法及证据要求。
- [官方 SDK 实践对照](sdk-official-practices.md)：哪些能力复用 Core，哪些边界需要小程序适配。
- [查询参数运行时取舍](query-runtime-decision.md)：兼容层的选择、补丁范围和移除条件。

## 按版本保留的审查记录

以下内容是特定提交和版本的复现、验证与交付记录。记录中的“当前”“尚未发布”、测试数量和依赖审计结果均指对应阶段；它们不代表最新版本状态。查当前行为请回到架构或用户指南，查已发布版本请看 [GitHub Releases](https://github.com/lizhiyao/sentry-miniapp/releases)。

| 记录 | 范围 |
| --- | --- |
| [2.3.1 发布复核](reviews/release-2.3.1-review.md) | 生命周期、隐私与平台重试修复的发布来源、精确提交 fallback 和 npm／Release 产物一致性 |
| [快手小游戏适配复核](reviews/kuaishou-minigame-review.md) | ks／kwaigame、宿主识别、启动来源、原生生命周期、降级与实际包契约 |
| [回放框架自动接入复核](reviews/replay-framework-adapters-review.md) | Taro / uni-app 真实编译、增量文字、组件归属、隐私与本地播放 |
| [Core 11.13 升级复核](reviews/core-11.13-review.md) | 原函数标记兼容、首次日志／指标排空、最终 segment 名称、HTTP 属性规范与体积 |
| [Core 11.9 升级复核](reviews/core-11.9-review.md) | Metrics 限流与丢弃分类、Core 接缝、包体积和框架构建 |
| [Core 11.8 升级复核](reviews/core-11.8-review.md) | 事件与批次丢弃计数、stream span、链式错误、体积增量与兼容性 |
| [Core 11.6 升级复核](reviews/core-11.6-review.md) | 上游差异、重新初始化适配、实际包时间与关闭绑定回归、体积变化 |
| [2.0.0 发布后整体审查](reviews/postrelease-2.0.0-review.md) | 实际 npm 包、生命周期与隐私边界、宿主调用修复及接入文档复核 |
| [SDK 包体积审查](reviews/bundle-size-review.md) | 发布包归因、基础模块共享、ESM 压缩、消费端构建及体积预算 |
| [Core v11 收尾审查](reviews/core-v11-review.md) | 初次升级的职责、跨端降级、缓存、关闭和文档复核 |
| [发布后的专项复核](reviews/core-v11-postrelease-review.md) | 后续 beta 阶段的发现、修复与验证证据 |
| [SDK 深度审查](reviews/sdk-deep-review.md) | beta.6 后的架构、运行时和实际包检查 |
| [#471 发现处理](reviews/core-v11-issue-471-review.md) | issue 中各项发现的核实与组合复核 |
| [v1 → v2 迁移成本](reviews/core-v11-migration-cost-review.md) | 旧配置、公开 API 与迁移取舍 |
| [示例依赖审查](reviews/example-dependency-security.md) | 示例工具链的修补与当时的审计快照 |

目标设备上的前后台恢复、弱网、存储与隐私撤回问题请[提交缺陷反馈](https://github.com/lizhiyao/sentry-miniapp/issues/new/choose)，附实际 SDK／平台版本、复现步骤与证据。集中验收的历史记录保留在 [#457（已关闭）](https://github.com/lizhiyao/sentry-miniapp/issues/457)。

## 维护约定

- README 提供项目概览和最短接入；完整参数与操作步骤只在官网维护。
- 正式发布能力与源码实验能力分别说明；运行命令先交代工作目录、依赖准备和实际输出。
- 架构文档写当前职责和设计原因；版本修复经过与验证数字留在审查记录。
- 破坏性变化、旧配置改法和历史行为放在迁移页，不散落在所有能力页中。
- 示例 README 说明真实入口、构建命令、DSN 和产物路径；不要复制另一份配置参考。
- 修改标题时保留已使用的锚点；修改示例、参数或命令时对照源码与实际脚本。
- 已发布文章与审查记录保留原阶段信息，重新发布文章前再核对当前能力。
