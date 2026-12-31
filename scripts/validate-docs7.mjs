#!/usr/bin/env node
/**
 * Docs7 + Context7 documentation site validator for DoorKing repos.
 * Uses strict yaml and unified/remark/MDX AST parsers.
 *
 * Usage:
 *   node scripts/validate-docs7.mjs [--docs-dir <dir>] [--repo-root <dir>]
 */
import console from 'node:console';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { URL } from 'node:url';
import { parseArgs } from 'node:util';
import remarkFrontmatter from 'remark-frontmatter';
import remarkGfm from 'remark-gfm';
import remarkMdx from 'remark-mdx';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { isAlias, parseDocument, visit } from 'yaml';

const DOCS7_SCHEMA_URL = 'https://context7.com/schema/docs7.json';
const CONTEXT7_SCHEMA_URL = 'https://context7.com/schema/context7.json';
const SERVER_OVERLAY_URL = 'https://gate.example.com';

const mdxProcessor = unified()
  .use(remarkParse)
  .use(remarkFrontmatter, ['yaml'])
  .use(remarkGfm)
  .use(remarkMdx);

const ALLOWED_DOCS7_TOP_LEVEL_KEYS = new Set([
  '$schema',
  'agentSetup',
  'api',
  'appearance',
  'background',
  'banner',
  'colors',
  'consentBanner',
  'contextual',
  'description',
  'errors',
  'favicon',
  'feedback',
  'filterSidebar',
  'fonts',
  'footer',
  'icons',
  'integrations',
  'interaction',
  'logo',
  'markdown',
  'metadata',
  'name',
  'navbar',
  'navigation',
  'poweredByDocs7',
  'public',
  'redirects',
  'search',
  'seo',
  'styling',
  'theme',
  'thumbnails',
  'variables',
]);

const BASELINE_COLORS = new Map([
  ['primary', '#00639b'],
  ['light', '#96ccff'],
  ['dark', '#004a76'],
]);
const ALLOWED_LOGO_KEYS = new Set(['light', 'dark', 'href']);
const ALLOWED_FEEDBACK_KEYS = new Set(['thumbsRating', 'suggestEdit', 'raiseIssue']);
const ALLOWED_SEO_KEYS = new Set(['metatags', 'organization', 'indexing', 'trailingSlash']);
const ALLOWED_ICONS_KEYS = new Set(['library']);
const ALLOWED_AGENT_SETUP_KEYS = new Set(['title', 'description', 'icon', 'copy', 'href']);
const ALLOWED_OPENAPI_KEYS = new Set(['source', 'directory', 'overlays']);
const ALLOWED_OVERLAY_ACTION_KEYS = new Set(['target', 'description', 'update']);
const ALLOWED_NAV_ROOT_KEYS = new Set(['tabs']);
const ALLOWED_TAB_KEYS = new Set([
  'tab',
  'icon',
  'hidden',
  'openapi',
  'pages',
  'groups',
  'productGroups',
]);
const ALLOWED_GROUP_KEYS = new Set([
  'group',
  'icon',
  'hidden',
  'tag',
  'expanded',
  'root',
  'openapi',
  'pages',
]);
const ALLOWED_PRODUCT_GROUP_KEYS = new Set(['group', 'products']);
const ALLOWED_PRODUCT_KEYS = new Set(['product', 'icon', 'description', 'groups', 'pages']);

const ALLOWED_CONTEXT7_KEYS = new Set([
  '$schema',
  'projectTitle',
  'description',
  'branch',
  'folders',
  'excludeFolders',
  'excludeFiles',
  'includeExtensions',
  'rules',
  'url',
  'public_key',
]);

const ALLOWED_FRONTMATTER_KEYS = new Set([
  'title',
  'description',
  'sidebarTitle',
  'icon',
  'keywords',
  'noindex',
  'mode',
]);

const ALLOWED_COMPONENTS = new Set([
  'Note',
  'Info',
  'Tip',
  'Warning',
  'Check',
  'Success',
  'Danger',
  'Callout',
  'Card',
  'Columns',
  'Column',
  'Tile',
  'Tiles',
  'Tabs',
  'Tab',
  'Steps',
  'Step',
  'Accordion',
  'AccordionGroup',
  'Frame',
  'Panel',
  'Tree',
  'Tree.Folder',
  'Tree.File',
  'Icon',
  'Badge',
  'Tooltip',
  'Color',
  'Color.Item',
  'Color.Row',
  'GitHub',
  'GitHub.Repo',
  'Update',
  'CodeGroup',
  'CodeBlock',
  'ParamField',
  'ResponseField',
  'Expandable',
  'RequestExample',
  'ResponseExample',
  'Prompt',
  'View',
  'Visibility',
]);

const ALLOWED_HTML_TAGS = new Set([
  'a',
  'b',
  'blockquote',
  'br',
  'center',
  'circle',
  'code',
  'del',
  'details',
  'div',
  'em',
  'g',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'i',
  'img',
  'kbd',
  'li',
  'line',
  'mark',
  'ol',
  'p',
  'path',
  'picture',
  'polygon',
  'polyline',
  'pre',
  'rect',
  's',
  'small',
  'source',
  'span',
  'strong',
  'sub',
  'summary',
  'sup',
  'svg',
  'table',
  'tbody',
  'td',
  'th',
  'thead',
  'tr',
  'u',
  'ul',
]);

const FORBIDDEN_RAW_TAGS = new Set(['script', 'style', 'iframe']);
const LINK_ATTRS = new Set(['href', 'src', 'img']);
const VIRTUAL_ROUTES = new Set([
  'llms.txt',
  'llms-full.txt',
  'ask',
  '.well-known/agent-skills/index.json',
]);
const SKIP_DIRS = new Set(['node_modules', '.git']);

const INCLUDE_EXT_RE = /^\.[a-z0-9]{1,16}$/;
const EXCLUDE_FILE_RE = /^[^/\\]+$/;
const OVERLAY_VERSION_RE = /^1\.0\.\d+$/;
const NON_BLANK_RE = /\S/;
const ALLOWED_EXTERNAL_SCHEME_RE = /^(?:https?|mailto):/i;
const IMAGE_SVG_RE = /^\/images\/.+\.svg$/;
const ALLOWED_SLUG_RE = /^[a-z0-9_&/+—’-]+$/;

export const CREDENTIAL_PATTERNS = [
  { label: 'DoorKing session token (dks_*)', re: /\bdks_[0-9a-f]{64}\b/ },
  {
    label: 'DoorKing API key (dkg_*)',
    re: /(?<![A-Za-z0-9_-])dkg_[0-9a-f]{12}_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/,
  },
  { label: 'DoorKing MCP access token (dkm_*)', re: /\bdkm_[0-9a-f]{64}\b/ },
  {
    label: 'DoorKing refresh token (dkr_*)',
    re: /\bdkr_(?:[0-9a-f]{64}|[0-9a-f-]{16,36}_[0-9a-f]{64}_[0-9a-f]{64})\b/,
  },
  { label: 'Google API key (AIza*)', re: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  {
    label: 'GitHub PAT (ghp_/github_pat_*)',
    re: /\b(?:ghp_[0-9A-Za-z]{30,}|github_pat_[0-9A-Za-z_]{30,})\b/,
  },
  { label: 'AWS Access Key ID (AKIA*)', re: /\bAKIA[0-9A-Z]{16}\b/ },
  {
    label: 'Private key PEM block',
    re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/,
  },
];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonBlankString(value) {
  return typeof value === 'string' && NON_BLANK_RE.test(value);
}

function isInsideDir(baseDir, targetPath) {
  const rel = path.relative(baseDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function hasParentTraversal(rawPath) {
  return rawPath.split(/[\\/]+/).includes('..');
}

function toPosixRel(baseDir, targetPath) {
  return path.relative(baseDir, targetPath).split(path.sep).join('/');
}

function normalizeText(raw) {
  return raw.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
}

function emptyStats(docsDir) {
  return {
    docsDir,
    pages: 0,
    referencedPages: 0,
    openapiFiles: 0,
    overlayFiles: 0,
    scannedFiles: 0,
  };
}

function parseJsonObject(raw, label, errors) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    errors.push(`${label}: invalid JSON (${err.message})`);
    return null;
  }
  if (!isPlainObject(parsed)) {
    errors.push(`${label}: root must be a JSON object`);
    return null;
  }
  return parsed;
}

function checkUnknownKeys(obj, allowed, label, errors) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      errors.push(`${label}: unknown key "${key}"`);
    }
  }
}

function lstatSafe(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

function formatYamlIssueLine(issue, lineOffset) {
  const line = issue.linePos?.at(0)?.line;
  return typeof line === 'number' ? `:${line + lineOffset - 1}` : '';
}

function firstLine(message) {
  const idx = message.indexOf('\n');
  return idx === -1 ? message : message.slice(0, idx);
}

function parseStrictYaml(text, label, lineOffset, errors) {
  const doc = parseDocument(text, { strict: true, uniqueKeys: true });
  let failed = false;
  for (const err of doc.errors) {
    errors.push(`${label}${formatYamlIssueLine(err, lineOffset)}: ${firstLine(err.message)}`);
    failed = true;
  }
  for (const warn of doc.warnings) {
    errors.push(`${label}${formatYamlIssueLine(warn, lineOffset)}: ${firstLine(warn.message)}`);
    failed = true;
  }
  let sawAnchor = false;
  let sawAlias = false;
  let sawTag = '';
  visit(doc, (_key, node) => {
    if (isAlias(node)) {
      sawAlias = true;
    } else if (node && typeof node === 'object') {
      if (node.anchor) sawAnchor = true;
      if (node.tag && !sawTag) sawTag = String(node.tag);
    }
  });
  if (sawAnchor) errors.push(`${label}: YAML anchors are not allowed`);
  if (sawAlias) errors.push(`${label}: YAML aliases are not allowed`);
  if (sawTag) errors.push(`${label}: explicit YAML tags are not allowed ("${sawTag}")`);
  if (failed || sawAnchor || sawAlias || sawTag) return null;

  const value = doc.toJS();
  if (!isPlainObject(value)) {
    errors.push(`${label}: YAML root must be a mapping`);
    return null;
  }
  return value;
}

function stripQuotePrefixes(line, quoteDepth) {
  let idx = 0;
  for (let depth = 0; depth < quoteDepth; depth++) {
    while (idx < line.length && (line.charAt(idx) === ' ' || line.charAt(idx) === '\t')) idx++;
    if (line.charAt(idx) !== '>') return null;
    idx++;
  }
  return line.slice(idx);
}

function countCharRun(text, ch) {
  let run = 0;
  while (run < text.length && text.charAt(run) === ch) run++;
  return run;
}

function checkCodeFenceClosed(node, ctx) {
  const startLine = node.position?.start?.line;
  const startCol = node.position?.start?.column;
  const endLine = node.position?.end?.line;
  if (!startLine || !startCol || !endLine) return;
  const firstRaw = ctx.lines.at(startLine - 1) ?? '';
  let quoteDepth = 0;
  for (let i = 0; i < startCol - 1; i++) {
    if (firstRaw.charAt(i) === '>') quoteDepth++;
  }
  const rest = firstRaw.slice(startCol - 1);
  const fenceChar = rest.charAt(0);
  const fenceLen = countCharRun(rest, fenceChar);
  if (endLine === startLine) {
    ctx.errors.push(`${ctx.relPath}:${startLine}: unclosed fenced code block`);
    return;
  }
  const lastRaw = ctx.lines.at(endLine - 1) ?? '';
  const afterQuotes = stripQuotePrefixes(lastRaw, quoteDepth);
  if (afterQuotes === null) {
    ctx.errors.push(`${ctx.relPath}:${startLine}: unclosed fenced code block`);
    return;
  }
  const trimmed = afterQuotes.trimStart();
  const closeRun = countCharRun(trimmed, fenceChar);
  if (closeRun < fenceLen || trimmed.slice(closeRun).trim() !== '') {
    ctx.errors.push(`${ctx.relPath}:${startLine}: unclosed fenced code block`);
  }
}

function extractPlainText(node) {
  if (!node) return '';
  if (node.type === 'text' || node.type === 'inlineCode') return node.value ?? '';
  if (!Array.isArray(node.children)) return '';
  return node.children.map(extractPlainText).join('');
}

function slugifyHeading(plainText) {
  const slug = plainText
    .trim()
    .toLowerCase()
    .replaceAll("'", '’')
    .replace(/[?:,()]/g, '')
    .replace(/[.\s]+/g, '-')
    .replace(/-+/g, '-');
  if (!slug || slug.startsWith('-') || slug.endsWith('-') || !ALLOWED_SLUG_RE.test(slug)) {
    return '';
  }
  return slug;
}

function recordHeadingAnchor(node, ctx) {
  const base = slugifyHeading(extractPlainText(node));
  if (!base) return;
  const count = ctx.slugCounts.get(base) ?? 0;
  ctx.slugCounts.set(base, count + 1);
  ctx.anchors.add(count === 0 ? base : `${base}-${count + 1}`);
}

function extractAttrExpression(attrValue) {
  const body = attrValue.data?.estree?.body;
  const stmt = Array.isArray(body) && body.length === 1 ? body.at(0) : null;
  return stmt?.type === 'ExpressionStatement' ? stmt.expression : null;
}

function isStaticEstreeValue(expr) {
  if (!expr) return false;
  switch (expr.type) {
    case 'Literal':
      return (
        !expr.regex &&
        !expr.bigint &&
        (expr.value === null ||
          typeof expr.value === 'string' ||
          typeof expr.value === 'number' ||
          typeof expr.value === 'boolean')
      );
    case 'UnaryExpression':
      return (
        (expr.operator === '+' || expr.operator === '-') &&
        expr.argument?.type === 'Literal' &&
        typeof expr.argument.value === 'number'
      );
    case 'ArrayExpression':
      return expr.elements.every((el) => el !== null && isStaticEstreeValue(el));
    case 'ObjectExpression':
      return expr.properties.every(
        (prop) =>
          prop.type === 'Property' &&
          !prop.computed &&
          !prop.method &&
          prop.kind === 'init' &&
          (prop.key.type === 'Identifier' ||
            (prop.key.type === 'Literal' &&
              (typeof prop.key.value === 'string' || typeof prop.key.value === 'number'))) &&
          isStaticEstreeValue(prop.value),
      );
    default:
      return false;
  }
}

function extractJsxStringAttr(attr) {
  if (typeof attr.value === 'string') return { ok: true, value: attr.value };
  if (attr.value === null || attr.value === undefined) return { ok: false, empty: true };
  if (attr.value.type !== 'mdxJsxAttributeValueExpression') return { ok: false, empty: false };
  const expr = extractAttrExpression(attr.value);
  if (expr?.type === 'Literal' && typeof expr.value === 'string') {
    return { ok: true, value: expr.value };
  }
  return { ok: false, empty: false };
}

function validateJsxAttributes(node, line, ctx) {
  if (!Array.isArray(node.attributes)) return;
  for (const attr of node.attributes) {
    const attrLine = attr.position?.start?.line ?? line;
    if (attr.type === 'mdxJsxExpressionAttribute') {
      ctx.errors.push(
        `${ctx.relPath}:${attrLine}: JSX spread attributes are not allowed in Docs7 MDX`,
      );
      continue;
    }
    if (attr.type !== 'mdxJsxAttribute') continue;
    if (attr.name === 'id') {
      const idVal = extractJsxStringAttr(attr);
      if (idVal.ok && idVal.value) ctx.anchors.add(idVal.value);
    } else if (LINK_ATTRS.has(attr.name)) {
      const linkVal = extractJsxStringAttr(attr);
      if (linkVal.ok) {
        ctx.links.push({ target: linkVal.value, line: attrLine });
      } else if (linkVal.empty) {
        ctx.errors.push(`${ctx.relPath}:${attrLine}: JSX ${attr.name} attribute must not be empty`);
      } else {
        ctx.errors.push(
          `${ctx.relPath}:${attrLine}: JSX ${attr.name} attribute must be a plain quoted string`,
        );
      }
      continue;
    }
    if (
      attr.value?.type === 'mdxJsxAttributeValueExpression' &&
      !isStaticEstreeValue(extractAttrExpression(attr.value))
    ) {
      ctx.errors.push(
        `${ctx.relPath}:${attrLine}: JSX ${attr.name} attribute expression must be a static data value`,
      );
    }
  }
}

function hasUnescapedBracketLink(raw) {
  for (let i = 0; i < raw.length - 1; i++) {
    if (raw.charAt(i) !== ']') continue;
    const next = raw.charAt(i + 1);
    if (next !== '(' && next !== '[') continue;
    let backslashes = 0;
    for (let j = i - 1; j >= 0 && raw.charAt(j) === '\\'; j--) backslashes++;
    if (backslashes % 2 === 0) return true;
  }
  return false;
}

function validateJsxTagName(node, line, ctx) {
  const { name } = node;
  if (name === null) return;
  const lower = name.toLowerCase();
  if (FORBIDDEN_RAW_TAGS.has(lower)) {
    ctx.errors.push(`${ctx.relPath}:${line}: forbidden raw HTML tag <${name}>`);
    return;
  }
  if (lower === 'h1') {
    ctx.errors.push(
      `${ctx.relPath}:${line}: unescaped "<h1>" outside code or allowed HTML/Docs7 tags`,
    );
    return;
  }
  const firstChar = name.charAt(0);
  if (firstChar >= 'A' && firstChar <= 'Z') {
    if (!ALLOWED_COMPONENTS.has(name)) {
      ctx.errors.push(`${ctx.relPath}:${line}: unknown Docs7 JSX component <${name}>`);
      return;
    }
    if (name === 'Visibility') validateVisibilityAttrs(node, line, ctx);
    return;
  }
  if (!ALLOWED_HTML_TAGS.has(name)) {
    ctx.errors.push(
      `${ctx.relPath}:${line}: unescaped "<${name}>" outside code or allowed HTML/Docs7 tags`,
    );
  }
}

function validateVisibilityAttrs(node, line, ctx) {
  const attrs = Array.isArray(node.attributes) ? node.attributes : [];
  const only = attrs.length === 1 ? attrs.at(0) : null;
  const valid =
    only?.type === 'mdxJsxAttribute' &&
    only.name === 'for' &&
    (only.value === 'agents' || only.value === 'humans');
  if (!valid) {
    ctx.errors.push(
      `${ctx.relPath}:${line}: <Visibility> must specify for="agents" or for="humans"`,
    );
  }
}

function isPureMdxComment(rawValue) {
  const trimmed = (rawValue ?? '').trim();
  return (
    trimmed.startsWith('/*') &&
    trimmed.endsWith('*/') &&
    trimmed.indexOf('*/', 2) === trimmed.length - 2
  );
}

function walkMdastChildren(node, ctx) {
  if (!Array.isArray(node.children)) return;
  for (const child of node.children) walkMdast(child, ctx);
}

function walkMdast(node, ctx) {
  const line = node.position?.start?.line ?? 1;
  switch (node.type) {
    case 'yaml':
      ctx.errors.push(`${ctx.relPath}:${line}: unexpected YAML frontmatter block`);
      return;
    case 'code':
      checkCodeFenceClosed(node, ctx);
      return;
    case 'heading':
      if (node.depth === 1) {
        ctx.errors.push(
          `${ctx.relPath}:${line}: duplicate H1 heading in MDX body (use frontmatter title and start headings at ##)`,
        );
      } else {
        recordHeadingAnchor(node, ctx);
      }
      walkMdastChildren(node, ctx);
      return;
    case 'mdxFlowExpression':
    case 'mdxTextExpression':
      if (!isPureMdxComment(node.value)) {
        ctx.errors.push(
          `${ctx.relPath}:${line}: unescaped MDX expression in prose (wrap braces/path templates in backticks)`,
        );
      }
      return;
    case 'mdxjsEsm':
      ctx.errors.push(`${ctx.relPath}:${line}: MDX import/export statements are not supported`);
      return;
    case 'mdxJsxFlowElement':
    case 'mdxJsxTextElement':
      validateJsxTagName(node, line, ctx);
      validateJsxAttributes(node, line, ctx);
      walkMdastChildren(node, ctx);
      return;
    case 'link':
    case 'image':
    case 'definition':
      ctx.links.push({ target: node.url ?? '', line });
      walkMdastChildren(node, ctx);
      return;
    case 'paragraph': {
      const start = node.position?.start?.offset;
      const end = node.position?.end?.offset;
      if (typeof start === 'number' && typeof end === 'number') {
        const lines = ctx.source.slice(start, end).split(/\r?\n/);
        const badIdx = lines.findIndex((rawLine) => /^ {0,3}\|/.test(rawLine));
        if (badIdx !== -1) {
          ctx.errors.push(
            `${ctx.relPath}:${line + badIdx}: malformed GFM pipe table (parsed as paragraph; escape "|" inside inline code as "\\|" and match delimiter column count)`,
          );
        }
      }
      walkMdastChildren(node, ctx);
      return;
    }
    case 'text': {
      const start = node.position?.start?.offset;
      const end = node.position?.end?.offset;
      if (typeof start === 'number' && typeof end === 'number') {
        if (hasUnescapedBracketLink(ctx.source.slice(start, end))) {
          ctx.errors.push(`${ctx.relPath}:${line}: malformed Markdown link or reference syntax`);
        }
      }
      return;
    }
    default:
      walkMdastChildren(node, ctx);
  }
}

function validateFrontmatterFields(fmObj, relPath, errors) {
  checkUnknownKeys(fmObj, ALLOWED_FRONTMATTER_KEYS, `${relPath}: frontmatter`, errors);
  const fm = new Map(Object.entries(fmObj));
  const title = fm.get('title');
  if (typeof title !== 'string' || title.trim().length < 1 || title.length > 60) {
    errors.push(`${relPath}: frontmatter "title" must be a non-empty string (1..60 chars)`);
  }
  const description = fm.get('description');
  if (
    typeof description !== 'string' ||
    description.trim().length < 1 ||
    description.length > 160
  ) {
    errors.push(`${relPath}: frontmatter "description" must be a non-empty string (1..160 chars)`);
  }
  for (const optStr of ['sidebarTitle', 'icon', 'mode']) {
    if (fm.has(optStr) && !isNonBlankString(fm.get(optStr))) {
      errors.push(`${relPath}: frontmatter "${optStr}" must be a nonblank string`);
    }
  }
  if (fm.has('noindex') && typeof fm.get('noindex') !== 'boolean') {
    errors.push(`${relPath}: frontmatter "noindex" must be a boolean`);
  }
  if (fm.has('keywords')) {
    const kw = fm.get('keywords');
    if (!Array.isArray(kw) || kw.some((item) => !isNonBlankString(item))) {
      errors.push(`${relPath}: frontmatter "keywords" must be a list of nonblank strings`);
    }
  }
}

function parseAndValidateMdx(entry, errors) {
  let root;
  try {
    root = mdxProcessor.parse(entry.text);
  } catch (err) {
    const line = err.line ?? 1;
    const reason = err.reason ?? err.message;
    errors.push(`${entry.rel}:${line}: MDX syntax error: ${reason}`);
    return { rel: entry.rel, anchors: new Set(), links: [] };
  }
  const children = Array.isArray(root.children) ? root.children : [];
  let startIdx = 0;
  if (!entry.isSnippet) {
    const first = children.at(0);
    if (first?.type !== 'yaml') {
      errors.push(`${entry.rel}: missing required YAML frontmatter at top of file`);
    } else {
      startIdx = 1;
      const fmObj = parseStrictYaml(first.value ?? '', entry.rel, 2, errors);
      if (fmObj) validateFrontmatterFields(fmObj, entry.rel, errors);
    }
  }
  const ctx = {
    relPath: entry.rel,
    source: entry.text,
    lines: entry.text.split('\n'),
    anchors: new Set(),
    slugCounts: new Map(),
    links: [],
    errors,
  };
  for (let i = startIdx; i < children.length; i++) {
    walkMdast(children.at(i), ctx);
  }
  return { rel: entry.rel, anchors: ctx.anchors, links: ctx.links };
}

function validateSvgAsset(value, label, inventory, symlinkedRels, errors) {
  if (typeof value !== 'string' || !IMAGE_SVG_RE.test(value) || hasParentTraversal(value)) {
    errors.push(`${label}: must be a root-relative /images/*.svg path`);
    return;
  }
  const rel = value.slice(1);
  if (symlinkedRels.has(rel)) return;
  if (!inventory.has(rel)) {
    errors.push(`${label}: missing asset "${value}"`);
  }
}

function validateDocsJsonBaseline(docsJson, inventory, symlinkedRels, errors) {
  checkUnknownKeys(docsJson, ALLOWED_DOCS7_TOP_LEVEL_KEYS, 'docs.json', errors);

  if (docsJson.$schema !== DOCS7_SCHEMA_URL) {
    errors.push(`docs.json: "$schema" must be "${DOCS7_SCHEMA_URL}"`);
  }
  if (docsJson.theme !== 'mint') {
    errors.push(`docs.json: "theme" must be "mint" (got "${String(docsJson.theme)}")`);
  }
  if (!isNonBlankString(docsJson.name)) {
    errors.push('docs.json: "name" must be a nonblank string');
  }
  if (!isPlainObject(docsJson.colors)) {
    errors.push('docs.json: "colors" must be an object');
  } else {
    checkUnknownKeys(docsJson.colors, BASELINE_COLORS, 'docs.json colors', errors);
    const entries = new Map(Object.entries(docsJson.colors));
    for (const [key, expected] of BASELINE_COLORS) {
      if (entries.get(key) !== expected) {
        errors.push(`docs.json: "colors.${key}" must be "${expected}"`);
      }
    }
  }
  if (!isPlainObject(docsJson.logo)) {
    errors.push('docs.json: "logo" must be an object with "light" and "dark" strings');
  } else {
    checkUnknownKeys(docsJson.logo, ALLOWED_LOGO_KEYS, 'docs.json logo', errors);
    validateSvgAsset(docsJson.logo.light, 'docs.json logo.light', inventory, symlinkedRels, errors);
    validateSvgAsset(docsJson.logo.dark, 'docs.json logo.dark', inventory, symlinkedRels, errors);
  }
  validateSvgAsset(docsJson.favicon, 'docs.json favicon', inventory, symlinkedRels, errors);
  if (docsJson.filterSidebar !== true) {
    errors.push('docs.json: "filterSidebar" must be true');
  }
  validateFeedbackAndSeo(docsJson, errors);
  validateAgentSetup(docsJson.agentSetup, errors);
  if (!isPlainObject(docsJson.navigation)) {
    errors.push('docs.json: "navigation" must be an object');
    return false;
  }
  return true;
}

function validateFeedbackAndSeo(docsJson, errors) {
  if (!isPlainObject(docsJson.feedback) || docsJson.feedback.thumbsRating !== true) {
    errors.push('docs.json: "feedback.thumbsRating" must be true');
  } else {
    checkUnknownKeys(docsJson.feedback, ALLOWED_FEEDBACK_KEYS, 'docs.json feedback', errors);
    checkBooleanProp(docsJson.feedback, 'suggestEdit', 'docs.json feedback', errors);
    checkBooleanProp(docsJson.feedback, 'raiseIssue', 'docs.json feedback', errors);
  }
  if (!isPlainObject(docsJson.seo)) {
    errors.push('docs.json: "seo" must be an object');
  } else {
    checkUnknownKeys(docsJson.seo, ALLOWED_SEO_KEYS, 'docs.json seo', errors);
    if (docsJson.seo.indexing !== 'navigable') {
      errors.push('docs.json: "seo.indexing" must be "navigable"');
    }
  }
  if (!isPlainObject(docsJson.icons)) {
    errors.push('docs.json: "icons" must be an object');
  } else {
    checkUnknownKeys(docsJson.icons, ALLOWED_ICONS_KEYS, 'docs.json icons', errors);
    if (docsJson.icons.library !== 'lucide') {
      errors.push('docs.json: "icons.library" must be "lucide"');
    }
  }
}

function validateAgentSetup(agentSetup, errors) {
  if (!Array.isArray(agentSetup) || agentSetup.length === 0) {
    errors.push('docs.json: "agentSetup" must be a non-empty array');
    return;
  }
  agentSetup.forEach((item, idx) => {
    const label = `docs.json agentSetup[${idx}]`;
    if (!isPlainObject(item)) {
      errors.push(`${label}: must be an object`);
      return;
    }
    checkUnknownKeys(item, ALLOWED_AGENT_SETUP_KEYS, label, errors);
    if (!isNonBlankString(item.title)) {
      errors.push(`${label}: "title" must be a nonblank string`);
    }
    if (Object.hasOwn(item, 'description') && typeof item.description !== 'string') {
      errors.push(`${label}: "description" must be a string`);
    }
    const hasCopy = Object.hasOwn(item, 'copy');
    const hasHref = Object.hasOwn(item, 'href');
    if (hasCopy === hasHref) {
      errors.push(`${label}: must specify exactly one of "copy" or "href"`);
    } else if (hasCopy && !isNonBlankString(item.copy)) {
      errors.push(`${label}: "copy" must be a nonblank string`);
    } else if (hasHref && !isNonBlankString(item.href)) {
      errors.push(`${label}: "href" must be a nonblank string`);
    }
  });
}

function collectOpenApiSpec(value, label, out, errors) {
  if (typeof value === 'string') {
    if (!isNonBlankString(value)) {
      errors.push(`${label}: OpenAPI source must be a nonblank string`);
      return;
    }
    out.push({ source: value, overlays: [], label });
    return;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      errors.push(`${label}: OpenAPI spec array must be non-empty`);
      return;
    }
    value.forEach((entry, idx) => {
      if (!isNonBlankString(entry)) {
        errors.push(`${label}[${idx}]: OpenAPI spec entry must be a nonblank string`);
        return;
      }
      out.push({ source: entry, overlays: [], label: `${label}[${idx}]` });
    });
    return;
  }
  if (!isPlainObject(value)) {
    errors.push(`${label}: invalid OpenAPI spec value (expected string, string[], or object)`);
    return;
  }
  checkUnknownKeys(value, ALLOWED_OPENAPI_KEYS, label, errors);
  if (!isNonBlankString(value.source)) {
    errors.push(`${label}: "source" must be a nonblank string`);
  }
  if (Object.hasOwn(value, 'directory') && !isNonBlankString(value.directory)) {
    errors.push(`${label}: "directory" must be a nonblank string`);
  }
  const overlays = collectOpenApiOverlays(value, label, errors);
  if (isNonBlankString(value.source)) {
    out.push({ source: value.source, overlays, label });
  }
}

function collectOpenApiOverlays(value, label, errors) {
  const overlays = [];
  if (!Object.hasOwn(value, 'overlays')) return overlays;
  if (!Array.isArray(value.overlays)) {
    errors.push(`${label}: "overlays" must be an array of nonblank strings`);
    return overlays;
  }
  value.overlays.forEach((ov, idx) => {
    if (!isNonBlankString(ov)) {
      errors.push(`${label}.overlays[${idx}]: overlay path must be a nonblank string`);
    } else {
      overlays.push(ov);
    }
  });
  return overlays;
}

function recordNavPage(pageRef, label, referencedPages, errors) {
  if (!isNonBlankString(pageRef)) {
    errors.push(`${label}: page reference must be a nonblank string`);
    return;
  }
  if (hasParentTraversal(pageRef)) {
    errors.push(`${label}: page reference "${pageRef}" must not contain ".." traversal`);
    return;
  }
  const normalized = pageRef.replace(/^\/+/, '');
  if (normalized === '') {
    errors.push(`${label}: page reference "${pageRef}" is empty`);
    return;
  }
  referencedPages.add(normalized);
}

function walkNavPageEntries(pages, label, tabGroupNames, ctx) {
  if (!Array.isArray(pages) || pages.length === 0) {
    ctx.errors.push(`${label}: must be a non-empty array`);
    return;
  }
  pages.forEach((entry, idx) => {
    if (typeof entry === 'string') {
      recordNavPage(entry, `${label}[${idx}]`, ctx.referencedPages, ctx.errors);
    } else if (isPlainObject(entry)) {
      walkNavGroup(entry, `${label}[${idx}]`, tabGroupNames, ctx);
    } else {
      ctx.errors.push(`${label}[${idx}]: must be a page string or nested group object`);
    }
  });
}

function claimGroupName(name, label, tabGroupNames, errors) {
  if (!isNonBlankString(name)) {
    errors.push(`${label}: "group" must be a nonblank string`);
    return;
  }
  if (tabGroupNames.has(name)) {
    errors.push(`${label}: duplicate group name "${name}" in tab`);
    return;
  }
  tabGroupNames.add(name);
}

function checkBooleanProp(obj, key, label, errors) {
  if (
    Object.hasOwn(obj, key) &&
    typeof Object.getOwnPropertyDescriptor(obj, key)?.value !== 'boolean'
  ) {
    errors.push(`${label}: "${key}" must be a boolean`);
  }
}

function walkNavGroup(groupObj, label, tabGroupNames, ctx) {
  if (!isPlainObject(groupObj)) {
    ctx.errors.push(`${label}: group must be an object`);
    return;
  }
  checkUnknownKeys(groupObj, ALLOWED_GROUP_KEYS, label, ctx.errors);
  claimGroupName(groupObj.group, label, tabGroupNames, ctx.errors);
  checkBooleanProp(groupObj, 'hidden', label, ctx.errors);

  const hasRoot = Object.hasOwn(groupObj, 'root');
  const hasOpenApi = Object.hasOwn(groupObj, 'openapi');
  const hasPages = Object.hasOwn(groupObj, 'pages');
  if (hasRoot) recordNavPage(groupObj.root, `${label}.root`, ctx.referencedPages, ctx.errors);
  if (hasOpenApi) {
    collectOpenApiSpec(groupObj.openapi, `${label}.openapi`, ctx.openapiRefs, ctx.errors);
  }
  if (hasPages) walkNavPageEntries(groupObj.pages, `${label}.pages`, tabGroupNames, ctx);
  if (!hasRoot && !hasOpenApi && !hasPages) {
    ctx.errors.push(`${label}: group must not be empty`);
  }
}

function walkNavProduct(prod, pLabel, seenProducts, tabGroupNames, ctx) {
  if (!isPlainObject(prod)) {
    ctx.errors.push(`${pLabel}: product must be an object`);
    return;
  }
  checkUnknownKeys(prod, ALLOWED_PRODUCT_KEYS, pLabel, ctx.errors);
  if (!isNonBlankString(prod.product)) {
    ctx.errors.push(`${pLabel}: "product" must be a nonblank string`);
  } else if (seenProducts.has(prod.product)) {
    ctx.errors.push(`${pLabel}: duplicate product name "${prod.product}" in tab`);
  } else {
    seenProducts.add(prod.product);
  }
  const hasProdPages = Object.hasOwn(prod, 'pages');
  const hasProdGroups = Object.hasOwn(prod, 'groups');
  if (hasProdPages === hasProdGroups) {
    ctx.errors.push(`${pLabel}: must specify exactly one of "pages" or "groups"`);
    return;
  }
  if (hasProdPages) {
    walkNavPageEntries(prod.pages, `${pLabel}.pages`, tabGroupNames, ctx);
    return;
  }
  if (!Array.isArray(prod.groups) || prod.groups.length === 0) {
    ctx.errors.push(`${pLabel}: "groups" must be a non-empty array`);
    return;
  }
  prod.groups.forEach((grp, gIdx) => {
    walkNavGroup(grp, `${pLabel}.groups[${gIdx}]`, tabGroupNames, ctx);
  });
}

function walkProductGroups(tabObj, tLabel, localGroupNames, ctx) {
  if (tabObj.hidden === true) {
    ctx.errors.push(`${tLabel}: tab with "productGroups" must not set "hidden": true`);
  }
  const hasRootPages = Array.isArray(tabObj.pages) && tabObj.pages.length > 0;
  const hasRootGroups = Array.isArray(tabObj.groups) && tabObj.groups.length > 0;
  if (!hasRootPages && !hasRootGroups) {
    ctx.errors.push(
      `${tLabel}: tab with "productGroups" must also have tab-root "pages" or "groups"`,
    );
  }
  if (!Array.isArray(tabObj.productGroups) || tabObj.productGroups.length === 0) {
    ctx.errors.push(`${tLabel}: "productGroups" must be a non-empty array`);
    return;
  }
  const seenProducts = new Set();
  tabObj.productGroups.forEach((pg, pgIdx) => {
    const pgLabel = `${tLabel}.productGroups[${pgIdx}]`;
    if (!isPlainObject(pg)) {
      ctx.errors.push(`${pgLabel}: product group must be an object`);
      return;
    }
    checkUnknownKeys(pg, ALLOWED_PRODUCT_GROUP_KEYS, pgLabel, ctx.errors);
    claimGroupName(pg.group, pgLabel, localGroupNames, ctx.errors);
    if (!Array.isArray(pg.products) || pg.products.length === 0) {
      ctx.errors.push(`${pgLabel}: "products" must be a non-empty array`);
      return;
    }
    pg.products.forEach((prod, pIdx) => {
      walkNavProduct(prod, `${pgLabel}.products[${pIdx}]`, seenProducts, localGroupNames, ctx);
    });
  });
}

function walkNavTab(tabObj, tLabel, seenTabs, ctx) {
  if (!isPlainObject(tabObj)) {
    ctx.errors.push(`${tLabel}: tab must be an object`);
    return;
  }
  checkUnknownKeys(tabObj, ALLOWED_TAB_KEYS, tLabel, ctx.errors);
  if (!isNonBlankString(tabObj.tab)) {
    ctx.errors.push(`${tLabel}: "tab" must be a nonblank string`);
  } else if (seenTabs.has(tabObj.tab)) {
    ctx.errors.push(`${tLabel}: duplicate tab name "${tabObj.tab}"`);
  } else {
    seenTabs.add(tabObj.tab);
  }
  checkBooleanProp(tabObj, 'hidden', tLabel, ctx.errors);
  const localGroupNames = new Set();
  const hasOpenApi = Object.hasOwn(tabObj, 'openapi');
  const hasPages = Object.hasOwn(tabObj, 'pages');
  const hasGroups = Object.hasOwn(tabObj, 'groups');
  const hasProductGroups = Object.hasOwn(tabObj, 'productGroups');
  if (hasPages && hasGroups) {
    ctx.errors.push(`${tLabel}: tab must not specify both "pages" and "groups"`);
  }
  if (hasOpenApi) {
    collectOpenApiSpec(tabObj.openapi, `${tLabel}.openapi`, ctx.openapiRefs, ctx.errors);
  }
  if (hasProductGroups) walkProductGroups(tabObj, tLabel, localGroupNames, ctx);
  if (hasPages) walkNavPageEntries(tabObj.pages, `${tLabel}.pages`, localGroupNames, ctx);
  if (hasGroups) {
    if (!Array.isArray(tabObj.groups) || tabObj.groups.length === 0) {
      ctx.errors.push(`${tLabel}: "groups" must be a non-empty array`);
    } else {
      tabObj.groups.forEach((grp, gIdx) => {
        walkNavGroup(grp, `${tLabel}.groups[${gIdx}]`, localGroupNames, ctx);
      });
    }
  }
  if (!hasOpenApi && !hasPages && !hasGroups && !hasProductGroups) {
    ctx.errors.push(`${tLabel}: tab must not be empty`);
  }
}

function traverseNavigation(docsJson, errors) {
  const ctx = { referencedPages: new Set(), openapiRefs: [], errors };
  if (isPlainObject(docsJson.api) && Object.hasOwn(docsJson.api, 'openapi')) {
    collectOpenApiSpec(docsJson.api.openapi, 'docs.json api.openapi', ctx.openapiRefs, errors);
  }
  const nav = docsJson.navigation;
  checkUnknownKeys(nav, ALLOWED_NAV_ROOT_KEYS, 'docs.json navigation', errors);
  if (!Array.isArray(nav.tabs) || nav.tabs.length === 0) {
    errors.push('docs.json navigation: "tabs" must be a non-empty array');
    return ctx;
  }
  const seenTabs = new Set();
  nav.tabs.forEach((tabObj, tIdx) => {
    walkNavTab(tabObj, `docs.json navigation.tabs[${tIdx}]`, seenTabs, ctx);
  });
  return ctx;
}

function inventoryDocsFiles(dir, docsAbs, repoAbs, inventory, symlinkedRels, errors) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch (err) {
    errors.push(`${toPosixRel(docsAbs, dir) || '.'}: could not read directory (${err.message})`);
    return;
  }
  for (const name of entries) {
    const full = path.join(dir, name);
    const rel = toPosixRel(docsAbs, full);
    const st = lstatSafe(full);
    if (!st) {
      errors.push(`${rel}: could not stat entry`);
      continue;
    }
    if (st.isSymbolicLink()) {
      symlinkedRels.add(rel);
      errors.push(`${rel}: symlinks are not allowed inside docs directory`);
      continue;
    }
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(name)) continue;
      inventoryDocsFiles(full, docsAbs, repoAbs, inventory, symlinkedRels, errors);
      continue;
    }
    if (!st.isFile()) continue;
    const repoRel = toPosixRel(repoAbs, full);
    try {
      const raw = fs.readFileSync(full, 'utf8');
      inventory.set(rel, {
        rel,
        repoRel,
        text: normalizeText(raw),
        isSnippet: rel.startsWith('snippets/'),
      });
    } catch (err) {
      errors.push(`${repoRel}: could not read file (${err.message})`);
    }
  }
}

function resolveDocsEntry(rawPath, label, kind, inventory, symlinkedRels, errors) {
  if (hasParentTraversal(rawPath)) {
    errors.push(`${label}: ${kind} path "${rawPath}" must not contain ".." traversal`);
    return null;
  }
  const rel = path.posix.normalize(rawPath.replaceAll('\\', '/').replace(/^\/+/, ''));
  if (rel === '.') {
    errors.push(`${label}: ${kind} path "${rawPath}" escapes docs directory`);
    return null;
  }
  if (symlinkedRels.has(rel)) return null;
  const entry = inventory.get(rel);
  if (!entry) {
    errors.push(`${label}: ${kind} file "${rawPath}" does not exist`);
    return null;
  }
  return entry;
}

function recordOpenApiRoutes(entry, parsedSpecRels, openApiRoutes, errors) {
  if (parsedSpecRels.has(entry.rel)) return;
  parsedSpecRels.add(entry.rel);
  const spec = parseJsonObject(entry.text, entry.rel, errors);
  if (!spec || !isPlainObject(spec.paths)) return;
  for (const apiPath of Object.keys(spec.paths)) {
    const clean = apiPath.replace(/^\/+/, '').replace(/\/+$/, '');
    if (clean) openApiRoutes.add(clean);
  }
}

function validateOpenApiAndOverlays(openapiRefs, inventory, symlinkedRels, errors) {
  const openApiRoutes = new Set();
  const parsedSpecRels = new Set();
  const overlayRels = new Set();

  for (const ref of openapiRefs) {
    const specEntry = resolveDocsEntry(
      ref.source,
      ref.label,
      'OpenAPI',
      inventory,
      symlinkedRels,
      errors,
    );
    if (specEntry) recordOpenApiRoutes(specEntry, parsedSpecRels, openApiRoutes, errors);
    for (let idx = 0; idx < ref.overlays.length; idx++) {
      const ovRel = ref.overlays.at(idx);
      const ovLabel = `${ref.label}.overlays[${idx}]`;
      const ovEntry = resolveDocsEntry(ovRel, ovLabel, 'overlay', inventory, symlinkedRels, errors);
      if (!ovEntry) continue;
      overlayRels.add(ovEntry.rel);
      const doc = parseStrictYaml(ovEntry.text, ovEntry.rel, 1, errors);
      if (doc) validateOverlayDocument(doc, ovLabel, errors);
    }
  }

  return {
    openApiRoutes,
    openApiCount: parsedSpecRels.size,
    overlayCount: overlayRels.size,
  };
}

function validateOverlayDocument(doc, ovLabel, errors) {
  if (typeof doc.overlay !== 'string' || !OVERLAY_VERSION_RE.test(doc.overlay)) {
    errors.push(`${ovLabel}: "overlay" must match 1.0.x (got "${String(doc.overlay)}")`);
  }
  if (!isPlainObject(doc.info)) {
    errors.push(`${ovLabel}: "info" must be a mapping with non-empty "title" and "version"`);
  } else {
    if (!isNonBlankString(doc.info.title)) {
      errors.push(`${ovLabel}: "info.title" must be a non-empty string`);
    }
    if (!isNonBlankString(doc.info.version)) {
      errors.push(`${ovLabel}: "info.version" must be a non-empty string`);
    }
  }
  if (!Array.isArray(doc.actions) || doc.actions.length === 0) {
    errors.push(`${ovLabel}: "actions" must be a non-empty list`);
    return;
  }
  doc.actions.forEach((action, aIdx) => {
    validateOverlayAction(action, `${ovLabel} actions[${aIdx}]`, errors);
  });
}

function validateOverlayAction(action, aLabel, errors) {
  if (!isPlainObject(action)) {
    errors.push(`${aLabel}: action must be a mapping`);
    return;
  }
  checkUnknownKeys(action, ALLOWED_OVERLAY_ACTION_KEYS, aLabel, errors);
  if (action.target !== '$.servers[0]') {
    errors.push(
      `${aLabel}: DoorKing server overlay must target "$.servers[0]" (got "${String(action.target)}")`,
    );
    return;
  }
  if (!isPlainObject(action.update)) {
    errors.push(`${aLabel}: "update" must be a mapping with url "${SERVER_OVERLAY_URL}"`);
    return;
  }
  if (action.update.url !== SERVER_OVERLAY_URL) {
    errors.push(`${aLabel}: DoorKing server overlay update.url must be "${SERVER_OVERLAY_URL}"`);
  }
}

function decodeFragment(rawFragment) {
  try {
    return decodeURIComponent(rawFragment);
  } catch {
    return rawFragment;
  }
}

function checkFragment(fragment, rawRef, contextLabel, anchors, errors) {
  if (!anchors || !anchors.has(decodeFragment(fragment))) {
    errors.push(`${contextLabel}: broken anchor link "${rawRef}"`);
  }
}

function validateLinkRef(rawRef, contextLabel, currentPageAnchors, linkCtx) {
  const { errors } = linkCtx;
  if (rawRef === '') {
    errors.push(`${contextLabel}: link target must not be empty`);
    return;
  }
  if (ALLOWED_EXTERNAL_SCHEME_RE.test(rawRef)) return;
  if (rawRef.startsWith('#')) {
    const fragment = rawRef.slice(1);
    if (!fragment || !currentPageAnchors) {
      errors.push(`${contextLabel}: broken anchor link "${rawRef}"`);
      return;
    }
    checkFragment(fragment, rawRef, contextLabel, currentPageAnchors, errors);
    return;
  }
  if (!rawRef.startsWith('/') || rawRef.startsWith('//')) {
    errors.push(
      `${contextLabel}: link "${rawRef}" must be root-relative, #fragment, or http/https/mailto`,
    );
    return;
  }
  validateInternalLink(rawRef, contextLabel, linkCtx);
}

function validateInternalLink(rawRef, contextLabel, linkCtx) {
  const { pageAnchorsByKey, inventory, referencedPages, openApiRoutes, errors } = linkCtx;
  const hashIdx = rawRef.indexOf('#');
  const noHash = hashIdx === -1 ? rawRef : rawRef.slice(0, hashIdx);
  const fragment = hashIdx === -1 ? '' : rawRef.slice(hashIdx + 1);
  const rel = noHash.split('?').at(0).replace(/^\/+/, '');
  if (hasParentTraversal(rel)) {
    errors.push(`${contextLabel}: internal link "${rawRef}" must not contain ".." traversal`);
    return;
  }
  if (rel.toLowerCase().endsWith('.mdx')) {
    errors.push(`${contextLabel}: internal link "${rawRef}" must not end with ".mdx"`);
    return;
  }
  if (rel === '') {
    if (referencedPages.size === 0) {
      errors.push(`${contextLabel}: internal link "${rawRef}" could not resolve to a page`);
    } else if (fragment) {
      checkFragment(fragment, rawRef, contextLabel, pageAnchorsByKey.get('index'), errors);
    }
    return;
  }
  if (VIRTUAL_ROUTES.has(rel)) return;
  const trimmedRel = rel.replace(/\/+$/, '');
  const mdKey = rel.endsWith('.md') ? rel.slice(0, -3).replace(/\/+$/, '') : '';
  const targetKey =
    mdKey && referencedPages.has(mdKey)
      ? mdKey
      : referencedPages.has(trimmedRel)
        ? trimmedRel
        : referencedPages.has(`${trimmedRel}/index`)
          ? `${trimmedRel}/index`
          : null;
  if (targetKey) {
    if (fragment) {
      checkFragment(fragment, rawRef, contextLabel, pageAnchorsByKey.get(targetKey), errors);
    }
    return;
  }
  if (openApiRoutes.has(trimmedRel) || inventory.has(rel)) return;
  errors.push(`${contextLabel}: broken internal link or asset "${rawRef}"`);
}

function walkDocsJsonHrefs(node, label, linkCtx) {
  if (Array.isArray(node)) {
    node.forEach((item, idx) => walkDocsJsonHrefs(item, `${label}[${idx}]`, linkCtx));
    return;
  }
  if (!isPlainObject(node)) return;
  for (const [key, value] of Object.entries(node)) {
    const childLabel = `${label}.${key}`;
    if (key === 'href') {
      if (typeof value !== 'string') {
        linkCtx.errors.push(`${childLabel}: "href" must be a string`);
      } else {
        validateLinkRef(value, childLabel, null, linkCtx);
      }
    } else if (typeof value === 'object' && value !== null) {
      walkDocsJsonHrefs(value, childLabel, linkCtx);
    }
  }
}

function validateContext7Json(repoAbs, rawText, errors) {
  if (rawText === null) return;
  const ctx = parseJsonObject(rawText, 'context7.json', errors);
  if (ctx === null) return;
  checkUnknownKeys(ctx, ALLOWED_CONTEXT7_KEYS, 'context7.json', errors);

  if (ctx.$schema !== CONTEXT7_SCHEMA_URL) {
    errors.push(`context7.json: "$schema" must be "${CONTEXT7_SCHEMA_URL}"`);
  }
  checkBoundedString(ctx, 'projectTitle', 1, 100, errors);
  checkBoundedString(ctx, 'description', 10, 500, errors);
  checkBoundedString(ctx, 'branch', 1, 100, errors);

  if (Object.hasOwn(ctx, 'folders')) {
    const ok = checkStringArray(ctx.folders, 'context7.json folders', 50, true, null, errors);
    if (ok) checkContext7Folders(ctx.folders, repoAbs, errors);
  }
  if (Object.hasOwn(ctx, 'excludeFolders')) {
    checkStringArray(ctx.excludeFolders, 'context7.json excludeFolders', 50, true, null, errors);
  }
  if (Object.hasOwn(ctx, 'excludeFiles')) {
    checkStringArray(
      ctx.excludeFiles,
      'context7.json excludeFiles',
      100,
      true,
      EXCLUDE_FILE_RE,
      errors,
    );
  }
  if (Object.hasOwn(ctx, 'includeExtensions')) {
    checkStringArray(
      ctx.includeExtensions,
      'context7.json includeExtensions',
      10,
      true,
      INCLUDE_EXT_RE,
      errors,
    );
  }
  if (Object.hasOwn(ctx, 'rules')) {
    checkStringArray(ctx.rules, 'context7.json rules', 50, false, null, errors);
  }

  const hasUrl = Object.hasOwn(ctx, 'url');
  const hasPubKey = Object.hasOwn(ctx, 'public_key');
  if (hasUrl !== hasPubKey) {
    errors.push('context7.json: "url" and "public_key" must always be provided together');
  }
  if (hasUrl) checkContext7Url(ctx.url, errors);
  if (hasPubKey) checkBoundedString(ctx, 'public_key', 1, 100, errors);
}

function checkContext7Folders(folders, repoAbs, errors) {
  for (const folder of folders) {
    if (hasParentTraversal(folder)) {
      errors.push(`context7.json folders: "${folder}" must not contain ".." traversal`);
      continue;
    }
    const resolved = path.resolve(repoAbs, folder);
    const st = isInsideDir(repoAbs, resolved) ? lstatSafe(resolved) : null;
    if (!st || !st.isDirectory()) {
      errors.push(`context7.json folders: "${folder}" does not exist on disk`);
    }
  }
}

function checkContext7Url(urlVal, errors) {
  if (typeof urlVal !== 'string' || urlVal.length < 1 || urlVal.length > 500) {
    errors.push('context7.json: "url" must be a string of length 1..500');
    return;
  }
  try {
    const parsed = new URL(urlVal);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      errors.push('context7.json: "url" must use http or https scheme');
    }
  } catch {
    errors.push('context7.json: "url" must be a valid absolute URI');
  }
}

function checkBoundedString(obj, key, minLen, maxLen, errors) {
  if (!Object.hasOwn(obj, key)) return;
  const val = Object.getOwnPropertyDescriptor(obj, key)?.value;
  if (typeof val !== 'string' || val.length < minLen || val.length > maxLen) {
    errors.push(`context7.json: "${key}" must be a string of length ${minLen}..${maxLen}`);
  }
}

function checkStringArray(value, label, maxItems, requireUnique, pattern, errors) {
  if (!Array.isArray(value)) {
    errors.push(`${label}: must be an array`);
    return false;
  }
  if (value.length > maxItems) {
    errors.push(`${label}: exceeds maximum of ${maxItems} items (got ${value.length})`);
  }
  const seen = new Set();
  let allValid = true;
  value.forEach((item, idx) => {
    if (typeof item !== 'string' || item.length < 1 || item.length > 255) {
      errors.push(`${label}[${idx}]: must be a string of length 1..255`);
      allValid = false;
      return;
    }
    if (pattern && !pattern.test(item)) {
      errors.push(`${label}[${idx}]: "${item}" does not match required format`);
      allValid = false;
    }
    if (!requireUnique) return;
    if (seen.has(item)) {
      errors.push(`${label}[${idx}]: duplicate entry "${item}"`);
      allValid = false;
    } else {
      seen.add(item);
    }
  });
  return allValid;
}

function loadLocalPrivacyPatterns(errors, warnings) {
  const explicitFile = process.env.DOORKING_PRIVACY_PATTERNS;
  const file = explicitFile
    ? path.resolve(explicitFile)
    : path.join(os.homedir(), '.config/doorking-privacy-patterns.local.json');
  let rawText;
  try {
    rawText = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (!explicitFile && err.code === 'ENOENT') return [];
    errors.push(`local privacy config "${file}" could not be read (${err.message})`);
    return [];
  }
  let raw;
  try {
    raw = JSON.parse(rawText);
  } catch (err) {
    errors.push(`local privacy config "${file}" contains invalid JSON (${err.message})`);
    return [];
  }
  if (!isPlainObject(raw) || !Array.isArray(raw.patterns)) {
    errors.push(`local privacy config "${file}" must contain a "patterns" array`);
    return [];
  }
  const literals = [];
  raw.patterns.forEach((p, idx) => {
    if (!isPlainObject(p) || !isNonBlankString(p.label) || !isNonBlankString(p.match)) {
      errors.push(
        `local privacy config "${file}" patterns[${idx}] must have non-empty string "label" and "match"`,
      );
      return;
    }
    if (Object.hasOwn(p, 'regex') && typeof p.regex !== 'boolean') {
      errors.push(`local privacy config "${file}" patterns[${idx}] "regex" must be a boolean`);
      return;
    }
    if (p.regex) {
      warnings.push(
        `local privacy pattern "${p.label}" uses regex mode (skipped here; enforced by workspace guards)`,
      );
      return;
    }
    literals.push({ label: p.label, lower: p.match.toLowerCase() });
  });
  return literals;
}

function scanTextForCredentials(content, displayPath, localLiterals, errors) {
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines.at(i);
    for (const pat of CREDENTIAL_PATTERNS) {
      if (pat.re.test(line)) {
        errors.push(`${displayPath}:${i + 1}: potential secret detected (${pat.label})`);
      }
    }
    if (localLiterals.length === 0) continue;
    const lower = line.toLowerCase();
    for (const lit of localLiterals) {
      if (lower.includes(lit.lower)) {
        errors.push(`${displayPath}:${i + 1}: matched local privacy pattern (${lit.label})`);
      }
    }
  }
}

function detectDocsDir(repoAbs) {
  if (fs.existsSync(path.join(repoAbs, 'docs7', 'docs.json'))) return 'docs7';
  if (fs.existsSync(path.join(repoAbs, 'docs.json'))) return '.';
  return 'docs7';
}

function resolveValidatedDirs(repoRoot, docsDir, errors) {
  let repoAbs;
  try {
    repoAbs = fs.realpathSync(path.resolve(repoRoot));
  } catch (err) {
    errors.push(`repoRoot "${repoRoot}" could not be resolved (${err.message})`);
    return null;
  }
  const resolvedDocsDir = docsDir ?? detectDocsDir(repoAbs);
  const docsAbs = path.resolve(repoAbs, resolvedDocsDir);
  if (!isInsideDir(repoAbs, docsAbs)) {
    errors.push(`docsDir "${resolvedDocsDir}" escapes repository root`);
    return null;
  }
  const docsStat = lstatSafe(docsAbs);
  if (!docsStat || !docsStat.isDirectory() || docsStat.isSymbolicLink()) {
    const reason = docsStat?.isSymbolicLink()
      ? 'must not be or traverse a symlink'
      : 'does not exist or is not a directory';
    errors.push(`docsDir "${resolvedDocsDir}" ${reason}`);
    return null;
  }
  if (fs.realpathSync(docsAbs) !== docsAbs) {
    errors.push(`docsDir "${resolvedDocsDir}" must not be or traverse a symlink`);
    return null;
  }
  return { repoAbs, docsAbs, resolvedDocsDir };
}

function readRootRegularFile(abs, label, required, errors) {
  const st = lstatSafe(abs);
  if (!st) {
    if (required) errors.push(`${label}: required file missing at repository root`);
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    errors.push(`${label}: must be a regular file (symlinks are not allowed)`);
    return null;
  }
  try {
    return fs.readFileSync(abs, 'utf8');
  } catch (err) {
    errors.push(`${label}: could not read file (${err.message})`);
    return null;
  }
}

export function validateDocs7Site({ repoRoot = process.cwd(), docsDir } = {}) {
  const errors = [];
  const warnings = [];
  const dirs = resolveValidatedDirs(repoRoot, docsDir, errors);
  if (!dirs) {
    return { ok: false, errors, warnings, stats: emptyStats(docsDir ?? 'docs7') };
  }
  const { repoAbs, docsAbs, resolvedDocsDir } = dirs;

  const localLiterals = loadLocalPrivacyPatterns(errors, warnings);
  const inventory = new Map();
  const symlinkedRels = new Set();
  inventoryDocsFiles(docsAbs, docsAbs, repoAbs, inventory, symlinkedRels, errors);

  const sortedEntries = [...inventory.values()].sort((a, b) =>
    a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0,
  );
  let scannedCount = inventory.size;
  for (const entry of sortedEntries) {
    scanTextForCredentials(entry.text, entry.repoRel, localLiterals, errors);
  }

  let context7Raw = null;
  const ctxAbs = path.join(repoAbs, 'context7.json');
  const ctxEntry = docsAbs === repoAbs ? inventory.get('context7.json') : null;
  if (ctxEntry) {
    context7Raw = ctxEntry.text;
  } else if (!symlinkedRels.has('context7.json') || docsAbs !== repoAbs) {
    context7Raw = readRootRegularFile(ctxAbs, 'context7.json', true, errors);
    if (context7Raw !== null) {
      scannedCount++;
      scanTextForCredentials(context7Raw, 'context7.json', localLiterals, errors);
    }
  }

  const readmeAbs = path.join(repoAbs, 'README.md');
  const readmeAlreadyHandled =
    docsAbs === repoAbs && (inventory.has('README.md') || symlinkedRels.has('README.md'));
  if (!readmeAlreadyHandled) {
    const readmeRaw = readRootRegularFile(readmeAbs, 'README.md', false, errors);
    if (readmeRaw !== null) {
      scannedCount++;
      scanTextForCredentials(readmeRaw, 'README.md', localLiterals, errors);
    }
  }

  const docsJsonEntry = inventory.get('docs.json');
  let docsJson = null;
  if (docsJsonEntry) {
    docsJson = parseJsonObject(docsJsonEntry.text, 'docs.json', errors);
  } else if (!symlinkedRels.has('docs.json')) {
    errors.push('docs.json: could not read file (missing)');
  }

  let referencedPages = new Set();
  let openApiRoutes = new Set();
  let openApiCount = 0;
  let overlayCount = 0;
  if (docsJson && validateDocsJsonBaseline(docsJson, inventory, symlinkedRels, errors)) {
    const nav = traverseNavigation(docsJson, errors);
    referencedPages = nav.referencedPages;
    const oa = validateOpenApiAndOverlays(nav.openapiRefs, inventory, symlinkedRels, errors);
    openApiRoutes = oa.openApiRoutes;
    openApiCount = oa.openApiCount;
    overlayCount = oa.overlayCount;
  }

  for (const pageKey of referencedPages) {
    const pageRel = `${pageKey}.mdx`;
    if (!inventory.has(pageRel) && !symlinkedRels.has(pageRel)) {
      errors.push(`navigation: missing page "${pageRel}"`);
    }
  }

  const pageAnchorsByKey = new Map();
  const parsedMdx = [];
  let pageCount = 0;
  for (const entry of sortedEntries) {
    if (!entry.rel.endsWith('.mdx')) continue;
    if (!entry.isSnippet) {
      pageCount++;
      const key = entry.rel.slice(0, -4);
      if (!referencedPages.has(key)) {
        errors.push(`orphan page: "${entry.rel}" is not referenced in docs.json navigation`);
      }
      const result = parseAndValidateMdx(entry, errors);
      pageAnchorsByKey.set(key, result.anchors);
      parsedMdx.push(result);
      continue;
    }
    parsedMdx.push(parseAndValidateMdx(entry, errors));
  }

  const linkCtx = { pageAnchorsByKey, inventory, referencedPages, openApiRoutes, errors };
  if (isPlainObject(docsJson)) {
    walkDocsJsonHrefs(docsJson, 'docs.json', linkCtx);
  }
  for (const page of parsedMdx) {
    for (const link of page.links) {
      validateLinkRef(link.target, `${page.rel}:${link.line}`, page.anchors, linkCtx);
    }
  }

  validateContext7Json(repoAbs, context7Raw, errors);

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    stats: {
      docsDir: resolvedDocsDir,
      pages: pageCount,
      referencedPages: referencedPages.size,
      openapiFiles: openApiCount,
      overlayFiles: overlayCount,
      scannedFiles: scannedCount,
    },
  };
}

function runCli() {
  let values;
  try {
    ({ values } = parseArgs({
      args: process.argv.slice(2),
      options: {
        'docs-dir': { type: 'string' },
        'repo-root': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    console.error('Usage: node scripts/validate-docs7.mjs [--docs-dir <dir>] [--repo-root <dir>]');
    process.exit(1);
  }
  if (values.help) {
    console.log('Usage: node scripts/validate-docs7.mjs [--docs-dir <dir>] [--repo-root <dir>]');
    return;
  }
  const result = validateDocs7Site({
    repoRoot: values['repo-root'] ?? process.cwd(),
    docsDir: values['docs-dir'],
  });
  for (const w of result.warnings) console.warn(`WARN: ${w}`);
  if (!result.ok) {
    for (const e of result.errors) console.error(`FAIL: ${e}`);
    console.error(
      `Docs7 validation failed with ${result.errors.length} error(s) (docsDir=${result.stats.docsDir}).`,
    );
    process.exit(1);
  }
  console.log(
    `PASS: Docs7 site valid (docsDir=${result.stats.docsDir}, pages=${result.stats.pages}, openapi=${result.stats.openapiFiles}, overlays=${result.stats.overlayFiles}, scanned=${result.stats.scannedFiles}).`,
  );
}

if (import.meta.main) {
  runCli();
}
