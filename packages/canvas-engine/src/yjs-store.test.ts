import { describe, expect, it, vi } from "vitest";
import { BoardStore } from "./yjs-store.js";

// Keep real Yjs documents, but let each test supply the saved update before sync completes.
vi.mock("y-indexeddb", () => ({
  IndexeddbPersistence: class {
    whenSynced = Promise.resolve();
    destroy() {}
  }
}));

describe("BoardStore metadata", () => {
  it("does not publish competing defaults while loading a saved board", async () => {
    const saved = new BoardStore("design", false);
    saved.updateMeta({ title: "Order flow", theme: "dark", modeId: "architect", gridStyle: "dots" });
    const reopened = new BoardStore("design", true);
    expect(reopened.getMeta().id).toBe("design");
    expect(reopened.metaMap.size).toBe(0);
    reopened.applySnapshot(saved.exportSnapshot());
    await reopened.whenSynced();
    expect(reopened.getMeta()).toEqual(saved.getMeta());
    saved.destroy();
    reopened.destroy();
  });

  it("fills in a fresh board without replacing edits made before sync", async () => {
    const board = new BoardStore("draft", true);
    board.updateMeta({ title: "Draft notes" });
    await board.whenSynced();
    expect(board.metaMap.toJSON()).toMatchObject({ id: "draft", title: "Draft notes", theme: "vellum" });
    board.destroy();
  });

  it("still initializes in-memory boards synchronously", () => {
    const board = new BoardStore("offline", false);
    expect(board.metaMap.toJSON()).toMatchObject({ id: "offline", title: "Untitled Board" });
    board.destroy();
  });
});
