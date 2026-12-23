import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  applyOrchestrationV2ThreadFilePin,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadFilePin,
} from "./orchestrationV2.ts";

const at = DateTime.makeUnsafe("2026-01-01T10:00:00.000Z");
const thread = (pinnedFiles?: OrchestrationV2AppThread["pinnedFiles"]) =>
  ({ pinnedFiles }) as unknown as OrchestrationV2AppThread;
const apply = (
  base: OrchestrationV2AppThread,
  action: OrchestrationV2ThreadFilePin["action"],
  path: string,
  orderKey?: string,
) =>
  applyOrchestrationV2ThreadFilePin(base, {
    action,
    path,
    at,
    ...(orderKey === undefined ? {} : { orderKey }),
  });

describe("applyOrchestrationV2ThreadFilePin", () => {
  it("pins with a time and key, reorders only a pinned path, and unpins", () => {
    const pinned = apply(thread(), "pin", "/out/a.md", "m");
    expect(pinned.pinnedFiles).toEqual({ "/out/a.md": { pinnedAt: at, orderKey: "m" } });

    const moved = apply(pinned, "reorder", "/out/a.md", "c");
    expect(moved.pinnedFiles?.["/out/a.md"]).toEqual({ pinnedAt: at, orderKey: "c" });
    // A reorder of a path that is not pinned does not pin it.
    expect(apply(moved, "reorder", "/out/none.md", "c").pinnedFiles).toEqual(moved.pinnedFiles);

    expect(apply(moved, "unpin", "/out/a.md").pinnedFiles).toEqual({});
    expect(apply(thread(), "unpin", "/out/a.md").pinnedFiles).toEqual({});
  });
});
