import type { BoardAction, BoardElement, Point, QueuedAction } from "@inkpair/schema";
import { getActionLane } from "@inkpair/schema";
import { buildDiagramLayout, computeFrameBounds, elementToRect, estimateNodeSize, routeSmartConnector, solvePlacement } from "@inkpair/layout-engine";
import { AI_ORIGIN, type CanvasEngine, EXTERNAL_AGENT_ORIGIN, THEME_PALETTES, estimateNaturalDrawDuration } from "@inkpair/canvas-engine";
import { extractSvgStrokePolylines, sanitizeSvgIllustration } from "./svg-sanitize.js";

export const INKPAIR_AI_PEER_ID = "inkpair-ai";

export interface ActionResult {
  ok: boolean;
  elementId?: string;
  nodeIds?: Record<string, string>;
  edgeIds?: string[];
  bounds?: { x: number; y: number; w: number; h: number };
  error?: string;
}

export interface ActionQueueHooks {
  onCaption?: (text: string, source: "model" | "external_agent") => void;
  onWaitingForUser?: (prompt: string, hint?: string) => void;
  onCheckpoint?: (title: string, summary?: string) => void;
  onActionExecuted?: (entry: { label: string; elementId?: string; type: string }) => void;
  onError?: (message: string) => void;
  /** Called once after the last sequentially queued action has finished. */
  onDrained?: () => void;
  /** Optional live voice state check so drawing beats can pace with active AI speech */
  isSpeaking?: () => boolean;
}

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "from", "into", "that", "this", "then", "step", "node", "box", "data", "flow"
]);

/**
 * Orders diagram elements in human "story order" instead of batching all frames -> all nodes -> all edges:
 * 1. Title first (anchors the visual)
 * 2. Causal topological/BFS walk of nodes, emitting each edge IMMEDIATELY once both endpoints are drawn
 * 3. Any remaining edges (e.g. sequence lifelines or free arrows)
 * 4. Group frames LAST (wrapping completed clusters just like a human draws a dashed boundary around finished boxes)
 */
export function orderDiagramElementsForStory(params: {
  titleEl?: BoardElement;
  nodeOrder: string[];
  nodeElByLocalId: Map<string, BoardElement>;
  edges: Array<{ el: BoardElement; fromLocalId?: string; toLocalId?: string }>;
  frameEls: BoardElement[];
}): BoardElement[] {
  const ordered: BoardElement[] = [];
  if (params.titleEl) ordered.push(params.titleEl);

  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const localId of params.nodeOrder) {
    inDegree.set(localId, 0);
    adj.set(localId, []);
  }
  for (const e of params.edges) {
    if (e.fromLocalId && e.toLocalId && adj.has(e.fromLocalId) && inDegree.has(e.toLocalId) && e.fromLocalId !== e.toLocalId) {
      adj.get(e.fromLocalId)!.push(e.toLocalId);
      inDegree.set(e.toLocalId, (inDegree.get(e.toLocalId) ?? 0) + 1);
    }
  }

  // Topological / BFS causal walk seeded by in-degree 0 roots in layout order
  const visited = new Set<string>();
  const bfsQueue: string[] = [];
  for (const localId of params.nodeOrder) {
    if ((inDegree.get(localId) ?? 0) === 0) {
      bfsQueue.push(localId);
      visited.add(localId);
    }
  }

  const emittedNodes = new Set<string>();
  const emittedEdges = new Set<number>();

  const flushReadyEdges = () => {
    for (let i = 0; i < params.edges.length; i++) {
      if (emittedEdges.has(i)) continue;
      const e = params.edges[i]!;
      const fromReady = !e.fromLocalId || emittedNodes.has(e.fromLocalId);
      const toReady = !e.toLocalId || emittedNodes.has(e.toLocalId);
      if (e.fromLocalId && e.toLocalId && fromReady && toReady) {
        ordered.push(e.el);
        emittedEdges.add(i);
      }
    }
  };

  const emitNode = (localId: string) => {
    if (emittedNodes.has(localId)) return;
    const el = params.nodeElByLocalId.get(localId);
    if (!el) return;
    ordered.push(el);
    emittedNodes.add(localId);
    flushReadyEdges();
  };

  while (bfsQueue.length > 0) {
    const cur = bfsQueue.shift()!;
    emitNode(cur);
    for (const next of adj.get(cur) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        bfsQueue.push(next);
      }
    }
  }

  // Emit any cyclic or disconnected nodes in original layout order
  for (const localId of params.nodeOrder) {
    emitNode(localId);
  }

  // Emit any remaining edges (e.g. lifelines or edges missing localId endpoints)
  for (let i = 0; i < params.edges.length; i++) {
    if (!emittedEdges.has(i)) {
      ordered.push(params.edges[i]!.el);
      emittedEdges.add(i);
    }
  }

  // Wrap completed clusters in group frames last
  for (const f of params.frameEls) {
    ordered.push(f);
  }

  return ordered;
}

/**
 * Dual-lane interruptible choreographer with NON-BLOCKING interleaved placement:
 * - When `node.create` / `edge.connect` arrives, its non-overlapping geometry & ID are reserved
 *   IMMEDIATELY so the model gets its tool result in ~0 ms and starts speaking *while* the pen draws!
 * - Meanwhile, the actual pen-stroke animation plays sequentially along `drawChain` with zero collisions,
 *   causal story ordering, and smooth speech-paced cursor tracking.
 */
export class ActionQueue {
  private currentEpoch = 1;
  private queue: QueuedAction[] = [];
  private draining = false;
  private drawChain: Promise<void> = Promise.resolve();
  private reservedElements = new Map<string, BoardElement>();
  private engine: CanvasEngine;
  private hooks: ActionQueueHooks;
  private activeProposalSummary = "Proposed update";
  private recentCaptionBuffer = "";
  private lastCaptionAt = 0;

  constructor(engine: CanvasEngine, hooks: ActionQueueHooks = {}) {
    this.engine = engine;
    this.hooks = hooks;
  }

  /**
   * Feeds live AI speech transcript chunks into the choreographer so upcoming drawing beats
   * can naturally synchronize with the keywords the AI is currently explaining aloud.
   */
  notifyCaptionText(text: string): void {
    const clean = text.trim().toLowerCase();
    if (!clean) return;
    this.recentCaptionBuffer = `${this.recentCaptionBuffer} ${clean}`.slice(-700);
    this.lastCaptionAt = Date.now();
  }

  getEpoch(): number {
    return this.currentEpoch;
  }

  getPendingCount(): number {
    return this.queue.length + this.reservedElements.size;
  }

  /**
   * Immediately cancels all pending actions and smoothly stops/completes active animated strokes.
   */
  interrupt(): number {
    const oldEpoch = this.currentEpoch;
    this.currentEpoch++;
    this.recentCaptionBuffer = "";
    this.queue = this.queue.filter((q) => q.turnEpoch > oldEpoch);
    for (const [id, el] of this.reservedElements.entries()) {
      if ((el.turnEpoch ?? 0) <= oldEpoch) {
        this.reservedElements.delete(id);
      }
    }
    this.engine.animator.cancelEpoch(oldEpoch, (el) => {
      const origin = el.author.kind === "external_agent" ? EXTERNAL_AGENT_ORIGIN : AI_ORIGIN;
      this.engine.store.upsertElement(el, origin, "collaborator");
    });
    this.engine.markLiveDirty();
    return this.currentEpoch;
  }

  private getAllElementsWithReserved(): BoardElement[] {
    const existing = this.engine.store.getElements();
    if (this.reservedElements.size === 0) return existing;
    const seen = new Set(existing.map((e) => e.id));
    const merged = [...existing];
    for (const el of this.reservedElements.values()) {
      if (!seen.has(el.id)) merged.push(el);
    }
    return merged;
  }

  private lookupElement(id: string): BoardElement | undefined {
    return this.engine.store.getElement(id) ?? this.reservedElements.get(id);
  }

  private scheduleVisualDraw(task: () => Promise<void>): void {
    if (typeof requestAnimationFrame === "undefined") {
      // Headless tests commit synchronously
      void task().catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error("[inkpair] draw error:", err);
        this.hooks.onError?.(msg);
      });
      return;
    }
    const next = this.drawChain.then(task);
    this.drawChain = next.then(
      () => undefined,
      (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error("[inkpair] drawChain error (recovered):", err);
        this.hooks.onError?.(msg);
      }
    );
  }

  /**
   * Executes tool calls with immediate geometry reservation so AI speech NEVER stalls
   * waiting for a whole batch of pen animations to finish before speaking!
   */
  async enqueueAndAwait(
    action: BoardAction,
    opts?: { actorPeerId?: string; actorName?: string; actorKind?: "ai" | "external_agent"; turnEpoch?: number; skipIfExists?: boolean }
  ): Promise<ActionResult> {
    const queued: QueuedAction = {
      id: `act_${Math.random().toString(36).slice(2, 9)}`,
      turnEpoch: opts?.turnEpoch ?? this.currentEpoch,
      enqueuedAt: Date.now(),
      action,
      actorPeerId: opts?.actorPeerId ?? INKPAIR_AI_PEER_ID,
      actorName: opts?.actorName ?? "Inkpair AI",
      actorKind: opts?.actorKind ?? "ai"
    };
    return this.executeOne(queued, opts?.skipIfExists, true);
  }

  enqueue(
    action: BoardAction,
    opts?: { actorPeerId?: string; actorName?: string; actorKind?: "ai" | "external_agent"; turnEpoch?: number; skipIfExists?: boolean }
  ): void {
    const queued: QueuedAction = {
      id: `act_${Math.random().toString(36).slice(2, 9)}`,
      turnEpoch: opts?.turnEpoch ?? this.currentEpoch,
      enqueuedAt: Date.now(),
      action,
      actorPeerId: opts?.actorPeerId ?? INKPAIR_AI_PEER_ID,
      actorName: opts?.actorName ?? "Inkpair AI",
      actorKind: opts?.actorKind ?? "ai"
    };

    const lane = getActionLane(action);
    if (lane === "attention") {
      void this.executeOne(queued, opts?.skipIfExists, false);
      return;
    }

    this.queue.push(queued);
    if (!this.draining) {
      void this.drain(opts?.skipIfExists);
    }
  }

  private async drain(skipIfExists = false): Promise<void> {
    this.draining = true;
    while (this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next.turnEpoch < this.currentEpoch) continue;
      await this.executeOne(next, skipIfExists, false);
    }
    this.draining = false;
    this.hooks.onDrained?.();
  }

  private async executeOne(item: QueuedAction, skipIfExists = false, nonBlockingDraw = false): Promise<ActionResult> {
    const { action, actorPeerId, actorName, actorKind, turnEpoch } = item;
    if (turnEpoch < this.currentEpoch) return { ok: false, error: "Interrupted by user" };

    const store = this.engine.store;
    const meta = store.getMeta();
    const palette = THEME_PALETTES[meta.theme];
    const origin = actorKind === "external_agent" ? EXTERNAL_AGENT_ORIGIN : AI_ORIGIN;
    const author = { kind: actorKind, peerId: actorPeerId, displayName: actorName };
    const accent = palette.aiAccent;

    switch (action.type) {
      case "cursor.move": {
        const pt = this.resolveTargetPoint(action.targetId, action.x, action.y);
        this.engine.animator.moveCursor(actorPeerId, actorName, actorKind, accent, pt.x, pt.y, action.statusLabel);
        this.engine.markLiveDirty();
        this.hooks.onActionExecuted?.({ label: `Moved cursor${action.statusLabel ? ` · ${action.statusLabel}` : ""}`, elementId: action.targetId, type: action.type });
        return { ok: true, elementId: action.targetId };
      }

      case "attention.point": {
        const target = action.targetId ? this.lookupElement(action.targetId) : undefined;
        const pt = this.resolveTargetPoint(action.targetId, action.x, action.y);
        this.engine.animator.moveCursor(actorPeerId, actorName, actorKind, accent, pt.x, pt.y, action.label ?? "Pointing");
        this.engine.animator.addEmphasis(
          "point",
          target ? { x: target.x, y: target.y, w: target.w, h: target.h } : { x: pt.x - 16, y: pt.y - 16, w: 32, h: 32 },
          accent,
          action.durationMs,
          action.label
        );
        this.engine.markLiveDirty();
        this.hooks.onActionExecuted?.({ label: `Pointed at ${target?.text?.split("\n")[0] ?? action.targetId ?? "canvas"}`, elementId: action.targetId, type: action.type });
        return { ok: true, elementId: action.targetId };
      }

      case "attention.circle_highlight": {
        const target = action.targetId ? this.lookupElement(action.targetId) : undefined;
        const cx = target ? target.x + target.w / 2 : action.x ?? 400;
        const cy = target ? target.y + target.h / 2 : action.y ?? 300;
        const r = action.radius ?? 68;
        const rect = target
          ? { x: target.x, y: target.y, w: target.w, h: target.h }
          : { x: cx - r * 0.7, y: cy - r * 0.48, w: r * 1.4, h: r * 0.96 };
        this.engine.animator.moveCursor(actorPeerId, actorName, actorKind, action.color, rect.x, rect.y + rect.h + 10, "Highlighting");
        this.engine.animator.addEmphasis("circle", rect, action.color, action.durationMs, action.label);
        this.engine.markLiveDirty();
        this.hooks.onActionExecuted?.({ label: `Circled "${target?.text?.split("\n")[0] ?? action.targetId ?? "region"}"`, elementId: action.targetId, type: action.type });
        return { ok: true, elementId: action.targetId };
      }

      case "attention.spotlight": {
        const found = action.targetIds
          .map((id) => this.lookupElement(id))
          .filter((el): el is BoardElement => Boolean(el));
        if (found.length === 0) return { ok: false, error: "No matching target elements to spotlight" };
        this.engine.smoothEnsureVisible(
          {
            x: Math.min(...found.map((e) => e.x)),
            y: Math.min(...found.map((e) => e.y)),
            w: Math.max(...found.map((e) => e.x + e.w)) - Math.min(...found.map((e) => e.x)),
            h: Math.max(...found.map((e) => e.y + e.h)) - Math.min(...found.map((e) => e.y))
          },
          110
        );
        this.engine.animator.setSpotlight(
          found.map((e) => e.id),
          action.color,
          action.durationMs,
          action.label
        );
        const first = found[0]!;
        this.engine.animator.moveCursor(actorPeerId, actorName, actorKind, action.color, first.x - 10, first.y + first.h / 2, action.label ?? "Focusing");
        this.engine.markLiveDirty();
        this.hooks.onActionExecuted?.({ label: `Spotlighted ${found.length} element(s)${action.label ? ` · ${action.label}` : ""}`, elementId: first.id, type: action.type });
        return { ok: true, elementId: first.id };
      }

      case "attention.walk_edge": {
        const edge = this.lookupElement(action.edgeId);
        if (!edge || !edge.points || edge.points.length < 2) {
          return { ok: false, error: "Edge not found or has no path" };
        }
        this.engine.smoothEnsureVisible(edge, 100);
        this.engine.animator.addEdgeWalk(edge.points, action.color, action.durationMs, action.label);
        const start = edge.points[0]!;
        const end = edge.points[edge.points.length - 1]!;
        this.engine.animator.moveCursor(actorPeerId, actorName, actorKind, action.color, start.x, start.y, action.label ?? "Tracing flow");
        setTimeout(() => {
          this.engine.animator.moveCursor(actorPeerId, actorName, actorKind, action.color, end.x, end.y, action.label ?? "Flow");
          this.engine.markLiveDirty();
        }, Math.min(350, action.durationMs * 0.25));
        this.engine.markLiveDirty();
        this.hooks.onActionExecuted?.({ label: `Traced flow ${edge.text ? `"${edge.text}"` : action.edgeId}`, elementId: edge.id, type: action.type });
        return { ok: true, elementId: edge.id };
      }

      case "attention.laser_sweep": {
        this.engine.animator.addLaser(action.points, action.color, action.durationMs);
        const last = action.points[action.points.length - 1]!;
        this.engine.animator.moveCursor(actorPeerId, actorName, actorKind, action.color, last.x, last.y, "Showing");
        this.engine.markLiveDirty();
        return { ok: true };
      }

      case "camera.pan_to": {
        if (action.targetIds && action.targetIds.length > 0) {
          this.engine.fitElements(action.targetIds, 110, true);
        } else if (action.x !== undefined && action.y !== undefined) {
          this.engine.smoothPanTo(action.x, action.y, action.zoom);
        }
        return { ok: true };
      }

      case "proposal.begin": {
        this.activeProposalSummary = action.summary;
        this.hooks.onActionExecuted?.({ label: `Started proposal: "${action.summary}"`, type: action.type });
        return { ok: true };
      }

      case "proposal.commit": {
        const count = store.commitProposalGroup(action.groupId);
        this.hooks.onActionExecuted?.({ label: `Committed proposal (${count})`, type: action.type });
        return { ok: true };
      }

      case "proposal.discard": {
        const count = store.discardProposalGroup(action.groupId);
        this.hooks.onActionExecuted?.({ label: `Discarded proposal (${count})`, type: action.type });
        return { ok: true };
      }

      case "node.create": {
        // Deduplicate SSE events when Hocuspocus CRDT already delivered the exact element ID
        if (skipIfExists && action.id) {
          const already = store.getElement(action.id);
          if (already) {
            this.engine.smoothEnsureVisible(already);
            this.engine.animator.moveCursor(actorPeerId, actorName, actorKind, accent, already.x + 8, already.y, "Drawing");
            this.engine.markLiveDirty();
            const reveal = () => this.engine.playVisualReveal(already, turnEpoch, action.durationMs, actorPeerId);
            if (nonBlockingDraw) this.scheduleVisualDraw(reveal);
            else await reveal();
            return { ok: true, elementId: already.id, bounds: { x: already.x, y: already.y, w: already.w, h: already.h } };
          }
        }
        const size = estimateNodeSize(action.kind, action.text, action.subtext, action.w, action.h);
        const allObstacles = this.getAllElementsWithReserved();
        const pos = solvePlacement(action.placement, size, allObstacles, this.engine.getViewportWorldRect());
        const now = Date.now();
        const el: BoardElement = {
          id: action.id ?? `ai_${Math.random().toString(36).slice(2, 9)}`,
          type: action.kind,
          x: pos.x,
          y: pos.y,
          w: size.w,
          h: size.h,
          rotation: 0,
          zIndex: store.getNextZIndex() + this.reservedElements.size,
          layer: action.layer,
          proposalGroupId: action.proposalGroupId,
          style: action.style ?? meta.defaultStyle,
          seed: Math.floor(Math.random() * 1_000_000),
          strokeColor: action.strokeColor ?? (action.kind === "sticky" ? palette.stickyStroke : accent),
          fillColor:
            action.fillColor ??
            (action.kind === "sticky"
              ? palette.stickyFill
              : action.layer === "draft"
                ? palette.aiSoft
                : action.kind === "code_block"
                  ? palette.codeFill
                  : palette.cardFill),
          strokeWidth: 2,
          strokeDash: action.layer === "draft" ? "dashed" : "solid",
          opacity: 1,
          locked: false,
          semanticRole: action.semanticRole,
          tags: [],
          author,
          turnEpoch,
          text: action.subtext ? `${action.text}\n${action.subtext}` : action.text,
          fontSize: 15,
          textAlign: action.kind === "diamond" || action.kind === "ellipse" ? "center" : "left",
          language: action.language,
          targetBoardId: action.targetBoardId,
          startArrow: "none",
          endArrow: "arrow",
          meta: action.layer === "draft" ? { proposalSummary: this.activeProposalSummary } : undefined,
          createdAt: now,
          updatedAt: now
        };

        this.hooks.onActionExecuted?.({
          label: `Drew ${action.kind} "${action.text.split("\n")[0]}"`,
          elementId: el.id,
          type: action.type
        });

        // Reserve immediately so back-to-back calls never collide AND speech can begin immediately!
        if (typeof requestAnimationFrame === "undefined") {
          store.upsertElement(el, origin, "collaborator");
          return { ok: true, elementId: el.id, bounds: { x: el.x, y: el.y, w: el.w, h: el.h } };
        }

        this.reservedElements.set(el.id, el);
        const animateTask = async () => {
          try {
            if (turnEpoch < this.currentEpoch) return;
            const latest = this.reservedElements.get(el.id);
            if (!latest) return;
            const livePalette = THEME_PALETTES[store.getMeta().theme];
            this.engine.smoothEnsureVisible(latest);
            await this.glideCursorToStart(actorPeerId, actorName, actorKind, livePalette.aiAccent, latest.x + 8, latest.y, "Drawing");
            const current = this.reservedElements.get(el.id);
            if (!current || turnEpoch < this.currentEpoch) return;
            await this.animateAndCommit(current, turnEpoch, estimateNaturalDrawDuration(current, action.durationMs), origin, actorPeerId);
          } finally {
            this.reservedElements.delete(el.id);
          }
        };

        if (nonBlockingDraw) {
          this.scheduleVisualDraw(animateTask);
        } else {
          await animateTask();
        }
        return { ok: true, elementId: el.id, bounds: { x: el.x, y: el.y, w: el.w, h: el.h } };
      }

      case "node.update": {
        const patch: Partial<BoardElement> = {};
        if (action.text !== undefined) patch.text = action.text;
        if (action.strokeColor !== undefined) patch.strokeColor = action.strokeColor;
        if (action.fillColor !== undefined) patch.fillColor = action.fillColor;
        if (action.semanticRole !== undefined) patch.semanticRole = action.semanticRole;
        if (action.style !== undefined) patch.style = action.style;
        const reserved = this.reservedElements.get(action.id);
        if (reserved) {
          this.reservedElements.set(action.id, { ...reserved, ...patch });
          return { ok: true, elementId: action.id };
        }
        const ok = store.updateElement(action.id, patch, origin, "collaborator");
        if (ok) this.hooks.onActionExecuted?.({ label: `Updated ${action.id}`, elementId: action.id, type: action.type });
        return { ok, elementId: action.id, error: ok ? undefined : "Element not found or locked" };
      }

      case "node.move": {
        const existing = this.lookupElement(action.id);
        if (!existing) return { ok: false, error: "Element not found" };
        const pos = solvePlacement(
          action.placement,
          { w: existing.w, h: existing.h },
          this.getAllElementsWithReserved(),
          this.engine.getViewportWorldRect(),
          new Set([existing.id])
        );
        const reserved = this.reservedElements.get(action.id);
        if (reserved) {
          this.reservedElements.set(action.id, { ...reserved, x: pos.x, y: pos.y });
          return { ok: true, elementId: action.id, bounds: { x: pos.x, y: pos.y, w: existing.w, h: existing.h } };
        }
        this.hooks.onActionExecuted?.({ label: `Moved "${existing.text?.split("\n")[0] ?? action.id}"`, elementId: action.id, type: action.type });

        // Headless test mode commits synchronously
        if (typeof requestAnimationFrame === "undefined") {
          const ok = store.updateElement(action.id, { x: pos.x, y: pos.y }, origin, "collaborator");
          if (ok) this.engine.recomputeConnectedArrowsFor(new Set([action.id]), origin);
          return { ok, elementId: action.id, bounds: { x: pos.x, y: pos.y, w: existing.w, h: existing.h } };
        }

        const moveTask = async () => {
          if (turnEpoch < this.currentEpoch) return;
          const liveEl = store.getElement(action.id) ?? existing;
          const livePalette = THEME_PALETTES[store.getMeta().theme];
          this.engine.smoothEnsureVisible({ x: pos.x, y: pos.y, w: liveEl.w, h: liveEl.h }, 96);
          await this.glideCursorToStart(
            actorPeerId,
            actorName,
            actorKind,
            livePalette.aiAccent,
            liveEl.x + liveEl.w * 0.5,
            liveEl.y + Math.min(22, liveEl.h * 0.25),
            "Moving"
          );
          const dist = Math.hypot(pos.x - liveEl.x, pos.y - liveEl.y);
          const dur = Math.round(Math.min(620, Math.max(240, 180 + dist * 0.55)));
          await new Promise<void>((resolve) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              clearTimeout(safety);
              store.updateElement(action.id, { x: pos.x, y: pos.y }, origin, "collaborator");
              this.engine.recomputeConnectedArrowsFor(new Set([action.id]), origin);
              this.engine.markStaticDirty();
              resolve();
            };
            const safety = setTimeout(finish, dur + 1200);
            this.engine.animator.addMove(liveEl, pos.x, pos.y, dur, finish, actorPeerId);
            this.engine.markStaticDirty();
          });
        };

        if (nonBlockingDraw) this.scheduleVisualDraw(moveTask);
        else await moveTask();
        return { ok: true, elementId: action.id, bounds: { x: pos.x, y: pos.y, w: existing.w, h: existing.h } };
      }

      case "edge.connect": {
        if (skipIfExists && action.id) {
          const already = store.getElement(action.id);
          if (already) {
            const reveal = () => this.engine.playVisualReveal(already, turnEpoch, action.durationMs, actorPeerId);
            if (nonBlockingDraw) this.scheduleVisualDraw(reveal);
            else await reveal();
            return { ok: true, elementId: already.id };
          }
        }
        const fromEl = this.lookupElement(action.fromId);
        const toEl = this.lookupElement(action.toId);
        if (!fromEl || !toEl) return { ok: false, error: `Missing node (${!fromEl ? action.fromId : action.toId})` };
        const obstacles = this.getAllElementsWithReserved()
          .filter((e) => e.id !== fromEl.id && e.id !== toEl.id && e.type !== "frame" && e.type !== "arrow" && e.type !== "line")
          .map(elementToRect);
        const pts = routeSmartConnector(elementToRect(fromEl), elementToRect(toEl), obstacles);
        const minX = Math.min(...pts.map((p) => p.x));
        const minY = Math.min(...pts.map((p) => p.y));
        const maxX = Math.max(...pts.map((p) => p.x));
        const maxY = Math.max(...pts.map((p) => p.y));
        const now = Date.now();
        const el: BoardElement = {
          id: action.id ?? `edge_${Math.random().toString(36).slice(2, 9)}`,
          type: "arrow",
          x: minX,
          y: minY,
          w: Math.max(8, maxX - minX),
          h: Math.max(8, maxY - minY),
          rotation: 0,
          zIndex: Math.max(4, store.getNextZIndex() + this.reservedElements.size),
          layer: action.layer,
          proposalGroupId: action.proposalGroupId,
          style: action.style ?? meta.defaultStyle,
          seed: Math.floor(Math.random() * 1_000_000),
          strokeColor: action.strokeColor ?? accent,
          fillColor: "transparent",
          strokeWidth: 2,
          strokeDash: action.strokeDash,
          opacity: 1,
          locked: false,
          tags: [],
          author,
          turnEpoch,
          text: action.label,
          fontSize: 12,
          textAlign: "center",
          points: pts,
          from: { elementId: fromEl.id, port: "auto" },
          to: { elementId: toEl.id, port: "auto" },
          startArrow: action.startArrow,
          endArrow: action.endArrow,
          createdAt: now,
          updatedAt: now
        };
        this.hooks.onActionExecuted?.({
          label: `Connected ${action.fromId} → ${action.toId}${action.label ? ` (${action.label})` : ""}`,
          elementId: el.id,
          type: action.type
        });

        if (typeof requestAnimationFrame === "undefined") {
          store.upsertElement(el, origin, "collaborator");
          return { ok: true, elementId: el.id };
        }

        this.reservedElements.set(el.id, el);
        const start = pts[0]!;
        const animateTask = async () => {
          try {
            if (turnEpoch < this.currentEpoch) return;
            const latest = this.reservedElements.get(el.id);
            if (!latest) return;
            const livePalette = THEME_PALETTES[store.getMeta().theme];
            this.engine.smoothEnsureVisible(latest);
            await this.glideCursorToStart(actorPeerId, actorName, actorKind, livePalette.aiAccent, start.x, start.y, "Connecting");
            const current = this.reservedElements.get(el.id);
            if (!current || turnEpoch < this.currentEpoch) return;
            await this.animateAndCommit(current, turnEpoch, estimateNaturalDrawDuration(current, action.durationMs), origin, actorPeerId);
          } finally {
            this.reservedElements.delete(el.id);
          }
        };
        if (nonBlockingDraw) {
          this.scheduleVisualDraw(animateTask);
        } else {
          await animateTask();
        }
        return { ok: true, elementId: el.id };
      }

      case "sketch.freehand_path": {
        const minX = Math.min(...action.points.map((p) => p.x));
        const minY = Math.min(...action.points.map((p) => p.y));
        const maxX = Math.max(...action.points.map((p) => p.x));
        const maxY = Math.max(...action.points.map((p) => p.y));
        const now = Date.now();
        const el: BoardElement = {
          id: action.id ?? `sk_${Math.random().toString(36).slice(2, 9)}`,
          type: "freehand",
          x: minX,
          y: minY,
          w: Math.max(8, maxX - minX),
          h: Math.max(8, maxY - minY),
          rotation: 0,
          zIndex: store.getNextZIndex(),
          layer: "committed",
          style: "sketchy",
          seed: Math.floor(Math.random() * 1_000_000),
          strokeColor: action.strokeColor,
          fillColor: "transparent",
          strokeWidth: action.strokeWidth,
          strokeDash: "solid",
          opacity: 1,
          locked: false,
          tags: [],
          author,
          turnEpoch,
          points: action.points,
          fontSize: 14,
          textAlign: "left",
          startArrow: "none",
          endArrow: "none",
          createdAt: now,
          updatedAt: now
        };
        if (typeof requestAnimationFrame === "undefined") {
          store.upsertElement(el, origin, "collaborator");
          return { ok: true, elementId: el.id };
        }
        this.reservedElements.set(el.id, el);
        const firstPt = action.points[0]!;
        const task = async () => {
          try {
            if (turnEpoch < this.currentEpoch) return;
            const latest = this.reservedElements.get(el.id);
            if (!latest) return;
            this.engine.smoothEnsureVisible(latest);
            await this.glideCursorToStart(actorPeerId, actorName, actorKind, action.strokeColor, firstPt.x, firstPt.y, "Sketching");
            const current = this.reservedElements.get(el.id);
            if (!current || turnEpoch < this.currentEpoch) return;
            await this.animateAndCommit(current, turnEpoch, estimateNaturalDrawDuration(current, action.durationMs), origin, actorPeerId);
          } finally {
            this.reservedElements.delete(el.id);
          }
        };
        this.hooks.onActionExecuted?.({ label: "Sketched freehand mark", elementId: el.id, type: action.type });
        if (nonBlockingDraw) this.scheduleVisualDraw(task);
        else await task();
        return { ok: true, elementId: el.id };
      }

      case "frame.group": {
        const targets = action.elementIds
          .map((id) => this.lookupElement(id))
          .filter((el): el is BoardElement => Boolean(el));
        if (targets.length === 0) return { ok: false, error: "No matching elements" };
        const bounds = computeFrameBounds(targets);
        const now = Date.now();
        const id = action.id ?? `fr_${Math.random().toString(36).slice(2, 9)}`;
        const frameEl: BoardElement = {
          id,
          type: "frame",
          x: bounds.x,
          y: bounds.y,
          w: bounds.w,
          h: bounds.h,
          rotation: 0,
          zIndex: 0,
          layer: action.layer,
          proposalGroupId: action.proposalGroupId,
          style: "crisp",
          seed: Math.floor(Math.random() * 1_000_000),
          strokeColor: action.strokeColor ?? accent,
          fillColor: "rgba(230, 246, 247, 0.3)",
          strokeWidth: 1.5,
          strokeDash: "dashed",
          opacity: 1,
          locked: false,
          tags: [],
          author,
          turnEpoch,
          text: action.title,
          fontSize: 12,
          textAlign: "left",
          startArrow: "none",
          endArrow: "none",
          createdAt: now,
          updatedAt: now
        };
        this.hooks.onActionExecuted?.({ label: `Grouped "${action.title}" (${targets.length})`, elementId: id, type: action.type });

        if (typeof requestAnimationFrame === "undefined") {
          store.upsertElement(frameEl, origin, "collaborator");
          return { ok: true, elementId: id, bounds };
        }

        this.reservedElements.set(frameEl.id, frameEl);
        const drawFrame = async () => {
          try {
            if (turnEpoch < this.currentEpoch) return;
            const livePalette = THEME_PALETTES[store.getMeta().theme];
            this.engine.smoothEnsureVisible(frameEl, 96);
            await this.glideCursorToStart(actorPeerId, actorName, actorKind, livePalette.aiAccent, frameEl.x + 12, frameEl.y, "Framing");
            await this.animateAndCommit(frameEl, turnEpoch, estimateNaturalDrawDuration(frameEl), origin, actorPeerId);
          } finally {
            this.reservedElements.delete(frameEl.id);
          }
        };
        if (nonBlockingDraw) this.scheduleVisualDraw(drawFrame);
        else await drawFrame();
        return { ok: true, elementId: id, bounds };
      }

      case "annotation.mark": {
        const target = this.lookupElement(action.targetId);
        if (!target) return { ok: false, error: "Target element not found" };
        this.engine.smoothEnsureVisible(target, 96);
        this.engine.animator.moveCursor(
          actorPeerId,
          actorName,
          actorKind,
          action.color,
          target.x + target.w * 0.5,
          target.y + target.h + 10,
          action.kind === "check" ? "Checking" : action.kind === "cross" ? "Flagging" : action.kind === "underline" ? "Underlining" : "Annotating"
        );
        this.engine.animator.addEmphasis(
          action.kind,
          { x: target.x, y: target.y, w: target.w, h: target.h },
          action.color,
          Math.max(2600, action.durationMs * 6),
          action.note
        );
        this.engine.markLiveDirty();
        if (action.note) {
          const now = Date.now();
          const annId = action.id ?? `ann_${Math.random().toString(36).slice(2, 9)}`;
          const annEl: BoardElement = {
            id: annId,
            type: "text",
            x: target.x + target.w + 26,
            y: target.y + 8,
            w: 220,
            h: 52,
            rotation: 0,
            zIndex: store.getNextZIndex() + this.reservedElements.size,
            layer: "annotation",
            style: "crisp",
            seed: 1,
            strokeColor: action.color,
            fillColor: "transparent",
            strokeWidth: 1.5,
            strokeDash: "solid",
            opacity: 1,
            locked: false,
            tags: ["annotation"],
            author,
            turnEpoch,
            text: action.note,
            fontSize: 13,
            textAlign: "left",
            annotationKind: action.kind,
            startArrow: "none",
            endArrow: "none",
            createdAt: now,
            updatedAt: now
          };
          this.hooks.onActionExecuted?.({ label: `${action.kind}: "${action.note}"`, elementId: annId, type: action.type });

          if (typeof requestAnimationFrame === "undefined") {
            store.upsertElement(annEl, origin, "collaborator");
            return { ok: true, elementId: annId };
          }

          this.reservedElements.set(annEl.id, annEl);
          const drawNote = async () => {
            try {
              if (turnEpoch < this.currentEpoch) return;
              await this.glideCursorToStart(actorPeerId, actorName, actorKind, action.color, annEl.x, annEl.y + 16, "Writing");
              await this.animateAndCommit(annEl, turnEpoch, estimateNaturalDrawDuration(annEl, action.durationMs), origin, actorPeerId);
            } finally {
              this.reservedElements.delete(annEl.id);
            }
          };
          if (nonBlockingDraw) this.scheduleVisualDraw(drawNote);
          else await drawNote();
          return { ok: true, elementId: annId };
        }
        this.hooks.onActionExecuted?.({ label: `Marked ${action.kind} on ${target.text?.split("\n")[0] ?? action.targetId}`, elementId: target.id, type: action.type });
        return { ok: true, elementId: action.targetId };
      }

      case "element.erase": {
        const hadReserved = this.reservedElements.delete(action.id);
        const ok = store.deleteElement(action.id, origin, "collaborator") || hadReserved;
        if (ok) this.hooks.onActionExecuted?.({ label: `Erased ${action.id}${action.reason ? ` (${action.reason})` : ""}`, type: action.type });
        return { ok, error: ok ? undefined : "Element locked, human-owned, or missing" };
      }

      case "teaching.ask_and_wait": {
        this.hooks.onWaitingForUser?.(action.prompt, action.hint);
        this.hooks.onActionExecuted?.({ label: `Paused for your sketch: "${action.prompt}"`, type: action.type });
        return { ok: true };
      }

      case "teaching.checkpoint": {
        this.hooks.onCheckpoint?.(action.title, action.summary);
        this.hooks.onActionExecuted?.({ label: `Checkpoint: "${action.title}"`, type: action.type });
        return { ok: true };
      }

      case "memory.record": {
        const id = `mem_${Math.random().toString(36).slice(2, 9)}`;
        store.addMemory(
          {
            id,
            kind: action.kind,
            text: action.text,
            owner: action.owner,
            relatedElementIds: action.relatedElementIds,
            author,
            createdAt: Date.now()
          },
          origin
        );
        this.hooks.onActionExecuted?.({ label: `Recorded ${action.kind}: "${action.text}"`, type: action.type });
        return { ok: true, elementId: id };
      }

      case "caption.beat": {
        this.hooks.onCaption?.(action.text, action.source);
        return { ok: true };
      }

      case "board.tidy": {
        const dir = action.direction === "TB" ? "TB" : "LR";
        const moved = this.engine.tidyBoard(dir);
        this.hooks.onActionExecuted?.({ label: `Auto-tidied ${moved} element(s) (${dir})`, type: action.type });
        return { ok: true };
      }

      case "diagram.create": {
        const allObstacles = this.getAllElementsWithReserved();
        const solved = buildDiagramLayout(
          {
            title: action.title,
            layout: action.layout,
            direction: action.direction,
            nodes: action.nodes,
            edges: action.edges,
            groups: action.groups,
            placement: action.placement
          },
          allObstacles,
          this.engine.getViewportWorldRect()
        );
        const now = Date.now();
        const runTag = Math.random().toString(36).slice(2, 7);
        const style = action.style ?? meta.defaultStyle;
        const nodeIds: Record<string, string> = {};
        const edgeIds: string[] = [];
        const frameEls: BoardElement[] = [];
        let titleEl: BoardElement | undefined;
        const nodeOrder: string[] = [];
        const nodeElByLocalId = new Map<string, BoardElement>();
        const edgeEntries: Array<{ el: BoardElement; fromLocalId?: string; toLocalId?: string }> = [];
        let zOffset = 0;

        // 1. Group frames (built with zIndex 0, animated LAST in story order to wrap completed clusters!)
        for (const f of solved.frames) {
          const el: BoardElement = {
            id: `fr_${runTag}_${f.id.replace(/[^a-zA-Z0-9_]/g, "")}`,
            type: "frame",
            x: f.x,
            y: f.y,
            w: f.w,
            h: f.h,
            rotation: 0,
            zIndex: 0,
            layer: action.layer,
            proposalGroupId: action.proposalGroupId,
            style: "crisp",
            seed: Math.floor(Math.random() * 1_000_000),
            strokeColor: f.strokeColor ?? accent,
            fillColor: "rgba(230, 246, 247, 0.25)",
            strokeWidth: 1.5,
            strokeDash: "dashed",
            opacity: 1,
            locked: false,
            tags: ["diagram"],
            author,
            turnEpoch,
            text: f.title,
            fontSize: 12,
            textAlign: "left",
            startArrow: "none",
            endArrow: "none",
            createdAt: now,
            updatedAt: now
          };
          this.reservedElements.set(el.id, el);
          frameEls.push(el);
        }

        // 2. Diagram heading label (drawn FIRST to anchor the concept)
        if (solved.titleNode) {
          const t = solved.titleNode;
          titleEl = {
            id: `dt_${runTag}`,
            type: "text",
            x: t.x,
            y: t.y,
            w: t.w,
            h: t.h,
            rotation: 0,
            zIndex: store.getNextZIndex() + (++zOffset),
            layer: action.layer,
            proposalGroupId: action.proposalGroupId,
            style: "crisp",
            seed: 1,
            strokeColor: palette.ink,
            fillColor: "transparent",
            strokeWidth: 1,
            strokeDash: "solid",
            opacity: 1,
            locked: false,
            tags: ["diagram", "title"],
            author,
            turnEpoch,
            text: t.text,
            fontSize: 19,
            textAlign: "left",
            startArrow: "none",
            endArrow: "none",
            createdAt: now,
            updatedAt: now
          };
          this.reservedElements.set(titleEl.id, titleEl);
        }

        // 3. Diagram nodes
        for (const n of solved.nodes) {
          const realId = `dn_${runTag}_${n.localId.replace(/[^a-zA-Z0-9_]/g, "")}`;
          nodeIds[n.localId] = realId;
          const el: BoardElement = {
            id: realId,
            type: n.kind,
            x: n.x,
            y: n.y,
            w: n.w,
            h: n.h,
            rotation: 0,
            zIndex: store.getNextZIndex() + (++zOffset),
            layer: action.layer,
            proposalGroupId: action.proposalGroupId,
            style: n.kind === "code_block" ? "crisp" : style,
            seed: Math.floor(Math.random() * 1_000_000),
            strokeColor: n.strokeColor ?? (n.kind === "sticky" ? palette.stickyStroke : accent),
            fillColor:
              n.kind === "sticky"
                ? palette.stickyFill
                : action.layer === "draft"
                  ? palette.aiSoft
                  : n.kind === "code_block"
                    ? palette.codeFill
                    : palette.cardFill,
            strokeWidth: n.isHeader ? 2.2 : 1.9,
            strokeDash: action.layer === "draft" ? "dashed" : "solid",
            opacity: 1,
            locked: false,
            tags: ["diagram", action.layout],
            author,
            turnEpoch,
            text: n.subtext ? `${n.text}\n${n.subtext}` : n.text,
            fontSize: 14,
            textAlign: n.kind === "diamond" || n.kind === "ellipse" || n.isHeader ? "center" : "left",
            startArrow: "none",
            endArrow: "arrow",
            createdAt: now,
            updatedAt: now
          };
          this.reservedElements.set(el.id, el);
          nodeOrder.push(n.localId);
          nodeElByLocalId.set(n.localId, el);
        }

        // 4. Routed edges / sequence lifelines & messages
        for (let i = 0; i < solved.edges.length; i++) {
          const e = solved.edges[i]!;
          const minX = Math.min(...e.points.map((p) => p.x));
          const minY = Math.min(...e.points.map((p) => p.y));
          const maxX = Math.max(...e.points.map((p) => p.x));
          const maxY = Math.max(...e.points.map((p) => p.y));
          const eid = `de_${runTag}_${i}`;
          edgeIds.push(eid);
          const el: BoardElement = {
            id: eid,
            type: e.kind,
            x: minX,
            y: minY,
            w: Math.max(8, maxX - minX),
            h: Math.max(8, maxY - minY),
            rotation: 0,
            zIndex: e.kind === "line" ? 1 : Math.max(4, store.getNextZIndex() + (++zOffset)),
            layer: action.layer,
            proposalGroupId: action.proposalGroupId,
            style: e.kind === "line" && e.dashed ? "crisp" : style,
            seed: Math.floor(Math.random() * 1_000_000),
            strokeColor: e.strokeColor ?? accent,
            fillColor: "transparent",
            strokeWidth: e.kind === "line" ? 1.4 : 1.9,
            strokeDash: e.dashed ? "dashed" : "solid",
            opacity: e.kind === "line" && e.dashed ? 0.55 : 1,
            locked: false,
            tags: ["diagram", action.layout],
            author,
            turnEpoch,
            text: e.label,
            fontSize: 12,
            textAlign: "center",
            points: e.points,
            from: e.fromLocalId && nodeIds[e.fromLocalId] ? { elementId: nodeIds[e.fromLocalId]!, port: "auto" } : undefined,
            to: e.toLocalId && nodeIds[e.toLocalId] ? { elementId: nodeIds[e.toLocalId]!, port: "auto" } : undefined,
            startArrow: "none",
            endArrow: e.kind === "arrow" ? "arrow" : "none",
            createdAt: now,
            updatedAt: now
          };
          this.reservedElements.set(el.id, el);
          edgeEntries.push({ el, fromLocalId: e.fromLocalId, toLocalId: e.toLocalId });
        }

        // Order in human causal story order: title -> causal nodes interleaved with edges -> frames last
        const toAnimate = orderDiagramElementsForStory({
          titleEl,
          nodeOrder,
          nodeElByLocalId,
          edges: edgeEntries,
          frameEls
        });

        const primaryId = Object.values(nodeIds)[0] ?? toAnimate[0]?.id;
        this.hooks.onActionExecuted?.({
          label: `Drew ${action.layout} diagram${action.title ? ` "${action.title}"` : ""} (${solved.nodes.length} nodes)`,
          elementId: primaryId,
          type: action.type
        });

        // Headless test mode commits synchronously
        if (typeof requestAnimationFrame === "undefined") {
          for (const el of toAnimate) {
            store.upsertElement(el, origin, "collaborator");
            this.reservedElements.delete(el.id);
          }
          return { ok: true, elementId: primaryId, nodeIds, edgeIds, bounds: solved.bounds };
        }

        // Frame entire diagram ONCE smoothly, then draw in causal story order paced with live AI speech!
        const animateDiagram = async () => {
          try {
            this.engine.smoothEnsureVisible(solved.bounds, 96);
            for (let idx = 0; idx < toAnimate.length; idx++) {
              const el = toAnimate[idx]!;
              if (turnEpoch < this.currentEpoch) {
                this.reservedElements.delete(el.id);
                continue;
              }
              const latestBefore = this.reservedElements.get(el.id);
              if (!latestBefore) continue;
              // Snappy keyword-aware beat so nodes land with live speech without lagging behind it
              if (idx > 0 && latestBefore.type !== "arrow" && latestBefore.type !== "line") {
                await this.waitForSpeechBeat(latestBefore.text, turnEpoch, 0, 110);
                if (turnEpoch < this.currentEpoch) {
                  this.reservedElements.delete(el.id);
                  continue;
                }
              }
              const latest = this.reservedElements.get(el.id);
              if (!latest) continue;
              const startX = latest.type === "arrow" || latest.type === "line" ? latest.points?.[0]?.x ?? latest.x : latest.x + 8;
              const startY = latest.type === "arrow" || latest.type === "line" ? latest.points?.[0]?.y ?? latest.y : latest.y;
              const livePalette = THEME_PALETTES[store.getMeta().theme];
              await this.glideCursorToStart(
                actorPeerId,
                actorName,
                actorKind,
                livePalette.aiAccent,
                startX,
                startY,
                latest.type === "frame" ? "Framing" : latest.type === "arrow" ? "Connecting" : latest.type === "text" ? "Writing" : "Drawing"
              );
              const current = this.reservedElements.get(el.id);
              if (!current || turnEpoch < this.currentEpoch) {
                this.reservedElements.delete(el.id);
                continue;
              }
              const baseDur = estimateNaturalDrawDuration(current, action.durationMs);
              const dur = current.type === "arrow" || current.type === "line"
                ? Math.min(150, Math.max(85, Math.round(baseDur * 0.42)))
                : Math.min(240, Math.max(135, Math.round(baseDur * 0.48)));
              await this.animateAndCommit(current, turnEpoch, dur, origin, actorPeerId);
              this.reservedElements.delete(el.id);
            }
          } finally {
            for (const el of toAnimate) this.reservedElements.delete(el.id);
          }
        };

        if (nonBlockingDraw) {
          this.scheduleVisualDraw(animateDiagram);
        } else {
          await animateDiagram();
        }
        return { ok: true, elementId: primaryId, nodeIds, edgeIds, bounds: solved.bounds };
      }

      case "graphic.svg": {
        const sanitized = sanitizeSvgIllustration(action.svg, action.w, action.h);
        if (!sanitized) {
          return { ok: false, error: "Invalid SVG illustration (must contain a valid <svg>...</svg> element)." };
        }
        const allObstacles = this.getAllElementsWithReserved();
        const spec = action.placement ?? { strategy: "open_viewport" as const, gap: 56 };
        const pos = solvePlacement(spec, { w: sanitized.width, h: sanitized.height }, allObstacles, this.engine.getViewportWorldRect());
        const now = Date.now();
        const id = action.id ?? `svg_${Math.random().toString(36).slice(2, 9)}`;
        const el: BoardElement = {
          id,
          type: "image",
          x: pos.x,
          y: pos.y,
          w: sanitized.width,
          h: sanitized.height,
          rotation: 0,
          zIndex: store.getNextZIndex() + this.reservedElements.size,
          layer: action.layer,
          proposalGroupId: action.proposalGroupId,
          style: "crisp",
          seed: 1,
          strokeColor: accent,
          fillColor: palette.cardFill,
          strokeWidth: 1.6,
          strokeDash: action.layer === "draft" ? "dashed" : "solid",
          opacity: 1,
          locked: false,
          tags: ["illustration", "svg"],
          author,
          turnEpoch,
          text: action.title,
          fontSize: 12,
          textAlign: "left",
          assetUrl: sanitized.dataUrl,
          startArrow: "none",
          endArrow: "none",
          createdAt: now,
          updatedAt: now
        };
        this.hooks.onActionExecuted?.({ label: `Drew illustration "${action.title}"`, elementId: id, type: action.type });

        if (typeof requestAnimationFrame === "undefined") {
          store.upsertElement(el, origin, "collaborator");
          return { ok: true, elementId: id, bounds: { x: el.x, y: el.y, w: el.w, h: el.h } };
        }

        const svgPaths = extractSvgStrokePolylines(sanitized.safeSvg, el.w, el.h, el.x, el.y);
        this.reservedElements.set(el.id, el);
        const drawGraphic = async () => {
          try {
            if (turnEpoch < this.currentEpoch) return;
            const livePalette = THEME_PALETTES[store.getMeta().theme];
            this.engine.smoothEnsureVisible(el, 96);
            const firstPt = svgPaths[0]?.[0] ?? { x: el.x + 16, y: el.y + 16 };
            await this.glideCursorToStart(actorPeerId, actorName, actorKind, livePalette.aiAccent, firstPt.x, firstPt.y, "Sketching");
            // Crisp hand-sketched SVG reveal (~440ms - 880ms) so charts keep pace with live voice
            const sketchDuration = svgPaths.length > 0
              ? Math.min(880, Math.max(440, 300 + svgPaths.length * 36))
              : 340;
            await this.animateAndCommit(el, turnEpoch, sketchDuration, origin, actorPeerId, svgPaths);
          } finally {
            this.reservedElements.delete(el.id);
          }
        };

        if (nonBlockingDraw) this.scheduleVisualDraw(drawGraphic);
        else await drawGraphic();
        return { ok: true, elementId: id, bounds: { x: el.x, y: el.y, w: el.w, h: el.h } };
      }
    }
  }

  /**
   * Brief human beat pause + optional speech-caption sync so elements draw in rhythm
   * with the AI's voice instead of racing ahead or dumping all at once.
   * Always returns immediately in headless test mode and caps wait strictly to avoid stalls.
   */
  private async waitForSpeechBeat(
    label: string | undefined,
    turnEpoch: number,
    minPauseMs = 150,
    maxWaitMs = 820
  ): Promise<void> {
    if (typeof requestAnimationFrame === "undefined") return;
    if (turnEpoch < this.currentEpoch) return;

    if (minPauseMs > 0) {
      await new Promise((r) => setTimeout(r, minPauseMs));
    }
    if (turnEpoch < this.currentEpoch) return;

    const speaking = this.hooks.isSpeaking?.() ?? false;
    if (!speaking || !label || maxWaitMs <= minPauseMs) return;

    // Extract meaningful keywords (>=3 chars, non-stopword) from the first line of the label
    const firstLine = label.split("\n")[0] ?? label;
    const keywords = firstLine
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !STOP_WORDS.has(w))
      .slice(0, 4);
    if (keywords.length === 0) return;

    const captionMatched = () => {
      if (Date.now() - this.lastCaptionAt > 8000) return false;
      return keywords.some((kw) => this.recentCaptionBuffer.includes(kw));
    };

    const deadline = Date.now() + (maxWaitMs - minPauseMs);
    while (Date.now() < deadline) {
      if (turnEpoch < this.currentEpoch) return;
      if (captionMatched()) return;
      if (!(this.hooks.isSpeaking?.() ?? false)) return;
      await new Promise((r) => setTimeout(r, 55));
    }
  }

  private async glideCursorToStart(
    peerId: string,
    name: string,
    kind: "ai" | "external_agent",
    color: string,
    x: number,
    y: number,
    label: string
  ): Promise<void> {
    const existing = this.engine.animator.cursors.get(peerId);
    const dist = existing ? Math.hypot(x - existing.x, y - existing.y) : 120;
    this.engine.animator.moveCursor(peerId, name, kind, color, x, y, label);
    this.engine.markLiveDirty();
    if (typeof requestAnimationFrame !== "undefined" && dist > 140) {
      await new Promise((r) => setTimeout(r, Math.min(40, Math.round(dist * 0.06))));
    }
  }

  private animateAndCommit(
    el: BoardElement,
    turnEpoch: number,
    durationMs: number,
    origin: string,
    actorPeerId?: string,
    svgPaths?: Point[][]
  ): Promise<void> {
    return new Promise((resolve) => {
      if (typeof requestAnimationFrame === "undefined") {
        this.engine.store.upsertElement(el, origin, "collaborator");
        resolve();
        return;
      }
      const hadReservation = this.reservedElements.has(el.id);
      let finished = false;
      let strokeRef: { cancelling: boolean; progress: number } | null = null;
      const safeResolve = (commit: boolean) => {
        if (finished) return;
        finished = true;
        clearTimeout(safetyTimer);
        if (commit && turnEpoch >= this.currentEpoch) {
          // If erased while animating, skip committing; otherwise commit latest reserved updates/moves.
          if (hadReservation && !this.reservedElements.has(el.id)) {
            resolve();
            return;
          }
          const latest = this.reservedElements.get(el.id) ?? el;
          const ok = this.engine.store.upsertElement(latest, origin, "collaborator");
          if (!ok) {
            const msg = `Canvas refused to write ${latest.type} "${latest.text ?? latest.id}"`;
            console.warn("[inkpair]", msg);
            this.hooks.onError?.(msg);
          }
        }
        resolve();
      };
      // Safety net if a background tab throttles rAF to 0 fps so drawChain NEVER stalls
      const safetyTimer = setTimeout(() => {
        safeResolve(!strokeRef?.cancelling);
      }, Math.max(2200, durationMs + 1600));

      strokeRef = this.engine.animator.addStroke(
        el,
        turnEpoch,
        durationMs,
        () => {
          safeResolve(!strokeRef?.cancelling);
        },
        actorPeerId,
        undefined,
        svgPaths
      );
      this.engine.markLiveDirty();
    });
  }

  private resolveTargetPoint(targetId?: string, x?: number, y?: number): { x: number; y: number } {
    if (targetId) {
      const el = this.lookupElement(targetId);
      if (el) return { x: el.x + el.w / 2, y: el.y + el.h / 2 };
    }
    return { x: x ?? 480, y: y ?? 300 };
  }
}
