import { Toggle } from "@base-ui/react/toggle";
import { ToggleGroup } from "@base-ui/react/toggle-group";
import { DndContext, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { SortableContext, arrayMove, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { planPinnedReorder } from "@t3tools/client-runtime/state/thread-sort";
import { formatFilePathForClipboard } from "@t3tools/client-runtime/media-actions";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type OrchestrationV2GetThreadChangedFilesResult,
  type ThreadId,
} from "@t3tools/contracts";
import { isAbsolutePath } from "@t3tools/shared/path";
import { T, useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  CopyIcon,
  FileIcon,
  FileVideoIcon,
  FolderOpenIcon,
  ImageIcon,
  Music2Icon,
  PinIcon,
  PinOffIcon,
  Undo2Icon,
} from "lucide-react";
import { useRef, useState, type MouseEvent as ReactMouseEvent } from "react";

import type { ContextMenuItem } from "@t3tools/contracts";
import { contextMenuSourceOf, openContextMenuFromKeyboard } from "../../contextMenuSource";
import { useFileContextMenu, type FileContextMenuAction } from "../../fileContextMenu";
import { readLocalApi } from "../../localApi";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useThreadPinActions, useThreadReviewActions } from "../../hooks/useThreadReviewActions";
import { cn } from "../../lib/utils";
import { rightPanelHostRef, useRightPanelStore } from "../../rightPanelStore";
import { useQuietThreadProjection, useServerConfigs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentScope } from "../../state/session";
import { SidebarPointerSensor } from "../Sidebar.pointer";
import { RelativeTimeLabel, TopStatusIcon } from "../sidebar/SidebarThreadRow";
import {
  ANCHORED_COPY_TOAST_TIMEOUT_MS,
  showAnchoredCopyErrorToast,
} from "../ui/anchoredCopyToast";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Input } from "../ui/input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";
import {
  buildDocumentItems,
  DOCUMENT_CATEGORIES,
  filterDocumentItems,
  threadDocumentsRevision,
  serverPinnedFiles,
  serverReviewedAt,
  type DocumentCategory,
  type DocumentItem,
} from "./threadDocuments.logic";

// An agent can change many files in a burst; ask once it pauses.
const DOCUMENTS_REFRESH_DELAY_MS = 1_000;
// A long list gets a filter, like the thread list's search.
const FILTER_THRESHOLD = 8;
// The sidebar's press distance before a row lifts; a shorter move is still a click.
// Module-level: useSensor memoizes on the options' identity.
const PIN_SENSOR_OPTIONS = { distance: 6, onAttach: () => {}, onFinish: () => {} };

type PinMenuAction = "pin-file" | "unpin-file";

interface ThreadDocumentsPanelProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** The thread's folder: resolves relative paths a provider or a reply reports. */
  readonly workspaceRoot: string | null;
}

/**
 * The thread's files: the ones its agents (and the tasks they delegated) changed and the ones its
 * replies link. Laid out like the thread list: files waiting for you first, then a shelf of the
 * ones you have reviewed. Hidden while there are none.
 */
export function ThreadDocumentsPanel(props: ThreadDocumentsPanelProps) {
  return <ThreadDocumentsList key={`${props.environmentId}:${props.threadId}`} {...props} />;
}

function KindIcon({ kind }: { readonly kind: DocumentItem["kind"] }) {
  const Icon =
    kind === "image"
      ? ImageIcon
      : kind === "video"
        ? FileVideoIcon
        : kind === "audio"
          ? Music2Icon
          : FileIcon;
  return <Icon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />;
}

function ThreadDocumentsList(props: ThreadDocumentsPanelProps) {
  const gt = useGT();
  const threadRef = scopeThreadRef(props.environmentId, props.threadId);
  const serverConfig = useServerConfigs().get(props.environmentId);
  const supported = serverConfig?.threadChangedFiles === true;
  const homeDirectory = serverConfig?.homeDirectory;
  // Marking files reviewed is an operation on the thread; a read-only session only looks.
  const canReview = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  // The quiet projection holds a streaming reply back until it finishes, so streaming does not
  // re-render the list.
  const structure = useQuietThreadProjection(threadRef);
  const revision = useDebouncedValue(
    threadDocumentsRevision(structure?.projection ?? null),
    DOCUMENTS_REFRESH_DELAY_MS,
  );
  const query = useEnvironmentQuery(
    supported
      ? orchestrationEnvironment.threadChangedFiles({
          environmentId: props.environmentId,
          input: { threadId: props.threadId, revision },
        })
      : null,
  );
  // A new revision is a new query; keep the last answer on screen until it lands.
  const [shown, setShown] = useState<OrchestrationV2GetThreadChangedFilesResult | null>(null);
  if (query.data !== null && query.data !== shown) setShown(query.data);

  const reviewedAt = serverReviewedAt(structure?.projection.thread.reviewedFiles);
  const reviews = useThreadReviewActions();
  const pins = useThreadPinActions();
  // A dropped order holds until the server's event lands, so the rows do not jump back and forth.
  const [dropped, setDropped] = useState<Readonly<Record<string, string>>>({});
  const serverPinned = serverPinnedFiles(structure?.projection.thread.pinnedFiles);
  const settledDrops = Object.keys(dropped).filter(
    (key) => serverPinned[key] === undefined || serverPinned[key].orderKey === dropped[key],
  );
  if (settledDrops.length > 0) {
    setDropped(
      Object.fromEntries(Object.entries(dropped).filter(([key]) => !settledDrops.includes(key))),
    );
  }
  const pinned = Object.fromEntries(
    Object.entries(serverPinned).map(([key, pin]) => [
      key,
      dropped[key] === undefined ? pin : { ...pin, orderKey: dropped[key] },
    ]),
  );
  const pinSensors = useSensors(useSensor(SidebarPointerSensor, PIN_SENSOR_OPTIONS));
  const [filter, setFilter] = useState("");
  const [category, setCategory] = useState<DocumentCategory | null>(null);
  const [reviewedOpen, setReviewedOpen] = useState(false);
  const [pendingOpen, setPendingOpen] = useState(true);
  const fileMenu = useFileContextMenu(props.environmentId);
  const items = buildDocumentItems({
    changedFiles: shown?.files ?? [],
    messages: structure?.projection.messages ?? [],
    context: { cwd: props.workspaceRoot ?? undefined, homeDirectory },
    reviewedAt,
    pinned,
  });
  if (!supported || items.length === 0) return null;

  const visible = filterDocumentItems(items, filter, category);
  const pinnedItems = visible.filter((item) => item.pinnedAt !== null);
  const pending = visible.filter((item) => item.pinnedAt === null && !item.reviewed);
  const reviewed = visible.filter((item) => item.pinnedAt === null && item.reviewed);
  const filtering = filter.trim() !== "" || category !== null;
  // Pinned files that wait for review count for Mark all reviewed, not for the Needs review list.
  const pinnedToReview = pinnedItems.filter((item) => !item.reviewed);
  const waitingCount = pending.length + pinnedToReview.length;
  // A filter can hide files that wait, and then "nothing waiting" would not be true.
  const nothingWaiting =
    visible.length > 0 &&
    waitingCount === 0 &&
    (!filtering || items.every((item) => item.reviewed));

  const open = (item: DocumentItem) => {
    const rightPanel = useRightPanelStore.getState();
    rightPanel.openFile(rightPanelHostRef(threadRef), item.openPath, item.line);
    // Opening the file narrows the chat, which folds the details card into its popover; keep it open.
    rightPanel.setThreadPanelOpen(threadRef, "popover", true);
    // A file already reviewed has nothing to record.
    if (!item.reviewed) reviews.markOpenedFileReviewed(threadRef, item.path);
  };
  const toggleReviewed = (item: DocumentItem) => {
    if (item.reviewed) reviews.markForReview(threadRef, item.path);
    else reviews.markReviewed(threadRef, [item.path]);
  };
  // The menu takes a path inside a root. These files can be anywhere, so the root is their folder;
  // a path that could not be resolved has none, and gets no menu.
  const togglePinned = (item: DocumentItem) => {
    if (item.pinnedAt === null) pins.pin(threadRef, item.path);
    else pins.unpin(threadRef, item.path);
  };
  const handlePinDragEnd = async (event: DragEndEvent) => {
    const { active, over } = event;
    if (over === null || active.id === over.id) return;
    const ids = pinnedItems.map((item) => item.key);
    const from = ids.indexOf(String(active.id));
    const to = ids.indexOf(String(over.id));
    if (from < 0 || to < 0) return;
    const assignments = planPinnedReorder({
      orderedIds: arrayMove(ids, from, to),
      keysById: new Map(Object.entries(pinned).map(([key, pin]) => [key, pin.orderKey])),
      movedId: String(active.id),
    });
    if (assignments.length === 0) return;
    setDropped((current) => ({
      ...current,
      ...Object.fromEntries(assignments.map((entry) => [entry.id, entry.orderKey])),
    }));
    for (const entry of assignments) {
      const item = pinnedItems.find((candidate) => candidate.key === entry.id);
      if (item === undefined) continue;
      if (!(await pins.reorder(threadRef, item.path, entry.orderKey))) {
        setDropped((current) =>
          Object.fromEntries(
            Object.entries(current).filter(([key]) => !assignments.some((a) => a.id === key)),
          ),
        );
        return;
      }
    }
  };
  const menuTarget = (item: DocumentItem) => ({
    environmentId: props.environmentId,
    filePath: item.name,
    workspaceRoot: isAbsolutePath(item.path)
      ? item.path.slice(0, item.path.length - item.name.length)
      : undefined,
  });

  // The same menu as the file browser: open with the host's default app, reveal, or open with an
  // editor. Opening it outside T3 counts as reviewing it.
  const showMenu = async (item: DocumentItem, event: ReactMouseEvent<HTMLElement>) => {
    const api = readLocalApi();
    const target = menuTarget(item);
    const fileItems = fileMenu.buildItems(target);
    const items: ContextMenuItem<FileContextMenuAction | PinMenuAction>[] = [...fileItems];
    if (canReview) {
      items.push(
        item.pinnedAt === null
          ? { id: "pin-file", label: gt`Pin`, icon: "pin", separatorBefore: fileItems.length > 0 }
          : {
              id: "unpin-file",
              label: gt`Unpin`,
              icon: "pin-off",
              separatorBefore: fileItems.length > 0,
            },
      );
    }
    if (api === undefined || items.length === 0) return;
    event.preventDefault();
    // The details card has a menu of its own.
    event.stopPropagation();
    const clicked = await api.contextMenu.show(
      items,
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    );
    if (clicked === null) return;
    // The pin items are ours; the rest belongs to the shared file menu.
    if (clicked === "pin-file" || clicked === "unpin-file") {
      togglePinned(item);
      return;
    }
    await fileMenu.activate(clicked as FileContextMenuAction, target);
    if (clicked !== "reveal-in-folder" && !item.reviewed) {
      reviews.markOpenedFileReviewed(threadRef, item.path);
    }
  };

  const renderRow = (item: DocumentItem) => {
    const Row = item.pinnedAt !== null && pinSortable ? SortableDocumentRow : DocumentRow;
    return (
      <Row
        key={item.key}
        item={item}
        workspaceRoot={props.workspaceRoot}
        revealLabel={isAbsolutePath(item.path) ? fileMenu.capabilities.revealLabel : undefined}
        onOpen={() => open(item)}
        onToggleReviewed={() => toggleReviewed(item)}
        onReveal={() => void fileMenu.activate("reveal-in-folder", menuTarget(item))}
        onContextMenu={(event) => void showMenu(item, event)}
        canReview={canReview}
        onTogglePinned={() => togglePinned(item)}
      />
    );
  };
  // Dragging reorders the whole pinned group; a filtered view hides some of it.
  const pinSortable = canReview && !filtering && pinnedItems.length > 1;

  return (
    <ThreadDetailsSection
      headingId="thread-details-documents-heading"
      title={gt({ context: "thread details section: files the agents changed" })`Documents`}
      data-thread-documents-panel
      actions={
        canReview && waitingCount > 0 ? (
          <ThreadDetailsControl
            part="meta"
            size="xs"
            variant="ghost"
            onClick={() =>
              // The newest first, as listed; the server keeps at most that many marks.
              reviews.markReviewed(
                threadRef,
                [...pinnedToReview, ...pending].map((item) => item.path),
              )
            }
          >
            <T>Mark all reviewed</T>
          </ThreadDetailsControl>
        ) : null
      }
    >
      <div>
        <DocumentCategoryChips
          category={category}
          onChange={setCategory}
          available={new Set(items.map((item) => item.category))}
        />
        {items.length > FILTER_THRESHOLD ? (
          <div className="px-2.5 pb-1">
            <Input
              aria-label={gt`Filter files`}
              placeholder={gt`Filter files`}
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
          </div>
        ) : null}
        {pinnedItems.length > 0 ? (
          <>
            {/* Pinned rows carry the pin glyph, as the thread list's do, so the group has no header. */}
            <DndContext
              sensors={pinSensors}
              autoScroll={false}
              modifiers={[restrictToVerticalAxis, restrictToFirstScrollableAncestor]}
              onDragEnd={(event) => void handlePinDragEnd(event)}
            >
              <SortableContext items={pinnedItems.map((item) => item.key)}>
                <ul
                  aria-label={gt`Pinned`}
                  data-thread-documents-list
                  className="m-0 max-h-[16rem] list-none overflow-y-auto p-0"
                >
                  {pinnedItems.map(renderRow)}
                </ul>
              </SortableContext>
            </DndContext>
            {/* The sidebar's boundary line between pinned threads and the rest, without its label. */}
            {pending.length > 0 || reviewed.length > 0 || nothingWaiting ? (
              <div aria-hidden className="mx-2.5 my-1 h-px bg-sidebar-foreground/25" />
            ) : null}
          </>
        ) : null}
        {visible.length === 0 ? (
          <p className="px-2.5 py-1.5 text-2xs text-muted-foreground">
            <T>No files match.</T>
          </p>
        ) : nothingWaiting ? (
          <p className="px-2.5 py-1.5 text-2xs text-muted-foreground">
            <T>Nothing waiting for review.</T>
          </p>
        ) : // Pinned files that wait say so on their own rows, above; an empty list needs no header.
        pending.length === 0 ? null : (
          <>
            <CollapsibleSectionHeader
              variant="panel"
              expanded={pendingOpen}
              onClick={() => setPendingOpen(!pendingOpen)}
              accessory={
                <span className="font-normal tabular-nums">
                  {/* The server lists the newest changes; a plus says older ones are left out. */}
                  {shown?.truncated ? `${pending.length}+` : pending.length}
                </span>
              }
            >
              <T>Needs review</T>
            </CollapsibleSectionHeader>
            {pendingOpen ? (
              <ul
                aria-label={gt`Needs review`}
                data-thread-documents-list
                className="m-0 max-h-[16rem] list-none overflow-y-auto p-0"
              >
                {pending.map(renderRow)}
              </ul>
            ) : null}
          </>
        )}
        {reviewed.length > 0 ? (
          <>
            <CollapsibleSectionHeader
              variant="panel"
              expanded={reviewedOpen}
              onClick={() => setReviewedOpen(!reviewedOpen)}
              accessory={<span className="font-normal tabular-nums">{reviewed.length}</span>}
            >
              <T>Reviewed</T>
            </CollapsibleSectionHeader>
            {reviewedOpen ? (
              <ul
                aria-label={gt`Reviewed`}
                data-thread-documents-list
                className="m-0 max-h-[16rem] list-none overflow-y-auto p-0"
              >
                {reviewed.map(renderRow)}
              </ul>
            ) : null}
          </>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}

/**
 * Single-select type chips in the type of the section's header action, so the row reads as part
 * of the card. All is the way back; the pressed chip stays pressed.
 */
function DocumentCategoryChips(props: {
  readonly category: DocumentCategory | null;
  readonly onChange: (category: DocumentCategory | null) => void;
  /** Categories that have at least one file. */
  readonly available: ReadonlySet<DocumentCategory>;
}) {
  const gt = useGT();
  const labels: Record<DocumentCategory, string> = {
    image: gt({ context: "file type filter: pictures" })`Images`,
    video: gt({ context: "file type filter: video files" })`Video`,
    document: gt({ context: "file type filter: Word and text documents" })`Documents`,
    slides: gt({ context: "file type filter: presentation slides" })`Slides`,
    sheet: gt({ context: "file type filter: spreadsheets and tables" })`Sheets`,
    pdf: gt({ context: "file type filter: PDF files" })`PDF`,
    web: gt({ context: "file type filter: web pages (HTML)" })`Web`,
    markdown: gt({ context: "file type filter: Markdown files" })`Markdown`,
    other: gt({ context: "file type filter: every other kind of file" })`Other`,
  };
  const chips: ReadonlyArray<readonly [DocumentCategory | "all", string]> = [
    ["all", gt({ context: "file type filter: every file" })`All`],
    ...DOCUMENT_CATEGORIES.map((entry) => [entry, labels[entry]] as const),
  ];
  const selected = props.category ?? "all";
  return (
    <ToggleGroup
      aria-label={gt`Filter by type`}
      // The chips' own padding lines their labels up with the rows' text.
      className="flex flex-wrap px-1.5 pb-1"
      value={[selected]}
      onValueChange={(next) => {
        const value = next[0];
        if (value === "all") props.onChange(null);
        else if (DOCUMENT_CATEGORIES.some((entry) => entry === value)) {
          props.onChange(value as DocumentCategory);
        }
      }}
    >
      {chips.map(([value, label]) => (
        <Toggle
          key={value}
          value={value}
          disabled={value !== "all" && value !== selected && !props.available.has(value)}
          render={
            <ThreadDetailsControl part="chip" tone={value === selected ? "primary" : "default"} />
          }
        >
          {label}
        </Toggle>
      ))}
    </ToggleGroup>
  );
}

/** A pinned row: dragged by the row itself, like the sidebar's pinned threads. */
function SortableDocumentRow(props: Parameters<typeof DocumentRow>[0]) {
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: props.item.key,
  });
  return (
    <DocumentRow
      {...props}
      sortable={{ listeners, setNodeRef, transform, transition, isDragging }}
    />
  );
}

function DocumentRow(props: {
  readonly item: DocumentItem;
  readonly workspaceRoot: string | null;
  readonly revealLabel: string | undefined;
  readonly canReview: boolean;
  readonly onOpen: () => void;
  readonly onToggleReviewed: () => void;
  readonly onReveal: () => void;
  readonly onContextMenu: (event: ReactMouseEvent<HTMLElement>) => void;
  readonly onTogglePinned: () => void;
  /** Set when the row sorts among the pinned files. */
  readonly sortable?: Pick<
    ReturnType<typeof useSortable>,
    "listeners" | "setNodeRef" | "transform" | "transition" | "isDragging"
  >;
}) {
  const { item, sortable } = props;
  const gt = useGT();
  const m = useMessages();
  const copyRef = useRef<HTMLButtonElement>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
    onError: (error) => showAnchoredCopyErrorToast(copyRef, error, m),
    timeout: ANCHORED_COPY_TOAST_TIMEOUT_MS,
  });
  const pinned = item.pinnedAt !== null;
  const source =
    item.changedAt !== null && item.mentionedAt !== null
      ? gt({
          context: "document source: changed by an agent and linked in a reply",
        })`Changed and mentioned`
      : item.changedAt !== null
        ? gt({ context: "document source: changed by an agent" })`Changed`
        : item.mentionedAt !== null
          ? gt({ context: "document source: linked in a reply" })`Mentioned`
          : gt`Pinned`;

  return (
    <li
      ref={sortable?.setNodeRef}
      style={
        sortable
          ? {
              transform: CSS.Translate.toString(sortable.transform),
              transition: sortable.transition,
            }
          : undefined
      }
      {...sortable?.listeners}
      className={cn(
        "group/doc-row relative flex items-center rounded-lg",
        item.reviewed && !pinned && "opacity-60 hover:opacity-100 focus-within:opacity-100",
        // The lifted row, as the sidebar styles one.
        sortable?.isDragging && "relative z-20 bg-card opacity-100 shadow-lg",
      )}
    >
      <ThreadDetailsControl
        part="row"
        multiline
        className="w-full min-w-0 flex-1"
        title={item.path}
        onClick={props.onOpen}
        onContextMenu={props.onContextMenu}
        onKeyDown={openContextMenuFromKeyboard}
      >
        <KindIcon kind={item.kind} />
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground/80">
              {item.name}
            </span>
            {/* Status and time, as a thread row shows them. Hover or focus swaps in the actions. */}
            <span
              className={cn(
                "flex min-w-[4.5rem] shrink-0 items-center justify-end gap-1 text-xs font-normal tabular-nums text-secondary-label",
                "group-hover/doc-row:invisible group-has-[:focus-visible]/doc-row:invisible pointer-coarse:hidden",
                // Room for the pin glyph, which sits at the row's edge.
                pinned && "mr-5",
              )}
            >
              {item.reviewed ? (
                <RelativeTimeLabel timestamp={item.activityAt} />
              ) : (
                // Like a thread row's unseen "Done": the status takes the time's place.
                <span className="inline-flex items-center gap-1 font-medium text-success-foreground">
                  <TopStatusIcon icon="done" />
                  {item.reviewedBefore
                    ? gt({
                        context: "file status: changed or linked again since you reviewed it",
                      })`Updated`
                    : gt({ context: "file status: not opened yet" })`New`}
                </span>
              )}
            </span>
          </span>
          <span className="block truncate text-2xs font-normal text-muted-foreground">
            {source}
            {item.folder === "" ? null : ` · ${item.folder}`}
          </span>
        </span>
      </ThreadDetailsControl>
      {pinned ? (
        <PinnedGlyph name={item.name} canUnpin={props.canReview} onUnpin={props.onTogglePinned} />
      ) : null}
      <span
        className={cn(
          "pointer-events-none absolute top-1.5 right-1 flex items-center gap-0.5 opacity-0",
          // The pin glyph keeps the edge, so its press unpins.
          pinned && "right-7 pointer-coarse:right-1",
          "group-hover/doc-row:pointer-events-auto group-hover/doc-row:opacity-100",
          "group-has-[:focus-visible]/doc-row:pointer-events-auto group-has-[:focus-visible]/doc-row:opacity-100",
          "pointer-coarse:pointer-events-auto pointer-coarse:opacity-100",
        )}
      >
        {props.revealLabel !== undefined ? (
          <SharedTooltipTrigger
            side="left"
            render={
              <ThreadDetailsControl
                size="icon-xs"
                variant="ghost"
                part="icon"
                aria-label={props.revealLabel}
                onClick={props.onReveal}
              />
            }
            label={props.revealLabel}
          >
            <FolderOpenIcon aria-hidden className="size-3.5" />
          </SharedTooltipTrigger>
        ) : null}
        <SharedTooltipTrigger
          side="left"
          render={
            <ThreadDetailsControl
              ref={copyRef}
              size="icon-xs"
              variant="ghost"
              part="icon"
              aria-label={gt`Copy path`}
              onClick={() =>
                copyToClipboard(
                  formatFilePathForClipboard(item.path, props.workspaceRoot ?? undefined),
                  undefined,
                )
              }
            />
          }
          label={isCopied ? <T>Copied</T> : <T>Copy path</T>}
        >
          {isCopied ? (
            <CheckIcon aria-hidden className="size-3.5 text-success" />
          ) : (
            <CopyIcon aria-hidden className="size-3.5" />
          )}
        </SharedTooltipTrigger>
        {props.canReview ? (
          <SharedTooltipTrigger
            side="left"
            render={
              <ThreadDetailsControl
                size="icon-xs"
                variant="ghost"
                part="icon"
                aria-label={
                  pinned ? gt`Unpin ${{ name: item.name }}` : gt`Pin ${{ name: item.name }}`
                }
                onClick={props.onTogglePinned}
              />
            }
            label={pinned ? <T>Unpin</T> : <T>Pin</T>}
          >
            {pinned ? <PinOffIcon className="size-3.5" /> : <PinIcon className="size-3.5" />}
          </SharedTooltipTrigger>
        ) : null}
        {props.canReview ? (
          <SharedTooltipTrigger
            side="left"
            render={
              <ThreadDetailsControl
                size="icon-xs"
                variant="ghost"
                part="icon"
                aria-label={
                  item.reviewed
                    ? gt`Mark ${{ name: item.name }} for review again`
                    : gt`Mark ${{ name: item.name }} reviewed`
                }
                onClick={props.onToggleReviewed}
              />
            }
            label={item.reviewed ? <T>Mark for review again</T> : <T>Mark reviewed</T>}
          >
            {item.reviewed ? (
              <Undo2Icon className="size-3.5" />
            ) : (
              <CheckIcon className="size-3.5" />
            )}
          </SharedTooltipTrigger>
        ) : null}
      </span>
    </li>
  );
}

/**
 * The pin glyph a pinned thread shows in the sidebar, where the time would be: pressing it unpins,
 * and it stops the press from also opening the row.
 */
function PinnedGlyph(props: {
  readonly name: string;
  readonly canUnpin: boolean;
  readonly onUnpin: () => void;
}) {
  const gt = useGT();
  return (
    <span
      className={cn(
        "absolute top-2.5 right-2.5 z-10 flex items-center gap-1 pointer-coarse:hidden",
      )}
    >
      {props.canUnpin ? (
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              aria-label={gt`Unpin ${{ name: props.name }}`}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                props.onUnpin();
              }}
              className="group/unpin inline-flex cursor-pointer items-center rounded-sm text-muted-foreground/65 outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
          label={<T>Unpin</T>}
        >
          <PinIcon
            aria-hidden
            className="size-3 shrink-0 group-hover/unpin:hidden group-focus-visible/unpin:hidden"
          />
          <PinOffIcon
            aria-hidden
            className="hidden size-3 shrink-0 group-hover/unpin:block group-focus-visible/unpin:block"
          />
        </SharedTooltipTrigger>
      ) : (
        <PinIcon
          aria-label={gt`Pinned`}
          role="img"
          className="size-3 shrink-0 text-muted-foreground/65"
        />
      )}
    </span>
  );
}
