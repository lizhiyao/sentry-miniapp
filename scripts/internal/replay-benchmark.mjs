import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT_DIR = fileURLToPath(new URL('../../', import.meta.url));
const DEFAULT_MAX_SEGMENT_BYTES = 128 * 1024;
const DEFAULT_NODE_COUNTS = [20, 80, 160, 200];
const DEFAULT_ITERATIONS = 5;

const SECRET_SENTINELS = [
  'SECRET_MASK_SENTINEL_9481',
  'SECRET_INPUT_SENTINEL_7320',
  'SECRET_BLOCK_SENTINEL_5194',
];

const USAGE = `用法：
  yarn replay:benchmark [--nodes 20,80,160,200] [--iterations 5] [--json]
  yarn replay:benchmark --acceptance-template

说明：
  在 Node 环境下对已构建的微信页面回放产物执行合成节点基准测试，统计布局投影、隐私遮蔽、
  rrweb 序列化耗时与 128 KiB 分段字节预算占比，并验证脱敏哨兵字符串不会进入录制数据。
  本工具仅测量 Node 合成路径，不能替代真机 SelectorQuery 耗时、PC rrweb 画面或自建后台验收。
`;

/**
 * @typedef {{
 *   nodes: number[];
 *   iterations: number;
 *   json: boolean;
 *   acceptanceTemplate: boolean;
 *   help: boolean;
 * }} BenchmarkArgs
 */

/**
 * @typedef {{
 *   nodeCount: number;
 *   iterations: number;
 *   fullCaptureMedianMs: number;
 *   fullCaptureP95Ms: number;
 *   diffCaptureMedianMs: number;
 *   diffCaptureP95Ms: number;
 *   fullSegmentBytes: number;
 *   diffSegmentBytes: number;
 *   budgetUtilizationPct: number;
 *   maxSegmentBytes: number;
 *   privacyLeaks: string[];
 * }} BenchmarkRow
 */

/**
 * Parse CLI arguments.
 *
 * @param {string[]} argv
 * @returns {BenchmarkArgs}
 */
export function parseBenchmarkArgs(argv) {
  /** @type {BenchmarkArgs} */
  const out = {
    nodes: [...DEFAULT_NODE_COUNTS],
    iterations: DEFAULT_ITERATIONS,
    json: false,
    acceptanceTemplate: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--nodes' && argv[i + 1]) {
      const parts = argv[++i].split(',');
      /** @type {number[]} */
      const parsed = [];
      for (const part of parts) {
        const trimmed = part.trim();
        if (!/^\d+$/.test(trimmed)) {
          throw new Error(`--nodes 包含非法整数 "${trimmed}"（允许 4..200 的逗号分隔整数）`);
        }
        const n = Number(trimmed);
        if (!Number.isSafeInteger(n) || n < 4 || n > 200) {
          throw new Error(`--nodes 数值 ${n} 超出范围（允许 4..200）`);
        }
        parsed.push(n);
      }
      out.nodes = parsed;
    } else if (arg === '--iterations' && argv[i + 1]) {
      const rawIter = argv[++i].trim();
      const parsed = /^\d+$/.test(rawIter) ? Number(rawIter) : Number.NaN;
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) {
        throw new Error('--iterations 必须为 1..100 的整数');
      }
      out.iterations = parsed;
    } else if (arg === '--json') {
      out.json = true;
    } else if (arg === '--acceptance-template') {
      out.acceptanceTemplate = true;
    } else if (arg === '--help' || arg === '-h') {
      out.help = true;
    }
  }

  return out;
}

/**
 * Build a synthetic SelectorQuery result tuple `[viewport, nodes]` with public, masked, input, and blocked nodes.
 *
 * @param {number} nodeCount
 * @param {number} frameTick
 * @returns {[Record<string, number>, Array<Record<string, unknown>>]}
 */
export function buildSyntheticQueryResult(nodeCount, frameTick) {
  const viewport = { width: 375, height: 700, scrollLeft: 0, scrollTop: frameTick * 12 };
  /** @type {Array<Record<string, unknown>>} */
  const nodes = [
    {
      left: 0,
      top: 0,
      width: 375,
      height: 1200,
      backgroundColor: '#ffffff',
      dataset: {
        sentryReplayRoot: true,
        sentryReplayType: 'view',
      },
    },
  ];

  const cols = 4;
  const colWidth = 86;
  const rowHeight = 12;

  for (let idx = 1; idx < nodeCount; idx += 1) {
    const cellIndex = idx - 1;
    const col = cellIndex % cols;
    const row = Math.floor(cellIndex / cols);
    const cellLeft = 8 + col * (colWidth + 6);
    const cellTop = 8 + row * (rowHeight + 1);
    const mod = idx % 4;
    if (mod === 1) {
      // Unmasked public UI label
      nodes.push({
        left: cellLeft,
        top: cellTop,
        width: colWidth,
        height: rowHeight,
        color: '#222222',
        fontSize: '12px',
        backgroundColor: '#f7f8fa',
        dataset: {
          sentryReplayType: 'text',
          sentryReplayUnmask: true,
          sentryReplayText: `条目#${idx} 帧${frameTick}`,
        },
      });
    } else if (mod === 2) {
      // Default masked text with secret sentinel
      nodes.push({
        left: cellLeft,
        top: cellTop,
        width: colWidth,
        height: rowHeight,
        color: '#333333',
        fontSize: '12px',
        dataset: {
          sentryReplayType: 'text',
          sentryReplayText: `隐私 ${SECRET_SENTINELS[0]} #${idx}-${frameTick}`,
        },
      });
    } else if (mod === 3) {
      // Private input element
      nodes.push({
        left: cellLeft,
        top: cellTop,
        width: colWidth,
        height: rowHeight,
        borderRadius: '4px',
        borderWidth: '1px',
        borderStyle: 'solid',
        borderColor: '#dcdcdc',
        dataset: {
          sentryReplayType: 'input',
          sentryReplayText: `${SECRET_SENTINELS[1]}-${idx}`,
        },
      });
    } else {
      // Blocked container
      nodes.push({
        left: cellLeft,
        top: cellTop,
        width: colWidth,
        height: rowHeight,
        backgroundColor: '#eeeeee',
        dataset: {
          sentryReplayType: 'view',
          sentryReplayBlock: true,
          sentryReplayText: `${SECRET_SENTINELS[2]}-${idx}`,
        },
      });
    }
  }

  return [viewport, nodes];
}

/**
 * Compute percentile from a sorted numeric array.
 *
 * @param {number[]} values
 * @param {number} ratio
 * @returns {number}
 */
function percentile(values, ratio) {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1));
  return Number(sorted[index].toFixed(3));
}

/**
 * Measure UTF-8 serialized replay recording bytes and check for secret sentinel leaks.
 *
 * @param {Array<unknown>} envelopes
 * @returns {{ bytes: number; leaks: string[] }}
 */
function inspectCapturedEnvelopes(envelopes) {
  let bytes = 0;
  /** @type {Set<string>} */
  const leaks = new Set();

  for (const envelope of envelopes) {
    if (!Array.isArray(envelope) || !Array.isArray(envelope[1])) continue;
    for (const item of envelope[1]) {
      if (!Array.isArray(item) || !item[0] || item[0].type !== 'replay_recording') continue;
      const payload = typeof item[1] === 'string' ? item[1] : JSON.stringify(item[1] ?? '');
      bytes += Buffer.byteLength(payload, 'utf8');
      for (const sentinel of SECRET_SENTINELS) {
        if (payload.includes(sentinel)) {
          leaks.add(sentinel);
        }
      }
    }
  }

  return { bytes, leaks: [...leaks] };
}

/**
 * Run the synthetic Node benchmark against a loaded SDK + Replay pair.
 *
 * @param {{
 *   sdk: { init: (options: Record<string, unknown>) => { dispose?: () => void } | undefined };
 *   replaySdk: {
 *     wechatPageReplayIntegration: (options?: Record<string, unknown>) => unknown;
 *     getWechatPageReplay: () => { capture: () => Promise<boolean>; flush: () => Promise<boolean> } | undefined;
 *   };
 *   nodes?: number[];
 *   iterations?: number;
 * }} params
 * @returns {Promise<{
 *   scope: 'node-synthetic-only';
 *   disclaimer: string;
 *   maxSegmentBytes: number;
 *   results: BenchmarkRow[];
 * }>}
 */
export async function runReplayBenchmark({
  sdk,
  replaySdk,
  nodes = DEFAULT_NODE_COUNTS,
  iterations = DEFAULT_ITERATIONS,
}) {
  const g = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (globalThis));
  const prevWx = g.wx;
  const prevGetCurrentPages = g.getCurrentPages;

  let currentResult = buildSyntheticQueryResult(nodes[0], 0);
  const page = { route: 'pages/replay-benchmark/index' };

  g.getCurrentPages = () => [page];
  g.wx = {
    request: () => ({ abort() {} }),
    onAppShow: () => {},
    onAppHide: () => {},
    offAppShow: () => {},
    offAppHide: () => {},
    createSelectorQuery: () => {
      const query = {
        in: () => query,
        selectViewport: () => ({ fields: () => query }),
        selectAll: () => ({ fields: () => query }),
        exec: (callback) => {
          callback(currentResult);
        },
      };
      return query;
    },
  };

  /** @type {BenchmarkRow[]} */
  const results = [];

  try {
    for (const nodeCount of nodes) {
      /** @type {number[]} */
      const fullTimes = [];
      /** @type {number[]} */
      const diffTimes = [];
      let fullSegmentBytes = 0;
      let diffSegmentBytes = 0;
      /** @type {Set<string>} */
      const allLeaks = new Set();

      for (let iter = 0; iter < iterations; iter += 1) {
        /** @type {Array<unknown>} */
        const capturedEnvelopes = [];
        const transport = () => ({
          send: async (envelope) => {
            capturedEnvelopes.push(envelope);
            return { statusCode: 200 };
          },
          flush: async () => true,
        });

        const client = sdk.init({
          dsn: 'https://public@o0.ingest.sentry.io/1',
          defaultIntegrations: false,
          enableOfflineCache: false,
          transport,
          integrations: [
            replaySdk.wechatPageReplayIntegration({
              sessionSampleRate: 1,
              intervalMs: 60_000,
              flushIntervalMs: 60_000,
              maxNodes: 200,
              maxSegmentBytes: DEFAULT_MAX_SEGMENT_BYTES,
            }),
          ],
        });

        const replay = replaySdk.getWechatPageReplay();
        if (!client || !replay) {
          throw new Error('无法初始化微信页面回放录制器（请检查宿主 mock 或构建产物）。');
        }

        try {
          // Frame 0: full snapshot
          currentResult = buildSyntheticQueryResult(nodeCount, iter * 2);
          const t0 = performance.now();
          await replay.capture();
          fullTimes.push(performance.now() - t0);
          await replay.flush();
          const fullInspect = inspectCapturedEnvelopes(capturedEnvelopes);
          fullSegmentBytes = fullInspect.bytes;
          for (const leak of fullInspect.leaks) allLeaks.add(leak);

          // Frame 1: incremental diff
          capturedEnvelopes.length = 0;
          currentResult = buildSyntheticQueryResult(nodeCount, iter * 2 + 1);
          const t1 = performance.now();
          await replay.capture();
          diffTimes.push(performance.now() - t1);
          await replay.flush();
          const diffInspect = inspectCapturedEnvelopes(capturedEnvelopes);
          diffSegmentBytes = diffInspect.bytes;
          for (const leak of diffInspect.leaks) allLeaks.add(leak);
        } finally {
          client.dispose?.();
        }
      }

      results.push({
        nodeCount,
        iterations,
        fullCaptureMedianMs: percentile(fullTimes, 0.5),
        fullCaptureP95Ms: percentile(fullTimes, 0.95),
        diffCaptureMedianMs: percentile(diffTimes, 0.5),
        diffCaptureP95Ms: percentile(diffTimes, 0.95),
        fullSegmentBytes,
        diffSegmentBytes,
        budgetUtilizationPct: Number(
          ((fullSegmentBytes / DEFAULT_MAX_SEGMENT_BYTES) * 100).toFixed(1),
        ),
        maxSegmentBytes: DEFAULT_MAX_SEGMENT_BYTES,
        privacyLeaks: [...allLeaks],
      });
    }
  } finally {
    if (prevWx === undefined) delete g.wx;
    else g.wx = prevWx;
    if (prevGetCurrentPages === undefined) delete g.getCurrentPages;
    else g.getCurrentPages = prevGetCurrentPages;
  }

  return {
    scope: 'node-synthetic-only',
    disclaimer:
      'Node synthetic benchmark for layout projection, masking, and serialization only; does not measure real WeChat SelectorQuery latency, PC rrweb rendering, or self-hosted Sentry backend acceptance.',
    maxSegmentBytes: DEFAULT_MAX_SEGMENT_BYTES,
    results,
  };
}

/**
 * Generate a pre-filled acceptance report template aligned with docs/wechat-page-replay-acceptance.md.
 *
 * @param {string} [rootDir]
 * @returns {string}
 */
export function buildAcceptanceTemplate(rootDir = ROOT_DIR) {
  let gitSha = 'unknown';
  try {
    gitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: rootDir, encoding: 'utf8' }).trim();
  } catch {
    // Non-git environment fallback
  }

  let pkgVersion = 'unknown';
  const pkgPath = resolve(rootDir, 'package.json');
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    if (typeof pkg.version === 'string') pkgVersion = pkg.version;
  }

  let replayBundleHash = 'not-built (run yarn build:release)';
  const replayDistPath = resolve(rootDir, 'dist/sentry-miniapp-replay.mjs');
  if (existsSync(replayDistPath)) {
    replayBundleHash = createHash('sha256').update(readFileSync(replayDistPath)).digest('hex');
  }

  return [
    `提交／包 SHA256：${gitSha} / sentry-miniapp@${pkgVersion} (replay.mjs sha256: ${replayBundleHash})`,
    '项目／组件库／框架：<填写项目名、组件库精确版本与 Taro / uni-app / 原生版本>',
    '实际设备／系统／微信／基础库：<填写真实 iOS / Android 型号、系统、微信与基础库版本；IDE 模拟设备不算真机>',
    '运行方式／存储来源／域名校验设置：<普通预览 / 体验版 / 真机调试；手机端存储；关闭不校验合法域名>',
    'Sentry SaaS 或部署版本／配置：<Sentry SaaS 或自建 Sentry 精确版本与 Replay 配置>',
    '操作步骤与故障来源：<真实操作步骤；受控故障注入需显式标明>',
    '采集／请求／播放／隐私／开销结果：<首帧、拖动、分段、脱敏正向对照与开销原始值>',
    '录制／错误 ID 与证据：<Replay ID、Error Event ID、播放器截图或脱敏导出摘要>',
    '失败项和未验证边界：<明确列出未验证项，例如自建 Replay 或未测平台，不用“全绿”概括>',
  ].join('\n');
}

/**
 * Dynamically load built SDK + Replay entrypoints from dist/.
 *
 * @param {string} [rootDir]
 */
async function loadBuiltBundles(rootDir = ROOT_DIR) {
  const sdkPath = resolve(rootDir, 'dist/sentry-miniapp.mjs');
  const replayPath = resolve(rootDir, 'dist/sentry-miniapp-replay.mjs');
  if (!existsSync(sdkPath) || !existsSync(replayPath)) {
    throw new Error(
      '未找到构建产物 dist/sentry-miniapp.mjs 或 dist/sentry-miniapp-replay.mjs，请先运行 yarn build:release。',
    );
  }
  const sdkUrl = pathToFileURL(sdkPath).href;
  const replayUrl = pathToFileURL(replayPath).href;
  const [sdk, replaySdk] = await Promise.all([import(sdkUrl), import(replayUrl)]);
  return { sdk, replaySdk };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = parseBenchmarkArgs(process.argv.slice(2));
    if (args.help) {
      console.log(USAGE);
      process.exit(0);
    }
    if (args.acceptanceTemplate) {
      console.log(buildAcceptanceTemplate(ROOT_DIR));
      process.exit(0);
    }

    const { sdk, replaySdk } = await loadBuiltBundles(ROOT_DIR);
    const report = await runReplayBenchmark({
      sdk,
      replaySdk,
      nodes: args.nodes,
      iterations: args.iterations,
    });

    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log('sentry-miniapp WeChat Page Replay — Node Synthetic Benchmark');
      console.log(
        `范围：${report.scope}（不替代真机 SelectorQuery、PC rrweb 画面或自建后台验收）\n`,
      );
      console.log(
        '| 节点数 | 全量中位(ms) | 全量P95(ms) | 增量中位(ms) | 增量P95(ms) | 全量字节(B) | 128KiB占比 | 脱敏哨兵泄露 |',
      );
      console.log('| ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
      for (const row of report.results) {
        console.log(
          `| ${row.nodeCount} | ${row.fullCaptureMedianMs} | ${row.fullCaptureP95Ms} | ${row.diffCaptureMedianMs} | ${row.diffCaptureP95Ms} | ${row.fullSegmentBytes} | ${row.budgetUtilizationPct}% | ${row.privacyLeaks.length === 0 ? '0 (pass)' : row.privacyLeaks.join(', ')} |`,
        );
      }
    }

    if (report.results.some((row) => row.privacyLeaks.length > 0)) {
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
