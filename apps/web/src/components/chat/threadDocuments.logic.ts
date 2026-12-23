import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import type { OrchestrationV2ThreadChangedFile } from "@t3tools/contracts";
import { mediaKindFromPath, mediaMimeTypeFromExtension } from "@t3tools/shared/mediaPreview";
import * as DateTime from "effect/DateTime";
import {
  fileBasename,
  isAbsolutePath,
  isWindowsAbsolutePath,
  isWindowsDrivePath,
  resolveWorkspaceFilePath,
  workspaceRelativeFilePath,
} from "@t3tools/shared/path";

import { blockFileLinkSources } from "../../markdown-file-link-sources";
import { resolveMarkdownFileLinkMeta, type MarkdownFileLinkMeta } from "../../markdown-links";

export interface DocumentMessage {
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  /** ISO timestamp, or a decoded `DateTime`. */
  readonly createdAt: string | DateTime.Utc;
  readonly streaming: boolean;
}

export interface DocumentContext {
  readonly cwd: string | undefined;
  readonly homeDirectory: string | undefined;
}

/** Path -> ISO time it was marked reviewed. Newer activity on the file puts it back to review. */
export type ReviewedAtByPath = Readonly<Record<string, string>>;

/** Path -> when it was pinned and where the user ordered it (a smaller key sorts higher). */
export type PinnedByPath = Readonly<
  Record<string, { readonly pinnedAt: string; readonly orderKey: string }>
>;

/** Case-insensitive on Windows drive paths: what reviews and dedupe go by. */
export function documentKey(path: string): string {
  const slashed = path.replaceAll("\\", "/");
  return isWindowsDrivePath(path) ? slashed.toLowerCase() : slashed;
}

/** The server's `reviewedFiles` (timestamps arrive as strings or decoded dates) as ISO strings. */
export function serverReviewedAt(
  reviewedFiles: Readonly<Record<string, string | DateTime.Utc>> | undefined,
): ReviewedAtByPath {
  if (!reviewedFiles) return {};
  return Object.fromEntries(
    Object.entries(reviewedFiles).map(([path, at]) => [
      path,
      typeof at === "string" ? at : DateTime.formatIso(at),
    ]),
  );
}

/** The server's `pinnedFiles` (timestamps arrive as strings or decoded dates) with ISO strings. */
export function serverPinnedFiles(
  pinnedFiles:
    | Readonly<
        Record<string, { readonly pinnedAt: string | DateTime.Utc; readonly orderKey: string }>
      >
    | undefined,
): PinnedByPath {
  if (!pinnedFiles) return {};
  return Object.fromEntries(
    Object.entries(pinnedFiles).map(([path, pin]) => [
      path,
      {
        orderKey: pin.orderKey,
        pinnedAt:
          typeof pin.pinnedAt === "string" ? pin.pinnedAt : DateTime.formatIso(pin.pinnedAt),
      },
    ]),
  );
}

/** The folder a row shows under its name: relative to the thread folder when inside it. */
export function folderHint(path: string, cwd: string | undefined) {
  const relative = workspaceRelativeFilePath(path, cwd);
  const shown = relative !== null && relative !== "." ? relative : path;
  const cut = Math.max(shown.lastIndexOf("/"), shown.lastIndexOf("\\"));
  const folder = cut > 0 ? shown.slice(0, cut) : relative !== null ? "" : shown.slice(0, cut + 1);
  // A long path is told apart by its end, so keep the last two folders.
  const parts = folder.split(/[\\/]/).filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : folder;
}

interface Mention {
  readonly meta: MarkdownFileLinkMeta;
  readonly path: string;
  mentionedAt: string;
}

// A finished message never changes, so it is scanned once per context. Keyed by the message
// object, which the thread projection keeps across updates.
const scannedMessages = new WeakMap<
  object,
  { readonly context: string; readonly mentions: ReadonlyArray<Omit<Mention, "mentionedAt">> }
>();

/** Files a message links with explicit markdown links. Code spans are only read, not linked. */
function scannedMentions(message: DocumentMessage, context: DocumentContext) {
  const contextKey = `${context.cwd ?? ""}\u0000${context.homeDirectory ?? ""}`;
  const cached = scannedMessages.get(message);
  if (cached?.context === contextKey) return cached.mentions;
  const { cwd, homeDirectory } = context;
  const seen = new Set<string>();
  const mentions: Array<Omit<Mention, "mentionedAt">> = [];
  for (const href of blockFileLinkSources(message.text, cwd, cwd, homeDirectory).hrefs) {
    const meta = resolveMarkdownFileLinkMeta(href, cwd, cwd, homeDirectory);
    if (!meta) continue;
    const path = cwd ? resolveWorkspaceFilePath(meta.filePath, cwd) : meta.filePath;
    const key = documentKey(path);
    if (seen.has(key)) continue;
    seen.add(key);
    mentions.push({ meta, path });
  }
  scannedMessages.set(message, { context: contextKey, mentions });
  return mentions;
}

const isoTime = (createdAt: DocumentMessage["createdAt"]) =>
  typeof createdAt === "string" ? createdAt : DateTime.formatIso(createdAt);

/** Files that finished assistant messages link, one per resolved path, newest mention wins. */
export function collectMentions(
  messages: ReadonlyArray<DocumentMessage>,
  context: DocumentContext,
) {
  const byKey = new Map<string, Mention>();
  for (const message of messages) {
    if (message.role !== "assistant" || message.streaming) continue;
    const createdAt = isoTime(message.createdAt);
    for (const { meta, path } of scannedMentions(message, context)) {
      const key = documentKey(path);
      const existing = byKey.get(key);
      if (!existing) byKey.set(key, { meta, path, mentionedAt: createdAt });
      else if (Date.parse(createdAt) >= Date.parse(existing.mentionedAt)) {
        existing.mentionedAt = createdAt;
      }
    }
  }
  return [...byKey.values()];
}

/** Changes when the thread or a task it delegated may have changed more files, so the list asks again. */
export function threadDocumentsRevision(
  projection: Pick<ThreadStructure, "turnItems" | "subagents"> | null,
): string {
  if (projection === null) return "none";
  let changes = 0;
  let lastChangeId = "";
  for (const item of projection.turnItems) {
    if (item.type !== "file_change" || item.status !== "completed") continue;
    changes += 1;
    lastChangeId = item.id;
  }
  // A delegated task changes files in its own thread; its status here moves when it does.
  const tasks = projection.subagents
    .filter((subagent) => subagent.childThreadId !== null)
    .map((subagent) => `${subagent.childThreadId}=${subagent.status}`)
    .join(",");
  return `${changes}:${lastChangeId}:${tasks}`;
}

/** The absolute path to open, or null when a relative path has no folder to resolve against. */
export function resolveDocumentPath(path: string, workspaceRoot: string | null): string | null {
  if (isAbsolutePath(path)) return path;
  if (workspaceRoot === null) return null;
  const separator = isWindowsAbsolutePath(workspaceRoot) ? "\\" : "/";
  return `${workspaceRoot.replace(/[\\/]+$/, "")}${separator}${path.replace(/^(?:\.[\\/])+/, "")}`;
}

/** The type chips of the Documents section, in display order after All. */
export const DOCUMENT_CATEGORIES = [
  "image",
  "video",
  "document",
  "slides",
  "sheet",
  "pdf",
  "web",
  "markdown",
  "other",
] as const;
export type DocumentCategory = (typeof DOCUMENT_CATEGORIES)[number];

const CATEGORY_BY_EXTENSION = new Map<string, DocumentCategory>([
  ...["doc", "docx", "docm", "odt", "rtf", "txt"].map((e) => [e, "document"] as const),
  ...["ppt", "pptx", "pptm", "pps", "ppsx", "ppsm", "odp"].map((e) => [e, "slides"] as const),
  ...["xls", "xlsx", "xlsm", "xlsb", "ods", "csv", "tsv"].map((e) => [e, "sheet"] as const),
  ["pdf", "pdf"],
  ["html", "web"],
  ["htm", "web"],
  ...["md", "markdown", "mdown", "mkd", "mdx"].map((e) => [e, "markdown"] as const),
]);

/** One category per file, from the literal last extension of its name; none or a dotfile is other. */
export function documentCategory(name: string): DocumentCategory {
  const base = name.split(/[\\/]/).at(-1) ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "other";
  const extension = base.slice(dot);
  const media = mediaMimeTypeFromExtension(extension);
  if (media !== null) return media.startsWith("video/") ? "video" : "image";
  return CATEGORY_BY_EXTENSION.get(extension.slice(1).toLowerCase()) ?? "other";
}

/** A file of the Documents section: changed by an agent, mentioned in a reply, or both. */
export interface DocumentItem {
  /** What reviews and dedupe go by, see `documentKey`. */
  readonly key: string;
  /** Absolute when the path could be resolved, else as reported. */
  readonly path: string;
  /** What the file panel opens: the thread-relative path when inside it, else the absolute path. */
  readonly openPath: string;
  readonly name: string;
  readonly folder: string;
  readonly kind: "image" | "video" | "audio" | null;
  /** The type chip the file belongs under, from its extension. */
  readonly category: DocumentCategory;
  readonly line: number | undefined;
  /** ISO time an agent last changed the file, when one did. */
  readonly changedAt: string | null;
  /** ISO time of the newest finished reply that linked the file, when one did. */
  readonly mentionedAt: string | null;
  /** The newer of the two times. */
  readonly activityAt: string;
  /** Reviewed at or after its newest change or mention. A pin with no activity has nothing to review. */
  readonly reviewed: boolean;
  /** Reviewed once, then changed or linked again since: shown as Updated rather than New. */
  readonly reviewedBefore: boolean;
  /** ISO time the user pinned the file, when they did. */
  readonly pinnedAt: string | null;
  /** The pin's place among pinned files: a smaller key sorts higher. */
  readonly pinOrderKey: string | null;
}

export type DocumentChangedFile = Pick<OrchestrationV2ThreadChangedFile, "path" | "changedAt">;

const time = (iso: string) => Date.parse(iso);

/**
 * The files agents changed and the files finished replies link, merged by resolved path, plus
 * pinned files. Pinned files come first in their own order; then files waiting for review, then
 * reviewed ones, each newest first.
 */
export function buildDocumentItems(input: {
  readonly changedFiles: ReadonlyArray<DocumentChangedFile>;
  readonly messages: ReadonlyArray<DocumentMessage>;
  readonly context: DocumentContext;
  readonly reviewedAt: ReviewedAtByPath;
  readonly pinned?: PinnedByPath;
}): ReadonlyArray<DocumentItem> {
  const { cwd } = input.context;
  type Draft = {
    path: string;
    changedAt: string | null;
    mentionedAt: string | null;
    line: number | undefined;
  };
  const byKey = new Map<string, Draft>();
  for (const file of input.changedFiles) {
    const path = resolveDocumentPath(file.path, cwd ?? null) ?? file.path;
    const key = documentKey(path);
    const draft = byKey.get(key);
    if (draft === undefined) {
      byKey.set(key, {
        path,
        changedAt: file.changedAt,
        mentionedAt: null,
        line: undefined,
      });
    } else if (draft.changedAt === null || time(file.changedAt) > time(draft.changedAt)) {
      draft.changedAt = file.changedAt;
    }
  }
  for (const mention of collectMentions(input.messages, input.context)) {
    const key = documentKey(mention.path);
    const draft = byKey.get(key);
    if (draft === undefined) {
      byKey.set(key, {
        path: mention.path,
        changedAt: null,
        mentionedAt: mention.mentionedAt,
        line: mention.meta.line,
      });
    } else {
      draft.mentionedAt = mention.mentionedAt;
      draft.line = mention.meta.line;
    }
  }
  // A pin outlives the list: a file no longer changed or linked is built from the pin alone.
  const pinned = input.pinned ?? {};
  for (const key of Object.keys(pinned)) {
    if (!byKey.has(key)) {
      byKey.set(key, { path: key, changedAt: null, mentionedAt: null, line: undefined });
    }
  }
  const items = [...byKey].map(([key, draft]): DocumentItem => {
    const pin = pinned[key];
    const activityAt =
      draft.changedAt === null
        ? (draft.mentionedAt ?? pin!.pinnedAt)
        : draft.mentionedAt === null || time(draft.changedAt) >= time(draft.mentionedAt)
          ? draft.changedAt
          : draft.mentionedAt;
    const reviewedTime = input.reviewedAt[key];
    const activity = draft.changedAt !== null || draft.mentionedAt !== null;
    return {
      key,
      path: draft.path,
      openPath: workspaceRelativeFilePath(draft.path, cwd) ?? draft.path,
      name: fileBasename(draft.path),
      folder: folderHint(draft.path, cwd),
      kind: mediaKindFromPath(draft.path),
      category: documentCategory(fileBasename(draft.path)),
      line: draft.line,
      changedAt: draft.changedAt,
      mentionedAt: draft.mentionedAt,
      activityAt,
      reviewed: !activity || (reviewedTime !== undefined && time(reviewedTime) >= time(activityAt)),
      reviewedBefore: reviewedTime !== undefined,
      pinnedAt: pin?.pinnedAt ?? null,
      pinOrderKey: pin?.orderKey ?? null,
    };
  });
  return items.toSorted(
    (a, b) =>
      // Pinned files come first, in the user's order (plain string compare, newest pin on ties).
      Number(b.pinOrderKey !== null) - Number(a.pinOrderKey !== null) ||
      (a.pinOrderKey !== null && b.pinOrderKey !== null
        ? a.pinOrderKey < b.pinOrderKey
          ? -1
          : a.pinOrderKey > b.pinOrderKey
            ? 1
            : time(b.pinnedAt!) - time(a.pinnedAt!)
        : 0) ||
      Number(a.reviewed) - Number(b.reviewed) ||
      time(b.activityAt) - time(a.activityAt),
  );
}

/** Items matching the text and, unless `category` is null (All), the type. Order is untouched. */
export function filterDocumentItems(
  items: ReadonlyArray<DocumentItem>,
  query: string,
  category: DocumentCategory | null = null,
) {
  const needle = query.trim().toLowerCase();
  if (needle === "" && category === null) return items;
  return items.filter(
    (item) =>
      (category === null || item.category === category) &&
      (needle === "" || `${item.name} ${item.folder}`.toLowerCase().includes(needle)),
  );
}
