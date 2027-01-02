import type { MiniProgramAccountInfo, SDK, SystemInfo } from './types';

export const callPlatformInfo = (
  platformSdk: SDK,
  method: keyof SDK,
): Record<string, unknown> | null => {
  try {
    const fn = platformSdk[method];
    if (typeof fn !== 'function') return null;

    const result = Function.prototype.apply.call(fn, platformSdk, []);
    return result && typeof result === 'object' ? (result as Record<string, unknown>) : null;
  } catch (_error) {
    return null;
  }
};

/** 快照只包含可读字段，不修改宿主对象，也不让一个 getter 丢弃其它设备维度。 */
export function mergePlatformInfo(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
): void {
  // 环境消费者使用的维度可由代理对象或非枚举字段暴露；枚举失败仍尝试这些可读字段。
  const keys = new Set([
    'brand',
    'model',
    'system',
    'platform',
    'version',
    'SDKVersion',
    'language',
    'screenWidth',
    'screenHeight',
  ]);
  try {
    for (const key of Object.keys(source)) keys.add(key);
  } catch (_error) {
    /* 一项宿主结果不可枚举时，仍读取其它可用 API。 */
  }
  for (const key of keys) {
    try {
      const value = source[key];
      if (value !== undefined) target[key] = value;
    } catch (_error) {
      /* 不可读字段单独省略。 */
    }
  }
}

/**
 * 优先聚合分项系统 API，字段不足时读取 getSystemInfoSync。会话内系统信息是静态的，
 * 由调用方缓存，避免被多处 context（client/httpcontext 等）反复重算。
 */
export const computeSystemInfo = (currentSdk: SDK | undefined): SystemInfo | null => {
  try {
    if (!currentSdk) return null;
    const result: Record<string, unknown> = {};
    let hasNewApi = false;

    // 只读取环境快照实际使用的 API。单项不可用时保留其它信息，并继续尝试完整系统 API。
    for (const method of ['getAppBaseInfo', 'getWindowInfo', 'getDeviceInfo'] as const) {
      const info = callPlatformInfo(currentSdk, method);
      if (!info) continue;
      mergePlatformInfo(result, info);
      hasNewApi = true;
    }

    // 分项 API 须至少返回一个核心设备身份字段（brand/model/system）才采纳。部分宿主的
    // 方法存在却返回空壳 {}，此时读取 getSystemInfoSync 获取可用字段，避免产出全 unknown。
    const newApiUsable = hasNewApi && !!(result['brand'] || result['model'] || result['system']);
    if (newApiUsable) {
      return result as unknown as SystemInfo;
    }

    // 分项能力缺失或不完整时，通过 getSystemInfoSync 获取设备信息。
    const syncInfo = callPlatformInfo(currentSdk, 'getSystemInfoSync');
    if (syncInfo) {
      // 支付宝小程序等平台，版本信息可能叫 version 而不是 SDKVersion
      // 归一化只修改 SDK 快照，不能写宿主共享或只读的返回对象。
      const snapshot: Record<string, unknown> = {};
      mergePlatformInfo(snapshot, syncInfo);
      if (!snapshot['SDKVersion'] && snapshot['version']) {
        snapshot['SDKVersion'] = snapshot['version'];
      }
      return snapshot as unknown as SystemInfo;
    }

    // 完整系统 API 也不可用时，保留分项 API 已取得的字段。
    if (hasNewApi) {
      return result as unknown as SystemInfo;
    }

    return null;
  } catch (error) {
    console.warn('[sentry-miniapp] Failed to get system info:', error);
    return null;
  }
};

export const computeAccountInfo = (currentSdk: SDK): MiniProgramAccountInfo => {
  try {
    if (currentSdk.getAccountInfoSync) {
      const info = currentSdk.getAccountInfoSync() as
        { miniProgram?: { appId?: string; version?: string } } | undefined;
      return {
        appId: info?.miniProgram?.appId || 'unknown',
        version: info?.miniProgram?.version || 'unknown',
      };
    }
  } catch (_e) {
    // 忽略：账号信息缺失不应阻断事件上报
  }
  return { appId: 'unknown', version: 'unknown' };
};
