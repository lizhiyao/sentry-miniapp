import { describe, expect, it } from 'vitest';
import * as sdk from '../../src/index';
import * as replaySdk from '../../src/replay/index';
import { resetPlatformCache } from '../../src/crossPlatform';

const benchmarkModule = '../../scripts/internal/replay-benchmark.mjs';
const {
  buildAcceptanceTemplate,
  buildSyntheticQueryResult,
  parseBenchmarkArgs,
  runReplayBenchmark,
} = await import(benchmarkModule);

describe('replay synthetic benchmark and acceptance helper', () => {
  it('parses benchmark CLI flags and rejects out-of-range inputs', () => {
    expect(parseBenchmarkArgs(['--nodes', '16,64', '--iterations', '3', '--json'])).toEqual({
      nodes: [16, 64],
      iterations: 3,
      json: true,
      acceptanceTemplate: false,
      help: false,
    });
    expect(() => parseBenchmarkArgs(['--nodes', '999'])).toThrow('--nodes');
    expect(() => parseBenchmarkArgs(['--nodes', '20,999'])).toThrow('--nodes');
    expect(() => parseBenchmarkArgs(['--nodes', '20,abc'])).toThrow('--nodes');
    expect(() => parseBenchmarkArgs(['--iterations', '0'])).toThrow('--iterations');
    expect(() => parseBenchmarkArgs(['--iterations', '3abc'])).toThrow('--iterations');
  });

  it('runs synthetic capture + flush benchmarks with zero secret sentinel leaks', async () => {
    resetPlatformCache();
    const [viewport, nodes] = buildSyntheticQueryResult(20, 0);
    expect(viewport).toMatchObject({ width: 375, height: 700 });
    expect(nodes).toHaveLength(20);

    const report = await runReplayBenchmark({
      sdk,
      replaySdk,
      nodes: [16, 48],
      iterations: 2,
    });

    expect(report.scope).toBe('node-synthetic-only');
    expect(report.results).toHaveLength(2);
    expect(report.results[1].fullSegmentBytes).toBeGreaterThan(report.results[0].fullSegmentBytes);
    for (const row of report.results) {
      expect(row.fullSegmentBytes).toBeGreaterThan(0);
      expect(row.fullSegmentBytes).toBeLessThan(row.maxSegmentBytes);
      expect(row.diffSegmentBytes).toBeGreaterThan(0);
      expect(row.privacyLeaks).toEqual([]);
    }
    resetPlatformCache();
  });

  it('builds a pre-filled acceptance template matching the acceptance checklist format', () => {
    const template = buildAcceptanceTemplate();
    expect(template).toContain('提交／包 SHA256：');
    expect(template).toContain('实际设备／系统／微信／基础库：');
    expect(template).toContain('失败项和未验证边界：');
  });
});
