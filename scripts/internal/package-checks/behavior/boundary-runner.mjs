import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runHostAndInitBoundary } from './host-and-init.mjs';
import { runSessionAndTelemetryBoundary } from './session-and-telemetry.mjs';

const require = createRequire(import.meta.url);

export const SESSION_TELEMETRY_BOUNDARIES = new Set([
  'session-start-ownership',
  'error-infer-ip',
  'ignored-http-parent-propagation',
  'core-clock-close',
  'async-stacktrace',
]);

export async function runBoundaryScenario({ pkg, packageDir, moduleKind, scenario }) {
  const declaredEntry = pkg.exports['.'][moduleKind === 'esm' ? 'import' : 'require'].default;
  const entry = path.resolve(packageDir, declaredEntry);
  const sdk = moduleKind === 'esm' ? await import(pathToFileURL(entry).href) : require(entry);
  assert.equal(sdk.SDK_VERSION, pkg.version);
  const observed = [];
  const transmitted = [];
  const frames = [];
  const shows = [];
  const hides = [];
  const evidence = { version: pkg.version, module: moduleKind, scenario };
  const originalDateNow = Date.now;
  const originalError = new Error(`public package probe ${scenario}`);
  const receiver = { route: 'pages/public-consumer' };
  const businessValue = { businessReturnIdentity: true };
  const host = {
    request(options) {
      assert.equal(this, host, 'default transport must call the selected native host');
      transmitted.push(options);
      options.success({ statusCode: 200, header: {} });
      return businessValue;
    },
    getSystemInfoSync() {
      assert.equal(this, host, 'platform information receiver must remain the native host');
      return { brand: 'consumer-host', system: 'iOS 18', appName: 'Douyin' };
    },
    onShow(callback) {
      assert.equal(this, host);
      shows.push(callback);
    },
    onHide(callback) {
      assert.equal(this, host);
      hides.push(callback);
    },
  };
  global.wx = host;
  const transport = () => ({
    send(envelope) {
      observed.push(envelope);
      return Promise.resolve({ statusCode: 200 });
    },
    flush() {
      return Promise.resolve(true);
    },
  });
  const common = {
    dsn: 'https://probe@example.invalid/0',
    release: `public-behavior@${pkg.version}`,
    sendClientReports: false,
    enableOfflineCache: false,
    enableAutoSessionTracking: false,
  };
  const payloads = (type) =>
    observed
      .flatMap((envelope) => envelope[1])
      .filter(([header]) => header.type === type)
      .map(([, payload]) => payload);
  const finishEvent = async (activeClient, message) => {
    const id = activeClient.captureMessage(message);
    assert.equal(await activeClient.flush(1000), true);
    const event = payloads('event').find((value) => value.event_id === id);
    assert.ok(event, 'actual final event envelope must be delivered');
    assert.equal(event.message, message);
    assert.equal(event.sdk.version, pkg.version);
    return event;
  };
  const ctx = {
    scenario,
    pkg,
    sdk,
    host,
    transport,
    common,
    observed,
    transmitted,
    frames,
    shows,
    hides,
    evidence,
    originalError,
    receiver,
    businessValue,
    payloads,
    finishEvent,
  };
  try {
    if (SESSION_TELEMETRY_BOUNDARIES.has(scenario)) {
      await runSessionAndTelemetryBoundary(ctx);
    } else {
      await runHostAndInitBoundary(ctx);
    }
    return { ...evidence, passed: true };
  } catch (error) {
    error.evidence = evidence;
    throw error;
  } finally {
    Date.now = originalDateNow;
  }
}
