#!/usr/bin/env node

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { pack, unpack } from '@publint/pack';
import { checkPackageReplay } from './check-package-replay.mjs';
import { checkPackageTreeShaking } from './check-package-tree-shaking.mjs';
import { mapWithConcurrency, resolveCheckConcurrency } from './concurrency.mjs';
import {
  hostRuntimeModes,
  platformContracts,
  requiredExports,
} from './package-checks/contracts.mjs';
import { runUmdProbe } from './package-checks/umd-probe.mjs';

const execFileAsync = promisify(execFile);
const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '../..');
const checksDir = join(scriptDir, 'package-checks');

async function writeConsumer(file, source) {
  await writeFile(file, source, 'utf8');
}

async function runNode(file, cwd, { nodeArgs = [], scriptArgs = [] } = {}) {
  return execFileAsync(process.execPath, [...nodeArgs, file, ...scriptArgs], {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
    killSignal: 'SIGKILL',
  });
}

async function unpackPackage(tarball, packageRoot) {
  const { files, rootDir } = await unpack(await readFile(tarball));
  const rootPrefix = `${rootDir}/`;

  for (const file of files) {
    assert(file.name.startsWith(rootPrefix), `Unexpected tarball entry: ${file.name}`);
    const relativeName = file.name.slice(rootPrefix.length);
    if (!relativeName) continue;

    const destination = join(packageRoot, relativeName);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, file.data);
  }
}

const probeConfigLiteral = JSON.stringify({
  requiredExports,
  platformContracts,
  hostRuntimeModes,
});

function createRuntimeEntry(moduleSyntax) {
  if (moduleSyntax === 'esm') {
    return [
      "import { runRuntimeProbe } from './runtime-probe.cjs';",
      `await runRuntimeProbe({ ...${probeConfigLiteral}, loadSdk: () => import('sentry-miniapp') });`,
      '',
    ].join('\n');
  }
  return [
    "const { runRuntimeProbe } = require('./runtime-probe.cjs');",
    `runRuntimeProbe({ ...${probeConfigLiteral}, loadSdk: () => require('sentry-miniapp') }).catch((error) => {`,
    '  console.error(error);',
    '  process.exitCode = 1;',
    '});',
    '',
  ].join('\n');
}

const suppliedTarball = process.argv[2] ? resolve(process.argv[2]) : undefined;
const tempRoot = await mkdtemp(join(tmpdir(), 'sentry-miniapp-package-consumers-'));
const expectedBehaviorScenarios = 22;

try {
  const tarball =
    suppliedTarball ||
    (await pack(repoRoot, {
      destination: tempRoot,
      packageManager: 'yarn',
    }));
  const nodeModules = join(tempRoot, 'node_modules');
  const packageRoot = join(nodeModules, 'sentry-miniapp');
  console.log(`Checking installed package in temporary consumer: ${packageRoot}`);

  if (suppliedTarball) {
    await writeConsumer(join(tempRoot, 'package.json'), JSON.stringify({ private: true }));
    const installed = await execFileAsync(
      'npm',
      [
        'install',
        tarball,
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--registry=https://registry.npmjs.org',
      ],
      {
        cwd: tempRoot,
        encoding: 'utf8',
        timeout: 120_000,
        killSignal: 'SIGKILL',
        env: { ...process.env, NODE_PATH: '', npm_config_cache: join(tempRoot, '.npm-cache') },
      },
    );
    if (installed.stdout.trim()) console.log(installed.stdout.trim());
  } else {
    await unpackPackage(tarball, packageRoot);
    await cp(join(repoRoot, 'node_modules/@sentry'), join(nodeModules, '@sentry'), {
      dereference: true,
      recursive: true,
    });
  }

  const notices = await readFile(join(packageRoot, 'THIRD_PARTY_NOTICES.md'), 'utf8');
  for (const dependency of [
    '@sentry/core',
    '@sentry/conventions',
    'core-js',
    'core-js-pure',
    '@babel/helpers',
  ]) {
    const license = (
      await readFile(join(repoRoot, 'node_modules', dependency, 'LICENSE'), 'utf8')
    ).trim();
    // 相同许可条款可并列多个包的版权行，逐包核对其完整上游原文。
    const licenseLines = new Set(license.split('\n'));
    const bundledText = notices
      .split('\n')
      .filter((line) => !line.startsWith('Copyright ') || licenseLines.has(line))
      .join('\n');
    assert.ok(bundledText.includes(license), `Missing bundled license: ${dependency}`);
  }
  for (const bundle of ['sentry-miniapp.cjs.js', 'sentry-miniapp.mjs', 'sentry-miniapp.umd.js']) {
    assert.ok(
      (await readFile(join(packageRoot, 'dist', bundle), 'utf8')).includes(notices.trim()),
      `Standalone bundle omitted notices: ${bundle}`,
    );
  }

  const packageJson = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
  const expected = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(packageJson.name, expected.name);
  assert.equal(packageJson.version, expected.version);
  const wechatMain = packageJson.main || 'index.js';
  const wechatEntry = /\.(?:js|json)$/.test(wechatMain) ? wechatMain : `${wechatMain}.js`;
  await Promise.all([
    // miniprogram-ci 2.x appends .js when main does not already end in .js or .json.
    access(join(packageRoot, wechatEntry)),
    access(join(packageRoot, packageJson.exports['.'].import.types)),
    access(join(packageRoot, packageJson.exports['.'].require.types)),
  ]);
  await writeConsumer(
    join(tempRoot, 'package.json'),
    JSON.stringify({ name: 'sentry-miniapp-consumer-smoke', private: true, type: 'module' }),
  );

  await checkPackageTreeShaking(tempRoot, runNode);
  await checkPackageReplay(tempRoot, runNode);

  // Verify every published bin CLI works through a node_modules/.bin symlink (not just direct path).
  const binDir = join(nodeModules, '.bin');
  await mkdir(binDir, { recursive: true });
  const binEntries = Object.entries(packageJson.bin || {});
  assert.ok(binEntries.length >= 4, 'Expected published bin entries in package.json');
  for (const [binName, targetRel] of binEntries) {
    const binPath = join(binDir, binName);
    try {
      await access(binPath);
    } catch {
      await symlink(join(packageRoot, targetRel), binPath);
    }
    const helpRun = await runNode(binPath, tempRoot, { scriptArgs: ['--help'] });
    assert.ok(
      helpRun.stdout.trim().length > 0,
      `Installed bin "${binName}" produced empty --help output via symlink`,
    );
  }
  const doctorFixture = join(tempRoot, 'doctor-fixture');
  await mkdir(join(doctorFixture, 'dist'), { recursive: true });
  await mkdir(join(doctorFixture, 'miniprogram_npm/sentry-miniapp'), { recursive: true });
  await writeConsumer(
    join(doctorFixture, 'package.json'),
    JSON.stringify({ dependencies: { 'sentry-miniapp': packageJson.version } }),
  );
  await writeConsumer(join(doctorFixture, 'project.config.json'), JSON.stringify({ setting: {} }));
  await writeConsumer(
    join(doctorFixture, 'app.js'),
    "const Sentry = require('sentry-miniapp');\nSentry.init({ dsn: 'https://abc@o1.ingest.sentry.io/1', release: 'consumer@1.0.0' });\nApp({});\n",
  );
  await writeConsumer(join(doctorFixture, 'dist/app.js'), 'console.log(1);\n');
  await writeConsumer(
    join(doctorFixture, 'dist/app.js.map'),
    JSON.stringify({
      version: 3,
      file: 'app.js',
      sources: ['src/app.ts'],
      sourcesContent: ['console.log(1);\n'],
      mappings: 'AAAA',
    }),
  );
  const doctorRun = await runNode(join(binDir, 'sentry-miniapp-doctor'), tempRoot, {
    scriptArgs: [
      '--cwd',
      doctorFixture,
      '--dist',
      'dist',
      '--release',
      'consumer@1.0.0',
      '--strict',
      '--json',
    ],
  });
  const doctorReport = JSON.parse(doctorRun.stdout);
  assert.equal(doctorReport.status, 'pass', 'Installed sentry-miniapp-doctor fixture did not pass');
  assert.equal(
    doctorReport.summary.sourcemap?.status,
    'pass',
    'Installed sentry-miniapp-doctor sourcemap delegation did not pass',
  );

  await cp(join(checksDir, 'runtime-probe.cjs'), join(tempRoot, 'runtime-probe.cjs'));
  const cjsConsumer = join(tempRoot, 'consumer.cjs');
  const esmConsumer = join(tempRoot, 'consumer.mjs');
  await writeConsumer(cjsConsumer, createRuntimeEntry('cjs'));
  await writeConsumer(esmConsumer, createRuntimeEntry('esm'));

  const checkConcurrency = resolveCheckConcurrency();
  const cjsTasks = [
    ...[
      'native-builtins',
      'native-query-only',
      'native-query-readonly',
      'core-query-readonly',
      'writable-query-nonconfigurable',
      'partial-url-search-params',
      'invalid-query-encoding',
      'frozen-request',
      'unreadable-browser',
      'missing-url',
      'missing-reflect',
      'partial-reflect',
      'missing-builtins',
      'partial-encoder',
    ].map((runtimeMode) => ({
      scriptArgs: ['wechat', runtimeMode],
      nodeArgs: [],
    })),
    // 快手小游戏禁用动态代码生成；两个入口分别加载真实 CJS，不能只覆盖同名平台的首个对象。
    ...platformContracts
      .filter(({ platform }) => platform === 'kuaishou')
      .map((contract) => ({
        scriptArgs: [contract.globalName, 'native-builtins'],
        nodeArgs: ['--disallow-code-generation-from-strings'],
      })),
  ];
  const cjsExecutions = await mapWithConcurrency(cjsTasks, checkConcurrency, (task) =>
    runNode(cjsConsumer, tempRoot, task),
  );
  const cjsExecution = cjsExecutions[0];
  const esmScenarios = platformContracts.flatMap((contract) =>
    hostRuntimeModes.map((runtimeMode) => ({ contract, runtimeMode })),
  );
  console.log(
    `Checking ${esmScenarios.length} ESM host matrix probes (concurrency ${checkConcurrency})`,
  );
  const esmExecutions = await mapWithConcurrency(
    esmScenarios,
    checkConcurrency,
    ({ contract, runtimeMode }) =>
      runNode(esmConsumer, tempRoot, {
        scriptArgs: [contract.globalName, runtimeMode],
        nodeArgs:
          contract.platform === 'kuaishou' ? ['--disallow-code-generation-from-strings'] : [],
      }),
  );
  for (const execution of cjsExecutions) {
    assert.equal(execution.stderr, '', `CJS import emitted stderr:\n${execution.stderr}`);
    const result = JSON.parse(execution.stdout);
    assert.equal(
      result.envelopes,
      ['missing-builtins', 'partial-encoder'].includes(result.runtimeMode) ? 2 : 1,
      `CJS ${result.runtimeMode} sent unexpected envelopes`,
    );
    assert.equal(
      result.requests,
      ['missing-builtins', 'partial-encoder'].includes(result.runtimeMode) ? 3 : 2,
      `CJS ${result.runtimeMode} used unexpected host requests`,
    );
  }
  for (const [index, execution] of esmExecutions.entries()) {
    assert.equal(
      execution.stderr,
      '',
      `ESM ${esmScenarios[index].contract.platform} ${esmScenarios[index].runtimeMode} probe emitted stderr:\n${execution.stderr}`,
    );
  }

  const cjsResult = JSON.parse(cjsExecution.stdout);
  const esmResults = esmExecutions.map(({ stdout }) => JSON.parse(stdout));
  const esmResult = esmResults.find(
    ({ platform, runtimeMode }) => platform === 'wechat' && runtimeMode === 'missing-url',
  );
  assert.ok(esmResult, 'ESM WeChat probe did not produce a result');
  assert.deepEqual(esmResult.keys, cjsResult.keys, 'ESM and CJS exports differ');
  assert.equal(
    cjsResult.version,
    packageJson.version,
    'CJS SDK_VERSION differs from package version',
  );
  assert.equal(
    esmResult.version,
    packageJson.version,
    'ESM SDK_VERSION differs from package version',
  );
  assert.equal(cjsResult.envelopes, 1, 'CJS runtime probe sent unexpected envelopes');
  assert.equal(cjsResult.requests, 2, 'CJS runtime probe used unexpected host requests');
  for (const { contract, runtimeMode } of esmScenarios) {
    const result = esmResults.find(
      (candidate) =>
        candidate.globalName === contract.globalName && candidate.runtimeMode === runtimeMode,
    );
    assert.ok(result, `Missing ESM runtime result for ${contract.platform} ${runtimeMode}`);
    assert.equal(
      result.envelopes,
      ['missing-builtins', 'partial-encoder'].includes(runtimeMode) ? 2 : 1,
      `ESM ${contract.platform} ${runtimeMode} sent unexpected envelopes through ${contract.globalName}.${contract.requestMethod}`,
    );
    assert.equal(
      result.requests,
      ['missing-builtins', 'partial-encoder'].includes(runtimeMode) ? 3 : 2,
      `ESM ${contract.platform} ${runtimeMode} used unexpected host requests`,
    );
  }
  const umdKeys = await runUmdProbe(packageRoot, packageJson.version, requiredExports);
  assert.deepEqual(umdKeys, cjsResult.keys, 'UMD and CJS exports differ');

  // CJS and ESM differ in strictness around readonly native APIs; test both actual installed entries.
  for (const moduleSyntax of ['cjs', 'esm']) {
    console.log(`Checking packaged ${moduleSyntax.toUpperCase()} lifecycle and host behavior`);
    const execution = await runNode(
      join(repoRoot, 'scripts/internal/check-package-behavior.mjs'),
      tempRoot,
      { scriptArgs: [packageRoot, moduleSyntax] },
    );
    await writeConsumer(join(tempRoot, `behavior-${moduleSyntax}.ndjson`), execution.stdout);
    const results = execution.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const summary = results.pop();
    assert.equal(summary.passed, true, `${moduleSyntax} packaged behavior failed`);
    assert.equal(summary.module, moduleSyntax);
    assert.equal(summary.version, packageJson.version);
    assert.equal(summary.scenarios, expectedBehaviorScenarios);
    assert.equal(results.length, summary.scenarios);
    assert.ok(results.every((result) => result.passed && result.version === packageJson.version));
  }

  const typeProbeSource = await readFile(join(checksDir, 'type-probe.ts'), 'utf8');
  await writeConsumer(join(tempRoot, 'consumer.mts'), typeProbeSource);
  await writeConsumer(join(tempRoot, 'consumer.cts'), typeProbeSource);
  await writeConsumer(
    join(tempRoot, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        noEmit: true,
        skipLibCheck: false,
        strict: true,
        target: 'ES2020',
      },
      include: ['consumer.mts', 'consumer.cts'],
    }),
  );

  await runNode(join(repoRoot, 'node_modules/typescript/bin/tsc'), tempRoot, {
    scriptArgs: ['--project', join(tempRoot, 'tsconfig.json')],
  });

  console.log(
    `Package consumer checks passed for CJS, ESM (${new Set(platformContracts.map(({ platform }) => platform)).size} platforms / ${platformContracts.length} host globals × ${hostRuntimeModes.length} host runtime modes), UMD, TypeScript (${cjsResult.keys.length} exports), and ${expectedBehaviorScenarios} behavior scenarios for each CJS/ESM entry.`,
  );
} finally {
  if (suppliedTarball && process.env.DIAGNOSTICS_DIR) {
    const evidenceRoot = resolve(process.env.DIAGNOSTICS_DIR, 'package');
    await mkdir(evidenceRoot, { recursive: true });
    for (const name of [
      'package-lock.json',
      'package.json',
      'consumer.mts',
      'consumer.cts',
      'tsconfig.json',
      'behavior-cjs.ndjson',
      'behavior-esm.ndjson',
    ]) {
      try {
        await cp(join(tempRoot, name), join(evidenceRoot, name));
      } catch (error) {
        if (error.code !== 'ENOENT') console.warn(`Could not save ${name}: ${error.message}`);
      }
    }
  }
  await rm(tempRoot, { force: true, recursive: true });
}
