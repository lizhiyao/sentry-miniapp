import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * isMinigame() 真值表测试。通过增删全局 wx / App / Page / getCurrentPages / GameGlobal，
 * 并在每个用例内 resetModules + 动态 import，确保检测缓存被重置。
 */
describe.each(['wx', 'tt', 'ks', 'kwaigame'])('isMinigame (%s)', (globalName) => {
  const g = global as any;
  let savedWx: any;

  beforeEach(() => {
    savedWx = g.wx;
    vi.resetModules();
    delete g.App;
    delete g.Page;
    delete g.getCurrentPages;
    delete g.GameGlobal;
    delete g.wx;
  });

  afterEach(() => {
    g.wx = savedWx;
    delete g.App;
    delete g.Page;
    delete g.getCurrentPages;
    delete g.GameGlobal;
  });

  it('平台存在且无 App/Page/getCurrentPages → 判定为小游戏', async () => {
    g[globalName] = { request: vi.fn() };
    const { isMinigame } = await import('../../src/crossPlatform');
    expect(isMinigame()).toBe(true);
  });

  it('平台存在且 App/Page/getCurrentPages 都在 → 判定为小程序（非小游戏）', async () => {
    g[globalName] = { request: vi.fn() };
    g.App = () => {};
    g.Page = () => {};
    g.getCurrentPages = () => [];
    const { isMinigame } = await import('../../src/crossPlatform');
    expect(isMinigame()).toBe(false);
  });

  it('存在全局 GameGlobal → 判定为小游戏（即便 App 存在）', async () => {
    g[globalName] = { request: vi.fn() };
    g.App = () => {};
    g.GameGlobal = {};
    const { isMinigame } = await import('../../src/crossPlatform');
    expect(isMinigame()).toBe(true);
  });

  it('未检测到平台时不固定 false，宿主出现后可识别小游戏', async () => {
    delete g.wx;
    delete g[globalName];
    const { isMinigame } = await import('../../src/crossPlatform');
    expect(isMinigame()).toBe(false);
    g[globalName] = { request: vi.fn() };
    expect(isMinigame()).toBe(true);
  });

  it('小游戏入口 getter 暂时抛错时返回 false，恢复后可重试', async () => {
    g[globalName] = { request: vi.fn() };
    Object.defineProperty(g, 'GameGlobal', {
      configurable: true,
      get() {
        throw new Error('not ready');
      },
    });
    const { isMinigame } = await import('../../src/crossPlatform');
    expect(isMinigame()).toBe(false);
    delete g.GameGlobal;
    expect(isMinigame()).toBe(true);
  });

  it('resetPlatformCache 后重新解析宿主对象、平台名称和小游戏状态', async () => {
    const gameHost = { request: vi.fn() };
    g[globalName] = gameHost;
    const mod = await import('../../src/crossPlatform');
    // 先用小游戏态填充缓存
    expect(mod.isMinigame()).toBe(true);
    expect(mod.sdk()).toBe(gameHost);
    expect(mod.appName()).toBe(
      { wx: 'wechat', tt: 'bytedance', ks: 'kuaishou', kwaigame: 'kuaishou' }[globalName],
    );

    // 宿主一旦确定，重复读取保持一致，直到显式重置。
    delete g[globalName];
    const appHost = { request: vi.fn() };
    g.my = appHost;
    g.App = () => {};
    g.Page = () => {};
    g.getCurrentPages = () => [];
    expect(mod.getSDK()).toBe(gameHost);
    expect(mod.isMinigame()).toBe(true);
    mod.resetPlatformCache();
    expect(mod.appName()).toBe('alipay');
    expect(mod.sdk()).toBe(appHost);
    expect(mod.isMinigame()).toBe(false);
  });
});
