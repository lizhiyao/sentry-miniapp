import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

export async function runUmdProbe(packageRoot, expectedVersion, requiredExports) {
  const envelopes = [];
  const sandbox = {
    clearTimeout,
    console,
    setTimeout,
    Reflect: undefined,
    wx: {
      request(options) {
        const headers = { ...(options.headers || {}), ...(options.header || {}) };
        const contentType = Object.entries(headers).find(
          ([name]) => name.toLowerCase() === 'content-type',
        )?.[1];
        if (contentType === 'application/x-sentry-envelope') envelopes.push(options.data);

        const response = { statusCode: 200, data: { ok: true }, header: {} };
        setTimeout(() => {
          options.success?.(response);
          options.complete?.(response);
        }, 25);
        return { abort() {} };
      },
      getSystemInfoSync() {
        return { platform: 'devtools', brand: 'package-smoke' };
      },
    },
  };
  const umdPath = join(packageRoot, 'dist/sentry-miniapp.umd.js');
  const code = await readFile(umdPath, 'utf8');
  runInNewContext(
    `Object.entries = Object.values = Object.fromEntries = undefined; Promise.allSettled = undefined; Promise.prototype.finally = undefined; String.prototype.isWellFormed = String.prototype.toWellFormed = undefined; Array.prototype.includes = undefined; globalThis.globalThis = undefined; ${code}`,
    sandbox,
    { filename: umdPath },
  );

  const sdk = sandbox.SentryMiniapp;
  assert.ok(sdk, 'UMD bundle did not expose globalThis.SentryMiniapp');
  assert.equal(
    typeof sandbox.URLSearchParams,
    'function',
    'UMD bundle did not install the URLSearchParams polyfill',
  );
  assert.equal(sandbox.URL, undefined, 'UMD runtime probe unexpectedly received URL');
  assert.equal(
    sandbox.TextEncoder,
    undefined,
    'UMD runtime probe unexpectedly received TextEncoder',
  );
  assert.equal(
    sandbox.TextDecoder,
    undefined,
    'UMD runtime probe unexpectedly received TextDecoder',
  );
  for (const name of requiredExports) {
    assert.ok(name in sdk, `UMD bundle is missing public export: ${name}`);
  }
  assert.equal(sdk.SDK_VERSION, expectedVersion, 'UMD SDK_VERSION differs from package version');

  sdk.init({
    dsn: 'https://test@o0.ingest.sentry.io/0',
    platform: 'wechat',
    enableOfflineCache: false,
    enableAutoSessionTracking: false,
    enableMinigameLifecycle: false,
    enableMinigameFrameRate: false,
  });
  sdk.captureMessage('UMD package consumer runtime smoke');
  sdk.logger.info('UMD 中🙂\ud800');
  assert.equal(await sdk.flush(2000), true, 'UMD SDK flush failed');
  assert.ok(envelopes.length > 0, 'UMD SDK did not send an envelope through the host');
  const logEnvelope = envelopes.find(
    (data) => typeof data === 'string' && data.includes('"type":"log"'),
  );
  assert.ok(logEnvelope, 'UMD SDK did not send a log without native String methods');
  assert.equal(JSON.parse(logEnvelope.split('\n')[2]).items[0].body, 'UMD 中🙂\uFFFD');
  await sdk.close(0);

  return Object.keys(sdk).sort();
}
