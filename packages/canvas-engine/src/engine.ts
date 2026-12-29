import type { BoardElement, BoardTheme, DeicticContext, ElementComment, ElementType, GridStyle, Point, RenderStyle } from "@inkpair/schema";
import { computeCameraFit, computeTidyLayout, elementToRect, routeSmartConnector } from "@inkpair/layout-engine";
import { AnimationController, easeOutCubic } from "./animator.js";
import { drawBackgroundGrid, drawElement, drawLiveOverlay, setImageLoadCallback, type CameraState, type SnapGuide } from "./renderer.js";
import { SpatialIndex } from "./spatial-index.js";
import { captureViewportJpeg, type SnapshotResult } from "./snapshot.js";
import { THEME_PALETTES } from "./themes.js";
import { BoardStore, HUMAN_ORIGIN } from "./yjs-store.js";

export type ToolId =
  | "select"
  | "hand"
  | "pen"
  | "highlighter"
  | "laser"
  | "rect"
  | "ellipse"
  | "diamond"
  | "sticky"
  | "arrow"
  | "text"
  | "frame"
  | "subboard_portal"
  | "eraser";

export interface EngineCallbacks {
  onZoomChange?: (zoom: number) => void;
  onCameraChange?: (camera: CameraState) => void;
  onToolChange?: (tool: ToolId) => void;
  onSelectionChange?: (ids: string[]) => void;
  onRequestTextEdit?: (elementId: string, screenRect: { x: number; y: number; w: number; h: number }) => void;
  onHumanStrokeCommit?: (bbox: [number, number, number, number]) => void;
  onPenInterrupt?: (worldPoint: Point) => void;
  onLaserCircle?: (elementIds: string[], bbox: [number, number, number, number]) => void;
  onDoubleClickPortal?: (targetBoardId: string) => void;
  onViewportSettle?: () => void;
  onContextMenu?: (payload: { hitId: string | null; screenX: number; screenY: number; worldX: number; worldY: number }) => void;
  onLocalCursorMove?: (worldX: number, worldY: number) => void;
  onCreatePortalBoard?: (title: string) => string;
  onPenTelemetry?: (speedPxPerSec: number, penDown: boolean) => void;
  onOverlayTick?: (now: number) => void;
}

export class CanvasEngine {
  readonly store: BoardStore;
  readonly spatial = new SpatialIndex();
  readonly animator = new AnimationController();

  private container: HTMLElement | null = null;
  private bgCanvas: HTMLCanvasElement | null = null;
  private staticCanvas: HTMLCanvasElement | null = null;
  private liveCanvas: HTMLCanvasElement | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private rafId: number | null = null;
  private lastTick = performance.now();

  private camera: CameraState = { x: -40, y: -40, zoom: 1 };
  private cameraTween: { from: CameraState; to: CameraState; startedAt: number; durationMs: number } | null = null;
  private pendingFrameRects: Array<{ x: number; y: number; w: number; h: number }> = [];
  private clusterPanTimer: ReturnType<typeof setTimeout> | null = null;
  private snapGuides: SnapGuide[] = [];
  private activePointers = new Map<number, Point>();
  private lastPinchDist: number | null = null;
  private viewportCss = { w: 1440, h: 900 };
  private activeTool: ToolId = "select";
  private selectedIds = new Set<string>();
  private draftStroke: BoardElement | null = null;

  private pointerHoverId: string | undefined;
  private pointerWorld: Point | undefined;
  private laserCircledIds: string[] = [];
  private recentHumanStrokeBBox: [number, number, number, number] | undefined;
  private deicticTimestamp = 0;

  private draggingMode: "none" | "pan" | "draw" | "move" | "resize" | "marquee" | "laser" | "arrow" = "none";
  private resizeHandle: "nw" | "ne" | "se" | "sw" | null = null;
  private resizeTargetId: string | null = null;
  private resizeStartRect = { x: 0, y: 0, w: 0, h: 0 };
  private marqueeRect: { x: number; y: number; w: number; h: number } | null = null;
  private clipboard: BoardElement[] = [];
  private dragStartWorld: Point = { x: 0, y: 0 };
  private dragStartScreen: Point = { x: 0, y: 0 };
  private dragStartCamera: CameraState = { x: 0, y: 0, zoom: 1 };
  private moveOriginMap = new Map<string, { x: number; y: number }>();
  private arrowFromId: string | undefined;
  private spacePressed = false;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;

  private staticDirty = true;
  private bgDirty = true;
  private liveDirty = true;
  private hadLiveContent = false;
  private callbacks: EngineCallbacks;
  private unsubscribeStore: (() => void) | null = null;
  private unsubscribeImageLoad: (() => void) | null = null;
  private cachedMeta: ReturnType<BoardStore["getMeta"]>;
  /** Optional guard to keep the camera steady during choreographed walkthroughs. */
  suppressAutoFrame = false;

  constructor(store: BoardStore, callbacks: EngineCallbacks = {}) {
    this.store = store;
    this.callbacks = callbacks;
    this.cachedMeta = this.store.getMeta();
    this.rebuildSpatial();
    this.attachSubscriptions();
  }

  private attachSubscriptions(): void {
    if (!this.unsubscribeImageLoad) {
      this.unsubscribeImageLoad = setImageLoadCallback(() => {
        this.staticDirty = true;
      });
    }
    if (!this.unsubscribeStore) {
      this.unsubscribeStore = this.store.subscribe(() => {
        this.cachedMeta = this.store.getMeta();
        this.rebuildSpatial();
        this.staticDirty = true;
        this.bgDirty = true;
        this.liveDirty = true;
      });
    }
  }

  mount(container: HTMLElement): void {
    if (this.liveCanvas || this.rafId !== null) {
      this.unmount();
    }
    this.attachSubscriptions();
    this.container = container;
    if (getComputedStyle(container).position === "static") {
      container.style.position = "relative";
    }
    container.style.overflow = "hidden";
    container.style.touchAction = "none";

    this.bgCanvas = this.createLayerCanvas(0);
    this.staticCanvas = this.createLayerCanvas(1);
    this.liveCanvas = this.createLayerCanvas(2);
    container.append(this.bgCanvas, this.staticCanvas, this.liveCanvas);

    this.updateSizes();
    this.resizeObserver = new ResizeObserver(() => this.updateSizes());
    this.resizeObserver.observe(container);

    const surface = this.liveCanvas;
    surface.addEventListener("pointerdown", this.onPointerDown);
    surface.addEventListener("pointermove", this.onPointerMove);
    surface.addEventListener("pointerup", this.onPointerUp);
    surface.addEventListener("pointercancel", this.onPointerUp);
    surface.addEventListener("dblclick", this.onDoubleClick);
    surface.addEventListener("contextmenu", this.onContextMenu);
    surface.addEventListener("wheel", this.onWheel, { passive: false });
    surface.addEventListener("dragover", this.onDragOver);
    surface.addEventListener("drop", this.onDrop);
    window.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("keyup", this.onKeyUp);
    window.addEventListener("paste", this.onPaste);

    this.lastTick = performance.now();
    this.loop(this.lastTick);
  }

  unmount(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.unsubscribeStore?.();
    this.unsubscribeStore = null;
    this.unsubscribeImageLoad?.();
    this.unsubscribeImageLoad = null;
    if (this.settleTimer) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
    if (this.clusterPanTimer) {
      clearTimeout(this.clusterPanTimer);
      this.clusterPanTimer = null;
    }
    if (this.liveCanvas) {
      this.liveCanvas.removeEventListener("pointerdown", this.onPointerDown);
      this.liveCanvas.removeEventListener("pointermove", this.onPointerMove);
      this.liveCanvas.removeEventListener("pointerup", this.onPointerUp);
      this.liveCanvas.removeEventListener("pointercancel", this.onPointerUp);
      this.liveCanvas.removeEventListener("dblclick", this.onDoubleClick);
      this.liveCanvas.removeEventListener("contextmenu", this.onContextMenu);
      this.liveCanvas.removeEventListener("wheel", this.onWheel);
      this.liveCanvas.removeEventListener("dragover", this.onDragOver);
      this.liveCanvas.removeEventListener("drop", this.onDrop);
    }
    window.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("keyup", this.onKeyUp);
    window.removeEventListener("paste", this.onPaste);
    this.bgCanvas?.remove();
    this.staticCanvas?.remove();
    this.liveCanvas?.remove();
    this.bgCanvas = null;
    this.staticCanvas = null;
    this.liveCanvas = null;
    this.container = null;
  }

  private createLayerCanvas(zIndex: number): HTMLCanvasElement {
    const c = document.createElement("canvas");
    c.style.position = "absolute";
    c.style.inset = "0";
    c.style.width = "100%";
    c.style.height = "100%";
    c.style.zIndex = String(zIndex);
    return c;
  }

  private updateSizes(): void {
    if (!this.container) return;
    const rect = this.container.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.viewportCss = { w: Math.max(1, rect.width), h: Math.max(1, rect.height) };
    for (const c of [this.bgCanvas, this.staticCanvas, this.liveCanvas]) {
      if (!c) continue;
      c.width = Math.round(this.viewportCss.w * dpr);
      c.height = Math.round(this.viewportCss.h * dpr);
    }
    this.bgDirty = true;
    this.staticDirty = true;
    this.liveDirty = true;
  }

  private rebuildSpatial(): void {
    this.spatial.rebuild(this.store.getElements());
  }

  getCamera(): CameraState {
    return { ...this.camera };
  }

  getViewportCss(): { w: number; h: number } {
    return { ...this.viewportCss };
  }

  getViewportWorldRect(): { x: number; y: number; w: number; h: number } {
    return {
      x: this.camera.x,
      y: this.camera.y,
      w: this.viewportCss.w / this.camera.zoom,
      h: this.viewportCss.h / this.camera.zoom
    };
  }

  setTool(tool: ToolId): void {
    this.activeTool = tool;
    this.callbacks.onToolChange?.(tool);
    if (this.liveCanvas) {
      this.liveCanvas.style.cursor =
        tool === "hand" ? "grab" : tool === "select" ? "default" : tool === "text" ? "text" : "crosshair";
    }
  }

  getTool(): ToolId {
    return this.activeTool;
  }

  setZoom(nextZoom: number, anchorScreen?: Point): void {
    const clamped = Math.max(0.2, Math.min(3.5, nextZoom));
    const anchor = anchorScreen ?? { x: this.viewportCss.w / 2, y: this.viewportCss.h / 2 };
    const before = this.screenToWorld(anchor.x, anchor.y);
    this.camera.zoom = clamped;
    this.camera.x = before.x - anchor.x / clamped;
    this.camera.y = before.y - anchor.y / clamped;
    this.bgDirty = true;
    this.staticDirty = true;
    this.liveDirty = true;
    this.callbacks.onZoomChange?.(clamped);
    this.callbacks.onCameraChange?.({ ...this.camera });
    this.scheduleSettle();
  }

  panTo(x: number, y: number, zoom?: number): void {
    this.cameraTween = null;
    this.camera.x = x;
    this.camera.y = y;
    if (zoom !== undefined) {
      this.camera.zoom = Math.max(0.2, Math.min(3.5, zoom));
      this.callbacks.onZoomChange?.(this.camera.zoom);
    }
    this.bgDirty = true;
    this.staticDirty = true;
    this.liveDirty = true;
    this.callbacks.onCameraChange?.({ ...this.camera });
  }

  /** Smoothly glides the camera to a target position/zoom (cancelled immediately on user pan/wheel). */
  smoothPanTo(x: number, y: number, zoom?: number, durationMs = 380): void {
    const targetZoom = zoom !== undefined ? Math.max(0.2, Math.min(3.5, zoom)) : this.camera.zoom;
    if (Math.hypot(x - this.camera.x, y - this.camera.y) < 4 && Math.abs(targetZoom - this.camera.zoom) < 0.01) {
      return;
    }
    this.cameraTween = {
      from: { ...this.camera },
      to: { x, y, zoom: targetZoom },
      startedAt: performance.now(),
      durationMs: Math.max(120, durationMs)
    };
    this.liveDirty = true;
  }

  /**
   * Smoothly frames AI-drawn rects by coalescing rapid bursts into one calm cluster pan
   * instead of ping-ponging the camera after every individual box.
   */
  smoothEnsureVisible(rect: { x: number; y: number; w: number; h: number }, margin = 120): void {
    if (this.suppressAutoFrame) return;
    const vb = this.getViewportWorldRect();
    const pad = margin / this.camera.zoom;
    const inside =
      rect.x >= vb.x + pad &&
      rect.y >= vb.y + pad &&
      rect.x + rect.w <= vb.x + vb.w - pad &&
      rect.y + rect.h <= vb.y + vb.h - pad;
    if (inside) return;

    this.pendingFrameRects.push(rect);
    if (this.clusterPanTimer) clearTimeout(this.clusterPanTimer);
    this.clusterPanTimer = setTimeout(() => {
      const rects = this.pendingFrameRects;
      this.pendingFrameRects = [];
      this.clusterPanTimer = null;
      if (rects.length === 0) return;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const r of rects) {
        minX = Math.min(minX, r.x);
        minY = Math.min(minY, r.y);
        maxX = Math.max(maxX, r.x + r.w);
        maxY = Math.max(maxY, r.y + r.h);
      }
      const curVb = this.getViewportWorldRect();
      const cx = (minX + maxX) / 2;
      const cy = (minY + maxY) / 2;
      const neededW = maxX - minX + margin * 2.2;
      const neededH = maxY - minY + margin * 2.2;
      const fitZoom =
        neededW > curVb.w || neededH > curVb.h
          ? Math.max(0.35, Math.min(this.camera.zoom, Math.min(this.viewportCss.w / neededW, this.viewportCss.h / neededH)))
          : this.camera.zoom;
      const targetW = this.viewportCss.w / fitZoom;
      const targetH = this.viewportCss.h / fitZoom;
      this.smoothPanTo(cx - targetW / 2, cy - targetH / 2, fitZoom, 460);
    }, 160);
  }

  /** Plays a live pen-drawing animation for an element already synced via CRDT (zero duplicate writes). */
  playVisualReveal(el: BoardElement, turnEpoch: number, durationMs: number, actorPeerId?: string): Promise<void> {
    return new Promise((resolve) => {
      if (typeof requestAnimationFrame === "undefined") {
        resolve();
        return;
      }
      this.animator.addStroke(el, turnEpoch, durationMs, () => resolve(), actorPeerId);
      this.liveDirty = true;
    });
  }

  fitElements(ids?: string[], padding = 110, animate = false): void {
    const all = this.store.getElements();
    const target = ids && ids.length > 0 ? all.filter((e) => ids.includes(e.id)) : all;
    if (target.length === 0) {
      if (animate) this.smoothPanTo(0, 0, 1);
      else this.panTo(0, 0, 1);
      return;
    }
    const fit = computeCameraFit(target.map(elementToRect), this.viewportCss, padding, 1.15);
    if (animate) this.smoothPanTo(fit.x, fit.y, fit.zoom, 420);
    else this.panTo(fit.x, fit.y, fit.zoom);
  }

  /**
   * Auto-arranges unlocked nodes into a clean layered flow layout (`LR` or `TB`),
   * re-routes all connected arrows with evenly spread ports, and smoothly frames the board (Undo-able).
   */
  tidyBoard(direction: "LR" | "TB" = "LR"): number {
    const result = computeTidyLayout(this.store.getElements(), { direction });
    const changed = this.store.applyLayoutBatch(result.movedNodes, result.reroutedEdges, HUMAN_ORIGIN);
    if (changed > 0) this.fitElements(undefined, 96, true);
    return changed;
  }

  panToWorldCenter(wx: number, wy: number, zoom?: number, animate = false): void {
    const nextZoom = zoom ?? this.camera.zoom;
    const tx = wx - this.viewportCss.w / (2 * nextZoom);
    const ty = wy - this.viewportCss.h / (2 * nextZoom);
    if (animate) this.smoothPanTo(tx, ty, nextZoom, 280);
    else this.panTo(tx, ty, nextZoom);
  }

  private rerouteAttachedEdges(movedIds: Set<string>): Array<{
    id: string;
    points: Point[];
    x: number;
    y: number;
    w: number;
    h: number;
  }> {
    const all = this.store.getElements();
    const byId = new Map(all.map((e) => [e.id, e]));
    const out: Array<{ id: string; points: Point[]; x: number; y: number; w: number; h: number }> = [];
    for (const el of all) {
      if ((el.type !== "arrow" && el.type !== "line") || !el.from || !el.to) continue;
      if (!movedIds.has(el.from.elementId) && !movedIds.has(el.to.elementId)) continue;
      const fromEl = byId.get(el.from.elementId);
      const toEl = byId.get(el.to.elementId);
      if (!fromEl || !toEl) continue;
      const pts = routeSmartConnector(elementToRect(fromEl), elementToRect(toEl));
      const minX = Math.min(...pts.map((p) => p.x));
      const minY = Math.min(...pts.map((p) => p.y));
      const maxX = Math.max(...pts.map((p) => p.x));
      const maxY = Math.max(...pts.map((p) => p.y));
      out.push({
        id: el.id,
        points: pts,
        x: minX,
        y: minY,
        w: Math.max(8, maxX - minX),
        h: Math.max(8, maxY - minY)
      });
    }
    return out;
  }

  /** Aligns selected unlocked elements along an edge or center axis (Undo-able). */
  alignSelected(mode: "left" | "center-h" | "right" | "top" | "center-v" | "bottom"): number {
    const targets = Array.from(this.selectedIds)
      .map((id) => this.store.getElement(id))
      .filter((el): el is BoardElement => Boolean(el && !el.locked && el.type !== "arrow" && el.type !== "line"));
    if (targets.length < 2) return 0;
    const minX = Math.min(...targets.map((e) => e.x));
    const maxX = Math.max(...targets.map((e) => e.x + e.w));
    const midX = (minX + maxX) / 2;
    const minY = Math.min(...targets.map((e) => e.y));
    const maxY = Math.max(...targets.map((e) => e.y + e.h));
    const midY = (minY + maxY) / 2;

    const movedNodes = targets.map((el) => {
      let x = el.x;
      let y = el.y;
      if (mode === "left") x = minX;
      else if (mode === "center-h") x = midX - el.w / 2;
      else if (mode === "right") x = maxX - el.w;
      else if (mode === "top") y = minY;
      else if (mode === "center-v") y = midY - el.h / 2;
      else if (mode === "bottom") y = maxY - el.h;
      return { id: el.id, x: Math.round(x), y: Math.round(y) };
    });
    const movedIds = new Set(movedNodes.map((m) => m.id));
    this.store.applyLayoutBatch(movedNodes, [], HUMAN_ORIGIN);
    const edges = this.rerouteAttachedEdges(movedIds);
    if (edges.length > 0) this.store.applyLayoutBatch([], edges, HUMAN_ORIGIN);
    return movedNodes.length;
  }

  /** Evenly distributes 3+ selected unlocked elements along X or Y (Undo-able). */
  distributeSelected(axis: "horizontal" | "vertical"): number {
    const targets = Array.from(this.selectedIds)
      .map((id) => this.store.getElement(id))
      .filter((el): el is BoardElement => Boolean(el && !el.locked && el.type !== "arrow" && el.type !== "line"));
    if (targets.length < 3) return 0;
    const sorted = [...targets].sort((a, b) => (axis === "horizontal" ? a.x - b.x : a.y - b.y));
    const first = sorted[0]!;
    const last = sorted[sorted.length - 1]!;
    const span = axis === "horizontal" ? last.x + last.w - first.x : last.y + last.h - first.y;
    const totalSize = sorted.reduce((s, el) => s + (axis === "horizontal" ? el.w : el.h), 0);
    const gap = (span - totalSize) / (sorted.length - 1);

    let cursor = axis === "horizontal" ? first.x : first.y;
    const movedNodes = sorted.map((el) => {
      const pos = axis === "horizontal" ? { id: el.id, x: Math.round(cursor), y: el.y } : { id: el.id, x: el.x, y: Math.round(cursor) };
      cursor += (axis === "horizontal" ? el.w : el.h) + gap;
      return pos;
    });
    const movedIds = new Set(movedNodes.map((m) => m.id));
    this.store.applyLayoutBatch(movedNodes, [], HUMAN_ORIGIN);
    const edges = this.rerouteAttachedEdges(movedIds);
    if (edges.length > 0) this.store.applyLayoutBatch([], edges, HUMAN_ORIGIN);
    return movedNodes.length;
  }

  groupSelected(): string | null {
    const ids = Array.from(this.selectedIds);
    if (ids.length < 2) return null;
    const groupId = `grp_${Math.random().toString(36).slice(2, 8)}`;
    this.store.doc.transact(() => {
      for (const id of ids) {
        const el = this.store.getElement(id);
        if (!el) continue;
        this.store.elementsMap.set(id, { ...el, meta: { ...(el.meta ?? {}), groupId }, updatedAt: Date.now() });
      }
    }, HUMAN_ORIGIN);
    return groupId;
  }

  ungroupSelected(): number {
    let count = 0;
    this.store.doc.transact(() => {
      for (const id of this.selectedIds) {
        const el = this.store.getElement(id);
        if (!el || !el.meta?.groupId) continue;
        const nextMeta = { ...(el.meta ?? {}) };
        delete nextMeta.groupId;
        this.store.elementsMap.set(id, { ...el, meta: nextMeta, updatedAt: Date.now() });
        count++;
      }
    }, HUMAN_ORIGIN);
    return count;
  }

  importElements(els: BoardElement[]): number {
    if (els.length === 0) return 0;
    this.store.doc.transact(() => {
      for (const el of els) {
        this.store.elementsMap.set(el.id, el);
      }
      this.store.metaMap.set("updatedAt", Date.now());
    }, HUMAN_ORIGIN);
    this.fitElements(els.map((e) => e.id), 96, true);
    return els.length;
  }

  addCommentToElement(
    elementId: string,
    text: string,
    authorName = "You",
    authorKind: "human" | "ai" | "external_agent" = "human"
  ): ElementComment | null {
    const clean = text.trim();
    const el = this.store.getElement(elementId);
    if (!el || !clean) return null;
    const comment: ElementComment = {
      id: `cmt_${Math.random().toString(36).slice(2, 8)}`,
      text: clean,
      authorName,
      authorKind,
      resolved: false,
      createdAt: Date.now()
    };
    const prev = Array.isArray(el.meta?.comments) ? (el.meta!.comments as ElementComment[]) : [];
    this.store.updateElement(elementId, { meta: { ...(el.meta ?? {}), comments: [...prev, comment] } }, HUMAN_ORIGIN);
    return comment;
  }

  toggleResolveComment(elementId: string, commentId: string): void {
    const el = this.store.getElement(elementId);
    if (!el || !Array.isArray(el.meta?.comments)) return;
    const updated = (el.meta!.comments as ElementComment[]).map((c) =>
      c.id === commentId ? { ...c, resolved: !c.resolved } : c
    );
    this.store.updateElement(elementId, { meta: { ...(el.meta ?? {}), comments: updated } }, HUMAN_ORIGIN);
  }

  /** Highlights an element (or set of elements) with a sleek focus veil, pulsing ring, and smooth pan. */
  spotlightElements(ids: string[], color = "#00696D", label?: string, durationMs = 2800): void {
    const targets = ids
      .map((id) => this.store.getElement(id))
      .filter((e): e is BoardElement => Boolean(e));
    if (targets.length === 0) return;
    this.fitElements(ids, 140, true);
    this.animator.setSpotlight(ids, color, durationMs, label);
    for (const el of targets) {
      this.animator.addEmphasis("circle", elementToRect(el), color, Math.min(2200, durationMs));
    }
    this.liveDirty = true;
  }

  worldToScreen(wx: number, wy: number): Point {
    return { x: (wx - this.camera.x) * this.camera.zoom, y: (wy - this.camera.y) * this.camera.zoom };
  }

  screenToWorld(sx: number, sy: number): Point {
    return { x: sx / this.camera.zoom + this.camera.x, y: sy / this.camera.zoom + this.camera.y };
  }

  getElementScreenRect(id: string): { x: number; y: number; w: number; h: number } | null {
    const el = this.store.getElement(id);
    if (!el) return null;
    const p = this.worldToScreen(el.x, el.y);
    return { x: p.x, y: p.y, w: el.w * this.camera.zoom, h: el.h * this.camera.zoom };
  }

  getDeicticContext(): DeicticContext {
    // Keep circled/sketched focus alive for 15s so multi-second spoken questions never lose reference!
    const fresh = Date.now() - this.deicticTimestamp < 15_000;
    const vb = this.getViewportWorldRect();
    return {
      pointerHoverId: this.pointerHoverId,
      pointerWorld: this.pointerWorld,
      selectedIds: Array.from(this.selectedIds),
      laserCircledIds: fresh ? this.laserCircledIds : [],
      recentHumanStrokeBBox: fresh ? this.recentHumanStrokeBBox : undefined,
      viewportWorldBounds: [Math.round(vb.x), Math.round(vb.y), Math.round(vb.x + vb.w), Math.round(vb.y + vb.h)],
      capturedAt: Date.now()
    };
  }

  captureSnapshot(maxBytes = 48 * 1024): SnapshotResult | null {
    const meta = this.store.getMeta();
    return captureViewportJpeg(this.store.getElements(), this.camera, this.viewportCss, meta.theme, meta.gridStyle, maxBytes);
  }

  forceRedraw(): void {
    this.bgDirty = true;
    this.staticDirty = true;
    this.liveDirty = true;
  }

  markLiveDirty(): void {
    this.liveDirty = true;
  }

  getSelectedIds(): string[] {
    return Array.from(this.selectedIds);
  }

  selectIds(ids: string[]): void {
    this.selectedIds = new Set(ids);
    this.liveDirty = true;
    this.callbacks.onSelectionChange?.(ids);
  }

  updateSelectedElements(patch: Partial<BoardElement>): void {
    for (const id of this.selectedIds) {
      this.store.updateElement(id, patch, HUMAN_ORIGIN);
    }
  }

  deleteSelected(): void {
    for (const id of this.selectedIds) {
      this.store.deleteElement(id, HUMAN_ORIGIN);
    }
    this.selectedIds.clear();
    this.callbacks.onSelectionChange?.([]);
  }

  duplicateSelected(): void {
    const newIds: string[] = [];
    const now = Date.now();
    for (const id of this.selectedIds) {
      const el = this.store.getElement(id);
      if (!el) continue;
      const copy: BoardElement = {
        ...el,
        id: `el_${Math.random().toString(36).slice(2, 10)}`,
        x: el.x + 28,
        y: el.y + 28,
        zIndex: this.store.getNextZIndex(),
        locked: false,
        createdAt: now,
        updatedAt: now
      };
      this.store.upsertElement(copy, HUMAN_ORIGIN);
      newIds.push(copy.id);
    }
    if (newIds.length > 0) this.selectIds(newIds);
  }

  bringSelectedForward(): void {
    const top = this.store.getNextZIndex();
    for (const id of this.selectedIds) {
      this.store.updateElement(id, { zIndex: top }, HUMAN_ORIGIN);
    }
  }

  sendSelectedBackward(): void {
    let min = 0;
    this.store.elementsMap.forEach((v) => {
      if (v.zIndex < min) min = v.zIndex;
    });
    for (const id of this.selectedIds) {
      this.store.updateElement(id, { zIndex: min - 1 }, HUMAN_ORIGIN);
    }
  }

  insertImageDataUrl(dataUrl: string, worldPos?: Point, width = 360, height = 240): void {
    const center = worldPos ?? {
      x: this.camera.x + this.viewportCss.w / (2 * this.camera.zoom) - width / 2,
      y: this.camera.y + this.viewportCss.h / (2 * this.camera.zoom) - height / 2
    };
    const el = this.makeElementBase("image", center.x, center.y, width, height);
    el.assetUrl = dataUrl;
    el.strokeColor = "#DCD8D2";
    this.store.upsertElement(el, HUMAN_ORIGIN);
    this.selectIds([el.id]);
    this.scheduleSettle();
  }

  private hitTestResizeHandle(world: Point): { id: string; handle: "nw" | "ne" | "se" | "sw" } | null {
    if (this.selectedIds.size !== 1) return null;
    const onlyId = Array.from(this.selectedIds)[0]!;
    const el = this.store.getElement(onlyId);
    if (!el || el.locked || el.type === "arrow" || el.type === "line" || el.type === "freehand") return null;
    const tol = 10 / this.camera.zoom;
    const pad = 5 / this.camera.zoom;
    const handles: Array<{ handle: "nw" | "ne" | "se" | "sw"; x: number; y: number }> = [
      { handle: "nw", x: el.x - pad, y: el.y - pad },
      { handle: "ne", x: el.x + el.w + pad, y: el.y - pad },
      { handle: "se", x: el.x + el.w + pad, y: el.y + el.h + pad },
      { handle: "sw", x: el.x - pad, y: el.y + el.h + pad }
    ];
    for (const h of handles) {
      if (Math.abs(world.x - h.x) <= tol && Math.abs(world.y - h.y) <= tol) {
        return { id: el.id, handle: h.handle };
      }
    }
    return null;
  }

  private scheduleSettle(): void {
    if (this.settleTimer) clearTimeout(this.settleTimer);
    if (this.clusterPanTimer) clearTimeout(this.clusterPanTimer);
    this.settleTimer = setTimeout(() => this.callbacks.onViewportSettle?.(), 650);
  }

  private hitTest(world: Point): BoardElement | undefined {
    const ids = this.spatial.queryRect({ x: world.x - 4, y: world.y - 4, w: 8, h: 8 }, 8);
    const hits = ids
      .map((id) => this.store.getElement(id))
      .filter((el): el is BoardElement => Boolean(el))
      .sort((a, b) => b.zIndex - a.zIndex);

    // Prefer non-frame elements first
    for (const el of hits) {
      if (el.type === "frame") continue;
      if (world.x >= el.x - 8 && world.x <= el.x + el.w + 8 && world.y >= el.y - 8 && world.y <= el.y + el.h + 8) {
        return el;
      }
    }
    return hits.find((el) => world.x >= el.x && world.x <= el.x + el.w && world.y >= el.y && world.y <= el.y + el.h);
  }

  private makeElementBase(type: ElementType, x: number, y: number, w: number, h: number): BoardElement {
    const meta = this.store.getMeta();
    const palette = THEME_PALETTES[meta.theme];
    const now = Date.now();
    return {
      id: `el_${Math.random().toString(36).slice(2, 10)}`,
      type,
      x,
      y,
      w,
      h,
      rotation: 0,
      zIndex: this.store.getNextZIndex(),
      layer: "committed",
      style: meta.defaultStyle as RenderStyle,
      seed: Math.floor(Math.random() * 1_000_000),
      strokeColor: type === "sticky" ? palette.stickyStroke : palette.ink,
      fillColor: type === "sticky" ? palette.stickyFill : "transparent",
      strokeWidth: 2,
      strokeDash: "solid",
      opacity: 1,
      locked: false,
      tags: [],
      author: { kind: "human", peerId: "local-user", displayName: "You" },
      fontSize: 15,
      textAlign: type === "sticky" ? "left" : "left",
      startArrow: "none",
      endArrow: "arrow",
      createdAt: now,
      updatedAt: now
    };
  }

  private onPointerDown = (e: PointerEvent): void => {
    if (!this.liveCanvas) return;
    this.liveCanvas.setPointerCapture(e.pointerId);
    const rect = this.liveCanvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    this.cameraTween = null;
    this.activePointers.set(e.pointerId, { x: sx, y: sy });
    if (this.activePointers.size === 2) {
      const [p1, p2] = Array.from(this.activePointers.values());
      this.lastPinchDist = Math.hypot(p2!.x - p1!.x, p2!.y - p1!.y);
      this.draggingMode = "none";
      return;
    }
    const world = this.screenToWorld(sx, sy);
    this.dragStartScreen = { x: sx, y: sy };
    this.dragStartWorld = world;
    this.dragStartCamera = { ...this.camera };
    this.pointerWorld = world;

    // Only interrupt an active AI stroke when the human actually starts drawing/erasing (not plain select/laser clicks!)
    if (
      this.animator.strokes.length > 0 &&
      this.activeTool !== "hand" &&
      this.activeTool !== "select" &&
      this.activeTool !== "laser"
    ) {
      this.callbacks.onPenInterrupt?.(world);
    }

    if (this.activeTool === "hand" || this.spacePressed || e.button === 1) {
      this.draggingMode = "pan";
      return;
    }

    const hit = this.hitTest(world);

    if (this.activeTool === "eraser") {
      if (hit) this.store.deleteElement(hit.id, HUMAN_ORIGIN);
      return;
    }

    if (this.activeTool === "select") {
      const resizeHit = this.hitTestResizeHandle(world);
      if (resizeHit) {
        const target = this.store.getElement(resizeHit.id);
        if (target) {
          this.resizeTargetId = resizeHit.id;
          this.resizeHandle = resizeHit.handle;
          this.resizeStartRect = { x: target.x, y: target.y, w: target.w, h: target.h };
          this.draggingMode = "resize";
          return;
        }
      }
      if (hit) {
        if (!e.shiftKey && !this.selectedIds.has(hit.id)) {
          this.selectedIds.clear();
        }
        this.selectedIds.add(hit.id);
        // Auto-expand selection to siblings sharing the same groupId
        const gid = typeof hit.meta?.groupId === "string" ? hit.meta.groupId : null;
        if (gid) {
          for (const other of this.store.getElements()) {
            if (other.meta?.groupId === gid) this.selectedIds.add(other.id);
          }
        }
        this.callbacks.onSelectionChange?.(Array.from(this.selectedIds));
        this.moveOriginMap.clear();
        for (const id of this.selectedIds) {
          const el = this.store.getElement(id);
          if (el && !el.locked) this.moveOriginMap.set(id, { x: el.x, y: el.y });
        }
        this.draggingMode = "move";
      } else {
        this.selectedIds.clear();
        this.callbacks.onSelectionChange?.([]);
        this.marqueeRect = { x: world.x, y: world.y, w: 0, h: 0 };
        this.draggingMode = "marquee";
      }
      return;
    }

    if (this.activeTool === "subboard_portal") {
      const portalTitle = "Sub-Board";
      const targetBoardId = this.callbacks.onCreatePortalBoard?.(portalTitle) ?? `sub_${Date.now()}`;
      const el = this.makeElementBase("subboard_portal", world.x - 110, world.y - 45, 220, 96);
      el.text = `${portalTitle}\nDouble-click to dive in`;
      el.targetBoardId = targetBoardId;
      el.strokeColor = "#00696D";
      el.fillColor = "#FFFFFF";
      this.store.upsertElement(el, HUMAN_ORIGIN);
      this.selectIds([el.id]);
      this.setTool("select");
      return;
    }

    if (this.activeTool === "text") {
      const el = this.makeElementBase("text", world.x, world.y, 200, 42);
      el.text = "";
      this.store.upsertElement(el, HUMAN_ORIGIN);
      const sr = this.getElementScreenRect(el.id);
      if (sr) this.callbacks.onRequestTextEdit?.(el.id, sr);
      this.setTool("select");
      return;
    }

    if (this.activeTool === "sticky") {
      const el = this.makeElementBase("sticky", world.x - 100, world.y - 70, 200, 140);
      el.text = "New note";
      this.store.upsertElement(el, HUMAN_ORIGIN);
      this.selectedIds = new Set([el.id]);
      this.callbacks.onSelectionChange?.([el.id]);
      const sr = this.getElementScreenRect(el.id);
      if (sr) this.callbacks.onRequestTextEdit?.(el.id, sr);
      this.setTool("select");
      return;
    }

    if (this.activeTool === "laser") {
      this.draggingMode = "laser";
      const meta = this.store.getMeta();
      this.draftStroke = this.makeElementBase("freehand", world.x, world.y, 1, 1);
      this.draftStroke.strokeColor = THEME_PALETTES[meta.theme].aiAccent;
      this.draftStroke.points = [{ x: world.x, y: world.y }];
      return;
    }

    if (this.activeTool === "pen" || this.activeTool === "highlighter") {
      const meta = this.store.getMeta();
      const palette = THEME_PALETTES[meta.theme];
      const el = this.makeElementBase("freehand", world.x, world.y, 1, 1);
      el.strokeColor = this.activeTool === "highlighter" ? "#EAB308" : palette.ink;
      el.strokeWidth = this.activeTool === "highlighter" ? 12 : 2.5;
      el.opacity = this.activeTool === "highlighter" ? 0.34 : 1;
      el.points = [{ x: world.x, y: world.y, pressure: e.pressure > 0 ? e.pressure : 0.5 }];
      this.draftStroke = el;
      this.draggingMode = "draw";
      return;
    }

    if (this.activeTool === "arrow") {
      this.arrowFromId = hit?.id;
      const el = this.makeElementBase("arrow", world.x, world.y, 1, 1);
      el.points = [
        { x: world.x, y: world.y },
        { x: world.x, y: world.y }
      ];
      this.draftStroke = el;
      this.draggingMode = "arrow";
      return;
    }

    // Shape creation (rect, ellipse, diamond, frame)
    const shape = this.makeElementBase(this.activeTool as ElementType, world.x, world.y, 1, 1);
    if (this.activeTool === "frame") shape.text = "Section";
    this.draftStroke = shape;
    this.draggingMode = "draw";
  };

  private onPointerMove = (e: PointerEvent): void => {
    if (!this.liveCanvas) return;
    const rect = this.liveCanvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    if (this.activePointers.has(e.pointerId)) {
      this.activePointers.set(e.pointerId, { x: sx, y: sy });
    }
    if (this.activePointers.size === 2 && this.lastPinchDist !== null) {
      const [p1, p2] = Array.from(this.activePointers.values());
      const dist = Math.hypot(p2!.x - p1!.x, p2!.y - p1!.y);
      if (dist > 4 && this.lastPinchDist > 4) {
        const mid = { x: (p1!.x + p2!.x) / 2, y: (p1!.y + p2!.y) / 2 };
        this.setZoom(this.camera.zoom * (dist / this.lastPinchDist), mid);
      }
      this.lastPinchDist = dist;
      return;
    }
    const world = this.screenToWorld(sx, sy);
    this.pointerWorld = world;

    if (this.draggingMode === "none") {
      const hit = this.hitTest(world);
      this.pointerHoverId = hit?.id;
      this.callbacks.onLocalCursorMove?.(world.x, world.y);
      return;
    }

    if (this.draggingMode === "marquee") {
      this.marqueeRect = {
        x: Math.min(this.dragStartWorld.x, world.x),
        y: Math.min(this.dragStartWorld.y, world.y),
        w: Math.abs(world.x - this.dragStartWorld.x),
        h: Math.abs(world.y - this.dragStartWorld.y)
      };
      return;
    }

    if (this.draggingMode === "resize" && this.resizeTargetId && this.resizeHandle) {
      const r = this.resizeStartRect;
      const dx = world.x - this.dragStartWorld.x;
      const dy = world.y - this.dragStartWorld.y;
      let { x, y, w, h } = r;
      if (this.resizeHandle.includes("e")) w = Math.max(40, r.w + dx);
      if (this.resizeHandle.includes("s")) h = Math.max(32, r.h + dy);
      if (this.resizeHandle.includes("w")) {
        const nextW = Math.max(40, r.w - dx);
        x = r.x + (r.w - nextW);
        w = nextW;
      }
      if (this.resizeHandle.includes("n")) {
        const nextH = Math.max(32, r.h - dy);
        y = r.y + (r.h - nextH);
        h = nextH;
      }
      this.store.updateElement(this.resizeTargetId, { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) }, HUMAN_ORIGIN);
      this.recomputeConnectedArrows(new Set([this.resizeTargetId]));
      return;
    }

    if (this.draggingMode === "pan") {
      this.camera.x = this.dragStartCamera.x - (sx - this.dragStartScreen.x) / this.camera.zoom;
      this.camera.y = this.dragStartCamera.y - (sy - this.dragStartScreen.y) / this.camera.zoom;
      this.bgDirty = true;
      this.staticDirty = true;
      this.liveDirty = true;
      this.callbacks.onCameraChange?.({ ...this.camera });
      return;
    }

    if (this.draggingMode === "move") {
      let dx = world.x - this.dragStartWorld.x;
      let dy = world.y - this.dragStartWorld.y;
      this.snapGuides = [];

      // Magnetic alignment snapping when dragging a single non-line node (hold Alt to disable)
      if (!e.altKey && this.moveOriginMap.size === 1) {
        const firstEntry = this.moveOriginMap.entries().next().value;
        const movedId = firstEntry?.[0];
        const origin = firstEntry?.[1];
        const moved = movedId ? this.store.getElement(movedId) : undefined;
        if (movedId && origin && moved && moved.type !== "arrow" && moved.type !== "line" && moved.type !== "freehand") {
          const tol = 6 / this.camera.zoom;
          const candX = origin.x + dx;
          const candY = origin.y + dy;
          const candCx = candX + moved.w / 2;
          const candCy = candY + moved.h / 2;
          const others = this.store.getElements().filter((o) => o.id !== movedId && o.type !== "arrow" && o.type !== "line" && o.type !== "freehand");
          let bestX = tol + 1;
          let bestY = tol + 1;
          let snapXGuide: SnapGuide | null = null;
          let snapYGuide: SnapGuide | null = null;

          for (const o of others) {
            const xPairs: Array<[number, number]> = [
              [candX, o.x],
              [candCx, o.x + o.w / 2],
              [candX + moved.w, o.x + o.w]
            ];
            for (const [a, b] of xPairs) {
              const diff = b - a;
              if (Math.abs(diff) < bestX) {
                bestX = Math.abs(diff);
                dx += diff;
                snapXGuide = { axis: "x", value: b, start: Math.min(candY, o.y) - 24, end: Math.max(candY + moved.h, o.y + o.h) + 24 };
              }
            }
            const yPairs: Array<[number, number]> = [
              [candY, o.y],
              [candCy, o.y + o.h / 2],
              [candY + moved.h, o.y + o.h]
            ];
            for (const [a, b] of yPairs) {
              const diff = b - a;
              if (Math.abs(diff) < bestY) {
                bestY = Math.abs(diff);
                dy += diff;
                snapYGuide = { axis: "y", value: b, start: Math.min(candX, o.x) - 24, end: Math.max(candX + moved.w, o.x + o.w) + 24 };
              }
            }
          }
          if (snapXGuide) this.snapGuides.push(snapXGuide);
          if (snapYGuide) this.snapGuides.push(snapYGuide);
        }
      }

      for (const [id, origin] of this.moveOriginMap.entries()) {
        this.store.updateElement(id, { x: Math.round(origin.x + dx), y: Math.round(origin.y + dy) }, HUMAN_ORIGIN);
      }
      this.recomputeConnectedArrows(new Set(this.moveOriginMap.keys()));
      return;
    }

    if (this.draggingMode === "laser" && this.draftStroke?.points) {
      this.draftStroke.points.push({ x: world.x, y: world.y });
      return;
    }

    if (this.draggingMode === "arrow" && this.draftStroke) {
      this.draftStroke.points = [
        { x: this.dragStartWorld.x, y: this.dragStartWorld.y },
        { x: world.x, y: world.y }
      ];
      return;
    }

    if (this.draggingMode === "draw" && this.draftStroke) {
      if (this.draftStroke.type === "freehand" && this.draftStroke.points) {
        this.draftStroke.points.push({ x: world.x, y: world.y, pressure: e.pressure > 0 ? e.pressure : 0.5 });
      } else {
        this.draftStroke.x = Math.min(this.dragStartWorld.x, world.x);
        this.draftStroke.y = Math.min(this.dragStartWorld.y, world.y);
        this.draftStroke.w = Math.max(12, Math.abs(world.x - this.dragStartWorld.x));
        this.draftStroke.h = Math.max(12, Math.abs(world.y - this.dragStartWorld.y));
      }
    }
  };

  private onPointerUp = (e: PointerEvent): void => {
    if (!this.liveCanvas) return;
    this.activePointers.delete(e.pointerId);
    if (this.activePointers.size < 2) this.lastPinchDist = null;
    this.snapGuides = [];
    if (this.liveCanvas.hasPointerCapture(e.pointerId)) {
      this.liveCanvas.releasePointerCapture(e.pointerId);
    }

    if (this.draggingMode === "marquee" && this.marqueeRect) {
      if (this.marqueeRect.w > 6 && this.marqueeRect.h > 6) {
        const ids = this.spatial.queryRect(this.marqueeRect, 0);
        this.selectIds(ids);
      }
      this.marqueeRect = null;
    }

    if (this.draggingMode === "resize") {
      this.resizeTargetId = null;
      this.resizeHandle = null;
      this.scheduleSettle();
    }

    if (this.draggingMode === "pan") {
      this.scheduleSettle();
    }

    if (this.draggingMode === "laser" && this.draftStroke?.points && this.draftStroke.points.length >= 2) {
      const pts = this.draftStroke.points;
      this.animator.addLaser(pts, this.draftStroke.strokeColor, 1800);
      const bbox = computePointsBBox(pts);
      const ids = this.spatial.queryRect({ x: bbox[0], y: bbox[1], w: bbox[2] - bbox[0], h: bbox[3] - bbox[1] }, 12);
      this.laserCircledIds = ids;
      this.recentHumanStrokeBBox = bbox;
      this.deicticTimestamp = Date.now();
      this.callbacks.onLaserCircle?.(ids, bbox);
      this.draftStroke = null;
    }

    if (this.draggingMode === "arrow" && this.draftStroke?.points) {
      const endWorld = this.draftStroke.points[this.draftStroke.points.length - 1]!;
      const endHit = this.hitTest(endWorld);
      if (this.arrowFromId && endHit && this.arrowFromId !== endHit.id) {
        const fromEl = this.store.getElement(this.arrowFromId);
        if (fromEl) {
          this.draftStroke.from = { elementId: fromEl.id, port: "auto" };
          this.draftStroke.to = { elementId: endHit.id, port: "auto" };
          this.draftStroke.points = routeSmartConnector(elementToRect(fromEl), elementToRect(endHit));
        }
      }
      const bbox = computePointsBBox(this.draftStroke.points);
      this.draftStroke.x = bbox[0];
      this.draftStroke.y = bbox[1];
      this.draftStroke.w = Math.max(8, bbox[2] - bbox[0]);
      this.draftStroke.h = Math.max(8, bbox[3] - bbox[1]);
      this.store.upsertElement(this.draftStroke, HUMAN_ORIGIN);
      this.draftStroke = null;
      this.arrowFromId = undefined;
      this.setTool("select");
      this.scheduleSettle();
    }

    if (this.draggingMode === "draw" && this.draftStroke) {
      if (this.draftStroke.type === "freehand" && this.draftStroke.points) {
        const bbox = computePointsBBox(this.draftStroke.points);
        this.draftStroke.x = bbox[0];
        this.draftStroke.y = bbox[1];
        this.draftStroke.w = Math.max(8, bbox[2] - bbox[0]);
        this.draftStroke.h = Math.max(8, bbox[3] - bbox[1]);
        this.recentHumanStrokeBBox = bbox;
        this.deicticTimestamp = Date.now();
        this.store.upsertElement(this.draftStroke, HUMAN_ORIGIN);
        this.callbacks.onHumanStrokeCommit?.(bbox);
      } else {
        if (this.draftStroke.w < 24 && this.draftStroke.h < 24) {
          this.draftStroke.w = this.draftStroke.type === "frame" ? 360 : 180;
          this.draftStroke.h = this.draftStroke.type === "frame" ? 240 : 90;
        }
        this.store.upsertElement(this.draftStroke, HUMAN_ORIGIN);
        this.selectedIds = new Set([this.draftStroke.id]);
        this.callbacks.onSelectionChange?.([this.draftStroke.id]);
        this.recentHumanStrokeBBox = [
          this.draftStroke.x,
          this.draftStroke.y,
          this.draftStroke.x + this.draftStroke.w,
          this.draftStroke.y + this.draftStroke.h
        ];
        this.deicticTimestamp = Date.now();
        this.callbacks.onHumanStrokeCommit?.(this.recentHumanStrokeBBox);
        this.setTool("select");
      }
      this.draftStroke = null;
      this.scheduleSettle();
    }

    this.draggingMode = "none";
    this.liveDirty = true;
  };

  public markStaticDirty(): void {
    this.staticDirty = true;
    this.liveDirty = true;
  }

  public recomputeConnectedArrowsFor(movedIds: Set<string>, origin = HUMAN_ORIGIN): void {
    for (const el of this.store.getElements()) {
      if ((el.type === "arrow" || el.type === "line") && el.from && el.to) {
        if (movedIds.has(el.from.elementId) || movedIds.has(el.to.elementId)) {
          const fromEl = this.store.getElement(el.from.elementId);
          const toEl = this.store.getElement(el.to.elementId);
          if (fromEl && toEl) {
            const pts = routeSmartConnector(elementToRect(fromEl), elementToRect(toEl), [], el.from.port, el.to.port);
            const bbox = computePointsBBox(pts);
            this.store.updateElement(
              el.id,
              { points: pts, x: bbox[0], y: bbox[1], w: Math.max(8, bbox[2] - bbox[0]), h: Math.max(8, bbox[3] - bbox[1]) },
              origin
            );
          }
        }
      }
    }
  }

  private recomputeConnectedArrows(movedIds: Set<string>): void {
    this.recomputeConnectedArrowsFor(movedIds, HUMAN_ORIGIN);
  }

  private onContextMenu = (e: MouseEvent): void => {
    e.preventDefault();
    if (!this.liveCanvas) return;
    const rect = this.liveCanvas.getBoundingClientRect();
    const world = this.screenToWorld(e.clientX - rect.left, e.clientY - rect.top);
    const hit = this.hitTest(world);
    if (hit && !this.selectedIds.has(hit.id)) this.selectIds([hit.id]);
    this.callbacks.onContextMenu?.({
      hitId: hit?.id ?? null,
      screenX: e.clientX,
      screenY: e.clientY,
      worldX: world.x,
      worldY: world.y
    });
  };

  private onDragOver = (e: DragEvent): void => {
    e.preventDefault();
  };

  private onDrop = (e: DragEvent): void => {
    e.preventDefault();
    const file = e.dataTransfer?.files?.[0];
    if (!file || !file.type.startsWith("image/") || !this.liveCanvas) return;
    // Prevent bubbling to app-level drop handler which would insert a duplicate image.
    e.stopPropagation();
    const rect = this.liveCanvas.getBoundingClientRect();
    const world = this.screenToWorld(e.clientX - rect.left, e.clientY - rect.top);
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        this.insertImageDataUrl(reader.result, world);
      }
    };
    reader.readAsDataURL(file);
  };

  private onPaste = (e: ClipboardEvent): void => {
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || (e.target as HTMLElement | null)?.isContentEditable) return;
    const items = e.clipboardData?.items;
    if (items) {
      for (const item of items) {
        if (item.type.startsWith("image/")) {
          const blob = item.getAsFile();
          if (!blob) continue;
          const reader = new FileReader();
          reader.onload = () => {
            if (typeof reader.result === "string") this.insertImageDataUrl(reader.result);
          };
          reader.readAsDataURL(blob);
          e.preventDefault();
          return;
        }
      }
    }
    const text = e.clipboardData?.getData("text/plain");
    if (text && text.includes('"format":"inkpair-elements-v1"')) {
      try {
        const parsed = JSON.parse(text) as { format: string; elements?: BoardElement[] };
        if (parsed.format === "inkpair-elements-v1" && Array.isArray(parsed.elements)) {
          this.pasteElementsList(parsed.elements);
          e.preventDefault();
        }
      } catch {
        // ignore invalid json
      }
    }
  };

  private pasteElementsList(list: BoardElement[]): void {
    const now = Date.now();
    const idMap = new Map<string, string>();
    list.forEach((el) => idMap.set(el.id, `el_${Math.random().toString(36).slice(2, 10)}`));
    const newIds: string[] = [];
    this.store.doc.transact(() => {
      for (const el of list) {
        const copy: BoardElement = {
          ...el,
          id: idMap.get(el.id)!,
          x: el.x + 28,
          y: el.y + 28,
          points: el.points?.map((p) => ({ ...p, x: p.x + 28, y: p.y + 28 })),
          from: el.from && idMap.has(el.from.elementId) ? { ...el.from, elementId: idMap.get(el.from.elementId)! } : el.from,
          to: el.to && idMap.has(el.to.elementId) ? { ...el.to, elementId: idMap.get(el.to.elementId)! } : el.to,
          zIndex: this.store.getNextZIndex(),
          locked: false,
          createdAt: now,
          updatedAt: now
        };
        this.store.elementsMap.set(copy.id, copy);
        newIds.push(copy.id);
      }
      this.store.metaMap.set("updatedAt", now);
    }, HUMAN_ORIGIN);
    if (newIds.length > 0) this.selectIds(newIds);
  }

  private onDoubleClick = (e: MouseEvent): void => {
    if (!this.liveCanvas) return;
    const rect = this.liveCanvas.getBoundingClientRect();
    const world = this.screenToWorld(e.clientX - rect.left, e.clientY - rect.top);
    const hit = this.hitTest(world);
    if (!hit) return;
    if (hit.type === "subboard_portal" && hit.targetBoardId) {
      this.callbacks.onDoubleClickPortal?.(hit.targetBoardId);
      return;
    }
    if ((hit.type === "arrow" || hit.type === "line") && hit.points && hit.points.length >= 2) {
      let bestMid = {
        x: (hit.points[0]!.x + hit.points[hit.points.length - 1]!.x) / 2,
        y: (hit.points[0]!.y + hit.points[hit.points.length - 1]!.y) / 2
      };
      let bestLen = -1;
      for (let i = 0; i < hit.points.length - 1; i++) {
        const a = hit.points[i]!;
        const b = hit.points[i + 1]!;
        const len = Math.hypot(b.x - a.x, b.y - a.y);
        if (len > bestLen) {
          bestLen = len;
          bestMid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        }
      }
      const sp = this.worldToScreen(bestMid.x, bestMid.y);
      this.callbacks.onRequestTextEdit?.(hit.id, { x: sp.x - 85, y: sp.y - 24, w: 170, h: 48 });
      return;
    }
    const sr = this.getElementScreenRect(hit.id);
    if (sr) this.callbacks.onRequestTextEdit?.(hit.id, sr);
  };

  private onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    this.cameraTween = null;
    if (!this.liveCanvas) return;
    const rect = this.liveCanvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    if (e.ctrlKey || e.metaKey) {
      const factor = Math.exp(-e.deltaY * 0.0022);
      this.setZoom(this.camera.zoom * factor, { x: sx, y: sy });
    } else {
      this.camera.x += e.deltaX / this.camera.zoom;
      this.camera.y += e.deltaY / this.camera.zoom;
      this.bgDirty = true;
      this.staticDirty = true;
      this.liveDirty = true;
      this.callbacks.onCameraChange?.({ ...this.camera });
      this.scheduleSettle();
    }
  };

  private onKeyDown = (e: KeyboardEvent): void => {
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || (e.target as HTMLElement | null)?.isContentEditable) return;

    if (e.code === "Space") this.spacePressed = true;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "c" && this.selectedIds.size > 0) {
      this.clipboard = Array.from(this.selectedIds)
        .map((id) => this.store.getElement(id))
        .filter((el): el is BoardElement => Boolean(el));
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        const payload = JSON.stringify({ format: "inkpair-elements-v1", elements: this.clipboard });
        void navigator.clipboard.writeText(payload).catch(() => undefined);
      }
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "v" && this.clipboard.length > 0) {
      this.pasteElementsList(this.clipboard);
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "g" && this.selectedIds.size > 0) {
      e.preventDefault();
      if (e.shiftKey) this.ungroupSelected();
      else this.groupSelected();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "d" && this.selectedIds.size > 0) {
      e.preventDefault();
      this.duplicateSelected();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a") {
      e.preventDefault();
      this.selectIds(this.store.getElements().map((el) => el.id));
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
      e.preventDefault();
      if (e.shiftKey) this.store.redo();
      else this.store.undo();
      return;
    }
    if ((e.key === "Delete" || e.key === "Backspace") && this.selectedIds.size > 0) {
      for (const id of this.selectedIds) this.store.deleteElement(id, HUMAN_ORIGIN);
      this.selectedIds.clear();
      this.callbacks.onSelectionChange?.([]);
      return;
    }
    const shortcuts: Record<string, ToolId> = {
      v: "select",
      h: "hand",
      p: "pen",
      m: "highlighter",
      l: "laser",
      r: "rect",
      o: "ellipse",
      d: "diamond",
      s: "sticky",
      a: "arrow",
      t: "text",
      f: "frame",
      e: "eraser"
    };
    const next = shortcuts[e.key.toLowerCase()];
    if (next && !e.metaKey && !e.ctrlKey && !e.altKey) this.setTool(next);
  };

  private onKeyUp = (e: KeyboardEvent): void => {
    if (e.code === "Space") this.spacePressed = false;
  };

  private loop = (now: number): void => {
    const dt = Math.min(48, Math.max(1, now - this.lastTick));
    this.lastTick = now;

    this.callbacks.onOverlayTick?.(now);
    const animating = this.animator.hasActiveAnimations() || this.cameraTween !== null;
    if (animating) this.liveDirty = true;

    this.animator.tick(now, dt);
    this.callbacks.onPenTelemetry?.(this.animator.activePenSpeed, this.animator.activePenDown);
    if (this.cameraTween) {
      const raw = (now - this.cameraTween.startedAt) / this.cameraTween.durationMs;
      const t = easeOutCubic(raw);
      const { from, to } = this.cameraTween;
      this.camera.x = from.x + (to.x - from.x) * t;
      this.camera.y = from.y + (to.y - from.y) * t;
      this.camera.zoom = from.zoom + (to.zoom - from.zoom) * t;
      this.bgDirty = true;
      this.staticDirty = true;
      this.liveDirty = true;
      this.callbacks.onCameraChange?.({ ...this.camera });
      if (raw >= 1) {
        this.cameraTween = null;
        this.callbacks.onZoomChange?.(this.camera.zoom);
      }
    }
    const meta = this.cachedMeta;
    const dpr = Math.min(2, window.devicePixelRatio || 1);

    if (this.bgDirty && this.bgCanvas) {
      const ctx = this.bgCanvas.getContext("2d");
      if (ctx) {
        ctx.save();
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        drawBackgroundGrid(ctx, this.viewportCss.w, this.viewportCss.h, this.camera, meta.theme, meta.gridStyle);
        ctx.restore();
      }
      this.bgDirty = false;
    }

    if (this.staticDirty && this.staticCanvas) {
      const ctx = this.staticCanvas.getContext("2d");
      if (ctx) {
        ctx.save();
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, this.viewportCss.w, this.viewportCss.h);
        ctx.scale(this.camera.zoom, this.camera.zoom);
        ctx.translate(-this.camera.x, -this.camera.y);
        const visibleIds = new Set(this.spatial.queryRect(this.getViewportWorldRect(), 80));
        const all = this.store.getElements();
        for (const el of all) {
          if (!visibleIds.has(el.id)) continue;
          if (this.animator.isElementMoving(el.id)) continue;
          drawElement(ctx, el, meta.theme, 1, 1);
        }
        ctx.restore();
      }
      this.staticDirty = false;
    }

    const activeInteraction = this.draftStroke !== null || this.marqueeRect !== null || this.snapGuides.length > 0;
    const stillActive = animating || activeInteraction;
    if (this.liveCanvas && (this.liveDirty || stillActive || this.hadLiveContent)) {
      const ctx = this.liveCanvas.getContext("2d");
      if (ctx) {
        ctx.save();
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, this.viewportCss.w, this.viewportCss.h);
        ctx.scale(this.camera.zoom, this.camera.zoom);
        ctx.translate(-this.camera.x, -this.camera.y);
        const selected = Array.from(this.selectedIds)
          .map((id) => this.store.getElement(id))
          .filter((el): el is BoardElement => Boolean(el));
        const spotlightEls = this.animator.spotlight
          ? Array.from(this.animator.spotlight.targetIds)
              .map((id) => this.store.getElement(id))
              .filter((el): el is BoardElement => Boolean(el))
          : [];
        drawLiveOverlay(
          ctx,
          meta.theme,
          this.camera,
          this.animator.strokes,
          this.animator.lasers,
          this.animator.rings,
          this.animator.cursors.values(),
          selected,
          this.draftStroke,
          now,
          this.marqueeRect,
          this.snapGuides,
          this.animator.emphasisMarks,
          this.animator.edgeWalks,
          this.animator.spotlight,
          spotlightEls,
          this.getViewportWorldRect(),
          this.animator.moves
        );
        ctx.restore();
      }
      this.liveDirty = false;
      this.hadLiveContent = stillActive;
    }

    this.rafId = requestAnimationFrame(this.loop);
  };
}

export function computePointsBBox(points: Point[]): [number, number, number, number] {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  }
  return [minX, minY, maxX, maxY];
}
