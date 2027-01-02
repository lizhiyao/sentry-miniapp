const assert = require('node:assert/strict');

async function runRuntimeProbe({ loadSdk, requiredExports, platformContracts, hostRuntimeModes }) {
  const runtimeMode = process.argv[3] || 'standard';
  const nativePromise = Promise;
  const nativeFetch = globalThis.fetch;
  const nativeRequest = globalThis.Request;
  const nativeRequestConstructor = globalThis.Request?.prototype.constructor;
  const browserNames = ['fetch', 'Request', 'Headers', 'URL'];
  const browserDescriptors = browserNames.map((name) =>
    Object.getOwnPropertyDescriptor(globalThis, name),
  );
  let browserReads = 0;
  const nativeStringMethods = [String.prototype.isWellFormed, String.prototype.toWellFormed];
  const compatibilityMode = ['missing-builtins', 'partial-encoder'].includes(runtimeMode);
  const nativeURLSearchParams = globalThis.URLSearchParams;
  let hostQueryConstructor = nativeURLSearchParams;
  const coreQueryOnly = runtimeMode === 'core-query-readonly';
  const preserveNativeQuery = [
    'native-builtins',
    'native-query-only',
    'native-query-readonly',
    'core-query-readonly',
  ].includes(runtimeMode);

  /** @type {any} */
  const g = globalThis;
  if (!preserveNativeQuery) {
    assert.equal(Reflect.deleteProperty(globalThis, 'URLSearchParams'), true);
  }
  if (runtimeMode === 'native-query-only') {
    assert.equal(Reflect.deleteProperty(globalThis, 'URL'), true);
  } else if (runtimeMode === 'native-query-readonly') {
    g.URL = { createObjectURL() {}, revokeObjectURL() {} };
    Object.defineProperty(globalThis, 'URLSearchParams', {
      value: nativeURLSearchParams,
      writable: false,
      configurable: false,
    });
  } else if (coreQueryOnly) {
    hostQueryConstructor = class URLSearchParams extends nativeURLSearchParams {
      constructor(init) {
        if (typeof init === 'string' || Array.isArray(init)) {
          throw new Error('Record input only');
        }
        super(init);
      }
    };
    hostQueryConstructor.prototype.keys = undefined;
    Object.defineProperty(hostQueryConstructor.prototype, 'get', {
      get() {
        throw new Error('Unused method must not be probed');
      },
    });
    Object.defineProperty(globalThis, 'URLSearchParams', {
      value: hostQueryConstructor,
      writable: false,
      configurable: false,
    });
  } else if (runtimeMode === 'writable-query-nonconfigurable') {
    Object.defineProperty(globalThis, 'URLSearchParams', {
      value: class URLSearchParams {},
      writable: true,
      configurable: false,
    });
  } else if (runtimeMode === 'missing-url') {
    assert.equal(Reflect.deleteProperty(globalThis, 'URL'), true);
  } else if (runtimeMode === 'partial-url') {
    g.URL = { createObjectURL() {}, revokeObjectURL() {} };
  } else if (runtimeMode === 'partial-url-search-params') {
    g.URLSearchParams = class URLSearchParams {};
  } else if (runtimeMode === 'invalid-query-encoding') {
    globalThis.URLSearchParams = class URLSearchParams extends nativeURLSearchParams {
      toString() {
        return decodeURIComponent(super.toString());
      }
    };
  } else if (runtimeMode === 'frozen-request') {
    Object.freeze(globalThis.Request.prototype);
  } else if (runtimeMode === 'unreadable-browser') {
    for (const name of browserNames) {
      Object.defineProperty(globalThis, name, {
        configurable: true,
        get() {
          browserReads++;
          throw new Error('Browser capability is unavailable');
        },
      });
    }
    Object.defineProperty(globalThis, 'URLSearchParams', {
      configurable: true,
      get() {
        throw new Error('Query capability is unavailable');
      },
    });
  } else if (runtimeMode === 'missing-reflect') {
    g.Reflect = undefined;
  } else if (runtimeMode === 'partial-reflect') {
    g.Reflect = {};
  } else if (runtimeMode === 'missing-builtins') {
    for (const key of ['entries', 'values', 'fromEntries']) Object[key] = undefined;
    Promise.allSettled = undefined;
    Promise.prototype.finally = undefined;
    String.prototype.isWellFormed = String.prototype.toWellFormed = undefined;
    g.TextEncoder = undefined;
    Array.prototype.includes = undefined;
    g.globalThis = undefined;
  } else if (runtimeMode === 'partial-encoder') {
    g.TextEncoder = class TextEncoder {};
  }

  const sdk = await loadSdk();
  if (runtimeMode === 'unreadable-browser') {
    assert.equal(browserReads, 0, 'SDK inspected unrelated browser transports');
    for (const [index, name] of browserNames.entries()) {
      Object.defineProperty(globalThis, name, browserDescriptors[index]);
    }
  }

  assert.equal(Promise, nativePromise, 'SDK replaced the host Promise constructor');
  assert.equal(globalThis.fetch, nativeFetch, 'SDK replaced the host fetch');
  assert.equal(globalThis.Request, nativeRequest, 'SDK replaced the host Request');
  assert.equal(
    globalThis.Request?.prototype.constructor,
    nativeRequestConstructor,
    'SDK changed the host Request prototype',
  );
  if (runtimeMode !== 'missing-builtins') {
    for (const [index, name] of ['isWellFormed', 'toWellFormed'].entries()) {
      if (typeof nativeStringMethods[index] === 'function') {
        assert.equal(String.prototype[name], nativeStringMethods[index]);
      } else {
        assert.equal(typeof String.prototype[name], 'function');
      }
    }
  } else {
    for (const name of ['isWellFormed', 'toWellFormed']) {
      assert.equal(typeof String.prototype[name], 'function');
      assert.equal(Object.getOwnPropertyDescriptor(String.prototype, name).enumerable, false);
    }
    assert.equal('中🙂\ud800'.toWellFormed(), '中🙂\uFFFD');
    assert.equal('中🙂\ud800'.isWellFormed(), false);
    assert.equal(Promise.prototype.finally, undefined);
  }

  for (const name of requiredExports) {
    assert.ok(name in sdk, `Missing public export: ${name}`);
  }
  assert.equal(
    sdk.Integrations.normalizeMiniappFrameFilename('WAService/pages/index.js'),
    'app:///pages/index.js',
    'Package entrypoint lost the existing frame filename utility',
  );
  assert.equal(
    typeof globalThis.URLSearchParams,
    'function',
    'Package entrypoint did not install the URLSearchParams polyfill',
  );
  if (preserveNativeQuery) {
    assert.equal(
      globalThis.URLSearchParams,
      hostQueryConstructor,
      'SDK replaced a working host URLSearchParams',
    );
  } else {
    assert.notEqual(globalThis.URLSearchParams, nativeURLSearchParams);
  }
  if (runtimeMode === 'writable-query-nonconfigurable') {
    assert.equal(
      Object.getOwnPropertyDescriptor(globalThis, 'URLSearchParams').configurable,
      false,
    );
  }
  if (!coreQueryOnly) {
    const params = new URLSearchParams('a=one&b=two&c=three');
    const iterator = params.entries();
    assert.deepEqual(iterator.next().value, ['a', 'one']);
    params.delete('b');
    params.set('c', 'updated');
    assert.deepEqual(
      iterator.next().value,
      ['c', 'updated'],
      'URLSearchParams iterator used stale entries',
    );
    const context = {};
    params.forEach(function (value, key, owner) {
      assert.equal(this, context);
      assert.equal(owner, params);
    }, context);
    assert.throws(() => new URLSearchParams([['incomplete']]), TypeError);
    assert.throws(
      () => new URLSearchParams(/** @type {any} */ ({ key: Symbol('invalid') })),
      TypeError,
    );
    for (const input of [
      'a=x+y&=empty&dup=1&dup=2',
      'bad=%FF%E4%B8%41%C2%C2%A9%ED%A0%80%F4%90%80%80',
      'raw=中🙂&symbols=~!()*&surrogate=\ud800',
    ]) {
      assert.equal(
        new URLSearchParams(input).toString(),
        new nativeURLSearchParams(input).toString(),
      );
      assert.deepEqual([...new URLSearchParams(input)], [...new nativeURLSearchParams(input)]);
    }
    const unicodeParams = new URLSearchParams({ ['\ud800']: '\udc00' });
    unicodeParams.append('added', '\ud800');
    unicodeParams.set('set', '\udc00');
    assert.equal(unicodeParams.get('\uFFFD'), '\uFFFD');
    assert.equal(unicodeParams.get('\ud800'), '\uFFFD');
    assert.equal(unicodeParams.get('added'), '\uFFFD');
    assert.equal(unicodeParams.get('set'), '\uFFFD');

    // 回退实现的额外输入一致性；这些重载不作为宿主启动条件。
    /** @type {any[]} */
    const extraInputs = [
      undefined,
      { empty: null, absent: undefined, numeric: 123 },
      [
        ['key', null],
        ['absent', undefined],
      ],
    ];
    for (const input of extraInputs) {
      const actual = new URLSearchParams(input);
      const expected = new nativeURLSearchParams(input);
      assert.deepEqual([...actual], [...expected]);
      assert.equal(actual.toString(), expected.toString());
    }
  }

  const platformName = process.argv[2] || 'wechat';
  const contract = platformContracts.find(
    (candidate) => candidate.globalName === platformName || candidate.platform === platformName,
  );
  assert.ok(contract, `Unknown platform contract: ${platformName}`);
  assert.ok(
    runtimeMode === 'standard' || hostRuntimeModes.includes(runtimeMode),
    `Unknown runtime mode: ${runtimeMode}`,
  );

  const envelopes = [];
  const requestedUrls = [];
  let rawRequestCalls = 0;
  let completedRequests = 0;
  const rawRequest = function (options) {
    rawRequestCalls += 1;
    requestedUrls.push(options.url);
    const headers = { ...(options.headers || {}), ...(options.header || {}) };
    const contentType = Object.entries(headers).find(
      ([name]) => name.toLowerCase() === 'content-type',
    )?.[1];
    if (contentType === 'application/x-sentry-envelope') envelopes.push(options.data);

    const response = {
      [contract.statusKey]: 200,
      data: { ok: true },
      header: {},
      headers: {},
    };
    const complete = () => {
      completedRequests += 1;
      options.success?.(response);
      options.complete?.(response);
    };
    if (compatibilityMode && contentType === 'application/x-sentry-envelope') {
      setTimeout(complete, 25);
    } else {
      complete();
    }
    return { abort() {} };
  };
  const host = {
    [contract.requestMethod]: rawRequest,
    getSystemInfoSync() {
      return { platform: 'devtools', brand: 'package-smoke' };
    },
  };
  // 无 Reflect 的自动观测只支持普通函数；扩展函数调用由其余宿主场景验证。
  if (!['missing-reflect', 'partial-reflect'].includes(runtimeMode)) {
    Object.defineProperty(rawRequest, 'call', {
      configurable: true,
      get() {
        throw new Error('Host request.call is an unrelated extension');
      },
    });
  }
  globalThis[contract.globalName] = host;

  const client = sdk.init({
    dsn: 'https://test@o0.ingest.sentry.io/0',
    platform: contract.platform,
    tracesSampleRate: runtimeMode === 'standard' ? undefined : 1,
    enableOfflineCache: false,
    enableAutoSessionTracking: false,
    enableMinigameLifecycle: false,
    enableMinigameFrameRate: false,
    transportOptions: compatibilityMode ? { binaryRequestBody: 'arraybuffer' } : {},
  });
  const businessUrl =
    'https://api.example.com/package-self-request-smoke' +
    (coreQueryOnly ? '?space+name=ok&token=secret' : '');
  for (const key of ['sendDefaultPii', 'enableLogs']) {
    assert.throws(() => sdk.init({ [key]: false }), new RegExp(`${key}.*removed`));
    assert.equal(sdk.getClient(), client, 'Rejected options replaced the active package client');
  }

  if (runtimeMode === 'standard') {
    sdk.captureMessage('package consumer runtime smoke');
  } else {
    const sentryWrappedRequest = host[contract.requestMethod];
    let outerRequestCalls = 0;
    host[contract.requestMethod] = function (options) {
      outerRequestCalls += 1;
      // A broken self-request guard would recurse forever. Bypass instrumentation after a few calls
      // so the probe fails with a finite request list instead of hanging CI.
      if (outerRequestCalls > 6) return Function.prototype.apply.call(rawRequest, this, [options]);
      return Function.prototype.apply.call(sentryWrappedRequest, this, [
        {
          ...options,
          ...(options.header && { header: { ...options.header } }),
          ...(options.headers && { headers: { ...options.headers } }),
        },
      ]);
    };
    Object.defineProperty(host[contract.requestMethod], 'call', { value: undefined });
    host[contract.requestMethod]({
      url: businessUrl,
      method: 'POST',
    });
  }

  if (compatibilityMode) {
    sdk.withScope((scope) => {
      scope.addAttachment({ filename: 'unicode.txt', data: '中文🙂' });
      scope.addAttachment({ filename: 'binary.bin', data: new Uint8Array([0, 255]) });
      sdk.captureMessage('package binary runtime smoke');
    });
  }
  assert.equal(await sdk.flush(2000), true, 'SDK flush failed');
  assert.equal(
    completedRequests,
    rawRequestCalls,
    'flush returned before pending host requests settled',
  );
  if (compatibilityMode) {
    assert.ok(
      envelopes.some((data) => data instanceof ArrayBuffer),
      'Binary envelope was not sent',
    );
    const bytes = envelopes.find((data) => data instanceof ArrayBuffer);
    assert.ok(Buffer.from(bytes).includes(Buffer.from('中文🙂')), 'UTF-8 attachment bytes changed');
  }
  assert.ok(envelopes.length > 0, 'SDK did not send an envelope through the mini program host');
  if (runtimeMode !== 'standard') {
    assert.equal(
      requestedUrls.length,
      compatibilityMode ? 3 : 2,
      `${platformName} ${runtimeMode} recursively traced an SDK envelope`,
    );
    assert.equal(
      requestedUrls[0],
      businessUrl,
      `${platformName} ${runtimeMode} did not send the business request first`,
    );
    assert.ok(
      requestedUrls[1].startsWith('https://o0.ingest.sentry.io/api/0/envelope/'),
      `${platformName} ${runtimeMode} used an unexpected envelope endpoint`,
    );
    const envelopeQuery = requestedUrls[1].split('?')[1] || '';
    assert.ok(
      envelopeQuery.split('&').includes('sentry_key=test'),
      `${platformName} ${runtimeMode} envelope URL omitted sentry_key`,
    );
    assert.equal(
      rawRequestCalls,
      compatibilityMode ? 3 : 2,
      `${platformName} ${runtimeMode} used extra host requests`,
    );
    assert.equal(
      envelopes.length,
      compatibilityMode ? 2 : 1,
      `${platformName} ${runtimeMode} sent extra envelopes`,
    );
  }
  if (coreQueryOnly) {
    assert.equal(typeof envelopes[0], 'string');
    const spanPayload = JSON.parse(envelopes[0].split('\n')[2]);
    assert.equal(spanPayload.items.length, 1);
    assert.equal(
      spanPayload.items[0].attributes['url.query'].value,
      'space+name=ok&token=[Filtered]',
    );
    assert.ok(
      !envelopes[0].includes('secret'),
      'Core-only query host leaked a sensitive query value',
    );
  }
  await sdk.close(0);

  process.stdout.write(
    JSON.stringify({
      keys: Object.keys(sdk).sort(),
      version: sdk.SDK_VERSION,
      envelopes: envelopes.length,
      platform: contract.platform,
      globalName: contract.globalName,
      requests: requestedUrls.length,
      runtimeMode,
    }),
  );
}

module.exports = { runRuntimeProbe };
