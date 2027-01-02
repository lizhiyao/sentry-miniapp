// 各平台全局对象通过下方 PLATFORMS 表 + globalThis 动态检测，
// 平台清单集中在 PLATFORMS 单一来源。

import { callPlatformInfo, computeAccountInfo, computeSystemInfo } from './platform/systemInfo';
import { getPerformanceManagerFromSdk } from './platform/performance';
import type {
  AppName,
  DetectedPlatform,
  MiniProgramAccountInfo,
  MiniappPlatform,
  MiniappStorageApiName,
  SDK,
  SystemInfo,
} from './platform/types';

export type {
  AppName,
  MiniProgramAccountInfo,
  MiniappPlatform,
  MiniappStorageApiName,
  SystemInfo,
} from './platform/types';
export {
  now,
  epochNow,
  type PerformanceEntry,
  type NavigationPerformanceEntry,
  type RenderPerformanceEntry,
  type ResourcePerformanceEntry,
  type UserTimingPerformanceEntry,
  type PerformanceObserverCallback,
  type PerformanceManager,
  type PerformanceObserver,
} from './platform/performance';

function addGlobalObjectCandidate(candidates: unknown[], seen: Set<unknown>, value: unknown): void {
  if (
    value === null ||
    (typeof value !== 'object' && typeof value !== 'function') ||
    seen.has(value)
  ) {
    return;
  }
  seen.add(value);
  candidates.push(value);
}

/**
 * 获取当前运行时可见的 JS 全局对象候选。
 *
 * 小游戏等宿主里可能出现 `global !== globalThis`，且三方注入器可能写入不同全局对象；
 * 因此需要返回全部候选而不是只返回一个“主全局”。顺序保留常见注入器的探测顺序。
 */
export const getGlobalObjectCandidates = (): unknown[] => {
  const candidates: unknown[] = [];
  const seen = new Set<unknown>();

  if (typeof window !== 'undefined') addGlobalObjectCandidate(candidates, seen, window);
  if (typeof global !== 'undefined') addGlobalObjectCandidate(candidates, seen, global);
  if (typeof globalThis !== 'undefined') addGlobalObjectCandidate(candidates, seen, globalThis);
  if (typeof self !== 'undefined') addGlobalObjectCandidate(candidates, seen, self);

  return candidates;
};

/**
 * 判断当前运行时是否为标准浏览器环境（含 uni-app H5、Taro H5、纯 Web 等）。
 * 仅在所有小程序全局对象都未命中时作为兜底分支调用。
 */
const isBrowserRuntime = (): boolean => {
  return (
    typeof window !== 'undefined' &&
    window !== null &&
    typeof document !== 'undefined' &&
    document !== null
  );
};

/**
 * 平台描述表：全局对象名 → 平台标识。平台检测的唯一来源，getSDK() / getAppName() /
 * isMiniappEnvironment() 均基于此。数组顺序只作为宿主信号无法消除多对象歧义时的兼容回退，
 * 新增平台只需改这一处。
 */
const PLATFORMS: ReadonlyArray<{ global: string; name: MiniappPlatform }> = [
  { global: 'wx', name: 'wechat' },
  { global: 'my', name: 'alipay' },
  { global: 'tt', name: 'bytedance' },
  { global: 'dd', name: 'dingtalk' },
  { global: 'qq', name: 'qq' },
  { global: 'swan', name: 'swan' },
  { global: 'ks', name: 'kuaishou' },
  { global: 'kwaigame', name: 'kuaishou' },
];

const BYTEDANCE_HOST_NAMES = new Set([
  'toutiao',
  'douyin',
  'douyin_lite',
  'news_article_lite',
  'aweme_hotsoon',
  'xigua',
  'douyin_web',
]);

const inferPlatformFromAppId = (appId: unknown): AppName | null => {
  if (typeof appId !== 'string') return null;
  if (appId.startsWith('tt')) return 'bytedance';
  if (appId.startsWith('wx')) return 'wechat';
  return null;
};

/** 单个候选或信号不可读时，只跳过该字段，不丢弃其它可用的平台证据。 */
const readPlatformField = (source: unknown, key: string): unknown => {
  try {
    return (source as Record<string, unknown> | null | undefined)?.[key];
  } catch (_error) {
    return undefined;
  }
};

/**
 * 从宿主 API 返回值推断真实平台，仅识别有稳定、平台专属格式的信号。
 * 该推断只在多个平台全局对象共存时使用，失败时由 detectPlatform 按 PLATFORMS 顺序选择首个候选。
 */
const inferPlatformFromRuntime = (platformSdk: SDK): AppName | null => {
  const envInfo = callPlatformInfo(platformSdk, 'getEnvInfoSync');
  const envPlatform = inferPlatformFromAppId(
    readPlatformField(readPlatformField(envInfo, 'microapp'), 'appId'),
  );
  if (envPlatform) return envPlatform;

  const userDataPath = readPlatformField(readPlatformField(envInfo, 'common'), 'USER_DATA_PATH');
  if (typeof userDataPath === 'string') {
    if (userDataPath.startsWith('ttfile://')) return 'bytedance';
    if (userDataPath.startsWith('wxfile://')) return 'wechat';
  }

  const systemInfo = callPlatformInfo(platformSdk, 'getSystemInfoSync');
  const hostName =
    readPlatformField(systemInfo, 'appName') ?? readPlatformField(systemInfo, 'hostName');
  if (typeof hostName === 'string' && BYTEDANCE_HOST_NAMES.has(hostName.toLowerCase())) {
    return 'bytedance';
  }

  // 快手宿主与 wx 兼容对象共存时，以系统信息中的宿主标记选择真实 API。
  const host = readPlatformField(systemInfo, 'host');
  const hostEnv = typeof host === 'string' ? host : readPlatformField(host, 'env');
  if (
    typeof hostEnv === 'string' &&
    ['KUAISHOU', 'NEBULA', '快手', '快手极速版', '快看点'].includes(hostEnv)
  ) {
    return 'kuaishou';
  }

  const accountInfo = callPlatformInfo(platformSdk, 'getAccountInfoSync');
  const accountPlatform = inferPlatformFromAppId(
    readPlatformField(readPlatformField(accountInfo, 'miniProgram'), 'appId'),
  );
  if (accountPlatform) return accountPlatform;

  const launchOptions = callPlatformInfo(platformSdk, 'getLaunchOptionsSync');
  const launchPlatform = inferPlatformFromAppId(
    readPlatformField(readPlatformField(launchOptions, 'extra'), 'appId'),
  );
  if (launchPlatform) return launchPlatform;

  return null;
};

/**
 * 检测当前平台。单一命中直接返回；多个平台对象共存时优先采用宿主 API 的明确证据，
 * 无法判定时按 PLATFORMS 顺序选择首个候选，未命中返回 null。
 */
export const detectPlatform = (): DetectedPlatform | null => {
  const g = globalThis as Record<string, unknown>;
  const candidates: DetectedPlatform[] = [];
  for (const platform of PLATFORMS) {
    const platformSdk = readPlatformField(g, platform.global);
    if (typeof platformSdk === 'object' && platformSdk !== null) {
      candidates.push({ sdk: platformSdk as SDK, name: platform.name });
    }
  }

  if (candidates.length <= 1) {
    return candidates[0] ?? null;
  }

  const inferredPlatforms = new Set<AppName>();
  for (const candidate of candidates) {
    const inferredPlatform = inferPlatformFromRuntime(candidate.sdk);
    if (inferredPlatform && candidates.some((item) => item.name === inferredPlatform)) {
      inferredPlatforms.add(inferredPlatform);
    }
  }

  if (inferredPlatforms.size === 1) {
    const [inferredPlatform] = inferredPlatforms;
    // 宿主证据只用于选择同名候选对象，不能把 A 平台 SDK 与 B 平台名称拼在一起；
    // Storage 消费入口会按 name 选择参数适配，二者错配会破坏请求和存储归属。
    return candidates.find((item) => item.name === inferredPlatform) ?? candidates[0] ?? null;
  }

  return candidates[0] ?? null;
};

let _detectedPlatform: DetectedPlatform | null | undefined;

const resolvePlatform = (): DetectedPlatform | null => {
  // 只固定成功宿主；未就绪或 getter 暂时不可读时，下次显式调用继续探测。
  if (!_detectedPlatform) {
    _detectedPlatform = detectPlatform();
  }
  return _detectedPlatform;
};

/** 对象参数 Storage 的同步失败以 error 返回；仅 SDK 的归一化调用转为异常。 */
function assertStorageSuccess(result: unknown, allowMissing = false): void {
  if (!result || typeof result !== 'object') return;
  const error = (result as { error?: unknown }).error;
  if (typeof error === 'number' && error !== 0 && !(allowMissing && error === 11))
    throw new Error(`Miniapp Storage operation failed (${error})`);
}

/** 只在 SDK 存储消费入口归一化；不改写宿主方法、返回结构或安装可写标记。 */
export function getStorageApi(
  source: Record<string, unknown>,
  name: MiniappStorageApiName,
): Function | undefined {
  const method = source[name];
  if (typeof method !== 'function') return undefined;
  const detected = resolvePlatform();
  if (
    !detected ||
    (detected.sdk as unknown) !== source ||
    (detected.name !== 'alipay' && detected.name !== 'dingtalk')
  )
    return method;
  return function (key: string, data?: unknown) {
    const result = Function.prototype.apply.call(method, source, [
      name === 'setStorageSync' ? { key, data } : { key },
    ]);
    assertStorageSuccess(result, name === 'getStorageSync');
    return name === 'getStorageSync' ? (result ? result.data : null) : undefined;
  };
}

const getSDK = (): SDK => {
  const detected = resolvePlatform();

  if (!detected) {
    if (isBrowserRuntime()) {
      console.warn(
        '[sentry-miniapp] 检测到当前运行在浏览器/H5 环境（如 uni-app H5、Taro H5）。\n' +
          '本 SDK 仅适配各小程序平台，不支持浏览器原生信号（window.onerror、fetch/XHR 拦截、PerformanceObserver 等）。\n' +
          '建议改用 Sentry 官方浏览器 SDK：@sentry/browser。\n' +
          '若使用 uni-app/Taro，可结合条件编译按端引入：H5 用 @sentry/browser，小程序端用 sentry-miniapp。\n' +
          '详情参考：https://docs.sentry.io/platforms/javascript/',
      );
    } else {
      console.warn('[sentry-miniapp] 未检测到已支持的小程序平台，SDK 将以降级模式运行');
    }
    // 返回带有空操作方法的默认 SDK，而非抛出异常
    return {
      request: () => {},
      httpRequest: () => {},
      getSystemInfoSync: () => ({}),
    };
  }

  // 返回真实宿主；request/httpRequest 特性检测和 Storage 归一化由消费入口分别处理。
  return detected.sdk;
};

/**
 * 获取平台名称
 */
const getAppName = (): AppName => {
  return resolvePlatform()?.name ?? 'unknown';
};

// 系统信息记忆化：成功结果在一次会话内静态，故缓存避免每事件重算。
// 但结果为 null（平台 API 未就绪 / 偶发异常）时**不缓存**，下次调用重试——否则一次瞬时
// 失败会把整个会话的 device/os/app context 永久毒化为 unknown（生产无 resetPlatformCache）。
let _systemInfo: SystemInfo | null = null;
const getSystemInfo = (): SystemInfo | null => {
  if (_systemInfo === null) {
    _systemInfo = computeSystemInfo(resolvePlatform()?.sdk);
  }
  return _systemInfo;
};

// 账号信息记忆化：appId / 版本一次会话内静态，缓存避免 HttpContext 每事件重复
// getAccountInfoSync（此前每事件取两次：appName + appVersion 各调一次）。
// 与 getSystemInfo 同策略：全 unknown（API 未就绪/偶发异常）时不缓存，下次重试避免毒化整会话。
let _accountInfo: MiniProgramAccountInfo | null = null;
const getAccountInfo = (): MiniProgramAccountInfo => {
  if (_accountInfo === null) {
    const computed = computeAccountInfo(getSDK());
    if (computed.appId !== 'unknown' || computed.version !== 'unknown') {
      _accountInfo = computed;
    }
    return computed;
  }
  return _accountInfo;
};

/**
 * 检查是否在小程序环境中
 */
const isMiniappEnvironment = (): boolean => {
  return getAppName() !== 'unknown';
};

// 两个入口共享 resolvePlatform 的惰性探测结果，宿主未就绪时仍可重试。
export const sdk = getSDK;
export const appName = getAppName;

const MINIAPP_PLATFORMS = new Set<MiniappPlatform>(PLATFORMS.map((platform) => platform.name));

/**
 * 解析事件使用的小程序宿主标记。`miniappPlatform` 优先，`platform`
 * 仅作兼容别名；非法 JavaScript 入参不会污染 Sentry 顶层平台语义。
 */
export const resolveMiniappPlatform = (options: {
  miniappPlatform?: unknown;
  platform?: unknown;
}): AppName => {
  const optionName = options.miniappPlatform !== undefined ? 'miniappPlatform' : 'platform';
  const configured = options[optionName];

  if (configured === undefined) {
    return appName();
  }
  if (typeof configured === 'string' && MINIAPP_PLATFORMS.has(configured as MiniappPlatform)) {
    return configured as MiniappPlatform;
  }

  console.warn(
    `[sentry-miniapp] 忽略无效的 ${optionName}=${String(configured)}；` +
      '请使用 wechat、alipay、bytedance、qq、swan、dingtalk 或 kuaishou，SDK 将改用自动识别结果。',
  );
  return appName();
};

// 小游戏环境检测缓存
let _isMinigame: boolean | null = null;

/**
 * 判断当前是否运行在「小游戏」环境（微信 / 抖音 / 快手小游戏等）。
 *
 * 小游戏与小程序的运行时差异：小游戏没有 App()/Page()/getCurrentPages() 等
 * 页面与路由构造函数，但同样存在平台 sdk（wx/tt/qq…）。因此判定规则为：
 * 检测到平台 sdk，且不存在 App/Page/getCurrentPages，或存在全局 GameGlobal。
 */
export const isMinigame = (): boolean => {
  if (_isMinigame === null) {
    if (!isMiniappEnvironment()) return false;
    const g = globalThis as Record<string, unknown>;
    try {
      const hasGameGlobal = typeof g['GameGlobal'] !== 'undefined';
      const lacksMiniprogramHost =
        typeof g['App'] !== 'function' &&
        typeof g['Page'] !== 'function' &&
        typeof g['getCurrentPages'] !== 'function';
      _isMinigame = hasGameGlobal || lacksMiniprogramHost;
    } catch (_error) {
      // 不可读入口不是小游戏证据；保守选择小程序能力，交给 producer 特性检测。
      return false;
    }
  }
  return _isMinigame;
};

/** 统一重置平台解析及其派生缓存，仅供测试使用。 */
export const resetPlatformCache = (): void => {
  _detectedPlatform = undefined;
  _isMinigame = null;
  _systemInfo = null;
  _accountInfo = null;
};

export const getPerformanceManager = () => getPerformanceManagerFromSdk(sdk);

export { getSDK, getSystemInfo, getAccountInfo, isMiniappEnvironment };
