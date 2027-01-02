import type { SDK } from './types';

/**
 * 性能指标类型
 */
export interface PerformanceEntry {
  name: string;
  entryType: string;
  startTime: number;
  duration: number;
}

/**
 * 导航性能指标
 */
export interface NavigationPerformanceEntry extends PerformanceEntry {
  entryType: 'navigation';
  // 小程序启动相关
  appLaunchTime?: number;
  pageReadyTime?: number;
  firstRenderTime?: number;
  // 页面导航相关
  navigationStart?: number;
  navigationEnd?: number;
  loadEventStart?: number;
  loadEventEnd?: number;
}

/**
 * 渲染性能指标
 */
export interface RenderPerformanceEntry extends PerformanceEntry {
  entryType: 'render';
  // 渲染相关
  renderStart?: number;
  renderEnd?: number;
  // 脚本执行
  scriptStart?: number;
  scriptEnd?: number;
}

/**
 * 资源加载性能指标
 */
export interface ResourcePerformanceEntry extends PerformanceEntry {
  entryType: 'resource';
  // 资源类型
  initiatorType?: string;
  // 网络时序
  fetchStart?: number;
  domainLookupStart?: number;
  domainLookupEnd?: number;
  connectStart?: number;
  connectEnd?: number;
  requestStart?: number;
  responseStart?: number;
  responseEnd?: number;
  // 资源大小
  transferSize?: number;
  encodedBodySize?: number;
  decodedBodySize?: number;
}

/**
 * 用户交互性能指标
 */
export interface UserTimingPerformanceEntry extends PerformanceEntry {
  entryType: 'measure' | 'mark';
  detail?: unknown;
}

/**
 * Performance Observer 回调
 */
export interface PerformanceObserverCallback {
  (entries: PerformanceEntry[]): void;
}

/**
 * Performance API 管理器接口
 */
export interface PerformanceManager {
  /** 宿主明确提供、与 entry.startTime 同一时钟的 epoch 毫秒原点。缺失时不推算。 */
  readonly timeOrigin?: number;
  // 当前时间。微信小游戏文档返回微秒，SDK 内部统一归一为毫秒后使用。
  now?: () => number;

  // 获取性能条目
  getEntries(): PerformanceEntry[];
  getEntriesByType(type: string): PerformanceEntry[];
  getEntriesByName(name: string, type?: string): PerformanceEntry[];

  // 标记和测量
  mark(name: string): void;
  measure(name: string, startMark?: string, endMark?: string): void;

  // 清除
  clearMarks(name?: string): void;
  clearMeasures(name?: string): void;

  /** 创建性能观察者；小游戏等宿主可能只提供 `now()`，因此该能力可选。 */
  createObserver?(callback: PerformanceObserverCallback): PerformanceObserver;
}

/**
 * Performance Observer 接口
 */
export interface PerformanceObserver {
  observe(options: { entryTypes: string[] }): void;
  disconnect(): void;
}

/**
 * 获取性能管理器
 */
export const getPerformanceManagerFromSdk = (getSdk: () => SDK): PerformanceManager | null => {
  try {
    const currentSdk = getSdk();
    const getPerformance = currentSdk.getPerformance;
    if (typeof getPerformance === 'function') {
      return Function.prototype.apply.call(getPerformance, currentSdk, []);
    }
  } catch (error) {
    try {
      console.warn('Failed to get performance manager:', error);
    } catch (_error) {
      /* 可选性能 API 的告警失败不能阻断 SDK 初始化。 */
    }
  }
  return null;
};

/**
 * 时长时钟：用于**测量时长 / 间隔**（帧间隔、SDK 安装至首帧等），返回毫秒。
 *
 * 刻意用 Date.now() 而非平台 Performance.now()：后者在小游戏里单位不可靠——同一份代码在
 * 微信开发者工具返回毫秒、真机返回微秒（见 issue #167），且官方文档并未明确单位，按平台写死
 * 会在某个环境下整体偏差 1000 倍。Date.now() 在所有平台都是无歧义毫秒；这些指标粒度（≥16ms）
 * 也用不上亚毫秒精度，时钟回拨 / 改表由各采样点自身的「超大 delta 视为断点」兜底。
 *
 * 与 epochNow() 实现相同（均为墙钟 epoch 毫秒），但刻意分成两个函数以区分语义：now() 仅用于
 * 差值（时长），epochNow() 用于需要绝对时间点的场景（如 Sentry span 时间戳）。
 */
export const now = (): number => Date.now();

/**
 * 墙钟时间戳（Unix epoch 毫秒）。用于需要**绝对时间点**的场景，如 Sentry span 的
 * startTime / endTimestamp。与 now() 刻意区分调用语义，避免把时长采样点直接当业务时间点使用。
 */
export const epochNow = (): number => Date.now();
