import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const exec = promisify(execFile);
const doctorScript = resolve('scripts/doctor.mjs');
const doctorModule = '../scripts/doctor.mjs';
const { diagnoseProject, parseArgs } = await import(doctorModule);

describe('sentry-miniapp-doctor CLI', () => {
  it('parses CLI options cleanly', () => {
    const parsed = parseArgs([
      '--cwd',
      './app',
      '--entry',
      'src/app.ts',
      '--dist',
      'dist',
      '--release',
      'demo@1.0.0',
      '--strip',
      'a/',
      '--strip',
      'b/',
      '--strict',
      '--json',
    ]);
    expect(parsed).toMatchObject({
      cwd: './app',
      entry: 'src/app.ts',
      dist: 'dist',
      release: 'demo@1.0.0',
      strip: ['a/', 'b/'],
      strict: true,
      json: true,
    });
  });

  it('passes cleanly on a properly configured native WeChat project', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'doctor-native-ok-'));
    try {
      await mkdir(join(dir, 'miniprogram_npm/sentry-miniapp'), { recursive: true });
      await writeFile(
        join(dir, 'package.json'),
        JSON.stringify({ dependencies: { 'sentry-miniapp': '2.3.2' } }),
      );
      await writeFile(join(dir, 'project.config.json'), JSON.stringify({ setting: {} }));
      await writeFile(
        join(dir, 'app.js'),
        [
          "const Sentry = require('sentry-miniapp');",
          'Sentry.init({',
          "  dsn: 'https://abc123@o123.ingest.sentry.io/456',",
          "  release: 'my-app@1.0.0',",
          '});',
          'App({ onLaunch() {} });',
        ].join('\n'),
      );

      const report = diagnoseProject({ cwd: dir });
      expect(report.status).toBe('pass');
      expect(report.summary.project).toMatchObject({
        framework: 'native',
        sdkDependency: '2.3.2',
      });
      expect(report.errors).toEqual([]);
      expect(report.warnings).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('follows a 1-hop local sentry helper imported from the entry file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'doctor-taro-helper-'));
    try {
      await mkdir(join(dir, 'src/utils'), { recursive: true });
      await writeFile(
        join(dir, 'package.json'),
        JSON.stringify({
          dependencies: { '@tarojs/taro': '4.1.0', 'sentry-miniapp': '2.3.2' },
        }),
      );
      await writeFile(
        join(dir, 'src/app.tsx'),
        "import Sentry from './utils/sentry';\nexport default function App() { return Sentry; }\n",
      );
      await writeFile(
        join(dir, 'src/utils/sentry.ts'),
        [
          "import * as Sentry from 'sentry-miniapp';",
          "Sentry.init({ dsn: 'https://abc@o1.ingest.sentry.io/1', release: 'taro@1.0.0' });",
          'export default Sentry;',
        ].join('\n'),
      );

      const report = diagnoseProject({ cwd: dir });
      expect(report.status).toBe('pass');
      expect(report.summary.entry).toMatchObject({
        file: 'src/app.tsx',
        initModule: 'src/utils/sentry.ts',
        hasInitCall: true,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    {
      name: 'late init after App() + placeholder DSN + missing release',
      framework: 'native',
      pkg: { dependencies: { 'sentry-miniapp': '^2.3.2' } },
      projectConfig: {},
      entryFile: 'app.js',
      entryCode: [
        "const Sentry = require('sentry-miniapp');",
        'App({',
        '  onLaunch() {',
        "    Sentry.init({ dsn: 'YOUR_DSN' });",
        '  },',
        '});',
      ].join('\n'),
      expectedErrors: ['placeholder_dsn'],
      expectedWarnings: ['late_init_placement', 'missing_release_option'],
    },
    {
      name: 'removed 1.x options and class integrations',
      framework: 'native',
      pkg: { dependencies: { 'sentry-miniapp': '^1.20.4' } },
      projectConfig: {},
      entryFile: 'app.js',
      entryCode: [
        "const Sentry = require('sentry-miniapp');",
        'Sentry.init({',
        "  dsn: 'https://abc@o1.ingest.sentry.io/1',",
        "  release: 'legacy@1.0.0',",
        '  sendDefaultPii: false,',
        '  enableLogs: true,',
        "  traceLifecycle: 'static',",
        '  integrations: [new Sentry.Integrations.GlobalHandlers()],',
        '});',
        'App({});',
      ].join('\n'),
      expectedErrors: [
        'deprecated_send_default_pii',
        'deprecated_enable_logs',
        'deprecated_static_tracing',
      ],
      expectedWarnings: ['sdk_v1_detected', 'deprecated_class_integration'],
    },
    {
      name: 'Taro double transform in project.config.json',
      framework: 'taro',
      pkg: {
        dependencies: {
          '@tarojs/taro': '4.1.0',
          'sentry-miniapp': '2.3.2',
        },
      },
      projectConfig: { setting: { es6: true, minified: true } },
      entryFile: 'src/app.ts',
      entryCode: [
        "import * as Sentry from 'sentry-miniapp';",
        'Sentry.init({',
        "  dsn: 'https://abc@o1.ingest.sentry.io/1',",
        "  release: 'taro-app@1.0.0',",
        '});',
      ].join('\n'),
      expectedErrors: [],
      expectedWarnings: ['wechat_double_transform'],
    },
    {
      name: 'native SDK installed in devDependencies',
      framework: 'native',
      pkg: { devDependencies: { 'sentry-miniapp': '2.3.2' } },
      projectConfig: {},
      entryFile: 'app.js',
      entryCode: [
        "const Sentry = require('sentry-miniapp');",
        "Sentry.init({ dsn: 'https://abc@o1.ingest.sentry.io/1', release: 'x@1.0.0' });",
        'App({});',
      ].join('\n'),
      expectedErrors: [],
      expectedWarnings: ['sdk_in_dev_dependencies'],
    },
  ])(
    'flags $name',
    async ({
      framework,
      pkg,
      projectConfig,
      entryFile,
      entryCode,
      expectedErrors,
      expectedWarnings,
    }) => {
      const dir = await mkdtemp(join(tmpdir(), 'doctor-case-'));
      try {
        await mkdir(join(dir, 'src'), { recursive: true });
        await writeFile(join(dir, 'package.json'), JSON.stringify(pkg));
        await writeFile(join(dir, 'project.config.json'), JSON.stringify(projectConfig));
        await writeFile(join(dir, entryFile), entryCode);

        const report = diagnoseProject({ cwd: dir });
        expect(report.summary.project.framework).toBe(framework);
        expect(report.errors.map((e: { code: string }) => e.code)).toEqual(
          expect.arrayContaining(expectedErrors),
        );
        expect(report.warnings.map((w: { code: string }) => w.code)).toEqual(
          expect.arrayContaining(expectedWarnings),
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it('delegates to sourcemap doctor when --dist is provided and supports CLI --json/--strict', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'doctor-dist-'));
    try {
      await mkdir(join(dir, 'dist'), { recursive: true });
      await mkdir(join(dir, 'miniprogram_npm/sentry-miniapp'), { recursive: true });
      await writeFile(
        join(dir, 'package.json'),
        JSON.stringify({ dependencies: { 'sentry-miniapp': '2.3.2' } }),
      );
      await writeFile(join(dir, 'project.config.json'), JSON.stringify({ setting: {} }));
      await writeFile(
        join(dir, 'app.js'),
        [
          "const Sentry = require('sentry-miniapp');",
          "Sentry.init({ dsn: 'https://abc@o1.ingest.sentry.io/1', release: 'demo@1.0.0' });",
          'App({});',
        ].join('\n'),
      );
      await writeFile(join(dir, 'dist/app.js'), 'console.log(1);\n');
      await writeFile(
        join(dir, 'dist/app.js.map'),
        JSON.stringify({
          version: 3,
          file: 'app.js',
          sources: ['src/app.ts'],
          sourcesContent: ['console.log(1);\n'],
          mappings: 'AAAA',
        }),
      );

      const { stdout } = await exec(process.execPath, [
        doctorScript,
        '--cwd',
        dir,
        '--dist',
        'dist',
        '--release',
        'demo@1.0.0',
        '--strict',
        '--json',
      ]);
      const parsed = JSON.parse(stdout);
      expect(parsed.status).toBe('pass');
      expect(parsed.summary.sourcemap).toMatchObject({
        status: 'pass',
        dist: { jsFiles: 1, mapFiles: 1 },
      });

      // Also verify invocation through an npm-style node_modules/.bin symlink
      const binDir = join(dir, 'node_modules/.bin');
      await mkdir(binDir, { recursive: true });
      const binLink = join(binDir, 'sentry-miniapp-doctor');
      await symlink(doctorScript, binLink);
      const { stdout: symlinkStdout } = await exec(process.execPath, [
        binLink,
        '--cwd',
        dir,
        '--dist',
        'dist',
        '--release',
        'demo@1.0.0',
        '--strict',
        '--json',
      ]);
      expect(JSON.parse(symlinkStdout).status).toBe('pass');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
