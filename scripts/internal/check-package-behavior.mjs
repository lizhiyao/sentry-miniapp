#!/usr/bin/env node

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mapWithConcurrency, resolveCheckConcurrency } from './concurrency.mjs';
import { runBoundaryScenario } from './package-checks/behavior/boundary-runner.mjs';
import { runCoreScenario } from './package-checks/behavior/core-scenarios.mjs';

// Only the installed package's declared public CJS/ESM entry is imported.
// Each scenario runs in a fresh process so Core scope and instrumentation do not leak between cases.
// Usage: node scripts/internal/check-package-behavior.mjs /absolute/node_modules/sentry-miniapp [cjs|esm]
const scriptPath = fileURLToPath(import.meta.url);

const packageDir = path.resolve(process.argv[2] || '');
const moduleKind = process.argv[3] || 'cjs';
const scenario = process.argv[4];
const boundaryScenarios = [
  'platform-global-getter',
  'platform-signal-getter',
  'network-off-getter',
  'page-zeroargs',
  'minigame-cancel-getter',
  'fps-cancel-getter',
  'init-integrations-scope',
  'init-initialScope-scope',
  'init-transport-scope',
  'error-infer-ip',
  'session-start-ownership',
  'ignored-http-parent-propagation',
  'async-stacktrace',
  'core-clock-close',
];
const scenarios = [
  'empty-session-timer',
  'empty-session-raf',
  'empty-session-request',
  'empty-session-wrap',
  'my-frozen',
  'dd-frozen',
  'my-readonly-request',
  'dd-unreadable-storage',
  ...boundaryScenarios,
];
if (!process.argv[2] || !['cjs', 'esm'].includes(moduleKind)) {
  process.stderr.write(
    'Usage: node check-package-behavior.mjs /absolute/node_modules/sentry-miniapp [cjs|esm]\n',
  );
  process.exit(2);
}

function runChildScenario(name) {
  return new Promise((resolveResult) => {
    execFile(
      process.execPath,
      [scriptPath, packageDir, moduleKind, name],
      {
        encoding: 'utf8',
        timeout: 15000,
        killSignal: 'SIGKILL',
        maxBuffer: 1024 * 1024,
      },
      (error, stdout, stderr) => {
        let result;
        try {
          const parsed = JSON.parse(String(stdout || '').trim());
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('non-object JSON result');
          }
          result = parsed;
        } catch {
          result = {
            scenario: name,
            passed: false,
            error: String(error || stderr || 'missing JSON result'),
          };
        }
        if (error) result.passed = false;
        resolveResult(result);
      },
    );
  });
}

function readPackage() {
  return JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
}

async function runScenario() {
  const pkg = readPackage();
  assert.equal(pkg.name, 'sentry-miniapp');
  for (const name of ['wx', 'my', 'tt', 'dd', 'qq', 'swan', 'ks', 'App', 'Page', 'GameGlobal']) {
    delete global[name];
  }
  const params = { pkg, packageDir, moduleKind, scenario };
  if (boundaryScenarios.includes(scenario)) {
    return runBoundaryScenario(params);
  }
  return runCoreScenario(params);
}

if (!scenario) {
  const results = await mapWithConcurrency(scenarios, resolveCheckConcurrency(), runChildScenario);
  for (const result of results) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }
  const passed = results.every((result) => result.passed);
  process.stdout.write(
    `${JSON.stringify({
      passed,
      module: moduleKind,
      scenarios: results.length,
      version: results.find((result) => result.version)?.version,
      failures: results.filter((result) => !result.passed).map((result) => result.scenario),
    })}\n`,
  );
  process.exitCode = passed ? 0 : 1;
} else {
  assert.ok(scenarios.includes(scenario));
  runScenario().then(
    (result) => process.stdout.write(`${JSON.stringify(result)}\n`),
    (error) => {
      process.stdout.write(
        `${JSON.stringify({
          scenario,
          module: moduleKind,
          version: readPackage().version,
          passed: false,
          error: error.message,
          evidence: error.evidence,
        })}\n`,
      );
      process.exitCode = 1;
    },
  );
}
