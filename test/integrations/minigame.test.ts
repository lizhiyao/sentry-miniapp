import { getClientEnvironment } from '../../src/clientState';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

const { mockAddBreadcrumb, mockSetContext, mockSpanEnd, mockStartInactiveSpan, mockGetClient } =
  vi.hoisted(() => {
    const mockSpanEnd = vi.fn((..._args: any[]) => {});
    const mockSpanSetAttributes = vi.fn((..._args: any[]) => {});

    return {
      mockAddBreadcrumb: vi.fn(),
      mockSetContext: vi.fn(),
      mockSpanEnd,
      mockStartInactiveSpan: vi.fn((..._args: any[]) => ({
        setAttributes: mockSpanSetAttributes,
        end: mockSpanEnd,
      })),
      mockGetClient: vi.fn(),
    };
  });

vi.mock('@sentry/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@sentry/core')>()),
  addBreadcrumb: mockAddBreadcrumb,
  getClient: mockGetClient,
  setContext: mockSetContext,
  startInactiveSpan: mockStartInactiveSpan,
}));

import * as crossPlatform from '../../src/crossPlatform';
import { MinigameIntegration, minigameIntegration } from '../../src/integrations/minigame';

describe('MinigameIntegration', () => {
  const g = global as any;
  let rafCallback: (() => void) | null;
  let clock: number;
  let showCb: ((res: any) => void) | null;
  let hideCb: (() => void) | null;
  let savedRaf: any;

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetClient.mockReturnValue({ registerCleanup: vi.fn(), getOptions: () => ({}) });
    rafCallback = null;
    showCb = null;
    hideCb = null;
    clock = 1000;

    savedRaf = g.requestAnimationFrame;
    g.requestAnimationFrame = vi.fn((cb: () => void) => {
      rafCallback = cb;
      return 1;
    });

    vi.spyOn(crossPlatform, 'now').mockImplementation(() => clock);
    vi.spyOn(crossPlatform, 'sdk').mockReturnValue({
      request: vi.fn(),
      getLaunchOptionsSync: () => ({ scene: 1001, path: 'game.js', query: { a: '1' } }),
      onShow: vi.fn((cb: any) => {
        showCb = cb;
      }),
      onHide: vi.fn((cb: any) => {
        hideCb = cb;
      }),
      offShow: vi.fn(),
      offHide: vi.fn(),
    } as any);
  });

  afterEach(() => {
    g.requestAnimationFrame = savedRaf;
    vi.restoreAllMocks();
  });

  it('函数式工厂返回小游戏集成实例', () => {
    const integration = minigameIntegration();

    expect(integration).toBeInstanceOf(MinigameIntegration);
    expect(integration.name).toBe('Minigame');
  });

  it('记录启动场景上下文与冷启动面包屑', () => {
    new MinigameIntegration().setup(mockGetClient() as any);

    expect(getClientEnvironment(mockGetClient() as any).contexts['minigame']).toEqual(
      expect.objectContaining({ runtime: 'minigame', scene: 1001, path: 'game.js' }),
    );
    expect(mockAddBreadcrumb).toHaveBeenCalledWith(
      expect.objectContaining({ category: 'minigame.launch' }),
    );
  });

  it('ignores delayed frame and lifecycle callbacks owned by an inactive client', () => {
    const integration = new MinigameIntegration();
    const oldClient = { registerCleanup: vi.fn() };
    mockGetClient.mockReturnValue({});
    integration.setup(oldClient as any);
    vi.clearAllMocks();

    rafCallback?.();
    showCb?.({ scene: 1002 });
    hideCb?.();

    expect(mockAddBreadcrumb).not.toHaveBeenCalled();
    expect(mockStartInactiveSpan).not.toHaveBeenCalled();
    integration.cleanup();
  });

  it('用首帧 requestAnimationFrame 计算冷启动耗时', () => {
    const integration = new MinigameIntegration(); // 构造时 now()=1000
    integration.setup(mockGetClient() as any);
    expect(rafCallback).not.toBeNull();

    clock = 1150; // 首帧
    rafCallback!();

    expect(getClientEnvironment(mockGetClient() as any).contexts['minigame']).toEqual(
      expect.objectContaining({ initToFirstFrameMs: 150 }),
    );
    expect(mockAddBreadcrumb).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'minigame.performance',
        data: { initToFirstFrameMs: 150 },
      }),
    );
  });

  it.each([950, NaN])('首帧时间 %s 无可信 interval 时省略，不填虚假的 0', (firstFrameTime) => {
    const integration = new MinigameIntegration(); // 构造时 now()=1000
    integration.setup(mockGetClient() as any);

    clock = firstFrameTime; // 时钟回拨或非法观测
    rafCallback!();

    expect(
      getClientEnvironment(mockGetClient() as any).contexts['minigame']?.initToFirstFrameMs,
    ).toBeUndefined();
    expect(mockStartInactiveSpan).not.toHaveBeenCalled();
  });

  it.each([
    { launch: { scene: 1001 }, scene: 1001 },
    { launch: { from: 'sidebar' }, scene: 'sidebar' },
    { launch: { scene: 0, from: 'sidebar' }, scene: 0 },
  ])('首帧后保留启动场景 $scene，scene 优先于 from', ({ launch, scene }) => {
    vi.mocked(crossPlatform.sdk).mockReturnValue({
      ...crossPlatform.sdk(),
      getLaunchOptionsSync: () => ({ ...launch, path: 'game.js' }),
    });
    const integration = new MinigameIntegration();
    integration.setup(mockGetClient() as any);
    clock = 1150;
    rafCallback!();

    // 首帧后的 minigame 上下文应同时保留 scene 与 initToFirstFrameMs
    expect(getClientEnvironment(mockGetClient() as any).contexts['minigame']).toEqual(
      expect.objectContaining({ scene, path: 'game.js', initToFirstFrameMs: 150 }),
    );
  });

  it('首帧发独立冷启动 segment span（epoch 锚点 + cold_start 属性）', () => {
    // Date.now 被 test/setup 固定为 1640995200000（2022-01-01）；now() 被 spy 为 clock。
    const EPOCH = 1640995200000;
    const integration = new MinigameIntegration(); // 构造 now()=1000、Date.now()=EPOCH
    integration.setup(mockGetClient() as any);
    clock = 1150; // 首帧（单调 delta = 150ms）
    rafCallback!();

    expect(mockStartInactiveSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'minigame.init_to_first_frame',
        op: 'ui.first_frame',
        parentSpan: null,
        startTime: EPOCH / 1000, // 用 epoch 锚点，而非单调时钟
      }),
    );
    // 防回归：span 绝对时间必须是真实 epoch（≫ 1），不能是单调时钟的小数值（会落到 1970）
    const startTimeArg = (mockStartInactiveSpan.mock.calls[0]![0] as any).startTime;
    expect(startTimeArg).toBeGreaterThan(1e9);

    expect(
      mockStartInactiveSpan.mock.calls[0]![0].attributes['minigame.init_to_first_frame_ms'],
    ).toBe(150);
    expect(mockSpanEnd).toHaveBeenCalledWith((EPOCH + 150) / 1000); // 时长 = 单调测得的 150ms
  });

  it('首帧只上报一次冷启动', () => {
    const integration = new MinigameIntegration();
    integration.setup(mockGetClient() as any);
    clock = 1100;
    rafCallback!();
    const calls = mockAddBreadcrumb.mock.calls.filter(
      (c: any) => c[0] && c[0].category === 'minigame.performance',
    ).length;
    rafCallback!(); // 再次触发不应重复
    const calls2 = mockAddBreadcrumb.mock.calls.filter(
      (c: any) => c[0] && c[0].category === 'minigame.performance',
    ).length;
    expect(calls).toBe(1);
    expect(calls2).toBe(1);
  });

  it('onShow / onHide 产生生命周期面包屑', () => {
    new MinigameIntegration().setup(mockGetClient() as any);
    expect(showCb).not.toBeNull();
    expect(hideCb).not.toBeNull();

    showCb!({ scene: 1007 });
    hideCb!();

    expect(mockAddBreadcrumb).toHaveBeenCalledWith(
      expect.objectContaining({ category: 'minigame.lifecycle', data: { scene: 1007 } }),
    );
    expect(mockAddBreadcrumb).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'minigame.lifecycle',
        message: expect.stringContaining('onHide'),
      }),
    );
  });

  it('onShow 缺少参数时仍记录安全的生命周期面包屑', () => {
    new MinigameIntegration().setup(mockGetClient() as any);

    expect(() => (showCb as (() => void) | null)?.()).not.toThrow();
    expect(mockAddBreadcrumb).toHaveBeenLastCalledWith(
      expect.objectContaining({
        category: 'minigame.lifecycle',
        data: { scene: undefined },
      }),
    );
  });

  it('启动参数为空或读取失败时安全降级', () => {
    const miniappSdk = crossPlatform.sdk() as any;
    miniappSdk.getLaunchOptionsSync = vi.fn(() => undefined);

    expect(() => new MinigameIntegration().setup(mockGetClient() as any)).not.toThrow();
    expect(getClientEnvironment(mockGetClient() as any).contexts['minigame']).toEqual(
      expect.objectContaining({ runtime: 'minigame', scene: undefined }),
    );

    miniappSdk.getLaunchOptionsSync = vi.fn(() => {
      throw new Error('launch options unavailable');
    });
    expect(() => new MinigameIntegration().setup(mockGetClient() as any)).not.toThrow();
  });

  it('cleanup 调用 offShow / offHide', () => {
    const integration = new MinigameIntegration();
    integration.setup(mockGetClient() as any);
    integration.cleanup();
    const miniappSdk = crossPlatform.sdk();
    expect(miniappSdk.offShow).toHaveBeenCalled();
    expect(miniappSdk.offHide).toHaveBeenCalled();
  });

  it('cleanup 包含宿主取消监听异常', () => {
    const miniappSdk = crossPlatform.sdk() as any;
    miniappSdk.offShow = vi.fn(() => {
      throw new Error('offShow failed');
    });
    const integration = new MinigameIntegration();
    integration.setup(mockGetClient() as any);

    expect(() => integration.cleanup()).not.toThrow();
  });

  it('平台 SDK 不可用时 setup 与 cleanup 均安全降级', () => {
    vi.spyOn(crossPlatform, 'sdk').mockReturnValue(null as any);
    const integration = new MinigameIntegration();

    expect(() => integration.setup(mockGetClient() as any)).not.toThrow();
    expect(() => integration.cleanup()).not.toThrow();
  });

  it('无 requestAnimationFrame 时不报错', () => {
    delete g.requestAnimationFrame;
    expect(() => new MinigameIntegration().setup(mockGetClient() as any)).not.toThrow();
  });
});
