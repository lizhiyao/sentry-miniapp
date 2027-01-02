import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SKIP_DIRS = new Set([
  '.git',
  '.vitepress',
  '.yarn',
  'coverage',
  'diagnostics',
  'dist',
  'miniprogram_npm',
  'node_modules',
  'scratch',
  'unpackage',
]);

const SITE_ORIGIN = 'https://sentry-miniapp.pages.dev';
const GITHUB_REPO_PREFIX = 'https://github.com/lizhiyao/sentry-miniapp/';

const R_COMBINING = /[\u0300-\u036f]/g;
const R_VITEPRESS_SPECIAL = /[\s~`!@#$%^&*()\-_+=[\]{}|\\;:"'“”‘’<>,.?/]+/g;
const R_GITHUB_LINE_ANCHOR = /^L\d+(?:-L\d+)?$/;

/**
 * Strip ASCII control characters (U+0000..U+001F), matching VitePress slugify.
 *
 * @param {string} value
 * @returns {string}
 */
function stripControlChars(value) {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 0x1f) {
      out += value[i];
    }
  }
  return out;
}

/**
 * @typedef {'vitepress' | 'github'} AnchorMode
 */

/**
 * @typedef {{
 *   file: string;
 *   line: number;
 *   target: string;
 *   reason: string;
 * }} BrokenLink
 */

/**
 * @typedef {{
 *   checkedFiles: number;
 *   checkedLinks: number;
 *   errors: BrokenLink[];
 * }} DocsLinkCheckResult
 */

/**
 * Strip YAML frontmatter and fenced code blocks while preserving line numbers.
 *
 * @param {string} markdown
 * @returns {string[]}
 */
function stripFencesAndFrontmatter(markdown) {
  const rawLines = markdown.replace(/\r\n/g, '\n').split('\n');
  const lines = [...rawLines];

  let startIndex = 0;
  if (lines[0] === '---') {
    for (let i = 1; i < lines.length; i += 1) {
      if (lines[i] === '---' || lines[i] === '...') {
        for (let j = 0; j <= i; j += 1) {
          lines[j] = '';
        }
        startIndex = i + 1;
        break;
      }
    }
  }

  /** @type {{ char: string; length: number } | null} */
  let activeFence = null;

  for (let i = startIndex; i < lines.length; i += 1) {
    const line = lines[i];
    if (!activeFence) {
      const openMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
      if (openMatch) {
        activeFence = { char: openMatch[1][0], length: openMatch[1].length };
        lines[i] = '';
      }
    } else {
      const closeRegex = new RegExp(`^\\s{0,3}${activeFence.char}{${activeFence.length},}\\s*$`);
      lines[i] = '';
      if (closeRegex.test(line)) {
        activeFence = null;
      }
    }
  }

  return lines;
}

/**
 * Strip inline HTML tags from heading text in O(n) without regex sanitization issues.
 *
 * @param {string} value
 * @returns {string}
 */
function stripAngleTags(value) {
  let out = '';
  let depth = 0;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === '<') {
      depth += 1;
    } else if (ch === '>') {
      if (depth > 0) depth -= 1;
    } else if (depth === 0) {
      out += ch;
    }
  }
  return out;
}

/**
 * Strip inline markdown syntax from heading text while keeping visible content.
 *
 * @param {string} raw
 * @returns {string}
 */
function stripHeadingInlineMarkdown(raw) {
  return stripAngleTags(
    raw
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/~~([^~]+)~~/g, '$1'),
  );
}

/**
 * Convert a heading string into a URL anchor slug matching VitePress or GitHub.
 *
 * @param {string} headingText
 * @param {AnchorMode} mode
 * @returns {string}
 */
export function slugifyHeading(headingText, mode) {
  const plain = stripHeadingInlineMarkdown(headingText).trim();
  if (mode === 'vitepress') {
    return stripControlChars(plain.normalize('NFKD').replace(R_COMBINING, ''))
      .replace(R_VITEPRESS_SPECIAL, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^-+|-+$/g, '')
      .replace(/^(\d)/, '_$1')
      .toLowerCase();
  }

  return plain
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

/**
 * Extract valid heading slugs and explicit HTML/VitePress anchors from a markdown document.
 *
 * @param {string} markdown
 * @param {AnchorMode} mode
 * @returns {Set<string>}
 */
export function extractAnchors(markdown, mode) {
  const anchors = new Set();
  /** @type {Map<string, number>} */
  const slugCounts = new Map();
  const lines = stripFencesAndFrontmatter(markdown);

  for (const line of lines) {
    // Explicit HTML id / name anchors (e.g. <span id="...">, <a id="...">, <a name="...">)
    for (const match of line.matchAll(
      /<(?:span|a|h[1-6]|div)\b[^>]*?\b(?:id|name)=["']([^"']+)["']/gi,
    )) {
      const id = match[1].trim();
      if (id) {
        anchors.add(id);
        anchors.add(id.toLowerCase());
      }
    }

    const headingMatch = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/);
    if (!headingMatch) {
      continue;
    }

    let headingBody = headingMatch[1];
    /** @type {string | null} */
    let explicitId = null;

    if (mode === 'vitepress') {
      const attrMatch = headingBody.match(/\s+\{#([^}\s]+)\}\s*$/);
      if (attrMatch) {
        explicitId = attrMatch[1];
        headingBody = headingBody.slice(0, attrMatch.index);
      }
    }

    const baseSlug = explicitId ?? slugifyHeading(headingBody, mode);
    if (!baseSlug) {
      continue;
    }

    const seen = slugCounts.get(baseSlug) ?? 0;
    const uniqueSlug = seen === 0 ? baseSlug : `${baseSlug}-${seen}`;
    slugCounts.set(baseSlug, seen + 1);
    anchors.add(uniqueSlug);
  }

  return anchors;
}

/**
 * Remove inline code spans (`...`) from a line so code examples are not parsed as links.
 *
 * @param {string} line
 * @returns {string}
 */
function stripInlineCodeSpans(line) {
  let result = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] === '`') {
      let tickCount = 0;
      while (i + tickCount < line.length && line[i + tickCount] === '`') {
        tickCount += 1;
      }
      const closer = '`'.repeat(tickCount);
      const end = line.indexOf(closer, i + tickCount);
      if (end !== -1) {
        i = end + tickCount;
        continue;
      }
      result += closer;
      i += tickCount;
      continue;
    }
    result += line[i];
    i += 1;
  }
  return result;
}

/**
 * Parse link target inside `(...)`, handling nested parentheses and optional title.
 *
 * @param {string} line
 * @param {number} openParenIndex
 * @returns {{ rawTarget: string; endIndex: number } | null}
 */
function readParenTarget(line, openParenIndex) {
  let depth = 0;
  let i = openParenIndex + 1;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '\\' && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      if (depth === 0) {
        return { rawTarget: line.slice(openParenIndex + 1, i), endIndex: i };
      }
      depth -= 1;
    }
    i += 1;
  }
  return null;
}

/**
 * Extract markdown links from a single line (outside inline code).
 *
 * @param {string} line
 * @returns {Array<{ target: string; isImage: boolean }>}
 */
function extractLinksFromLine(line) {
  const cleaned = stripInlineCodeSpans(line);
  /** @type {Array<{ target: string; isImage: boolean }>} */
  const links = [];

  let i = 0;
  while (i < cleaned.length) {
    const openBracket = cleaned.indexOf('[', i);
    if (openBracket === -1) {
      break;
    }

    const isImage = openBracket > 0 && cleaned[openBracket - 1] === '!';
    let bracketDepth = 1;
    let j = openBracket + 1;
    while (j < cleaned.length && bracketDepth > 0) {
      if (cleaned[j] === '\\' && j + 1 < cleaned.length) {
        j += 2;
        continue;
      }
      if (cleaned[j] === '[') {
        bracketDepth += 1;
      } else if (cleaned[j] === ']') {
        bracketDepth -= 1;
      }
      j += 1;
    }

    if (bracketDepth !== 0) {
      i = openBracket + 1;
      continue;
    }

    if (cleaned[j] === '(') {
      const parsed = readParenTarget(cleaned, j);
      if (parsed) {
        const trimmed = parsed.rawTarget.trim();
        let target = trimmed;
        if (trimmed.startsWith('<')) {
          const closeAngle = trimmed.indexOf('>');
          if (closeAngle !== -1) {
            target = trimmed.slice(1, closeAngle).trim();
          }
        } else {
          // Strip optional title separated by whitespace
          const spaceMatch = trimmed.match(/^(\S+)/);
          target = spaceMatch ? spaceMatch[1] : '';
        }

        if (target) {
          links.push({ target, isImage });
        }
        i = parsed.endIndex + 1;
        continue;
      }
    }

    i = j;
  }

  return links;
}

/**
 * Recursively collect all markdown files under rootDir, skipping ignored directories and symlinks.
 *
 * @param {string} rootDir
 * @returns {string[]}
 */
export function collectMarkdownFiles(rootDir) {
  /** @type {string[]} */
  const results = [];

  /**
   * @param {string} dir
   */
  function walk(dir) {
    const entries = readdirSync(dir);
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry)) {
        continue;
      }
      const fullPath = join(dir, entry);
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        continue;
      }
      if (stat.isDirectory()) {
        walk(fullPath);
      } else if (stat.isFile() && extname(entry).toLowerCase() === '.md') {
        results.push(fullPath);
      }
    }
  }

  walk(rootDir);
  results.sort();
  return results;
}

/**
 * Safely decode a URL-encoded anchor fragment.
 *
 * @param {string} rawAnchor
 * @returns {string}
 */
function decodeAnchor(rawAnchor) {
  try {
    return decodeURIComponent(rawAnchor);
  } catch {
    return rawAnchor;
  }
}

/**
 * Resolve a VitePress clean/html route under website/.
 *
 * @param {string} websiteDir
 * @param {string} routePath
 * @returns {string | null}
 */
function resolveVitepressRoute(websiteDir, routePath) {
  let clean = routePath.replace(/^\/+/, '');
  if (!clean) {
    const rootIndex = join(websiteDir, 'index.md');
    return existsSync(rootIndex) ? rootIndex : null;
  }

  if (clean.endsWith('/')) {
    clean = clean.slice(0, -1);
  }

  if (clean.endsWith('.html')) {
    clean = clean.slice(0, -'.html'.length);
  }

  // website/README.md is excluded by VitePress srcExclude and is not a published route.
  if (clean === 'README' || clean === 'README.md') {
    return null;
  }

  const candidates = [
    join(websiteDir, clean),
    join(websiteDir, `${clean}.md`),
    join(websiteDir, clean, 'index.md'),
    join(websiteDir, 'public', clean),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }

  return null;
}

/**
 * Resolve a markdown or repository path relative to a base directory.
 *
 * @param {string} baseDir
 * @param {string} targetPath
 * @param {boolean} allowVitepressCleanUrl
 * @returns {string | null}
 */
function resolveRelativeTarget(baseDir, targetPath, allowVitepressCleanUrl) {
  const clean =
    targetPath.endsWith('.html') && allowVitepressCleanUrl
      ? targetPath.slice(0, -'.html'.length)
      : targetPath;
  const direct = resolve(baseDir, clean);

  if (existsSync(direct)) {
    return direct;
  }

  if (allowVitepressCleanUrl) {
    const asMd = `${direct}.md`;
    if (existsSync(asMd) && statSync(asMd).isFile()) {
      return asMd;
    }
    const asIndex = join(direct, 'index.md');
    if (existsSync(asIndex) && statSync(asIndex).isFile()) {
      return asIndex;
    }
  }

  return null;
}

/**
 * Validate internal links, VitePress docs links, self-repo GitHub links, and heading anchors.
 *
 * @param {string} rootDir
 * @returns {DocsLinkCheckResult}
 */
export function checkDocsLinks(rootDir) {
  const resolvedRoot = resolve(rootDir);
  const websiteDir = join(resolvedRoot, 'website');
  const files = collectMarkdownFiles(resolvedRoot);

  /** @type {Map<string, Set<string>>} */
  const anchorCache = new Map();

  /**
   * @param {string} filePath
   * @param {AnchorMode} mode
   * @returns {Set<string>}
   */
  function getAnchors(filePath, mode) {
    const key = `${mode}:${filePath}`;
    let cached = anchorCache.get(key);
    if (!cached) {
      const content = readFileSync(filePath, 'utf8');
      cached = extractAnchors(content, mode);
      anchorCache.set(key, cached);
    }
    return cached;
  }

  /** @type {BrokenLink[]} */
  const errors = [];
  let checkedLinks = 0;

  /**
   * @param {string} sourceFile
   * @param {number} lineNumber
   * @param {string} rawTarget
   * @param {string} targetFile
   * @param {string} rawAnchor
   * @param {AnchorMode} mode
   * @param {boolean} allowGithubLineAnchor
   */
  function checkAnchor(
    sourceFile,
    lineNumber,
    rawTarget,
    targetFile,
    rawAnchor,
    mode,
    allowGithubLineAnchor,
  ) {
    if (!rawAnchor) {
      return;
    }

    const anchor = decodeAnchor(rawAnchor);
    if (allowGithubLineAnchor && R_GITHUB_LINE_ANCHOR.test(anchor)) {
      return;
    }

    let markdownFile = targetFile;
    if (statSync(targetFile).isDirectory()) {
      const dirReadme = join(targetFile, 'README.md');
      if (!existsSync(dirReadme)) {
        errors.push({
          file: relative(resolvedRoot, sourceFile),
          line: lineNumber,
          target: rawTarget,
          reason: `Directory target has no README.md for anchor "#${anchor}"`,
        });
        return;
      }
      markdownFile = dirReadme;
    }

    if (extname(markdownFile).toLowerCase() !== '.md') {
      return;
    }

    const validAnchors = getAnchors(markdownFile, mode);
    if (!validAnchors.has(anchor) && !validAnchors.has(anchor.toLowerCase())) {
      errors.push({
        file: relative(resolvedRoot, sourceFile),
        line: lineNumber,
        target: rawTarget,
        reason: `Anchor "#${anchor}" not found in ${relative(resolvedRoot, markdownFile)} (${mode})`,
      });
    }
  }

  for (const filePath of files) {
    const relFile = relative(resolvedRoot, filePath);
    const inWebsite = relFile.startsWith('website/') || relFile.startsWith('website\\');
    const content = readFileSync(filePath, 'utf8');
    const lines = stripFencesAndFrontmatter(content);

    for (let idx = 0; idx < lines.length; idx += 1) {
      const lineNumber = idx + 1;
      const links = extractLinksFromLine(lines[idx]);

      for (const { target, isImage } of links) {
        // Ignore non-file URI schemes
        if (/^(?:mailto|tel|javascript|data):/i.test(target)) {
          continue;
        }

        // 1. Hosted docs site links: https://sentry-miniapp.pages.dev/...
        if (
          target === SITE_ORIGIN ||
          target.startsWith(`${SITE_ORIGIN}/`) ||
          target.startsWith(`${SITE_ORIGIN}#`) ||
          target.startsWith(`${SITE_ORIGIN}?`)
        ) {
          if (isImage) {
            continue;
          }
          checkedLinks += 1;
          const rest = target.slice(SITE_ORIGIN.length);
          const [pathWithQuery, rawAnchor = ''] = rest.split('#');
          const routePath = decodeAnchor(pathWithQuery.split('?')[0]);
          const resolved = resolveVitepressRoute(websiteDir, routePath);
          if (!resolved) {
            errors.push({
              file: relFile,
              line: lineNumber,
              target,
              reason: `Docs page "${routePath || '/'}" not found under website/`,
            });
            continue;
          }
          checkAnchor(filePath, lineNumber, target, resolved, rawAnchor, 'vitepress', false);
          continue;
        }

        // 2. Self-repo GitHub links: https://github.com/lizhiyao/sentry-miniapp/(blob|tree)/master/...
        if (target.startsWith(GITHUB_REPO_PREFIX)) {
          if (isImage) {
            continue;
          }
          const rest = target.slice(GITHUB_REPO_PREFIX.length);
          const blobTreeMatch = rest.match(
            /^(?:blob|tree)\/master\/([^?#]+)?(?:\?[^#]*)?(?:#(.+))?$/,
          );
          if (!blobTreeMatch) {
            continue;
          }
          checkedLinks += 1;
          const repoRelPath = decodeAnchor(blobTreeMatch[1] || '');
          const rawAnchor = blobTreeMatch[2] || '';
          const resolved = resolve(resolvedRoot, repoRelPath);
          if (!existsSync(resolved)) {
            errors.push({
              file: relFile,
              line: lineNumber,
              target,
              reason: `Repository path "${repoRelPath}" does not exist`,
            });
            continue;
          }
          checkAnchor(filePath, lineNumber, target, resolved, rawAnchor, 'github', true);
          continue;
        }

        // Skip any other external HTTP(S) URLs
        if (/^https?:\/\//i.test(target) || target.startsWith('//')) {
          continue;
        }

        // 3. Same-file anchor: #anchor
        if (target.startsWith('#')) {
          checkedLinks += 1;
          const rawAnchor = target.slice(1);
          checkAnchor(
            filePath,
            lineNumber,
            target,
            filePath,
            rawAnchor,
            inWebsite ? 'vitepress' : 'github',
            false,
          );
          continue;
        }

        // 4. VitePress site-root links: /guide/... or /logo.png
        if (target.startsWith('/')) {
          if (!inWebsite) {
            continue;
          }
          checkedLinks += 1;
          const [pathWithQuery, rawAnchor = ''] = target.split('#');
          const routePath = decodeAnchor(pathWithQuery.split('?')[0]);
          const resolved = resolveVitepressRoute(websiteDir, routePath);
          if (!resolved) {
            errors.push({
              file: relFile,
              line: lineNumber,
              target,
              reason: `Site route "${routePath}" not found under website/`,
            });
            continue;
          }
          checkAnchor(filePath, lineNumber, target, resolved, rawAnchor, 'vitepress', false);
          continue;
        }

        // 5. Relative paths
        checkedLinks += 1;
        const [pathWithQuery, rawAnchor = ''] = target.split('#');
        const relTargetPath = decodeAnchor(pathWithQuery.split('?')[0]);
        const resolved = resolveRelativeTarget(dirname(filePath), relTargetPath, inWebsite);
        if (!resolved) {
          errors.push({
            file: relFile,
            line: lineNumber,
            target,
            reason: `Relative path "${relTargetPath}" does not exist`,
          });
          continue;
        }
        const targetRel = relative(resolvedRoot, resolved);
        const targetInWebsite =
          targetRel.startsWith('website/') || targetRel.startsWith('website\\');
        checkAnchor(
          filePath,
          lineNumber,
          target,
          resolved,
          rawAnchor,
          targetInWebsite ? 'vitepress' : 'github',
          false,
        );
      }
    }
  }

  return {
    checkedFiles: files.length,
    checkedLinks,
    errors,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const rootDir = fileURLToPath(new URL('../../', import.meta.url));
  const result = checkDocsLinks(rootDir);
  if (result.errors.length > 0) {
    console.error(
      `Found ${result.errors.length} broken documentation link(s) across ${result.checkedFiles} files (${result.checkedLinks} links checked):`,
    );
    for (const err of result.errors) {
      console.error(`  ${err.file}:${err.line} -> ${err.target}`);
      console.error(`    ${err.reason}`);
    }
    process.exit(1);
  }
  console.log(
    `Docs link check passed: ${result.checkedLinks} links verified across ${result.checkedFiles} markdown files.`,
  );
}
