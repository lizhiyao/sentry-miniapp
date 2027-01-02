import { beforeEach, describe, expect, it } from 'vitest';

import type { Event, Client, Integration } from '@sentry/core';
import { rewriteFramesIntegration } from '../../src/integrations/rewriteframes';

describe('RewriteFrames Integration', () => {
  let rewriteFrames: Integration;

  beforeEach(() => {
    rewriteFrames = rewriteFramesIntegration();
  });

  it('should normalize wechat appservice path', () => {
    const event: Event = {
      exception: {
        values: [
          {
            stacktrace: {
              frames: [
                { filename: 'appservice/pages/index/index.js' },
                { filename: 'app-service/app.js' },
                { filename: 'WAService.js' },
              ],
            },
          },
        ],
      },
    };

    const processed = rewriteFrames.processEvent!(event, {}, {} as Client) as Event;
    const frames = (processed.exception!.values as any)[0].stacktrace.frames;

    expect(frames[0].filename).toBe('app:///pages/index/index.js');
    expect(frames[1].filename).toBe('app:///app.js');
    expect(frames[2].filename).toBe('app:///WAService.js');
  });

  it('should normalize alipay and bytedance paths', () => {
    const event: Event = {
      exception: {
        values: [
          {
            stacktrace: {
              frames: [
                { filename: 'https://appx/app.js' },
                { filename: 'tt://pages/index/index.js' },
                { filename: 'swan://app.js' },
              ],
            },
          },
        ],
      },
    };

    const processed = rewriteFrames.processEvent!(event, {}, {} as Client) as Event;
    const frames = (processed.exception!.values as any)[0].stacktrace.frames;

    expect(frames[0].filename).toBe('app:///app.js');
    expect(frames[1].filename).toBe('app:///pages/index/index.js');
    expect(frames[2].filename).toBe('app:///app.js');
  });

  it('should preserve bytedance minigame cocos chunks namespace', () => {
    const event: Event = {
      exception: {
        values: [
          {
            stacktrace: {
              frames: [
                { filename: 'chunks:///_virtual/runtime.js' },
                { filename: 'chunks:///assets/scripts/player.js' },
                { filename: 'assets/main/index.js' },
                { filename: 'main/index.js' },
              ],
            },
          },
        ],
      },
    };

    const processed = rewriteFrames.processEvent!(event, {}, {} as Client) as Event;
    const frames = (processed.exception!.values as any)[0].stacktrace.frames;

    expect(frames[0].filename).toBe('app:///chunks/_virtual/runtime.js');
    expect(frames[1].filename).toBe('app:///chunks/assets/scripts/player.js');
    expect(frames[2].filename).toBe('app:///assets/main/index.js');
    expect(frames[3].filename).toBe('app:///main/index.js');
  });

  it('should prevent double prefixing', () => {
    const event: Event = {
      exception: {
        values: [
          {
            stacktrace: {
              frames: [{ filename: 'app:///pages/index/index.js' }],
            },
          },
        ],
      },
    };

    const processed = rewriteFrames.processEvent!(event, {}, {} as Client) as Event;
    const frames = (processed.exception!.values as any)[0].stacktrace.frames;

    expect(frames[0].filename).toBe('app:///pages/index/index.js');
  });

  it('should not throw if frames or exception is missing', () => {
    const event: Event = {
      message: 'test',
    };

    const processed = rewriteFrames.processEvent!(event, {}, {} as Client) as Event;
    expect(processed.message).toBe('test');
  });

  it('uses the official processor and leaves frames without filenames untouched', () => {
    const integration = rewriteFramesIntegration({ prefix: 'miniapp:///' });
    const frameWithoutFilename = { function: 'anonymous' };
    const original = { filename: '/pages/index.js' };
    const event: Event = {
      exception: {
        values: [
          {
            stacktrace: {
              frames: [frameWithoutFilename, original],
            },
          },
        ],
      },
    };

    const processed = integration.processEvent!(event, {}, {} as Client) as Event;
    const frames = processed.exception!.values![0]!.stacktrace!.frames!;

    expect(frames[0]).toEqual(frameWithoutFilename);
    expect(original.filename).toBe('/pages/index.js');
    expect(frames[1]!.filename).toBe('miniapp:///pages/index.js');
  });
});
