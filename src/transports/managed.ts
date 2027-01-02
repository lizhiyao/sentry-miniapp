import { envelopeContainsItemType, resolvedSyncPromise } from '@sentry/core';
import type {
  BaseTransportOptions,
  DsnComponents,
  Envelope,
  OfflineStore,
  Transport,
} from '@sentry/core';

import { cachePrivacyPolicy } from '../cachePrivacy';
import type { ConsentController } from '../consent';
import type { ClientLifetime } from '../lifecycle';
import type { MiniappOptions } from '../types';
import {
  createConsentAwareOfflineTransport,
  getTransportRuntime,
  type TransportRuntimeHandle,
} from './consent';
import {
  createMiniappOfflineStore,
  createMiniappTransport,
  type MiniappTransportOptions,
} from './index';
import { offlineTargetId } from './offlineRecords';
import type { MiniappOfflineStore, MiniappOfflineStoreOptions } from './offlineStore';
import { revokeMiniappTransport, shutdownMiniappTransport } from './xhr';

/** 等待闭包仅持有结算句柄与 lifetime；未完成的用户任务不会经 SDK 等待留住退休 client。 */
export function waitForTransport<T>(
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

export interface ManagedTransportHandles {
  transport: (transportOptions: BaseTransportOptions) => Transport;
  getShutdown: () => () => void;
  getRevoke: () => () => void;
  getTransportRuntime: () => TransportRuntimeHandle | undefined;
  initializeStore: (
    dataCollection: Parameters<typeof cachePrivacyPolicy>[1],
    inferIp: string | undefined,
  ) => MiniappOfflineStore | undefined;
}

/** 装配带同意门禁、生命周期守卫与延迟初始化离线存储的 transport 工厂。 */
export function createManagedTransport(params: {
  options: MiniappOptions;
  transportFactory: MiniappOptions['transport'];
  runtimeManaged: boolean;
  dsn: DsnComponents | undefined;
  lifetime: ClientLifetime;
  consent: ConsentController;
  pendingOperationStops: Set<() => void>;
  isDiscardingLogMetrics: () => boolean;
}): ManagedTransportHandles {
  const {
    options,
    transportFactory,
    runtimeManaged,
    dsn,
    lifetime,
    consent,
    pendingOperationStops,
    isDiscardingLogMetrics,
  } = params;
  const usesCustomTransport = typeof transportFactory === 'function';
  let shutdownTransport = (): void => {};
  let revokeTransport = (): void => {};
  let transportRuntime: TransportRuntimeHandle | undefined;
  let offlineStore: MiniappOfflineStore | undefined;
  let pendingStoreConfig: Omit<MiniappOfflineStoreOptions, 'targetId' | 'policyId'> | undefined;

  const canSendEnvelope = (envelope: Envelope): boolean =>
    lifetime.canSend() &&
    (!isDiscardingLogMetrics() || !envelopeContainsItemType(envelope, ['log', 'trace_metric']));

  const guardTransport = (transport: Transport): Transport => ({
    send: (envelope) =>
      canSendEnvelope(envelope) ? transport.send(envelope) : resolvedSyncPromise({}),
    flush: (timeout) =>
      lifetime.state === 'closed' ? Promise.resolve(false) : transport.flush(timeout),
  });

  // Core 构造 transport 时 this 尚不可用；只装配代理，super 完成后使用 Core 的已解析策略。
  const runtimeStore = (
    config: Omit<MiniappOfflineStoreOptions, 'targetId' | 'policyId'>,
  ): OfflineStore => {
    pendingStoreConfig = config;
    return {
      push: (envelope) => offlineStore!.push(envelope),
      unshift: (envelope) => offlineStore!.unshift(envelope),
      shift: () => offlineStore!.shift(),
    };
  };

  const transport = (transportOptions: BaseTransportOptions): Transport => {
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
  };

  return {
    transport,
    getShutdown: () => shutdownTransport,
    getRevoke: () => revokeTransport,
    getTransportRuntime: () => transportRuntime,
    initializeStore: (dataCollection, inferIp) => {
      if (!pendingStoreConfig) return undefined;
      offlineStore = createMiniappOfflineStore(
        {
          ...pendingStoreConfig,
          targetId: dsn ? offlineTargetId(dsn, options.tunnel) : 'no-dsn',
          policyId: cachePrivacyPolicy(options, dataCollection, inferIp),
        },
        () => lifetime.canUseStore(),
      );
      return offlineStore;
    },
  };
}
