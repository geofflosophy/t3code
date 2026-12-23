import {
  AuthOrchestrationOperateScope,
  MAX_REVIEWED_FILES_PER_THREAD,
  type ScopedThreadRef,
} from "@t3tools/contracts";

import { documentKey } from "../components/chat/threadDocuments.logic";
import { readEnvironmentSupportsThreadChangedFiles } from "../state/entities";
import { readEnvironmentScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";

/** Whether this client may record reviews on the thread's server, read when a command is about to go out. */
function canReview(ref: ScopedThreadRef) {
  return (
    readEnvironmentSupportsThreadChangedFiles(ref.environmentId) &&
    readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope)
  );
}

/**
 * Reviewed files live on the server, so every device sees them. Nothing is sent to a server that
 * lacks the commands or to a read-only session. Capability and scope are read at call time, so
 * callers such as markdown links do not subscribe to them.
 */
export function useThreadReviewActions() {
  const reviewFiles = useAtomCommand(threadEnvironment.reviewFiles);
  const reviewFilesQuietly = useAtomCommand(threadEnvironment.reviewFiles, {
    reportFailure: false,
  });
  const unreviewFile = useAtomCommand(threadEnvironment.unreviewFile);

  const send = (run: typeof reviewFiles, ref: ScopedThreadRef, paths: ReadonlyArray<string>) => {
    // Newest first, so the paths past the server's limit are the oldest ones.
    const keys = [...new Set(paths.map(documentKey))].slice(0, MAX_REVIEWED_FILES_PER_THREAD);
    if (keys.length === 0 || !canReview(ref)) return;
    void run({
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, paths: keys },
    });
  };

  return {
    /** An explicit press: a failure is reported. `paths` newest first. */
    markReviewed: (ref: ScopedThreadRef, paths: ReadonlyArray<string>) =>
      send(reviewFiles, ref, paths),
    /** A side effect of opening a file: a failure stays silent. */
    markOpenedFileReviewed: (ref: ScopedThreadRef, path: string) =>
      send(reviewFilesQuietly, ref, [path]),
    markForReview: (ref: ScopedThreadRef, path: string) => {
      if (!canReview(ref)) return;
      void unreviewFile({
        environmentId: ref.environmentId,
        input: { threadId: ref.threadId, path: documentKey(path) },
      });
    },
  };
}

/**
 * Pinned files live on the server with the thread, so every device sees them. Pinning takes the
 * same scope and capability as reviewing. A new pin lands on top; the server places it.
 */
export function useThreadPinActions() {
  const pinFile = useAtomCommand(threadEnvironment.pinFile);
  const unpinFile = useAtomCommand(threadEnvironment.unpinFile);
  const reorderPinnedFile = useAtomCommand(threadEnvironment.reorderPinnedFile);

  return {
    pin: (ref: ScopedThreadRef, path: string) => {
      if (!canReview(ref)) return;
      void pinFile({
        environmentId: ref.environmentId,
        input: { threadId: ref.threadId, path: documentKey(path) },
      });
    },
    unpin: (ref: ScopedThreadRef, path: string) => {
      if (!canReview(ref)) return;
      void unpinFile({
        environmentId: ref.environmentId,
        input: { threadId: ref.threadId, path: documentKey(path) },
      });
    },
    /** Resolves false when the move was not recorded. */
    reorder: async (ref: ScopedThreadRef, path: string, orderKey: string) => {
      if (!canReview(ref)) return false;
      const result = await reorderPinnedFile({
        environmentId: ref.environmentId,
        input: { threadId: ref.threadId, path: documentKey(path), orderKey },
      });
      return result._tag !== "Failure";
    },
  };
}
