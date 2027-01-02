import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const CORE_UPDATE_TITLE_PREFIX = 'chore(deps): @sentry/core ';
export const CORE_UPDATE_LABEL = 'dependencies';

export function formatCoreUpdateTitle(current, latest) {
  return `${CORE_UPDATE_TITLE_PREFIX}${current} → ${latest}`;
}

export function formatCoreUpdateBody(current, latest) {
  return [
    '## @sentry/core 有新版本',
    '',
    '| | 版本 |',
    '|---|---|',
    `| 当前 | \`${current}\` |`,
    `| 最新 | \`${latest}\` |`,
    '',
    '### 参考链接',
    '',
    '- [Changelog](https://github.com/getsentry/sentry-javascript/blob/develop/CHANGELOG.md)',
    '- [Releases](https://github.com/getsentry/sentry-javascript/releases)',
    '- [npm](https://www.npmjs.com/package/@sentry/core)',
    '',
    '### 升级建议',
    '',
    '1. 查看 changelog 确认是否有 breaking changes',
    '2. 更新 `package.json` 中的版本号',
    '3. 运行 `yarn install && yarn test` 验证兼容性',
    '4. 如有 API 变更，同步更新 SDK 代码',
    '',
    '> 此 Issue 由 GitHub Action 自动创建或更新。',
  ].join('\n');
}

/**
 * 决定如何同步 @sentry/core 升级跟踪 Issue，避免上游连续发版时重复新建多个 open Issue。
 *
 * @param {string} current
 * @param {string} latest
 * @param {Array<{ number: number; title: string }>} openIssues
 */
export function planCoreUpdateIssue(current, latest, openIssues) {
  if (!current || !latest || current === latest) {
    return { action: 'noop', reason: 'up-to-date' };
  }

  const title = formatCoreUpdateTitle(current, latest);
  const trackingIssues = openIssues
    .filter(
      (issue) =>
        typeof issue?.number === 'number' &&
        typeof issue?.title === 'string' &&
        issue.title.startsWith(CORE_UPDATE_TITLE_PREFIX),
    )
    .sort((a, b) => b.number - a.number);

  const exact = trackingIssues.find((issue) => issue.title === title);
  if (exact) {
    return { action: 'skip', issueNumber: exact.number, title };
  }

  const body = formatCoreUpdateBody(current, latest);
  if (trackingIssues.length > 0) {
    return { action: 'update', issueNumber: trackingIssues[0].number, title, body };
  }

  return { action: 'create', title, body };
}

export function syncCoreUpdateIssue(current, latest, execute = execFileSync) {
  if (!current || !latest || current === latest) {
    return { action: 'noop', reason: 'up-to-date' };
  }

  const raw = execute(
    'gh',
    [
      'issue',
      'list',
      '--state',
      'open',
      '--label',
      CORE_UPDATE_LABEL,
      '--limit',
      '100',
      '--json',
      'number,title',
    ],
    { encoding: 'utf8' },
  );
  const openIssues = JSON.parse(raw || '[]');
  const plan = planCoreUpdateIssue(current, latest, openIssues);

  if (plan.action === 'skip') {
    console.log(`Issue #${plan.issueNumber} already tracks ${plan.title}, skipping.`);
    return plan;
  }

  if (plan.action === 'update') {
    execute(
      'gh',
      ['issue', 'edit', String(plan.issueNumber), '--title', plan.title, '--body', plan.body],
      { stdio: 'inherit' },
    );
    console.log(`Updated existing issue #${plan.issueNumber} to ${plan.title}.`);
    return plan;
  }

  if (plan.action === 'create') {
    execute(
      'gh',
      ['issue', 'create', '--title', plan.title, '--label', CORE_UPDATE_LABEL, '--body', plan.body],
      { stdio: 'inherit' },
    );
    console.log(`Created tracking issue: ${plan.title}.`);
  }

  return plan;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [current, latest] = process.argv.slice(2).map((value) => value?.trim());
  if (!current || !latest) {
    console.error('Usage: node scripts/internal/core-update-issue.mjs <current> <latest>');
    process.exit(2);
  }
  syncCoreUpdateIssue(current, latest);
}
