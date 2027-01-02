import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';

export async function runSessionAndTelemetryBoundary(ctx) {
  const {
    scenario,
    pkg,
    sdk,
    host,
    transport,
    common,
    observed,
    transmitted,
    shows,
    hides,
    evidence,
    originalError,
    receiver,
    businessValue,
    payloads,
  } = ctx;
  let client;
  let clock = 1700000000000;
  const finishEvent = (message) => ctx.finishEvent(client, message);
  try {
    if (scenario === 'session-start-ownership') {
      /** @type {any} */
      let app;
      global.App = (options) => (app = options);
      host.onAppShow = host.onShow;
      host.onAppHide = host.onHide;
      const sessionOptions = {
        ...common,
        defaultIntegrations: [sdk.sessionIntegration()],
        transport,
      };
      evidence.actions = [];
      for (const action of ['show', 'hide', 'hide-show', 'dispose', 'init', 'throw']) {
        client?.dispose();
        sdk.setUser(null);
        sdk.getIsolationScope().setSession();
        observed.length = 0;
        client = sdk.init(sessionOptions);
        assert.ok(client);
        const owner = client;
        let businessCalls = 0;
        global.App({ onLaunch: () => businessCalls++ });
        let firstRead = true;
        let replacement;
        sdk.setUser({
          get id() {
            if (firstRead) {
              firstRead = false;
              if (action === 'show') app.onShow();
              if (action === 'hide' || action === 'hide-show') app.onHide();
              if (action === 'hide-show') app.onShow();
              if (action === 'dispose') owner.dispose();
              if (action === 'init') replacement = sdk.init(sessionOptions);
              if (action === 'throw') throw new Error('user unavailable');
            }
            return `user-${action}`;
          },
        });
        app.onLaunch();
        assert.equal(businessCalls, 1, 'business lifecycle callback must still run once');
        if (action === 'init') {
          assert.equal(replacement, undefined, 'telemetry reentry must not replace runtime');
          assert.equal(sdk.getClient(), owner);
        }
        const cancelled = ['hide', 'dispose', 'throw'].includes(action);
        assert.equal(payloads('session').length, cancelled ? 0 : 1, action);
        if (cancelled) assert.equal(sdk.getIsolationScope().getSession(), undefined, action);
        app.onShow();
        assert.equal(payloads('session').length, action === 'dispose' ? 0 : 1, action);
        if (action !== 'dispose') {
          assert.equal(payloads('session')[0].did, `user-${action}`);
          app.onHide();
          assert.deepEqual(
            payloads('session').map(({ status }) => status),
            ['ok', 'exited'],
          );
        }
        assert.equal(sdk.getIsolationScope().getSession(), undefined, action);
        evidence.actions.push({ action, sessions: payloads('session').length });
      }
      for (const showAgain of [false, true]) {
        client.dispose();
        sdk.setUser(null);
        observed.length = 0;
        client = sdk.init(sessionOptions);
        global.App({});
        let armed = true;
        sdk.getIsolationScope().addScopeListener((scope) => {
          if (!armed || !scope.getSession()) return;
          armed = false;
          app.onHide();
          if (showAgain) app.onShow();
        });
        try {
          app.onLaunch();
          assert.deepEqual(
            payloads('session').map(({ status }) => status),
            showAgain ? ['exited', 'ok'] : ['exited'],
          );
          app.onShow();
          assert.equal(payloads('session').length, 2);
          assert.notEqual(payloads('session')[0].sid, payloads('session')[1].sid);
          assert.equal(sdk.getIsolationScope().getSession().sid, payloads('session')[1].sid);
          app.onHide();
          assert.deepEqual(
            payloads('session').map(({ status }) => status),
            ['exited', 'ok', 'exited'],
          );
          assert.equal(sdk.getIsolationScope().getSession(), undefined);
        } finally {
          armed = false;
        }
      }
      evidence.scopeListenerTerminalSentOnce = true;
      evidence.sendHookCases = [];
      for (const phase of ['session', 'envelope', 'transport']) {
        for (const action of ['hide', 'hide-show', 'close', 'dispose']) {
          client.dispose();
          sdk.setUser(null);
          observed.length = 0;
          let closing;
          let firstSid;
          let armed = true;
          const flushed = [];
          const act = () => {
            if (!armed) return;
            armed = false;
            if (action === 'close') closing = client.close(1000);
            else if (action === 'dispose') client.dispose();
            else {
              app.onHide();
              if (action === 'hide-show') app.onShow();
            }
          };
          client = sdk.init({
            ...sessionOptions,
            transport: () => ({
              send(envelope) {
                observed.push(envelope);
                if (phase === 'transport' && envelope[1].some(([h]) => h.type === 'session')) act();
                return Promise.resolve({ statusCode: 200 });
              },
              flush() {
                flushed.push(payloads('session'));
                return Promise.resolve(true);
              },
            }),
          });
          assert.ok(client);
          client.on('beforeSendSession', (session) => {
            if (!('sid' in session)) return;
            firstSid ??= session.sid;
            if (phase === 'session') act();
          });
          client.on('beforeEnvelope', (envelope) => {
            if (phase === 'envelope' && envelope[1].some(([h]) => h.type === 'session')) act();
          });
          let businessCalls = 0;
          global.App({ onLaunch: () => businessCalls++ });
          app.onLaunch();
          assert.equal(businessCalls, 1);
          if (closing) assert.equal(await closing, true);
          const first = payloads('session').filter(({ sid }) => sid === firstSid);
          if (action === 'dispose') {
            assert.deepEqual(
              first.map(({ status }) => status),
              phase === 'transport' ? ['ok'] : [],
            );
            assert.equal(sdk.getIsolationScope().getSession(), undefined);
          } else {
            // Core 11.30 起终态 session 只发送一次：envelope/transport 阶段的重入在首次
            // 发送内把 session 改成终态，待合并的第二次捕获被 core 终态去重静默丢弃。
            assert.deepEqual(
              first.map(({ status }) => status),
              phase === 'session' ? ['exited'] : ['ok'],
              `${phase}/${action}`,
            );
            assert.deepEqual(
              first.map(({ init }) => init),
              phase === 'session' ? [true] : [true],
            );
            if (action === 'close') {
              assert.deepEqual(
                flushed.at(-1).filter(({ sid }) => sid === firstSid),
                first,
              );
              assert.equal(sdk.getIsolationScope().getSession(), undefined);
            } else {
              if (action === 'hide') assert.equal(sdk.getIsolationScope().getSession(), undefined);
              app.onShow();
              const nextSid = sdk.getIsolationScope().getSession().sid;
              assert.notEqual(nextSid, firstSid);
              app.onHide();
              assert.deepEqual(
                payloads('session')
                  .filter(({ sid }) => sid === nextSid)
                  .map(({ status }) => status),
                ['ok', 'exited'],
              );
              assert.equal(sdk.getIsolationScope().getSession(), undefined);
            }
          }
          evidence.sendHookCases.push({
            phase,
            action,
            statuses: first.map(({ status }) => status),
          });
        }
      }
      client.dispose();
      delete global.App;
      observed.length = 0;
      sdk.setUser({
        get id() {
          sdk.getClient().dispose();
          return 'retired-native-user';
        },
      });
      client = sdk.init(sessionOptions);
      assert.ok(client);
      assert.equal(shows.length, 1, 'native channel must be registered before initial session');
      shows[0]();
      hides[0]();
      assert.equal(payloads('session').length, 0);
      assert.equal(sdk.getIsolationScope().getSession(), undefined);
      sdk.setUser(null);
      observed.length = 0;
      client = sdk.init({
        ...sessionOptions,
        defaultIntegrations: sdk
          .getDefaultIntegrations({ ...common, enableAutoSessionTracking: true })
          .filter(({ name }) => name === 'Session' || name === 'MiniappLifecycle'),
      });
      const show = shows.at(-1);
      const hide = hides.at(-1);
      assert.equal(
        sdk.getIsolationScope().getSession(),
        undefined,
        'a continuously observed hide must survive client replacement',
      );
      assert.equal(payloads('session').length, 0);
      show();
      for (const phase of ['session', 'envelope']) {
        const currentSid = sdk.getIsolationScope().getSession().sid;
        let armed = true;
        const act = () => {
          if (!armed) return;
          armed = false;
          hide();
        };
        const stop =
          phase === 'session'
            ? client.on('beforeSendSession', (session) => {
                if ('sid' in session && session.sid === currentSid && session.errors === 1) act();
              })
            : client.on('beforeEnvelope', (envelope) => {
                if (
                  envelope[1].some(
                    ([header, payload]) =>
                      header.type === 'session' &&
                      payload.sid === currentSid &&
                      payload.errors === 1,
                  )
                )
                  act();
              });
        try {
          client.captureException(new Error(`native handled error with ${phase} hide`));
          assert.equal(await client.flush(1000), true);
          const updates = payloads('session').filter(({ sid }) => sid === currentSid);
          // session 阶段 hide 在序列化前改终态，envelope 直接携带 'exited'；
          // envelope 阶段 hide 在序列化后触发，待合并终态捕获被 core 终态去重丢弃。
          assert.deepEqual(
            updates.map(({ status }) => status),
            phase === 'session' ? ['ok', 'exited'] : ['ok', 'ok'],
          );
          assert.equal(updates.filter(({ init }) => init).length, 1);
          assert.equal(updates.at(-1).errors, 1);
          assert.equal(sdk.getIsolationScope().getSession(), undefined);
        } finally {
          armed = false;
          stop();
        }
        show();
      }
      evidence.nativeErrorSessionTransitions = 2;
      client.dispose();
      client = sdk.init({ ...common, defaultIntegrations: false, transport });
      await finishEvent('session start boundary recovered');
      evidence.nativeInitialSessionDiscarded = true;
    } else if (scenario === 'error-infer-ip') {
      client = sdk.init({
        ...common,
        defaultIntegrations: false,
        dataCollection: { userInfo: false },
        transport,
      });
      assert.ok(client);
      const explicit = {
        id: 'business-id',
        email: 'explicit@example.test',
        username: 'explicit',
        ip_address: '203.0.113.9',
      };
      sdk.setUser(explicit);
      const explicitId = sdk.captureException(originalError);
      sdk.setUser(null);
      const anonymousError = new Error('anonymous error must also disable IP inference');
      const anonymousId = sdk.captureException(anonymousError);
      assert.equal(await client.flush(1000), true);
      const events = payloads('event').map((event) => JSON.parse(JSON.stringify(event)));
      evidence.events = events.map((event) => ({
        id: event.event_id,
        inferIp: event.sdk.settings?.infer_ip ?? null,
        user: event.user ?? null,
      }));
      assert.equal(events.length, 2, 'both actual error envelopes must be delivered');
      const explicitEvent = events.find((event) => event.event_id === explicitId);
      const anonymousEvent = events.find((event) => event.event_id === anonymousId);
      assert.ok(explicitEvent);
      assert.ok(anonymousEvent);
      assert.deepEqual(explicitEvent.user, explicit, 'explicit business user must be preserved');
      assert.equal(explicitEvent.exception.values[0].value, originalError.message);
      assert.equal(anonymousEvent.exception.values[0].value, anonymousError.message);
      assert.deepEqual(anonymousEvent.user ?? {}, {}, 'cleared user must not retain identity');
      for (const event of events) {
        assert.equal(event.sdk.version, pkg.version);
        assert.equal(
          event.sdk.settings?.infer_ip,
          'never',
          'error must disable Relay IP inference',
        );
      }
    } else if (scenario === 'ignored-http-parent-propagation') {
      const requestReceiver = {};
      const response = { statusCode: 200 };
      const task = { abort() {} };
      let businessCalls = 0;
      host.request = function (options) {
        assert.equal(this, requestReceiver, 'native request receiver must be preserved');
        transmitted.push(options);
        businessCalls += 1;
        assert.equal(options.success.call(receiver, response), businessValue);
        return task;
      };
      evidence.controls = [];
      for (const propagateTraceparent of [false, true]) {
        const envelopeStart = observed.length;
        const requestStart = transmitted.length;
        client = sdk.init({
          ...common,
          tracesSampleRate: 1,
          ignoreSpans: [{ op: 'http.client' }],
          tracePropagationTargets: ['https://business.example.test'],
          propagateTraceparent,
          enableMinigameLifecycle: false,
          enableMinigameFrameRate: false,
          transport,
        });
        assert.ok(client);
        const originalHeader = { 'x-business': 'preserved' };
        const originalOptions = {
          url: 'https://business.example.test/ignored-http',
          header: originalHeader,
          success(result) {
            assert.equal(this, receiver);
            assert.equal(result, response);
            return businessValue;
          },
        };
        /** @type {any} */
        let parentHeaders;
        const returned = sdk.startSpan({ name: 'business.parent', op: 'ui.action' }, () => {
          parentHeaders = sdk.getTraceData({ propagateTraceparent });
          return host.request.call(requestReceiver, originalOptions);
        });
        assert.equal(returned, task, 'native request task identity must be preserved');
        assert.equal(await client.flush(1000), true);
        const parentRequestHeaders = transmitted[requestStart].header;
        assert.equal(parentRequestHeaders['x-business'], 'preserved');
        assert.match(parentHeaders['sentry-trace'], /-1$/);
        for (const key of ['sentry-trace', 'baggage']) {
          assert.equal(
            parentRequestHeaders[key],
            parentHeaders[key],
            `must propagate parent ${key}`,
          );
        }
        if (propagateTraceparent) {
          assert.equal(parentRequestHeaders.traceparent, parentHeaders.traceparent);
          assert.match(parentRequestHeaders.traceparent, /-01$/);
        } else assert.equal('traceparent' in parentRequestHeaders, false);
        assert.equal(host.request.call(requestReceiver, originalOptions), task);
        assert.equal(await client.flush(1000), true);
        assert.equal(transmitted.length, requestStart + 2, 'both business requests must run once');
        const noParentHeaders = transmitted[requestStart + 1].header;
        assert.equal(noParentHeaders['x-business'], 'preserved');
        assert.match(noParentHeaders['sentry-trace'], /^[0-9a-f]{32}-[0-9a-f]{16}-0$/);
        if (propagateTraceparent) {
          const [traceId, spanId] = noParentHeaders['sentry-trace'].split('-');
          assert.equal(noParentHeaders.traceparent, `00-${traceId}-${spanId}-00`);
        } else assert.equal('traceparent' in noParentHeaders, false);
        assert.equal(originalOptions.header, originalHeader);
        assert.deepEqual(originalHeader, { 'x-business': 'preserved' });
        const spans = observed
          .slice(envelopeStart)
          .flatMap((envelope) => envelope[1])
          .filter(([header]) => header.type === 'span')
          .flatMap(([, container]) => container.items);
        assert.equal(spans.length, 1, 'ignored HTTP spans must not enter final envelopes');
        assert.equal(spans[0].name, 'business.parent');
        assert.equal(
          parentRequestHeaders['sentry-trace'],
          `${spans[0].trace_id}-${spans[0].span_id}-1`,
        );
        // Manual trace identity owns the entire propagation set, even when W3C propagation is off.
        const manualTrace = `${'a'.repeat(32)}-${'b'.repeat(16)}-1`;
        const manualParent = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`;
        const field = propagateTraceparent ? 'headers' : 'header';
        for (const manualHeaders of [
          { 'Sentry-Trace': manualTrace, Baggage: 'tenant=demo' },
          { Traceparent: manualParent, baggage: 'tenant=demo' },
        ]) {
          const headers = Object.freeze(manualHeaders);
          const options = Object.freeze({
            ...originalOptions,
            header: undefined,
            [field]: headers,
          });
          assert.equal(host.request.call(requestReceiver, options), task);
          assert.equal(await client.flush(1000), true);
          assert.equal(transmitted.at(-1)[field], headers);
          assert.deepEqual(transmitted.at(-1)[field], manualHeaders);
          assert.equal(options[field], headers);
        }
        assert.equal(
          observed
            .slice(envelopeStart)
            .flatMap((envelope) => envelope[1])
            .filter(([header]) => header.type === 'span')
            .flatMap(([, container]) => container.items).length,
          1,
          'manual propagation must not re-enable ignored HTTP spans',
        );
        evidence.controls.push({
          propagateTraceparent,
          parent: 'sampled',
          noParent: 'unsampled',
          spans: 1,
        });
        client.dispose();
      }
      assert.equal(businessCalls, 8);
    } else if (scenario === 'core-clock-close') {
      let monotonic = 1000;
      Date.now = () => clock;
      Object.defineProperty(global, 'performance', {
        configurable: true,
        value: { timeOrigin: clock - monotonic, now: () => monotonic },
      });
      let waiting = false;
      /** @type {any} */
      let completeClose;
      const options = {
        ...common,
        tracesSampleRate: 1,
        defaultIntegrations: [sdk.spanStreamingIntegration()],
        transport: () => ({
          send: transport().send,
          flush: () =>
            waiting
              ? new Promise((resolve) => {
                  completeClose = resolve;
                })
              : Promise.resolve(true),
        }),
      };
      client = sdk.init(options);
      const start = clock / 1000;
      const spanningSleep = sdk.startInactiveSpan({ name: 'spanning sleep' });
      clock += 60000;
      monotonic += 250;
      const event = await finishEvent('after sleep');
      assert.equal(event.timestamp, clock / 1000, 'event clock must catch up after sleep');
      spanningSleep.end();
      const afterSleep = sdk.startInactiveSpan({ name: 'after sleep' });
      afterSleep.end();
      const explicit = sdk.startInactiveSpan({ name: 'explicit', startTime: (clock - 500) / 1000 });
      explicit.end((clock - 300) / 1000);
      assert.equal(await client.flush(1000), true);
      const spans = payloads('span').flatMap((container) => container.items);
      assert.equal(spans.length, 3);
      assert.equal(spans[0].start_timestamp, start);
      assert.equal(spans[0].end_timestamp, start + 0.25, 'implicit span keeps monotonic duration');
      assert.equal(spans[1].start_timestamp, clock / 1000);
      assert.equal(spans[2].start_timestamp, (clock - 500) / 1000);
      assert.equal(spans[2].end_timestamp, (clock - 300) / 1000);
      waiting = true;
      const old = client;
      const closing = sdk.close(1000);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const originalWarn = console.warn;
      try {
        console.warn = () => {
          throw new Error('console unavailable');
        };
        client = sdk.init({ ...common, defaultIntegrations: false, transport });
      } finally {
        console.warn = originalWarn;
      }
      assert.notEqual(client, old);
      assert.ok(completeClose, 'old close must have started draining');
      completeClose(true);
      await closing;
      assert.equal(sdk.getClient(), client, 'old close must preserve replacement binding');
      assert.equal(await sdk.close(1000), true);
      assert.equal(sdk.getClient(), undefined, 'top-level close unbinds the current client');
      evidence.controls = {
        driftCorrected: true,
        explicitTimesPreserved: true,
        closeBindingPreserved: true,
      };
    } else if (scenario === 'async-stacktrace') {
      const sourceFilename = 'pages/index/index.js';
      const codeFile = `app:///${sourceFilename}`;
      const debugId = '11111111-2222-4333-8444-555555555555';
      global._sentryDebugIds = {
        [`Error\n    at buildDebugId (${sourceFilename}:1:1)`]: debugId,
      };
      delete global._debugIds;
      client = sdk.init({
        ...common,
        enableSystemInfo: false,
        defaultIntegrations: [sdk.rewriteFramesIntegration()],
        transport,
      });
      assert.ok(client);
      evidence.events = [];
      for (const header of [true, false]) {
        const error = new Error('async mapped error');
        error.stack = `${header ? 'Error: async mapped error\n' : ''}    at async ${sourceFilename}:42:13`;
        const eventId = sdk.captureException(error);
        assert.equal(await client.flush(1000), true);
        const event = payloads('event').find((value) => value.event_id === eventId);
        assert.ok(event, 'actual final async error envelope must be delivered');
        const stackFrames = event.exception?.values?.[0]?.stacktrace?.frames;
        evidence.events.push({
          header,
          eventId,
          frames: stackFrames,
          images: event.debug_meta?.images,
        });
        assert.equal(event.exception.values[0].value, error.message);
        assert.equal(event.sdk.version, pkg.version);
        assert.equal(stackFrames?.length, 1);
        assert.equal(stackFrames[0].filename, codeFile);
        assert.equal(stackFrames[0].lineno, 42);
        assert.equal(stackFrames[0].colno, 13);
        assert.equal(stackFrames[0].function, '?');
        assert.equal(stackFrames[0].debug_id, undefined);
        assert.deepEqual(event.debug_meta?.images, [
          { type: 'sourcemap', code_file: codeFile, debug_id: debugId },
        ]);
        assert.equal(event.sdkProcessingMetadata, undefined);
      }
      assert.equal(payloads('event').length, 2);
      client.dispose();
      /** @type {any} */
      let rejectionHandler;
      /** @type {any} */
      let errorHandler;
      host.onError = function (callback) {
        assert.equal(this, host);
        errorHandler = callback;
      };
      host.onUnhandledRejection = function (callback) {
        assert.equal(this, host);
        rejectionHandler = callback;
      };
      const originalReasons = [];
      client = sdk.init({
        ...common,
        enableSystemInfo: false,
        transport,
        beforeSend(event, hint) {
          originalReasons.push(hint.originalException);
          return event;
        },
      });
      assert.ok(client);
      assert.equal(typeof rejectionHandler, 'function');
      const reasons = [
        'string rejection',
        '',
        42,
        false,
        null,
        undefined,
        BigInt(123),
        Symbol('failed'),
      ];
      for (const reason of reasons) {
        const count = payloads('event').length;
        rejectionHandler({ reason, promise: Promise.resolve() });
        assert.equal(await client.flush(1000), true);
        assert.equal(
          payloads('event').length,
          count + 1,
          'each primitive rejection must reach Core',
        );
        assert.equal(originalReasons.at(-1), reason, 'beforeSend must receive the original reason');
        const exception = payloads('event').at(-1).exception.values[0];
        assert.equal(exception.type, 'UnhandledRejection');
        assert.equal(
          exception.value,
          `Non-Error promise rejection captured with value: ${String(reason)}`,
        );
        assert.equal(exception.mechanism.handled, false);
        assert.equal(exception.mechanism.synthetic, true);
        assert.equal(exception.stacktrace, undefined, 'a primitive has no rejection source stack');
      }
      const rejectionError = new Error('business rejection with source');
      rejectionError.stack = `Error: ${rejectionError.message}\n    at submitOrder (${sourceFilename}:42:13)`;
      rejectionHandler({ reason: rejectionError, promise: Promise.resolve() });
      assert.equal(await client.flush(1000), true);
      assert.equal(originalReasons.at(-1), rejectionError);
      const rejectionEvent = payloads('event').at(-1);
      assert.equal(rejectionEvent.exception.values[0].value, rejectionError.message);
      assert.equal(rejectionEvent.exception.values[0].stacktrace.frames[0].filename, codeFile);
      assert.equal(rejectionEvent.exception.values[0].stacktrace.frames[0].lineno, 42);
      assert.equal(rejectionEvent.exception.values[0].mechanism.handled, false);
      assert.equal(rejectionEvent.exception.values[0].mechanism.synthetic, undefined);
      assert.deepEqual(rejectionEvent.debug_meta.images, [
        { type: 'sourcemap', code_file: codeFile, debug_id: debugId },
      ]);
      assert.equal(payloads('event').length, 3 + reasons.length);
      evidence.primitiveRejections = reasons.length;
      evidence.businessRejectionSourcePreserved = true;
      const foreign = runInNewContext(
        "new Error('foreign Error', { cause: new TypeError('foreign cause') })",
      );
      assert.equal(foreign instanceof Error, false);
      foreign.stack = `at submitOrder (${sourceFilename}:42:13)`;
      foreign.cause.stack = 'TypeError: foreign cause\n at compute (pages/compute.js:11:7)';
      errorHandler(foreign);
      assert.equal(await client.flush(1000), true);
      assert.equal(originalReasons.at(-1), foreign);
      const chain = payloads('event').at(-1).exception.values;
      assert.equal(chain.length, 2);
      assert.equal(chain[0].value, 'foreign cause');
      assert.equal(chain[0].stacktrace.frames[0].filename, 'app:///pages/compute.js');
      assert.equal(chain[1].value, 'foreign Error');
      assert.equal(chain[1].stacktrace.frames[0].lineno, 42);
      assert.equal(foreign.stack, `at submitOrder (${sourceFilename}:42:13)`);
      for (const inaccessible of ['message', 'stack']) {
        const payload = {
          name: 'TypeError',
          message: 'readable host error',
          stack: `TypeError: readable host error\n at submitOrder (${sourceFilename}:42:13)`,
        };
        Object.defineProperty(payload, inaccessible, {
          get() {
            throw new Error('unreadable host field');
          },
        });
        errorHandler(payload);
        assert.equal(await client.flush(1000), true);
        const exception = payloads('event').at(-1).exception.values[0];
        assert.equal(exception.value, 'readable host error');
        if (inaccessible === 'stack') assert.equal(exception.stacktrace, undefined);
        else assert.equal(exception.stacktrace.frames[0].filename, codeFile);
      }
      let reads = 0;
      errorHandler({
        get message() {
          reads++;
          return reads === 1 ? 'first host message' : 'changed message';
        },
      });
      assert.equal(await client.flush(1000), true);
      assert.equal(reads, 1);
      assert.equal(payloads('event').at(-1).exception.values[0].value, 'first host message');
      const optionalPromise = new Error('optional promise unavailable');
      rejectionHandler({
        reason: optionalPromise,
        get promise() {
          throw new Error('unreadable promise');
        },
      });
      assert.equal(await client.flush(1000), true);
      assert.equal(originalReasons.at(-1), optionalPromise);
      assert.equal(payloads('event').at(-1).exception.values[0].value, optionalPromise.message);
      assert.equal(payloads('event').length, 8 + reasons.length);
      evidence.hostErrorInputs = 5;
    }
  } finally {
    client?.dispose();
  }
}
