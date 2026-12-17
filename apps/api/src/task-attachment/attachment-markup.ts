import { tryDecodeURI } from "hono/utils/url";
import { Parser } from "htmlparser2";
import { marked, type Token } from "marked";

const literalTags = new Set(["pre", "code", "script", "style", "textarea"]);

type Span = [number, number];

const escapeHtml = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

// Emits the same forms as the editor and the CLI.
export function renderAttachmentEmbed(file: {
  url: string;
  filename: string;
  mimeType: string;
  size: number;
  kind: string;
}) {
  if (file.kind !== "image")
    return `<kaneo-attachment url="${escapeHtml(file.url)}" filename="${escapeHtml(file.filename)}" mime-type="${escapeHtml(file.mimeType)}" size="${file.size}" />`;
  const alt = file.filename
    .replace(/\.[^/.]+$/, "")
    .replace(/[-_]+/g, " ")
    .trim()
    .replace(/[\\[\]]/g, (character) => `\\${character}`);
  return `![${alt}](${file.url})`;
}

function pointsAt(
  destination: string | undefined,
  assetId: string,
  apiBaseUrl: string,
) {
  // Relative paths resolve differently per page, so they are never certain.
  if (!destination || !/^(\/(?!\/)|https?:\/\/)/i.test(destination))
    return false;
  const base = new URL(apiBaseUrl);
  if (!URL.canParse(destination, base)) return false;
  const url = new URL(destination, base);
  // Any origin: saved embeds carry whichever address the uploader reached.
  return [
    `/api/asset/${assetId}`,
    `${base.pathname}/asset/${assetId}`,
  ].includes(url.pathname);
}

/**
 * Whether any URL in the content can open the asset, with entities decoded as a
 * renderer does and paths as the route does. A numeric entity the parser leaves
 * undecoded counts, because a browser may still read it.
 */
export function referencesAsset(content: string, assetId: string) {
  const texts = [content];
  new Parser({ onattribute: (_, value) => texts.push(value) }).end(
    marked.parse(content, { async: false }),
  );
  const target = new RegExp(
    `/api/asset/(?:${assetId}(?![a-z0-9])|[a-z0-9]*&#)`,
    "i",
  );
  return texts.some((text) => target.test(tryDecodeURI(text)));
}

/** The source text of each real embed of the asset, with its occurrence count. */
function embedSnippets(content: string, assetId: string, apiBaseUrl: string) {
  const snippets = new Map<string, number>();
  const add = (snippet: string) =>
    snippets.set(snippet, (snippets.get(snippet) ?? 0) + 1);
  let literalDepth = 0;
  let html = "";
  let offset = 0;
  const parser = new Parser(
    {
      onopentag(name, attrs) {
        if (literalTags.has(name)) literalDepth++;
        if (literalDepth) return;
        const destination =
          name === "img"
            ? attrs.src
            : name === "kaneo-attachment"
              ? attrs.url
              : undefined;
        if (!pointsAt(destination, assetId, apiBaseUrl)) return;
        const start = parser.startIndex - offset;
        const end = parser.endIndex - offset + 1;
        add(html.slice(start, end));
      },
      onclosetag(name) {
        if (literalTags.has(name)) literalDepth--;
      },
    },
    { recognizeSelfClosing: true },
  );
  // An image in another image's alt text renders as text, not as an embed.
  const altText = new Set<Token>();
  marked.walkTokens(marked.lexer(content), (token) => {
    if (altText.has(token)) return;
    if (token.type === "image")
      marked.walkTokens(token.tokens ?? [], (child) => {
        altText.add(child);
      });
    if (token.type === "html") {
      offset += html.length;
      html = token.raw;
      parser.write(html);
    } else if (
      token.type === "image" &&
      !literalDepth &&
      pointsAt(token.href, assetId, apiBaseUrl)
    ) {
      add(token.raw);
    }
  });
  parser.end();
  return snippets;
}

/**
 * Source spans of every embed of the asset, or null when the content references
 * it in any way that cannot be edited safely.
 */
export function findAttachmentEmbeds(
  content: string,
  assetId: string,
  apiBaseUrl: string,
): Span[] | null {
  const spans: Span[] = [];
  for (const [snippet, count] of embedSnippets(content, assetId, apiBaseUrl)) {
    const found: Span[] = [];
    for (
      let at = content.indexOf(snippet);
      at !== -1;
      at = content.indexOf(snippet, at + snippet.length)
    ) {
      let end = at + snippet.length;
      // A card that is not self-closed is removed with its closing tag.
      if (/^<kaneo-attachment\b/i.test(snippet) && !snippet.endsWith("/>")) {
        const close = /^\s*<\/kaneo-attachment\s*>/i.exec(content.slice(end));
        if (!close) return null;
        end += close[0].length;
      }
      found.push([at, end]);
    }
    // A literal copy of an embed makes it unclear which one to edit.
    if (found.length !== count) return null;
    spans.push(...found);
  }
  const references = content.matchAll(
    new RegExp(`/api/asset/${assetId}(?![a-z0-9])`, "gi"),
  );
  for (const { index } of references)
    if (!spans.some(([start, end]) => index >= start && index < end))
      return null;
  return spans.sort(([left], [right]) => left - right);
}

/** Removes every embed of the asset and leaves all other bytes alone. */
export function removeAttachmentEmbeds(
  content: string,
  assetId: string,
  apiBaseUrl: string,
): string | null {
  const spans = findAttachmentEmbeds(content, assetId, apiBaseUrl);
  if (!spans) return null;
  const groups: [Span, ...Span[]][] = [];
  for (const span of spans) {
    const group = groups.at(-1);
    const previous = group?.at(-1);
    if (
      group &&
      previous &&
      /^[ \t]*$/.test(content.slice(previous[1], span[0]))
    )
      group.push(span);
    else groups.push([span]);
  }
  // A line holding nothing but embeds goes with them.
  const cuts = groups.flatMap((group): Span[] => {
    const start = group[0][0];
    const [, end] = group.at(-1) ?? group[0];
    const lineStart = content.lastIndexOf("\n", start - 1) + 1;
    const newline = content.indexOf("\n", end);
    const lineEnd = newline === -1 ? content.length : newline;
    const alone =
      !content.slice(lineStart, start).trim() &&
      !content.slice(end, lineEnd).trim();
    return alone
      ? [[lineStart, newline === -1 ? content.length : newline + 1]]
      : group;
  });
  let result = "";
  let kept = 0;
  for (const [start, end] of cuts) {
    result += content.slice(kept, start);
    kept = end;
  }
  result += content.slice(kept);
  return referencesAsset(result, assetId) ? null : result;
}
