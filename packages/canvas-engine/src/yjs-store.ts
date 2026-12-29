import * as Y from "yjs";
import { IndexeddbPersistence } from "y-indexeddb";
import {
  canRoleMutateElement,
  type BoardElement,
  type BoardMeta,
  type MemoryEntry,
  type ProposalGroupSummary,
  type RoomRole,
  type SceneGraph
} from "@inkpair/schema";
import { elementToRect, unionRects } from "@inkpair/layout-engine";

export const HUMAN_ORIGIN = "inkpair:human";
export const AI_ORIGIN = "inkpair:ai";
export const EXTERNAL_AGENT_ORIGIN = "inkpair:external";

export class BoardStore {
  readonly doc: Y.Doc;
  readonly elementsMap: Y.Map<BoardElement>;
  readonly memoryMap: Y.Map<MemoryEntry>;
  readonly metaMap: Y.Map<unknown>;
  readonly undoManager: Y.UndoManager;
  private persistence: IndexeddbPersistence | null = null;
  private readonly ready: Promise<void>;
  private readonly createdAt = Date.now();
  private listeners = new Set<() => void>();
  private role: RoomRole = "owner";

  constructor(private readonly boardId: string, enableIndexedDb = typeof indexedDB !== "undefined", initialSnapshot?: Uint8Array) {
    this.doc = new Y.Doc();
    if (initialSnapshot) {
      Y.applyUpdate(this.doc, initialSnapshot, HUMAN_ORIGIN);
    }
    this.elementsMap = this.doc.getMap<BoardElement>("elements");
    this.memoryMap = this.doc.getMap<MemoryEntry>("memory");
    this.metaMap = this.doc.getMap<unknown>("meta");

    this.undoManager = new Y.UndoManager([this.elementsMap, this.memoryMap], {
      trackedOrigins: new Set([HUMAN_ORIGIN, AI_ORIGIN, EXTERNAL_AGENT_ORIGIN])
    });

    // Coalesce multi-map edits (e.g. elementsMap + metaMap.updatedAt) into a single notification per transaction.
    this.doc.on("afterTransaction", (tx) => {
      const changed = tx.changed as unknown as Map<unknown, unknown>;
      if (changed.has(this.elementsMap) || changed.has(this.memoryMap) || changed.has(this.metaMap)) {
        for (const fn of this.listeners) fn();
      }
    });

    if (enableIndexedDb) {
      this.persistence = new IndexeddbPersistence(`inkpair-board-${boardId}`, this.doc);
      // Defaults written before replay would compete with saved values as concurrent Yjs edits.
      this.ready = this.persistence.whenSynced.then(() => this.initializeMeta());
    } else {
      this.initializeMeta();
      this.ready = Promise.resolve();
    }
  }

  private initializeMeta(): void {
    if (this.metaMap.has("id")) return;
    this.doc.transact(() => {
      for (const [key, value] of Object.entries(this.getMeta())) {
        if (!this.metaMap.has(key)) this.metaMap.set(key, value);
      }
    }, HUMAN_ORIGIN);
  }

  whenSynced(): Promise<void> {
    return this.ready;
  }

  setRole(role: RoomRole): void {
    this.role = role;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  getMeta(): BoardMeta {
    return {
      id: String(this.metaMap.get("id") ?? this.boardId),
      title: String(this.metaMap.get("title") ?? "Untitled Board"),
      theme: (this.metaMap.get("theme") as BoardMeta["theme"]) ?? "vellum",
      gridStyle: (this.metaMap.get("gridStyle") as BoardMeta["gridStyle"]) ?? "grid",
      defaultStyle: (this.metaMap.get("defaultStyle") as BoardMeta["defaultStyle"]) ?? "sketchy",
      modeId: (this.metaMap.get("modeId") as BoardMeta["modeId"]) ?? "tutor",
      createdAt: Number(this.metaMap.get("createdAt") ?? this.createdAt),
      updatedAt: Number(this.metaMap.get("updatedAt") ?? this.createdAt)
    };
  }

  updateMeta(patch: Partial<BoardMeta>): void {
    this.doc.transact(() => {
      for (const [k, v] of Object.entries(patch)) {
        if (v !== undefined) this.metaMap.set(k, v);
      }
      this.metaMap.set("updatedAt", Date.now());
    }, HUMAN_ORIGIN);
  }

  getElements(): BoardElement[] {
    const out: BoardElement[] = [];
    this.elementsMap.forEach((v) => out.push(v));
    out.sort((a, b) => a.zIndex - b.zIndex || a.createdAt - b.createdAt);
    return out;
  }

  getElement(id: string): BoardElement | undefined {
    return this.elementsMap.get(id);
  }

  getNextZIndex(): number {
    let max = 0;
    this.elementsMap.forEach((v) => {
      if (v.zIndex > max) max = v.zIndex;
    });
    return max + 1;
  }

  upsertElement(
    el: BoardElement,
    origin: string = HUMAN_ORIGIN,
    actorRole: RoomRole = this.role
  ): boolean {
    const existing = this.elementsMap.get(el.id);
    const op = existing ? "update" : "create";
    if (!canRoleMutateElement(actorRole, existing ?? el, op)) {
      return false;
    }
    this.doc.transact(() => {
      this.elementsMap.set(el.id, { ...el, updatedAt: Date.now() });
      this.metaMap.set("updatedAt", Date.now());
    }, origin);
    return true;
  }

  updateElement(
    id: string,
    patch: Partial<BoardElement>,
    origin: string = HUMAN_ORIGIN,
    actorRole: RoomRole = this.role
  ): boolean {
    const existing = this.elementsMap.get(id);
    if (!existing) return false;
    if (!canRoleMutateElement(actorRole, existing, "update")) return false;
    this.doc.transact(() => {
      this.elementsMap.set(id, { ...existing, ...patch, updatedAt: Date.now() });
      this.metaMap.set("updatedAt", Date.now());
    }, origin);
    return true;
  }

  deleteElement(id: string, origin: string = HUMAN_ORIGIN, actorRole: RoomRole = this.role): boolean {
    const existing = this.elementsMap.get(id);
    if (!existing) return false;
    if (!canRoleMutateElement(actorRole, existing, "delete")) return false;
    this.doc.transact(() => {
      this.elementsMap.delete(id);
      this.metaMap.set("updatedAt", Date.now());
    }, origin);
    return true;
  }

  /**
   * Removes every AI/external element created during a single `turnEpoch` in one atomic Undo-able transaction
   * (powers the one-click "Undo Last AI Turn" button without ever touching human sketches).
   */
  undoAiTurn(turnEpoch?: number): number {
    const aiElements: BoardElement[] = [];
    this.elementsMap.forEach((el) => {
      if ((el.author.kind === "ai" || el.author.kind === "external_agent") && !el.locked && el.turnEpoch !== undefined) {
        aiElements.push(el);
      }
    });
    if (aiElements.length === 0) return 0;
    const targetEpoch = turnEpoch ?? Math.max(...aiElements.map((e) => e.turnEpoch ?? 0));
    const toRemove = aiElements.filter((e) => e.turnEpoch === targetEpoch).map((e) => e.id);
    if (toRemove.length === 0) return 0;
    this.doc.transact(() => {
      for (const id of toRemove) this.elementsMap.delete(id);
      this.metaMap.set("updatedAt", Date.now());
    }, HUMAN_ORIGIN);
    return toRemove.length;
  }

  /**
   * Atomically applies a batch of node positions & re-routed arrows (used by Auto-Tidy, fully Undo-able).
   */
  applyLayoutBatch(
    movedNodes: Array<{ id: string; x: number; y: number }>,
    reroutedEdges: Array<{ id: string; points: Array<{ x: number; y: number }>; x: number; y: number; w: number; h: number }>,
    origin: string = HUMAN_ORIGIN
  ): number {
    let changed = 0;
    const now = Date.now();
    this.doc.transact(() => {
      for (const m of movedNodes) {
        const el = this.elementsMap.get(m.id);
        if (!el || el.locked) continue;
        this.elementsMap.set(m.id, { ...el, x: m.x, y: m.y, updatedAt: now });
        changed++;
      }
      for (const e of reroutedEdges) {
        const el = this.elementsMap.get(e.id);
        if (!el) continue;
        this.elementsMap.set(e.id, { ...el, points: e.points, x: e.x, y: e.y, w: e.w, h: e.h, updatedAt: now });
        changed++;
      }
      if (changed > 0) this.metaMap.set("updatedAt", now);
    }, origin);
    return changed;
  }

  commitProposalGroup(groupId: string): number {
    let count = 0;
    this.doc.transact(() => {
      this.elementsMap.forEach((el, key) => {
        if (el.proposalGroupId === groupId && el.layer === "draft") {
          this.elementsMap.set(key, {
            ...el,
            layer: "committed",
            proposalGroupId: undefined,
            updatedAt: Date.now()
          });
          count++;
        }
      });
    }, HUMAN_ORIGIN);
    return count;
  }

  discardProposalGroup(groupId: string): number {
    const toDelete: string[] = [];
    this.elementsMap.forEach((el, key) => {
      if (el.proposalGroupId === groupId && el.layer === "draft") {
        toDelete.push(key);
      }
    });
    this.doc.transact(() => {
      for (const id of toDelete) this.elementsMap.delete(id);
    }, HUMAN_ORIGIN);
    return toDelete.length;
  }

  getProposalGroups(): ProposalGroupSummary[] {
    const groups = new Map<string, BoardElement[]>();
    this.elementsMap.forEach((el) => {
      if (el.layer === "draft" && el.proposalGroupId) {
        const list = groups.get(el.proposalGroupId) ?? [];
        list.push(el);
        groups.set(el.proposalGroupId, list);
      }
    });
    const out: ProposalGroupSummary[] = [];
    for (const [groupId, els] of groups.entries()) {
      const box = unionRects(els.map(elementToRect));
      out.push({
        groupId,
        summary: String((els[0]?.meta?.proposalSummary as string | undefined) ?? "Proposed update"),
        elementIds: els.map((e) => e.id),
        bbox: [box.x, box.y, box.x + box.w, box.y + box.h]
      });
    }
    return out;
  }

  addMemory(entry: MemoryEntry, origin: string = AI_ORIGIN): void {
    this.doc.transact(() => {
      this.memoryMap.set(entry.id, entry);
    }, origin);
  }

  getMemory(): MemoryEntry[] {
    const out: MemoryEntry[] = [];
    this.memoryMap.forEach((v) => out.push(v));
    out.sort((a, b) => a.createdAt - b.createdAt);
    return out;
  }

  removeMemory(id: string): void {
    this.doc.transact(() => {
      this.memoryMap.delete(id);
    }, HUMAN_ORIGIN);
  }

  undo(): void {
    this.undoManager.undo();
  }

  redo(): void {
    this.undoManager.redo();
  }

  canUndo(): boolean {
    return this.undoManager.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.undoManager.redoStack.length > 0;
  }

  exportSnapshot(): Uint8Array {
    return Y.encodeStateAsUpdate(this.doc);
  }

  applySnapshot(update: Uint8Array): void {
    Y.applyUpdate(this.doc, update, HUMAN_ORIGIN);
  }

  toSceneGraph(): SceneGraph {
    const meta = this.getMeta();
    const els = this.getElements();
    const nodes = els
      .filter((e) => e.type !== "arrow" && e.type !== "line")
      .map((e) => ({
        id: e.id,
        type: e.type,
        text: e.text,
        semanticRole: e.semanticRole,
        layer: e.layer,
        author: e.author.kind,
        locked: e.locked,
        bbox: [Math.round(e.x), Math.round(e.y), Math.round(e.x + e.w), Math.round(e.y + e.h)] as [
          number,
          number,
          number,
          number
        ],
        parentFrameId: e.parentFrameId,
        proposalGroupId: e.proposalGroupId
      }));
    const edges = els
      .filter((e) => e.type === "arrow" || e.type === "line")
      .map((e) => ({
        id: e.id,
        fromId: e.from?.elementId,
        toId: e.to?.elementId,
        label: e.text,
        layer: e.layer
      }));
    const pendingProposals = this.getProposalGroups().map((g) => ({
      groupId: g.groupId,
      elementIds: g.elementIds
    }));
    return {
      boardId: meta.id,
      title: meta.title,
      nodeCount: nodes.length,
      nodes,
      edges,
      pendingProposals,
      capturedAt: Date.now()
    };
  }

  destroy(): void {
    this.persistence?.destroy();
    this.undoManager.destroy();
    this.doc.destroy();
  }
}
