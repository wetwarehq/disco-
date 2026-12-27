export interface HtmlToMarkdownResult {
  title: string;
  markdown: string;
  links: string[];
}

type HtmlNode = HtmlElement | HtmlText;

interface HtmlElement {
  kind: 'element';
  tag: string;
  attributes: Map<string, string>;
  children: HtmlNode[];
}

interface HtmlText {
  kind: 'text';
  value: string;
}

interface RenderContext {
  base: URL;
  links: string[];
  title: string;
  firstHeading: string;
  inHeading: boolean;
  heading?: HtmlElement;
}

const REMOVED_ELEMENTS = new Set([
  'script',
  'style',
  'noscript',
  'svg',
  'template',
  'nav',
  'header',
  'footer',
  'aside',
  'form',
  'iframe',
]);

const VOID_ELEMENTS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'textarea', 'title']);

const HEAD_CONTENT_ELEMENTS = new Set([
  'base',
  'link',
  'meta',
  'title',
  'style',
  'script',
  'noscript',
  'template',
  'html',
  'head',
]);

const PARAGRAPH_CLOSING_ELEMENTS = new Set([
  'address',
  'article',
  'body',
  'blockquote',
  'dd',
  'details',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'ul',
]);

const NAMED_ENTITIES = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['nbsp', '\u00a0'],
  ['copy', '©'],
  ['reg', '®'],
  ['hellip', '…'],
  ['mdash', '—'],
  ['ndash', '–'],
  ['lsquo', '‘'],
  ['rsquo', '’'],
  ['ldquo', '“'],
  ['rdquo', '”'],
]);

export function htmlToMarkdown(html: string, baseUrl: string): HtmlToMarkdownResult {
  const base = new URL(baseUrl);
  const root = parseHtml(html);
  const context: RenderContext = { base, links: [], title: '', firstHeading: '', inHeading: false };
  collectMetadata(root, context);
  const markdown = cleanMarkdown(renderChildren(root.children, context));

  return {
    title: context.title || context.firstHeading || base.hostname,
    markdown,
    links: context.links,
  };
}

function parseHtml(html: string): HtmlElement {
  const root: HtmlElement = { kind: 'element', tag: '', attributes: new Map(), children: [] };
  const stack = [root];
  let cursor = 0;
  let textStart = 0;

  while (cursor < html.length) {
    const open = html.indexOf('<', cursor);
    if (open < 0) break;

    const next = html.charCodeAt(open + 1);
    const isMarkup = isAsciiLetter(next) || next === 47 || next === 33 || next === 63;
    if (!isMarkup) {
      cursor = open + 1;
      continue;
    }

    appendText(stack[stack.length - 1]!, html.slice(textStart, open));

    if (html.startsWith('<!--', open)) {
      const close = html.indexOf('-->', open + 4);
      if (close < 0) return root;
      cursor = close + 3;
      textStart = cursor;
      continue;
    }

    if (html.startsWith('<![CDATA[', open)) {
      const close = html.indexOf(']]>', open + 9);
      if (close < 0) return root;
      cursor = close + 3;
      textStart = cursor;
      continue;
    }

    let nameStart = open + 1;
    let closing = false;
    if (html.charCodeAt(nameStart) === 47) {
      closing = true;
      nameStart += 1;
      while (nameStart < html.length && isHtmlWhitespace(html.charCodeAt(nameStart))) nameStart += 1;
    }
    if (html.charCodeAt(nameStart) === 33 || html.charCodeAt(nameStart) === 63) {
      const end = findTagEnd(html, nameStart + 1);
      if (end < 0) return root;
      cursor = end + 1;
      textStart = cursor;
      continue;
    }

    let nameEnd = nameStart;
    while (nameEnd < html.length && isTagNameCharacter(html.charCodeAt(nameEnd))) nameEnd += 1;
    if (nameEnd === nameStart) {
      cursor = open + 1;
      continue;
    }

    const end = findTagEnd(html, nameEnd);
    if (end < 0) {
      appendText(stack[stack.length - 1]!, html.slice(open));
      return root;
    }

    const tag = html.slice(nameStart, nameEnd).toLowerCase();
    if (closing) {
      for (let index = stack.length - 1; index > 0; index -= 1) {
        if (stack[index]!.tag === tag) {
          stack.length = index;
          break;
        }
      }
    } else {
      applyImpliedEndTags(stack, tag);
      const slash = selfClosingSlash(html, end);
      const attributes = parseAttributes(html, nameEnd, slash < 0 ? end : slash);
      const element: HtmlElement = { kind: 'element', tag, attributes, children: [] };
      stack[stack.length - 1]!.children.push(element);
      if (slash < 0 && !VOID_ELEMENTS.has(tag)) {
        stack.push(element);
        if (RAW_TEXT_ELEMENTS.has(tag)) {
          const rawStart = end + 1;
          const close = findRawTextClose(html, rawStart, tag);
          if (close < 0) {
            appendText(element, html.slice(rawStart));
            return root;
          }
          const closeEnd = findTagEnd(html, close + tag.length + 2);
          if (closeEnd < 0) {
            appendText(element, html.slice(rawStart));
            return root;
          }
          appendText(element, html.slice(rawStart, close));
          stack.pop();
          cursor = closeEnd + 1;
          textStart = cursor;
          continue;
        }
      }
    }

    cursor = end + 1;
    textStart = cursor;
  }

  appendText(stack[stack.length - 1]!, html.slice(textStart));
  return root;
}

function applyImpliedEndTags(stack: HtmlElement[], tag: string): void {
  if (!HEAD_CONTENT_ELEMENTS.has(tag)) closeOpenHead(stack);
  if (PARAGRAPH_CLOSING_ELEMENTS.has(tag)) closeOpenElement(stack, new Set(['p']));
  if (tag === 'li') closeOpenElementInScope(stack, new Set(['li']), new Set(['ul', 'ol']));
  if (tag === 'td' || tag === 'th') closeOpenElementInScope(stack, new Set(['td', 'th']), new Set(['tr']));
  if (tag === 'tr') closeOpenElementInScope(stack, new Set(['tr']), new Set(['table']));
  if (tag === 'dt' || tag === 'dd') {
    closeOpenElementInScope(stack, new Set(['dt', 'dd']), new Set(['dl']));
  }
  if (tag === 'option') {
    closeOpenElementInScope(stack, new Set(['option']), new Set(['select', 'datalist']));
  }
}

function closeOpenHead(stack: HtmlElement[]): void {
  for (let index = stack.length - 1; index > 0; index -= 1) {
    if (stack[index]!.tag === 'head') {
      stack.length = index;
      return;
    }
  }
}

function closeOpenElement(stack: HtmlElement[], targets: Set<string>): void {
  for (let index = stack.length - 1; index > 0; index -= 1) {
    if (targets.has(stack[index]!.tag)) {
      stack.length = index;
      return;
    }
  }
}

function closeOpenElementInScope(stack: HtmlElement[], targets: Set<string>, boundaries: Set<string>): void {
  for (let index = stack.length - 1; index > 0; index -= 1) {
    const tag = stack[index]!.tag;
    if (targets.has(tag)) {
      stack.length = index;
      return;
    }
    if (boundaries.has(tag)) return;
  }
}

function appendText(parent: HtmlElement, value: string): void {
  if (value) parent.children.push({ kind: 'text', value });
}

function findTagEnd(html: string, start: number): number {
  let quote = 0;
  for (let index = start; index < html.length; index += 1) {
    const code = html.charCodeAt(index);
    if (quote) {
      if (code === quote) quote = 0;
    } else if (code === 34 || code === 39) {
      quote = code;
    } else if (code === 62) {
      return index;
    }
  }
  return -1;
}

function findRawTextClose(html: string, start: number, tag: string): number {
  let cursor = start;
  while (cursor < html.length) {
    const close = html.indexOf('</', cursor);
    if (close < 0) return -1;
    const nameStart = close + 2;
    let matches = nameStart + tag.length <= html.length;
    for (let offset = 0; matches && offset < tag.length; offset += 1) {
      const code = html.charCodeAt(nameStart + offset);
      const lower = code >= 65 && code <= 90 ? code + 32 : code;
      if (lower !== tag.charCodeAt(offset)) matches = false;
    }
    const boundary = html.charCodeAt(nameStart + tag.length);
    if (
      matches &&
      (isHtmlWhitespace(boundary) || boundary === 47 || boundary === 62)
    ) {
      return close;
    }
    cursor = close + 2;
  }
  return -1;
}

function selfClosingSlash(html: string, end: number): number {
  let index = end - 1;
  while (index >= 0 && isHtmlWhitespace(html.charCodeAt(index))) index -= 1;
  return html.charCodeAt(index) === 47 ? index : -1;
}

function parseAttributes(html: string, start: number, end: number): Map<string, string> {
  const attributes = new Map<string, string>();
  let index = start;
  while (index < end) {
    while (index < end && (isHtmlWhitespace(html.charCodeAt(index)) || html.charCodeAt(index) === 47)) {
      index += 1;
    }
    if (index >= end) break;

    const nameStart = index;
    while (
      index < end &&
      !isHtmlWhitespace(html.charCodeAt(index)) &&
      html.charCodeAt(index) !== 61 &&
      html.charCodeAt(index) !== 47
    ) {
      index += 1;
    }
    if (index === nameStart) {
      index += 1;
      continue;
    }

    const name = html.slice(nameStart, index).toLowerCase();
    while (index < end && isHtmlWhitespace(html.charCodeAt(index))) index += 1;
    let value = '';
    if (html.charCodeAt(index) === 61) {
      index += 1;
      while (index < end && isHtmlWhitespace(html.charCodeAt(index))) index += 1;
      const quote = html.charCodeAt(index);
      if (quote === 34 || quote === 39) {
        index += 1;
        const valueStart = index;
        while (index < end && html.charCodeAt(index) !== quote) index += 1;
        value = html.slice(valueStart, index);
        if (index < end) index += 1;
      } else {
        const valueStart = index;
        while (index < end && !isHtmlWhitespace(html.charCodeAt(index))) index += 1;
        value = html.slice(valueStart, index);
      }
    }
    if (!attributes.has(name)) attributes.set(name, decodeEntities(value));
  }
  return attributes;
}

function collectMetadata(node: HtmlNode, context: RenderContext): void {
  if (node.kind === 'text') return;
  if (REMOVED_ELEMENTS.has(node.tag)) return;
  if (node.tag === 'head') {
    for (const child of node.children) collectHeadTitles(child, context);
    return;
  }
  if (node.tag === 'title') {
    if (!context.title) context.title = collapseWhitespace(rawText(node)).trim();
    return;
  }
  if (node.tag === 'h1' && !context.firstHeading) {
    context.firstHeading = collapseWhitespace(rawText(node)).trim();
  }
  for (const child of node.children) collectMetadata(child, context);
}

function collectHeadTitles(node: HtmlNode, context: RenderContext): void {
  if (node.kind === 'text' || REMOVED_ELEMENTS.has(node.tag)) return;
  if (node.tag === 'title') {
    if (!context.title) context.title = collapseWhitespace(rawText(node)).trim();
    return;
  }
  for (const child of node.children) collectHeadTitles(child, context);
}

function renderChildren(nodes: HtmlNode[], context: RenderContext): string {
  const output: string[] = [];
  for (const node of nodes) output.push(renderNode(node, context));
  return output.join('');
}

function renderNode(node: HtmlNode, context: RenderContext): string {
  if (node.kind === 'text') return escapeText(node.value);
  if (REMOVED_ELEMENTS.has(node.tag) || node.tag === 'head' || node.tag === 'title') return '';

  const headingLevel = headingLevelFor(node.tag);
  if (headingLevel) {
    const wasInHeading = context.inHeading;
    const previousHeading = context.heading;
    context.inHeading = true;
    context.heading = node;
    let content: string;
    try {
      content = renderChildren(node.children, context).trim();
    } finally {
      context.inHeading = wasInHeading;
      context.heading = previousHeading;
    }
    return content ? `\n\n${'#'.repeat(headingLevel)} ${content}\n\n` : '';
  }

  if (node.tag === 'pre') return renderPre(node);
  if (node.tag === 'code') return inlineCode(rawText(node));
  if (node.tag === 'a') return renderLink(node, context);
  if (node.tag === 'img') return renderImage(node, context);
  if (node.tag === 'strong' || node.tag === 'b') return wrapInline('**', renderChildren(node.children, context));
  if (node.tag === 'em' || node.tag === 'i') return wrapInline('_', renderChildren(node.children, context));
  if (node.tag === 'del' || node.tag === 's') return wrapInline('~~', renderChildren(node.children, context));
  if (node.tag === 'br' || node.tag === 'wbr') return '\n';
  if (node.tag === 'hr') return '\n\n---\n\n';
  if (node.tag === 'blockquote') return renderBlockquote(node, context);
  if (node.tag === 'ul' || node.tag === 'ol') return renderList(node, context, '');
  if (node.tag === 'table') return renderTable(node, context);

  const content = renderChildren(node.children, context);
  if (isBlockElement(node.tag)) return content.trim() ? `\n\n${content.trim()}\n\n` : '';
  return content;
}

function headingLevelFor(tag: string): number {
  if (tag.length !== 2 || tag.charCodeAt(0) !== 104) return 0;
  const level = tag.charCodeAt(1) - 48;
  return level >= 1 && level <= 6 ? level : 0;
}

function isBlockElement(tag: string): boolean {
  return (
    tag === 'p' ||
    tag === 'div' ||
    tag === 'section' ||
    tag === 'article' ||
    tag === 'main' ||
    tag === 'address' ||
    tag === 'details' ||
    tag === 'figure' ||
    tag === 'figcaption' ||
    tag === 'dl' ||
    tag === 'dt' ||
    tag === 'dd' ||
    tag === 'option'
  );
}

function renderLink(node: HtmlElement, context: RenderContext): string {
  const href = node.attributes.get('href');
  if (context.inHeading && context.heading && href?.startsWith('#') && isHeadingPermalink(node, href, context.heading)) {
    return '';
  }
  const content = renderChildren(node.children, context).trim();
  if (!href) return content;

  const resolved = resolveHttpUrl(href, context.base);
  if (resolved) context.links.push(resolved.href);
  const destination = href.startsWith('#') ? href : resolved?.href ?? href;
  if (!content) return escapeDestination(destination);
  return `[${content}](${escapeDestination(destination)})`;
}

function isHeadingPermalink(node: HtmlElement, href: string, heading: HtmlElement): boolean {
  if (!href.startsWith('#') || containsImage(node)) return false;
  const text = collapseWhitespace(rawText(node)).trim();
  const permalinkText = text === '' || text === '#' || text === '¶' || text === '§' || text === '🔗';
  return permalinkText && textOutside(heading, node).trim() !== '';
}

function containsImage(node: HtmlNode): boolean {
  if (node.kind === 'text') return false;
  if (node.tag === 'img') return true;
  return node.children.some(containsImage);
}

function textOutside(node: HtmlNode, excluded: HtmlElement): string {
  if (node === excluded) return '';
  if (node.kind === 'text') return decodeEntities(node.value);
  if (REMOVED_ELEMENTS.has(node.tag) || node.tag === 'head' || node.tag === 'title') return '';
  if (node.tag === 'img') return node.attributes.get('alt') ?? '';
  return node.children.map((child) => textOutside(child, excluded)).join('');
}

function renderImage(node: HtmlElement, context: RenderContext): string {
  const src = node.attributes.get('src');
  if (!src) return '';
  const resolved = resolveHttpUrl(src, context.base);
  const destination = src.startsWith('#') ? src : resolved?.href ?? src;
  const alt = escapeText(node.attributes.get('alt') ?? '');
  const title = node.attributes.get('title');
  return `![${alt}](${escapeDestination(destination)}${title ? ` "${escapeTitle(title)}"` : ''})`;
}

function renderPre(node: HtmlElement): string {
  const content = rawText(node);
  const language = codeLanguage(node);
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(content) + 1));
  const ending = content.endsWith('\n') ? '' : '\n';
  return `\n\n${fence}${language}\n${content}${ending}${fence}\n\n`;
}

function renderBlockquote(node: HtmlElement, context: RenderContext): string {
  const content = renderChildren(node.children, context).trim();
  if (!content) return '';
  const lines: string[] = [];
  let fenceLength = 0;
  for (const line of content.split('\n')) {
    const fence = /^ {0,3}(`{3,})/.exec(line);
    if (fenceLength) {
      lines.push(line);
      if (fence && fence[1]!.length >= fenceLength && /^ {0,3}`{3,}[ \t]*$/.test(line)) {
        fenceLength = 0;
      }
      continue;
    }
    if (fence) {
      lines.push(line);
      fenceLength = fence[1]!.length;
      continue;
    }
    if (!line.trim()) {
      if (lines.length && lines[lines.length - 1] !== '') lines.push('');
    } else {
      lines.push(line);
    }
  }
  while (lines[lines.length - 1] === '') lines.pop();
  const quoted = lines.map((line) => (line ? `> ${line}` : '>')).join('\n');
  return `\n\n${quoted}\n\n`;
}

function renderList(node: HtmlElement, context: RenderContext, indent: string): string {
  const ordered = node.tag === 'ol';
  const start = ordered ? listStart(node.attributes.get('start')) : 1;
  let number = start;
  const lines: string[] = [];

  for (const item of node.children) {
    if (item.kind !== 'element' || item.tag !== 'li') continue;
    const marker = ordered ? `${number}.` : '-';
    number += 1;
    const continuationIndent = listItemIndent(indent, marker);
    const checkbox = findCheckbox(item);
    const taskMarker = checkbox ? ` [${checkbox.attributes.has('checked') ? 'x' : ' '}]` : '';
    const parts: { kind: 'flow' | 'pre' | 'nested'; text: string }[] = [];
    let flow = '';
    const flushFlow = () => {
      const text = normalizeListFlow(flow);
      if (text) parts.push({ kind: 'flow', text });
      flow = '';
    };

    for (const child of item.children) {
      if (child.kind === 'element' && (child.tag === 'ul' || child.tag === 'ol')) {
        flushFlow();
        const nested = trimNewlines(renderList(child, context, continuationIndent));
        if (nested) parts.push({ kind: 'nested', text: nested });
      } else if (child.kind === 'element' && child.tag === 'pre') {
        flushFlow();
        const pre = trimNewlines(renderPre(child));
        if (pre) parts.push({ kind: 'pre', text: pre });
      } else {
        flow += renderNode(child, context);
      }
    }
    flushFlow();

    let line = `${indent}${marker}${taskMarker}`;
    let hasContent = false;
    for (const part of parts) {
      if (part.kind === 'flow' && !hasContent) {
        const [firstLine = '', ...continuationLines] = part.text.split('\n');
        line += ` ${firstLine}`;
        for (const continuation of continuationLines) {
          line += `\n${continuation ? `${continuationIndent}${continuation}` : ''}`;
        }
      } else if (part.kind === 'pre') {
        line += `${hasContent ? '\n\n' : '\n'}${indentContinuation(part.text, continuationIndent)}`;
      } else if (part.kind === 'nested') {
        line += `\n${part.text}`;
      } else {
        line += `\n\n${indentContinuation(part.text, continuationIndent)}`;
      }
      hasContent = true;
    }
    lines.push(line);
  }

  return lines.length ? `\n\n${lines.join('\n')}\n\n` : '';
}

function findCheckbox(item: HtmlElement): HtmlElement | null {
  for (const child of item.children) {
    if (child.kind !== 'element' || child.tag === 'li' || REMOVED_ELEMENTS.has(child.tag)) continue;
    if (child.tag === 'input' && child.attributes.get('type')?.toLowerCase() === 'checkbox') return child;
    const nested = findCheckbox(child);
    if (nested) return nested;
  }
  return null;
}

function listItemIndent(indent: string, marker: string): string {
  return `${indent}${' '.repeat(marker.length + 1)}`;
}

function normalizeListFlow(value: string): string {
  const normalized = value.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return '';
  return normalized
    .split(/\n[ \t]*\n(?:[ \t]*\n)*/)
    .map(collapseWhitespace)
    .filter(Boolean)
    .join('\n\n');
}

function indentContinuation(value: string, indent: string): string {
  return value
    .split('\n')
    .map((line) => (line ? `${indent}${line}` : ''))
    .join('\n');
}

function listStart(value: string | undefined): number {
  if (!value) return 1;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : 1;
}

function renderTable(node: HtmlElement, context: RenderContext): string {
  const rows: HtmlElement[] = [];
  collectRows(node, rows);
  if (!rows.length) return '';

  let header: HtmlElement | undefined;
  for (const child of node.children) {
    if (child.kind === 'element' && child.tag === 'thead') {
      const headerRows: HtmlElement[] = [];
      collectRows(child, headerRows);
      header = headerRows[0];
      break;
    }
  }
  header ??= rows.find((row) => row.children.some((cell) => cell.kind === 'element' && cell.tag === 'th'));
  header ??= rows[0]!;

  const rowCells = rows.map((row) => tableCells(row, context));
  const headerIndex = rows.indexOf(header);
  let width = 1;
  for (const cells of rowCells) if (cells.length > width) width = cells.length;
  const normalizedRows = rowCells.map((cells) => fitCells(cells, width));
  const heading = normalizedRows[headerIndex]!;
  const separator = Array.from({ length: width }, () => '---');
  const lines = [formatTableRow(heading), formatTableRow(separator)];
  normalizedRows.forEach((cells, index) => {
    if (index !== headerIndex) lines.push(formatTableRow(cells));
  });
  return `\n\n${lines.join('\n')}\n\n`;
}

function collectRows(node: HtmlElement, rows: HtmlElement[]): void {
  for (const child of node.children) {
    if (child.kind !== 'element') continue;
    if (child.tag === 'table') continue;
    if (child.tag === 'tr') rows.push(child);
    else collectRows(child, rows);
  }
}

function tableCells(row: HtmlElement, context: RenderContext): string[] {
  const cells: string[] = [];
  for (const child of row.children) {
    if (child.kind !== 'element' || (child.tag !== 'th' && child.tag !== 'td')) continue;
    const text = collapseWhitespace(renderChildren(child.children, context)).trim();
    cells.push(escapeTableCell(text));
  }
  return cells;
}

function fitCells(cells: string[], width: number): string[] {
  const fitted = cells.slice(0, width);
  while (fitted.length < width) fitted.push('');
  return fitted;
}

function formatTableRow(cells: string[]): string {
  return `| ${cells.join(' | ')} |`;
}

function rawText(node: HtmlNode): string {
  if (node.kind === 'text') return decodeEntities(node.value);
  const values: string[] = [];
  for (const child of node.children) values.push(rawText(child));
  return values.join('');
}

function codeLanguage(node: HtmlElement): string {
  const classes = [node.attributes.get('class') ?? ''];
  const pending: HtmlNode[] = [...node.children];
  let cursor = 0;
  while (cursor < pending.length) {
    const child = pending[cursor++]!;
    if (child.kind === 'element') {
      if (child.tag === 'code') classes.push(child.attributes.get('class') ?? '');
      for (const grandchild of child.children) pending.push(grandchild);
    }
  }
  for (const value of classes) {
    let start = 0;
    while (start < value.length) {
      while (start < value.length && isHtmlWhitespace(value.charCodeAt(start))) start += 1;
      let end = start;
      while (end < value.length && !isHtmlWhitespace(value.charCodeAt(end))) end += 1;
      const token = value.slice(start, end);
      const prefix = token.startsWith('language-') ? 'language-' : token.startsWith('lang-') ? 'lang-' : '';
      if (prefix) {
        const language = safeLanguage(token.slice(prefix.length));
        if (language) return language;
      }
      start = end + 1;
    }
  }
  return '';
}

function safeLanguage(value: string): string {
  let end = 0;
  while (end < value.length) {
    const code = value.charCodeAt(end);
    if (!isAsciiLetter(code) && !isAsciiDigit(code) && code !== 45 && code !== 43 && code !== 95) break;
    end += 1;
  }
  return value.slice(0, end);
}

function inlineCode(content: string): string {
  const fence = '`'.repeat(Math.max(1, longestBacktickRun(content) + 1));
  const padding =
    content.length > 0 &&
    ((content.startsWith('`') || content.endsWith('`') || isHtmlWhitespace(content.charCodeAt(0))) ||
      isHtmlWhitespace(content.charCodeAt(content.length - 1)))
      ? ' '
      : '';
  return `${fence}${padding}${content}${padding}${fence}`;
}

function wrapInline(marker: string, content: string): string {
  let start = 0;
  let end = content.length;
  while (start < end && isHtmlWhitespace(content.charCodeAt(start))) start += 1;
  while (end > start && isHtmlWhitespace(content.charCodeAt(end - 1))) end -= 1;
  if (start === end) return content;
  return `${content.slice(0, start)}${marker}${content.slice(start, end)}${marker}${content.slice(end)}`;
}

function longestBacktickRun(value: string): number {
  let longest = 0;
  let current = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) === 96) {
      current += 1;
      if (current > longest) longest = current;
    } else {
      current = 0;
    }
  }
  return longest;
}

function escapeText(value: string): string {
  const text = collapseWhitespace(decodeEntities(value));
  if (!/[*_`\[\]\\]/.test(text)) {
    const first = firstNonWhitespace(text);
    if (first < 0 || !beginsAnyBlockMarker(text, first)) return text;
  }
  const syntax = markdownSyntaxPositions(text);
  const output: string[] = [];
  let leading = true;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;
    const code = text.charCodeAt(index);
    let escape = syntax.has(index);
    if (leading && (character === '#' || character === '>' || character === '-' || character === '+')) {
      escape = beginsBlockMarker(text, index);
    } else if (leading && isAsciiDigit(code)) {
      escape = beginsOrderedMarker(text, index);
    }
    if (escape) output.push('\\');
    output.push(character);
    if (!isHtmlWhitespace(code)) leading = false;
  }
  return output.join('');
}

function markdownSyntaxPositions(text: string): Set<number> {
  const positions = new Set<number>();
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\\') positions.add(index);
  }
  markEmphasisPositions(text, '*', positions, false);
  markEmphasisPositions(text, '_', positions, true);
  markCodePositions(text, positions);
  markLinkPositions(text, positions);
  return positions;
}

function markEmphasisPositions(text: string, marker: string, positions: Set<number>, intraword: boolean): void {
  const opening: Array<[number, number]> = [];
  for (let index = 0; index < text.length;) {
    if (text[index] !== marker) {
      index += 1;
      continue;
    }
    const start = index;
    while (text[index] === marker) index += 1;
    const left = start > 0 && !isHtmlWhitespace(text.charCodeAt(start - 1));
    const right = index < text.length && !isHtmlWhitespace(text.charCodeAt(index));
    if (
      intraword &&
      left &&
      right &&
      isWordCharacter(text.charCodeAt(start - 1)) &&
      isWordCharacter(text.charCodeAt(index))
    ) {
      continue;
    }
    if (left && opening.length) {
      const [openStart, openEnd] = opening.pop()!;
      markRange(positions, openStart, openEnd);
      markRange(positions, start, index);
    } else if (right) {
      opening.push([start, index]);
    }
  }
}

function markCodePositions(text: string, positions: Set<number>): void {
  const openings = new Map<number, number[]>();
  for (let index = 0; index < text.length;) {
    if (text.charCodeAt(index) !== 96) {
      index += 1;
      continue;
    }
    const start = index;
    while (text.charCodeAt(index) === 96) index += 1;
    const length = index - start;
    const matches = openings.get(length);
    if (matches?.length) {
      const openEnd = matches.pop()!;
      const openStart = matches.pop()!;
      markRange(positions, openStart, openEnd);
      markRange(positions, start, index);
    } else {
      const offsets = matches ?? [];
      offsets.push(start, index);
      openings.set(length, offsets);
    }
  }
}

function markLinkPositions(text: string, positions: Set<number>): void {
  const openings: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '[') openings.push(index);
    else if (text[index] === ']' && text[index + 1] === '(' && openings.length) {
      positions.add(openings.pop()!);
      positions.add(index);
    }
  }
}

function markRange(positions: Set<number>, start: number, end: number): void {
  for (let index = start; index < end; index += 1) positions.add(index);
}

function isWordCharacter(code: number): boolean {
  return isAsciiLetter(code) || isAsciiDigit(code) || code === 95;
}

function firstNonWhitespace(value: string): number {
  for (let index = 0; index < value.length; index += 1) {
    if (!isHtmlWhitespace(value.charCodeAt(index))) return index;
  }
  return -1;
}

function beginsAnyBlockMarker(text: string, index: number): boolean {
  const character = text[index];
  return (
    (character === '#' || character === '>' || character === '-' || character === '+') &&
    beginsBlockMarker(text, index)
  ) || (isAsciiDigit(text.charCodeAt(index)) && beginsOrderedMarker(text, index));
}

function beginsBlockMarker(text: string, index: number): boolean {
  const character = text[index];
  if (character === '#') {
    let cursor = index + 1;
    while (text[cursor] === '#') cursor += 1;
    return isHtmlWhitespace(text.charCodeAt(cursor));
  }
  return isHtmlWhitespace(text.charCodeAt(index + 1));
}

function beginsOrderedMarker(text: string, index: number): boolean {
  let cursor = index;
  while (cursor < text.length && isAsciiDigit(text.charCodeAt(cursor))) cursor += 1;
  return text[cursor] === '.' && isHtmlWhitespace(text.charCodeAt(cursor + 1));
}

function escapeTableCell(value: string): string {
  let output = '';
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (character === '|') output += '\\|';
    else output += character;
  }
  return output;
}

function escapeDestination(value: string): string {
  let output = '';
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (character === '\\') output += '\\';
    output += character;
  }
  return output;
}

function trimNewlines(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 10) start += 1;
  while (end > start && value.charCodeAt(end - 1) === 10) end -= 1;
  return value.slice(start, end);
}

function escapeTitle(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function resolveHttpUrl(value: string, base: URL): URL | null {
  try {
    const resolved = new URL(value, base);
    return resolved.protocol === 'http:' || resolved.protocol === 'https:' ? resolved : null;
  } catch {
    return null;
  }
}

function cleanMarkdown(value: string): string {
  const output: string[] = [];
  let fenceLength = 0;
  let blankLines = 0;
  for (const line of value.split(/\r\n?|\n/)) {
    const fence = fenceAtLine(line, 0);
    const wasInFence = fenceLength > 0;
    const opensFence = !fenceLength && fence >= 3;
    const closesFence = fenceLength > 0 && fence >= fenceLength;
    if (opensFence) fenceLength = fence;
    else if (closesFence) fenceLength = 0;

    if (wasInFence || opensFence || closesFence) {
      output.push(line);
      blankLines = 0;
      continue;
    }

    const normalized = stripTrailingWhitespace(line);
    if (!normalized.trim()) {
      if (output.length && blankLines < 2) {
        output.push('');
        blankLines += 1;
      }
    } else {
      output.push(normalized);
      blankLines = 0;
    }
  }
  return output.join('\n').trim();
}

function fenceAtLine(value: string, start: number): number {
  let index = start;
  while (value.charCodeAt(index) === 32 || value.charCodeAt(index) === 9) index += 1;
  while (value.charCodeAt(index) === 62) {
    index += 1;
    if (value.charCodeAt(index) === 32) index += 1;
    while (value.charCodeAt(index) === 32 || value.charCodeAt(index) === 9) index += 1;
  }
  if (value[index] === '-' || value[index] === '*' || value[index] === '+') {
    if (value.charCodeAt(index + 1) === 32) index += 2;
  } else {
    let digits = index;
    while (isAsciiDigit(value.charCodeAt(digits))) digits += 1;
    if (digits > index && value[digits] === '.' && value.charCodeAt(digits + 1) === 32) index = digits + 2;
  }
  while (value.charCodeAt(index) === 32 || value.charCodeAt(index) === 9) index += 1;
  let length = 0;
  while (value.charCodeAt(index + length) === 96) length += 1;
  return length;
}

function stripTrailingWhitespace(value: string): string {
  let end = value.length;
  while (end > 0 && (value.charCodeAt(end - 1) === 32 || value.charCodeAt(end - 1) === 9)) end -= 1;
  return value.slice(0, end);
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ');
}

function decodeEntities(value: string): string {
  return value.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+\d*);/gi, (match, entity: string) => decodeEntity(entity) ?? match);
}

function decodeEntity(entity: string): string | null {
  if (!entity.startsWith('#')) return NAMED_ENTITIES.get(entity.toLowerCase()) ?? null;
  let index = 1;
  let radix = 10;
  if (entity.charCodeAt(index) === 120 || entity.charCodeAt(index) === 88) {
    radix = 16;
    index += 1;
  }
  if (index >= entity.length) return null;
  let codePoint = 0;
  let foundDigit = false;
  for (; index < entity.length; index += 1) {
    const digit = digitValue(entity.charCodeAt(index));
    if (digit < 0 || digit >= radix) return null;
    foundDigit = true;
    codePoint = codePoint * radix + digit;
    if (codePoint > 0x10ffff) return '\ufffd';
  }
  if (!foundDigit || codePoint === 0 || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return '\ufffd';
  return String.fromCodePoint(codePoint);
}

function digitValue(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

function isHtmlWhitespace(code: number): boolean {
  return (
    code === 9 ||
    code === 10 ||
    code === 11 ||
    code === 12 ||
    code === 13 ||
    code === 32 ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isTagNameCharacter(code: number): boolean {
  return isAsciiLetter(code) || isAsciiDigit(code) || code === 45 || code === 58 || code === 95 || code === 46;
}
