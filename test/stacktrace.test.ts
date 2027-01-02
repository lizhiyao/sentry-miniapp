import { describe, expect, it } from 'vitest';
import { miniappStackParser } from '../src/stacktrace';

describe('miniappStackParser', () => {
  describe('V8 style stack traces', () => {
    it('should parse standard V8 stack frames', () => {
      const stack = [
        'Error: test error',
        '    at Object.handleTap (pages/index/index.js:42:13)',
        '    at callMethod (app-service.js:123:45)',
        '    at anonymous (utils/helper.js:10:5)',
      ].join('\n');

      const frames = miniappStackParser(stack, 0);
      expect(frames.length).toBe(3);

      // Sentry reverses frames: call site is last
      expect(frames[2]!.filename).toBe('pages/index/index.js');
      expect(frames[2]!.function).toBe('Object.handleTap');
      expect(frames[2]!.lineno).toBe(42);
      expect(frames[2]!.colno).toBe(13);
      expect(frames[2]!.in_app).toBe(true);
    });

    it('should parse frames without function name', () => {
      const stack = ['Error: test', '    at pages/index/index.js:42:13'].join('\n');

      const frames = miniappStackParser(stack, 0);
      expect(frames.length).toBe(1);
      expect(frames[0]!.filename).toBe('pages/index/index.js');
      expect(frames[0]!.lineno).toBe(42);
    });

    it.each([
      'pages/index/index.js',
      'https://example.test:8080/pages/index.js?async=1',
      'app:///pages/index/index.js',
      'tt://main/index.js',
      'chunks:///_virtual/runtime.js',
      'webpack-internal:///./src/pages/index.tsx',
      'file:///Users/test/My App/index.mjs',
    ])('async bare frame keeps the source filename: %s', (filename) => {
      expect(miniappStackParser(`    at async ${filename}:42:13`, 1)).toEqual([
        { filename, function: '?', lineno: 42, colno: 13, in_app: true },
      ]);
    });

    it.each(['async loadData', 'async Object.handleTap', 'async <anonymous>'])(
      'async named or anonymous function stays in the function field: %s',
      (functionName) => {
        expect(
          miniappStackParser(`    at ${functionName} (pages/index/index.js:42:13)`, 0),
        ).toEqual([
          {
            filename: 'pages/index/index.js',
            function: functionName,
            lineno: 42,
            colno: 13,
            in_app: true,
          },
        ]);
      },
    );

    it.each([
      ['    at pages/async helpers.js:42:13', 'pages/async helpers.js', '?'],
      ['async loadData@pages/index/index.js:42:13', 'pages/index/index.js', 'async loadData'],
      [
        '    at Object.load (webpack-internal:///./src/pages/index.tsx:42:13)',
        'webpack-internal:///./src/pages/index.tsx',
        'Object.load',
      ],
    ])('does not rewrite async text outside a V8 modifier: %s', (line, filename, functionName) => {
      expect(miniappStackParser(line, 0)).toEqual([
        { filename, function: functionName, lineno: 42, colno: 13, in_app: true },
      ]);
    });

    it.each([
      [
        '    at eval (eval at handleTap (pages/index/index.js:42:13), <anonymous>:3:4)',
        'pages/index/index.js',
        'eval',
        42,
        13,
      ],
      [
        '    at runScript (eval at compile (https://example.test/lib/helper.js:10:5), <anonymous>:1:20)',
        'https://example.test/lib/helper.js',
        'runScript',
        10,
        5,
      ],
    ])('eval frame resolves the inner source location: %s', (line, filename, fn, lineno, colno) => {
      expect(miniappStackParser(line, 0)).toEqual([
        { filename, function: fn, lineno, colno, in_app: true },
      ]);
    });

    it.each([
      // 真实文件名以 eval 开头但没有内层括号，保持原样
      ['    at run (eval.js:8:3)', 'eval.js', 'run', 8, 3],
      // eval 帧缺内层位置时保留外层匿名位置
      ['    at eval (<anonymous>:1:1)', '<anonymous>', 'eval', 1, 1],
    ])(
      'eval-looking frame without an inner location stays unchanged: %s',
      (line, filename, fn, lineno, colno) => {
        expect(miniappStackParser(line, 0)).toEqual([
          { filename, function: fn, lineno, colno, in_app: true },
        ]);
      },
    );

    it('should parse anonymous frames wrapped in parentheses', () => {
      const stack = [
        'TypeError: Cannot read property x of null',
        '    at (xmg-sdk-wx.js:3:379212)',
        '    at Object.onShow (game.js:10:5)',
      ].join('\n');

      const frames = miniappStackParser(stack, 0);
      expect(frames.length).toBe(2);

      const crashFrame = frames.find((f) => f.filename === 'xmg-sdk-wx.js');
      expect(crashFrame).toBeDefined();
      expect(crashFrame!.function).toBe('?');
      expect(crashFrame!.lineno).toBe(3);
      expect(crashFrame!.colno).toBe(379212);
      expect(crashFrame!.in_app).toBe(true);
    });

    it('should parse Cocos WeChat minigame frames with minified function names', () => {
      const stack = [
        'MiniProgramError',
        'Cannot read properties of undefined (reading someProperty)',
        'TypeError: Cannot read properties of undefined (reading someProperty)',
        'at o.OnInit (engine/game.js:10555:48)',
        'at s.InvokeInit (engine/game.js:58020:2130)',
      ].join('\n');

      const frames = miniappStackParser(stack, 0);
      expect(frames).toHaveLength(2);
      expect(frames[1]).toMatchObject({
        filename: 'engine/game.js',
        function: 'o.OnInit',
        lineno: 10555,
        colno: 48,
      });
    });

    it('should parse WeChat appservice frames', () => {
      const stack = [
        'Error: something went wrong',
        '    at Object.onLoad (appservice/pages/home/home.js:15:20)',
        '    at appservice/appservice.js:1:100',
      ].join('\n');

      const frames = miniappStackParser(stack, 0);
      expect(frames.length).toBe(2);
      expect(frames[1]!.filename).toBe('appservice/pages/home/home.js');
      expect(frames[1]!.function).toBe('Object.onLoad');
    });

    it('should parse bytedance protocol and cocos chunk frames', () => {
      const stack = [
        'Error: bytedance cocos error',
        '    at update (chunks:///_virtual/runtime.js:12:34)',
        '    at tick (chunks:///assets/scripts/player.js:56:78)',
        '    at main (tt://main/index.js:90:12)',
        '    at assets/main/index.js:101:2',
      ].join('\n');

      const frames = miniappStackParser(stack, 0);
      expect(frames.length).toBe(4);
      expect(frames[3]!.filename).toBe('chunks:///_virtual/runtime.js');
      expect(frames[3]!.function).toBe('update');
      expect(frames[2]!.filename).toBe('chunks:///assets/scripts/player.js');
      expect(frames[1]!.filename).toBe('tt://main/index.js');
      expect(frames[0]!.filename).toBe('assets/main/index.js');
    });

    it('should mark SDK frames as not in_app', () => {
      const stack = [
        'Error: test',
        '    at internalHelper (sentry-miniapp.js:100:20)',
        '    at handleError (pages/index/index.js:10:5)',
      ].join('\n');

      const frames = miniappStackParser(stack, 0);
      expect(frames.length).toBe(2);
      const sdkFrame = frames.find((f) => f.filename === 'sentry-miniapp.js');
      const userFrame = frames.find((f) => f.filename === 'pages/index/index.js');
      expect(userFrame!.in_app).toBe(true);
      expect(sdkFrame!.in_app).toBe(false);
    });
  });

  describe('Safari/JavaScriptCore style stack traces', () => {
    it('should parse Safari-style frames', () => {
      const stack = ['handleTap@pages/index/index.js:42:13', '@app-service.js:100:20'].join('\n');

      const frames = miniappStackParser(stack, 0);
      expect(frames.length).toBe(2);
      expect(frames[1]!.filename).toBe('pages/index/index.js');
      expect(frames[1]!.function).toBe('handleTap');
      expect(frames[1]!.lineno).toBe(42);
      expect(frames[1]!.colno).toBe(13);
    });

    it('should parse Safari frames without column number', () => {
      const stack = 'onLoad@pages/home/home.js:15\n';

      const frames = miniappStackParser(stack, 0);
      expect(frames.length).toBe(1);
      expect(frames[0]!.filename).toBe('pages/home/home.js');
      expect(frames[0]!.lineno).toBe(15);
      expect(frames[0]!.colno).toBeUndefined();
    });

    it('should reject Safari-looking frames without a source filename', () => {
      expect(miniappStackParser('handler@anonymous:15', 0)).toEqual([]);
    });
  });

  describe('simple stack format', () => {
    it('should parse simplified stack frames', () => {
      const stack = 'pages/index/index.js:42:13\n';

      const frames = miniappStackParser(stack, 0);
      expect(frames.length).toBe(1);
      expect(frames[0]!.filename).toBe('pages/index/index.js');
      expect(frames[0]!.lineno).toBe(42);
      expect(frames[0]!.colno).toBe(13);
    });

    it('should reject simplified frames without a source filename', () => {
      expect(miniappStackParser('anonymous:42:13', 0)).toEqual([]);
    });
  });

  describe('edge cases', () => {
    it('should return empty array for empty string', () => {
      const frames = miniappStackParser('', 0);
      expect(frames).toEqual([]);
    });

    it('should return empty array for non-stack string', () => {
      const frames = miniappStackParser('just a random message', 0);
      expect(frames).toEqual([]);
    });

    it('should handle subpackage paths', () => {
      const stack = [
        'Error: test',
        '    at doSomething (subpackages/sub1/pages/detail.js:30:10)',
      ].join('\n');

      const frames = miniappStackParser(stack, 0);
      expect(frames.length).toBe(1);
      expect(frames[0]!.filename).toBe('subpackages/sub1/pages/detail.js');
      expect(frames[0]!.in_app).toBe(true);
    });

    it('should handle component paths', () => {
      const stack = [
        'Error: test',
        '    at MyComponent.attached (components/my-comp/my-comp.js:8:3)',
      ].join('\n');

      const frames = miniappStackParser(stack, 0);
      expect(frames.length).toBe(1);
      expect(frames[0]!.filename).toBe('components/my-comp/my-comp.js');
    });

    it('should mark WAService frames as not in_app', () => {
      const stack = [
        'Error: test',
        '    at doWork (WAService.js:1:500)',
        '    at userCode (pages/index/index.js:10:5)',
      ].join('\n');

      const frames = miniappStackParser(stack, 0);
      expect(frames.length).toBe(2);
      // After reverse: WAService is at index 0 (bottom), user code at index 1 (top/call site)
      const waFrame = frames.find((f) => f.filename === 'WAService.js');
      const userFrame = frames.find((f) => f.filename === 'pages/index/index.js');
      expect(waFrame!.in_app).toBe(false);
      expect(userFrame!.in_app).toBe(true);
    });

    it.each(['@sentry/core.js', 'WASubContext.js', 'aframeworkx.js', '__dev__.js'])(
      'should mark %s frames as not in_app',
      (filename) => {
        const frames = miniappStackParser(`    at internal (${filename}:1:1)`, 0);

        expect(frames).toHaveLength(1);
        expect(frames[0]!.in_app).toBe(false);
      },
    );

    it('should skip lines over 1024 chars gracefully', () => {
      const longLine = '    at func (' + 'a'.repeat(2000) + ':1:1)';
      const stack = 'Error: test\n' + longLine;

      // Should not throw
      const frames = miniappStackParser(stack, 0);
      expect(Array.isArray(frames)).toBe(true);
    });
  });
  it('Error message 中的文件位置不伪装成 frame，正常 header skip 仍有效', () => {
    const stack = 'Error: pages/failure.js:10:2\n    at first (pages/first.js:20:3)';
    const frames = miniappStackParser(stack, 1);
    expect(frames).toHaveLength(1);
    expect(frames[0]!.filename).toBe('pages/first.js');
  });
});
