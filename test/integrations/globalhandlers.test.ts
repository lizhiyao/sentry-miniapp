import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { captureEvent, captureException, withScope } from '@sentry/core';
import type { Event } from '@sentry/core';
import { GlobalHandlers, globalHandlersIntegration } from '../../src/integrations/globalhandlers';

const mockClient = vi.hoisted(() => ({ getOptions: () => ({}), registerCleanup: vi.fn() }));

// Mock @sentry/core
vi.mock('@sentry/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@sentry/core')>()),
  captureException: vi.fn(),
  captureEvent: vi.fn(),
  getClient: () => mockClient,
  withScope: vi.fn(),
}));

// Mock crossPlatform
let mockSdk: any = {};

vi.mock('../../src/crossPlatform', () => ({
  sdk: vi.fn(() => mockSdk),
}));

describe('GlobalHandlers', () => {
  let mockScope: any;

  beforeEach(() => {
    vi.clearAllMocks();
    mockScope = {
      setTag: vi.fn(),
      setContext: vi.fn(),
    };
    (withScope as Mock).mockImplementation((callback: (scope: any) => void) => callback(mockScope));

    // 重置 mockSdk
    mockSdk = {};
    mockSdk.onError = vi.fn();
    mockSdk.onUnhandledRejection = vi.fn();
    mockSdk.onPageNotFound = vi.fn();
    mockSdk.onMemoryWarning = vi.fn();
    mockSdk.offError = vi.fn();
    mockSdk.offUnhandledRejection = vi.fn();
    mockSdk.offPageNotFound = vi.fn();
    mockSdk.offMemoryWarning = vi.fn();
  });

  afterEach(() => {
    for (const [cleanup] of mockClient.registerCleanup.mock.calls) cleanup();
  });

  it('creates the functional integration with options', () => {
    const integration = globalHandlersIntegration({ onerror: false });

    expect(integration).toBeInstanceOf(GlobalHandlers);
    expect(integration.name).toBe('GlobalHandlers');
  });

  describe('setup(client)', () => {
    it('should register all handlers by default', () => {
      const integration = new GlobalHandlers();
      integration.setup(mockClient as any);

      expect(mockSdk.onError).toHaveBeenCalledWith(expect.any(Function));
      expect(mockSdk.onUnhandledRejection).toHaveBeenCalledWith(expect.any(Function));
      expect(mockSdk.onPageNotFound).toHaveBeenCalledWith(expect.any(Function));
      expect(mockSdk.onMemoryWarning).toHaveBeenCalledWith(expect.any(Function));
    });

    it('should respect disabled options', () => {
      const integration = new GlobalHandlers({
        onerror: false,
        onunhandledrejection: false,
        onpagenotfound: false,
        onmemorywarning: false,
      });
      integration.setup(mockClient as any);

      expect(mockSdk.onError).not.toHaveBeenCalled();
      expect(mockSdk.onUnhandledRejection).not.toHaveBeenCalled();
      expect(mockSdk.onPageNotFound).not.toHaveBeenCalled();
      expect(mockSdk.onMemoryWarning).not.toHaveBeenCalled();
    });

    it('should not register handlers twice', () => {
      const integration = new GlobalHandlers();
      integration.setup(mockClient as any);
      integration.setup(mockClient as any);

      expect(mockSdk.onError).toHaveBeenCalledTimes(1);
    });

    it('should handle missing SDK methods gracefully', () => {
      delete mockSdk.onError;
      delete mockSdk.onUnhandledRejection;
      delete mockSdk.onPageNotFound;
      delete mockSdk.onMemoryWarning;

      const integration = new GlobalHandlers();
      expect(() => integration.setup(mockClient as any)).not.toThrow();
    });
  });

  describe('onError handler', () => {
    it('should capture string errors', () => {
      const integration = new GlobalHandlers();
      integration.setup(mockClient as any);

      const handler = mockSdk.onError.mock.calls[0][0];
      handler('Something went wrong');

      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Something went wrong',
          stack: 'Something went wrong',
        }),
        expect.objectContaining({
          mechanism: { type: 'onerror', handled: false },
        }),
      );
    });

    it('should capture Error objects', () => {
      const integration = new GlobalHandlers();
      integration.setup(mockClient as any);

      const handler = mockSdk.onError.mock.calls[0][0];
      const error = new Error('Test error');
      handler(error);

      expect(captureException).toHaveBeenCalledWith(
        error,
        expect.objectContaining({
          mechanism: { type: 'onerror', handled: false },
        }),
      );
    });
  });

  describe('event-level onError deduplication', () => {
    const event = (mechanism: string, type?: string, value?: string): Event => ({
      exception: {
        values: [
          {
            mechanism: { type: mechanism, handled: false },
            stacktrace: { frames: [{ filename: 'page.js', lineno: 1, colno: 1 }] },
            ...(type === undefined ? {} : { type }),
            ...(value === undefined ? {} : { value }),
          },
        ],
      },
    });

    it('drops the matching onerror event reported by the Android minigame host after 359ms', () => {
      const integration = new GlobalHandlers();
      const message = "Cannot read properties of null (reading 'TryChangeDataUserBySystemInit')";
      const instrumentEvent = event('instrument', 'TypeError', message);
      const onerrorEvent = event('onerror', 'TypeError', message);
      let now = 1000;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);

      try {
        expect(integration.processEvent(instrumentEvent)).toBe(instrumentEvent);
        now += 359;
        expect(integration.processEvent(onerrorEvent)).toBeNull();
        expect(integration.processEvent(onerrorEvent)).toBe(onerrorEvent);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('keeps standalone, expired, and non-matching onerror events', () => {
      const integration = new GlobalHandlers();
      const standalone = event('onerror', 'TypeError', 'standalone');
      expect(integration.processEvent(standalone)).toBe(standalone);
      expect(integration.processEvent(standalone)).toBe(standalone);

      let now = 1000;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        integration.processEvent(event('instrument', 'TypeError', 'expired'));
        integration.processEvent(event('instrument', 'TypeError', 'same message'));
        now += 1001;

        const expired = event('onerror', 'TypeError', 'expired');
        const differentType = event('onerror', 'RangeError', 'same message');
        const differentMessage = event('onerror', 'TypeError', 'different message');
        expect(integration.processEvent(expired)).toBe(expired);
        expect(integration.processEvent(differentType)).toBe(differentType);
        expect(integration.processEvent(differentMessage)).toBe(differentMessage);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('finds the mechanism-bearing exception without relying on values[0]', () => {
      const integration = new GlobalHandlers();
      const instrumentEvent: Event = {
        exception: {
          values: [
            { type: 'Error', value: 'linked outer error' },
            {
              mechanism: { type: 'instrument', handled: false },
              type: 'TypeError',
              value: 'linked root error',
              stacktrace: { frames: [{ filename: 'page.js', lineno: 1, colno: 1 }] },
            },
          ],
        },
      };
      const onerrorEvent = event('onerror', 'TypeError', 'linked root error');

      expect(integration.processEvent(instrumentEvent)).toBe(instrumentEvent);
      expect(integration.processEvent(onerrorEvent)).toBeNull();
    });

    it('ignores non-error events and incomplete exception values', () => {
      const integration = new GlobalHandlers();
      const disabledIntegration = new GlobalHandlers({ onerror: false });
      const transaction: Event = { type: 'transaction' };
      const missingException: Event = {};
      const missingType = event('instrument', undefined, 'message');
      const missingValue = event('instrument', 'TypeError');
      const disabledInstrument = event('instrument', 'TypeError', 'disabled');
      const disabledOnError = event('onerror', 'TypeError', 'disabled');

      expect(integration.processEvent(transaction)).toBe(transaction);
      expect(integration.processEvent(missingException)).toBe(missingException);
      expect(integration.processEvent(missingType)).toBe(missingType);
      expect(integration.processEvent(missingValue)).toBe(missingValue);
      expect(disabledIntegration.processEvent(disabledInstrument)).toBe(disabledInstrument);
      expect(disabledIntegration.processEvent(disabledOnError)).toBe(disabledOnError);
    });

    it('没有可信位置的 stack 不作为去重依据', () => {
      for (const frames of [
        [],
        [{ filename: '<anonymous>', lineno: 1 }],
        [{ lineno: 1 }],
        [{ filename: 'page.js', lineno: 0 }],
        [{ filename: 'page.js', lineno: NaN }],
        [{ filename: 'page.js', lineno: 1, colno: -1 }],
        [{ filename: 'page.js', lineno: 1, colno: NaN }],
        Array.from({ length: 51 }, () => ({ filename: 'page.js', lineno: 1 })),
      ]) {
        const integration = new GlobalHandlers();
        const instrument = event('instrument', 'Error', 'same');
        const onerror = event('onerror', 'Error', 'same');
        instrument.exception!.values![0]!.stacktrace = { frames };
        onerror.exception!.values![0]!.stacktrace = { frames };
        integration.processEvent(instrument);
        expect(integration.processEvent(onerror)).toBe(onerror);
      }
    });

    it('墙钟回退时丢弃旧匹配候选，不跨未知时间窗口吞掉新的错误', () => {
      const integration = new GlobalHandlers();
      let now = 1000;
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      integration.processEvent(event('instrument', 'Error', 'same'));
      now = 500;
      const onerror = event('onerror', 'Error', 'same');
      expect(integration.processEvent(onerror)).toBe(onerror);
    });

    it('bounds queued instrument events and clears them during cleanup', () => {
      const integration = new GlobalHandlers();
      for (let index = 0; index < 21; index += 1) {
        integration.processEvent(event('instrument', 'TypeError', `message ${index}`));
      }

      expect(integration.processEvent(event('onerror', 'TypeError', 'message 0'))).not.toBeNull();
      expect(integration.processEvent(event('onerror', 'TypeError', 'message 20'))).toBeNull();

      integration.processEvent(event('instrument', 'TypeError', 'after cleanup'));
      integration.cleanup();
      const afterCleanup = event('onerror', 'TypeError', 'after cleanup');
      expect(integration.processEvent(afterCleanup)).toBe(afterCleanup);
    });
  });

  describe('onUnhandledRejection handler', () => {
    it('should capture string reason', () => {
      const integration = new GlobalHandlers();
      integration.setup(mockClient as any);

      const handler = mockSdk.onUnhandledRejection.mock.calls[0][0];
      handler({ reason: 'Promise failed', promise: Promise.resolve() });

      expect(captureEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          exception: {
            values: [
              {
                type: 'UnhandledRejection',
                value: 'Non-Error promise rejection captured with value: Promise failed',
              },
            ],
          },
        }),
        expect.objectContaining({
          originalException: 'Promise failed',
          mechanism: { type: 'onunhandledrejection', handled: false, synthetic: true },
        }),
      );
      expect(captureException).not.toHaveBeenCalled();
    });

    it('should capture Error reason directly', () => {
      const integration = new GlobalHandlers();
      integration.setup(mockClient as any);

      const handler = mockSdk.onUnhandledRejection.mock.calls[0][0];
      const error = new Error('Rejection error');
      handler({ reason: error, promise: Promise.resolve() });

      expect(captureException).toHaveBeenCalledWith(
        error,
        expect.objectContaining({
          mechanism: { type: 'onunhandledrejection', handled: false },
        }),
      );
    });
  });

  describe('onPageNotFound handler', () => {
    it('should capture page not found with context', () => {
      const integration = new GlobalHandlers();
      integration.setup(mockClient as any);

      const handler = mockSdk.onPageNotFound.mock.calls[0][0];
      handler({
        path: 'pages/missing?id=1',
        query: { id: '1' },
        isEntryPage: false,
      });

      expect(mockScope.setTag).toHaveBeenCalledWith('pagenotfound', 'pages/missing');
      expect(withScope).toHaveBeenCalledTimes(1);
      expect(mockScope.setContext).toHaveBeenCalledWith(
        'page_not_found',
        expect.objectContaining({
          path: 'pages/missing',
          query: { id: '1' },
          isEntryPage: false,
        }),
      );
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: '页面无法找到: pages/missing' }),
        expect.objectContaining({
          mechanism: { type: 'onpagenotfound', handled: true },
        }),
      );
    });
  });

  describe('onMemoryWarning handler', () => {
    it('should capture level 5 warning (MODERATE)', () => {
      const integration = new GlobalHandlers();
      integration.setup(mockClient as any);

      const handler = mockSdk.onMemoryWarning.mock.calls[0][0];
      handler({ level: 5 });

      expect(mockScope.setTag).toHaveBeenCalledWith('memory-warning', '5');
      expect(withScope).toHaveBeenCalledTimes(1);
      expect(mockScope.setContext).toHaveBeenCalledWith(
        'memory_warning',
        expect.objectContaining({
          level: 5,
          message: 'TRIM_MEMORY_RUNNING_MODERATE',
        }),
      );
      expect(captureException).toHaveBeenCalled();
    });

    it('should capture level 10 warning (LOW)', () => {
      const integration = new GlobalHandlers();
      integration.setup(mockClient as any);

      const handler = mockSdk.onMemoryWarning.mock.calls[0][0];
      handler({ level: 10 });

      expect(mockScope.setContext).toHaveBeenCalledWith(
        'memory_warning',
        expect.objectContaining({ message: 'TRIM_MEMORY_RUNNING_LOW' }),
      );
    });

    it('should capture level 15 warning (CRITICAL)', () => {
      const integration = new GlobalHandlers();
      integration.setup(mockClient as any);

      const handler = mockSdk.onMemoryWarning.mock.calls[0][0];
      handler({ level: 15 });

      expect(mockScope.setContext).toHaveBeenCalledWith(
        'memory_warning',
        expect.objectContaining({ message: 'TRIM_MEMORY_RUNNING_CRITICAL' }),
      );
    });

    it('should ignore unknown levels', () => {
      const integration = new GlobalHandlers();
      integration.setup(mockClient as any);

      const handler = mockSdk.onMemoryWarning.mock.calls[0][0];
      handler({ level: 99 });

      expect(captureException).not.toHaveBeenCalled();
    });

    it('should ignore default level (-1)', () => {
      const integration = new GlobalHandlers();
      integration.setup(mockClient as any);

      const handler = mockSdk.onMemoryWarning.mock.calls[0][0];
      handler({ level: -1 });

      expect(captureException).not.toHaveBeenCalled();
    });
  });

  describe('cleanup', () => {
    it('should unregister all handlers via off* methods', () => {
      const integration = new GlobalHandlers();
      integration.setup(mockClient as any);
      integration.cleanup();

      expect(mockSdk.offError).toHaveBeenCalled();
      expect(mockSdk.offUnhandledRejection).toHaveBeenCalled();
      expect(mockSdk.offPageNotFound).toHaveBeenCalled();
      expect(mockSdk.offMemoryWarning).toHaveBeenCalled();
    });

    it('should handle missing off* methods gracefully', () => {
      delete mockSdk.offError;
      delete mockSdk.offUnhandledRejection;
      delete mockSdk.offPageNotFound;
      delete mockSdk.offMemoryWarning;

      const integration = new GlobalHandlers();
      integration.setup(mockClient as any);

      expect(() => integration.cleanup()).not.toThrow();
    });

    it('should allow re-setup after cleanup', () => {
      const integration = new GlobalHandlers();
      integration.setup(mockClient as any);
      integration.cleanup();

      vi.clearAllMocks();
      mockSdk.onError = vi.fn();
      mockSdk.onUnhandledRejection = vi.fn();
      mockSdk.onPageNotFound = vi.fn();
      mockSdk.onMemoryWarning = vi.fn();

      integration.setup(mockClient as any);
      expect(mockSdk.onError).toHaveBeenCalled();
    });
  });
});
