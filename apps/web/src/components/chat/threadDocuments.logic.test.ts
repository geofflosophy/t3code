import { DateTime } from "effect";
import { describe, expect, it } from "vite-plus/test";
import {
  buildDocumentItems,
  collectMentions,
  documentCategory,
  documentKey,
  filterDocumentItems,
  folderHint,
  resolveDocumentPath,
  serverPinnedFiles,
  serverReviewedAt,
  threadDocumentsRevision,
  type DocumentCategory,
  type DocumentMessage,
} from "./threadDocuments.logic";

type Projection = Parameters<typeof threadDocumentsRevision>[0] & {};

const projection = (
  turnItems: ReadonlyArray<{ id: string; type: string; status: string }>,
  subagents: ReadonlyArray<{ childThreadId: string | null; status: string }> = [],
) => ({ turnItems, subagents }) as unknown as Projection;

describe("threadDocumentsRevision", () => {
  it("moves when a file change completes or a delegated task changes status", () => {
    const running = projection([{ id: "a", type: "file_change", status: "running" }]);
    const done = projection([{ id: "a", type: "file_change", status: "completed" }]);
    const withCommand = projection([
      { id: "a", type: "file_change", status: "completed" },
      { id: "b", type: "command_execution", status: "completed" },
    ]);
    expect(threadDocumentsRevision(running)).not.toBe(threadDocumentsRevision(done));
    expect(threadDocumentsRevision(withCommand)).toBe(threadDocumentsRevision(done));

    const taskRunning = projection([], [{ childThreadId: "child", status: "running" }]);
    const taskDone = projection([], [{ childThreadId: "child", status: "completed" }]);
    // A provider's own subagent works in this thread, so its file changes already count here.
    const nativeDone = projection([], [{ childThreadId: null, status: "completed" }]);
    expect(threadDocumentsRevision(taskRunning)).not.toBe(threadDocumentsRevision(taskDone));
    expect(threadDocumentsRevision(nativeDone)).toBe(threadDocumentsRevision(projection([])));
  });
});

describe("resolveDocumentPath", () => {
  it("keeps absolute paths and resolves relative ones against the workspace", () => {
    expect(resolveDocumentPath("/notes/plan.md", "/repo")).toBe("/notes/plan.md");
    expect(resolveDocumentPath("C:\\notes\\plan.md", null)).toBe("C:\\notes\\plan.md");
    expect(resolveDocumentPath("./docs/plan.md", "/repo/")).toBe("/repo/docs/plan.md");
    expect(resolveDocumentPath("docs\\plan.md", "C:\\repo")).toBe("C:\\repo\\docs\\plan.md");
    expect(resolveDocumentPath("docs/plan.md", null)).toBeNull();
  });
});

describe("buildDocumentItems", () => {
  const context = { cwd: "/work/project", homeDirectory: "/home/me" };
  const reply = (createdAt: string, text: string, streaming = false): DocumentMessage => ({
    role: "assistant",
    createdAt,
    text,
    streaming,
  });
  const build = (
    input: Partial<Parameters<typeof buildDocumentItems>[0]> = {},
  ): ReturnType<typeof buildDocumentItems> =>
    buildDocumentItems({ changedFiles: [], messages: [], context, reviewedAt: {}, ...input });

  it("merges changed and mentioned files by resolved path and says where each came from", () => {
    const items = build({
      changedFiles: [
        { path: "/scratch/out/clip.mp4", changedAt: "2026-01-01T10:00:00.000Z" },
        { path: "docs/plan.md", changedAt: "2026-01-01T09:00:00.000Z" },
      ],
      messages: [
        reply("2026-01-01T10:30:00.000Z", "[clip](/scratch/out/clip.mp4) and `/scratch/notes.txt`"),
        reply("2026-01-01T09:30:00.000Z", "[plan](docs/plan.md)"),
      ],
    });
    expect(
      items.map((item) => [item.path, item.changedAt !== null, item.mentionedAt !== null]),
    ).toEqual([
      ["/scratch/out/clip.mp4", true, true],
      ["/work/project/docs/plan.md", true, true],
    ]);
  });

  it("takes the newer of the change and the mention as the file's time", () => {
    const [changedLater, mentionedLater] = build({
      changedFiles: [
        { path: "/a.md", changedAt: "2026-01-01T10:00:00.000Z" },
        { path: "/b.md", changedAt: "2026-01-01T12:00:00.000Z" },
      ],
      messages: [reply("2026-01-01T11:00:00.000Z", "[a](/a.md) [b](/b.md)")],
    });
    expect(changedLater).toMatchObject({ name: "b.md", activityAt: "2026-01-01T12:00:00.000Z" });
    expect(mentionedLater).toMatchObject({ name: "a.md", activityAt: "2026-01-01T11:00:00.000Z" });
  });

  it("treats a path as one file whatever the case of a Windows drive path", () => {
    const items = build({
      context: { cwd: "C:\\work", homeDirectory: undefined },
      changedFiles: [{ path: "C:\\Out\\Clip.mp4", changedAt: "2026-01-01T10:00:00.000Z" }],
      messages: [reply("2026-01-01T09:00:00.000Z", "[clip](c:/out/clip.mp4)")],
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ changedAt: "2026-01-01T10:00:00.000Z" });
    expect(items[0]?.mentionedAt).toBe("2026-01-01T09:00:00.000Z");
  });

  it("counts a file reviewed once its review is at least as new as its change and mention", () => {
    const base = {
      changedFiles: [{ path: "/a.md", changedAt: "2026-01-01T10:00:00.000Z" }],
      messages: [reply("2026-01-01T11:00:00.000Z", "[a](/a.md)")],
    };
    const reviewedAt = (iso: string) => ({ "/a.md": iso });
    expect(
      build({ ...base, reviewedAt: reviewedAt("2026-01-01T11:00:00.000Z") })[0]?.reviewed,
    ).toBe(true);
    expect(
      build({ ...base, reviewedAt: reviewedAt("2026-01-01T10:59:59.000Z") })[0]?.reviewed,
    ).toBe(false);
    // A later change puts the file back, even when the mention is older than the review.
    expect(
      build({
        changedFiles: [{ path: "/a.md", changedAt: "2026-01-01T12:00:00.000Z" }],
        messages: base.messages,
        reviewedAt: reviewedAt("2026-01-01T11:30:00.000Z"),
      })[0]?.reviewed,
    ).toBe(false);
  });

  it("lists files for review first, then reviewed ones, each newest first", () => {
    const items = build({
      changedFiles: [
        { path: "/old-pending.md", changedAt: "2026-01-01T08:00:00.000Z" },
        { path: "/new-pending.md", changedAt: "2026-01-01T09:00:00.000Z" },
        { path: "/done.md", changedAt: "2026-01-01T10:00:00.000Z" },
      ],
      reviewedAt: { "/done.md": "2026-01-01T10:30:00.000Z" },
    });
    expect(items.map((item) => [item.name, item.reviewed])).toEqual([
      ["new-pending.md", false],
      ["old-pending.md", false],
      ["done.md", true],
    ]);
  });

  it("lists pinned files first by order key, not again among the rest", () => {
    const items = build({
      changedFiles: [
        { path: "/a.md", changedAt: "2026-01-01T08:00:00.000Z" },
        { path: "/b.md", changedAt: "2026-01-01T09:00:00.000Z" },
        { path: "/c.md", changedAt: "2026-01-01T10:00:00.000Z" },
      ],
      pinned: {
        "/a.md": { pinnedAt: "2026-01-02T00:00:00.000Z", orderKey: "n" },
        "/c.md": { pinnedAt: "2026-01-03T00:00:00.000Z", orderKey: "g" },
      },
    });
    // The smaller key sorts higher, whatever the pin times say.
    expect(items.map((item) => [item.name, item.pinOrderKey])).toEqual([
      ["c.md", "g"],
      ["a.md", "n"],
      ["b.md", null],
    ]);
    expect(items.filter((item) => item.pinnedAt === null)).toHaveLength(1);
  });

  it("keeps a pin that is no longer changed or linked, built from the pin alone", () => {
    const [item] = build({
      pinned: { "/scratch/out/gone.mp4": { pinnedAt: "2026-01-02T00:00:00.000Z", orderKey: "n" } },
    });
    expect(item).toMatchObject({
      name: "gone.mp4",
      folder: "/scratch/out",
      kind: "video",
      changedAt: null,
      mentionedAt: null,
      pinnedAt: "2026-01-02T00:00:00.000Z",
      activityAt: "2026-01-02T00:00:00.000Z",
      // Nothing happened to it, so nothing waits for review.
      reviewed: true,
    });
  });

  it("flags a pinned file whose activity is newer than its review", () => {
    const pinned = { "/a.md": { pinnedAt: "2026-01-01T07:00:00.000Z", orderKey: "n" } };
    const changedFiles = [{ path: "/a.md", changedAt: "2026-01-01T10:00:00.000Z" }];
    expect(
      build({ changedFiles, pinned, reviewedAt: { "/a.md": "2026-01-01T09:00:00.000Z" } })[0],
    ).toMatchObject({ reviewed: false, pinnedAt: "2026-01-01T07:00:00.000Z" });
    expect(
      build({ changedFiles, pinned, reviewedAt: { "/a.md": "2026-01-01T10:00:00.000Z" } })[0]
        ?.reviewed,
    ).toBe(true);
  });

  it("ignores user and still-streaming replies", () => {
    expect(
      build({
        messages: [
          { ...reply("2026-01-01T10:00:00.000Z", "[a](/a.md)"), role: "user" },
          reply("2026-01-01T10:00:00.000Z", "[b](/b.md)", true),
        ],
      }),
    ).toEqual([]);
  });

  it("describes files outside and inside the thread folder, and filters by name or folder", () => {
    const items = build({
      changedFiles: [
        { path: "/scratch/renders/a.mp4", changedAt: "2026-01-01T10:00:00.000Z" },
        { path: "/work/project/docs/plan.md", changedAt: "2026-01-01T09:00:00.000Z" },
      ],
    });
    expect(items[0]).toMatchObject({
      folder: "/scratch/renders",
      openPath: "/scratch/renders/a.mp4",
      kind: "video",
    });
    expect(items[1]).toMatchObject({ folder: "docs", openPath: "docs/plan.md", kind: null });
    expect(filterDocumentItems(items, "renders").map((item) => item.name)).toEqual(["a.mp4"]);
    expect(filterDocumentItems(items, "  ")).toHaveLength(2);
  });
});

describe("collectMentions", () => {
  const context = { cwd: "/work/project", homeDirectory: "/home/me" };
  const assistant = (createdAt: string, text: string, streaming = false): DocumentMessage => ({
    role: "assistant",
    createdAt,
    text,
    streaming,
  });

  it("dedupes by absolute path, uses the newest mention, ignores user and streaming messages", () => {
    const mentions = collectMentions(
      [
        assistant("2026-01-01T10:00:00.000Z", "Rendered [clip](/scratch/out/clip.mp4)."),
        { ...assistant("2026-01-01T10:05:00.000Z", "[a](/scratch/out/a.png)"), role: "user" },
        assistant("2026-01-01T10:10:00.000Z", "Notes in [plan](docs/plan.md)."),
        assistant("2026-01-01T10:20:00.000Z", "Again [clip](/scratch/out/clip.mp4) is final."),
        assistant("2026-01-01T10:30:00.000Z", "[live](/scratch/out/live.mp4)", true),
      ],
      context,
    );
    expect(mentions.map((item) => [item.path, item.mentionedAt])).toEqual([
      ["/scratch/out/clip.mp4", "2026-01-01T10:20:00.000Z"],
      ["/work/project/docs/plan.md", "2026-01-01T10:10:00.000Z"],
    ]);
  });

  it("counts explicit links only, not file names an agent put in code spans", () => {
    const mentions = collectMentions(
      [assistant("2026-01-01T10:00:00.000Z", "I read `/scratch/notes.txt` and `src/a.ts`.")],
      context,
    );
    expect(mentions).toEqual([]);
  });
});

describe("documentKey", () => {
  it("keys Windows drive paths case-insensitively", () => {
    expect(documentKey("C:\\Out\\A.png")).toBe(documentKey("c:/out/a.PNG"));
    expect(documentKey("/Out/A.png")).not.toBe(documentKey("/out/a.png"));
  });
});

describe("folderHint", () => {
  it("tells inside from outside the thread folder", () => {
    expect(folderHint("/scratch/out/clip.mp4", "/work/project")).toBe("/scratch/out");
    expect(folderHint("/work/project/docs/plan.md", "/work/project")).toBe("docs");
  });

  it("keeps the end of a long path, which tells folders apart", () => {
    expect(
      folderHint("/home/user/very/deep/scratch-out/night-render/clip.mp4", "/work/project"),
    ).toBe("…/scratch-out/night-render");
  });
});

describe("serverReviewedAt", () => {
  it("reads strings and decoded dates alike", () => {
    expect(
      serverReviewedAt({
        "/a.mp4": "2026-01-02T00:00:00.000Z",
        "/b.mp4": DateTime.makeUnsafe("2026-01-03T00:00:00.000Z"),
      }),
    ).toEqual({ "/a.mp4": "2026-01-02T00:00:00.000Z", "/b.mp4": "2026-01-03T00:00:00.000Z" });
    expect(serverReviewedAt(undefined)).toEqual({});
  });
});

describe("serverPinnedFiles", () => {
  it("reads strings and decoded dates alike", () => {
    expect(
      serverPinnedFiles({
        "/a.md": { pinnedAt: DateTime.makeUnsafe("2026-01-03T00:00:00.000Z"), orderKey: "g" },
        "/b.md": { pinnedAt: "2026-01-02T00:00:00.000Z", orderKey: "n" },
      }),
    ).toEqual({
      "/a.md": { pinnedAt: "2026-01-03T00:00:00.000Z", orderKey: "g" },
      "/b.md": { pinnedAt: "2026-01-02T00:00:00.000Z", orderKey: "n" },
    });
    expect(serverPinnedFiles(undefined)).toEqual({});
  });
});

describe("documentCategory", () => {
  const table: ReadonlyArray<readonly [DocumentCategory, ReadonlyArray<string>]> = [
    ["image", ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "heic"]],
    ["video", ["mp4", "mov", "webm", "mkv", "m4v"]],
    ["document", ["doc", "docx", "docm", "odt", "rtf", "txt"]],
    ["slides", ["ppt", "pptx", "pptm", "pps", "ppsx", "ppsm", "odp"]],
    ["sheet", ["xls", "xlsx", "xlsm", "xlsb", "ods", "csv", "tsv"]],
    ["pdf", ["pdf"]],
    ["web", ["html", "htm"]],
    ["markdown", ["md", "markdown", "mdown", "mkd", "mdx"]],
    ["other", ["ts", "tsx", "json", "mp3", "wav", "zip", "xyz"]],
  ];

  it.each(table)("puts every %s extension under it, in any case", (category, extensions) => {
    for (const extension of extensions) {
      expect(documentCategory(`file.${extension}`), extension).toBe(category);
      expect(documentCategory(`FILE.${extension.toUpperCase()}`), extension).toBe(category);
    }
  });

  it("goes by the literal last extension of the basename", () => {
    expect(documentCategory("a#b.PNG")).toBe("image");
    expect(documentCategory("report.pdf.txt")).toBe("document");
    expect(documentCategory("archive.tar.gz")).toBe("other");
    expect(documentCategory("clip.mp4.zip")).toBe("other");
    expect(documentCategory("README")).toBe("other");
    expect(documentCategory(".pdf")).toBe("other");
    expect(documentCategory(".env")).toBe("other");
    expect(documentCategory("trailing.")).toBe("other");
  });
});

describe("filterDocumentItems by type", () => {
  const context = { cwd: "/work/project", homeDirectory: "/home/me" };
  const at = (minute: number) => `2026-01-01T10:${String(minute).padStart(2, "0")}:00.000Z`;
  const items = buildDocumentItems({
    changedFiles: [
      { path: "/work/project/deck.pptx", changedAt: at(1) },
      { path: "/work/project/q1.xlsx", changedAt: at(2) },
      { path: "/work/project/q2.csv", changedAt: at(3) },
      { path: "/work/project/q3.csv", changedAt: at(4) },
      { path: "/work/project/notes.txt", changedAt: at(5) },
      { path: "/work/project/old.csv", changedAt: at(6) },
    ],
    messages: [],
    context,
    reviewedAt: { "/work/project/old.csv": at(30), "/work/project/deck.pptx": at(30) },
    pinned: {
      "/work/project/q3.csv": { pinnedAt: at(40), orderKey: "n" },
      "/work/project/old.csv": { pinnedAt: at(41), orderKey: "g" },
    },
  });

  it("keeps everything for All and combines with the text filter", () => {
    expect(filterDocumentItems(items, "", null)).toBe(items);
    expect(filterDocumentItems(items, "q", "sheet").map((item) => item.name)).toEqual(
      filterDocumentItems(items, "q", null)
        .filter((item) => item.category === "sheet")
        .map((item) => item.name),
    );
    expect(filterDocumentItems(items, "q2", "sheet").map((item) => item.name)).toEqual(["q2.csv"]);
    expect(filterDocumentItems(items, "deck", "sheet")).toEqual([]);
  });

  it("leaves pinned, needs-review and reviewed groups and their order intact", () => {
    const sheets = filterDocumentItems(items, "", "sheet");
    expect(sheets.map((item) => item.name)).toEqual(["old.csv", "q3.csv", "q2.csv", "q1.xlsx"]);
    expect(sheets.filter((item) => item.pinnedAt !== null).map((item) => item.name)).toEqual([
      "old.csv",
      "q3.csv",
    ]);
    expect(
      sheets.filter((item) => item.pinnedAt === null && !item.reviewed).map((item) => item.name),
    ).toEqual(["q2.csv", "q1.xlsx"]);
    expect(filterDocumentItems(items, "", "slides").filter((item) => item.reviewed)).toHaveLength(
      1,
    );
  });
});
