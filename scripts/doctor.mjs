#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SOURCEMAP_DOCTOR_PATH = fileURLToPath(new URL('./doctor-sourcemap.mjs', import.meta.url));

const USAGE = `用法 / Usage：
  npx --no-install sentry-miniapp-doctor [选项]

检查小程序 / 小游戏项目的 SDK 依赖、入口初始化位置、废弃 1.x 配置与构建设置；
传入 --dist 或 --wechat 时自动联动 sourcemap doctor。

选项 / Options：
  --cwd <dir>         项目根目录，默认当前目录
  --entry <file>      显式指定入口文件（如 app.js / src/app.ts / src/main.ts）
  --dist <dir>        联动 sourcemap doctor 检查构建产物目录
  --wechat <map>      联动 sourcemap doctor 检查微信线上外层 .map
  --build-maps <dir>  搭配 --wechat 使用的构建 .map 目录
  --release <value>   传给 sourcemap doctor 的 release
  --url-prefix <pfx>  传给 sourcemap doctor 的 url-prefix（默认 app:///）
  --strip <prefix>    传给 sourcemap doctor 的 strip 前缀，可重复
  --strict            有 warning 时也返回非 0
  --json              输出结构化 JSON（便于 CI 留档或附到 Issue）
  --verbose           打印更多样例
  -h, --help          显示帮助
`;

/**
 * @typedef {{
 *   cwd: string;
 *   entry?: string;
 *   dist?: string;
 *   wechat?: string;
 *   buildMaps?: string;
 *   release?: string;
 *   urlPrefix?: string;
 *   strip: string[];
 *   strict: boolean;
 *   json: boolean;
 *   verbose: boolean;
 *   help: boolean;
 * }} DoctorArgs
 */

/**
 * @typedef {{
 *   code: string;
 *   message: string;
 *   details: Record<string, unknown>;
 * }} DoctorItem
 */

/**
 * @typedef {{
 *   status: 'pass' | 'warn' | 'fail';
 *   options: Record<string, unknown>;
 *   summary: Record<string, unknown>;
 *   errors: DoctorItem[];
 *   warnings: DoctorItem[];
 *   notices: DoctorItem[];
 *   suggestions: string[];
 * }} DoctorReport
 */

/**
 * Parse CLI arguments for sentry-miniapp-doctor.
 *
 * @param {string[]} argv
 * @returns {DoctorArgs}
 */
export function parseArgs(argv) {
  /** @type {DoctorArgs} */
  const out = {
    cwd: process.cwd(),
    strip: [],
    strict: false,
    json: false,
    verbose: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--cwd' && argv[i + 1]) out.cwd = argv[++i];
    else if (arg === '--entry' && argv[i + 1]) out.entry = argv[++i];
    else if (arg === '--dist' && argv[i + 1]) out.dist = argv[++i];
    else if (arg === '--wechat' && argv[i + 1]) out.wechat = argv[++i];
    else if (arg === '--build-maps' && argv[i + 1]) out.buildMaps = argv[++i];
    else if (arg === '--release' && argv[i + 1]) out.release = argv[++i];
    else if (arg === '--url-prefix' && argv[i + 1]) out.urlPrefix = argv[++i];
    else if (arg === '--strip' && argv[i + 1]) out.strip.push(argv[++i]);
    else if (arg === '--strict') out.strict = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--verbose') out.verbose = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
  }

  return out;
}

/**
 * @param {DoctorReport} report
 * @param {'errors' | 'warnings' | 'notices'} kind
 * @param {string} code
 * @param {string} message
 * @param {Record<string, unknown>} [details]
 */
function pushItem(report, kind, code, message, details = {}) {
  report[kind].push({ code, message, details });
}

/**
 * @param {DoctorReport} report
 * @param {string} suggestion
 */
function addSuggestion(report, suggestion) {
  if (!report.suggestions.includes(suggestion)) {
    report.suggestions.push(suggestion);
  }
}

/**
 * Strip single-line and block comments while keeping string literals intact.
 *
 * @param {string} source
 * @returns {string}
 */
function stripJsComments(source) {
  let out = '';
  let i = 0;
  let quote = '';

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = '';
      }
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Check if a UMD bundle exists under common lib/ directories.
 *
 * @param {string} rootDir
 * @param {string} miniappDir
 * @returns {string | null}
 */
function findUmdBundle(rootDir, miniappDir) {
  const dirs = [join(miniappDir, 'lib'), join(rootDir, 'lib')];
  for (const dir of dirs) {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
    const files = readdirSync(dir);
    const hit = files.find((name) => /^sentry-miniapp(?:\.umd)?\.js$/i.test(name));
    if (hit) {
      return relative(rootDir, join(dir, hit));
    }
  }
  return null;
}

/**
 * Locate the project entry file automatically or from explicit --entry.
 *
 * @param {string} rootDir
 * @param {string} miniappDir
 * @param {'native' | 'minigame' | 'taro' | 'uniapp'} framework
 * @param {string | undefined} explicitEntry
 * @returns {{ path: string | null; missingExplicit: boolean }}
 */
function resolveEntryFile(rootDir, miniappDir, framework, explicitEntry) {
  if (explicitEntry) {
    const resolved = resolve(rootDir, explicitEntry);
    if (existsSync(resolved) && statSync(resolved).isFile()) {
      return { path: resolved, missingExplicit: false };
    }
    return { path: resolved, missingExplicit: true };
  }

  /** @type {string[]} */
  let candidates;
  if (framework === 'taro') {
    candidates = ['src/app.ts', 'src/app.tsx', 'src/app.js', 'src/app.jsx'];
  } else if (framework === 'uniapp') {
    candidates = ['src/main.ts', 'src/main.js', 'main.ts', 'main.js'];
  } else if (framework === 'minigame') {
    candidates = ['game.ts', 'game.js'];
  } else {
    candidates = ['app.ts', 'app.js', 'game.ts', 'game.js'];
  }

  const bases = miniappDir === rootDir ? [rootDir] : [miniappDir, rootDir];
  for (const base of bases) {
    for (const candidate of candidates) {
      const fullPath = join(base, candidate);
      if (existsSync(fullPath) && statSync(fullPath).isFile()) {
        return { path: fullPath, missingExplicit: false };
      }
    }
  }

  return { path: null, missingExplicit: false };
}

/**
 * Resolve a 1-hop relative sentry helper module imported from an entry file (e.g. `./utils/sentry`).
 *
 * @param {string} entryPath
 * @param {string} code
 * @returns {{ path: string; index: number; isRequire: boolean } | null}
 */
function findImportedSentryModule(entryPath, code) {
  const patterns = [
    { regex: /(?:import|from)\s+(['"])(\.[^'"\n]{1,200})\1/g, isRequire: false },
    { regex: /\brequire\s*\(\s*(['"])(\.[^'"\n]{1,200})\1\s*\)/g, isRequire: true },
  ];
  const exts = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '/index.ts', '/index.js'];
  const baseDir = dirname(entryPath);

  for (const { regex, isRequire } of patterns) {
    for (const match of code.matchAll(regex)) {
      const specifier = match[2];
      if (!/sentry/i.test(specifier)) continue;
      for (const ext of exts) {
        const candidate = resolve(baseDir, `${specifier}${ext}`);
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          return { path: candidate, index: match.index ?? 0, isRequire };
        }
      }
    }
  }

  return null;
}

/**
 * Inspect entry source code for Sentry.init placement, placeholder DSN, release, and removed 1.x options.
 *
 * @param {DoctorReport} report
 * @param {string} rootDir
 * @param {string} entryPath
 * @param {'native' | 'minigame' | 'taro' | 'uniapp'} framework
 */
function inspectEntryFile(report, rootDir, entryPath, framework) {
  const relEntry = relative(rootDir, entryPath);
  const raw = readFileSync(entryPath, 'utf8');
  const entryCode = stripJsComments(raw);

  const directHasSentryImport = /sentry-miniapp/.test(entryCode);
  let initMatch = /\b(?:Sentry\s*\.\s*init|init)\s*\(/.exec(entryCode);
  let inspectedFile = relEntry;
  let inspectedCode = entryCode;
  /** @type {{ path: string; index: number; isRequire: boolean } | null} */
  let delegatedModule = null;

  if (!initMatch) {
    delegatedModule = findImportedSentryModule(entryPath, entryCode);
    if (delegatedModule) {
      inspectedFile = relative(rootDir, delegatedModule.path);
      inspectedCode = stripJsComments(readFileSync(delegatedModule.path, 'utf8'));
      initMatch = /\b(?:Sentry\s*\.\s*init|init)\s*\(/.exec(inspectedCode);
    }
  }

  const hasSentryImport = directHasSentryImport || /sentry-miniapp/.test(inspectedCode);

  report.summary.entry = {
    file: relEntry,
    ...(delegatedModule ? { initModule: inspectedFile } : {}),
    hasSentryImport,
    hasInitCall: Boolean(initMatch),
  };

  if (!hasSentryImport && !initMatch) {
    pushItem(
      report,
      'warnings',
      'init_not_found_in_entry',
      `未在入口文件 ${relEntry} 中检测到 sentry-miniapp 导入或 init() 调用（如已抽离到独立初始化模块，请确保它在入口顶部、App() 之前执行）。`,
      { entry: relEntry },
    );
    return;
  }

  if (!initMatch) {
    pushItem(
      report,
      'notices',
      'init_delegated_outside_entry',
      `入口文件 ${relEntry} 导入了 sentry-miniapp，但未直接调用 init()；请确认初始化逻辑在 App() 之前同步执行。`,
      { entry: relEntry },
    );
    return;
  }

  const placementIndex = delegatedModule
    ? delegatedModule.isRequire
      ? delegatedModule.index
      : -1
    : initMatch.index;
  if (placementIndex >= 0) {
    const appBootstrapPattern =
      framework === 'uniapp' ? /\b(?:createSSRApp|createApp)\s*\(/ : /\bApp\s*\(/;
    const appMatch = appBootstrapPattern.exec(entryCode);
    if (appMatch && appMatch.index < placementIndex) {
      pushItem(
        report,
        'warnings',
        'late_init_placement',
        `入口文件 ${relEntry} 中的 Sentry 初始化位于 ${appMatch[0].replace(/\s*\($/, '()')} 之后；建议移至文件顶部、应用注册之前，以免漏掉启动期异常和首轮生命周期面包屑。`,
        { entry: relEntry },
      );
    }
  }

  const dsnMatch = /\bdsn\s*:\s*(['"`])([^'"`\n]*)\1/.exec(inspectedCode);
  const dsnLiteral = dsnMatch ? dsnMatch[2].trim() : null;
  if (
    dsnLiteral !== null &&
    (dsnLiteral === '' ||
      /^YOUR_DSN$/i.test(dsnLiteral) ||
      /examplePublicKey/i.test(dsnLiteral) ||
      /example\.(?:com|org|invalid)/i.test(dsnLiteral))
  ) {
    pushItem(
      report,
      'errors',
      'placeholder_dsn',
      `文件 ${inspectedFile} 中的 dsn 仍为空或占位符，无法上报到真实的 Sentry 项目。`,
      { entry: inspectedFile },
    );
  }

  if (!/\brelease\s*[:,\n}]/.test(inspectedCode)) {
    pushItem(
      report,
      'warnings',
      'missing_release_option',
      `文件 ${inspectedFile} 中未检测到 release 配置；按 release 上传 Source Map 时，SDK init({ release }) 必须与上传命令完全一致。`,
      { entry: inspectedFile },
    );
  }

  if (/\bsendDefaultPii\s*:/.test(inspectedCode)) {
    pushItem(
      report,
      'errors',
      'deprecated_send_default_pii',
      `文件 ${inspectedFile} 使用了 2.0 已移除的 sendDefaultPii 配置（运行时会报错）；请迁移至 dataCollection（如 dataCollection: { userInfo: false }）。`,
      { entry: inspectedFile },
    );
    addSuggestion(report, '参考 2.0 迁移指南移除 sendDefaultPii 并改用 dataCollection 配置。');
  }

  if (/\benableLogs\s*:/.test(inspectedCode)) {
    pushItem(
      report,
      'errors',
      'deprecated_enable_logs',
      `文件 ${inspectedFile} 使用了 2.0 已移除的 enableLogs 配置（运行时会报错）；2.0 中显式调用 Sentry.logger.* 即采集，过滤请使用 beforeSendLog。`,
      { entry: inspectedFile },
    );
  }

  if (/\bbeforeSendTransaction\s*:|\btraceLifecycle\s*:\s*['"`]static['"`]/.test(inspectedCode)) {
    pushItem(
      report,
      'errors',
      'deprecated_static_tracing',
      `文件 ${inspectedFile} 使用了 2.0 已移除的 static transaction 配置（beforeSendTransaction / traceLifecycle: 'static'）；请改用 beforeSendSpan 与 ignoreSpans。`,
      { entry: inspectedFile },
    );
  }

  if (/\bnew\s+(?:Sentry\s*\.\s*)?Integrations\s*\./.test(inspectedCode)) {
    pushItem(
      report,
      'warnings',
      'deprecated_class_integration',
      `文件 ${inspectedFile} 中检测到 1.x 的类构造集成写法（new Integrations.*）；2.0 请改用具名 factory（如 Sentry.globalHandlersIntegration()）。`,
      { entry: inspectedFile },
    );
  }
}

/**
 * Run sourcemap doctor as a subprocess and merge its structured report.
 *
 * @param {DoctorReport} report
 * @param {DoctorArgs} args
 * @param {typeof execFileSync} execute
 */
function delegateSourcemapDoctor(report, args, execute) {
  /** @type {string[]} */
  const smArgs = [SOURCEMAP_DOCTOR_PATH, '--json'];
  if (args.dist) smArgs.push('--dist', resolve(args.cwd, args.dist));
  if (args.wechat) smArgs.push('--wechat', resolve(args.cwd, args.wechat));
  if (args.buildMaps) smArgs.push('--build-maps', resolve(args.cwd, args.buildMaps));
  if (args.release) smArgs.push('--release', args.release);
  if (args.urlPrefix) smArgs.push('--url-prefix', args.urlPrefix);
  for (const s of args.strip) smArgs.push('--strip', s);
  if (args.strict) smArgs.push('--strict');
  if (args.verbose) smArgs.push('--verbose');

  let stdout;
  try {
    stdout = execute(process.execPath, smArgs, { encoding: 'utf8' });
  } catch (error) {
    const err = /** @type {{ stdout?: string | Buffer; message?: string }} */ (error);
    if (err.stdout) {
      stdout = String(err.stdout);
    } else {
      pushItem(
        report,
        'errors',
        'sourcemap_doctor_failed',
        `执行 sourcemap doctor 失败：${err.message ?? String(error)}`,
      );
      return;
    }
  }

  let smReport;
  try {
    smReport = JSON.parse(stdout);
  } catch {
    pushItem(
      report,
      'errors',
      'sourcemap_doctor_invalid_output',
      'sourcemap doctor 返回了非 JSON 输出。',
    );
    return;
  }

  report.summary.sourcemap = {
    status: smReport.status,
    ...(smReport.summary ?? {}),
  };

  for (const kind of /** @type {const} */ (['errors', 'warnings', 'notices'])) {
    const list = Array.isArray(smReport[kind]) ? smReport[kind] : [];
    for (const item of list) {
      pushItem(report, kind, `sourcemap:${item.code}`, item.message, item.details ?? {});
    }
  }
  if (Array.isArray(smReport.suggestions)) {
    for (const suggestion of smReport.suggestions) {
      addSuggestion(report, String(suggestion));
    }
  }
}

/**
 * Diagnose a mini program / mini game project's sentry-miniapp setup.
 *
 * @param {Partial<DoctorArgs>} [inputArgs]
 * @param {{ execute?: typeof execFileSync }} [deps]
 * @returns {DoctorReport}
 */
export function diagnoseProject(inputArgs = {}, deps = {}) {
  const execute = deps.execute ?? execFileSync;
  /** @type {DoctorArgs} */
  const args = {
    cwd: inputArgs.cwd ?? process.cwd(),
    entry: inputArgs.entry,
    dist: inputArgs.dist,
    wechat: inputArgs.wechat,
    buildMaps: inputArgs.buildMaps,
    release: inputArgs.release,
    urlPrefix: inputArgs.urlPrefix,
    strip: inputArgs.strip ?? [],
    strict: inputArgs.strict === true,
    json: inputArgs.json === true,
    verbose: inputArgs.verbose === true,
    help: inputArgs.help === true,
  };

  const rootDir = resolve(args.cwd);
  /** @type {DoctorReport} */
  const report = {
    status: 'pass',
    options: {
      cwd: rootDir,
      entry: args.entry ?? null,
      dist: args.dist ? resolve(rootDir, args.dist) : null,
      wechat: args.wechat ? resolve(rootDir, args.wechat) : null,
      strict: args.strict,
    },
    summary: {},
    errors: [],
    warnings: [],
    notices: [],
    suggestions: [],
  };

  if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) {
    pushItem(report, 'errors', 'cwd_not_found', `项目目录不存在：${rootDir}`, { cwd: rootDir });
    report.status = 'fail';
    return report;
  }

  // 1. Inspect project.config.json (if present)
  let miniappDir = rootDir;
  /** @type {Record<string, unknown> | null} */
  let projectConfig = null;
  const projectConfigPath = join(rootDir, 'project.config.json');
  if (existsSync(projectConfigPath) && statSync(projectConfigPath).isFile()) {
    try {
      projectConfig = JSON.parse(readFileSync(projectConfigPath, 'utf8'));
      if (projectConfig && typeof projectConfig.miniprogramRoot === 'string') {
        const candidateRoot = resolve(rootDir, projectConfig.miniprogramRoot);
        if (existsSync(candidateRoot) && statSync(candidateRoot).isDirectory()) {
          miniappDir = candidateRoot;
        }
      }
    } catch (error) {
      pushItem(report, 'errors', 'invalid_project_config', 'project.config.json 不是合法 JSON。', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // 2. Inspect package.json and detect framework & SDK
  /** @type {'native' | 'minigame' | 'taro' | 'uniapp'} */
  let framework =
    existsSync(join(miniappDir, 'game.json')) && !existsSync(join(miniappDir, 'app.json'))
      ? 'minigame'
      : 'native';
  /** @type {string | null} */
  let sdkVersion = null;
  let sdkInDevDepsOnly = false;

  const pkgPath = join(rootDir, 'package.json');
  if (existsSync(pkgPath) && statSync(pkgPath).isFile()) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      const depsMap = /** @type {Record<string, string>} */ (pkg.dependencies ?? {});
      const devDepsMap = /** @type {Record<string, string>} */ (pkg.devDependencies ?? {});
      const allDeps = { ...devDepsMap, ...depsMap };

      if (allDeps['@tarojs/taro']) {
        framework = 'taro';
      } else if (allDeps['@dcloudio/uni-app'] || allDeps['@dcloudio/vite-plugin-uni']) {
        framework = 'uniapp';
      }

      if (typeof depsMap['sentry-miniapp'] === 'string') {
        sdkVersion = depsMap['sentry-miniapp'];
      } else if (typeof devDepsMap['sentry-miniapp'] === 'string') {
        sdkVersion = devDepsMap['sentry-miniapp'];
        sdkInDevDepsOnly = true;
      }
    } catch (error) {
      pushItem(report, 'errors', 'invalid_package_json', 'package.json 不是合法 JSON。', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const umdBundle = sdkVersion ? null : findUmdBundle(rootDir, miniappDir);
  report.summary.project = {
    root: rootDir,
    framework,
    sdkDependency: sdkVersion,
    umdBundle,
    hasProjectConfig: Boolean(projectConfig),
  };

  if (!sdkVersion && !umdBundle) {
    pushItem(
      report,
      'warnings',
      'sdk_not_found',
      '未在 package.json 依赖或 lib/ 目录中检测到 sentry-miniapp。',
    );
    addSuggestion(
      report,
      '运行 npm install sentry-miniapp --save 安装 SDK，或将发布版 sentry-miniapp.umd.js 放入 lib/ 目录。',
    );
  } else if (umdBundle) {
    pushItem(
      report,
      'notices',
      'sdk_umd_bundle',
      `检测到本地 UMD 包 ${umdBundle}；升级版本时请从 GitHub Releases 同步替换该文件。`,
      { umdBundle },
    );
  } else if (sdkVersion) {
    if (/^[\^~]?1\./.test(sdkVersion.trim())) {
      pushItem(
        report,
        'warnings',
        'sdk_v1_detected',
        `当前声明的 sentry-miniapp 版本为 ${sdkVersion}（1.x）；当前官网文档面向 2.x，请参考 v1.20.4 归档文档或按迁移指南升级到 2.x。`,
        { sdkVersion },
      );
    }
    if (sdkInDevDepsOnly && (framework === 'native' || framework === 'minigame')) {
      pushItem(
        report,
        'warnings',
        'sdk_in_dev_dependencies',
        '原生小程序 / 小游戏项目中 sentry-miniapp 位于 devDependencies；微信开发者工具「构建 npm」默认只打包 dependencies，请移至 dependencies。',
        { sdkVersion },
      );
    }
  }

  // 3. Check project.config.json settings for framework/native pitfalls
  if (projectConfig) {
    const setting = /** @type {Record<string, unknown>} */ (
      projectConfig.setting && typeof projectConfig.setting === 'object'
        ? projectConfig.setting
        : {}
    );
    if (
      (framework === 'taro' || framework === 'uniapp') &&
      (setting.es6 === true || setting.minified === true)
    ) {
      pushItem(
        report,
        'warnings',
        'wechat_double_transform',
        `检测到 ${framework} 项目的 project.config.json 开启了 setting.es6 或 setting.minified；微信开发者工具二次编译/压缩会导致 Source Map 错位，建议设为 false。`,
        { es6: setting.es6 ?? null, minified: setting.minified ?? null },
      );
    }

    if (
      sdkVersion &&
      !sdkInDevDepsOnly &&
      (framework === 'native' || framework === 'minigame') &&
      setting.packNpmManually !== true &&
      !existsSync(join(miniappDir, 'miniprogram_npm', 'sentry-miniapp'))
    ) {
      pushItem(
        report,
        'notices',
        'wechat_build_npm_missing',
        '未检测到 miniprogram_npm/sentry-miniapp；原生微信项目安装或更新依赖后，请在微信开发者工具执行「工具 → 构建 npm」。',
      );
    }
  }

  // 4. Inspect entry file for Sentry.init placement and options
  const resolvedEntry = resolveEntryFile(rootDir, miniappDir, framework, args.entry);
  if (resolvedEntry.missingExplicit) {
    pushItem(report, 'errors', 'entry_not_found', `指定的入口文件不存在：${args.entry}`, {
      entry: args.entry,
    });
  } else if (resolvedEntry.path) {
    inspectEntryFile(report, rootDir, resolvedEntry.path, framework);
  } else {
    pushItem(
      report,
      'notices',
      'entry_not_detected',
      '未自动发现常见入口文件（app.js / app.ts / src/app.ts / src/main.ts / game.js）；可通过 --entry <file> 显式指定以检查 Sentry.init() 写法。',
    );
  }

  // 5. Optional Source Map doctor delegation
  if (args.dist || args.wechat) {
    delegateSourcemapDoctor(report, args, execute);
  }

  report.status = report.errors.length > 0 ? 'fail' : report.warnings.length > 0 ? 'warn' : 'pass';
  return report;
}

/**
 * @param {string} title
 * @param {DoctorItem[]} items
 * @param {string} prefix
 */
function printItems(title, items, prefix) {
  if (items.length === 0) return;
  console.log(`\n${title}：`);
  for (const item of items) {
    console.log(`${prefix} [${item.code}] ${item.message}`);
  }
}

/**
 * @param {DoctorReport} report
 */
function printReport(report) {
  console.log('sentry-miniapp doctor');
  console.log(`状态：${report.status}`);

  const project = /** @type {Record<string, unknown> | undefined} */ (report.summary.project);
  if (project) {
    console.log(
      `\n项目：${project.root}\n· 识别类型：${project.framework}\n· SDK 依赖：${project.sdkDependency ?? project.umdBundle ?? '未检测到'}`,
    );
  }

  const entry = /** @type {Record<string, unknown> | undefined} */ (report.summary.entry);
  if (entry) {
    const via = entry.initModule ? ` → ${entry.initModule}` : '';
    console.log(
      `· 入口文件：${entry.file}${via}（init 调用：${entry.hasInitCall ? '已检测到' : '未检测到'}）`,
    );
  }

  printItems('错误', report.errors, '✗');
  printItems('警告', report.warnings, '⚠');
  printItems('提示', report.notices, '·');

  if (report.suggestions.length > 0) {
    console.log('\n建议：');
    for (const suggestion of report.suggestions) {
      console.log(`- ${suggestion}`);
    }
  }
}

/**
 * Check whether this script is being executed directly or through an npm `.bin` symlink.
 *
 * @returns {boolean}
 */
function isExecutedAsCli() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
  }
}

if (isExecutedAsCli()) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    process.exit(0);
  }
  const report = diagnoseProject(args);
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printReport(report);
  }
  process.exitCode =
    report.errors.length > 0 || (args.strict && report.warnings.length > 0) ? 1 : 0;
}
