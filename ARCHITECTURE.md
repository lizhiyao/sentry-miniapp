# Sentry Miniapp SDK 架构

本文面向 SDK 维护者和贡献者，说明当前 2.x 源码的职责边界、关键数据流和设计取舍。阅读后，应能判断一项能力应放在哪一层、哪些行为必须保留，以及改动需要哪些验证。回放是需要显式启用的实验性能力；判断可用入口时以 Release 和实际安装包为准。

当前实现复用 `@sentry/core` v11；精确依赖版本以 [package.json](package.json) 为准。接入方式见[用户文档](https://sentry-miniapp.pages.dev/)，开发、调试和发版操作见 [DEVELOPMENT.md](DEVELOPMENT.md)。设计补充与历史验收证据由[文档索引](docs/README.md)统一导航。

## 1. 设计目标与支持边界

小程序宿主提供平台请求、存储和生命周期 API。传统微信渲染层使用 WebView，但逻辑层 SDK 无法直接访问其 DOM，也没有可依赖的浏览器 `fetch` 或 `XMLHttpRequest`。部分宿主的 `window` 只是全局别名，不能作为浏览器能力判断。SDK 因而复用 Core 的遥测模型与处理管道，在宿主相关入口适配微信、支付宝、字节跳动、钉钉、QQ、百度和快手。

设计遵循四项约束：

1. **遥测算法继续由 Core 负责。** 事件准备、scope、采样、trace context、Session 状态和批处理不能各维护一套小程序实现。
2. **遥测观测尽量不改变业务语义。** 包装宿主函数须保留 receiver、返回值、回调参数和原异常；观测准备失败时降级，不能重试已经执行并抛错的业务请求。
3. **资源、权限和数据具有明确归属。** 一个活动的 `init()` runtime 管理自动采集与存储重放；退休的 SDK 自动观测回调不能向新 client 投递旧数据。
4. **能力缺失时明确降级。** 可选能力不能成为初始化前提；无法注册监听、不可读 getter、只读对象和缺少存储都有各自回退。

正式支持一个当前 runtime 和 Core 的默认异步上下文策略。并行任务跨 `await` 的父 span 隔离不作保证；自定义 async context strategy、多个长期并行自动 client、任意临时 scope 内重新初始化不在支持范围。直接构造 `MiniappClient` 是自管 transport 的低层入口，不获得 `init()` 的自动 runtime 权限。

### 上报模型与后台基线

SDK 只支持 Core 的 span streaming 管道，使采样、生命周期排空和缓存重放围绕同一遥测模型工作，避免维护两套性能协议及其转换规则。Core 自身仍有 static transaction 入口；选择单一管道是本 SDK 的职责范围。

[Core 在 segment 结束或首次排空时固定动态采样上下文](https://github.com/getsentry/sentry-javascript/pull/26653)，以先发生的时点为准。后续 span 批次沿用首次发出的 envelope `trace`；根 span 自身仍可在结束前更新名称。该契约由[实际 envelope 回归](test/integrations/performance.realcore.test.ts)验证。

Core v11 的[官方自建后台支持基线](https://github.com/getsentry/sentry-javascript/blob/11.4.0/MIGRATION.md#upgrading-from-10x-to-11x)为 Sentry 26.4.2 及以上。部署兼容性须分别验证错误、span、Logs、Metrics 和 Session 的实际接收与展示；单次异常接收成功或关闭 tracing 不能证明完整兼容。用户的版本选择与归档入口集中在[迁移指南](https://sentry-miniapp.pages.dev/guide/migration-2.0#version-choice)。

增加另一种协议模式，须有明确的后台版本、所需能力和可复现需求，并评估生命周期排空、缓存跨模式重放与维护成本。优先复用 Core 现有能力，保持序列化和遥测管道只有一个实现来源。

## 2. 分层与模块职责

```mermaid
flowchart TD
    Business[业务代码] --> API[公共 API]
    Host[小程序宿主事件和请求] --> Producers[平台集成与共享观测]
    API --> Client[MiniappClient 适配]
    Producers --> Client
    Client --> Core[Core scope / 事件管道 / 采样 / 批处理]
    Core --> Transport[client transport]
    Transport --> Gate[同意与生命周期门禁]
    Gate --> Offline[按配置启用 Core offline 与 typed store]
    Gate --> Request[默认宿主请求或自定义 transport]
    Offline --> Request
    Request --> Sentry[Sentry 后台]
```

图中 transport 是 client 构造时装配的对象组合，并非所有配置都经过离线存储。正文观测的脱敏发生在网络／页面集成处；日志、span 和错误拥有各自的 Core 处理路径，共用发送边界。

| 职责                | Core                                                                               | sentry-miniapp                                                         |
| ------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| 公共 scope 与 trace | Scope、trace context、采样与 DSC                                                   | 重导出公共 API，提供宿主入口和操作归属                                 |
| 错误事件            | 准备、processors、normalization、beforeSend、错误采样、envelope                    | 小程序异常输入／栈解析、自动环境维度、采集时 Session 引用              |
| 性能、Logs、Metrics | stream span、日志和指标的处理与批量发送                                            | 请求／宿主性能观测及小程序维度                                         |
| Session             | 创建、更新错误状态、终态及 envelope                                                | App／原生前后台入口、会话归属和生命周期收尾                            |
| 传输                | `createTransport` 的序列化、限流和 buffer；`makeOfflineTransport` 的入库／重试管道 | 宿主请求执行、并发／超时／取消、同意与终态检查、Storage 适配           |
| Client reports      | 公开 drop recorder 调用与 `createClientReportEnvelope` 格式                        | 通过公开 recorder 累计自有批次，按宿主 flush／同意状态排放             |
| Source Map          | 事件 Debug ID 处理与标准 JS 事件模型                                               | 虚拟栈路径归一化、宿主 Debug ID carrier 桥接；后台符号化由 Sentry 完成 |

维护时可从这些入口沿调用链阅读，不需要先逐个阅读所有集成：

| 模块                 | 入口与作用                                                                                                                                  |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 公共契约与初始化     | [index.ts](src/index.ts)、[sdk.ts](src/sdk.ts)、[types.ts](src/types.ts)：Core API 重导出、factories、选项和 runtime 装配                   |
| 启动兼容             | [polyfills-bootstrap.ts](src/polyfills-bootstrap.ts)：先于其它 SDK 静态依赖安装标准能力                                                     |
| 宿主能力             | [crossPlatform.ts](src/crossPlatform.ts)、[platform/](src/platform/)：真实平台探测、系统信息与性能管理器、小游戏识别                        |
| Client 与生命周期    | [client.ts](src/client.ts)、[lifecycle.ts](src/lifecycle.ts)：Core client 扩展、采集／发送／存储门禁、关闭资源                              |
| 操作和会话归属       | [owner.ts](src/owner.ts)、[sessionCapture.ts](src/sessionCapture.ts)：延迟操作 owner 与捕获时 Session 关联                                  |
| 环境维度             | [clientState.ts](src/clientState.ts)、[spanDimensions.ts](src/spanDimensions.ts)：client 自有环境状态，经 Core hook／processor 填充         |
| 共享观测             | [instrumentation.ts](src/instrumentation.ts)、[nativeEvents.ts](src/nativeEvents.ts)、[appLifecycle.ts](src/appLifecycle.ts)：全局函数包装、原生共享监听和前后台协调 |
| 采集集成与请求追踪   | [integrations/](src/integrations/)、[tracing/](src/tracing/)：宿主异常、请求、页面、Session、网络状态、可选性能 producers 与 HTTP span／trace 传播 |
| 可选页面回放         | [replay/](src/replay/)：微信布局采样、隐私投影与分段；[Node 工具](scripts/replay-instrument.mjs)负责生成标记，不进入手机运行代码 |
| 数据处理与 Core 接缝 | [dataCollection.ts](src/dataCollection.ts)、[coreCompat.ts](src/coreCompat.ts)：自动采集字段过滤、正文策略和公共编码回退                    |
| 发送与离线存储       | [transports/](src/transports/)：宿主请求、托管 transport 装配、同意门、Core offline 适配、typed records 和 envelope codec                   |
| 映射与诊断           | [stacktrace.ts](src/stacktrace.ts)、[debugIds.ts](src/debugIds.ts)、[diagnostics.ts](src/diagnostics.ts)：栈输入、Debug ID 桥接及可解释诊断 |

## 3. 初始化与集成装配

### 运行时能力准备

公共入口先加载 `polyfills-bootstrap`，先于 Core 和其它 SDK 模块补齐所需的运行时能力。构建目标 ES2015 只约束语法，不能保证宿主具备更新的标准方法：入口按需内联 `core-js` 的 globalThis、Array.prototype.includes、Object.entries／values／fromEntries、Promise.allSettled、String.prototype.isWellFormed／toWellFormed 模块，覆盖 Core 实际调用的接缝，不引入完整 Promise polyfill 或替换宿主 Promise 构造器。URLSearchParams 使用同版本 `core-js-pure` 的公开入口作为独立回退；`coreCompat` 只检查 envelope 鉴权地址所需的 record 编码，查询名称解码由 Core 负责，保留满足 SDK 需求的宿主构造器。安装回退保持已有数据属性的约束；不可配置但可写的数据属性也可安装。固定版本的小范围 Yarn patch 在 pure 模式跳过完整 URL 与 fetch／Request／Headers 的探测和包装，并在查询参数输入处复用同库 ToString 与 String.prototype.toWellFormed 完成 USVString 转换。解析、编码和迭代算法仍由依赖维护，不补完整 URL；候选比较、补丁范围和退出条件见[查询参数依赖取舍](docs/query-runtime-decision.md)。标准方法的迭代、Symbol 键、getter 和 thenable 语义由依赖维护，不另写字符串修复、表单编码和全局发现算法；全局模块也使用 core-js 的共享注册与函数源码标记机制。能力按进程安装，不随 client 关闭卸载；这不是对任意 ES5 引擎的支持承诺，Promise、Symbol、Map／Set、WeakMap／WeakSet、typed arrays 等基础能力仍由宿主提供。

自身的 flush 清理通过成功／失败两条 then 分支完成，不依赖 Promise.finally。core-js 不提供 TextEncoder，SDK 的字节预算也需要无需分配编码结果的长度计算，因此 `coreCompat` 保留共用 UTF-8 标量转换；精确 ArrayBuffer 复制属于宿主请求适配。TextEncoder 经过构造及 UTF-8 标量编码检查；缺失、空壳或编码失败时，通过 Core 公开 singleton 注册现有 UTF-8 回退，保留已有编码 singleton，不改写宿主 TextEncoder。构建语法转换、标准库补齐和宿主 API 检测分别解决不同层面的兼容性，不能相互替代。

构建通过 `scripts/internal/share-corejs-helpers.mjs` 共享固定版本两种 core-js 模式中源码及完整依赖闭包一致的基础模块。全局安装、pure 的 path／export、模式标记和可变注册表保持独立；构建不复制标准算法，也不把整个 pure 包替换为全局包。依赖升级前必须复核共享边界，版本守卫会阻止未经复核的构建。ESM 产物压缩格式空白并保留 PURE 注释供消费端 tree-shaking；独立 JS 的原始字节预算由 `check:bundle-size` 在标准与小程序构建中检查，测量方法和证据见[包体积审查](docs/reviews/bundle-size-review.md)。

### runtime 构造与替换

`init()` 的主要顺序是：

1. 检查遥测同步临界区和默认持久 scope；临时 `withScope`／`withActiveSpan`、尚未完成的异步 span 上下文返回 `undefined`，并保留原 client。同步采集 hook 重入同样拒绝初始化。
2. 校验只支持 `traceLifecycle: 'stream'`，并拒绝非 `undefined` 的 `sendDefaultPii`／`enableLogs` 配置，避免 Core 静默忽略后扩大采集。判断宿主环境后，装配全新的默认集成实例、用户集成、平台标签、stack parser 和 transport 配置；再校验实际配置快照和根 scope 身份。配置回调或 getter 改写成不支持的选项，或留下临时上下文时拒绝，尚不应用 `initialScope` 或退休旧 client。低层构造器在创建 client 资源前执行同一选项校验；采集策略必须通过当前 `dataCollection` 明确表达，配置迁移见[迁移指南](website/guide/migration-2.0.md)。
3. 若旧绑定是 `MiniappClient`，开始其有界退休；再通过 Core 的公开 `initAndBind` 应用 `initialScope`、构造和绑定新 client。局部构造器在 `super` 前后检查同一根 scope：`initialScope` 改变上下文时不构造，transport 构造改变上下文时立即 dispose 尚未绑定的新 client。该守卫不复制 Core 的 scope 栈或装配算法。
4. Core 执行集成安装；client 自有环境、lifetime、consent 和 transport 控制闭包已经就绪。自动 runtime 的活动身份只授予 `init()` 构造的 client。

Core 会捕获 transport 工厂抛出的异常。小程序 client 在构造期间保留工厂异常，并在绑定 scope 和激活缓存重放之前重新抛出。缺少 DSN 时仍可构造本地 client。回归覆盖失败后的绑定、缓存归属及下一次初始化，见 [client-lifecycle](test/client-lifecycle.realcore.test.ts)。

旧 runtime 退休后，新构造失败或构造阶段的 scope 拒绝不会复活旧 runtime。Core 绑定完成后，集成 `setup` 可以启动自身的异步 span；它完成后返回的根仍绑定新 client。根初始化可正常替换 client，但业务入口应尽早、通常在 `App()` 注册前初始化；晚初始化不能补回已发生的宿主注册和启动异常。

`sdk()` 与 `appName()` 共享 `resolvePlatform()` 的同一份探测结果，宿主对象和名称一起缓存。未命中、全局 getter 暂时不可读、unknown 或降级 SDK 都不固定失败结果。无宿主时 `init()` 返回 undefined，后续显式调用或重新 `init()` 可在宿主就绪后重试，不启动轮询，也不自动创建 runtime。系统信息不缓存降级 SDK 的空对象；无宿主或小游戏入口不可读时返回的非小游戏结果也不缓存，成功判定为普通小程序的 false 仍缓存。成功的宿主与派生结果不因重复 init 或全局对象替换而全量重置，避免改变已有请求、存储与订阅的归属；这不扩展为进程内动态切换宿主。Core 不负责小程序全局对象发现，该行为由 crossPlatform 适配，回归见 [crossPlatform](test/platform/crossPlatform.test.ts)、[platform-contracts](test/platform/platform-contracts.realcore.test.ts)、[minigame-detect](test/platform/minigame-detect.test.ts) 和 [kuaishou-minigame](test/integrations/kuaishou-minigame.realcore.test.ts)。

### 集成实例与默认组合

集成的公共形式是 factory，返回类型只承诺 Core `Integration`，内部清理方法不作为公共 API。集成名称直接保存在实例上，不通过 class 静态赋值初始化，避免模块求值副作用让消费端保留未使用的可选集成。每次默认装配产生独立实例；Core 的 `setupOnce()` 只负责进程级安装，`setup(client)` 与 `client.registerCleanup()` 管理实例订阅。当前 Page、Console、Network 的 `setupOnce` 有实际包装消费者，不能按方法名称判断为空代码。

Core 的 `defineIntegration` 会将工厂入参写入返回实例的 `_options`，供可选的配置报告读取。小程序集成单独保存运行配置，使上层工厂组合后仍能使用默认处理器和自定义脱敏规则，见[页面面包屑回归](test/integrations/page-data-collection.realcore.test.ts)。

默认装配显式包含 `spanStreamingIntegration()`：自定义 `Client` 不会自动获得其它官方宿主 SDK 的集成组合。移除它后，业务 span 和请求 span 都不会经默认 stream 管道发送。性能 Observer 和 FPS 属于可选宿主能力，不能成为基础 HTTP tracing 的前提。

初始化边界由 [init-scope.realcore.test.ts](test/init-scope.realcore.test.ts)、[reinit.realcore.test.ts](test/reinit.realcore.test.ts)和[public-api.test.ts](test/public-api.test.ts)约束。

## 4. 事件处理与上下文归属

### 错误事件路径

宿主 `onError` 使用 Core 公开 `isError` 识别跨上下文异常，并把原对象交给 Core，保留身份、cause 和业务 stack。非 Error 的宿主报告只按字符串／结构化字段适配：message、stack、name 和 constructor 各自单次读取，字段不可读时保留其它可用信息；没有宿主来源栈时不保留适配器新建 Error 的本地 stack。拒绝回调中的 Promise 对象只作为可选 hint，读取失败不阻断可用 reason。该降级属于宿主输入边界，不扩展成另一套未知对象事件构建器。

宿主未处理 Promise 拒绝的原始值没有业务来源栈；GlobalHandlers 采用 Browser 的最小 `UnhandledRejection` 事件表达，显式 String 转换兼容 Symbol，保留 hint 原因并标记 synthetic，不构造监听器 Error。真实 Error 和结构化原因仍交给 Core 事件构建；两条入口都使用 Core 的 scope、processors、beforeSend、Session 更新和发送管道。

公共捕获 API 仍通过 Core 路由到 client。`MiniappClient` 先检查采集终态，并准备采集时的 scope／Session 引用，随后调用 `super.capture*`。

Core 先按 `sampleRate` 决定是否发送错误。命中采样时，事件经 `preprocessEvent`、scope 合并、processors、normalization、`postprocessEvent` 和 `beforeSend` 后，Core 更新 Session 并发送 envelope。未命中采样时，只有错误仍可能影响 Session，Core 才运行过滤流程并在通过后更新会话。被过滤的错误不计入 Session。

宿主 Debug ID 同步挂在公开 `preprocessEvent` 上。默认环境 processor 只填缺失维度，保留用户字段和显式 `null`。自动环境信息属于 client，不写共享 isolation scope，以免初始化、路由或关闭串改其它业务上下文。

每次 SDK 捕获都克隆 current scope。client 通过 WeakMap 将这份 scope 关联到采集时的 Session，`null` 明确表示当时没有会话。Core 在过滤后将原捕获 scope 交给 `_updateSessions`，即使异步 `beforeSend` 替换或复用事件对象也能确定归属。绕过 SDK 捕获入口时沿用 Core 的 current／isolation 查找。原 isolation scope 仍接收 `lastEventId()` 等副作用。

SDK 的操作快照通过 Core 公开的 scope processing metadata 保存明确的会话选择，包括空引用；嵌套 `withScope()` 的克隆仍保留该选择。普通业务 scope 未携带 SDK 归属时继续使用 Core 的 current／isolation 查找次序。长期 producer 和 Performance mark 显式更新当前策略，不能继承外层旧操作的捕获意图；内部 metadata 不进入最终 envelope。

Session 的错误状态沿用 Core 的首次 errored／unhandled 语义，`errors` 不是 SDK 每条异常累加的计数器。已经结束的会话不会被迟到的错误重新打开，旧终态不重发，也不把该错误补计到新会话；错误事件自身仍按配置处理。

自动 Session 的创建也有同步操作归属：先占用一次创建身份，再委托 Core 合并用户数据并调用 `makeSession`，提交到 isolation scope 前复查活动 client 和该身份。提交会触发 scope 监听器，因此初次捕获前还需确认仍拥有该会话，避免再次发送监听器已收尾的终态。重复 show 不重入创建；hide、finalizer 和 cleanup 取消未提交的操作，hide 后的新 show 可以开始另一份有效会话。用户字段 getter 与 Core hook 均可能执行应用代码，故创建处使用现有同步遥测临界区拒绝 `init()` 重入；dispose 仍立即生效。读取失败通过 finally 释放创建身份，后续 show 可恢复，不复制 Core 的 Session 状态算法。

Client 对同一个 Session 对象的同步捕获重入保留短暂操作上下文。`beforeSendSession` 返回后 Core 才序列化，回调内的结束状态直接合入当前发送；`beforeEnvelope`／transport 的同步回调发生在 payload 已生成之后，这时的重入先登记待捕获，等 Core 完成本次 `captureSession` 并更新 `init` 后，再委托 Core 捕获后续状态。每次顶层调用最多追加一次捕获，追加期间的同对象重入不再排队；之后独立调用仍可捕获新状态。这样同一会话的起始、终态保持顺序，终态不会因嵌套发送重复上报；另一份 Session 仍可独立捕获。该上下文不持有异步锁，在 finally 中释放，关闭或预算耗尽后不追加发送。Core 仍负责状态更新、序列化和 envelope，不读取私有 buffer，也不复制协议或 Session 算法。

### 延迟操作与长期 producer

`OwnerToken` 固定安装／操作时的 client 与 scope 数据，并在执行时检查当前绑定、活动 runtime 和启用状态。正常回调在短暂的 Core scope 内完成遥测工作；不持有跨 `await` 的 SDK 全局锁。

| 场景                                     | Session 选择                                         | 目的                                     |
| ---------------------------------------- | ---------------------------------------------------- | ---------------------------------------- |
| 一次错误捕获及异步 processor／beforeSend | 捕获时的 Session 引用，包括明确为空                  | 防止处理完成后记到后来的会话             |
| 已调度 timer／rAF 任务、已发起业务请求   | 操作开始时快照                                       | 迟到的旧操作不抢占新会话                 |
| 长期 Minigame／FPS／Performance 观测     | 每次执行克隆 owner scope，使用当前 isolation Session | 同一 client 的长期观测跟随当前前台会话  |
| 自动设备、宿主与应用维度                 | client 自有快照／状态，经 Core 扩展点填充            | 不污染共享 scope，不改变业务显式维度     |

Performance 的 mark 分支还保留实际 delivery scope 的 active span 和业务数据，仅替换 Session，不修改原 scope。原样导出的手动 Session API 操作 Core current／isolation scope，并非 per-client 会话 facade；自动集成只清除它仍持有的同一引用。需要完整手动控制会话时应关闭自动 Session，不能据此假定手动与自动会话完全隔离。

关闭会释放 owner 引用；具体 request／timer／rAF 操作的迟到 SDK 观测回调通过活动门禁失效。原业务 timer／request 回调仍可运行，其中显式调用顶层捕获 API，或随后发生独立宿主错误时，仍可按当前 client 捕获。该机制解决 SDK 自己的自动观测归属，不取消业务回调，也不实现通用异步上下文隔离。

请求门禁闭包持有的 client／lifetime 同样随 owner 释放清空；业务宿主可以长期保留未完成请求的回调，单独清空 OwnerToken 内部引用仍不足以解除这些闭包的强引用。

可选 Performance observer 注册失败时立即释放该 controller 的 owner，再尝试 `disconnect()`；即使宿主部分注册或解除抛错，迟到条目也不能继续读取或发送。此故障不关闭整个 client，告警输出故障也不能升级为初始化失败。宿主 `getPerformance` 只读取一次并保留 receiver，避免 getter 返回值变化影响调用。FPS 的非法分档阈值同样须在告警输出失败时回退为单档，而不影响初始化。

对应回归见 [client-capture](test/client-capture.realcore.test.ts)、[producer-session](test/producer-session.realcore.test.ts)、[performance-owner](test/integrations/performance-owner.realcore.test.ts)和[span-dimensions](test/span-dimensions.realcore.test.ts)。

## 可选微信页面回放

传统微信小程序的渲染层使用 WebView，逻辑层 SDK 无法直接访问它的 DOM。可选 `sentry-miniapp/replay` 因而通过公开 SelectorQuery 对选定页面的生成标记或低层手动标记采样，生成 rrweb 的标准布局快照与点击事件；它不包装业务 setData，不复制页面 data，也不声称覆盖未标记区域或原生组件绘制。其它宿主、小游戏和 Skyline 跳过。

录制器复用 `MiniappClient.registerAutomaticProducer()` 的共享生命周期、同意更新和停止门；查询完成时复核页面与录制身份，取消后的宿主回调释放 owner 引用。每段容量和时长有界，发送复用 Core envelope 与现有 transport。主入口不导入录制器，播放器只用于开发验证或后台播放；可选 ESM/CJS 产物引用相同格式的主入口，保持 Client 与 Core scope 身份一致。

回放仍按普通 integration factory 安装；独立子入口保护预打包 CJS/UMD 的按需成本，不另发 npm 包或引入第二套初始化。构建对照与官方 SDK 的分发差异见[回放设计](docs/wechat-page-replay-design.md#为什么按普通-integration-安装却保留独立入口)。

Node-only 构建入口 `sentry-miniapp/replay-tools` 生成 WXML 类型、文字和组件关系标记：原生项目输出独立副本，框架项目通过构建插件处理本轮资产，不在产物阶段改写业务 JS/map。运行时按组件作用域、查询前序和 mark 重建父子关系，继承隐私控制并裁剪滚动区域；构造参数观察共用 instrumentation，不重试业务函数。自动会话与错误采样围绕有界缓冲工作，未触发的缓冲不发送。Node 解析依赖不进入主 SDK 或小程序录制器。

构建工具消费已完成微信 npm 构建的项目：静态组件先解析本地文件／目录入口，再逐级查找 `miniprogram_npm`。只遍历实际使用的依赖，保留全局与局部声明的路径来源及模板引用环境；构建解析成功不作为组件库、框架或目标设备回放已验收的证据。

uni-app Vue 3 / Vite 在每轮 `writeBundle` 后处理最终 WXML；Taro 4 / webpack5 在公开 `processAssets` 阶段处理共享模板，以静态 mark 键和实例 sid 保持重复节点归属。两个插件缓存本轮干净输入，增量构建不重复标记，也会恢复不再依赖的模板。未知纯模板、外部插件／动态库和动态路径仍明确报错；不能静默跳过依赖或增加包装节点。

Taro 插件通过 Webpack EntryPlugin 注入复用业务项目 Taro runtime 的观测器，并启用其 MutationObserver。它只同步直接文字节点（最多 256 字符）和三个隐私开关到框架渲染属性，不读页面 data、输入值或整棵节点的 textContent。每批最多处理 2000 个不同节点，重复目标合并；无法处理时保留安全缺省。这样能跟随 Taro 对文字 `v` 的细粒度更新，避免仅依赖整个子节点数组的 WXS 结果停留在初始值。原生和 uni-app 项目不安装此观测器；主 SDK、通用 Replay 产物的字节预算不变，选择 Taro 插件的应用承担相应的渲染观测与模板成本。实现接缝及证据见[框架复核记录](docs/reviews/replay-framework-adapters-review.md)。

后台证据目前限于 Sentry SaaS，自建 Replay 尚未验收；Core 版本基线与 Replay 接收／处理／播放能力分别验证。

结构 `block` 内的普通／条件文字合并到现有渲染容器的文字标记，不插入包装节点，不复制渲染子节点的文字以越过隐私边界。每个来源文件按需生成独立 WXS 字符串常量模块，引用页补齐 import/include 闭包的模块；绑定保留 WXML 原运算符，文字转换由宿主插值负责，字符串常量避开属性引号与 XML 实体差异。自动文字拒绝重复调用业务函数及无法保证等价的特殊文字；结构循环的裸文字、结构标签的隐私控制须提供实际渲染边界。模块只包含生成的常量，不访问页面 data；构建结果仍须计入 WXML/WXS 的实际包增量。

组件调用处的自动裸文字属于默认插槽，而非组件宿主盒子。工具只为唯一默认插槽的现有直接渲染容器生成位置标记；组件作用域携带已经遮蔽的文字，在实际容器再次应用 mask／block 后消费一次。容器缺失时不回落到宿主，避免错误层叠及越过组件内部隐私。混排、多默认插槽、循环／条件 slot 和不可查询边界在生成项目之前明确拒绝；手动组件文字保持显式盒子语义。生成项目与录制器使用同次构建，不添加 WXML 包装节点。

显式插槽节点保留声明作用域的 mark 校验，但投影父节点采用实际渲染容器，继承其 mask／block、裁剪和布局。工具记录静态默认／具名槽位及组件间转发，运行时以宿主实例和槽位建立有界关联；转发只指向后续组件实例，解析步数不超过原始查询节点数。缺少容器或元数据无效时保留屏蔽占位，不回落到宿主采集文字。动态或空具名名称明确拒绝；WXML 解析与槽名编码仅在 Node 工具执行，录制器只处理生成的字符串关系。

原生 scroll-view 的视口裁剪发生在宿主内部，公开的外层 computedStyle 可能仍为 visible；投影因此按节点类型保留视口边界，并将该边界用于后代可见范围与点击判断。所有带文字的容器按扣除 padding／border 后的内容高度判断单行，避免播放器字体度量差异令 view／button 标签额外换行；多行及显式换行保持原有语义。此处理不加载业务字体，不承诺像素级还原。

投影区分当前盒子不可见与整棵树隐藏：零面积组件宿主允许可见后代，display:none／透明祖先停止投影；显式屏蔽宿主只按后代几何形成有界占位，不读取后代文字。点击检测先排除所有命中屏蔽区域的坐标，即使上方还有普通节点覆盖。剩余点击按逆序查找最上层命中节点。

普通节点文字在遮蔽与序列化前截取到 256 个 UTF-16 码元，形成独立于总分段预算的节点边界；提高 maxSegmentBytes 不扩大单节点文字范围。字节预算仍按实际 UTF-8 计算，多节点大帧可能被拒收。原始宿主查询、布局投影与序列化分别有开销，固定文字上限不等于目标设备性能已验收。

本地验证属于开发工具：`yarn build:replay-local` 为示例生成显式本地配置，使用有界内存 transport，不产生 HTTP 回执或 SDK 持久缓存；录制保持原 Core／回放处理路径。`yarn replay:local` 只在回环地址提供固定资源，用已安装的官方 rrweb 读取导出文件，不重新实现播放算法。录制按 ID 分组、按实际段编号／时间播放，缺段提示保留；工具和播放器不进入 npm SDK 运行入口。该证据不替代网络或 Sentry 后台验收。

职责、协议与验证接缝见[回放设计](docs/wechat-page-replay-design.md)，接入与覆盖范围见[实验性指南](https://sentry-miniapp.pages.dev/guide/page-replay)。

## 5. 生命周期与共享宿主观测

### 包装和退订

共享 instrumentation 按宿主对象和函数维护 wrapper 与 client handlers。调用时仅选择当前绑定且可自动采集的 client；退订只删除本 client 的 handler。最后一个 handler 退出时，仅在 SDK 仍直接拥有该 wrapper 的情况下恢复原函数，避免覆盖第三方后来加的包装。

宿主重新赋值后可迁移包装状态；旧 wrapper 留在第三方链内部时透明转发，防止重复分发。API 不可读或不可写时跳过该观测点。请求观测准备失败透传原 options，宿主原调用的异常保留且不重试。

共享函数和全局 App 入口使用同一个 Proxy apply helper，保留宿主函数的扩展成员、动态读写、name／length 与完整调用参数。Core FunctionToString 需要的原函数标记通过虚拟自有属性和读取提供，不写入宿主函数或其 prototype，也不增加枚举键；已有不可配置标记遵守 Proxy 不变量。不可扩展且没有自有标记的函数跳过该观测点。安装后原函数变为不可扩展时，只返回真实描述符，函数调用继续透传，原函数源码展示保守降级。

透明代理要求 Proxy 和 Reflect.get 均可用；缺少任一能力时普通函数回退为调用包装，带扩展成员或不可检查的函数跳过自动观测，避免属性快照破坏框架的动态更新。原函数通过 Function.prototype.apply.call 调用，保留被自有 apply 属性遮蔽的函数契约，也无需 Reflect.apply。请求字段枚举在缺少 Reflect.ownKeys 时回退 Object 的自有字符串／Symbol API。不能建立代理时只跳过该入口，基础 transport 仍直接使用可用宿主 API；不安装全局 Reflect／Proxy polyfill。

Session／TryCatch 的资源清理由每个 client 的 lifetime stop 与公开 `registerCleanup()` 配对持有，不另设跨 client 的聚合清理入口或 Set。相应回归通过公开 `dispose()` 验证重复关闭、wrapper 恢复和迟到观测失效；内部清理闭包仍负责订阅与 owner 的实际释放。

### App 与小游戏的不同路径

普通小程序的共享 `App()` 包装保证：`before` → 业务同步 handler → `finally` 中的 `after` → `flush`。各阶段使用同一订阅快照，业务 handler 内安装的新 client 不接收旧事件的后半段；用户返回值和异常保留。这个次序不等待业务 handler 返回的 Promise。

无法包装 `App()` 时，可回退到宿主 `onAppShow`／`onAppHide` 原生通道；仍不能补回先前已发生的启动事件。

`getApp()` 返回已注册实例时，late-init 使用原生通道。初始化早于 `App()` 注册时，`getApp()` 可能抛错或没有实例，这时保留 App 包装，以覆盖之后的完整业务 handler 次序。当前无法仅凭失败返回区分“尚未注册”和“已注册但 getApp 异常”；不强行把两者都改为 late-init。后者尚无正常宿主复现，历史线索见 [#457（已关闭）](https://github.com/lizhiyao/sentry-miniapp/issues/457)。若真实设备出现，请[提交可复现的缺陷反馈](https://github.com/lizhiyao/sentry-miniapp/issues/new/choose)；不将模拟的异常 getter 当成已验证的平台故障。

小游戏由 `isMinigame()` 判断，Session、可见性与 Minigame／FPS producers 使用原生 show／hide 共享通道，即使宿主存在第三方 App／Page shim 也不改变这些生命周期订阅的原生路径。它们共用 SDK 内部的 `before`／`after`／`flush` 次序；与其它原生业务监听器的先后仍由宿主决定。PageBreadcrumbs 单独检测实际 App／Page／导航 API，原生通道不提供页面或路由模型。

原生自动 Session 要求 show 和 hide 都能注册。两者成功后，在 Core `afterAllSetup` 建立初始前台会话；安装时已观察到 hide 则等待下一次 show。缺少任一方向则跳过自动会话并诊断，业务可显式管理 Session。

小游戏首帧只度量 SDK 安装至首次 rAF，不等同于完整冷启动。FPS 默认关闭，必须显式启用；缺 rAF 时跳过。后台状态用于 Session 收尾、停止帧队列和 flush，不等同于整个 client 已关闭。

### Client 关闭状态

```mermaid
stateDiagram-v2
    [*] --> open
    open --> closing: close 或 runtime 替换
    closing --> closed: drain 完成或预算结束
    open --> closed: dispose
    closing --> closed: dispose 抢占
```

client 的 `open / closing / closed` 与宿主的前台／后台可见性是两个维度。不能把一次退后台直接实现成永久关闭。

| 操作                    | 资源与数据语义                                                                                                |
| ----------------------- | ------------------------------------------------------------------------------------------------------------- |
| `flush(timeout)`        | 每次公开调用只进入一次 Core flush，并排放 client reports、请求离线重放；不退休 runtime                        |
| `close(timeout)`        | 一次 close operation 与总预算；退休自动 owner，同步收尾 Session／summary，停止 producers，再 drain 和 dispose |
| `dispose()`             | 同步关闭采集／发送／存储门禁，停止重放，结算 SDK 等待并清理资源；不作业务 summary 收尾                        |
| `init()` 替换旧 runtime | 旧 client 使用有限预算退休；新 client 独立取得自动采集和存储权限                                              |

runtime 替换从首次退休起最多等待 2000ms，到期执行 dispose；即使用户已启动无期限 close 也生效，重复退休不延长截止时间，提前完成或 dispose 会清理退休 timer。普通 close 的 `0`／未指定预算保留无期限 drain；非法预算会诊断并保守回落。closing 阶段拒收 exception／message／event／feedback、breadcrumbs 和 logs／metrics 的新采集，同步 finalizer 除外。`captureSession` 仅在 closed 时拒收，closing 仍接受该公共路径，以保留在途 Core 事件的会话更新；它不能区分这类更新与新的手动调用。业务须先停止创建新的手动 Session 和 trace：Core 公共 tracing 在 drain 期间仍可能触发 hooks／batch，发送最终受预算与关闭门禁限制。

dispose 结算 SDK 与 Core-facing transport 的发送／flush 等待，不再调用已关闭 transport 的 flush；等待闭包只持有结算句柄和 lifetime，避免悬挂的用户任务通过 SDK 等待留住整个 client。自定义 transport 的内部任务仍不能被强制取消，关闭后的迟到结果不触发 `afterEnvelope`。Core hook 中 dispose 先关闭门禁，最外层 hook 返回后再完成清理，避免 hook 后续逻辑重新建立已退休资源。`flush()`／`close()` 返回 true 不证明 Sentry 后台已接收或完成符号化。

同步采集临界区包含 `beforeSend`／`beforeSendLog`／`beforeSendMetric`，与 sampler、span 和 breadcrumb 回调一致；这些回调中的 `init()` 返回 undefined 并诊断，避免当前采集交付到一半时替换 runtime。临界区只覆盖回调的同步执行，不跨返回 Promise 的异步阶段持锁。用户回调的错误、过滤及序列化仍委托 Core。

Logs／Metrics 的属性转换发生在 `beforeSendLog`／`beforeSendMetric` 之后，getter 或 `toJSON` 也可能关闭 client。Core 在转换后才写入 buffer、触发 `afterCaptureLog`／`afterCaptureMetric` 并调度批处理。因此终态检查还覆盖这两个公开通知；晚到条目用公开 `flush` 排弃，期间只阻止 `log`／`trace_metric` envelope 交付，closing 的已有错误和 span 仍可排空。该门禁须位于离线入口之前，不复制 Core 序列化或直接访问其 buffer，也不重复发出 `close` 通知。同步 finalizer 的正常日志、指标保留。

Core `addBreadcrumb()` 写入共享 isolation scope，不会自行检查 MiniappClient 的关闭状态。client 在公开 `beforeBreadcrumb` 回调前后检查 lifetime，回调中关闭后返回的条目也丢弃；同步 finalizer 仍可记录面包屑。console 格式化在每个参数与 JSON／String 用户代码边界检查 owner 活动状态，退休后不继续读取剩余参数，但原 console 仍执行一次并保留业务语义。关闭不清空已存在的 Core 面包屑，也不改写 Scope 或复制 Core 的 breadcrumb pipeline。

对应回归见 [instrumentation](test/instrumentation.test.ts)、[lifecycle-coordinator](test/lifecycle-coordinator.realcore.test.ts)、[native-session](test/integrations/native-session.realcore.test.ts)和[client-lifecycle](test/client-lifecycle.realcore.test.ts)。

### 原生共享监听与前后台状态

原生错误、网络状态与 show／hide 通过 [nativeEvents](src/nativeEvents.ts) 按真实宿主对象和 on API 名共享监听，每个 client 的处理器、去重窗口、网络状态与 Session 协调器仍独立。退订立即删除处理器并释放 client／scope；最后一个订阅退出才尝试 off。缺少 off 或 off 抛错时保留同一空 dispatcher，下次订阅直接复用，每个事件源／事件在本 SDK 实例内最多保留一份原生监听。空通道不读取事件参数；分发使用活动订阅快照，中途退休或新加入的订阅不接管本次事件。注册前登记 stop，注册中退休则等 on 返回后解除，避免宿主晚保存 callback。

App 原生生命周期通道按 client 存放在 WeakMap 中，发布包依靠各 client 的停止与清理回调退订。只有 Vitest 启用可枚举的通道集合，供测试之间统一清场。

原生事件没有请求 owner／发生代次信息，采用交付时活动 client 的订阅；例如跨 init 才交付的全局错误或 hide 会更新当前 client。该边界不扩展到具体 request、timer、rAF、初始网络查询或离线操作：它们仍绑定原 owner，退休后不转交。常规接入在应用入口初始化一次。

前后台状态属于宿主，连续监听时仅保留事件方向和观察顺序，空通道、暂停采集和退订中收到的事件也更新这一观察；不保存 payload、Session 或 client。新 owner 从该状态决定首会话、FPS 和 coordinator 的初始状态，后台重启不会误当作前台。任一方向成功 off／重新注册后，只信任所有方向恢复监听之后的事件，不能用中断前的状态推断当前前后台；没有可靠观察时沿用原生首次初始化的前台默认。同步钩子可触发嵌套 show／hide，原生阶段广播在每个订阅前复查事件身份与 owner；已被新事件取代的外层分发不继续收尾或 flush 当前前台资源。

on 可能先保存监听再抛错，此时能力标记按注册失败降级，已能收到的宿主事件仍可通知活动订阅以收尾资源。无可靠 off 时不重复注册这一不确定通道；off 抛错也无法判断宿主是否已先移除监听，优先保证注册数量有界而不盲目重试。成功 off 后新订阅建立新的 dispatcher，保留的旧函数永久失效。

on／off 使用标准函数原型调用并保留真实宿主 receiver，不读取平台函数自身的 `call` 属性，避免框架扩展字段或 getter 误伤可用 API。

请求发送、Storage 参数适配、系统信息和 Performance／rAF 入口也沿用这一调用方式。判断宿主函数是否可用只检查函数本身，不把它的自有 `call`／`apply` 属性当作调用能力；保留宿主 receiver 和参数，同时不要求 Reflect.apply。

## 6. 跨端能力与隐私发送边界

### 平台识别与降级

快手小程序／小游戏使用 `ks`，小游戏同时兼容 `kwaigame`；两者共存时优先 `ks`。系统信息中的快手宿主标记用于消除引擎 `wx` 兼容对象的歧义，不写入或拼接宿主对象。小游戏的 `from` 启动来源归入统一 `scene` 上下文，已有 `scene` 优先。

平台 API 始终取自实际探测的宿主对象。`miniappPlatform`（及兼容的旧 `platform` 选项）只覆盖 `contexts.miniapp.platform` 标签，不切换 request／Storage。事件顶层 `platform` 保持 `javascript`，让 Sentry 使用 JavaScript 堆栈与符号化语义。

系统信息按 API、字段独立读取，兼容分体 API 与旧接口；不修改宿主返回的冻结对象。某个 getter、可选 API 或字段失败，只省略／回退相关维度。网络 transport 安全探测 `request`，不可用时尝试 `httpRequest`；不同宿主的状态码、header、Storage 参数和二进制请求能力由适配层处理。

平台解析返回真实宿主对象，不安装 request 别名，也不原地替换 Storage 方法或写入适配标记。支付宝／钉钉的对象式 Storage 参数只在 SDK store 的消费入口转换，保留原生业务方法的身份、receiver 与返回结构；不可写宿主仍可用于 transport 和存储，无法安装的自动函数观测独立跳过。

新增宿主能力应先做实际 API 特性检测，并明确缺失时跳过、降级或拒绝的行为。平台列表不代表所有可选能力等价，详细差异由[平台能力文档](website/guide/platform-compatibility.md)维护。

### 采集、同意与持久化

这三个边界需要分别判断：

- **采集策略**：`dataCollection` 与正文开关约束 SDK 自动观察的数据；正文先识别 JSON／form 并过滤，再按 UTF-8 字节预算截断。未知文本、无法解析内容或 binary 不伪装成已脱敏正文。用户显式日志、extra 等内容仍需业务自己的数据策略。
- **网络授权**：`requireConsent` 控制实际发送，不等同于停止采集。`isEnabled()` 只表示 SDK 启用，授权使用 `getConsent()` 判断。默认请求在排队和执行前均检查同意与 lifetime，撤回后阻止新请求。每个请求保留自己的取消决定：读取宿主 API 期间已取消就不启动，调用中取消则在 task 返回后仍尝试 abort；立即重新同意不能恢复原请求。在途取消依赖宿主能力，缺少或失败的 abort 不能保证物理请求停止。
- **持久化权限**：只有活动 runtime 可以使用 SDK store 和重放；目标、隐私策略、容量和 TTL 共同决定缓存可用性。

### 自动数据与追踪传播

自动网络采集通过 `collectUrlParts` 一次解析与脱敏生成 `url.full`、名称和 breadcrumb query，再复用到 span 和面包屑；每次按当前 client 策略计算，不缓存策略或原始 URL。自请求识别、追踪白名单和正文拒绝规则仍匹配业务原始 URL。`data:` URL 的正文裁剪复用 Core helper，并额外移除 MIME 区域的 query／fragment，防止这部分内容经名称、资源性能或最终 URL 属性泄漏。

页面生命周期／交互面包屑的页面标识、startup.firstPage 和自动 span 的 route 复用 `collectUrlName`，在写入 client 路由状态或传给 Core sampler 前移除 query／fragment；`route` 与 `__route__` 使用同一口径。页面入参和导航目标 query 仍分别通过 `collectKeyValueData`／`collectUrl` 按当前 client 策略过滤，不把原始宿主路由写入遥测。此规则仅处理 SDK 自动采集，不改写业务显式 span 属性或宿主页面对象。

请求观测与宿主发送共用字段快照；URL、method、data、headers 和回调 getter 只读取一次，相关非枚举／继承字段也进入快照。业务扩展的可枚举字符串／Symbol 字段保留，`__proto__` 按自有数据字段处理；额外参数、零参数、receiver、task 和原回调语义不变。复制或读取失败时原样透传一次。getter、响应字段和正文转换可能执行业务代码，退休后停止后续观测读取；不因此取消原业务回调。非字符串 URL 不据其 String 转换结果放行追踪头或正文采集。

追踪头按显式目标白名单注入。请求已有 `sentry-trace` 或 `traceparent` 时，整组传播由调用方负责，SDK 保留原 header／headers，不补入本地 trace 的标识或 baggage；头名不区分大小写。自动生成的一组标识与采样上下文来自同一 Core trace，本地 HTTP span 和面包屑的采集独立于是否注入。

### 离线发送与缓存职责

client 构造时选择 transport 组合，前三行适用于 `init()` 管理的 runtime：

| 配置                         | SDK 装配的离线层                                                                                          |
| ---------------------------- | --------------------------------------------------------------------------------------------------------- |
| `requireConsent: true`       | 默认或自定义 transport 都经过一个 Core offline 层；即使 `enableOfflineCache: false`，同意前缓存契约仍保留 |
| 无强制同意、默认 transport   | 默认启用弱网 offline；`enableOfflineCache: false` 可关闭                                                  |
| 无强制同意、自定义 transport | 不隐式添加弱网 offline；自定义实现自行管理其额外行为                                                      |
| 直接构造低层 client          | 不装配自动 store／replay；未授权发送直接阻止并诊断                                                        |

SDK 复用 `makeOfflineTransport` 管理入库和重试，只补 `shouldSend`／`shouldStore`、受控 store 与重放句柄。重放在授权、前台恢复、网络恢复或 flush 入口唤醒；不另写第二个 backoff 引擎，也不把 offline 重放当成持久 ACK。

Core 11.6 没有公开的 offline timer 取消接口。永久 shutdown 先关闭重放／存储门禁，再用公开无参数 transport flush 将长退避替换为一次最短 tick（当前 100ms）；该 tick 不读盘、不发网。已关闭的底层 flush 门禁避免清理时再启动用户任务；晚到发送的 SDK 等待已结算，不会把原响应的 Retry-After 重新带回重试。临时 stopReplay 保留暂停／恢复语义，不当作永久关闭。

默认 transport 由 Core 处理 HTTP 响应和限流。除 429 外，状态码大于等于 400 的失败记为 `send_error`。413 也处理限流头，同一类别受全局和分类限流共同约束时取较晚的到期时间。限流期间在本地跳过的条目记为 `ratelimit_backoff`。

Core 默认 transport 将发送 Promise 拒绝记为 `network_error` client report；撤回同意导致在途／排队请求取消时也沿用这一语义。符合缓存策略的原 envelope 可同时入库，重新同意后仍可能送达。因此该计数不能解释成最终永久丢失条数，也不能仅凭它判断 consent 失效。SDK 不拦截或重写 Core outcome 管道；回归检查取消后的缓存、重放事件和最终 client report 三者，而不是消除这个计数。

隐私身份采用 `miniapp-privacy-v3`：白名单记录 Core 已解析的 userInfo、有效 infer_ip、query CollectBehavior，以及 SDK 的有效 outgoing 正文方向、正文上限、敏感片段、requireConsent 和业务 `cachePrivacyVersion`。片段小写／排序／去重，空 deny 与 true 等价；关闭正文时忽略未生效的正文上限。容量／TTL 不进入身份，任何非等价策略（包括放宽）均让旧根以 policy_changed 整批失效，不重新处理或挂接旧 envelope；旧 v2 身份首次读取也失效。外部 hooks、自定义集成（含正文排除正则）、Replay 隐私规则由业务修订号覆盖，不序列化函数或尝试证明正则等价。

query 的初始化快照与身份规范化遵循 Core 的 deny 优先规则：同时存在 allow／deny 时只复制和读取 deny，忽略 allow；空 deny 与 true 等价。身份版本仍为 v3，因为其各策略表示的含义没有变化：此前混合输入被错误快照为 allow，旧缓存记录的也是 allow 身份，修复后同一输入转为 deny／true，自然触发 policy_changed；原本正确的等价 deny 缓存继续可重放。不得把旧 allow 根改挂到新 deny 身份。

初始化先复制相关配置和数组供默认集成使用，Client 再保存自身快照；Core 构造 transport 时只装配 store 代理，super 完成并得到 Core 的已解析采集策略与 SDK IP 设置后，同步创建真实 store，再开放 init runtime。这样默认值仍由 Core 维护，不复制解析算法；不支持原地修改选项作为动态配置 API。现有 store 先校验身份并提交删除再交付重放；不兼容根删除失败则不交付、记录 storage_error 并退到受限内存，不报告未提交的丢弃，也不声称磁盘已擦除。恢复旧策略时残留可能再次匹配。回归见 [cache-privacy](test/transports/cache-privacy.realcore.test.ts)。

typed records 保存目标／策略身份、最初 `createdAt` 和编码后的 envelope；重试保持记录身份与最初时间，按当前配置的 TTL 裁剪，不续期。Storage 不可用时可降级内存，不能承诺跨进程保留；读取重放记录必须先提交删除，再交付 transport。提交删除后中断仍可能丢失，重试也可能重复，故整体为 best-effort，不保证 durable ACK 或恰好一次。client reports 与明确不支持的 binary 请求不进入离线缓存。

store.shift 的 Promise 交付后再检查 owner，并用 WeakSet 标识重放 envelope，在 Core shouldSend 的实际发送边界再次确认存储权：退休记录不能在 closing 的正常发送窗口内启动旧重放，也不能回填新 client 的存储。这个身份不写入线上 payload，不阻止 closing 的新鲜 drain。仅同意状态改变而 owner 仍活动时，保留 envelope 交给 Core shouldSend／unshift，沿用原身份与过期时间。

SDK 自请求通过 [requestMarker.ts](src/transports/requestMarker.ts)识别，并配合 DSN／tunnel 目标检查跳过业务请求观测，避免上报再次触发上报。应保留标记在外层复制 options、缺少或残缺 `URL` 能力时的消费回归；不能仅靠 URL 字符串猜测所有自请求。

对应回归见 [platform-contracts](test/platform/platform-contracts.realcore.test.ts)、[system-info](test/platform/system-info.realcore.test.ts)、[networkbreadcrumbs](test/integrations/networkbreadcrumbs.realcore.test.ts)、[binary-transport](test/transports/binary-transport.realcore.test.ts)、[consent-owner](test/consent-owner.realcore.test.ts)、[offline](test/transports/offline.realcore.test.ts)和[envelope-codec](test/transports/envelope-codec.realcore.test.ts)。故障语义的用户说明见[可靠性与隐私](website/guide/reliability-and-privacy.md)。

## 7. Core 的受控接缝与演进条件

优先使用 Core 公开扩展点；以下依赖集中登记，不能据此承诺兼容任意 Core 版本。当前保留三处 protected 方法适配、一项 protected 状态配置和一个内部过滤入口：

| 接缝                                    | 为什么保留                                                                                                                                  | 回归与移除条件                                                                                                                                                                               |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MiniappClient._updateSessions` 和 `_canErrorChangeSessions` | 用采集时的会话决定是否更新，空快照阻止新会话触发未采样事件的过滤。状态变更交给 Core 的 `_updateSessionFromEvent` | [client-capture](test/client-capture.realcore.test.ts)、[session](test/integrations/session.test.ts) 覆盖异步替换、并发、采样和空会话。Core 提供等价的采集时关联后移除 |
| `MiniappClient._isClientDoneProcessing` | 在有限 Core tick 之间检查 dispose，取消无期限 processing 等待。显式关闭时在处理结束后、transport.flush 前补交丢弃统计，避免重复调用公开 flush 和业务 hooks | [client-lifecycle](test/client-lifecycle.realcore.test.ts) 和 [client-reports](test/client-reports.realcore.test.ts) 覆盖取消、预算与补报。Core 提供可取消等待和等价的报告时机后移除                                                 |
| `_unhandledSessionStatus = 'unhandled'` | JS 未处理异常不能作为宿主进程崩溃证据                                                                                                       | [session.realcore](test/integrations/session.realcore.test.ts)：错误状态与单次终态；Core 有等价公开宿主配置后替换                                                                                         |
| `coreCompat.filterKeyValueData`         | 唯一生产入口重导出 `_INTERNAL_filterKeyValueData`，过滤算法与 Core 保持一致，不复制内置敏感名单或放行 fallback                              | [data-collection](test/data-collection.test.ts)、[page-data-collection](test/integrations/page-data-collection.realcore.test.ts)：键值／URL／JSON／form 和最终 payload；公开过滤 API 可表达同等契约后迁移 |

UTF-8 编码与字节预算共用 `coreCompat` 的标量转换，TextEncoder 不可用时通过 Core 公开 singleton 注册编码回退；不修改 Core 私有队列或 hooks。client reports 使用 SDK 自有 Map 和公开 recorder／envelope 入口，不读写 `_outcomes` 或调用 `_flushOutcomes`。

普通 `flush()` 在 Core 排出日志等缓冲后同步发送已有统计，发送前交换批次，之后产生的计数留给下一次调用。显式 `close()` 保留这次发送，避免等待超时连已有统计也无法提交。在途处理完成后，SDK 在同一次 Core flush 排空 transport 之前尝试补交新增统计。此后到达的 HTTP 失败可能赶不上本次补报。已被替换的实例不补报。关闭期间仍接受撤回同意，阻止新请求并尝试取消在途请求，但不接受重新授权。

关闭时，报告发送及其 `afterEnvelope` 回调各自只在同步执行期间防止重入。两者之间的网络等待不阻止记录其他事件的丢弃。Core 在进入 transport 异常处理前调用 `beforeEnvelope`，因此 SDK 单独处理报告发送 Promise 的拒绝，避免钩子异常成为未处理的拒绝。

公开入口仍有需要验证的协议假设：`encodePolyfill` singleton 键、`_sentryDebugIds`／`_debugIds` 全局 map，以及 `getDefaultCurrentScope()` 对默认持久根的身份语义。升级时须同时检查缺编码器的线上字节、最终 `debug_meta` 和同步／异步临时 scope 的初始化回归，不能只登记 protected 方法。

操作 Session 标记还依赖当前 Core 的 scope metadata 克隆、两层 merge 和最终 envelope 移除 `sdkProcessingMetadata` 的语义。holder 放在 merge 深度之外，不通过私有 scope 字段传播；升级 Core 时须重跑 [producer-session](test/producer-session.realcore.test.ts) 和 [client-capture](test/client-capture.realcore.test.ts) 的空会话、当前策略与最终 payload 回归。

集成使用 factories，性能数据使用单一 stream 管道，buffer 由 Core 管理。评判替换实现的依据是：是否减少重复算法、能否保留可观察语义，以及是否缩小升级时需要复核的接缝。与同版本 Browser、Node、Deno、Cloudflare 的实践对照及本项目取舍见[官方 SDK 对照](docs/sdk-official-practices.md)。

升级 Core 必须阅读候选源码的签名、调用顺序和实现差异，检查上述接缝、公开 hook、stream 格式、offline 行为与编码契约，并运行真实 Core 和实际发布包回归。类型检查通过不能替代行为验证；调整精确依赖和结论应一并写入升级 PR。

重新初始化时先退休旧 MiniappClient，再通过公开 Scope API 解除仍指向它的当前绑定；旧实例继续通过自己的 scope 排空。这避免 Core 将已退休实例当作活动 client，不依赖 Core 的私有关闭标记。顶层 close 的解除绑定由 Core 负责，实例 close／dispose 只负责自己的资源。具体版本差异与证据见 [Core 11.6 升级复核](docs/reviews/core-11.6-review.md)。

## 8. 构建、映射与发布的职责关系

标准 npm 构建产生 ESM／CJS／UMD 与声明，微信示例构建产生独立 CJS 与 map。两类运行时代码都内联 Core；声明仍引用 Core 类型，因此依赖保持精确固定。生成目录不作为源代码维护，入口与消费一致性由 [vite.config.mjs](vite.config.mjs)和[包消费检查](scripts/internal/check-package-consumers.mjs)约束。

Source Map 链路跨越三个责任方：

1. **SDK 运行时**：解析宿主栈、用 RewriteFrames 归一化 `app:///` 路径、把非 globalThis 的 Debug ID map 桥接给 Core。
2. **业务构建与部署**：保留实际发布的 JS 与同次构建的 map 和 Debug ID／release，处理微信外层合并映射并上传到目标 Sentry 项目。map 用于上传验收，不要求随业务 JS 向用户公开发布。SDK 的 [doctor](scripts/doctor-sourcemap.mjs)只做本地检查，[merge](scripts/merge-sourcemap.mjs)只做离线映射合成；部分匹配成功不能代表所有 frame 可还原。
3. **Sentry 后台**：接收事件、匹配上传文件并完成符号化。HTTP 成功、本地映射成功与后台还原成功是不同证据。

npm 发版由 `v*` tag 触发 [publish.yml](.github/workflows/publish.yml)：校验 tag 版本与 master 可达性 → 分别接受精确发布 SHA 的核心／框架证据或运行对应 fallback → 构建一次 → 生成 tarball → 安装并验证同一 tarball → OIDC 发布同一份字节 → 保存 Release 与来源摘要。核心 CI 与 fallback 共用检查配方，Node 20／22 兼容性和两个框架均不能因证据缺失而跳过；所需 fallback 失败会阻断发布。官网部署和 npm 发布分别进行；master 更新不等于 npm 新版本已发布。操作细节只在[开发指南](DEVELOPMENT.md)的发布章节维护。

## 9. 验证不变量与未来改动

架构正确性以可观察结果验证，不只断言私有 Map、mock 调用次数或测试里自造算法：

| 不变量                                                                | 主要验证层                                           |
| --------------------------------------------------------------------- | ---------------------------------------------------- |
| 捕获时上下文与 Session 不被异步完成串改，Core 副作用保留              | 真实 Core 捕获与 Session envelope 回归               |
| 退休的 SDK 自动观测回调不采集到新 client，资源按所有权清理            | 生命周期、owner、instrumentation 与重入回归          |
| 观测失败不阻断宿主原调用，宿主抛错不重试                              | 跨端 getter／Proxy、receiver、回调及返回值回归       |
| 未授权／已关闭队列不开始发送，旧 owner 不消费新 store                 | 同意、网络请求和持久存储交错回归                     |
| 事件、span、logs、metrics、session、client reports 使用真实 Core 格式 | `test/*.realcore.test.ts` 的最终 envelope 断言       |
| 用户实际安装的模块、类型与宿主降级可用                                | 真实 tarball 的 CJS／ESM／UMD／类型与七平台消费检查  |
| 框架产物和 Source Map 正确配对                                        | Taro／uni-app 实际构建与映射检查；目标后台符号化验收 |

本地宿主 fixtures 和开发者工具不能证明设备冻结／恢复、实际存储限制、弱网、原生监听顺序与在途取消。真实设备问题通过[缺陷反馈](https://github.com/lizhiyao/sentry-miniapp/issues/new/choose)记录实际 SDK／平台版本、复现步骤与证据；历史集中验收记录保留在 [#457（已关闭）](https://github.com/lizhiyao/sentry-miniapp/issues/457)。后续版本按实际变更与反馈补验，不把历史 beta 的后台证据写成新版本全套验收。

新增功能前先定位责任层：Core 已有能力优先装配；宿主差异放在平台适配或集成；资源边界放在 lifetime／owner；发送策略通过现有 transport 组合表达。每个新监听、timer、Observer 和 wrapper 都须有 cleanup 或退休门禁，并说明缺能力时的回退。

涉及职责、状态或公开支持边界的改动须同步更新本文；用户可见行为同时更新 README／官网／示例。测试数量、包体积、配额和 beta 验收状态由各自的报告或用户文档维护，避免在架构页留下第二份过期常量。
