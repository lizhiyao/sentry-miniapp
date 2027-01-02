import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const docsLinksModule = '../scripts/internal/check-docs-links.mjs';
const { checkDocsLinks, extractAnchors, slugifyHeading } = await import(docsLinksModule);

describe('documentation link and anchor checker', () => {
  it.each([
    { heading: '1. 安装', mode: 'vitepress', expected: '_1-安装' },
    {
      heading: '2.0 的 client 关闭与切换契约',
      mode: 'vitepress',
      expected: '_2-0-的-client-关闭与切换契约',
    },
    {
      heading: '先在本地验证（不上传 Sentry）',
      mode: 'vitepress',
      expected: '先在本地验证-不上传-sentry',
    },
    { heading: '0. 环境要求', mode: 'github', expected: '0-环境要求' },
    {
      heading: '发布流程 (Maintainers Only)',
      mode: 'github',
      expected: '发布流程-maintainers-only',
    },
    {
      heading: '7. Core 的受控接缝与演进条件',
      mode: 'github',
      expected: '7-core-的受控接缝与演进条件',
    },
  ])('slugifies "$heading" in $mode mode as "$expected"', ({ heading, mode, expected }) => {
    expect(slugifyHeading(heading, mode)).toBe(expected);
  });

  it('extracts heading slugs, duplicate suffixes, explicit {#id}, and HTML anchors while ignoring fenced code', () => {
    const markdown = [
      '---',
      'title: Demo',
      '---',
      '',
      '## 1. Setup',
      '',
      '## 1. Setup',
      '',
      '## Custom Title {#custom-anchor}',
      '',
      '<span id="legacy-anchor"></span>',
      '',
      '```markdown',
      '## Heading Inside Code Fence',
      '<span id="ignored-anchor"></span>',
      '```',
    ].join('\n');

    const vitepressAnchors = extractAnchors(markdown, 'vitepress');
    expect(vitepressAnchors.has('_1-setup')).toBe(true);
    expect(vitepressAnchors.has('_1-setup-1')).toBe(true);
    expect(vitepressAnchors.has('custom-anchor')).toBe(true);
    expect(vitepressAnchors.has('legacy-anchor')).toBe(true);
    expect(vitepressAnchors.has('heading-inside-code-fence')).toBe(false);
    expect(vitepressAnchors.has('ignored-anchor')).toBe(false);

    const githubAnchors = extractAnchors(markdown, 'github');
    expect(githubAnchors.has('1-setup')).toBe(true);
    expect(githubAnchors.has('1-setup-1')).toBe(true);
    expect(githubAnchors.has('legacy-anchor')).toBe(true);
  });

  it('validates relative, VitePress site, hosted docs, and self-repo GitHub links and reports broken targets', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'docs-links-test-'));
    try {
      await mkdir(join(dir, 'website/guide'), { recursive: true });
      await mkdir(join(dir, 'docs'), { recursive: true });
      await mkdir(join(dir, 'src'), { recursive: true });

      await writeFile(join(dir, 'src/index.ts'), 'export const ok = true;\n');
      await writeFile(join(dir, 'website/index.md'), '# Home\n');
      await writeFile(
        join(dir, 'website/guide/start.md'),
        [
          '# Start',
          '',
          '### 1. 安装',
          '',
          '## FAQ {#custom-faq}',
          '',
          'Valid site link: [Home](/)',
          'Broken site anchor: [Bad](/guide/start#missing)',
        ].join('\n'),
      );
      await writeFile(
        join(dir, 'docs/README.md'),
        [
          '# Docs Index',
          '',
          '## 0. Overview',
          '',
          '- [Valid hosted](https://sentry-miniapp.pages.dev/guide/start#_1-安装)',
          '- [Valid custom](https://sentry-miniapp.pages.dev/guide/start#custom-faq)',
          '- [Valid GitHub line](https://github.com/lizhiyao/sentry-miniapp/blob/master/src/index.ts#L1)',
          '- [Valid dir anchor](https://github.com/lizhiyao/sentry-miniapp/tree/master/docs#0-overview)',
          '- [Broken relative](./nonexistent.md)',
          '- [Broken hosted](https://sentry-miniapp.pages.dev/guide/missing)',
          '- [Broken GitHub file](https://github.com/lizhiyao/sentry-miniapp/blob/master/src/missing.ts)',
          '- Ignored inline code: `[fake](./does-not-exist.md)`',
          '',
          '```md',
          '[ignored-fence](./also-missing.md)',
          '```',
        ].join('\n'),
      );

      const result = checkDocsLinks(dir);
      expect(result.checkedFiles).toBe(3);
      expect(result.errors).toHaveLength(4);
      expect(result.errors.map((err: { target: string }) => err.target)).toEqual([
        './nonexistent.md',
        'https://sentry-miniapp.pages.dev/guide/missing',
        'https://github.com/lizhiyao/sentry-miniapp/blob/master/src/missing.ts',
        '/guide/start#missing',
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('passes on the current repository documentation tree', () => {
    const result = checkDocsLinks(resolve('.'));
    expect(result.checkedFiles).toBeGreaterThan(20);
    expect(result.checkedLinks).toBeGreaterThan(100);
    expect(result.errors).toEqual([]);
  });
});
