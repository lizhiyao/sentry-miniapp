# beta.4 发布后的专项复核（2026-10-10）

> 历史审查记录：以下发现、验证数字和发布状态对应文中注明的版本与提交。当前设计和接入说明见[文档索引](../README.md)。

最初审查基线是已发布的 `2.0.0-beta.4`（tag 提交 `4f36c26`）及合并后的 `master 4a33f09`，Core 仍精确固定为 `11.4.0`。下文 beta.5 发布前章节的新增修复纳入 `2.0.0-beta.5`，发布包摘要与消费检查见对应 Release 清单；发布后章节另按源码状态说明，不移动已发布的 tag。

## 新发现与修复

| 问题 | 触发与影响 | 修复及观察点 |
| --- | --- | --- |
| 小游戏自动 Session 没有原生入口 | 无 `App()` 的微信／抖音小游戏默认安装 Session，但 show→hide→show 的最终 Session envelope 数量为零；普通小程序对照正常 | Session、前后台协调器及小游戏 producer 共享原生通道。两项监听成功后建立首个前台会话，重复 show 保持 SID，hide→show 创建新 SID；makeSession／closeSession／captureSession 继续复用 Core |
| 动态安装的长期观测回调固定旧会话 | `init()` 后通过公开 `addIntegration()` 安装小游戏集成；A 退出、B 活跃时，前台面包屑 hook 捕获的事件正常发送，但 B 最终 `errors=0`。FPS 前台卡顿 hook 同样复现 | Minigame、FPS、Performance 每次观察使用当时的 isolation Session；timer／rAF 业务任务及网络请求继续固定操作开始时的会话，不能用全局切换归属解决 |
| 一个可选系统信息 API 使全部设备维度消失 | 分体 API 存在但抛错，会跳过其余可用方法及旧 API 回退；冻结的旧结果还会因版本字段写入失败而丢失信息 | 逐 API、逐字段降级，快照不修改宿主对象。真实最终事件验证七平台回退、部分成功、枚举失败的代理对象、非枚举／继承字段与只读结果 |
| 无用权限读取影响系统信息 | 授权设置、蓝牙／Wi-Fi 等开关没有当前遥测消费者，却可在读取失败时阻断整个环境快照 | 删除这两类 API 读取，保留实际使用的基础、窗口和设备信息 |
| skill 缓存参考页预算过期 | 参考页仍称所有平台 900 KiB，与支付宝／钉钉 180 KiB 的实际策略矛盾 | 修正完整容器含元数据的分平台 SDK 预算，不承诺宿主实际可用容量 |

系统信息的最初十个真实 Core 新用例在修复前全部失败；小游戏回归同样以实际 Session payload、SID、终态、帧队列及最终 span envelope 为依据。没有用私有 Map 状态或测试中自造算法代替公开行为。

## 生命周期取舍与独立复核

App 路径保持业务返回值和原异常，以及 before→业务→after→flush 次序。明确小游戏即使有第三方 App/Page shim 也使用宿主原生通道；Page 仍按游戏模型跳过。原生通道按活动 client 归属，共用一对 show/hide 监听，SDK 内部的 Session 收尾和 FPS summary 都先于最终 flush，不依赖集成安装顺序。

原生启动 show 可能已经发生且不回放，因此完整监听安装后，在 Core 公开的 `afterAllSetup` 中建立首个会话，发生在所有集成安装完成、`init()` 返回前；已经观察到 hide 时等待后续 show。缺少任一方向或注册失败不生成自动会话，并给出生命周期诊断。该选择不伪造完整冷启动，也不承诺 SDK 监听一定在业务原生监听之后。后者仍受宿主顺序控制，业务需要时显式管理 Session 或在处理器末尾 flush。

独立复核又补上安装时同步回放 hide 的帧队列停止，以及 on/off getter 中 dispose 后不继续注册。关闭／切换清空 native owner 和订阅；缺 off 的迟到监听不再读参数或采集。原来的分散解绑字段和无调用方的 registerOwnerListener 已删除，不保留两套生命周期实现。

初始化首会话推迟到 `afterAllSetup` 可避免默认集成保存首会话，但不足以处理公开的动态安装路径。长期 producer 的 owner 因而显式选择当前会话策略：保留安装时的 client 与 scope 数据，每次执行克隆 scope，只从当前 isolation scope 取得 Session；不从外层迟到 timer 的 scope 恢复旧 Session。单次调度和网络请求的 owner 继续默认采集时快照。已结束会话不因 FPS 收尾 hook 再次补计错误，原终态边界仍保留。

独立真实 bundle 复核中，动态 Minigame 和 FPS 的 A 最终均为 `exited/errors=0`，B 为 `exited/errors=1`，各产生一个错误事件；外层 owner 固定 A 时也不抢占 B。当前 isolation Session 为空时，长期 producer 的 hook scope 仍为空，错误事件正常发送，没有重新使用旧会话。

Performance 的 `mark` 分支原本恢复 delivery scope，参数化同一旧 timer 场景后也复现 B 漏计。该分支改为克隆 delivery scope 并使用当前 isolation Session，保留 hook 中的原 active span 和用户数据，不修改原 scope；navigation、mark 的真实最终事件及会话回归都通过。

## 离线与隐私交错

另一路独立检查通过 66 个现有相关用例及四个 beta.4 实际 bundle 探针：删除提交后、Core await 恢复前撤回同意；持久删除失败与新 owner 恢复；重试到 TTL 边界；dispose 与迟到的旧 send／flush Promise。观察到撤回阻止新 request、记录身份与原 TTL 保留、失败删除不交付，以及旧完成不覆盖新 owner。

本范围没有确认新的离线缺陷。提交删除后中断的数据损失、缺乏 durable ACK／恰好一次保证及自定义 transport 取消限制，继续作为已公开的 best-effort 边界保留；不为此增加第二个重试引擎或复制 Core buffer。

本轮验证使用真实 Core、受控宿主和本地构建产物，没有再次进行手机或目标 Sentry 后台验收。真实冻结、设备存储和业务原生监听顺序仍通过 [#457](https://github.com/lizhiyao/sentry-miniapp/issues/457) 收集用户证据。

## beta.5 发布前的全面复审

首轮修复合并到 `master 64a321d` 后，三路独立审查继续覆盖 Core 职责边界、运行时降级和用户文档。新增的确定问题在发布 tag 前处理：

| 问题 | 真实复现或实现证据 | 取舍与修复 |
| --- | --- | --- |
| 临时 Core scope 中初始化丢失新 runtime | A 的异步 `startSpan` 尚未完成时，在 callback 外初始化 B；Promise 完成后 Core 默认 stack 恢复 A，顶层消息被已退休的 A 拒收，B 仍存活但不可达。同步 `withScope` 与首次初始化同样受影响 | 使用 Core 公开 `getDefaultCurrentScope` 判断持久绑定入口；临时 scope 的初始化在构造和退休前拒绝，返回 `undefined` 并诊断 `init_scope_unsupported`。退出上下文后正常根初始化、切换和 `initialScope` 保留；不复制 stack 或把新 client 写进旧操作 scope |
| 不可读的 request API 阻断整个 SDK 初始化 | 平台 `request` getter 抛错，而 `httpRequest` 和自管 transport 可用；默认 NetworkBreadcrumbs 裸能力读取让 `init()` 抛错，连独立事件也无法采集 | 网络观测逐 API 安全探测，故障方法跳过，其余可用方法继续安装 |
| 观测复制失败阻断原业务请求 | 业务 options 的无关枚举 getter 抛错；原宿主只读 URL 与回调可正常执行，SDK 复制却让请求和 success 回调都没有发生 | 观测准备失败透传原 options 与 receiver 给原宿主，只调用一次；宿主本身的异常不重试，已创建的观测资源须收尾 |
| 可照搬的公开示例不符合实际语义 | `isEnabled()` 不检查 consent；请求名归一化跳过 child span；插件顶层 `urlPrefix` 不在现代插件类型中；两个示例重复手动创建自动请求的 HTTP segment | 分清启用与同意状态，归一化所有 HTTP span，移除无效插件选项，示例直接复用自动网络 span。迁移指南只保留用户行为和验收步骤，内部审查细节转入维护者入口 |

本次取舍允许在根控制流中替换一个活动 runtime，不提供任意异步 context 中的初始化，也不支持自定义 async context strategy。scope 中的事件捕获和业务数据仍使用 Core；拒绝初始化不会退休原 client、执行新 transport 构造或应用 `initialScope`。

架构复核继续保留两处窄 protected 适配：Core 在异步事件完成后优先使用当时 scope 的 Session，SDK 因而仅选择采集时引用再委托 Core 更新；Core 的无期限 processing 等待没有公开取消入口，SDK 按 Core tick 检查 dispose 终态。两者都有具体调用链与真实回归，删除后再复制 Core 算法并非改进。Page、Console、Network 的 `setupOnce` 有实际生产消费者，未按名称删 hook。

关闭期间手动创建 span 的 Core 行为保留，用户需先停止业务 trace；SDK 自动 producer 与异常／消息／事件／反馈入口仍停止，最终发送受关闭状态和期限限制。非阻塞清理候选是 Session／TryCatch 内部仅供旧单测调用的 aggregate `cleanup()`；对应 lifetime 资源清理仍有生产消费者，未确认泄漏，后续须先迁移到公开 dispose 回归再逐项删除，不能整类删清理方法。

## 最终检查

- lint 与严格源码／测试类型检查通过。
- 完整 coverage：72 文件／1226 测试通过；statements 98.72%、branches 95.53%、functions 99.23%、lines 99.44%，原门槛全部通过，没有排除新增代码。
- 新增 26 个原生 Session／生命周期、7 个长期观测与操作会话归属、12 个系统信息、5 个初始化 scope 与 9 个网络降级真实 Core 用例；移除的空 hook 存在断言由实际资源与最终数据回归取代。观测准备中的无实际触发路径收尾分支已删除，没有为覆盖率制造私有状态测试。
- CJS／ESM／UMD 与声明入口构建、publint、实际 tarball 消费检查通过：68 个导出、七平台各两种 URL 能力模式与类型入口。
- 微信示例独立 bundle 的运行与本地符号化检查通过；用户文档站构建通过。两者都不代表完成新的目标后台或真机验收。

## beta.5 发布后的内部清理

上述非阻塞候选按调用方逐项收尾：Session／TryCatch 的聚合 `cleanup()` 只有旧单测直接调用，Core 集成契约与生产路径不调用这两个入口。删除聚合方法和对应 Set，保留每个 client 的实际 cleanup 闭包、lifetime stop／finalizer、公开 `registerCleanup()` 与 owner 释放，不按方法名称批量删除其它集成的清理。

原有用例迁到公开 `client.dispose()`，观察重复关闭后的宿主 wrapper 恢复、已注册 App 的迟到事件不再建立 Session、已调度业务任务仍运行并保留原异常且不新增遥测。同一 Session 集成对象跨 A／B 复用的替换回归继续保护 B 和业务手动会话。验证对象是实际 Core 的事件／Session envelope 与宿主函数身份，不以私有 Set 断言代替资源行为。

这是 beta.5 之后的源码清理；已发布版本的验收基线与上文历史证据仍按各自 tag 理解。

本轮 lint、严格类型检查、完整覆盖率与 SDK／文档站构建通过：72 文件／1226 测试；statements 98.72%、branches 95.53%、functions 99.23%、lines 99.43%，原门槛不变。原异常对象身份的强化断言另经对应 13 个 TryCatch 用例验证。

## beta.5 发布后的全面多维度复审

本轮以 `master e535028` 为基线，独立检查当前源码、固定 Core `11.4.0` 与已发布 beta.5 实物。新增修复在 beta.5 tag 之后，不能据此宣称已发布 beta.5 没有这些缺陷；后续 beta 应纳入修复。

| 维度                | 核对与结论                                                                                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Core 架构           | 逐项核对 scope／Session、事件处理顺序、公开 hook 与生命周期归属。保留两处窄 protected 适配，只选择归属或取消等待后委托 Core，不复制事件、采样、Session 或 buffer 算法                |
| 跨端与业务透明性    | 检查七平台请求、Storage、生命周期和降级；新的冻结 my／dd、可选 getter、只读属性回归验证剩余能力仍工作，原生函数身份、receiver、业务返回和原异常保留                                  |
| 离线与隐私          | Store 消费入口调整参数适配，仍使用原 target／policy／TTL／写前裁剪和先提交后交付协议。冻结宿主持久缓存、授权重放、不可读 Storage 内存降级通过；没有添加重试引擎                      |
| 公共 API 与无用代码 | 四个 factory 返回 Core `Integration`，不把内部控制器方法暴露为声明承诺。删除 request 别名、Storage 原地包装和可写标记；保留实际资源清理、公开 factory 和 Core 委托                   |
| 测试有效性          | 新增用例先复现旧代码失败；从真实公共入口观察最终事件／Session／span。替换只截取手工 span 的示例测试，验证一条请求只产生一条自动 HTTP span，成功／失败业务结果均保留                  |
| 包产物与依赖        | CJS／ESM／UMD、声明与实际 tarball 消费通过；68 个导出，七平台各两种 URL 能力模式。根锁文件全依赖及生产依赖官方审计无安全公告；旧发布工具的弃用提示仍存在，未宣称 GitHub 全仓告警清零 |
| 用户文档与示例      | 核对中文／英文 README、官网、微信／Taro／uni-app 与自带 skill 的实际 API、默认值和版本语义；修正可复制错误、排障承诺和编译说明，将维护者执行细节移出官网用户流程                     |

本轮确定问题及修复：

| 问题                         | 复现与修复                                                                                                                                                                                                                                                                                                                 |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 空会话操作误计后来会话       | timer／rAF／request 观测及公开 `wrap()` 在没有 Session 时开始，之后 B 创建，迟到异常会令 B 变为出错。操作快照通过 Core 公开 scope metadata 保留明确的空引用；普通业务 scope 仍按 Core 次序回落 isolation，长期 producer／Performance mark 显式选择当前策略。最终 envelope 不含 Session 引用、Symbol 或 processing metadata |
| 平台归一化使初始化失败       | my.request getter、冻结 my／dd、dd Storage getter 的四个公开初始化探针均失败。平台解析改为返回真实宿主，Storage 参数只在 store 消费入口适配；可用 httpRequest 仍能交付实际事件，冻结宿主也能持久缓存并在授权后重放                                                                                                         |
| 可选观测能力阻断独立采集     | 不可读 Page／console 方法、只读 Error.stackTraceLimit 阻断初始化；不可读 offError 使可用 onError 也无法注册。读写失败只跳过相关观测或调优，off 仅在需要解除时安全读取；非函数导航属性不再被伪造成函数                                                                                                                      |
| factory 类型暴露内部清理入口 | Console／Page／Performance／FPS factory 的返回类型仍是内部 class，声明透出 cleanup。统一为 Core Integration，运行实例和实际资源回收不变，并由严格公开类型检查约束                                                                                                                                                          |
| 示例与文档遗漏               | 原生实验室页一条请求生成两个 HTTP segment；页面采样按 HTTP 名判断永远回退；Taro README 的 Error Boundary 未初始化 state。移除多余 HTTP span、改读 route、补初始状态；纠正诊断含 Logs、缺性能能力排障、微信编译必须全关及 CSS 设置与 JS map 的错误关联                                                                      |

独立交叉复核已覆盖空快照标记与 Core metadata merge／clone、当前策略覆盖、宿主不改写、存储错误返回和门禁，以及安全包装与公共类型收敛。Core 升级须重跑这些行为回归；细节和升级条件已登记在 [架构说明](../../ARCHITECTURE.md)。

最终本地检查：lint、源码与测试严格类型检查、74 文件／1244 测试及完整覆盖率通过；statements 98.72%、branches 95.46%、functions 99.23%、lines 99.43%，原门槛不变。SDK 构建、文档站构建、微信独立 bundle 运行与本地映射检查通过；官网 20 页的 311 个内部路由／片段链接有效。

本轮没有重跑手机和目标 Sentry 后台验收。真实冻结恢复、弱网、设备存储和最终部署产物的后台映射仍由 [#457](https://github.com/lizhiyao/sentry-miniapp/issues/457) 收集真实用户证据；本地函数调用或映射结果不作为交付证明。

## beta.6 发布准备与真实包回归

上述 beta.5 发布后的清理和修复纳入 beta.6。发布包检查增加 CJS／ESM 各 8 个独立进程场景，通过安装包声明的公共入口验证空会话的迟到 timer／rAF／request／wrap，以及冻结 my／dd、只读 request 和不可读 Storage。断言最终事件、Session 终态、持久缓存重放和业务对象身份；普通 `startSession`／`captureException` 的统计是正向对照，最终 envelope 不含内部归属引用。相同检查在已发布 beta.5 两个入口均为 8 个失败，在 beta.6 候选包均通过，避免只检查源码而遗漏 CJS 严格模式差异。

beta.6 候选 tarball 的真实生产依赖通过官方 npm registry 安装与审计，未命中安全公告。Taro／uni-app 的实际依赖审计仍有剩余公告；构建器修补、peer 兼容取舍、两套微信生产构建／watch 首轮／各 3 处业务映射证据见[示例依赖审查](./example-dependency-security.md)。[#467](https://github.com/lizhiyao/sentry-miniapp/issues/467) 已按维护者决定关闭，剩余示例依赖警告暂缓处理，不作为 SDK 升级或发布阻塞；关闭不表示全部警告已修复。

此处记录发布准备证据，实际发版是否成功以对应 GitHub Release 和 npm registry 为准；真实设备及后台矩阵仍待 #457 用户证据。

## beta.7 发布后的维护打磨

本轮基线为 `master e8f4d98` 和已发布 beta.7 实物，检查公共入口、Core 接缝、调度包装、环境字段、生命周期及用户接入路径。以下清理属于 beta.7 之后的源码改动；本轮未发现需要改变 Core 管道或增加旧协议模式的新依据。

- 内部 `helpers.wrap` 的 `before` 参数只有一个单测消费者，唯一生产调用来自 TryCatch，始终传 `undefined`；删除该分支与占位参数。owner 归属、完成释放、业务 receiver／参数／返回值／原异常行为继续由真实 Core 回归保护。
- helpers 的旧异常测试在静态导入之后模拟已移除的 `getCurrentHub`，没有验证采集，且不需要真实计时器；改为检查原异常对象、业务 receiver／参数和仅调用一次。删除仅检查内部 class 名称／实例身份的三个 integration 用例，以及被清理分支的单测；公共 factory、环境字段与最终 envelope 的回归保留，没有新增测试。
- `httpContextIntegration()` 仍是公开入口，显式调用遵循 client 快照和 `enableSystemInfo`。本轮保留该入口，避免为删重复环境填充而制造新的用户 API 迁移；bootstrap／低层 client 的编码兜底也有不同入口消费者，不按重复名称删除。
- 修正快速接入、FAQ 与英文 README 对晚初始化的笼统描述：实际 npm beta.7 在受控原生 App 监听下，初始化即产生 `ok` Session，hide 收尾为 `exited`；不能补回初始化前的启动异常和 `onLaunch` 面包屑。该证据来自公开 CJS 入口与模拟微信宿主，未增加设备验收结论。
- 中英文 README 最小配置先验证错误上报，性能采样另按流量选择；明确旧采集开关会导致初始化报错。官网将重复的 beta 修复历史指向 Releases，集中保留早期 beta 用户必须知道的采集风险与工具出口差异；DSN 示例明确要求替换完整值，保留已有迁移片段链接。

验证通过：lint、严格类型检查、77 文件／1333 测试及覆盖率门槛（statements 98.72%、branches 95.57%、functions 99.23%、lines 99.44%）、SDK 三种产物与实际包消费、七平台 URL 降级和 CJS／ESM 各 20 个公开行为场景、文档站构建与修改页片段链接检查。测试数由 1337 降至 1333；这反映删去重复或无生产用途的断言，不是完成度指标。真实冻结、弱网及设备存储仍由 #457 跟踪。

## 自动采集开销与 URL 边界复核

基线为 `master ca8d157`，本轮检查网络自动采集、离线记录读写、正文脱敏及页面包装的运行成本。

- 网络请求为 URL、breadcrumb query 和 span 名称重复调用 Core `parseUrl`，其中 collectUrl 自身解析两次；改为一次生成内部 `collectUrlParts` 并复用。仍由 Core 处理解析、名称与键过滤，不新增 URL 算法、公共配置或全局缓存；业务 URL、正文拒绝规则和传播白名单保持原输入。
- 复现畸形 `data:image/png?access_token=canary-token;base64,...` 与 MIME 区域 fragment：Core `stripDataUrlContent` 会留下这部分 MIME 字符串，原网络／资源性能 span 的名称和 `url.full` 仍包含 canary。裁剪正文之后再调用 Core `stripUrlQueryAndFragment`，过滤所有自动采集出口。复用并加强已有数据采集、真实 Core HTTP 与 Performance 回归，合并同一边界的 URL 输入，未增加测试文件。
- 评估了离线校验延迟还原 JSON／binary 的候选实现。同机 Node 24、七轮交错的受控对照中，30 条 16 KiB JSON 和 6 条 100 KiB 附件的整批读取中位耗时分别从约 4.4／7.9 ms 上升到 5.1／8.8 ms；输出 wire 一致，但没有足够证据支持增加校验模式和内部控制分支。撤回该候选，保留现有 Store、typed record、重试身份、TTL 和先提交后交付语义。

URL 处理的本机受控对照覆盖 credentials、重复 query 键、追加敏感键、坏编码、相对路径、文件协议、data／javascript 与空 URL。已测原有 URL 场景输出保持一致；畸形 data MIME 的 query／fragment 按上述隐私修复省略。这些测量用于判断改动取舍，不代表真实设备耗时或 Sentry 后台验收。

实际 npm beta.7 的 CJS／ESM 公开入口均复现上述 data MIME 泄漏；候选构建在原生、缺失与残缺 `URL` 三种宿主模式下，两个入口的事件、两条 HTTP span 与两条资源 span 均不含 canary，原始业务请求 URL 保持一致。最终检查通过：lint、源码与测试类型、77 文件／1331 测试及原覆盖率门槛（statements 98.72%、branches 95.62%、functions 99.23%、lines 99.44%）、SDK 三种产物、实际 tarball 消费与七平台 URL 降级、微信独立 bundle 和本地映射检查。测试数比上一轮减少 2，覆盖的坏 URL 场景反而增加。本轮修复属于 beta.7 之后的源码改动，尚未发包。

## 可选性能能力的失败隔离

基线为 `master c2387e4`。本轮沿着 owner 退休、共享包装、Performance 注册与告警输出检查降级行为，确认并修复三处实际问题：

- `observe()` 部分注册后抛错，原 controller 直到 client 关闭才解除；失败后的回调仍能产生 span。改为失败时立即清理 controller，先释放 owner，再尝试 `disconnect()`；解除同步触发回调或抛错时，回调仍不读取条目，也不生成遥测。错误事件和 HTTP 集成继续运行，不关闭整个 client。
- 宿主性能 API／observer 抛错时，错误路径的 `console.warn` 也可能不可用或抛错，导致 `init()` 失败。隔离这两处告警输出；公开 `getPerformanceManager()` 在宿主 API 失败时保留 `null` 回退，并只读取一次 `getPerformance`、保留宿主 receiver。
- FPS 的非法 `jankLevels` 本应回退单档阈值，但告警抛错会阻断 factory 构造与默认初始化。隔离该告警；真实 Core 最终汇总仍按单档 50ms 回退，保留真实 jank 数而不输出非法分档属性。

改动留在各自能力边界，没有增加全局吞掉 integration 异常的逻辑、公共配置、额外遥测管道或后台协议。复用并加强五个已有测试文件；修复前 Performance 的三个用例及 FPS 的五个用例失败，修复后通过，测试总数保持 1331。架构文档记录维护约束，用户性能指南只说明失败时仍可继续错误和请求监控。

实际 npm beta.7 的 CJS／ESM 公开入口各复现五个失败场景：监听部分注册、宿主 API 与不可用／抛错控制台组合，以及 FPS 非法分档与两种控制台故障。候选 CJS／ESM 在七平台受控宿主下的 70 个对应检查通过，最终各保留一个独立事件与一个 HTTP span，失败监听不产生性能 span。此证据来自安装包入口和宿主模拟，不是设备或 Sentry 后台验收。

本地检查通过：lint、源码与测试类型、77 文件／1331 测试及原覆盖率门槛（statements 98.73%、branches 95.61%、functions 99.23%、lines 99.44%）、SDK 三种产物、实际 tarball 消费与七平台 URL 降级、微信独立 bundle 和本地映射检查、文档站构建。本轮源码修复尚未发包，真实设备反馈继续由 #457 跟踪。

## 面包屑关闭边界与跨 client 归属

基线为 `master ab3dd9e`。本轮检查数据采集、生命周期与资源释放的交叉边界，复现了关闭过程中向共享 scope 写入旧面包屑的问题：console 参数的 `toJSON`／`toString` 或 `beforeBreadcrumb` 调用 `dispose()`／`close()` 后，原条目仍进入 Core isolation scope，随后出现在新 client 的事件里；格式化还会继续读取后续参数。对已关闭 client 手动调用 `addBreadcrumb()` 也会执行用户过滤回调并留下条目。

- 在 Core 公开 `beforeBreadcrumb` 回调前后使用既有 lifetime 采集门禁，关闭后不执行用户回调，回调中关闭后返回的条目丢弃；同步 finalizer 仍可生成有效面包屑。回调执行使用现有同步临界区，拒绝在其中重入 `init()`。没有覆写 protected 方法、改写 Scope 或另建 breadcrumb 管道。
- console 按安装时的 client 检查当前绑定、启用状态及自动采集权限；在每个参数与 JSON／String 用户代码边界重新检查，退休后不读取后续参数或执行额外的字符串回退。观测仍不改变原 console 的 receiver、参数、返回身份和业务异常。
- 加强已有关闭、同步收尾、重入和正常 console 回归，新增两个关闭方式的真实 Core 用例，共覆盖八种中途退休组合。修复前五个用例失败，修复后通过；正常记录、返回 `null` 的过滤和同步收尾保留正向对照。关闭不自动清空此前已记录的面包屑，官网配置指南说明了关闭与显式清空的区别；README 的接入 API 未变，无需增加维护历史。

实际 npm beta.7 的 CJS／ESM 入口共 20 个对照场景均复现问题。候选构建及实际候选 tarball 在七平台受控宿主下，CJS／ESM、五种边界、两种关闭方式的 140 个检查全部通过，最终新 client 事件没有旧条目。证据来自公开入口、真实 Core envelope 和宿主模拟，不是设备或 Sentry 后台验收。

本地检查通过：lint、源码与测试严格类型、77 文件／1333 测试及原覆盖率门槛（statements 98.71%、branches 95.60%、functions 99.24%、lines 99.44%）、SDK 三种产物与实际包消费、微信独立 bundle 和本地映射检查、文档站构建。本轮源码修复尚未发包，真实设备反馈继续由 #457 跟踪。

## 请求快照与日志指标的晚到数据

基线为 `master 9c26592a`。本轮从公开入口追踪请求字段、Core 属性转换、批处理调度和关闭门禁，固定对照官方 `11.4.0` 的 Browser、Node、Deno、Cloudflare 与 Core 源码；取舍和直接上游链接补入[官方 SDK 对照](../sdk-official-practices.md#生命周期和晚到批次)。

| 确定问题 | 复现与修复 |
| --- | --- |
| 属性转换在采集回调之后关闭 client，Core 重建批处理资源 | Logs／Metrics 的属性 getter 在 `beforeSendLog`／`beforeSendMetric` 之后调用 dispose；之后 Core 入 buffer，再创建 5000ms timer。属性 getter 调用 close 后立即 flush，晚到条目还会发送。补守 `afterCaptureLog`／`afterCaptureMetric`，使用公开 flush 排弃，仅屏蔽 `log`／`trace_metric` 交付；同步 finalizer 和已有异步错误保留，close 通知不重复，不访问私有 buffer。 |
| 请求包装丢失额外参数 | 宿主接收到的第二、第三参数消失，观测失败透传也受影响。改为保留完整参数数组；正常观测、失败降级和零参数调用均保留 receiver、task 和业务异常，只执行一次原请求。 |
| 字段多读导致观测与实际发送不一致 | URL getter 第一次返回白名单域名、第二次返回其它域名，追踪头却注入到第二个域名；method、data、header 和 success getter 也多次读取。单次快照同时用于白名单、脱敏、span、回调包装与宿主发送，补齐相关非枚举／继承字段，保留可枚举 Symbol 与 `__proto__` 数据字段。无法读取时透传原 options。非字符串 URL 不根据其可能变化的转换结果放行头或正文。 |
| 响应 getter 中退休后仍读后续字段 | statusCode 最多读三次，data 读两次；读取期间关闭 client 后仍可能继续读备用 headers／errorMessage。改为单读字段，并在用户代码边界检查活动状态。响应正文开关和业务 success／fail／complete 仍保留原语义，不能把观测退休变成业务回调取消。 |

已发布 npm beta.7 的 CJS／ESM 两个公开入口在九种边界的 18 个对照检查中均失败，包含晚到 `log`／`trace_metric` 的实际 envelope。候选构建及实际候选 tarball 在七平台受控宿主下，两个入口各九种边界的 126 项检查全部通过；正常白名单／白名单外请求、已接受事件排空和原业务调用有正向对照。证据来自公开安装包、真实 Core payload 和宿主模拟，没有新增真实手机或目标 Sentry 后台验收。

优先强化已有日志／指标、同步 finalizer、响应退休、请求降级和特殊输入用例，只新增两项独立测试定义，总数从 1333 到 1335。没有降低覆盖率门槛、排除新增代码或复制 Core 的批处理引擎。README 的接入 API 和版本未变；架构记录维护约束，官网只澄清处理过程中关闭 client 的用户行为。本轮修复尚未发包，真实设备反馈继续由 #457 跟踪。

Proxy options 的自有字段按实际 descriptor 复制，不额外依赖可能返回不同结果的 `has` trap；继承的已知字段才检查存在性。快照回归同时检查普通、非枚举、继承和 Proxy 输入，防止候选适配自身改变业务参数。

最终资源复核发现候选实现新增的门禁闭包仍持有 client／lifetime：即使 OwnerToken 已释放，宿主保留未完成请求的回调时，退休 client 仍不可回收。公开包的 Node GC 对照中，beta.7 不保留、修正前候选保留；改为随 owner release 清空两个引用后，候选不再保留。该修正属于候选审查，不计为已发布 beta.7 的缺陷，也不是对目标设备 GC 时机的承诺。

最终本地检查通过：lint、源码与测试严格类型、77 文件／1335 测试及 shuffle、原覆盖率门槛（statements 98.73%、branches 95.63%、functions 99.24%、lines 99.45%）、SDK 三种产物、publint 与实际包消费、微信独立 bundle 与本地符号化、文档站构建。Core 及其它依赖版本未改。

## 函数包装透明性与诊断故障

继续对照固定的官方 Core／Browser `11.4.0` 源码，基线为 `master 7bce47e3`，重点检查函数包装、集成装配与可选诊断对业务调用和原事件的影响。直接上游链接与没有照搬官方 fill 的原因见[官方 SDK 对照](../sdk-official-practices.md#函数包装与运行时降级)。

| 确定问题 | 修复与验证 |
| --- | --- |
| 共享 wrapper 丢失函数契约 | 普通闭包丢失原函数 name／length、非枚举和 Symbol 扩展；默认 FunctionToString 无法识别未标记 wrapper。复用一个 Proxy apply helper，保留属性及动态读写，虚拟提供原函数标记，遵守冻结／不可配置属性不变量；不写原函数或其 prototype。第三方重包迁移与按 client 退订仍沿用现有状态。 |
| App 注册改变业务调用 | 原独立包装器截断额外参数，并把零参数或显式 undefined 改为 `{}`。App 入口复用 helper，完整转发 receiver、参数、返回值与异常，生命周期 before／after／flush 顺序不变；冻结定义和退休 wrapper 有正向回归。 |
| 诊断故障丢弃原事件 | 可选 Debug ID alias 不可读且 debug 告警抛错时，原消息被 Core 丢弃。告警独立容错，真实 Core 最终 envelope 仍含原 event ID／message。未复制 Core 映射缓存或事件管道；不可读的 Core 全局 map 仍不属于这项修复保证。 |

函数扩展名为 `apply` 时，直接调用 `original.apply()` 会误调用扩展属性。当前 master 的请求参数修复引入了这一回归：实际 beta.7 两入口的同一探针均通过，`7bce47e3` 实际 tarball 均失败。相关原函数转发改用 Reflect.apply，并强化七平台已有契约测试；该请求函数回归不能归为已发布 beta.7 缺陷。进一步调用链复核还确认已有 Page、Console、timer 和业务回调转发存在同类遮蔽，均改用 Reflect.apply，并强化已有真实 Core 用例。

公开安装包对照中，已发布 beta.7 的两个入口在九种场景的 18 项检查中失败 16 项（请求函数 `apply` 两项正常）；修复前 master 同样 18 项全部失败。最终实际候选 tarball 的 CJS／ESM、七平台、十一种场景共 154 项全部通过，覆盖扩展读写、源码字符串、App 参数、诊断故障、冻结原函数、缺 Proxy 降级，以及请求、Page、Console、timer 和业务回调的 `apply` 遮蔽。证据为公开入口、真实 Core 事件和受控宿主，不是手机或目标 Sentry 后台验收。

缺 Proxy 时普通函数继续包装；带自有／继承扩展或不可检查的函数保持原样并跳过该自动观测点，避免快照复制破坏框架更新。平台 transport 仍可用；不把一项可选观测失败扩大为初始化失败。

主要强化现有 App、fill 与七平台契约测试，只新增三个独立定义（debug 的两个参数合计四个用例），总数由 1335 到 1339。lint、严格类型、77 文件全量 coverage／shuffle、SDK 三种产物、publint／实际包消费、微信独立 bundle 与本地映射、官网构建全部通过。覆盖率门槛未改：statements 98.71%、branches 95.69%、functions 99.25%、lines 99.45%。架构、官网平台降级说明与维护者对照记录已更新；README 安装及公共 API 未变。本轮未发 npm，真实设备反馈继续由 #457 跟踪。

## 官方 SDK 对照的阶段验证记录

以下保留 beta.6 发布后与 #473 整合时的验证证据；当前设计理由统一见[官方 SDK 对照](../sdk-official-practices.md)。

### beta.6 发布后的对照

已完成固定上游源码阅读；两处初始缺陷分别已有公开 CJS 传播探针和真实 Core 最终事件的 red 证据。已发布 beta.6 的 CJS/ESM 两个新场景共四次精确失败，当前源码构建的实际安装包同一场景全部通过：

| 验证项                                                                    | 结果                                                                                                                        |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| ignored HTTP child：父 trace 采样、无父 ignored segment、W3C 与既有请求头 | 三条真实 Core 回归通过；实际 CJS/ESM 两种 W3C 配置、有父／无父控制及业务对象身份均通过                                      |
| userInfo：错误／消息最终事件、显式业务 IP、Session 不新增自动 IP          | 九条真实 Core 回归通过，含冻结配置、默认值、显式底层覆盖及 getter 原错误；实际 CJS/ESM error 场景通过                       |
| lint、typecheck、单测及覆盖率检查                                         | lint、源码／测试 typecheck 通过；76 文件、1302 测试全通过；语句 98.72%、分支 95.55%、函数 99.23%、行 99.44%，保留原门槛     |
| 构建、实际包 CJS/ESM 消费与行为门禁                                       | CJS/ESM 各 19 场景通过；七平台各两种 URL 能力模式、UMD、68 个导出及类型入口通过；微信 bundle 与本地符号化通过；官网构建通过 |

本次没有运行上游完整 suite，没有新增实际 Relay 接收或真机验证。源码／协议一致性、最终本地 payload、后台处理和目标设备行为是不同证据，不能互相替代。真实用户反馈仍由 [#457](https://github.com/lizhiyao/sentry-miniapp/issues/457) 跟踪。

### 与 #473 整合后的复核

在 #473 合入 `master 86c476a` 后，#472 同步最新 master，保留 async-stacktrace、error-infer-ip、ignored-http-parent-propagation 三个新增场景。此前的 1302／19 和 #473 的 1325／18 是各自独立阶段的结果；组合门禁为 CJS／ESM 各 20 个独立进程场景。

测试增量按实际 Vitest 收集复核：1292 → 1335（+43，约 3.3%），来自 18 个测试定义，其中 12 个参数化。FPS 14 例、栈格式 13 例是不同输入边界，不能理解成新增了 43 个独立问题；SDK、client 和 consent 的断言强化没有增加数量。源码、最终 Core envelope 与安装包分别保护解析、管道和构建入口，按这些接缝判断是否重复，不以覆盖率或数量代替行为。

独立审查删除了一段低价值断言：在最终 frame 已精确检查后，用手写 Source Map 再查询固定坐标只验证 fixture，不能额外检出 SDK 回归。两个有／无 Error header 的路径与 Debug ID 用例保留；实际生成 JS/map 的本地映射由现有微信和框架产物脚本检查。测试准则补入 CONTRIBUTING 与 AGENTS，要求优先强化已有用例、参数化独立边界并避免 fixture 自证。

组合后的 lint、严格源码／测试 typecheck、完整 coverage 与 shuffle 均通过：78 文件、1335 用例；覆盖率为 statements 98.72%、branches 95.56%、functions 99.23%、lines 99.44%，95.5% 分支门槛保持。当前机器的完整 coverage／shuffle 分别约 3.2／3.9 秒，这只是单次本地观测，不承诺所有 CI 环境的耗时。

标准构建、publint、真实 tarball 的七平台 × 两种 URL 模式、UMD、68 个导出、类型入口，以及 CJS／ESM 各 20 个行为场景通过；微信独立 bundle 的加载／本地映射与官网构建通过。组合复核没有新增手机、目标 Relay 后台或 npm 发布证据。

## Reflect 能力缺失与文档职责复核

基线为 `master 97c31e72`。用户提出小程序／小游戏的 Reflect 兼容性后，使用该基线的实际 CJS 产物，在导入 SDK 前移除 Reflect，复现业务请求抛出 `Cannot read properties of undefined (reading 'apply')`。这是能力缺失模拟，尚无特定设备故障证据。官方环境资料和降级理由集中在[官方 SDK 对照](../sdk-official-practices.md#函数包装与运行时降级)。

原函数委托统一使用 `Function.prototype.apply.call`，保留自有 `apply` 扩展的调用契约；client hook 也不再要求 Reflect.apply。透明代理仅在 Proxy 和 Reflect.get 可用时安装，get 方法单次读取并持有，读取或创建失败只跳过该观测点。普通函数在缺代理能力时回退包装，扩展函数保持原样。请求快照在 Reflect.ownKeys 不可用时通过 Object API 取得自有字符串与 Symbol 字段，不安装全局 Reflect／Proxy polyfill。

强化已有 instrumentation 和真实 Core 请求快照用例，覆盖缺少／不完整 Reflect、不可读 get、Symbol 扩展、字段单读和完整业务参数；未增加测试定义或 Vitest 用例数量。实际 tarball 的 CJS／ESM 入口，在七个小程序宿主及微信／抖音小游戏模拟中，分别验证 Reflect 缺失、缺 get、缺 apply、缺 ownKeys，以及普通／带扩展函数，共 144 项全部通过。检查业务 receiver、完整参数、原异常、回调、task、错误／日志／指标／span 最终 envelope 和退休后的函数恢复；扩展函数降级时确认自动 HTTP 观测跳过，手动遥测仍工作。

现有安装包消费门禁增加 Reflect 缺失／不完整模式：七平台 ESM、微信 CJS 及无 Reflect 的 UMD 完成初始化、请求和上报验证；保留 CJS／ESM 各 20 项生命周期行为及类型检查。lint、严格类型、77 文件／1339 用例的 coverage 与 shuffle、SDK 构建、微信独立 bundle／本地映射和官网构建均通过，覆盖率门槛不变：statements 98.71%、branches 95.71%、functions 99.25%、lines 99.45%。这些检查不替代真实设备或目标后台验收，也没有新增 npm 发布。

架构与官方 SDK 对照只说明当前实现及理由，阶段复现与验证数字移入本审查记录；README 与官网删除重复的 beta 修复历史，保留影响用户选择的发布通道、后台要求和迁移说明。配置页标题保留原链接锚点，避免已有链接失效。

## 标准运行时 API 与注释职责复核

基线为 `master e1d77be9`。以该提交的实际 CJS 包作受控对照：正常宿主完成错误、日志、指标、span 和附件发送；导入前分别移除 Object.fromEntries、Object.entries／values、Promise.allSettled、Promise.finally、globalThis 或 Array.includes 时，初始化或 flush 失败。TextEncoder 为 null 或只有构造器空壳时，带附件的 flush 返回失败。这些是能力缺失复现，不能据此声称某个具体手机型号已经发生故障。

对照精确固定的 Core 11.4.0，其集成去重、属性转换、事件准备和 buffer drain 确实依赖这些标准方法；仅替换 sentry-miniapp 的调用不能保护 Core 路径。入口改为按需内联 core-js 3.50.0 的六个模块，先于 Core 补齐 globalThis、Array.includes、Object.entries／values／fromEntries 和 Promise.allSettled。Promise 构造器保持宿主身份；自身 flush 改用成功／失败两条 then 分支清理，不另补 finally。迭代、getter、Symbol／`__proto__` 和 thenable 语义交由成熟标准库维护，不建立第二套实现。core-js 全局模块的共享注册及函数源码标记属于此取舍，未引入完整 Promise 或 ES5 支持。

参考官方 React Native SDK 的 Core 编码接缝，TextEncoder 检查构造、返回类型及中文、补充平面字符和孤立 surrogate 的 UTF-8 字节；失败时注册现有公开编码回退，保留已有 singleton，不替换全局编码器。强化已有 codec 用例覆盖空值、空壳、构造／encode 抛错、错误类型／长度／字节；flush 拒绝测试从整体 mock client 改为真实 Core 经过 transport 的失败，dispose 用例同时检查没有 finally。测试定义和总数均未增加。

实际 tarball 的 CJS／ESM，在七个小程序宿主和微信／抖音小游戏中，分别检查标准能力、八种缺失／空壳、Core 的 crypto／performance 缺失回退以及多能力同时缺失，共 198 项通过。检查真实最终 event／log／metric／span／attachment 发送、中文二进制字节、待完成宿主请求、宿主 Promise 身份及 dispose；小游戏场景显式断言识别结果。各平台的模拟请求均声明支持二进制，不改变生产 transport 默认能力。新增依赖后还重跑 Reflect、函数扩展和业务透明性组合，144 项通过。长期消费门禁扩展为七平台 ESM × 六种运行时模式、微信 CJS 与缺少标准方法的 UMD，并继续保留各 20 项 CJS／ESM 行为场景及类型入口检查。

相同构建配置的 tarball 对照：CJS gzip 从 71,107 增至 77,612 bytes，ESM 从 80,741 增至 87,692 bytes；用约 6.4／6.8 KiB 的代价减少标准库自实现和应用配置依赖。产物内联这些模块，core-js 仅作精确固定的构建依赖，MIT 声明随包提供。基础 Promise、Symbol、Map／Set、WeakMap／WeakSet 与 typed arrays 仍是宿主前提。

源码注释改为说明当前优先级、字段回退和统计规则，移除开发模式残留及类型迁移历史；退休 client／持久化记录等当前时间归属仍按必要性解释。README、官网、架构与官方对照分别维护接入边界、实现理由和审查证据，不把复现过程堆进用户配置页。本轮不新增 npm 发布或真实设备／后台结论。

验证通过：lint、严格类型、77 文件／1339 用例的 coverage 与 shuffle、SDK 构建、微信独立 bundle／本地映射及文档站构建；覆盖率门槛不变，statements 98.71%、branches 95.71%、functions 99.25%、lines 99.46%。

## 标准兼容层复用与声明复核

基线为 `master f4626a3`（#485）。以其实际 CJS 包删除原生 URLSearchParams 后作对照：迭代期间删除 `b` 仍读到旧条目，forEach 的 thisArg 丢失，不完整 pair 与 Symbol 值被接受。替换后，迭代读取当前条目，receiver 保留，非法输入按 TypeError 拒绝。

删除 320 行 `polyfills.ts`：String.prototype.isWellFormed／toWellFormed 交给 core-js 按需模块；URLSearchParams 使用同版本 core-js-pure 的公开入口及其能力检测，保留正常原生构造器。SDK 不再维护另一套 String 修复、表单编解码、查询参数迭代与全局对象发现算法。精确依赖及版本补丁以 package.json／yarn.lock／.yarn/patches 为准，所有选中模块继续内联，生产消费不需要安装 core-js。

成熟实现也经过边界复核。未修补的 pure URLSearchParams 模块会读取 fetch／Request／Headers；缺少完整 URL 且 Headers／Request 可调用时，会写 Request.prototype.constructor，冻结该原型时直接导入失败。最小 Yarn patch 在 pure 模式跳过这段无关 transport 探测与包装。该版本对原始孤立 surrogate 的输入转换还不完整，补丁在参数输入处先执行同库 ToString，再复用公开 String.prototype.toWellFormed 完成 USVString 转换，保留 null／undefined 键值的字符串语义与 Symbol 拒绝，避免替换后 get／迭代与已有规范化行为不同；解析、百分号编码、排序与迭代算法仍由上游维护。可空值对照采用 SDK endpoint 所用的 record 输入及额外 pair 一致性检查，不把宿主对整个 null 构造参数的差异误判为 SDK 故障。真实包检查同时约束原生身份、冻结原型、不可读浏览器 API、Unicode 键值与最终 wire。升级依赖时须复核上游是否修复，并移除已无必要的补丁。

保留的共用 UTF-8 标量转换服务于 Core 编码回退和无需分配编码结果的字节预算，core-js 不提供 TextEncoder。精确 ArrayBuffer 复制是宿主请求能力适配，离线 codec 的类型、长度、规范化 base64 和预算校验属于存储协议；不能用宽松全局 polyfill 替换这些约束。Babel generator 转换也仍必要：实际产物检查发现，Vite 降级 async 时会生成 generator，源码没有 generator 并不足以删除转换。

删去自实现的细碎算法和全局 mock 测试，保留启动装配与真实 Core 日志的边界测试；String 缺失、原生／空壳能力检测在实际包的独立进程／UMD realm 验证，避免 CommonJS 依赖缓存影响重复安装判断。容量 worker 的独立 TS 编译与仓库 esModuleInterop 配置对齐。现有 transport 超时用例强化重复 shutdown／撤回的幂等清理，验证没有额外请求、abort 或残留 timer。总数从 1339 降到 1276，覆盖率门槛及统计范围不变。

THIRD_PARTY_NOTICES.md 保留安装包中实际内联的 Core、core-js／core-js-pure 和 Babel helpers 完整 MIT 声明。文件名不是许可证要求，保留声明内容才是；不列仅用于构建且未进入运行时的工具依赖。构建在最终压缩后把同一份声明追加到每个独立 JS 尾部，避免压缩删除且不移动现有 source map 位置；npm 包和单文件产物均有声明，实际 tarball 检查比对所安装依赖的 LICENSE。独立小程序 bundle 的原始异常映射也通过验证。

最终 tarball 的 CJS／ESM 在七个小程序宿主和微信／抖音小游戏上运行 12 种标准／缺失能力组合，216 项通过；真实最终 event／log／metric／span／attachment、孤立 surrogate 日志、附件字节、异步请求排空与 dispose 均有检查。Reflect、扩展函数与业务透明性矩阵重跑 144 项通过。长期消费检查覆盖七平台 ESM × 10 种模式、微信 CJS、缺少标准方法的 UMD、68 个类型／导出入口与每种 CJS／ESM 入口各 20 项公开行为场景。

相同 gzip 设置的实际包对照：CJS 从 77,612 增至 84,118 bytes，ESM 从 87,692 增至 94,914 bytes，约增加 6.4／7.1 KiB；这是复用成熟实现、隔离宿主副作用并携带完整声明的体积代价。该取舍不等同于完整浏览器平台或任意 ES5 引擎支持。

验证通过：immutable 安装、lint、严格类型、77 文件／1276 用例的 coverage 与 shuffle、SDK／微信 bundle／本地映射和文档站构建。覆盖率为 statements 98.72%、branches 95.66%、functions 99.20%、lines 99.44%。本轮不新增 npm 发布、设备或后台验收结论。

## 查询参数依赖与宿主探测复核

基线为 `master be97e52`（#486）。重新对照 Browser 11.4.0、React Native 初始化及四类替代库，具体版本、行为输入和选择理由见[查询参数依赖取舍](../query-runtime-decision.md)。未修补的 core-js-pure 3.50.0 仍能复现冻结 Request 原型时导入失败及孤立 surrogate 输入保留原值；轻量候选存在解码／类型转换差异，完整 WHATWG 或 React Native 专用库需要额外运行时适配。因此保留限定范围的依赖补丁，未复制查询参数算法。

实际 CJS 基线还复现两项宿主边界缺陷：完整 URL 缺失且正常 URLSearchParams 属性不可配置时，启动尝试覆写并抛错；完整 URL 可用、查询构造器缺少 keys() 时，不完整构造器会继续被保留。修复后，pure 入口只提供独立回退，不再探测完整 URL；`coreCompat` 按 Core 使用的 record／pair／字符串输入选择宿主能力。正常构造器保持身份和只读属性，不完整构造器及不可读 getter 使用独立回退。宿主请求、原型及无关浏览器 getter 保持原行为。

加强现有启动测试与实际包检查，用例数仍为 1276；七平台 ESM 检查从 10 种扩展至 13 种宿主模式，增加正常独立查询能力、只读构造器及缺少 keys() 的部分实现。CJS 对应模式、独立 UMD、68 个导出／类型入口和各 20 项公开行为场景通过。最终 tarball 的七个小程序及微信／抖音小游戏、12 种能力组合、CJS／ESM 共 216 项遥测与生命周期探针全部通过。

同设置 gzip 对照 #486 实际包，本轮 CJS 增加 158 bytes、ESM 增加 193 bytes。已通过 immutable 安装、lint、严格类型、coverage／shuffle、SDK 构建、微信独立 bundle／本地映射和文档站构建；覆盖率为 statements 98.72%、branches 95.67%、functions 99.20%、lines 99.44%。本轮没有新增 npm 发布、真实设备或后台验收结论。

## 查询参数补丁的必要性复核（2026-10-11）

基线为 `master 34a1756`（#487）。检查实际 ESM／CJS 产物，Core 的 URLSearchParams 使用路径为 endpoint record 编码，以及网络 span 经 `getHttpSpanDetailsFromUrlObject` 的字符串参数过滤；requestDataIntegration 没有装配／重导出，也不在产物中。pair 输入属于额外行为一致性检查，不能写成 SDK endpoint 或必用的 Core 路径。

从 `v1.20.4` 提取生产 polyfill，以真实 Core 11.4.0 执行普通 DSN endpoint 和 `safe=a+b&token=secret&dup=1&dup=2` 的 span 查询过滤，二者通过。Core 10.74.0 的 endpoint 同样使用 URLSearchParams record；不能将更换回退实现表述为 Core 升级本身的必然要求。旧实现的独立输入标准差异与普通 SDK 上报故障分别判断。

当前保留小范围依赖补丁，未修改运行时代码或增加测试用例。宿主隔离是采用该依赖后的适配要求；USVString 是已有输入行为一致性保护。冻结原型、不可读 getter 等证据来自模拟宿主，未声称设备故障复现。长期选择按实际调用、宿主副作用、体积和维护成本复核，不因候选未通过所有构造器探针就宣称其必然无法用于 SDK；详见[查询参数依赖取舍](../query-runtime-decision.md)。

本轮 lint、1276 项现有单测和文档站构建通过；未新增 SDK 构建、发布、后台或设备验收结论。

## 启动检测与属性安装复核（2026-10-11）

基线为 `master 9f156fe`（#488）。实际 CJS／ESM 包在两类模拟宿主中均于导入时抛 `Cannot redefine property: URLSearchParams`：一类构造器支持 Core 必用的 record 编码与字符串 keys()，但不支持 get()／pair 输入且属性只读；另一类缺必用方法，但属性不可配置、可写。前者经真实 Core 11.4.0 的 endpoint 与带空格／敏感参数／重复键的查询过滤对照能够工作，故不能将完整构造器标准行为设为启动前提；后者可依法更新属性值，安装器不应强行放宽 configurable。

能力选择只保留实际 SDK 路径需要的 record 编码与参数名称解码，覆盖百分号、加号空格和正常 Unicode 名称。移除 pair、get()、孤立 surrogate 和非法 UTF-8 值等启动探针；这些额外行为继续在回退实现的独立消费检查中验证。已有数据属性安装回退时保留 configurable／writable，可配置的不可用 getter 转为可写数据属性；必需能力不可用且属性完全不可改写的宿主仍须由环境补齐，不吞掉安装错误。依赖补丁未扩大，也未新增标准库算法。

强化现有启动用例，用例数仍为 1276；CJS 增加两种对应属性组合，七平台 ESM 消费检查由 13 种扩展至 15 种宿主模式。只满足 Core 需求的只读构造器保持身份，最终 HTTP span 的 `url.query` 正确解码筛选并省略敏感值；不可配置但可写的空壳能够安装回退，属性约束保留。最终实际 tarball 在七个小程序及微信／抖音小游戏、两个入口和两种新增组合的 36 项遥测检查全部通过，覆盖错误、span、Logs、Metrics 和二进制附件。

lint、严格类型、coverage、SDK 构建／实际包消费、微信独立 bundle／本地映射和文档站构建通过；原覆盖率门槛保持，statements 98.72%、branches 95.68%、functions 99.20%、lines 99.44%。本轮为模拟宿主与真实 Core／安装包验证，未新增发布、设备或目标 Sentry 后台证据。

## 人工追踪头归属复核（2026-10-11）

基线 `master bf8e1a4` 的实际 CJS 包可复现：请求手动指定 trace A 的 `sentry-trace` 或 `traceparent`，SDK 又添加本地 trace B 的其它标识／baggage，同一请求的传播上下文不一致。对照固定 Core 11.4.0，Browser XHR 已有 sentry-trace 时整体跳过注入，fetch 则逐项补齐；本 SDK 选择整组由调用方管理，并对 W3C 标识采用同一保护。此取舍及上游源码见[官方实践](../sdk-official-practices.md#请求观察与-trace-传播)。

请求已有任一 trace 标识头时保留原 header／headers，头名不区分大小写；本地 HTTP span 和面包屑继续采集。仅有第三方 baggage 时仍正常自动传播；自动标识与最终请求 span 对齐。强化现有 mock、真实 Core 与实际安装包场景，未增加 Vitest 用例总数（仍为 1276）。最终 tarball 的七个小程序及微信／抖音小游戏模拟环境、CJS／ESM 共 18 组、108 次请求通过；检查冻结输入、回调 receiver／返回值／调用次数，以及最终请求 span。

lint、严格类型、全量 coverage、SDK 构建／实际安装包消费、微信独立 bundle／本地映射和文档站构建通过，原覆盖率门槛保持。本轮未增加 polyfill 或依赖补丁；实际产物没有装配 Core 服务端请求体捕获或 envelope 解码路径，不能据上游文件中的 TextEncoder／TextDecoder 用法扩张本项目的兼容范围。以上为模拟宿主证据，未新增 npm 发布、设备或目标 Sentry 后台验收。

## 自动 Session 创建的重入归属复核（2026-10-11）

基线为已发布的 `v2.0.0-beta.8`（tag `7d995c86`，官方 npm tarball SHA-256 `b52bc68edee6c19020129d95c3fd6ddca089866b81b8633f645f391532bf1653`）。实际 CJS／ESM 入口均复现用户字段 getter 中嵌套 show 创建两份会话；hide 或 dispose 发生后，原创建仍可能向共享 scope 提交会话。App 路径的读取中 init 还能替换 runtime，旧操作随后写入共享 scope。另以 Core 公开 scope 监听器同步触发 hide，两种入口均发送两次 `exited`，可能重复累计 Release Health 终态。这些是受控同步回调的复现，未认定为具体设备故障。

创建处先登记操作身份，复用现有同步临界区，用户读取后复查 client 与操作归属；hide／退休取消未提交的操作，finally 释放身份。提交 scope 会同步通知监听器，故初次 capture 前还需复查是否仍拥有该会话，监听器已结束的旧会话不再发送。hide 后嵌套 show 可以创建新的有效会话。仍使用 Core 的用户合并、makeSession、captureSession 和 closeSession，不新增 Session 状态算法、平台 API 或依赖补丁；官方源码与职责理由见[生命周期对照](../sdk-official-practices.md#生命周期和晚到批次)。

只新增一个真实 Core 测试定义，组合用户读取中的 show／hide／hide-show／dispose／init／抛错，以及 scope 通知中的 hide／hide-show；强化已有原生首会话退休测试。实际包增加一个公开行为场景，CJS／ESM 各由 20 增为 21；它同时检查业务回调、Session 最终 payload 和原生首会话取消，保护安装入口这一不同接缝。全量为 77 文件／1277 用例，coverage 门槛不变：statements 98.72%、branches 95.70%、functions 99.20%、lines 99.44%。

修复候选 tarball 经七平台 App／原生入口的 CJS／ESM 复核通过；另在七个小程序原生通道和微信／抖音小游戏原生通道的 18 个独立进程中验证五类用户读取动作，全部通过。宿主通道选择也有断言。旧发布包的 scope 通知结果为 `exited, exited`，候选为单次 `exited`；后续 show 和新 SID 均恢复。候选仍沿用开发版本号 beta.8，不能据此当作已发布 beta.8 的修复。

lint、源码／测试严格类型、全量 coverage、标准构建／真实 tarball 消费、微信独立 bundle／本地映射及官网构建通过。本轮未新增 npm 发布、真机或目标 Sentry 后台证据；用户设备反馈继续由 [#457](https://github.com/lizhiyao/sentry-miniapp/issues/457) 跟踪。

## Core 会话发送回调与关闭交错复核（2026-10-11）

基线为 `master c2b5a3d`（#492）。该基线和官方 npm beta.8 的实际 CJS／ESM 包均复现：`beforeSendSession` 中同步 hide 或 close，发送同一 SID 的两次 `exited`；`beforeEnvelope` 中发生 close，先发送 `exited` 再发送 `ok`，两条均带 `init: true`；transport 的同步发送回调中 close 虽保留状态次序，却仍发送两次 `init: true`。这些是受控回调证据，不归因为特定设备或 Core 升级独有缺陷，也未以本地 payload 推断后台实际计数。

对照固定 Core 11.4.0 的公开捕获顺序：beforeSendSession → 创建 envelope → sendEnvelope／同步 transport 回调 → 更新 init。Client 在现有 captureSession／emit 接缝按 Session 对象记录同步操作。序列化前的嵌套捕获合入当前发送；序列化后的嵌套捕获等当前 Core 调用完成再捕获，沿用 Core 的 init 更新和状态算法。另一份 Session 可独立发送；finally 释放操作，dispose 或预算耗尽后停止追加。候选在发送前回调中只发一次 exited，在 envelope／transport 回调中依次发送 ok(init=true)、exited(init=false)，close 的 transport drain 能看到完整收尾。

强化已有 Session hook 故障及微信／抖音原生 Session 用例，未新增测试定义，总数保持 77 文件／1277 用例。覆盖三种同步回调时机下的 hide、hide-show、close、dispose，抛错后同一对象重试、手动嵌套捕获合并与正常独立更新，以及真实 Core 错误更新中的原生 hide／自动 flush。检查 SID、终态次数、init、错误计数和 drain 时数据，而非仅断言 mock 被调用。

实际包的公开行为场景保持 CJS／ESM 各 21 个，扩展现有 Session 场景覆盖上述发送与原生错误更新。七平台两种入口复核通过；另在七个小程序及微信／抖音小游戏原生通道的 18 个隔离进程中执行 216 项发送回调动作，全部通过，通道选择与新会话恢复也有断言。所有矩阵为模拟宿主；没有新增真机或目标后台证据。

lint、源码／测试严格类型、全量 coverage／shuffle、SDK 标准构建／实际包消费、微信独立 bundle／本地映射及官网构建通过。覆盖率门槛保持，statements 98.73%、branches 95.72%、functions 99.20%、lines 99.44%。本轮没有发布新 npm 版本，架构和官网只描述当前行为与理由，设备反馈继续由 #457 跟踪。

## 在途请求取消与重新授权复核（2026-10-11）

基线为官方 npm `2.0.0-beta.9`（tag `09efe04a`，tarball SHA-256 `6da23727b9763593f298246b47b3e5cb5be50f48f1dc259cdab93908153974f8`）。实际 CJS／ESM 包在宿主 request 调用内同步撤回再重新同意时，原 task 返回后没有收到 abort，同一事件已进入 Core 离线重放；持续撤回的对照能够取消原 task。API getter 中发生同一授权交错时，已经取消的发送仍会启动，随后同一 event ID 再重放一次。这是受控宿主回调证据，未归因为特定设备、Core 升级独有缺陷或后台重复计数。

transport 为每个请求保留取消决定。API 读取后发现该请求已取消就不启动；宿主调用中取消则在返回 task 后仍尝试 abort，立即重新同意不能消除原决定。原 Promise 的一次性结算、超时清理、Core network_error 计数和唯一 offline 层保持原职责；没有新增平台 API、依赖补丁、重试或持久化算法。缺少或抛错的 abort 仍不能保证物理请求停止，整体发送与缓存保持 best-effort。理由及固定 Core 源码见[官方实践](../sdk-official-practices.md#生命周期和晚到批次)。

强化既有真实 Core 同意用例，覆盖 task 返回前取消、abort 触发 fail／抛错、API getter 取消、原请求迟到成功／失败，以及最终重放事件、缓存删除和单次 client report。强化既有支付宝／钉钉冻结宿主实际包场景，同时保护 httpRequest receiver、原生业务方法和对象式 Storage；CJS／ESM 各仍为 21 个场景。未新增 Vitest 测试定义，全量仍为 77 文件／1277 用例。

七平台、两种入口和两类回调时机的独立进程矩阵中，发布基线的 28 项均复现取消缺口，候选的 28 项均通过；另有 CJS／ESM 各一项持续撤回对照。检查实际 request／httpRequest 选择及相同 event ID 的最终 envelope；原请求调用中取消会尝试 abort 一次，API 读取中取消不启动原请求，缓存由 Core 重放后移除。关闭／dispose、离线失败与存储故障、策略／目标／owner 替换的 136 项相关现有回归通过；这一复核范围没有发现额外可复现缺陷。

lint、源码／测试严格类型和全量 coverage／shuffle 通过；覆盖率门槛不变，statements 98.73%、branches 95.72%、functions 99.20%、lines 99.44%。SDK 构建、候选 tarball 实际 npm 安装后的七平台 × 15 能力模式／UMD／68 个类型导出／公开行为消费、微信独立 bundle／本地映射及官网构建通过。候选仍沿用开发版本号 beta.9，不能当作已发布 beta.9 的修复；本轮未新增 npm 发布、设备或目标后台验收，#457 保持用户反馈跟踪。

## beta.10 未处理 Promise 拒绝的来源复核（2026-10-11）

基线为官方 npm `2.0.0-beta.10`（tag 提交 `57441dba710cef2965c4bf67bf1a107b8b3e62fd`，tarball SHA-256 `3dc6424f3b32d3465d184c714901c8804a638ec60d019240ef3aea8205a4770f`）及同树 `master 03443665`。实际 CJS／ESM 包复现字符串拒绝在监听器中被新建为 Error：`hint.originalException` 不再是业务传入值，stack 指向 SDK 监听器。Symbol 拒绝在 Core 通用异常转换中抛错，被宿主监听守卫隔离后没有事件。其它原始值虽然发送，也没有业务来源栈，不能用监听器捕获位置表示拒绝来源。

对照固定 Browser 11.4.0 的全局拒绝监听和原始值事件：平台入口使用 Core `isPrimitive` 区分输入，原始值构造最小 `UnhandledRejection` 事件，显式 String 转换兼容 Symbol，保留原值 hint 并标记 synthetic，不附加 stack。真实 Error 和对象仍交给 Core `captureException`；最小事件用公开 `captureEvent` 经过相同 scope、processors、beforeSend、Session 和 envelope 管道，不复制 eventbuilder 或改动主动上报的契约。理由及固定源码见[官方实践](../sdk-official-practices.md#未处理-promise-拒绝的来源)。

七平台两种实际包入口、八种原始值的 112 项对照中，发布包丢失 14 项 Symbol，14 组字符串原因被替换；修复候选的 112 项均保留原值、发送一次且不伪造来源栈。强化既有真实 Core 回归与包消费中的异常来源场景，覆盖空字符串、数字、boolean、null、undefined、BigInt、Symbol，以及真实 Error 帧和对象的 Core serialized extras。默认集成的实际安装包仍保留业务 Error 帧与 Debug ID 关联。新增断言在修复前源码和发布包均失败，在候选通过；测试定义数量保持 77 文件／1277 用例，CJS／ESM 各仍为 21 个公开行为场景。

同时复核请求 baggage 策略、单层 Core offline 重放及关闭门禁：保留业务已有 Sentry baggage 与固定 Browser XHR／Core fetch 的原始值策略一致，本轮未据算法差异更换合并方式；相关取消／离线／关闭现有回归通过，该范围未确认额外缺陷。lint、源码／测试严格类型、全量单测、标准构建／真实 npm 安装消费、微信独立 bundle／本地映射及官网构建通过。

候选沿用开发版本号 beta.10，不能当作已发布 beta.10 包的修复。本轮未新增 npm 发布、真机或目标 Sentry 后台证据，设备反馈仍由 [#457](https://github.com/lizhiyao/sentry-miniapp/issues/457) 跟踪。

## 宿主异常输入与捕获管道复核（2026-10-11）

以 `master 24cab3d`（#497）及重新构建的同树实际包为基线，继续检查非 Error 输入、异步处理与 Session 交互、包／示例／文档一致性。此基线已包含原始值拒绝修复，与官方 npm beta.10 的代码不同。

确认三处输入边界缺陷：跨上下文 Error 被 `instanceof` 误判并重建，丢失原对象和 cause；结构化报告任一字段 getter 失败会丢弃其它可读信息，重复读取 getter 还可能使用不同消息；可选 promise getter 失败会阻断正常拒绝原因。宿主入口改用 Core 公开 `isError`，结构化字段独立单次读取且不伪造本地 stack，可选 hint 读取独立降级。事件构建、过滤、Session 和采样算法仍由 Core 管理，未新增平台 API、依赖、polyfill 或 protected 覆写。固定上游源码与选择理由见[官方实践](../sdk-official-practices.md#宿主异常身份与字段降级)。

实际 CJS／ESM 包在七平台模拟宿主中检查跨上下文 cause、不可读 message／stack、变化 getter、不可读 promise 五类输入：基线 70 项均复现信息丢失或漏报，候选 70 项全部通过。另以原始值／Error／对象输入组合过滤、processor、同步／异步 beforeSend 丢弃及抛错、零采样、活动／空／已结束／dispose 后的异步 Session，两个入口各 36 项；基线与候选的 72 项均通过，没有确认该范围的额外缺陷。采样发生在 Session 更新之后；过滤和 beforeSend 丢弃不更新会话，已结束会话不重开，后来会话不接管旧事件。异步丢弃的报告可能留到下一次 flush，不把这一既有顺序当作缺陷。

强化现有 helper、原生捕获、Session、client reports 和实际包消费场景，测试定义保持 77 文件／1277 用例，CJS／ESM 各 21 个行为场景。中文／英文 README、微信／Taro／uni-app 示例的初始化和 Error 拒绝用法与当前入口一致，无需为本修复改写示例。官网补充缺少来源栈时的定位边界；维护者文档解释当前适配职责，不把复现过程放入用户流程。

lint、源码／测试严格类型、全量 coverage／shuffle、标准构建／真实安装包消费、微信独立 bundle／本地映射通过。覆盖率门槛不变：statements 98.71%、branches 95.91%、functions 99.20%、lines 99.41%。本轮为受控宿主、真实 Core 与实际构建包验证，不归因为特定手机故障；未新增 npm 发布、真机或目标 Sentry 后台验收，修复需随后续版本发布。

## 退休资源、离线交付与批量回调复核（2026-10-11）

基线为 `master 6947f6b`（#498）重新构建的实际 CJS／ESM 包，已含未发布的宿主输入修复。四类接缝缺陷在基线复现：beforeSendLog／Metric 允许同步 init 中途切换 runtime 并丢弃本次数据；SDK 外层 flush 提前结算后 Core 仍等待自定义 send／flush，悬挂任务会留住旧 client，processing 等待结束后还可能调用已关闭的底层 flush；offline 永久 shutdown 保留原长退避 timer；磁盘删除提交后的 Promise 交付窗口退休 owner，旧重放仍可利用 closing 的发送窗口启动。

采集回调复用同步临界区，错误／过滤仍委托 Core。transport 适配与 SDK flush 共用独立的终态等待句柄，dispose 结算 Core-facing 等待并抑制迟到 afterEnvelope，保留自定义任务自身的取消责任。offline shutdown 通过 Core 公开无参数 flush 把长退避替换成当前 100ms 空 tick，在 store 交付与 Core shouldSend 两处复查 owner；仅撤回同意而 owner 仍活动时，继续由 Core unshift 保存原记录。没有新增 protected 覆写、重试状态机、存储 ACK 或私有 buffer／timer 访问，选择理由及固定官方源码见[官方实践](../sdk-official-practices.md#生命周期和晚到批次)。

七平台 × 两入口 × 八类实际包探针的基线／候选共 224 项对照均符合预期：基线 98 项复现上述缺陷、14 项无 off client 回收对照通过，候选 112 项全部通过。GC 探针分别覆盖默认 offline、flush 尚未进入／已进入底层、自定义 send 悬挂，外部仍持有原 Promise 时候选 client 可回收；离线交付探针在删除提交后的 microtask 更换目标，新 client 生效且旧缓存不发网。另有两树七平台两入口的 28 项重复 init／dispose 探针，每项 15 个 client 均可回收。没有 off 的模拟宿主仍保留惰性回调，不把 client 回收描述成宿主监听数量恒定；归属与长期取舍写入 ARCHITECTURE。

两树 CJS／ESM 的 Logs／Metrics／Span × 接受、null、抛错、flush、close、dispose、嵌套采集、init 共 96 项组合符合各自 Core 契约，没有确认额外缺陷。beforeSendSpan 返回 null 不会丢弃，抛错会保留原 span；采集中 close 排出已有批次，dispose 排弃数据。Core 格式／回调语义保持原职责。

强化原有回归与安装包行为场景：Vitest 定义未增加，参数组合展开后为 77 文件／1283 用例；CJS／ESM 各仍为 21 个包行为场景。lint、严格类型、全量 coverage／shuffle、标准构建与真实安装包消费、微信独立 bundle／本地映射及官网构建通过。覆盖率门槛不变：statements 98.72%、branches 95.90%、functions 99.37%、lines 99.42%。README／英文入口及示例用法已复核，官网仅补充切换配置与自定义 transport 关闭责任，不放入内部探针过程。

此轮为真实 Core、构建产物及受控宿主验证；Node GC 不代表特定手机内存测试。未新增 npm 发布、真机或目标后台证据，修复需随后续版本发布；[#457](https://github.com/lizhiyao/sentry-miniapp/issues/457) 继续跟踪设备反馈。


## 缺少 off 的长期监听复核（2026-10-11）

基线为 #499 合并树 `a2d2175` 对应实际包。原生错误、网络与生命周期资源按 client 注册，关闭可释放 client，却让无 off 或 off 故障的宿主继续保留每次 init 的空回调。对照官方 Core 的 addHandler／maybeInstrument 和 Browser GlobalHandlers 后，平台采用宿主监听与 client 订阅分离：按真实源对象／on API 共享 dispatcher，退休立即删除订阅，最后退订才尝试 off，不能移除时下次复用。三处重复的注册／清理逻辑合并到 nativeEvents；不增加运行时依赖或公共 API，也不复制 Core 事件管道。选择理由和事件归属见[官方实践](../sdk-official-practices.md#原生宿主监听与-client-订阅)。

七平台 × CJS／ESM × 缺 off、off 调用抛错、off getter 抛错、正常 off 的两树实际包对照共 112 项通过，每项 50 次 init／dispose。前三种条件下基线保留 350 份原生回调，候选固定为 7 份（每个事件一份）；正常 off 的两树都不留下监听。全部旧 client 在 Node GC 探针中可回收；空通道不读输入，重启后的错误仅进入活动 client 一次。初始网络查询是一次性 owner 操作，单独验证退休后的结果失效，不将模拟宿主保存的查询 callback 计为长期监听。

共享层检查源对象隔离、冻结 API、活动订阅快照、注册中 dispose、部分注册后抛错及 off getter／调用重入。原生部分注册失败不宣称完整能力，已送达的 hide 仍可收尾帧循环；成功 off 后旧 dispatcher 永久失效。宿主事件无生成代次信息，按交付时的活动 client 处理；具体 request／timer／rAF／查询的回调仍保留原 owner。off 抛错后无法确认是否已先移除监听，采用不盲目重试的有界降级，这不等于承诺故障 API 仍可持续交付。

强化原有真实 Core 回归与已安装包 network-off-getter 场景，并为新增共享层补充 4 个测试定义（一个含 4 种 off 情况）；77 文件／1290 用例，CJS／ESM 仍各 21 个包行为场景。lint、严格类型、全量 coverage／shuffle、标准构建及真实包消费、微信独立 bundle／本地映射、官网构建通过。覆盖率门槛不变，statements 98.72%、branches 96.00%、functions 99.37%、lines 99.42%。README／英文入口与示例的接入 API 无需改变，架构、官方实践和官网更新监听复用及交付归属。此轮为受控宿主与真实包验证，未新增设备／后台证据或 npm 发布；#457 继续跟踪设备反馈。

## 共享监听的状态与重入复核（2026-10-11）

基线为 #500 合并树 `9e6d399` 的实际包。对照官方 Core 的 handler／instrumentation 分离、Browser DOM 的真实监听身份与保守移除，以及 BrowserClient 对宿主 visibilityState 的读取，复现并修复三处边界：连续监听已观察 hide 后，新 client 丢失状态而建立前台 Session／启动 FPS；Session 发送钩子中的嵌套 show 已恢复前台，外层 hide 仍停掉新帧循环；可调用宿主 API 的自身 `call` 字段或 getter 干扰 on／off。另检查相反的 show → hide、不同集成顺序及退订中同步 hide 后抛错，不将这些受控复现归因于已发生的设备故障。

共享通道仅保留观察顺序，生命周期按真实源的连续观察初始化；关闭、enabled 暂停和退订中的宿主事件继续更新方向，不读 payload、不留 client。任一方向重新注册都会形成观察边界，中断前状态不能被当作当前状态。原生分发逐订阅检查当前事件身份，已被嵌套事件取代的外层阶段停止；事件构建、Session 状态与 envelope 仍由 Core 处理。on／off 使用标准函数原型并保留宿主 receiver，未增加 Reflect、运行时依赖或公共 API。

候选实际包的七平台 × CJS／ESM × 缺 off、off 调用抛错、off getter 抛错、函数 call 被扩展共 56 项通过，覆盖后台重新初始化、新 SID 归属和两个 Core 发送阶段中的双向嵌套生命周期。另有七平台 × CJS／ESM × 四种 off 条件的 56 项 GC／监听数量复核，每项 50 次 init／dispose：无法移除时每个源／事件仍只有一个监听，正常 off 不留监听；旧 client 全部可回收，空通道无输入读取，新 client 的错误只交付一次。

强化现有测试定义和实际包 session-start-ownership 场景，77 文件／1297 用例；CJS／ESM 仍各 21 个公开行为场景。微信 bundle 检查改为在 CommonJS 模块作用域执行产物，避免裸 VM 执行时压缩变量覆盖宿主全局；wrapper 行偏移经过实际异常映射校验。lint、严格类型、全量 coverage／shuffle、标准构建及七平台 × 15 能力模式的实际包消费、微信独立 bundle／本地映射、官网构建通过。覆盖率门槛不变，statements 98.71%、branches 96.01%、functions 99.38%、lines 99.42%。架构、官方实践和官网补充当前状态判断与事件归属原因；README／英文入口和示例接入方式无需改变。本轮未新增 npm 发布、设备或目标后台证据；#457 继续跟踪设备反馈。
