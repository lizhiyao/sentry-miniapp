import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  createMiniappTransport,
  shutdownMiniappTransport,
  revokeMiniappTransport,
  DEFAULT_TRANSPORT_MAX_CONCURRENT_REQUESTS,
  DEFAULT_TRANSPORT_REQUEST_TIMEOUT,
} from '../../src/transports/xhr';
import { Envelope } from '@sentry/core';
import { resetPlatformCache } from '../../src/crossPlatform';
import { createEventEnvelope } from '../support/envelopes';

const SENTRY_ENVELOPE_CONTENT_TYPE = 'application/x-sentry-envelope';

describe('Transport', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('createMiniappTransport', () => {
    it.each(['statusCode', 'header', 'errMsg'])(
      'unreadable host %s rejects once, releases the slot, and lets flush finish',
      async (field) => {
        vi.useFakeTimers();
        const requests: any[] = [];
        const mockRequest = vi.fn((options) => {
          requests.push(options);
          return { abort: vi.fn() };
        });
        (global as any).wx = { request: mockRequest };
        resetPlatformCache();
        const transport = createMiniappTransport({
          url: 'https://sentry.io/api/123/envelope/',
          recordDroppedEvent: vi.fn(),
          requestTimeout: 10,
          maxConcurrentRequests: 1,
        });
        const envelope: Envelope = [
          { event_id: 'host-probe', sent_at: '2022-01-01T00:00:00.000Z' },
          [[{ type: 'event' }, { message: 'host response probe' }]],
        ];
        try {
          let result: unknown;
          let complete = false;
          void Promise.resolve(transport.send(envelope)).then(
            () => {
              complete = true;
            },
            (error) => {
              result = error;
              complete = true;
            },
          );
          const next = Promise.resolve(transport.send(envelope));
          const payload = Object.defineProperty({ statusCode: 200 }, field, {
            get: () => {
              throw new Error('unreadable host field');
            },
          });
          const invoke = () =>
            field === 'errMsg' ? requests[0].fail(payload) : requests[0].success(payload);
          expect(invoke).not.toThrow();
          await vi.advanceTimersByTimeAsync(0);
          expect(complete).toBe(true);
          expect(result).toBeInstanceOf(Error);
          expect(mockRequest).toHaveBeenCalledTimes(2);
          requests[1].success({ statusCode: 200 });
          expect((await next).statusCode).toBe(200);
          expect(await transport.flush(10)).toBe(true);
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          shutdownMiniappTransport(transport);
          vi.useRealTimers();
        }
      },
    );

    it('should create transport that makes successful HTTP request', async () => {
      const mockRequest = vi.fn().mockImplementation((options) => {
        (options as any).success({
          statusCode: 200,
          data: 'OK',
          header: {},
        });
      });
      Object.defineProperty(mockRequest, 'call', {
        get() {
          throw new Error('request.call is an unrelated extension');
        },
      });
      (global as any).wx = { request: mockRequest };
      resetPlatformCache();

      const transport = createMiniappTransport({
        url: 'https://sentry.io/api/123/store/',
        recordDroppedEvent: () => {},
      });

      // Create a proper envelope format
      const envelope: Envelope = [
        { event_id: 'test-id', sent_at: '2022-01-01T00:00:00.000Z' },
        [[{ type: 'event' }, { message: 'test message', event_id: 'test-id' }]],
      ];

      const response = await transport.send(envelope as any);

      expect(mockRequest).toHaveBeenCalledWith({
        url: 'https://sentry.io/api/123/store/',
        method: 'POST',
        data: expect.any(String),
        header: {
          'Content-Type': SENTRY_ENVELOPE_CONTENT_TYPE,
        },
        headers: {
          'Content-Type': SENTRY_ENVELOPE_CONTENT_TYPE,
        },
        timeout: DEFAULT_TRANSPORT_REQUEST_TIMEOUT,
        success: expect.any(Function),
        fail: expect.any(Function),
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers).toBeDefined();
      expect(mockRequest.mock.contexts).toEqual([(global as any).wx]);
    });

    it('aborts a hanging request at the default timeout to release the network slot', async () => {
      vi.useFakeTimers();
      const abort = vi.fn();
      const mockRequest = vi.fn(() => ({ abort }));
      (global as any).wx = { request: mockRequest };
      resetPlatformCache();

      try {
        const transport = createMiniappTransport({
          url: 'https://sentry.io/api/123/envelope/',
          recordDroppedEvent: () => {},
        });
        const envelope: Envelope = [
          { event_id: 'timeout', sent_at: '2022-01-01T00:00:00.000Z' },
          [[{ type: 'event' }, { message: 'timeout', event_id: 'timeout' }]],
        ];

        const rejection = expect(transport.send(envelope as any)).rejects.toThrow(
          `Sentry request timed out after ${DEFAULT_TRANSPORT_REQUEST_TIMEOUT}ms`,
        );
        await vi.advanceTimersByTimeAsync(DEFAULT_TRANSPORT_REQUEST_TIMEOUT);

        await rejection;
        shutdownMiniappTransport(transport);
        shutdownMiniappTransport(transport);
        revokeMiniappTransport(transport);
        expect(abort).toHaveBeenCalledTimes(1);
        expect(mockRequest).toHaveBeenCalledTimes(1);
        expect(await transport.flush(10)).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.runOnlyPendingTimers();
        vi.useRealTimers();
      }
    });

    it('uses a custom request timeout and ignores the fail callback triggered by abort', async () => {
      vi.useFakeTimers();
      let requestOptions: any;
      const abort = vi.fn(() => requestOptions.fail({ errMsg: 'request:fail abort' }));
      const mockRequest = vi.fn((options) => {
        requestOptions = options;
        return { abort };
      });
      (global as any).wx = { request: mockRequest };
      resetPlatformCache();

      try {
        const transport = createMiniappTransport({
          url: 'https://sentry.io/api/123/envelope/',
          recordDroppedEvent: () => {},
          requestTimeout: 1200,
        });
        const envelope: Envelope = [
          { event_id: 'custom-timeout', sent_at: '2022-01-01T00:00:00.000Z' },
          [[{ type: 'event' }, { message: 'timeout', event_id: 'custom-timeout' }]],
        ];

        const rejection = expect(transport.send(envelope as any)).rejects.toThrow(
          'Sentry request timed out after 1200ms',
        );
        expect(requestOptions.timeout).toBe(1200);
        await vi.advanceTimersByTimeAsync(1200);

        await rejection;
        expect(abort).toHaveBeenCalledTimes(1);
      } finally {
        vi.runOnlyPendingTimers();
        vi.useRealTimers();
      }
    });

    it('falls back to safe transport limits for invalid values', async () => {
      const pendingRequests: any[] = [];
      const mockRequest = vi.fn((options) => {
        pendingRequests.push(options);
        return { abort: vi.fn() };
      });
      (global as any).wx = { request: mockRequest };
      resetPlatformCache();

      const transport = createMiniappTransport({
        url: 'https://sentry.io/api/123/envelope/',
        recordDroppedEvent: () => {},
        requestTimeout: 0,
        maxConcurrentRequests: 0,
      });
      const makeEnvelope = (id: string): Envelope => [
        { event_id: id, sent_at: '2022-01-01T00:00:00.000Z' },
        [[{ type: 'event' }, { message: id, event_id: id }]],
      ];

      const active = Array.from({ length: DEFAULT_TRANSPORT_MAX_CONCURRENT_REQUESTS }, (_, index) =>
        transport.send(makeEnvelope(`invalid-${index}`) as any),
      );
      const queued = transport.send(makeEnvelope('invalid-queued') as any);

      expect(mockRequest).toHaveBeenCalledTimes(DEFAULT_TRANSPORT_MAX_CONCURRENT_REQUESTS);
      expect(pendingRequests[0].timeout).toBe(DEFAULT_TRANSPORT_REQUEST_TIMEOUT);

      pendingRequests[0].success({ statusCode: 200, header: {} });
      await Promise.resolve();
      await Promise.resolve();
      expect(mockRequest).toHaveBeenCalledTimes(DEFAULT_TRANSPORT_MAX_CONCURRENT_REQUESTS + 1);

      pendingRequests[1].success({ statusCode: 200, header: {} });
      pendingRequests[2].success({ statusCode: 200, header: {} });
      await Promise.all(active);
      await queued;
    });

    it('queues envelopes while limiting requests that occupy host network slots', async () => {
      const pendingRequests: any[] = [];
      const mockRequest = vi.fn((options) => {
        pendingRequests.push(options);
        return { abort: vi.fn() };
      });
      (global as any).wx = { request: mockRequest };
      resetPlatformCache();

      const transport = createMiniappTransport({
        url: 'https://sentry.io/api/123/envelope/',
        recordDroppedEvent: () => {},
      });
      const makeEnvelope = (id: string): Envelope => [
        { event_id: id, sent_at: '2022-01-01T00:00:00.000Z' },
        [[{ type: 'event' }, { message: id, event_id: id }]],
      ];

      const active = Array.from({ length: DEFAULT_TRANSPORT_MAX_CONCURRENT_REQUESTS }, (_, index) =>
        transport.send(makeEnvelope(`active-${index}`) as any),
      );
      let queuedSettled = false;
      const queued = transport.send(makeEnvelope('queued') as any).then((response) => {
        queuedSettled = true;
        return response;
      });

      await Promise.resolve();
      expect(mockRequest).toHaveBeenCalledTimes(DEFAULT_TRANSPORT_MAX_CONCURRENT_REQUESTS);
      expect(queuedSettled).toBe(false);

      pendingRequests[0].success({ statusCode: 200, header: {} });
      await Promise.resolve();
      await Promise.resolve();
      expect(mockRequest).toHaveBeenCalledTimes(DEFAULT_TRANSPORT_MAX_CONCURRENT_REQUESTS + 1);

      pendingRequests[1].success({ statusCode: 200, header: {} });
      pendingRequests[2].success({ statusCode: 200, header: {} });
      await Promise.all(active);
      await queued;
      expect(queuedSettled).toBe(true);
    });

    it('should send envelope as newline-delimited text with Sentry envelope content type', async () => {
      const mockRequest = vi.fn().mockImplementation((options) => {
        (options as any).success({
          statusCode: 200,
          data: 'OK',
          header: {},
        });
      });
      (global as any).wx = { request: mockRequest };
      resetPlatformCache();

      const transport = createMiniappTransport({
        url: 'https://sentry.io/api/123/envelope/',
        recordDroppedEvent: () => {},
      });

      const envelope: Envelope = [
        { event_id: 'test-envelope-type', sent_at: '2022-01-01T00:00:00.000Z' },
        [
          [
            { type: 'event' },
            {
              message: 'Windows WeChat should not JSON stringify this envelope',
              event_id: 'test-envelope-type',
            },
          ],
        ],
      ];

      await transport.send(envelope as any);

      expect(mockRequest).toHaveBeenCalledTimes(1);
      const callArgs = (mockRequest.mock.calls as any)[0][0] as any;

      expect(callArgs.data).toEqual(expect.any(String));
      expect(callArgs.data).toContain('\n');
      expect(callArgs.data).not.toMatch(/^"/);
      expect(callArgs.header['Content-Type']).toBe(SENTRY_ENVELOPE_CONTENT_TYPE);
      expect(callArgs.headers['Content-Type']).toBe(SENTRY_ENVELOPE_CONTENT_TYPE);
    });

    it('should handle request failure', async () => {
      const mockRequest = vi.fn().mockImplementation((options) => {
        setTimeout(() => {
          (options as any).fail({ errMsg: 'request:fail timeout' });
        }, 0);
      });
      (global as any).wx = { request: mockRequest };
      // 必须清缓存，否则 sdk() 命中上一个用例/ setup.ts 的旧 wx（其 request 走 success），
      // 这个「失败」用例就根本没在测失败——历史上它接受任意结果正是被此遮蔽。
      resetPlatformCache();

      const transport = createMiniappTransport({
        url: 'https://sentry.io/api/123/store/',
        recordDroppedEvent: () => {},
      });

      // Create a proper envelope format
      const envelope: Envelope = [
        { event_id: 'test-id-2', sent_at: '2022-01-01T00:00:00.000Z' },
        [[{ type: 'event' }, { message: 'test failure', event_id: 'test-id-2' }]],
      ];

      // 真实行为：wx.request 触发 fail → makeRequest reject → send() 抛出（而非静默吞成成功）
      await expect(transport.send(envelope as any)).rejects.toBeDefined();
    });

    it.each([
      ['string', 'host offline', 'host offline'],
      ['Alipay errorMessage', { errorMessage: 'alipay timeout' }, 'alipay timeout'],
      ['standard message', { message: 'socket closed' }, 'socket closed'],
      ['unknown object', {}, 'Unknown error'],
    ])('normalizes %s request failures', async (_label, failure, expectedMessage) => {
      const mockRequest = vi.fn((options: any) => options.fail(failure));
      (global as any).wx = { request: mockRequest };
      resetPlatformCache();

      const transport = createMiniappTransport({
        url: 'https://sentry.io/api/123/envelope/',
        recordDroppedEvent: () => {},
      });
      const envelope: Envelope = [
        { event_id: 'normalized-failure', sent_at: '2022-01-01T00:00:00.000Z' },
        [[{ type: 'event' }, { event_id: 'normalized-failure' }]],
      ];

      await expect(transport.send(envelope as any)).rejects.toThrow(
        `Network request failed: ${expectedMessage}`,
      );
    });

    it('contains a synchronous host request exception', async () => {
      (global as any).wx = {
        request: vi.fn(() => {
          throw new Error('request API crashed');
        }),
      };
      resetPlatformCache();

      const transport = createMiniappTransport({
        url: 'https://sentry.io/api/123/envelope/',
        recordDroppedEvent: () => {},
      });
      const envelope: Envelope = [
        { event_id: 'sync-failure', sent_at: '2022-01-01T00:00:00.000Z' },
        [[{ type: 'event' }, { event_id: 'sync-failure' }]],
      ];

      await expect(transport.send(envelope as any)).rejects.toThrow(
        'Network request failed: request API crashed',
      );
    });

    it('rejects when the detected host exposes no request method', async () => {
      (global as any).wx = {};
      resetPlatformCache();

      const transport = createMiniappTransport({
        url: 'https://sentry.io/api/123/envelope/',
        recordDroppedEvent: () => {},
      });
      const envelope: Envelope = [
        { event_id: 'missing-request', sent_at: '2022-01-01T00:00:00.000Z' },
        [[{ type: 'event' }, { event_id: 'missing-request' }]],
      ];

      await expect(transport.send(envelope as any)).rejects.toThrow(
        'No request method available in current miniapp environment',
      );
    });

    it('still rejects a timeout when the host abort method throws', async () => {
      vi.useFakeTimers();
      (global as any).wx = {
        request: vi.fn(() => ({
          abort: () => {
            throw new Error('abort failed');
          },
        })),
      };
      resetPlatformCache();

      try {
        const transport = createMiniappTransport({
          url: 'https://sentry.io/api/123/envelope/',
          recordDroppedEvent: () => {},
          requestTimeout: 10,
        });
        const envelope: Envelope = [
          { event_id: 'abort-failure', sent_at: '2022-01-01T00:00:00.000Z' },
          [[{ type: 'event' }, { event_id: 'abort-failure' }]],
        ];

        const rejection = expect(transport.send(envelope as any)).rejects.toThrow(
          'Sentry request timed out after 10ms',
        );
        await vi.advanceTimersByTimeAsync(10);
        await rejection;
      } finally {
        vi.runOnlyPendingTimers();
        vi.useRealTimers();
      }
    });

    it.each(['', 'trace_metric'])(
      '429 + X-Sentry-Rate-Limits 类别 %s 只丢弃匹配的 envelope，保留批次数量',
      async (category) => {
        // setup.ts 已冻结 Date.now（恒定值），限流窗口在两次发送间不会过期。
        const mockRequest = vi.fn().mockImplementation((options) => {
          (options as any).success({
            statusCode: 429,
            data: 'Rate limited',
            header: { 'X-Sentry-Rate-Limits': `60:${category}:organization` },
          });
        });
        (global as any).wx = { request: mockRequest };
        resetPlatformCache();

        const dropped: Array<{ reason: string; category: string; quantity: number }> = [];
        const transport = createMiniappTransport({
          url: 'https://sentry.io/api/123/envelope/',
          recordDroppedEvent: (reason, category, quantity = 1) =>
            dropped.push({ reason, category, quantity }),
        });

        const makeEnvelope = (id: string): Envelope => [
          { event_id: id, sent_at: '2022-01-01T00:00:00.000Z' },
          [[{ type: 'event' }, { message: 'rl', event_id: id }]],
        ];
        const logEnvelope: Envelope = [
          {},
          [
            [
              { type: 'log', item_count: 3, content_type: 'application/vnd.sentry.items.log+json' },
              {
                items: [0, 1, 2].map((index) => ({
                  timestamp: 1640995200,
                  level: 'info',
                  body: `batch log ${index}`,
                  severity_number: 9,
                  attributes: {},
                })),
              },
            ],
          ],
        ];

        // 第一次：发起请求，拿到 429 + 限流头 → core 记录限流
        const r1 = await transport.send(makeEnvelope('a') as any);
        expect(r1.statusCode).toBe(429);
        expect(mockRequest).toHaveBeenCalledTimes(1);

        // 限流时按批次真实条目数记录，普通错误条目按 1 计数。
        await transport.send(makeEnvelope('b') as any);
        await transport.send(logEnvelope);
        await transport.send([
          {},
          [
            [
              {
                type: 'trace_metric',
                item_count: 2,
                content_type: 'application/vnd.sentry.items.trace-metric+json',
              },
              {
                items: [0, 1].map((index) => ({
                  timestamp: 1640995200,
                  trace_id: 'a'.repeat(32),
                  name: `batch.metric.${index}`,
                  type: 'counter' as const,
                  value: 1,
                })),
              },
            ],
          ],
        ]);
        expect(mockRequest).toHaveBeenCalledTimes(category ? 3 : 1);
        expect(dropped).toEqual([
          ...(category
            ? []
            : [
                { reason: 'ratelimit_backoff', category: 'error', quantity: 1 },
                { reason: 'ratelimit_backoff', category: 'log_item', quantity: 3 },
              ]),
          { reason: 'ratelimit_backoff', category: 'trace_metric', quantity: 2 },
        ]);
      },
    );

    it.each([400, 413, 500])('HTTP %i 保留响应状态并记录一次发送失败', async (statusCode) => {
      const request = vi.fn(({ success }) => success({ statusCode }));
      vi.stubGlobal('wx', { request });
      resetPlatformCache();
      const recordDroppedEvent = vi.fn();
      const transport = createMiniappTransport({
        url: 'https://sentry.io/api/123/envelope/',
        recordDroppedEvent,
      });
      const response = await transport.send(createEventEnvelope('failed'));
      expect(response.statusCode).toBe(statusCode);
      expect(recordDroppedEvent.mock.calls).toEqual([['send_error', 'error', 1]]);
    });

    it.each([413, 429])('HTTP %i 遵守限流头中更长的全局期限，到期后恢复', async (statusCode) => {
      vi.useFakeTimers();
      try {
        const request = vi.fn(({ success }) =>
          success({
            statusCode,
            header: { 'X-Sentry-Rate-Limits': '1:error:organization, 5::organization' },
          }),
        );
        vi.stubGlobal('wx', { request });
        resetPlatformCache();
        const recordDroppedEvent = vi.fn();
        const transport = createMiniappTransport({
          url: 'https://sentry.io/api/123/envelope/',
          recordDroppedEvent,
        });
        const send = () => transport.send(createEventEnvelope('limited'));
        await send();
        await vi.advanceTimersByTimeAsync(2000);
        await send();
        expect(request).toHaveBeenCalledTimes(1);
        expect(recordDroppedEvent.mock.calls).toEqual([
          ...(statusCode === 413 ? [['send_error', 'error', 1]] : []),
          ['ratelimit_backoff', 'error', 1],
        ]);
        await vi.advanceTimersByTimeAsync(3000);
        await send();
        expect(request).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('createMiniappTransport', () => {
    beforeEach(() => {
      vi.resetModules();
    });

    it('should create transport with correct configuration', () => {
      const options = {
        url: 'https://sentry.io/api/123/store/',
        recordDroppedEvent: vi.fn(),
      };

      const transport = createMiniappTransport(options);
      expect(transport).toBeDefined();
    });

    it('should send envelope successfully', async () => {
      const mockRequest = vi.fn((requestOptions: any) => {
        requestOptions.success({ statusCode: 200, header: {} });
      });
      (global as any).wx = { request: mockRequest };
      resetPlatformCache();

      const options = {
        url: 'https://sentry.io/api/123/store/',
        recordDroppedEvent: vi.fn(),
      };

      const transport = createMiniappTransport(options);

      // Create a mock envelope
      const envelope: Envelope = [
        { event_id: 'test-id', sent_at: '2022-01-01T00:00:00.000Z' },
        [[{ type: 'event' }, { message: 'test message', event_id: 'test-id' }]],
      ];

      await expect(transport.send(envelope)).resolves.toMatchObject({ statusCode: 200 });
      expect(mockRequest).toHaveBeenCalledTimes(1);
    });

    it('should handle transport configuration', async () => {
      const mockRequest = vi.fn().mockImplementation((options) => {
        (options as any).success({
          statusCode: 200,
          data: 'OK',
          header: {},
        });
      });
      // Set a fresh platform object, then import a fresh module graph after resetModules().
      (global as any).wx = { request: mockRequest };
      const { createMiniappTransport: createFreshMiniappTransport } =
        await import('../../src/transports');

      const transport = createFreshMiniappTransport({
        url: 'https://sentry.io/api/123/store/',
        recordDroppedEvent: vi.fn(),
        headers: {
          'Content-Type': 'application/x-sentry-envelope; charset=utf-8',
          'X-Custom-Header': 'value',
        },
      });

      const envelope = [
        { event_id: 'test-id', sent_at: '2022-01-01T00:00:00.000Z' },
        [[{ type: 'event' }, { message: 'test message', event_id: 'test-id' }]],
      ];

      const response = await transport.send(envelope as any);

      expect(mockRequest).toHaveBeenCalled();
      const callArgs = (mockRequest.mock.calls as any)[0][0] as any;

      expect(callArgs.url).toBe('https://sentry.io/api/123/store/');
      expect(callArgs.method).toBe('POST');
      expect(callArgs.header).toMatchObject({
        'Content-Type': 'application/x-sentry-envelope; charset=utf-8',
        'X-Custom-Header': 'value',
      });
      expect(callArgs.headers).toMatchObject({
        'Content-Type': 'application/x-sentry-envelope; charset=utf-8',
        'X-Custom-Header': 'value',
      });

      expect(response.statusCode).toBe(200);
    });

    it('should create transport with default options', () => {
      const options = {
        url: 'https://sentry.io/api/123/store/',
        recordDroppedEvent: vi.fn(),
      };

      const transport = createMiniappTransport(options);

      // Test basic transport functionality
      expect(transport).toBeDefined();
      expect(transport.send).toBeDefined();
      expect(typeof transport.send).toBe('function');
    });
  });

  describe('Alipay/DingTalk transport differences', () => {
    beforeEach(() => {
      vi.clearAllMocks();
      // Clear the memoized SDK cache so each test picks up the new global
      resetPlatformCache();
      delete (global as any).wx;
      delete (global as any).my;
      delete (global as any).dd;
    });

    it('should work with httpRequest instead of request (DingTalk style)', async () => {
      const mockHttpRequest = vi.fn().mockImplementation((options) => {
        (options as any).success({
          statusCode: 200,
          data: 'OK',
          header: {},
        });
      });
      // DingTalk exposes httpRequest but no request
      (global as any).dd = { httpRequest: mockHttpRequest };

      const transport = createMiniappTransport({
        url: 'https://sentry.io/api/123/store/',
        recordDroppedEvent: () => {},
      });

      const envelope: Envelope = [
        { event_id: 'test-httpRequest', sent_at: '2022-01-01T00:00:00.000Z' },
        [[{ type: 'event' }, { message: 'httpRequest test', event_id: 'test-httpRequest' }]],
      ];

      const response = await transport.send(envelope as any);

      expect(mockHttpRequest).toHaveBeenCalled();
      expect(response.statusCode).toBe(200);
    });

    it('aborts a hanging httpRequest after the configured timeout', async () => {
      vi.useFakeTimers();
      const abort = vi.fn();
      const mockHttpRequest = vi.fn(() => ({ abort }));
      (global as any).dd = { httpRequest: mockHttpRequest };
      resetPlatformCache();

      try {
        const transport = createMiniappTransport({
          url: 'https://sentry.io/api/123/store/',
          recordDroppedEvent: () => {},
          requestTimeout: 800,
        });
        const envelope: Envelope = [
          { event_id: 'dingtalk-timeout', sent_at: '2022-01-01T00:00:00.000Z' },
          [[{ type: 'event' }, { message: 'timeout', event_id: 'dingtalk-timeout' }]],
        ];

        const rejection = expect(transport.send(envelope as any)).rejects.toThrow(
          'Sentry request timed out after 800ms',
        );
        await vi.advanceTimersByTimeAsync(800);

        await rejection;
        expect(mockHttpRequest).toHaveBeenCalledTimes(1);
        expect(abort).toHaveBeenCalledTimes(1);
      } finally {
        vi.runOnlyPendingTimers();
        vi.useRealTimers();
      }
    });

    it('should handle response with status instead of statusCode (Alipay style)', async () => {
      const mockRequest = vi.fn().mockImplementation((options) => {
        (options as any).success({
          status: 200,
          data: 'OK',
          header: {},
        });
      });
      (global as any).wx = { request: mockRequest };

      const transport = createMiniappTransport({
        url: 'https://sentry.io/api/123/store/',
        recordDroppedEvent: () => {},
      });

      const envelope: Envelope = [
        { event_id: 'test-status', sent_at: '2022-01-01T00:00:00.000Z' },
        [[{ type: 'event' }, { message: 'status field test', event_id: 'test-status' }]],
      ];

      const response = await transport.send(envelope as any);

      expect(mockRequest).toHaveBeenCalled();
      expect(response.statusCode).toBe(200);
    });

    it('should merge Alipay-style headers and read rate-limit names case-insensitively', async () => {
      const mockRequest = vi.fn().mockImplementation((options) => {
        (options as any).success({
          statusCode: 200,
          data: 'OK',
          headers: {
            'X-Sentry-Rate-Limits': '60::organization:key',
          },
          header: { 'Retry-After': '30' },
        });
      });
      (global as any).wx = { request: mockRequest };

      const transport = createMiniappTransport({
        url: 'https://sentry.io/api/123/store/',
        recordDroppedEvent: () => {},
      });

      const envelope: Envelope = [
        { event_id: 'test-headers', sent_at: '2022-01-01T00:00:00.000Z' },
        [[{ type: 'event' }, { message: 'headers field test', event_id: 'test-headers' }]],
      ];

      const response = await transport.send(envelope as any);

      expect(mockRequest).toHaveBeenCalled();
      expect(response.statusCode).toBe(200);
      expect(response.headers).toBeDefined();
      expect(response.headers?.['x-sentry-rate-limits']).toBe('60::organization:key');
      expect(response.headers?.['retry-after']).toBe('30');
    });
  });
});
