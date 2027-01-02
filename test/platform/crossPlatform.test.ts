import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

describe('CrossPlatform', () => {
  let originalGlobal: any;

  beforeEach(() => {
    // 保存原始的全局对象
    originalGlobal = {
      wx: (global as any).wx,
      my: (global as any).my,
      tt: (global as any).tt,
      dd: (global as any).dd,
      qq: (global as any).qq,
      swan: (global as any).swan,
      ks: (global as any).ks,
    };

    // 清理全局对象
    delete (global as any).wx;
    delete (global as any).my;
    delete (global as any).tt;
    delete (global as any).dd;
    delete (global as any).qq;
    delete (global as any).swan;
    delete (global as any).ks;

    // 重置缓存的 appName - 通过重新导入模块来清理缓存
    vi.resetModules();

    vi.clearAllMocks();
  });

  afterEach(() => {
    // 恢复原始的全局对象
    (global as any).wx = originalGlobal.wx;
    (global as any).my = originalGlobal.my;
    (global as any).tt = originalGlobal.tt;
    (global as any).dd = originalGlobal.dd;
    (global as any).qq = originalGlobal.qq;
    (global as any).swan = originalGlobal.swan;
    (global as any).ks = originalGlobal.ks;
  });

  describe('getSDK', () => {
    it('should return wx SDK when available', async () => {
      const mockWx = {
        request: vi.fn(),
        getSystemInfoSync: vi.fn(),
        onError: vi.fn(),
      };
      (global as any).wx = mockWx;

      const { getSDK } = await import('../../src/crossPlatform');
      const result = getSDK();
      expect(result).toBe(mockWx);
    });

    it('多个平台全局对象共存时，按 PLATFORMS 顺序 first-match（wx 优先于 my）', async () => {
      const mockWx = { request: vi.fn() };
      const mockMy = { request: vi.fn() };
      (global as any).wx = mockWx;
      (global as any).my = mockMy;

      const { getSDK, appName, detectPlatform } = await import('../../src/crossPlatform');
      expect(getSDK()).toBe(mockWx);
      expect(appName()).toBe('wechat');
      expect(detectPlatform()?.name).toBe('wechat');
    });

    it('wx / tt 共存时根据抖音宿主 appName 自动识别为 bytedance', async () => {
      const mockWx = { request: vi.fn(), getSystemInfoSync: vi.fn(() => ({})) };
      const mockTt = {
        request: vi.fn(),
        getSystemInfoSync: vi.fn(() => ({ appName: 'Douyin' })),
      };
      (global as any).wx = mockWx;
      (global as any).tt = mockTt;

      const { getSDK, appName, detectPlatform } = await import('../../src/crossPlatform');
      expect(getSDK()).toBe(mockTt);
      expect(appName()).toBe('bytedance');
      expect(detectPlatform()).toEqual({ sdk: mockTt, name: 'bytedance' });
    });

    it('兼容对象返回抖音 hostName 时选择同名 tt 对象，避免 SDK 与平台名称错配', async () => {
      const compatibleWx = {
        request: vi.fn(),
        getSystemInfoSync: vi.fn(() => ({ hostName: 'Douyin' })),
      };
      (global as any).wx = compatibleWx;
      const mockTt = { request: vi.fn() };
      (global as any).tt = mockTt;

      const { getSDK, appName } = await import('../../src/crossPlatform');
      expect(getSDK()).toBe(mockTt);
      expect(appName()).toBe('bytedance');
    });

    it('通过抖音环境数据路径识别 bytedance', async () => {
      (global as any).wx = { request: vi.fn() };
      const mockTt = {
        request: vi.fn(),
        getEnvInfoSync: vi.fn(() => ({
          common: { USER_DATA_PATH: 'ttfile://user' },
        })),
      };
      (global as any).tt = mockTt;

      const { detectPlatform } = await import('../../src/crossPlatform');
      expect(detectPlatform()).toEqual({ sdk: mockTt, name: 'bytedance' });
    });

    it('wx / tt 共存时根据微信 AppID 保持使用 wx 宿主', async () => {
      const mockWx = {
        request: vi.fn(),
        getAccountInfoSync: vi.fn(() => ({ miniProgram: { appId: 'wx1234567890' } })),
      };
      (global as any).wx = mockWx;
      (global as any).tt = { request: vi.fn(), getSystemInfoSync: vi.fn(() => ({})) };

      const { detectPlatform } = await import('../../src/crossPlatform');
      expect(detectPlatform()).toEqual({ sdk: mockWx, name: 'wechat' });
    });

    it('wx / tt 共存但 AppID 无法识别时保留历史 first-match', async () => {
      const mockWx = { request: vi.fn() };
      (global as any).wx = mockWx;
      (global as any).tt = {
        request: vi.fn(),
        getAccountInfoSync: vi.fn(() => ({ miniProgram: { appId: 'unknown-app-id' } })),
      };

      const { detectPlatform } = await import('../../src/crossPlatform');
      expect(detectPlatform()).toEqual({ sdk: mockWx, name: 'wechat' });
    });

    it.each([
      ['getEnvInfoSync', () => ({ microapp: { appId: 'tt1234567890' } })],
      ['getAccountInfoSync', () => ({ miniProgram: { appId: 'tt1234567890' } })],
      ['getLaunchOptionsSync', () => ({ extra: { appId: 'tt1234567890' } })],
    ])('通过 %s 返回的抖音 AppID 识别 bytedance', async (method, getInfo) => {
      (global as any).wx = { request: vi.fn() };
      const mockTt = { request: vi.fn(), [method]: vi.fn(getInfo) };
      (global as any).tt = mockTt;

      const { detectPlatform } = await import('../../src/crossPlatform');
      expect(detectPlatform()).toEqual({ sdk: mockTt, name: 'bytedance' });
    });

    it('宿主信息 API 抛错或没有明确证据时保留历史 first-match', async () => {
      const mockWx = {
        request: vi.fn(),
        getSystemInfoSync: vi.fn(() => {
          throw new Error('not ready');
        }),
      };
      (global as any).wx = mockWx;
      (global as any).tt = { request: vi.fn(), getSystemInfoSync: vi.fn(() => ({})) };

      const { getSDK, appName } = await import('../../src/crossPlatform');
      expect(getSDK()).toBe(mockWx);
      expect(appName()).toBe('wechat');
    });

    it('宿主信息 API getter 抛错时保留历史 first-match', async () => {
      const mockWx = { request: vi.fn() };
      Object.defineProperty(mockWx, 'getSystemInfoSync', {
        get: () => {
          throw new Error('unsupported getter');
        },
      });
      (global as any).wx = mockWx;
      (global as any).tt = { request: vi.fn() };

      const { getSDK, appName } = await import('../../src/crossPlatform');
      expect(getSDK()).toBe(mockWx);
      expect(appName()).toBe('wechat');
    });

    it('不同候选对象返回冲突平台信号时保留历史 first-match', async () => {
      const mockWx = {
        request: vi.fn(),
        getEnvInfoSync: vi.fn(() => ({ common: { USER_DATA_PATH: 'wxfile://user' } })),
      };
      (global as any).wx = mockWx;
      (global as any).tt = {
        request: vi.fn(),
        getSystemInfoSync: vi.fn(() => ({ appName: 'Douyin' })),
      };

      const { getSDK, appName } = await import('../../src/crossPlatform');
      expect(getSDK()).toBe(mockWx);
      expect(appName()).toBe('wechat');
    });

    it('sdk 与 appName 共享同一次平台解析结果', async () => {
      (global as any).wx = { request: vi.fn() };
      const getSystemInfoSync = vi
        .fn<() => Record<string, string>>()
        .mockReturnValueOnce({ appName: 'Douyin' })
        .mockImplementation(() => {
          throw new Error('transient failure');
        });
      const mockTt = { request: vi.fn(), getSystemInfoSync };
      (global as any).tt = mockTt;

      const { getSDK, appName } = await import('../../src/crossPlatform');
      expect(getSDK()).toBe(mockTt);
      expect(appName()).toBe('bytedance');
      expect(getSystemInfoSync).toHaveBeenCalledTimes(1);
    });

    it('should return my SDK when wx not available but my is', async () => {
      const mockMy = {
        request: vi.fn(),
        getSystemInfoSync: vi.fn(),
      };
      (global as any).my = mockMy;

      const { getSDK } = await import('../../src/crossPlatform');
      const result = getSDK();
      expect(result).toBe(mockMy);
    });

    it('should return tt SDK when wx and my not available but tt is', async () => {
      const mockTt = {
        request: vi.fn(),
        getSystemInfoSync: vi.fn(),
      };
      (global as any).tt = mockTt;

      const { getSDK } = await import('../../src/crossPlatform');
      const result = getSDK();
      expect(result).toBe(mockTt);
    });

    it('should return dd SDK when others not available but dd is', async () => {
      const mockDd = {
        httpRequest: vi.fn(),
        getSystemInfoSync: vi.fn(),
      };
      (global as any).dd = mockDd;

      const { getSDK } = await import('../../src/crossPlatform');
      const result = getSDK();
      expect(result).toBe(mockDd);
    });

    it('should return qq SDK when others not available but qq is', async () => {
      const mockQq = {
        request: vi.fn(),
        getSystemInfoSync: vi.fn(),
      };
      (global as any).qq = mockQq;

      const { getSDK } = await import('../../src/crossPlatform');
      const result = getSDK();
      expect(result).toBe(mockQq);
    });

    it('should return swan SDK when others not available but swan is', async () => {
      const mockSwan = {
        request: vi.fn(),
        getSystemInfoSync: vi.fn(),
      };
      (global as any).swan = mockSwan;

      const { getSDK } = await import('../../src/crossPlatform');
      const result = getSDK();
      expect(result).toBe(mockSwan);
    });

    it('should return ks SDK when others not available but ks is', async () => {
      const mockKs = {
        request: vi.fn(),
      };
      (global as any).ks = mockKs;

      const { getSDK } = await import('../../src/crossPlatform');
      const result = getSDK();
      expect(result).toBe(mockKs);
    });

    it('should return fallback SDK when no platform available', async () => {
      const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { getSDK } = await import('../../src/crossPlatform');
      const result = getSDK();
      expect(result).toBeDefined();
      expect(typeof result.request).toBe('function');
      expect(() => result.request?.({})).not.toThrow();
      expect(() => result.httpRequest?.({})).not.toThrow();
      expect(result.getSystemInfoSync?.()).toEqual({});
      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('未检测到已支持的小程序平台'),
      );
      consoleSpy.mockRestore();
    });

    it('should suggest @sentry/browser when running in a browser/H5 environment', async () => {
      const originalWindow = (global as any).window;
      const originalDocument = (global as any).document;
      (global as any).window = {};
      (global as any).document = {};

      const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const { getSDK } = await import('../../src/crossPlatform');
        const result = getSDK();
        expect(result).toBeDefined();
        expect(typeof result.request).toBe('function');
        expect(consoleSpy).toHaveBeenCalledTimes(1);
        const message = (consoleSpy.mock.calls[0] as unknown[])[0] as string;
        expect(message).toContain('浏览器/H5 环境');
        expect(message).toContain('@sentry/browser');
        expect(message).not.toContain('未检测到已支持的小程序平台');
      } finally {
        consoleSpy.mockRestore();
        if (originalWindow === undefined) {
          delete (global as any).window;
        } else {
          (global as any).window = originalWindow;
        }
        if (originalDocument === undefined) {
          delete (global as any).document;
        } else {
          (global as any).document = originalDocument;
        }
      }
    });
  });

  describe('getSystemInfo', () => {
    it('should return system info from getSystemInfoSync', async () => {
      const mockSystemInfo = {
        brand: 'Apple',
        model: 'iPhone 12',
        pixelRatio: 3,
        screenWidth: 390,
        screenHeight: 844,
        windowWidth: 390,
        windowHeight: 844,
        statusBarHeight: 44,
        language: 'zh_CN',
        version: '8.0.5',
        system: 'iOS 15.0',
        platform: 'ios',
        fontSizeSetting: 16,
        SDKVersion: '2.19.4',
      };

      (global as any).wx = {
        getSystemInfoSync: vi.fn().mockReturnValue(mockSystemInfo),
      };

      const { getSystemInfo } = await import('../../src/crossPlatform');
      const result = getSystemInfo();
      expect(result).toEqual(mockSystemInfo);
    });

    it('should return combined info from new APIs when available', async () => {
      const mockDeviceInfo = {
        brand: 'Apple',
        model: 'iPhone 12',
      };
      const mockWindowInfo = {
        pixelRatio: 3,
        screenWidth: 390,
        screenHeight: 844,
        windowWidth: 390,
        windowHeight: 844,
        statusBarHeight: 44,
      };
      const mockAppBaseInfo = {
        language: 'zh_CN',
        version: '8.0.5',
        SDKVersion: '2.19.4',
      };
      (global as any).wx = {
        getDeviceInfo: vi.fn().mockReturnValue(mockDeviceInfo),
        getWindowInfo: vi.fn().mockReturnValue(mockWindowInfo),
        getAppBaseInfo: vi.fn().mockReturnValue(mockAppBaseInfo),
      };

      const { getSystemInfo } = await import('../../src/crossPlatform');
      const result = getSystemInfo();
      expect(result).toEqual({
        brand: 'Apple',
        model: 'iPhone 12',
        pixelRatio: 3,
        screenWidth: 390,
        screenHeight: 844,
        windowWidth: 390,
        windowHeight: 844,
        statusBarHeight: 44,
        language: 'zh_CN',
        version: '8.0.5',
        SDKVersion: '2.19.4',
      });
    });

    it('should return null when no system info available', async () => {
      (global as any).wx = {};

      const { getSystemInfo } = await import('../../src/crossPlatform');
      const result = getSystemInfo();
      expect(result).toBeNull();
    });

    it('should handle errors gracefully', async () => {
      (global as any).wx = {
        getSystemInfoSync: vi.fn().mockImplementation(() => {
          throw new Error('System info error');
        }),
      };

      const { getSystemInfo } = await import('../../src/crossPlatform');
      const result = getSystemInfo();
      expect(result).toBeNull();
    });

    it('记忆化：多次调用只计算一次，resetPlatformCache 后重新计算', async () => {
      const sync = vi.fn().mockReturnValue({ brand: 'X', SDKVersion: '1' });
      (global as any).wx = { getSystemInfoSync: sync };

      const { getSystemInfo, resetPlatformCache } = await import('../../src/crossPlatform');
      getSystemInfo();
      getSystemInfo();
      expect(sync).toHaveBeenCalledTimes(1); // 第二次走缓存

      resetPlatformCache();
      getSystemInfo();
      expect(sync).toHaveBeenCalledTimes(2); // 清缓存后重算
    });

    it('null 结果不缓存：下次调用重试（瞬时失败可自愈）', async () => {
      let call = 0;
      const sync = vi.fn().mockImplementation(() => {
        call += 1;
        if (call === 1) throw new Error('transient'); // 首次失败 → computeSystemInfo 返回 null
        return { brand: 'Y', SDKVersion: '2' };
      });
      (global as any).wx = { getSystemInfoSync: sync };

      const { getSystemInfo } = await import('../../src/crossPlatform');
      expect(getSystemInfo()).toBeNull(); // 首次失败，不缓存
      expect(getSystemInfo()).toEqual({ brand: 'Y', SDKVersion: '2' }); // 重试成功
      expect(sync).toHaveBeenCalledTimes(2);
    });

    it('新分体 API 返回空壳（无 brand/model/system）时回退 getSystemInfoSync', async () => {
      const sync = vi.fn().mockReturnValue({
        brand: 'Xiaomi',
        model: 'MI 9',
        system: 'Android 10',
        platform: 'android',
        SDKVersion: '3.0',
      });
      (global as any).wx = {
        // 部分非微信端：方法存在却返回空壳 {}
        getDeviceInfo: vi.fn().mockReturnValue({}),
        getWindowInfo: vi.fn().mockReturnValue({}),
        getAppBaseInfo: vi.fn().mockReturnValue({}),
        getSystemInfoSync: sync,
      };

      const { getSystemInfo } = await import('../../src/crossPlatform');
      const result = getSystemInfo();
      // 修复前：新 API 存在即采纳空壳 → system/brand 全 undefined；修复后回退 sync 取真实数据
      expect(result?.system).toBe('Android 10');
      expect(result?.brand).toBe('Xiaomi');
      expect(sync).toHaveBeenCalled();
    });

    it('无旧 API 兜底时保留分体 API 已返回的部分信息', async () => {
      (global as any).wx = {
        getWindowInfo: vi.fn().mockReturnValue({ screenWidth: 390, screenHeight: 844 }),
        getAppBaseInfo: vi.fn().mockReturnValue({ version: '8.0.0', SDKVersion: '3.0.0' }),
      };

      const { getSystemInfo } = await import('../../src/crossPlatform');

      expect(getSystemInfo()).toEqual({
        screenWidth: 390,
        screenHeight: 844,
        version: '8.0.0',
        SDKVersion: '3.0.0',
      });
    });
  });

  describe('getPerformanceManager', () => {
    it('性能 API 只读取一次并保留 receiver；宿主或告警输出故障安全返回 null', async () => {
      const error = new Error('performance unavailable');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      (global as any).wx = {
        getPerformance: vi.fn(() => {
          throw error;
        }),
      };

      const { getPerformanceManager } = await import('../../src/crossPlatform');

      try {
        expect(getPerformanceManager()).toBeNull();
        expect(warn).toHaveBeenCalledWith('Failed to get performance manager:', error);
        warn.mockImplementation(() => {
          throw new Error('console failed');
        });
        expect(getPerformanceManager()).toBeNull();
        const originalConsole = console;
        try {
          vi.stubGlobal('console', undefined);
          expect(getPerformanceManager()).toBeNull();
        } finally {
          vi.stubGlobal('console', originalConsole);
        }
        const host = (global as any).wx;
        const manager = { now: () => 1 };
        const read = vi.fn(
          () =>
            function (this: unknown) {
              expect(this).toBe(host);
              return manager;
            },
        );
        Object.defineProperty(host, 'getPerformance', { configurable: true, get: read });
        expect(getPerformanceManager()).toBe(manager);
        expect(read).toHaveBeenCalledOnce();
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe('getAccountInfo', () => {
    it('记忆化：多次调用只取一次 getAccountInfoSync，resetPlatformCache 后重新取', async () => {
      const getAccountInfoSync = vi.fn().mockReturnValue({
        miniProgram: { appId: 'wxabc', version: '1.2.3' },
      });
      (global as any).wx = { getAccountInfoSync };

      const { getAccountInfo, resetPlatformCache } = await import('../../src/crossPlatform');
      expect(getAccountInfo()).toEqual({ appId: 'wxabc', version: '1.2.3' });
      getAccountInfo();
      getAccountInfo();
      // 修复前 HttpContext 每事件取两次（appName + appVersion）；现统一记忆化 → 仅一次
      expect(getAccountInfoSync).toHaveBeenCalledTimes(1);

      resetPlatformCache();
      getAccountInfo();
      expect(getAccountInfoSync).toHaveBeenCalledTimes(2);
    });

    it('全 unknown 不缓存：下次调用重试（API 未就绪可自愈）', async () => {
      let call = 0;
      const getAccountInfoSync = vi.fn().mockImplementation(() => {
        call += 1;
        if (call === 1) throw new Error('not ready');
        return { miniProgram: { appId: 'wxnew', version: '9' } };
      });
      (global as any).wx = { getAccountInfoSync };

      const { getAccountInfo } = await import('../../src/crossPlatform');
      expect(getAccountInfo()).toEqual({ appId: 'unknown', version: 'unknown' }); // 首次失败不缓存
      expect(getAccountInfo()).toEqual({ appId: 'wxnew', version: '9' }); // 重试成功
      expect(getAccountInfoSync).toHaveBeenCalledTimes(2);
    });
  });

  describe('isMiniappEnvironment', () => {
    it('should return true when wx is available', async () => {
      (global as any).wx = { request: vi.fn() };
      const { isMiniappEnvironment } = await import('../../src/crossPlatform');
      expect(isMiniappEnvironment()).toBe(true);
    });

    it('should return true when my is available', async () => {
      (global as any).my = { request: vi.fn() };
      const { isMiniappEnvironment } = await import('../../src/crossPlatform');
      expect(isMiniappEnvironment()).toBe(true);
    });

    it('should return true when tt is available', async () => {
      (global as any).tt = { request: vi.fn() };
      const { isMiniappEnvironment } = await import('../../src/crossPlatform');
      expect(isMiniappEnvironment()).toBe(true);
    });

    it('should return true when dd is available', async () => {
      (global as any).dd = { httpRequest: vi.fn() };
      const { isMiniappEnvironment } = await import('../../src/crossPlatform');
      expect(isMiniappEnvironment()).toBe(true);
    });

    it('should return true when qq is available', async () => {
      (global as any).qq = { request: vi.fn() };
      const { isMiniappEnvironment } = await import('../../src/crossPlatform');
      expect(isMiniappEnvironment()).toBe(true);
    });

    it('should return true when swan is available', async () => {
      (global as any).swan = { request: vi.fn() };
      const { isMiniappEnvironment } = await import('../../src/crossPlatform');
      expect(isMiniappEnvironment()).toBe(true);
    });

    it('should return true when ks is available', async () => {
      (global as any).ks = { request: vi.fn() };
      const { isMiniappEnvironment } = await import('../../src/crossPlatform');
      expect(isMiniappEnvironment()).toBe(true);
    });

    it('should return false when no miniapp SDK is available', async () => {
      const { isMiniappEnvironment } = await import('../../src/crossPlatform');
      expect(isMiniappEnvironment()).toBe(false);
    });
  });

  describe('sdk', () => {
    it('should return cached SDK', async () => {
      const mockWx = { request: vi.fn() };
      (global as any).wx = mockWx;

      const { sdk } = await import('../../src/crossPlatform');
      const result1 = sdk();
      const result2 = sdk();

      expect(result1).toBe(mockWx);
      expect(result2).toBe(result1);
    });

    it.each([
      'getSDK',
      'sdk',
      'appName',
      'isMiniappEnvironment',
      'isMinigame',
      'getSystemInfo',
      'getAccountInfo',
    ] as const)('无宿主时先调用 %s，宿主出现后无需 reset 即可恢复', async (probe) => {
      const mod = await import('../../src/crossPlatform');
      mod[probe]();
      const host = {
        request: vi.fn(),
        getSystemInfoSync: () => ({ brand: 'recovered', SDKVersion: '1' }),
        getAccountInfoSync: () => ({ miniProgram: { appId: 'wx-recovered', version: '1' } }),
      };
      (global as any).wx = host;
      expect(mod.sdk()).toBe(host);
      expect(mod.getSDK()).toBe(host);
      expect(mod.appName()).toBe('wechat');
      expect(mod.isMiniappEnvironment()).toBe(true);
      expect(mod.getSystemInfo()?.brand).toBe('recovered');
      expect(mod.getAccountInfo()).toEqual({ appId: 'wx-recovered', version: '1' });
    });

    it('宿主 getter 暂时不可读时安全降级，恢复后重新探测且成功缓存不切换宿主', async () => {
      const mod = await import('../../src/crossPlatform');
      const host = { request: vi.fn() };
      let available = false;
      vi.stubGlobal('wx', undefined);
      Object.defineProperty(global, 'wx', {
        configurable: true,
        get() {
          if (!available) throw new Error('host not ready');
          return host;
        },
      });
      try {
        expect(mod.sdk().request).toBeTypeOf('function');
        expect(mod.appName()).toBe('unknown');
        expect(mod.isMiniappEnvironment()).toBe(false);
        available = true;
        expect(mod.sdk()).toBe(host);
        expect(mod.appName()).toBe('wechat');
        vi.stubGlobal('wx', { request: vi.fn() });
        vi.stubGlobal('tt', { request: vi.fn() });
        expect(mod.sdk()).toBe(host);
        expect(mod.getSDK()).toBe(host);
        expect(mod.appName()).toBe('wechat');
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe('now（时长时钟用 Date.now，避开 Performance.now 单位歧义，见 issue #167）', () => {
    it('返回 Date.now()，完全不受 getPerformance().now() 单位影响', async () => {
      // 真机 perf.now() 可能返回微秒（5_000_000）、开发者工具返回毫秒——一律忽略，避免 1000× 偏差。
      (global as any).wx = {
        request: vi.fn(),
        getPerformance: vi.fn(() => ({ now: vi.fn(() => 5_000_000) })),
      };

      const { now } = await import('../../src/crossPlatform');
      // = Date.now() 的固定 mock，而非 5_000_000（微秒）或 5000（误除 1000）
      expect(now()).toBe(1640995200000);
    });

    it('与 epochNow() 一致（均为墙钟 epoch 毫秒）', async () => {
      (global as any).wx = { request: vi.fn() };

      const { now, epochNow } = await import('../../src/crossPlatform');
      expect(now()).toBe(epochNow());
    });
  });

  describe('appName', () => {
    it('should return "wechat" for wx', async () => {
      (global as any).wx = { request: vi.fn() };
      const { appName } = await import('../../src/crossPlatform');
      expect(appName()).toBe('wechat');
    });

    it('should return "alipay" for my', async () => {
      (global as any).my = { request: vi.fn() };
      const { appName } = await import('../../src/crossPlatform');
      expect(appName()).toBe('alipay');
    });

    it('should return "bytedance" for tt', async () => {
      (global as any).tt = { request: vi.fn() };
      const { appName } = await import('../../src/crossPlatform');
      expect(appName()).toBe('bytedance');
    });

    it('should return "dingtalk" for dd', async () => {
      (global as any).dd = { httpRequest: vi.fn() };
      const { appName } = await import('../../src/crossPlatform');
      expect(appName()).toBe('dingtalk');
    });

    it('should return "qq" for qq', async () => {
      (global as any).qq = { request: vi.fn() };
      const { appName } = await import('../../src/crossPlatform');
      expect(appName()).toBe('qq');
    });

    it('should return "swan" for swan', async () => {
      (global as any).swan = { request: vi.fn() };
      const { appName } = await import('../../src/crossPlatform');
      expect(appName()).toBe('swan');
    });

    it.each(['ks', 'kwaigame'])('should return "kuaishou" for %s', async (globalName) => {
      (global as any)[globalName] = { request: vi.fn() };
      const { appName } = await import('../../src/crossPlatform');
      expect(appName()).toBe('kuaishou');
    });

    it('ks 与 kwaigame 共存时优先 ks，ks getter 不可读时使用旧入口且不修改宿主', async () => {
      const current = Object.freeze({ request: vi.fn() });
      const legacy = Object.freeze({ request: vi.fn() });
      (global as any).ks = current;
      (global as any).kwaigame = legacy;
      const { sdk, resetPlatformCache } = await import('../../src/crossPlatform');
      expect(sdk()).toBe(current);
      Object.defineProperty(global, 'ks', {
        configurable: true,
        get() {
          throw new Error('unavailable ks');
        },
      });
      try {
        resetPlatformCache();
        expect(sdk()).toBe(legacy);
        expect(Object.keys(legacy)).toEqual(['request']);
      } finally {
        delete (global as { ks?: unknown }).ks;
      }
    });

    it.each(['KUAISHOU', 'NEBULA', { env: '快手' }, { env: '快手极速版' }, { env: '快看点' }])(
      '快手 host=%j 能在 wx 兼容对象共存时选择真实快手宿主',
      async (host) => {
        (global as any).wx = { request: vi.fn() };
        const kuaishou = { request: vi.fn(), getSystemInfoSync: () => ({ host }) };
        (global as any).ks = kuaishou;
        const { sdk, appName } = await import('../../src/crossPlatform');
        expect(sdk()).toBe(kuaishou);
        expect(appName()).toBe('kuaishou');
      },
    );

    it('should return "unknown" when no SDK available', async () => {
      const { appName } = await import('../../src/crossPlatform');
      expect(appName()).toBe('unknown');
    });

    it('should cache app name', async () => {
      (global as any).wx = { request: vi.fn() };

      const { appName } = await import('../../src/crossPlatform');
      const result1 = appName();
      delete (global as any).wx;
      const result2 = appName();

      expect(result1).toBe('wechat');
      expect(result2).toBe('wechat'); // Should return cached value
    });

    it('无效 miniappPlatform 会警告并回退自动识别，不使用旧别名', async () => {
      (global as any).wx = { request: vi.fn() };
      const { resolveMiniappPlatform } = await import('../../src/crossPlatform');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        expect(resolveMiniappPlatform({ miniappPlatform: 'javascript', platform: 'qq' })).toBe(
          'wechat',
        );
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('无效的 miniappPlatform=javascript'),
        );
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe('Storage 消费入口适配 Alipay/DingTalk', () => {
    it.each(['my', 'dd'])(
      'SDK 安装后 %s 原生对象参数、方法身份、receiver 和返回结构保持不变',
      async (name) => {
        const getResult = { data: 'stored' };
        const writeResult = {};
        const read = vi.fn(() => getResult);
        const write = vi.fn(() => writeResult);
        const remove = vi.fn(() => writeResult);
        const host = { getStorageSync: read, setStorageSync: write, removeStorageSync: remove };
        (global as any)[name] = host;
        const { sdk, getStorageApi } = await import('../../src/crossPlatform');
        const actual = sdk();
        expect(actual).toBe(host);
        expect(actual.getStorageSync).toBe(read);
        expect(actual.setStorageSync).toBe(write);
        expect(actual.removeStorageSync).toBe(remove);
        expect(host).not.toHaveProperty('__sentryStorageAdapted');
        const receiver = {};
        const native = { key: 'business', data: 'payload' };
        expect(actual.getStorageSync!.call(receiver, native)).toBe(getResult);
        expect(actual.setStorageSync!.call(receiver, native)).toBe(writeResult);
        expect(actual.removeStorageSync!.call(receiver, native)).toBe(writeResult);
        for (const api of [read, write, remove]) {
          expect(api).toHaveBeenCalledWith(native);
          expect(api.mock.contexts[0]).toBe(receiver);
        }
        expect(getStorageApi(host, 'getStorageSync')!('sdk')).toBe('stored');
        getStorageApi(host, 'setStorageSync')!('sdk', 'value');
        getStorageApi(host, 'removeStorageSync')!('sdk');
        expect(read).toHaveBeenLastCalledWith({ key: 'sdk' });
        expect(write).toHaveBeenLastCalledWith({ key: 'sdk', data: 'value' });
        expect(remove).toHaveBeenLastCalledWith({ key: 'sdk' });
        for (const api of [read, write, remove]) expect(api.mock.contexts[1]).toBe(host);
      },
    );

    it.each(['my', 'dd'])(
      '%s 失败返回只在 SDK key-value 调用中转为异常，缺失 key 正常返回空',
      async (name) => {
        let result: { error?: number; data?: string } = { error: 12 };
        const native = vi.fn(() => result);
        const host = {
          getStorageSync: native,
          setStorageSync: native,
          removeStorageSync: native,
        };
        (global as any)[name] = host;
        const { sdk, getStorageApi } = await import('../../src/crossPlatform');
        const actual = sdk();
        const read = getStorageApi(host, 'getStorageSync')!;
        const write = getStorageApi(host, 'setStorageSync')!;
        const remove = getStorageApi(host, 'removeStorageSync')!;
        expect(() => read('sdk')).toThrow();
        expect(() => write('sdk', 'value')).toThrow();
        expect(() => remove('sdk')).toThrow();
        expect(actual.getStorageSync!({ key: 'business' })).toBe(result);
        expect(actual.setStorageSync!({ key: 'business', data: 'value' })).toBe(result);
        expect(actual.removeStorageSync!({ key: 'business' })).toBe(result);
        result = { error: 11 };
        expect(read('missing')).toBeUndefined();
        expect(() => write('sdk', 'value')).toThrow();
        result = { error: 0, data: 'ok' };
        expect(read('sdk')).toBe('ok');
        expect(() => write('sdk', 'value')).not.toThrow();
      },
    );

    it('存储能力缺失时只返回不可用 API，保留其它原生方法', async () => {
      const originalSet = vi.fn();
      const request = vi.fn();
      const host = { httpRequest: request, setStorageSync: originalSet };
      (global as any).my = host;
      const { sdk, getStorageApi } = await import('../../src/crossPlatform');
      expect(sdk()).toBe(host);
      expect(sdk().httpRequest).toBe(request);
      expect(host).not.toHaveProperty('request');
      expect(getStorageApi(host, 'getStorageSync')).toBeUndefined();
      getStorageApi(host, 'setStorageSync')!('test_key', 'test_value');
      expect(originalSet).toHaveBeenCalledWith({ key: 'test_key', data: 'test_value' });
    });

    it('重复获取 sdk、系统信息和 Storage adapter 不改宿主，也不会嵌套包装', async () => {
      const store: Record<string, any> = {};
      const host = {
        request: vi.fn(),
        getSystemInfoSync: vi.fn(() => ({ brand: 'X', version: '1' })),
        getStorageSync: vi.fn((opts: any) =>
          opts.key in store ? { data: store[opts.key] } : null,
        ),
        setStorageSync: vi.fn((opts: any) => {
          store[opts.key] = opts.data;
        }),
      };
      (global as any).my = host;
      const originalGet = host.getStorageSync;
      const originalSet = host.setStorageSync;
      const { sdk, getSystemInfo, getStorageApi } = await import('../../src/crossPlatform');
      expect(sdk()).toBe(host);
      getSystemInfo();
      expect(sdk()).toBe(host);
      getStorageApi(host, 'setStorageSync')!('sentry_offline_store', '[1,2,3]');
      expect(store['sentry_offline_store']).toBe('[1,2,3]');
      expect(getStorageApi(host, 'getStorageSync')!('sentry_offline_store')).toBe('[1,2,3]');
      expect(host.getStorageSync).toBe(originalGet);
      expect(host.setStorageSync).toBe(originalSet);
      expect(getStorageApi(host, 'getStorageSync')!('missing')).toBeNull();
    });
  });
});
