import { addBreadcrumb, getClient } from '@sentry/core';
import type { Client, Integration } from '@sentry/core';
import { sdk } from '../crossPlatform';
import { subscribeNativeEvent } from '../nativeEvents';
import { setClientContext } from '../clientState';
import { getClientLifetime, withTelemetryCritical } from '../lifecycle';

/** 网络状态属于 client；同一 integration 对象可以被多个 client 复用。 */
export class NetworkStatusIntegration implements Integration {
  public name = 'NetworkStatus';
  private readonly _owners = new WeakSet<Client>();

  public setup(client: Client): void {
    if (this._owners.has(client)) return;
    const lifetime = getClientLifetime(client);
    if (lifetime && !lifetime.canCollectAutomatic()) return;
    let owner: Client | undefined = client;
    let lastConnected: boolean | null = null;
    let observedChange = false;
    let source: ReturnType<typeof sdk> | undefined;
    let release: (() => void) | undefined;
    this._owners.add(client);
    const isActive = (): boolean =>
      !!owner &&
      getClient() === owner &&
      owner.getOptions().enabled !== false &&
      (!lifetime || lifetime.canCollectAutomatic());
    const collect = (
      res: { networkType?: string; isConnected?: boolean },
      changed: boolean,
    ): void => {
      if (!isActive() || (!changed && observedChange)) return;
      withTelemetryCritical(() => {
        try {
          const current = owner!;
          const networkType = res.networkType || 'unknown';
          if (!isActive()) return;
          const connectedValue = changed ? res.isConnected : undefined;
          const connected = connectedValue !== undefined ? connectedValue : networkType !== 'none';
          if (!isActive()) return;
          const reconnect = changed && connected && lastConnected === false;
          lastConnected = connected;
          if (changed) observedChange = true;
          setClientContext(current, 'network', { type: networkType, isConnected: connected });
          if (!changed) return;
          addBreadcrumb({
            category: 'network.change',
            message: `网络状态变化: ${networkType}`,
            level: connected ? 'info' : 'warning',
            data: { networkType, isConnected: connected },
          });
          // 起始同步，等待在 owner scope 外；拒绝被接住，不制造全局 rejection。
          if (reconnect && isActive()) void Promise.resolve(current.flush()).catch(() => {});
        } catch (_error) {
          /* 宿主数据或同步 flush 故障不阻断宿主。 */
        }
      });
    };
    const handler = (res: { networkType?: string; isConnected?: boolean }): void =>
      collect(res, true);
    const cleanup = (): void => {
      const held = owner;
      if (!held) return;
      owner = undefined;
      lastConnected = null;
      this._owners.delete(held);
      source = undefined;
      const stop = release;
      release = undefined;
      stop?.();
    };
    const detach = lifetime?.registerStop(cleanup);
    client.registerCleanup(() => {
      detach?.();
      cleanup();
    });
    source = sdk();
    try {
      if (typeof source?.getNetworkType === 'function')
        source.getNetworkType({
          success: (res: { networkType?: string; isConnected?: boolean }) => collect(res, false),
        });
    } catch (_error) {
      /* 一个能力不可用不阻断另一个监听。 */
    }
    subscribeNativeEvent(
      source,
      'onNetworkStatusChange',
      'offNetworkStatusChange',
      handler,
      isActive,
      (stop) => {
        release = stop;
      },
    );
  }
}

/** 每次装配创建独立实例，资源仍由 client lifetime 管理。 */
export function networkStatusIntegration(): Integration {
  return new NetworkStatusIntegration();
}
