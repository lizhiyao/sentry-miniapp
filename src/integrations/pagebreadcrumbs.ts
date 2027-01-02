import { getClientLifetime, withTelemetryCritical } from '../lifecycle';
import { getClientEnvironment, setClientContext } from '../clientState';
import { addBreadcrumb, getClient } from '@sentry/core';
import type { Client, Integration } from '@sentry/core';

import { subscribeAppLifecycle } from '../appLifecycle';
import { collectKeyValueData, collectUrl, collectUrlName } from '../dataCollection';
import { sdk } from '../crossPlatform';
import {
  addFunctionInstrumentationHandler,
  ensureFunctionInstrumentation,
  registerSubscriptionCleanup,
} from '../instrumentation';

const PAGE_LIFECYCLE_METHODS = ['onLoad', 'onShow', 'onHide', 'onUnload', 'onReady'] as const;

function isUserInteractionHandler(name: string): boolean {
  if ((PAGE_LIFECYCLE_METHODS as readonly string[]).includes(name)) return false;
  if (name.startsWith('_')) return false;

  return (
    /^(on|handle|bind)[A-Z]/.test(name) ||
    /[Tt]ap$/.test(name) ||
    /[Cc]lick$/.test(name) ||
    /[Cc]hange$/.test(name) ||
    /[Ss]ubmit$/.test(name) ||
    /[Ss]croll$/.test(name) ||
    /[Ii]nput$/.test(name)
  );
}

export interface PageBreadcrumbsOptions {
  /** 是否追踪页面生命周期（默认 true） */
  enableLifecycle?: boolean;
  /** 是否追踪用户交互事件（默认 true） */
  enableUserInteraction?: boolean;
  /** 在 core 内置敏感片段之上追加的键名片段，作用于页面入参与导航 URL query */
  sensitiveKeys?: string[];
}

interface PageSubscriber {
  firstPageReady: boolean;
  launchTime: number;
  options: Required<PageBreadcrumbsOptions>;
}

const pageSubscribers = new Map<Client, PageSubscriber>();

function getActivePageEntry(): { client: Client; subscriber: PageSubscriber } | undefined {
  const activeClient = getClient();
  const lifetime = activeClient && getClientLifetime(activeClient);
  const subscriber =
    activeClient && (!lifetime || lifetime.canCollectAutomatic())
      ? pageSubscribers.get(activeClient)
      : undefined;
  return subscriber && activeClient ? { client: activeClient, subscriber } : undefined;
}

function recordPageLifecycle(
  client: Client,
  subscriber: PageSubscriber,
  method: (typeof PAGE_LIFECYCLE_METHODS)[number],
  page: unknown,
  args: unknown[],
): void {
  if (!subscriber.options.enableLifecycle) return;

  const pageObj = page as { route?: string; __route__?: string } | null | undefined;
  const route = collectUrlName(pageObj?.route || pageObj?.__route__ || '') || 'unknown';
  if (getActivePageEntry()?.subscriber !== subscriber) return;
  if ((method === 'onLoad' || method === 'onShow') && route !== 'unknown')
    getClientEnvironment(client).route = route;
  const breadcrumbData: Record<string, unknown> = { action: method, page: route };
  if (method === 'onLoad' && args[0] && typeof args[0] === 'object') {
    // 页面入参就是 URL query，按 dataCollection.urlQueryParams 脱敏后再记；false 时整块不采。
    const query = collectKeyValueData(
      args[0] as Record<string, unknown>,
      client,
      subscriber.options.sensitiveKeys,
    );
    if (query) breadcrumbData['query'] = query;
  }
  if (getActivePageEntry()?.subscriber !== subscriber) return;
  if (method === 'onReady' && !subscriber.firstPageReady && subscriber.launchTime > 0) {
    subscriber.firstPageReady = true;
    const coldStartDuration = Date.now() - subscriber.launchTime;
    breadcrumbData['coldStartDuration'] = coldStartDuration;
    setClientContext(client, 'startup', { coldStartDuration, firstPage: route });
  }

  addBreadcrumb({
    category: 'page.lifecycle',
    message: `${method}: ${route}`,
    level: 'info',
    data: breadcrumbData,
  });
}

function recordUserInteraction(
  client: Client,
  subscriber: PageSubscriber,
  key: string,
  page: unknown,
  event: unknown,
): void {
  if (!subscriber.options.enableUserInteraction) return;

  const pageObj = page as { route?: string; __route__?: string } | null | undefined;
  const route = collectUrlName(pageObj?.route || pageObj?.__route__ || '') || 'unknown';
  const handler = key.slice(0, 128);
  const breadcrumbData: Record<string, unknown> = { handler, page: route };
  if (event && typeof event === 'object') {
    const evt = event as {
      target?: { id?: unknown };
      type?: unknown;
      detail?: { x?: unknown; y?: unknown };
      touches?: Array<{ pageX?: unknown; pageY?: unknown }>;
    };
    if (evt.target) {
      const id = evt.target.id;
      if (typeof id === 'string' && id) breadcrumbData['targetId'] = id.slice(0, 128);
    }
    const type = evt.type;
    if (typeof type === 'string' && type) breadcrumbData['eventType'] = type.slice(0, 64);
    if (evt.detail) {
      if (typeof evt.detail.x === 'number' && Number.isFinite(evt.detail.x))
        breadcrumbData['x'] = evt.detail.x;
      if (typeof evt.detail.y === 'number' && Number.isFinite(evt.detail.y))
        breadcrumbData['y'] = evt.detail.y;
    }
    if (evt.touches && evt.touches.length > 0) {
      const touch = evt.touches[0];
      if (touch) {
        if (typeof touch.pageX === 'number' && Number.isFinite(touch.pageX))
          breadcrumbData['touchX'] = touch.pageX;
        if (typeof touch.pageY === 'number' && Number.isFinite(touch.pageY))
          breadcrumbData['touchY'] = touch.pageY;
      }
    }
  }

  const active = getActivePageEntry();
  if (active?.client !== client || active.subscriber !== subscriber) return;
  addBreadcrumb({
    category: 'user.interaction',
    message: `${handler} on ${route}`,
    level: 'info',
    data: breadcrumbData,
  });
}

/** Page 定义只注入中立 wrapper，回调执行时再按当前 client 选择配置。 */
function instrumentPageOptions(pageOptions: unknown): void {
  if (!pageOptions || typeof pageOptions !== 'object') return;
  const options = pageOptions as Record<string, unknown>;

  for (const method of PAGE_LIFECYCLE_METHODS) {
    const original = options[method] as
      (Function & { __sentryPageCallbackWrapper?: boolean }) | undefined;
    if (
      (original !== undefined && typeof original !== 'function') ||
      original?.__sentryPageCallbackWrapper
    )
      continue;
    const wrapped = function (this: unknown, ...args: unknown[]): unknown {
      const active = getActivePageEntry();
      if (active) {
        try {
          withTelemetryCritical(() =>
            recordPageLifecycle(active.client, active.subscriber, method, this, args),
          );
        } catch (_error) {
          /* 保留原业务回调。 */
        }
      }
      if (typeof original === 'function')
        return Function.prototype.apply.call(original, this, args);
      return undefined;
    };
    Object.defineProperty(wrapped, '__sentryPageCallbackWrapper', { value: true });
    options[method] = wrapped;
  }

  for (const key of Object.keys(options)) {
    const original = options[key] as
      (Function & { __sentryPageCallbackWrapper?: boolean }) | undefined;
    if (
      typeof original !== 'function' ||
      original.__sentryPageCallbackWrapper ||
      !isUserInteractionHandler(key)
    ) {
      continue;
    }
    const wrapped = function (this: unknown, ...args: unknown[]): unknown {
      const active = getActivePageEntry();
      if (active) {
        try {
          withTelemetryCritical(() =>
            recordUserInteraction(active.client, active.subscriber, key, this, args[0]),
          );
        } catch (_error) {
          /* 保留原业务回调。 */
        }
      }
      return Function.prototype.apply.call(original, this, args);
    };
    Object.defineProperty(wrapped, '__sentryPageCallbackWrapper', { value: true });
    options[key] = wrapped;
  }
}

function invokePage(original: Function, thisArg: unknown, args: unknown[]): unknown {
  try {
    withTelemetryCritical(() => instrumentPageOptions(args[0]));
  } catch (_error) {
    /* 冻结或不可读定义不阻断宿主 Page 注册。 */
  }
  return Function.prototype.apply.call(original, thisArg, args);
}

/**
 * 页面与 App 生命周期面包屑。全局 Page 由共享 instrumentation 统一拥有；每个 client
 * 只注册 subscriber，乱序 close 不会拆掉当前 client 的包装或复活旧配置。
 */
export class PageBreadcrumbs implements Integration {
  public name = 'PageBreadcrumbs';

  private readonly _settings: Required<PageBreadcrumbsOptions>;

  constructor(options: PageBreadcrumbsOptions = {}) {
    this._settings = {
      enableLifecycle: true,
      enableUserInteraction: true,
      sensitiveKeys: [],
      ...options,
    };
  }

  public setupOnce(): void {
    const globalObject = globalThis as Record<PropertyKey, unknown>;
    ensureFunctionInstrumentation(globalObject, 'Page');
  }

  public setup(client: Client): void {
    const lifetime = getClientLifetime(client);
    if (lifetime && !lifetime.canCollectAutomatic()) return;
    const subscriber = this._createSubscriber();
    pageSubscribers.set(client, subscriber);
    const cleanups: Array<() => void> = [
      () => {
        if (pageSubscribers.get(client) === subscriber) pageSubscribers.delete(client);
      },
    ];
    registerSubscriptionCleanup(client, cleanups);
    const canContinue = (): boolean =>
      pageSubscribers.get(client) === subscriber && (!lifetime || lifetime.canCollectAutomatic());
    const adopt = (stop: () => void): void => {
      if (canContinue()) cleanups.push(stop);
      else stop();
    };
    if (!canContinue()) return;
    adopt(this._subscribeApp(subscriber));
    if (!canContinue()) return;
    this._subscribeNavigation(client, subscriber, canContinue, adopt);
    if (!canContinue()) return;
    const globalObject = globalThis as Record<PropertyKey, unknown>;
    adopt(addFunctionInstrumentationHandler(globalObject, 'Page', client, invokePage));
  }

  private _createSubscriber(): PageSubscriber {
    return { firstPageReady: false, launchTime: 0, options: this._settings };
  }

  private _subscribeApp(subscriber: PageSubscriber): () => void {
    if (!subscriber.options.enableLifecycle) return () => {};
    const activeSubscriber = (): PageSubscriber | undefined => getActivePageEntry()?.subscriber;
    return subscribeAppLifecycle({
      onLaunch: () => {
        if (activeSubscriber() !== subscriber) return;
        subscriber.launchTime = Date.now();
        this._appBreadcrumb('onLaunch');
      },
      onShow: () => {
        if (activeSubscriber() === subscriber) this._appBreadcrumb('onShow');
      },
      onHide: () => {
        if (activeSubscriber() === subscriber) this._appBreadcrumb('onHide');
      },
    });
  }

  /** 导航 API 是尝试跳转的 breadcrumb，不将目标当作已到达页面或写共享 scope。 */
  private _subscribeNavigation(
    client: Client,
    subscriber: PageSubscriber,
    canContinue: () => boolean,
    adopt: (stop: () => void) => void,
  ): void {
    if (!subscriber.options.enableLifecycle) return;
    let host: Record<string, unknown>;
    try {
      host = sdk() as unknown as Record<string, unknown>;
    } catch (_error) {
      return;
    }
    for (const action of ['navigateTo', 'redirectTo', 'switchTab', 'reLaunch', 'navigateBack']) {
      if (!canContinue()) return;
      adopt(
        addFunctionInstrumentationHandler(host, action, client, (original, thisArg, args) => {
          try {
            withTelemetryCritical(() => {
              const options = args[0] as { url?: unknown; delta?: unknown } | undefined;
              const rawTo = action === 'navigateBack' ? 'back' : options?.url;
              const to =
                typeof rawTo === 'string'
                  ? collectUrl(rawTo, client, subscriber.options.sensitiveKeys)
                  : '';
              const pages = (
                globalThis as {
                  getCurrentPages?: () => Array<{ route?: string; __route__?: string }>;
                }
              ).getCurrentPages?.();
              const page = pages?.[pages.length - 1];
              const from = collectUrlName(page?.route ?? page?.__route__ ?? '');
              const delta = action === 'navigateBack' ? options?.delta : undefined;
              const active = getActivePageEntry();
              // 宿主 getter 可同步关闭 client；退休后不得继续产出遥测。
              if (active?.client !== client || active.subscriber !== subscriber) return;
              addBreadcrumb({
                category: 'navigation',
                type: 'navigation',
                message: `Navigation ${action}: ${from} -> ${to}`,
                data: {
                  action,
                  from,
                  to,
                  ...(typeof delta === 'number' &&
                    Number.isSafeInteger(delta) &&
                    delta > 0 && { delta }),
                },
              });
            });
          } catch (_error) {
            /* getter、collector 或用户 hook 失败不能改变宿主调用。 */
          }
          return Function.prototype.apply.call(original, thisArg, args);
        }),
      );
    }
  }

  private _appBreadcrumb(method: string): void {
    withTelemetryCritical(() =>
      addBreadcrumb({
        category: 'app.lifecycle',
        message: `App.${method}`,
        level: 'info',
        data: { action: method },
      }),
    );
  }
}

export const pageBreadcrumbsIntegration = (options?: PageBreadcrumbsOptions): Integration =>
  new PageBreadcrumbs(options);
