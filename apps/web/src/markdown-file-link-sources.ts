import { parseComposerContextHref } from "@t3tools/shared/composerContextReferences";
import {
  encodeMarkdownLinkBoundaryWhitespace,
  extractInlineCodeSpans,
  extractMarkdownLinkHrefs,
} from "@t3tools/shared/markdownLinks";

import {
  decodeMarkdownLinkEscapes,
  renderCodexInlineDirectivesAsMarkdown,
} from "./markdown/markdownText";
import {
  normalizeMarkdownLinkHrefKey,
  resolveInlineCodeFileLinkMeta,
  resolveMarkdownFileLinkMeta,
} from "./markdown-links";

export interface BlockFileLinkSources {
  readonly hrefs: ReadonlyArray<string>;
  readonly spans: ReadonlyArray<string>;
}

export function blockFileLinkSources(
  text: string,
  cwd: string | undefined,
  imageBaseDir: string | undefined,
  homeDirectory: string | undefined,
): BlockFileLinkSources {
  const hrefs = extractMarkdownLinkHrefs(renderCodexInlineDirectivesAsMarkdown(text))
    .filter((href) => !parseComposerContextHref(href))
    .map((href) => encodeMarkdownLinkBoundaryWhitespace(decodeMarkdownLinkEscapes(href), false))
    .map(normalizeMarkdownLinkHrefKey)
    .filter((href) => resolveMarkdownFileLinkMeta(href, cwd, imageBaseDir ?? cwd, homeDirectory));
  const spans = extractInlineCodeSpans(text).filter((span) =>
    resolveInlineCodeFileLinkMeta(span, cwd, imageBaseDir ?? cwd, homeDirectory),
  );
  return { hrefs, spans };
}
