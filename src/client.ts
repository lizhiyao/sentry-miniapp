import {
  Client,
  Scope,
  captureFeedback as captureFeedbackCore,
  createClientReportEnvelope,
  envelopeContainsItemType,
  dsnToString,
  eventFromMessage as eventFromMessageCore,
  eventFromUnknownInput,
  getCurrentScope,
  isPlainObject,
  isThenable,
  makeDsn,
  withScope,
  resolvedSyncPromise,
  uuid4,
  stackParserFromStackParserOptions,
} from '@sentry/core';
import type {
  BaseTransportOptions,
  OfflineStore,
  ClientOptions,
  DataCategory,
  EventDropReason,
  Outcome,
  Event,
  EventHint,
  Envelope,
  ParameterizedString,
  SeverityLevel,
  Session,
  Transport,
} from '@sentry/core';

import { resolveMiniappPlatform } from './crossPlatform';
import { subscribeMiniappLifecycle } from './appLifecycle';
import { EnvironmentState, registerClientEnvironment } from './clientState';
import { ensureEnvelopeEncoding } from './coreCompat';
import { resolveNonNegativeInteger } from './numericOptions';
import { ClientLifetime, withTelemetryCritical, registerClientLifetime } from './lifecycle';
import type { AppName } from './crossPlatform';
import { ConsentController } from './consent';
import type { MiniappOptions, SendFeedbackParams } from './types';
import { createMiniappTransport, createMiniappOfflineStore } from './transports';
import type { MiniappTransportOptions } from './transports';
import { shutdownMiniappTransport, revokeMiniappTransport } from './transports/xhr';
import {
  createConsentAwareOfflineTransport,
  getTransportRuntime,
  type TransportRuntimeHandle,
} from './transports/consent';
import type { MiniappOfflineStore, OfflineStoreDiagnostics } from './transports/offlineStore';
import { offlineTargetId } from './transports/offlineRecords';
import { cachePrivacyPolicy, snapshotPrivacyOptions } from './cachePrivacy';
import type { MiniappOfflineStoreOptions } from './transports/offlineStore';
import { SDK_NAME, SDK_VERSION } from './version';
import { syncDebugIdsToCoreGlobal } from './debugIds';
import { miniappStackParser } from './stacktrace';
import { registerClientSpanDimensions } from './spanDimensions';
import { resolveScopeSession } from './sessionCapture';

/** 在安装宿主观测、构造资源或替换旧 runtime 前拒绝会被 Core 静默忽略的配置。 */
export function assertSupportedOptions(options: Pick<MiniappOptions, 'traceLifecycle'>): void {
  if (options.traceLifecycle !== undefined && options.traceLifecycle !== 'stream') {
    throw new Error(
      'sentry-miniapp 2.0 only supports traceLifecycle: stream; migrate static transactions to span attributes and beforeSendSpan',
    );
  }
  if ('sendDefaultPii' in options && options.sendDefaultPii !== undefined) {
    throw new Error(
      'sentry-miniapp 2.0: sendDefaultPii was removed; configure dataCollection explicitly (userInfo: false disables automatic IP enrichment)',
    );
  }
  if ('enableLogs' in options && options.enableLogs !== undefined) {
    throw new Error(
      'sentry-miniapp 2.0: enableLogs was removed; remove true, or stop logger calls / use beforeSendLog: () => null to disable logs',
    );
  }
}

export type MiniappClientOptions = Omit<
  MiniappOptions,
  'integrations' | 'miniappPlatform' | 'platform' | 'stackParser' | 'transport'
> &
  ClientOptions<MiniappTransportOptions> & {
    platform: string;
    /** 小程序宿主标识；与 Sentry 顶层 event.platform 分离。 */
    miniappPlatform?: AppName | undefined;
  };

/** 直接构造只支持自管 transport；自动 runtime 请使用 init。 */
export type MiniappLowLevelClientOptions = MiniappOptions & {
  transport: NonNullable<MiniappOptions['transport']>;
};

/** 可选宿主 producer 的资源与授权边界；与 Core hook 保持分工。 */
export interface MiniappAutomaticProducer {
  onShow: () => void;
  onHide: () => void;
  onConsentChange: (granted: boolean) => void;
  flush: () => void;
  stop: () => void;
}

const clientsWithCustomTransport = new WeakSet<MiniappClient>();
type DefaultIntegrationsMode = 'enabled' | 'disabled' | 'custom';
const clientDefaultIntegrationsModes = new WeakMap<MiniappClient, DefaultIntegrationsMode>();
const runtimeConstructionOptions = new WeakSet<object>();

/** init 的明确构造标记；不会让任意直接构造 client 抢占持久消费权限。 */
export function markRuntimeConstruction(options: object): void {
  runtimeConstructionOptions.add(options);
}

function resolveDefaultIntegrationsMode(
  configured: MiniappOptions['defaultIntegrations'],
): DefaultIntegrationsMode {
  if (configured === false) {
    return 'disabled';
  }
  if (Array.isArray(configured)) {
    return 'custom';
  }
  return 'enabled';
}

export function usesCustomTransport(client: MiniappClient): boolean {
  return clientsWithCustomTransport.has(client);
}

/** 读取用户传入的 defaultIntegrations 模式，而不是 core 归一化后的空数组。 */
export function getConfiguredDefaultIntegrationsMode(
  client: MiniappClient,
): DefaultIntegrationsMode {
  return (
    clientDefaultIntegrationsModes.get(client) ??
    resolveDefaultIntegrationsMode(client.getOptions().defaultIntegrations)
  );
}

/** init() 会把 defaultIntegrations 归一化为空数组；在绑定后恢复诊断所需的原始语义。 */
export function setConfiguredDefaultIntegrationsMode(
  client: MiniappClient,
  configured: MiniappOptions['defaultIntegrations'],
): void {
  clientDefaultIntegrationsModes.set(client, resolveDefaultIntegrationsMode(configured));
}

/** 等待闭包仅持有结算句柄与 lifetime；未完成的用户任务不会经 SDK 等待留住退休 client。 */
function waitForTransport<T>(
  pending: PromiseLike<T>,
  stops: Set<() => void>,
  lifetime: ClientLifetime,
  stoppedResult: T,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => {
      stops.delete(stop);
      resolve(stoppedResult);
    };
    stops.add(stop);
    void Promise.resolve(pending).then(
      (result) => {
        stops.delete(stop);
        resolve(result);
      },
      (error) => {
        stops.delete(stop);
        reject(error);
      },
    );
    if (lifetime.state === 'closed') stop();
  });
}

/**
 * The Sentry Miniapp SDK Client.
 *
 * @see MiniappOptions for documentation on configuration options.
 * @see SentryClient for usage documentation.
 */
export class MiniappClient extends Client<MiniappClientOptions> {
  private readonly _automaticProducers = new Set<MiniappAutomaticProducer>();
  private readonly _disposeCallbacks: Array<() => void> = [];
  private readonly _lifetime: ClientLifetime;
  private readonly _consent: ConsentController;
  private readonly _shutdownTransport: () => void;
  private readonly _revokeTransport: () => void;
  private readonly _transportRuntime: TransportRuntimeHandle | undefined;
  private readonly _offlineStore: MiniappOfflineStore | undefined;
  // null 表示采集时没有会话，缺少键表示绕过 SDK capture 的 Core 调用。
  private readonly _capturedSessions = new WeakMap<Scope, Session | null>();
  private readonly _sessionSendOperations = new WeakMap<
    Session,
    { inBeforeSend: boolean; pendingCapture: boolean }
  >();
  private readonly _discardLateLogMetrics: () => void;
  // core 构造 transport 时即可调用 recorder；懒初始化且不在 super 返回后覆盖早期计数。
  declare private _clientReportOutcomes: Map<string, Outcome> | undefined;
  private _sendingClientReport = false;
  private readonly _pendingOperationStops: Set<() => void>;
  private _closePromise: Promise<boolean> | undefined;
  private _retirementTimer: ReturnType<typeof setTimeout> | undefined;
  private _stopClose: (() => void) | undefined;
  private _hookDepth = 0;
  private _finishPending = false;
  private _finishing = false;

  /** core hook 中 dispose 先关门，最外层 finally 再清理，避免 core 后续重建 bucket。 */
  public override emit: Client['emit'] = (hook: string, ...args: unknown[]): void => {
    // Core 在属性序列化后才入 buffer 并通知；属性 getter 也可能关闭 client。
    if (
      !this._lifetime.acceptsTelemetry() &&
      (hook === 'afterCaptureLog' || hook === 'afterCaptureMetric')
    ) {
      if (!this._finishPending) this._discardLateLogMetrics();
      return;
    }
    if (
      this._lifetime.state === 'closed' &&
      (hook === 'spanStart' ||
        hook === 'afterSpanEnd' ||
        hook === 'afterSegmentSpanEnd' ||
        hook === 'afterEnvelope')
    )
      return;
    const sessionSend =
      hook === 'beforeSendSession'
        ? this._sessionSendOperations.get(args[0] as Session)
        : undefined;
    const wasInBeforeSend = sessionSend?.inBeforeSend;
    if (sessionSend) sessionSend.inBeforeSend = true;
    // Core 在等待 transport 后触发 afterEnvelope。只在报告钩子内防重入，
    // 等待网络期间仍要记录其他事件被异步过滤的计数。
    const enteringReportHook =
      hook === 'afterEnvelope' &&
      this._lifetime.state === 'closing' &&
      !this._sendingClientReport &&
      envelopeContainsItemType(args[0] as Envelope, ['client_report']);
    if (enteringReportHook) this._sendingClientReport = true;
    this._hookDepth++;
    try {
      withTelemetryCritical(() =>
        Function.prototype.apply.call(Client.prototype.emit, this, [hook, ...args]),
      );
    } finally {
      if (sessionSend) sessionSend.inBeforeSend = !!wasInBeforeSend;
      if (enteringReportHook) this._sendingClientReport = false;
      this._hookDepth--;
      if (this._hookDepth === 0 && this._finishPending && !this._finishing) this._finishClosed();
    }
  };

  /**
   * Creates a new Miniapp SDK instance.
   *
   * @param options Configuration options for this SDK.
   */
  public constructor(options: MiniappLowLevelClientOptions) {
    const runtimeManaged = !!options && runtimeConstructionOptions.delete(options);
    if (options) assertSupportedOptions(options);
    const { transport: transportFactory, ...snapshot } = options ?? {};
    if (!runtimeManaged && typeof transportFactory !== 'function') {
      throw new Error(
        'Direct MiniappClient construction requires an explicit transport; use init for the managed runtime',
      );
    }
    options = snapshotPrivacyOptions({ ...snapshot, transport: transportFactory });
    assertSupportedOptions(options);
    ensureEnvelopeEncoding();
    const environment = new EnvironmentState(options);
    const lifetime = new ClientLifetime();
    const pendingOperationStops = new Set<() => void>();
    const dsn = options.dsn ? makeDsn(options.dsn) : undefined;
    let shutdownTransport = (): void => {};
    let revokeTransport = (): void => {};
    let transportRuntime: TransportRuntimeHandle | undefined;
    let offlineStore: MiniappOfflineStore | undefined;
    let initializeStore: (() => void) | undefined;
    // Core 构造 transport 时 this 尚不可用；只装配代理，super 完成后使用 Core 的已解析策略。
    const runtimeStore = (
      config: Omit<MiniappOfflineStoreOptions, 'targetId' | 'policyId'>,
    ): OfflineStore => {
      initializeStore = () => {
        offlineStore = createMiniappOfflineStore(
          {
            ...config,
            targetId: dsn ? offlineTargetId(dsn, options.tunnel) : 'no-dsn',
            policyId: cachePrivacyPolicy(
              options,
              this.getDataCollectionOptions(),
              this.getSdkMetadata()?.sdk?.settings?.infer_ip,
            ),
          },
          () => lifetime.canUseStore(),
        );
      };
      return {
        push: (envelope) => offlineStore!.push(envelope),
        unshift: (envelope) => offlineStore!.unshift(envelope),
        shift: () => offlineStore!.shift(),
      };
    };
    const tracesSampler = options.tracesSampler;
    const beforeSendSpan = options.beforeSendSpan;
    const beforeSend = options.beforeSend;
    const beforeBreadcrumb = options.beforeBreadcrumb;
    let discardingLogMetrics = false;
    const canSendEnvelope = (envelope: Envelope): boolean =>
      lifetime.canSend() &&
      (!discardingLogMetrics || !envelopeContainsItemType(envelope, ['log', 'trace_metric']));
    const guardTransport = (transport: Transport): Transport => ({
      send: (envelope) =>
        canSendEnvelope(envelope) ? transport.send(envelope) : resolvedSyncPromise({}),
      flush: (timeout) =>
        lifetime.state === 'closed' ? Promise.resolve(false) : transport.flush(timeout),
    });
    const usesCustomTransport = typeof transportFactory === 'function';
    const defaultIntegrationsMode = resolveDefaultIntegrationsMode(options.defaultIntegrations);
    const hasConfiguredMiniappPlatform =
      options.miniappPlatform !== undefined || options.platform !== undefined;
    const miniappPlatform = hasConfiguredMiniappPlatform
      ? resolveMiniappPlatform(options)
      : undefined;

    // super 创建 transport 前，先建立只属于此 client 的控制闭包。
    const consentCacheLimit = resolveNonNegativeInteger(options.consentCacheLimit, 100);
    const consent = new ConsentController({
      required: options.requireConsent === true,
      cacheLimit: consentCacheLimit,
      cacheMaxBytes: options.consentCacheMaxBytes,
      cacheMaxAge: options.consentCacheMaxAge,
      onDrop: options.onConsentCacheDrop,
    });

    // 2.0 固定 stream；采样、SpanBuffer 与发送格式由 core 原生实现负责。
    const clientOptions: MiniappClientOptions = {
      ...options,
      traceLifecycle: 'stream',
      consentCacheLimit,
      _metadata: {
        ...options._metadata,
        sdk: {
          ...options._metadata?.sdk,
          // 在 Core 构造 transport 前读取配置，避免 getter 故障留下未绑定的可发送 client。
          settings: { ...options._metadata?.sdk?.settings },
          name: SDK_NAME,
          version: SDK_VERSION,
          packages: [
            ...(options._metadata?.sdk?.packages ?? []).filter(
              (pkg) => pkg.name !== 'npm:sentry-miniapp',
            ),
            { name: 'npm:sentry-miniapp', version: SDK_VERSION },
          ],
        },
      },
      // Sentry 后端按顶层 platform 选择 JavaScript 栈解析与聚合逻辑。
      // 小程序宿主类型单独放在 contexts.miniapp.platform。
      platform: 'javascript',
      miniappPlatform,
      // 2.0 按 core 调用即采集；关闭前后都守住用户回调边界。
      sendClientReports: options.sendClientReports ?? true,
      beforeSend: (event, hint) => {
        const result = beforeSend ? withTelemetryCritical(() => beforeSend(event, hint)) : event;
        // 隔离复用的业务对象，避免 Core 在发送时改写原对象。
        const copy = (processed: typeof event | null): typeof event | null =>
          isPlainObject(processed) ? { ...processed } : processed;
        return isThenable(result) ? resolvedSyncPromise(result).then(copy) : copy(result);
      },
      beforeSendLog: (log) => {
        if (!lifetime.acceptsTelemetry()) return null;
        const result = options.beforeSendLog
          ? withTelemetryCritical(() => options.beforeSendLog!(log))
          : log;
        return lifetime.acceptsTelemetry() ? result : null;
      },
      beforeSendMetric: (metric) => {
        if (!lifetime.acceptsTelemetry()) return null;
        const result = options.beforeSendMetric
          ? withTelemetryCritical(() => options.beforeSendMetric!(metric))
          : metric;
        return lifetime.acceptsTelemetry() ? result : null;
      },
      beforeBreadcrumb: (breadcrumb, hint) => {
        if (!lifetime.acceptsTelemetry()) return null;
        const result = beforeBreadcrumb
          ? withTelemetryCritical(() => beforeBreadcrumb(breadcrumb, hint))
          : breadcrumb;
        // Core 随后写入共享 isolation scope；回调退休 client 时不能留下旧数据。
        return lifetime.acceptsTelemetry() ? result : null;
      },
      ...(tracesSampler
        ? {
            tracesSampler: (context) => withTelemetryCritical(() => tracesSampler!(context)),
          }
        : {}),
      ...(beforeSendSpan
        ? { beforeSendSpan: (span) => withTelemetryCritical(() => beforeSendSpan!(span)) }
        : {}),
      integrations: Array.isArray(options.integrations) ? options.integrations : [],
      stackParser: stackParserFromStackParserOptions(options.stackParser ?? miniappStackParser),
      transport: (transportOptions: BaseTransportOptions) => {
        const miniappTransportOptions = transportOptions as MiniappTransportOptions;
        const underlyingTransport = transportFactory
          ? transportFactory(miniappTransportOptions)
          : createMiniappTransport(
              {
                ...miniappTransportOptions,
                headers: miniappTransportOptions.headers ?? {},
              },
              () => lifetime.canSend(),
              () => consent.isGranted(),
              () => lifetime.warnings.add('binary_request_unsupported'),
            );
        if (!transportFactory) {
          shutdownTransport = () => shutdownMiniappTransport(underlyingTransport);
          revokeTransport = () => revokeMiniappTransport(underlyingTransport);
        }
        const baseTransport: Transport = {
          send: (envelope) => {
            if (!canSendEnvelope(envelope)) return resolvedSyncPromise({});
            if (!runtimeManaged && !consent.isGranted()) {
              lifetime.warnings.add('low_level_consent_blocking');
              return Promise.reject(
                new Error('Low-level client consent blocked; no SDK offline store is available'),
              );
            }
            return waitForTransport(
              underlyingTransport.send(envelope),
              pendingOperationStops,
              lifetime,
              {},
            );
          },
          flush: (timeout) => {
            if (lifetime.state === 'closed') return Promise.resolve(false);
            const flushed = underlyingTransport.flush(timeout);
            // 用户 flush 可同步 dispose；Core 的等待也须结算，不能仅中断 SDK 外层 Promise。
            return waitForTransport(flushed, pendingOperationStops, lifetime, false);
          },
        };
        if (!runtimeManaged) return baseTransport;

        // 同意门与弱网重试共用一层 core offline；required=true 保留强制缓存含义。
        // 自定义 transport 也经过 consent 入口，不旁路 core 私有队列。
        const requiresConsent = options.requireConsent === true;
        if (!requiresConsent && (usesCustomTransport || options.enableOfflineCache === false)) {
          return baseTransport;
        }
        const store = requiresConsent
          ? runtimeStore({
              // 授权前后共用 consent 配置和保留最旧的淘汰策略，不切换到 offlineCache 默认值。
              offlineCacheLimit: consent.config.cacheLimit ?? 100,
              ...(consent.config.cacheMaxAge !== undefined && {
                offlineCacheMaxAge: consent.config.cacheMaxAge,
              }),
              ...(consent.config.cacheMaxBytes !== undefined && {
                maxBytes: consent.config.cacheMaxBytes,
              }),
              evictionMode: 'preserve-oldest',
              onDrop: consent.notifyDrop,
            })
          : runtimeStore({
              ...(options.offlineCacheLimit !== undefined && {
                offlineCacheLimit: options.offlineCacheLimit,
              }),
              ...(options.offlineCacheMaxAge !== undefined && {
                offlineCacheMaxAge: options.offlineCacheMaxAge,
              }),
            });
        const offline = createConsentAwareOfflineTransport(
          baseTransport,
          miniappTransportOptions,
          store,
          () => consent.isGranted(),
          () => lifetime.canUseStore(),
          !requiresConsent,
        );
        transportRuntime = getTransportRuntime(offline);
        return guardTransport(offline);
      },
    };

    // Core 先读取 bufferSize，再在有 DSN 时展开用户配置。把展开放进下方的工厂，
    // 使配置 getter 和工厂抛出的原异常都能在绑定 runtime 前传回调用方。
    const suppliedTransportOptions = clientOptions.transportOptions;
    if (suppliedTransportOptions) {
      clientOptions.transportOptions = Object.defineProperty({}, 'bufferSize', {
        value: suppliedTransportOptions.bufferSize,
      });
    }
    // Core 11.22 起捕获工厂异常。保留任意抛出值，包括 undefined。
    const createTransport = clientOptions.transport;
    let transportFailure: { cause: unknown } | undefined;
    clientOptions.transport = ({ url, ...defaults }) => {
      try {
        return createTransport({ ...defaults, ...suppliedTransportOptions, url });
      } catch (cause) {
        transportFailure = { cause };
        throw cause;
      }
    };
    super(clientOptions);
    if (transportFailure) throw transportFailure.cause;
    // 构造期的适配器只用一次，公开配置仍提供原来的工厂与选项。
    const publicOptions = super.getOptions();
    publicOptions.transport = createTransport;
    if (suppliedTransportOptions) publicOptions.transportOptions = suppliedTransportOptions;
    // JS 未处理异常不是宿主进程崩溃证据。
    this._unhandledSessionStatus = 'unhandled';
    this._lifetime = lifetime;
    this._pendingOperationStops = pendingOperationStops;
    this._consent = consent;
    this._shutdownTransport = shutdownTransport;
    this._revokeTransport = revokeTransport;
    this._transportRuntime = transportRuntime;
    this._discardLateLogMetrics = () => {
      if (discardingLogMetrics) return;
      discardingLogMetrics = true;
      try {
        // 用公开 flush 清空 Core buffer / timer；closing 的在途错误和 spans 仍可排空。
        this.emit('flush');
      } catch (_error) {
        /* 第三方 flush hook 故障不传播到日志／指标调用。 */
      } finally {
        discardingLogMetrics = false;
      }
    };
    const sdkMetadata = this.getSdkMetadata()?.sdk;
    if (sdkMetadata) {
      // 错误事件的 Relay IP 推断不会自动读取 dataCollection；通过 Core 元数据合并传达。
      // 与 Browser 一样，保留调用方显式传入的底层设置，不修改其元数据对象。
      sdkMetadata.settings = {
        infer_ip: this.getDataCollectionOptions().userInfo ? 'auto' : 'never',
        ...sdkMetadata.settings,
      };
    }
    initializeStore?.();
    this._offlineStore = offlineStore;
    lifetime.registerStop(() => transportRuntime?.stopReplay());
    registerClientLifetime(this, lifetime);
    registerClientEnvironment(this, environment);
    this.on('preprocessEvent', () => {
      try {
        syncDebugIdsToCoreGlobal();
      } catch (error) {
        try {
          if (this.getOptions().debug)
            console.warn('[sentry-miniapp] Debug ID 全局同步失败:', error);
        } catch (_error) {
          /* 可选映射同步与告警失败不能丢弃原事件。 */
        }
      }
    });
    this.addEventProcessor((event) => environment.fillEvent(event));

    if (usesCustomTransport) {
      clientsWithCustomTransport.add(this);
    }
    clientDefaultIntegrationsModes.set(this, defaultIntegrationsMode);
    // 自动维度属于本 client，走 core 的 processSpan 钩子按 client 填充；不写共享 isolation scope。
    this.registerCleanup(registerClientSpanDimensions(this));
    if (runtimeManaged) lifetime.activate();
  }

  /**
   * @inheritDoc
   */
  public eventFromException(exception: unknown, hint?: EventHint): PromiseLike<Event> {
    const event = eventFromUnknownInput(this, this.getOptions().stackParser, exception, hint);
    event.level = 'error';
    return resolvedSyncPromise(event);
  }

  public eventFromMessage(
    message: ParameterizedString,
    level: SeverityLevel = 'info',
    hint?: EventHint,
  ): PromiseLike<Event> {
    return resolvedSyncPromise(
      eventFromMessageCore(
        this.getOptions().stackParser,
        message,
        level,
        hint,
        this.getOptions().attachStacktrace,
      ),
    );
  }

  private _captureScope(current: Scope = getCurrentScope(), isolation?: Scope): Scope {
    const session = resolveScopeSession(current, isolation);
    const scope = current.clone();
    scope.setSession(session);
    this._capturedSessions.set(scope, session ?? null);
    return scope;
  }

  public override captureException(exception: unknown, hint?: EventHint, scope?: Scope): string {
    if (!this._lifetime.acceptsTelemetry()) return hint?.event_id ?? uuid4();
    return super.captureException(exception, hint, this._captureScope(scope));
  }

  public override captureMessage(
    message: ParameterizedString | string,
    level?: SeverityLevel,
    hint?: EventHint,
    scope?: Scope,
  ): string {
    if (!this._lifetime.acceptsTelemetry()) return hint?.event_id ?? uuid4();
    return super.captureMessage(message, level, hint, this._captureScope(scope));
  }

  public override captureEvent(event: Event, hint?: EventHint, scope?: Scope): string {
    if (!this._lifetime.acceptsTelemetry()) return hint?.event_id ?? uuid4();
    const metadata = event.sdkProcessingMetadata;
    const captured = this._captureScope(
      metadata?.capturedSpanScope ?? scope,
      metadata?.capturedSpanIsolationScope,
    );
    if (metadata?.capturedSpanScope) {
      event = {
        ...event,
        sdkProcessingMetadata: { ...metadata, capturedSpanScope: captured },
      };
    }
    return super.captureEvent(event, hint, captured);
  }

  public override captureSession(session: Session): void {
    // closing 仍需接收 core 在途事件的 Session 更新与同步收尾。
    if (this._lifetime.state === 'closed') return;
    const pending = this._sessionSendOperations.get(session);
    if (pending) {
      // beforeSendSession 后 Core 才序列化，当前发送会包含该 hook 的最终修改。
      // envelope 已生成后的重入则须等 Core 更新 init，再发送后续状态。
      if (!pending.inBeforeSend) pending.pendingCapture = true;
      return;
    }
    const operation = { inBeforeSend: false, pendingCapture: false };
    this._sessionSendOperations.set(session, operation);
    try {
      super.captureSession(session);
      // envelope 已生成后的重入最多合并为一次后续捕获，避免 hook 持续重入卡住主线程。
      if (operation.pendingCapture && this._lifetime.canSend()) {
        operation.pendingCapture = false;
        super.captureSession(session);
      }
    } finally {
      this._sessionSendOperations.delete(session);
    }
  }

  /** Core 在过滤后才更新会话。保留原 isolation scope 的 lastEventId 等副作用。 */
  protected override _updateSessions(event: Event, current: Scope, isolation: Scope): void {
    const session = this._capturedSessions.get(current);
    if (session === undefined) return super._updateSessions(event, current, isolation);
    if (session) super._updateSessionFromEvent(session, event);
  }

  protected override _canErrorChangeSessions(
    event: Event,
    hint: EventHint,
    current: Scope,
    isolation: Scope,
  ): boolean {
    // 已经采样丢弃且采集时没有会话的错误，无需因随后启动的会话运行过滤器。
    return (
      this._capturedSessions.get(current) !== null &&
      super._canErrorChangeSessions(event, hint, current, isolation)
    );
  }

  /** 顶层 API 只路由当前实例；实例 API 永远修改自己的 consent。 */
  public getConsent(): boolean {
    return this._consent.isGranted();
  }

  public setConsent(granted: boolean): void {
    if (!this._consent.config.required || this._lifetime.state === 'closed') return;
    // 关闭时仍可能有在途请求和待发报告，允许撤回但不再重新放行。
    if (granted && this._lifetime.state === 'closing') return;
    const changed = this._consent.isGranted() !== granted;
    this._consent.setGranted(granted);
    for (const producer of changed ? [...this._automaticProducers] : []) {
      if (!this._lifetime.canCollectAutomatic()) break;
      if (!this._automaticProducers.has(producer)) continue;
      this._runCleanup(() => withTelemetryCritical(() => producer.onConsentChange(granted)));
    }
    if (!granted) {
      this._transportRuntime?.stopReplay();
      this._revokeTransport();
    }
    if (granted) {
      try {
        void Promise.resolve(this.flush()).catch(() => {});
      } catch (_error) {
        /* 同步用户 hook 故障不撤回已提交的授权状态。 */
      }
    }
  }

  /** @inheritDoc */
  public override registerCleanup(callback: () => void): void {
    if (this._lifetime.state === 'closed') this._runCleanup(callback);
    else this._disposeCallbacks.push(callback);
  }

  /** SDK summary 的同步收尾独立于只解除资源的 cleanup。 */
  public registerFinalizer(callback: () => void): () => void {
    return this._lifetime.registerFinalizer(callback);
  }

  /** 当前实例是否仍拥有 init 的自动观测权限。 */
  public isActiveRuntime(): boolean {
    return this._lifetime.canCollectAutomatic() && this.getOptions().enabled !== false;
  }

  /** 可选入口复用主 SDK 的共享生命周期与停止门，不另装全局监听。 */
  public registerAutomaticProducer(producer: MiniappAutomaticProducer): () => void {
    if (!this.isActiveRuntime()) {
      this._runCleanup(() => producer.stop());
      return () => {};
    }
    this._automaticProducers.add(producer);
    let current: MiniappAutomaticProducer | undefined = producer;
    const releases: (() => void)[] = [];
    const invoke = (key: 'onShow' | 'onHide' | 'flush'): void => {
      const value = current;
      if (value) this._runCleanup(() => withTelemetryCritical(() => value[key]()));
    };
    const cleanup = (): void => {
      const value = current;
      if (!value) return;
      current = undefined;
      this._automaticProducers.delete(value);
      releases.splice(0).forEach((release) => this._runCleanup(release));
      this._runCleanup(() => value.stop());
    };
    const adopt = (release: () => void): void => {
      if (current) releases.push(release);
      else this._runCleanup(release);
    };
    // 先建立停止门，宿主同步回调关闭 client 时也不会留下半安装资源。
    adopt(this._lifetime.registerStop(cleanup));
    const subscription = subscribeMiniappLifecycle(
      this,
      {
        onShow: () => invoke('onShow'),
        onHide: () => invoke('onHide'),
      },
      'after',
    );
    adopt(subscription.stop);
    adopt(
      this.on('flush', () => {
        if (this._lifetime.canSend()) invoke('flush');
      }),
    );
    adopt(this.registerFinalizer(() => invoke('flush')));
    this.registerCleanup(cleanup);
    if (subscription.initialForeground || this._lifetime.visibility === 'foreground')
      invoke('onShow');
    return cleanup;
  }

  public retireRuntime(): Promise<boolean> {
    this._lifetime.closingReason = 'client_replaced';
    // 已开始的 close 继续共用原 Promise；退休期限独立施加，重复退休不延长预算。
    if (this._lifetime.state !== 'closed' && this._retirementTimer === undefined) {
      this._retirementTimer = setTimeout(() => this.dispose(), 2000);
    }
    return this.close(2000);
  }

  /** 宿主控制报告排放；core 通过公开 recorder 提交所有 drop，格式由 core 组装。 */
  public override recordDroppedEvent(
    reason: EventDropReason,
    category: DataCategory,
    count = 1,
  ): void {
    if (!this.getOptions().sendClientReports || this._lifetime?.state === 'closed') return;
    // 普通 flush 的报告钩子可以为下一轮记账。关闭时不能让报告同步产生自己的补报。
    if (this._sendingClientReport && this._lifetime.state === 'closing') return;
    const key = `${reason}:${category}`;
    const outcomes = (this._clientReportOutcomes ??= new Map());
    const previous = outcomes.get(key);
    outcomes.set(key, {
      reason,
      category,
      quantity: (previous?.quantity ?? 0) + count,
    });
  }

  private _sendClientReport(): void {
    const dsn = this.getDsn();
    if (
      !dsn ||
      this._sendingClientReport ||
      !this.getOptions().sendClientReports ||
      !this._consent.isGranted() ||
      !this._lifetime.canSend() ||
      !this._clientReportOutcomes?.size
    )
      return;
    const outcomes = [...this._clientReportOutcomes.values()];
    this._clientReportOutcomes = new Map();
    this._sendingClientReport = true;
    try {
      const envelope = createClientReportEnvelope(
        outcomes,
        this.getOptions().tunnel ? dsnToString(dsn) : undefined,
      );
      // Core 在 transport 的 try/catch 之前执行 beforeEnvelope。报告失败不再递归上报。
      void Promise.resolve(this.sendEnvelope(envelope)).catch(() => {});
    } finally {
      this._sendingClientReport = false;
    }
  }

  /** 原生无期限 processing poll 在 dispose 后仍会循环；每个 core tick 间检查宿主终态。 */
  protected override async _isClientDoneProcessing(timeout?: number): Promise<boolean> {
    const closing = this._lifetime.state === 'closing';
    let ticked = 0;
    while ((!timeout || ticked < timeout) && this._lifetime.state !== 'closed') {
      if (await super._isClientDoneProcessing(1)) {
        // 显式关闭没有下一次 flush。在 Core 排空 transport 前补交异步过滤产生的计数。
        if (closing && this._lifetime.closingReason === 'client_closed') this._sendClientReport();
        return true;
      }
      ticked++;
    }
    return false;
  }

  public override flush(timeout?: number): PromiseLike<boolean> {
    if (this._lifetime.state === 'closed') return Promise.resolve(false);
    let flushed!: PromiseLike<boolean>;
    try {
      withScope((scope) => {
        scope.setClient(this);
        // core 的 flush 同步排 buffer；outcomes 随后入同一 transport，再等待原 flush。
        flushed = super.flush(timeout);
        this._sendClientReport();
      });
    } finally {
      // 授权/show/reconnect 都经过此入口；不等 processing drain 才唤醒磁盘重放。
      this._transportRuntime?.requestReplay();
    }
    return waitForTransport(flushed, this._pendingOperationStops, this._lifetime, false);
  }

  public getOfflineStoreDiagnostics(): OfflineStoreDiagnostics | null {
    return this._offlineStore?.getDiagnostics() ?? null;
  }

  /** 立即禁采集/发送；排弃 core 公开 buffer 后解除资源。 */
  public override dispose(): void {
    if (this._lifetime.state === 'closed') return;
    this._lifetime.finish();
    if (this._retirementTimer !== undefined) {
      clearTimeout(this._retirementTimer);
      this._retirementTimer = undefined;
    }
    this._clientReportOutcomes?.clear();
    for (const stop of this._pendingOperationStops) stop();
    this._pendingOperationStops.clear();
    this.getOptions().enabled = false;
    this._transportRuntime?.shutdown();
    this._shutdownTransport();
    this._stopClose?.();
    this._finishPending = true;
    if (this._hookDepth === 0) this._finishClosed();
  }

  private _finishClosed(): void {
    this._finishPending = false;
    this._finishing = true;
    try {
      this.emit('flush');
    } catch (_error) {
      // 第三方 hook 可能中断 core emit，清理资源仍继续。
    }
    try {
      this.emit('close');
    } catch (_error) {
      // 不改 core 私有 hooks/buffers；第三方故障时仅保证 SDK 资源关闭。
    } finally {
      this._finishing = false;
      for (const callback of this._disposeCallbacks.splice(0)) this._runCleanup(callback);
    }
  }

  private _runCleanup(callback: () => void): void {
    try {
      callback();
    } catch (error) {
      try {
        if (this.getOptions().debug) console.warn('[sentry-miniapp] 集成资源清理失败:', error);
      } catch (_error) {
        /* 宿主 console 故障也不能阻断关闭。 */
      }
    }
  }

  /** 一次 close operation、一个总预算；dispose 可以抢占未结束的 drain。 */
  public override close(timeout?: number): Promise<boolean> {
    if (this._closePromise) return this._closePromise;
    if (this._lifetime.state === 'closed') return Promise.resolve(false);
    let resolveClose!: (result: boolean) => void;
    let rejectClose!: (error: unknown) => void;
    this._closePromise = new Promise<boolean>((resolve, reject) => {
      resolveClose = resolve;
      rejectClose = reject;
    });
    const budget = this._lifetime.beginClose(timeout);
    let stop!: (result: boolean) => void;
    const stopped = new Promise<boolean>((resolve) => {
      stop = resolve;
    });
    this._stopClose = () => stop(false);
    const timer = budget === undefined ? undefined : setTimeout(() => stop(false), budget);
    this._lifetime.finalize();
    let drained: PromiseLike<boolean>;
    try {
      drained = this.flush(budget);
    } catch (error) {
      drained = Promise.reject(error);
    }
    const finish = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      this.dispose();
      this._stopClose = undefined;
    };
    void Promise.race([drained, stopped]).then(
      (result) => {
        const completedInBudget = result && this._lifetime.canSend();
        finish();
        resolveClose(completedInBudget);
      },
      (error) => {
        finish();
        rejectClose(error);
      },
    );
    return this._closePromise;
  }

  /**
   * Capture feedback using the new feedback API.
   * 使用新的反馈 API 捕获反馈
   *
   * @param params Feedback parameters
   * @returns Event ID
   */
  public captureFeedback(params: SendFeedbackParams): string {
    if (!this._lifetime.acceptsTelemetry()) return uuid4();
    const scope = getCurrentScope().clone();
    scope.setClient(this);
    return captureFeedbackCore(params, {}, scope);
  }
}
