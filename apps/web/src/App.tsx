import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Circle,
  Diamond,
  Eraser,
  Eye,
  EyeOff,
  FolderKanban,
  FolderPlus,
  Frame,
  GitFork,
  Hand,
  Highlighter,
  ImagePlus,
  Keyboard,
  LayoutGrid,
  Mic,
  Moon,
  MousePointer2,
  Network,
  PanelRight,
  PenLine,
  Redo2,
  Settings,
  Sparkles,
  Square,
  StickyNote,
  Sun,
  Type,
  Undo2,
  Users,
  Volume2,
  VolumeX,
  Wand2,
  X
} from "lucide-react";
import {
  ActionQueue,
  INKPAIR_AI_PEER_ID,
  PCM_CAPTURE_WORKLET_CODE,
  PcmPlaybackQueue,
  WhiteboardSfx,
  buildInkpairSystemContext,
  buildSourcesSummary,
  computeRmsLevel,
  diffSceneGraphs,
  extractSourceFromFile,
  float32ToPcm16kBase64,
  hasSceneDiffChanges,
  mapToolCallToAction,
  searchSources,
  type LiveBoardSession,
  type SourceItem
} from "@inkpair/ai-core";
import {
  BoardRegistry,
  BoardStore,
  CanvasEngine,
  HUMAN_ORIGIN,
  exportBoardAsAdr,
  exportBoardAsStudySheet,
  exportBoardPngBytes,
  exportBoardPrintHtml,
  exportElementsAsSvg,
  exportPortableBundle,
  exportToMarkdown,
  importPortableBundle,
  parseExcalidrawToElements,
  type BoardListEntry,
  type ToolId
} from "@inkpair/canvas-engine";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { BOARD_TEMPLATE_CATALOG, BUILTIN_MODE_PACKS, seedBoardTemplate } from "@inkpair/mode-packs";
import { createWebPlatformBridge } from "@inkpair/platform";
import {
  GeminiLiveSession,
  ModularPipelineSession,
  OpenAIRealtimeSession,
  planHybridStoryboard,
  runHybridStoryboard,
  type HybridProviderKind,
  type ModularPipelineConfig
} from "@inkpair/providers";
import type {
  BoardAction,
  BoardElement,
  BoardTheme,
  CaptionEntry,
  GridStyle,
  MemoryEntry,
  ModeId,
  ProposalGroupSummary,
  ProviderId,
  RenderStyle,
  SceneGraph
} from "@inkpair/schema";
import { BoardsModal } from "./components/BoardsModal";
import { BrandMark } from "./components/BrandMark";
import { CommandPalette, type CommandPaletteItem } from "./components/CommandPalette";
import { ConnectModal } from "./components/ConnectModal";
import { ContextMenu } from "./components/ContextMenu";
import { Dashboard } from "./components/Dashboard";
import { ElementCommentsPanel } from "./components/ElementCommentsPanel";
import { Minimap } from "./components/Minimap";
import { PointAskPill } from "./components/PointAskPill";
import type { LiveVoicePrefs, SearchProviderChoice } from "./components/ProviderSettingsView";
import { SelectionToolbar } from "./components/SelectionToolbar";
import { SettingsModal, type AiEtiquette } from "./components/SettingsModal";
import { ShareModal, type PeerPresenceInfo } from "./components/ShareModal";
import { ShortcutsModal } from "./components/ShortcutsModal";
import { TeammateDrawer, type AiTraceItem } from "./components/TeammateDrawer";
import { SILENT_UNLOCK_WAV, runZeroKeyInteractiveDemo } from "./demo-script";
import { droppedMermaidActions } from "./lib/mermaid-drop";
import { downloadTextFile } from "./lib/download";
import { WORKSPACE_LENSES, nextWorkspaceLens, type WorkspaceLens } from "./lib/workspace-lens";
import { loadBoardSources, saveBoardSources } from "./lib/sources-db";

const MERMAID_IMPORT = { actorPeerId: "mermaid-import", actorName: "Mermaid import" };

const DEFAULT_MODULAR_CFG: ModularPipelineConfig = {
  llmBaseUrl: "http://localhost:11434/v1",
  llmModel: "llama3.2",
  sttProvider: "browser",
  ttsProvider: "browser"
};

function hasRoomParam(): boolean {
  if (typeof window === "undefined") return false;
  return new URLSearchParams(window.location.search).has("room");
}

function getInitialBoardId(): string {
  if (typeof window === "undefined") return "main";
  const param = new URLSearchParams(window.location.search).get("room");
  return param ? param.replace(/[^a-zA-Z0-9_-]/g, "") : "main";
}

const PREFS_KEY = "inkpair.prefs.v1";
const PEER_COLORS = ["#6E2517", "#00696D", "#1F6E43", "#8A5300", "#4A4E69", "#9B2226"];
function getUrlRole(): "viewer" | "owner" {
  if (typeof window === "undefined") return "owner";
  return new URLSearchParams(window.location.search).get("role") === "viewer" ? "viewer" : "owner";
}
function hasForkParam(): boolean {
  if (typeof window === "undefined") return false;
  return new URLSearchParams(window.location.search).get("fork") === "1";
}
interface GlobalPrefs {
  theme: BoardTheme;
  gridStyle: GridStyle;
  defaultStyle: RenderStyle;
  etiquette: AiEtiquette;
  providerId: ProviderId;
  voiceReplyEnabled: boolean;
  geminiVoice: string;
  openaiVoice: string;
  thinkingLevel: "minimal" | "low" | "medium" | "high";
  searchProvider: SearchProviderChoice;
  displayName: string;
  responseStyle: "concise" | "balanced" | "deep";
  replyMode: "synced" | "live";
  markerSfxEnabled: boolean;
  workspaceLens: WorkspaceLens["id"];
  devMode: boolean;
}

function loadPrefs(): Partial<GlobalPrefs> {
  if (typeof localStorage === "undefined") return {};
  try {
    return JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}") as Partial<GlobalPrefs>;
  } catch {
    return {};
  }
}

function savePrefs(patch: Partial<GlobalPrefs>): void {
  if (typeof localStorage === "undefined") return;
  try {
    const next = { ...loadPrefs(), ...patch };
    localStorage.setItem(PREFS_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

export function App() {
  const mountRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const audioElRef = useRef<HTMLAudioElement>(null);
  const engineRef = useRef<CanvasEngine | null>(null);
  const storeRef = useRef<BoardStore | null>(null);
  const queueRef = useRef<ActionQueue | null>(null);
  const sourcesRef = useRef<SourceItem[]>([]);
  const liveSessionRef = useRef<LiveBoardSession | null>(null);
  const liveModalityRef = useRef<"audio" | "text" | null>(null);
  const liveProviderRef = useRef<ProviderId | null>(null);
  const liveHasMicRef = useRef(false);
  const handledCallIdsRef = useRef(new Set<string>());
  const lastCaptionIdRef = useRef<string | null>(null);
  const collabProviderRef = useRef<HocuspocusProvider | null>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const captionsScrollRef = useRef<HTMLDivElement>(null);
  const playbackRef = useRef<PcmPlaybackQueue | null>(null);
  const voiceReplyEnabledRef = useRef<boolean>(true);
  const localPeerColorRef = useRef(PEER_COLORS[Math.floor(Math.random() * PEER_COLORS.length)]!);
  const localPeerIdRef = useRef(`peer_${Math.random().toString(36).slice(2, 8)}`);
  const localNameRef = useRef<string>("You");
  const micCtxRef = useRef<AudioContext | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const micRafRef = useRef<number | null>(null);
  const micGenRef = useRef(0);
  const micNodesRef = useRef<AudioNode[]>([]);
  const stopMicStreamingRef = useRef<(() => Promise<void>) | null>(null);
  const sessionInFlightRef = useRef<Promise<LiveBoardSession | null> | null>(null);
  const editingCancelledRef = useRef(false);
  const etiquetteRef = useRef<AiEtiquette>("hands_free");
  const pttHeldRef = useRef(false);
  const visionEnabledRef = useRef(false);
  const sfxRef = useRef<WhiteboardSfx | null>(null);
  const workletUrlRef = useRef<string | null>(null);
  const lastSentSceneRef = useRef<SceneGraph | null>(null);
  const sceneDiffTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const humanVisionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const waitingPromptRef = useRef<string | null>(null);
  const aiBusyRef = useRef(false);
  const liveActiveRef = useRef(false);

  const platform = useMemo(() => createWebPlatformBridge("local"), []);
  const registry = useMemo(() => new BoardRegistry(), []);

  const initialPrefs = useMemo(() => loadPrefs(), []);
  const [view, setView] = useState<"dashboard" | "board">(() => (hasRoomParam() ? "board" : "dashboard"));
  const [activeBoardId, setActiveBoardId] = useState<string>(() => getInitialBoardId());
  const [boards, setBoards] = useState<BoardListEntry[]>(() => registry.list());
  const [title, setTitle] = useState("Untitled Board");
  const [theme, setTheme] = useState<BoardTheme>(initialPrefs.theme ?? "vellum");
  const [gridStyle, setGridStyle] = useState<GridStyle>(initialPrefs.gridStyle ?? "grid");
  const [defaultStyle, setDefaultStyle] = useState<RenderStyle>(initialPrefs.defaultStyle ?? "sketchy");
  const [modeId, setModeId] = useState<ModeId>("co-thinker");
  const [responseStyle, setResponseStyle] = useState<"concise" | "balanced" | "deep">(initialPrefs.responseStyle ?? "balanced");
  const [markerSfxEnabled, setMarkerSfxEnabled] = useState<boolean>(initialPrefs.markerSfxEnabled ?? true);
  const [etiquette, setEtiquette] = useState<AiEtiquette>(initialPrefs.etiquette ?? "hands_free");
  const [tool, setTool] = useState<ToolId>("select");
  const [zoom, setZoom] = useState(1);
  const [, setCameraTick] = useState(0);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [storeRev, setStoreRev] = useState(0);
  const [proposals, setProposals] = useState<ProposalGroupSummary[]>([]);
  const [memory, setMemory] = useState<MemoryEntry[]>([]);
  const [captions, setCaptions] = useState<CaptionEntry[]>([]);
  const [captionsExpanded, setCaptionsExpanded] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [boardsOpen, setBoardsOpen] = useState(false);
  const [connectOpen, setConnectOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [isViewer] = useState<boolean>(() => getUrlRole() === "viewer");
  const [localName, setLocalName] = useState<string>(initialPrefs.displayName ?? "You");
  const [peers, setPeers] = useState<PeerPresenceInfo[]>([]);
  const [captionLinks, setCaptionLinks] = useState<Record<string, string[]>>({});
  const [sources, setSources] = useState<SourceItem[]>([]);
  const [liveActive, setLiveActive] = useState(false);
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [voiceReplyEnabled, setVoiceReplyEnabled] = useState<boolean>(initialPrefs.voiceReplyEnabled ?? true);
  const [micLevel, setMicLevel] = useState(0);
  const [visionEnabled, setVisionEnabled] = useState(false);
  const [providerId, setProviderId] = useState<ProviderId>(initialPrefs.providerId ?? "gemini-live-1");
  const [voicePrefs, setVoicePrefs] = useState<LiveVoicePrefs>({
    geminiVoice: initialPrefs.geminiVoice ?? "Fola",
    openaiVoice: initialPrefs.openaiVoice ?? "marin",
    thinkingLevel: initialPrefs.thinkingLevel ?? "minimal",
    searchProvider: initialPrefs.searchProvider ?? "free"
  });
  const [modularCfg, setModularCfg] = useState<ModularPipelineConfig>(DEFAULT_MODULAR_CFG);
  const [waitingPrompt, setWaitingPrompt] = useState<string | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiStateLabel, setAiStateLabel] = useState("");
  const [lastAiError, setLastAiError] = useState<string | null>(null);
  const [trace, setTrace] = useState<AiTraceItem[]>([]);
  const [statusMsg, setStatusMsg] = useState("");
  const [commandOpen, setCommandOpen] = useState(false);
  const [showMinimap, setShowMinimap] = useState(true);
  const [commentsTargetId, setCommentsTargetId] = useState<string | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [collabConnected, setCollabConnected] = useState(false);
  const [workspaceLens, setWorkspaceLens] = useState<WorkspaceLens["id"]>(initialPrefs.workspaceLens ?? "all");
  const [devMode, setDevMode] = useState<boolean>(initialPrefs.devMode ?? false);
  const [replyMode, setReplyMode] = useState<"synced" | "live">(initialPrefs.replyMode ?? "synced");
  const [isForkMode, setIsForkMode] = useState<boolean>(() => hasForkParam());
  const [demoRunning, setDemoRunning] = useState(false);
  const [demoMuted, setDemoMuted] = useState(false);
  const [demoAudioBlocked, setDemoAudioBlocked] = useState(false);
  const demoCancelRef = useRef(false);
  const demoRunningRef = useRef(false);
  const demoMutedRef = useRef(false);
  const demoSpeakingRef = useRef(false);
  const demoAudioRef = useRef<HTMLAudioElement | null>(null);
  const demoStopFnRef = useRef<(() => void) | null>(null);
  const demoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const demoBoardIdRef = useRef<string | null>(null);
  const stopDemoPlaybackRef = useRef<(() => void) | null>(null);
  const [hybridRunning, setHybridRunning] = useState(false);
  const [hybridPhase, setHybridPhase] = useState<"idle" | "planning" | "synthesizing" | "playing">("idle");
  const [hybridBeatInfo, setHybridBeatInfo] = useState<{ index: number; total: number } | null>(null);
  const [hybridVoiceLabel, setHybridVoiceLabel] = useState<"neural" | "browser" | "silent" | null>(null);
  const [hybridMuted, setHybridMuted] = useState(false);
  const [hybridAudioBlocked, setHybridAudioBlocked] = useState(false);
  const hybridCancelRef = useRef(false);
  const hybridRunningRef = useRef(false);
  const hybridMutedRef = useRef(false);
  const hybridSpeakingRef = useRef(false);
  const hybridAudioRef = useRef<HTMLAudioElement | null>(null);
  const hybridStopFnRef = useRef<(() => void) | null>(null);
  const hybridAbortCtrlRef = useRef<AbortController | null>(null);
  const hybridBoardIdRef = useRef<string | null>(null);
  const stopHybridPlaybackRef = useRef<(() => void) | null>(null);
  const [fileDragging, setFileDragging] = useState(false);
  const [droppedBanner, setDroppedBanner] = useState<{ names: string[]; count: number } | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{ hitId: string | null; screenX: number; screenY: number } | null>(null);
  const [editing, setEditing] = useState<{
    id: string;
    value: string;
    x: number;
    y: number;
    w: number;
    h: number;
  } | null>(null);

  useEffect(() => {
    savePrefs({ workspaceLens, devMode, replyMode });
  }, [workspaceLens, devMode, replyMode]);

  const pushCaption = useCallback(
    (transcriptId: string, source: "user" | "model" | "external_agent", text: string, isFinal: boolean) => {
      if (!text.trim()) return;
      if (source === "model" || source === "external_agent") {
        lastCaptionIdRef.current = transcriptId;
        queueRef.current?.notifyCaptionText(text);
      }
      setCaptions((prev) => {
        const idx = prev.findIndex((c) => c.transcriptId === transcriptId);
        if (idx >= 0) {
          const copy = [...prev];
          const existing = copy[idx]!;
          // Guard against a short trailing fragment ever shrinking an already accumulated caption
          const mergedText =
            existing.text && text.length < existing.text.length && !existing.text.includes(text)
              ? `${existing.text} ${text}`.trim()
              : existing.text && existing.text.startsWith(text)
                ? existing.text
                : text;
          copy[idx] = { transcriptId, source, text: mergedText, isFinal, updatedAt: Date.now() };
          return copy;
        }
        return [...prev.slice(-199), { transcriptId, source, text, isFinal, updatedAt: Date.now() }];
      });
    },
    []
  );

  const syncFromStore = useCallback(
    (store: BoardStore) => {
      const meta = store.getMeta();
      setTitle(meta.title);
      setTheme(meta.theme);
      setGridStyle(meta.gridStyle);
      setDefaultStyle(meta.defaultStyle);
      setModeId(meta.modeId);
      setCanUndo(store.canUndo());
      setCanRedo(store.canRedo());
      setProposals(store.getProposalGroups());
      setMemory(store.getMemory());
      setStoreRev((n) => n + 1);
    },
    []
  );

  const switchBoard = useCallback((id: string) => {
    setActiveBoardId(id);
    setView("board");
    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      url.searchParams.set("room", id);
      window.history.replaceState({}, "", url.toString());
    }
    setSelectedIds([]);
    setTrace([]);
    setCaptions([]);
    setCaptionLinks({});
    lastCaptionIdRef.current = null;
    setLastAiError(null);
    setAiStateLabel("");
    handledCallIdsRef.current.clear();
    stopHybridPlaybackRef.current?.();
    void liveSessionRef.current?.disconnect("complete");
    liveSessionRef.current = null;
    liveModalityRef.current = null;
    liveProviderRef.current = null;
    liveHasMicRef.current = false;
    setLiveActive(false);
  }, []);

  const goHomeDashboard = useCallback(() => {
    setView("dashboard");
    setBoards(registry.list());
    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      url.searchParams.delete("room");
      window.history.replaceState({}, "", url.toString());
    }
  }, [registry]);

  // Load per-board reference sources from IndexedDB
  useEffect(() => {
    let active = true;
    void loadBoardSources(activeBoardId).then((loaded) => {
      if (!active) return;
      sourcesRef.current = loaded;
      setSources(loaded);
    });
    return () => {
      active = false;
    };
  }, [activeBoardId]);

  // Mount CanvasEngine + BoardStore + ActionQueue + optional Hocuspocus live sync
  useEffect(() => {
    if (view !== "board") return;
    registry.ensure({
      id: activeBoardId,
      title: "Untitled Board",
      modeId: "co-thinker",
      updatedAt: Date.now(),
      template: "blank"
    });
    setBoards(registry.list());

    const store = new BoardStore(activeBoardId);
    storeRef.current = store;
    let mounted = true;
    let collabProvider: HocuspocusProvider | null = null;

    const engine = new CanvasEngine(store, {
      onZoomChange: (z) => setZoom(z),
      onCameraChange: () => setCameraTick((n) => n + 1),
      onToolChange: (t) => setTool(t),
      onSelectionChange: (ids) => setSelectedIds(ids),
      onContextMenu: (p) => setCtxMenu({ hitId: p.hitId, screenX: p.screenX, screenY: p.screenY }),
      onDoubleClickPortal: (targetBoardId) => switchBoard(targetBoardId),
      onCreatePortalBoard: (portalTitle) => {
        const created = registry.create({
          title: portalTitle,
          modeId,
          template: "blank",
          parentBoardId: activeBoardId
        });
        setBoards(registry.list());
        return created.id;
      },
      onRequestTextEdit: (id, rect) => {
        const el = store.getElement(id);
        if (!el) return;
        setEditing({
          id,
          value: el.text ?? "",
          x: rect.x,
          y: rect.y,
          w: Math.max(160, rect.w),
          h: Math.max(56, rect.h)
        });
      },
      onHumanStrokeCommit: () => {
        if (liveSessionRef.current?.isConnected()) {
          liveSessionRef.current.sendContextEvent({
            kind: "deictic",
            context: engine.getDeicticContext()
          });
          if (visionEnabledRef.current) {
            if (humanVisionTimerRef.current) clearTimeout(humanVisionTimerRef.current);
            humanVisionTimerRef.current = setTimeout(() => {
              if (!liveSessionRef.current?.isConnected() || !visionEnabledRef.current) return;
              const snap = engine.captureSnapshot(48 * 1024);
              if (snap) {
                liveSessionRef.current.sendVisionFrame(snap.base64, {
                  worldBounds: snap.worldBounds,
                  reason: "user_pause"
                });
              }
            }, 1100);
          }
        }
        if (waitingPromptRef.current) {
          setStatusMsg("Saw your sketch — click Done when ready or keep drawing");
        }
      },
      onPenTelemetry: (speedPxPerSec, penDown) => {
        sfxRef.current?.setMarkerVelocity(speedPxPerSec, penDown);
      },
      onOverlayTick: () => {
        let cur = engine.animator.cursors.get(INKPAIR_AI_PEER_ID);
        const demoSpeaking = demoSpeakingRef.current && !demoMutedRef.current;
        const hybridSpeaking = hybridSpeakingRef.current && !hybridMutedRef.current;
        const storySpeaking = demoSpeaking || hybridSpeaking;
        if (!cur && (aiBusyRef.current || storySpeaking)) {
          const vb = engine.getViewportWorldRect();
          engine.animator.moveCursor(INKPAIR_AI_PEER_ID, "Inkpair AI", "ai", "#00696D", vb.x + vb.w * 0.62, vb.y + vb.h * 0.44, storySpeaking ? "Speaking" : "Thinking…");
          engine.animator.setCursorActivity(INKPAIR_AI_PEER_ID, storySpeaking ? "speaking" : "thinking", storySpeaking ? "Speaking" : "Thinking…", storySpeaking ? 0.45 : 0);
          cur = engine.animator.cursors.get(INKPAIR_AI_PEER_ID);
        }
        if (!cur) return;
        const modularSpeaking =
          liveSessionRef.current instanceof ModularPipelineSession && liveSessionRef.current.isSpeaking();
        const nativePlaying = Boolean(playbackRef.current?.isPlaying());
        if (cur.penDown || engine.animator.strokes.length > 0) {
          engine.animator.setCursorActivity(INKPAIR_AI_PEER_ID, "drawing", undefined, 0);
        } else if (nativePlaying || modularSpeaking || storySpeaking) {
          const level = nativePlaying ? playbackRef.current!.getOutputLevel() : storySpeaking ? 0.45 : 0.42;
          engine.animator.setCursorActivity(INKPAIR_AI_PEER_ID, "speaking", "Speaking", level);
        } else if (aiBusyRef.current) {
          engine.animator.setCursorActivity(INKPAIR_AI_PEER_ID, "thinking", "Thinking…", 0);
        } else if (liveActiveRef.current) {
          engine.animator.setCursorActivity(INKPAIR_AI_PEER_ID, "listening", "Listening", 0);
        } else if (cur.activity && cur.activity !== "idle") {
          engine.animator.setCursorActivity(INKPAIR_AI_PEER_ID, "idle", undefined, 0);
        }
      },
      onPenInterrupt: () => {
        if (demoRunningRef.current) {
          stopDemoPlaybackRef.current?.();
          setStatusMsg("Stopped demo so you can sketch");
          return;
        }
        if (hybridRunningRef.current) {
          stopHybridPlaybackRef.current?.();
          setStatusMsg("Stopped synced walkthrough so you can sketch");
          return;
        }
        if (queueRef.current && queueRef.current.getPendingCount() > 0) {
          queueRef.current.interrupt();
          setStatusMsg("Paused AI drawing so you can sketch");
        }
      },
      onLaserCircle: (ids) => {
        if (ids.length > 0) {
          setStatusMsg(`Highlighted ${ids.length} element(s) for AI context`);
          if (liveSessionRef.current) {
            liveSessionRef.current.sendContextEvent({
              kind: "deictic",
              context: engine.getDeicticContext()
            });
          }
        }
      },
      onViewportSettle: () => {
        if (liveSessionRef.current && visionEnabledRef.current) {
          const snap = engine.captureSnapshot(48 * 1024);
          if (snap) {
            liveSessionRef.current.sendVisionFrame(snap.base64, {
              worldBounds: snap.worldBounds,
              reason: "pan_settle"
            });
          }
        }
      },
      onLocalCursorMove: (worldX, worldY) => {
        const aw = collabProviderRef.current?.awareness;
        if (!aw) return;
        aw.setLocalStateField("user", {
          peerId: localPeerIdRef.current,
          name: localNameRef.current || "You",
          color: localPeerColorRef.current,
          cursor: { x: Math.round(worldX), y: Math.round(worldY) }
        });
      }
    });

    const queue = new ActionQueue(engine, {
      onCaption: (text, source) => pushCaption(`cap_${Date.now()}`, source, text, true),
      isSpeaking: () => engine.animator.cursors.get(INKPAIR_AI_PEER_ID)?.activity === "speaking",
      onWaitingForUser: (prompt) => {
        sfxRef.current?.playTurnChime();
        setWaitingPrompt(prompt);
        setDrawerOpen(true);
      },
      onCheckpoint: (t) => {
        setStatusMsg(`Checkpoint saved: ${t}`);
      },
      onError: (msg) => {
        console.error("[inkpair] ActionQueue error:", msg);
        setStatusMsg(`Board draw error: ${msg}`);
        setTrace((prev) => [
          ...prev.slice(-24),
          { id: `tr_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`, label: `⚠ ${msg}`, timestamp: Date.now() }
        ]);
      },
      onDrained: () => {
        // A file has no live session to clear its cursor after the last stroke.
        if (engine.animator.cursors.has(MERMAID_IMPORT.actorPeerId)) {
          engine.animator.removeCursor(MERMAID_IMPORT.actorPeerId);
          engine.markLiveDirty();
        }
      },
      onActionExecuted: (entry) => {
        setTrace((prev) => [
          ...prev.slice(-24),
          { id: `tr_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`, label: entry.label, elementId: entry.elementId, timestamp: Date.now() }
        ]);
        const capId = lastCaptionIdRef.current;
        if (entry.elementId && capId) {
          setCaptionLinks((prev) => {
            const existing = prev[capId] ?? [];
            if (existing.includes(entry.elementId!)) return prev;
            return { ...prev, [capId]: [...existing, entry.elementId!] };
          });
        }
      }
    });

    engineRef.current = engine;
    queueRef.current = queue;

    const unsub = store.subscribe(() => syncFromStore(store));
    if (mountRef.current) engine.mount(mountRef.current);

    void store.whenSynced().then(() => {
      if (!mounted) return;
      const meta = registry.get(activeBoardId);
      if (store.getElements().length === 0) {
        if (meta?.template && meta.template !== "blank") {
          seedBoardTemplate(store, meta.template);
        } else {
          const prefs = loadPrefs();
          store.updateMeta({
            theme: prefs.theme ?? theme,
            gridStyle: prefs.gridStyle ?? gridStyle,
            defaultStyle: prefs.defaultStyle ?? defaultStyle
          });
        }
      }
      syncFromStore(store);
      engine.fitElements(undefined, 90);

      // Connect real Hocuspocus Yjs multiplayer sync over single-port `/collab` + live collaborator cursors
      if (typeof window !== "undefined") {
        const wsProto = window.location.protocol === "https:" ? "wss" : "ws";
        const wsUrl = `${wsProto}://${window.location.host}/collab`;
        const roomToken = new URLSearchParams(window.location.search).get("token") ?? undefined;
        collabProvider = new HocuspocusProvider({
          url: wsUrl,
          name: activeBoardId,
          document: store.doc,
          token: roomToken,
          onConnect: () => setCollabConnected(true),
          onDisconnect: () => {
            setCollabConnected(false);
            setPeers([]);
          }
        });
        collabProviderRef.current = collabProvider;
        if (isViewer) store.setRole("viewer");

        const aw = collabProvider.awareness;
        if (aw) {
          aw.setLocalStateField("user", {
            peerId: localPeerIdRef.current,
            name: localNameRef.current || "You",
            color: localPeerColorRef.current,
            cursor: null
          });
          aw.on("change", () => {
            const nextPeers: PeerPresenceInfo[] = [];
            const activeRemoteIds = new Set<string>();
            aw.getStates().forEach((state, clientId) => {
              if (clientId === aw.clientID) return;
              const u = (state as { user?: { peerId?: string; name?: string; color?: string; cursor?: { x: number; y: number } | null } }).user;
              if (!u?.peerId) return;
              nextPeers.push({ peerId: u.peerId, name: u.name ?? "Teammate", color: u.color ?? "#6E2517" });
              activeRemoteIds.add(u.peerId);
              if (u.cursor) {
                engine.animator.moveCursor(u.peerId, u.name ?? "Teammate", "human", u.color ?? "#6E2517", u.cursor.x, u.cursor.y);
              }
            });
            for (const c of Array.from(engine.animator.cursors.values())) {
              if (c.kind === "human" && !activeRemoteIds.has(c.peerId)) {
                engine.animator.removeCursor(c.peerId);
              }
            }
            setPeers(nextPeers);
          });
        }
      }
    });

    return () => {
      mounted = false;
      unsub();
      collabProvider?.destroy();
      collabProviderRef.current = null;
      if (demoBoardIdRef.current === activeBoardId) {
        stopDemoPlaybackRef.current?.();
      }
      if (hybridBoardIdRef.current === activeBoardId) {
        stopHybridPlaybackRef.current?.();
      }
      if (sceneDiffTimerRef.current) clearTimeout(sceneDiffTimerRef.current);
      if (humanVisionTimerRef.current) clearTimeout(humanVisionTimerRef.current);
      setCollabConnected(false);
      setPeers([]);
      queueRef.current = null;
      engine.unmount();
      void sfxRef.current?.close();
      sfxRef.current = null;
      void stopMicStreamingRef.current?.();
      void playbackRef.current?.close();
      playbackRef.current = null;
      void liveSessionRef.current?.disconnect("complete");
      liveSessionRef.current = null;
      liveModalityRef.current = null;
      liveProviderRef.current = null;
      setLiveActive(false);
      store.destroy();
    };
  }, [view, activeBoardId, pushCaption, registry, switchBoard, syncFromStore]);

  // Live SSE listener so external MCP agents (Claude Code, Claude Web, Gemini Web, ChatGPT Web, Agent SDK)
  // animate directly onto the canvas in real time!
  useEffect(() => {
    if (typeof EventSource === "undefined") return;
    const es = new EventSource(`/api/rooms/${encodeURIComponent(activeBoardId)}/events`);
    es.addEventListener("connected", () => setSseConnected(true));
    es.addEventListener("action", (msg) => {
      try {
        const ev = JSON.parse((msg as MessageEvent).data) as {
          actorName: string;
          actorPeerId: string;
          action: BoardAction;
        };
        queueRef.current?.enqueue(ev.action, {
          actorPeerId: ev.actorPeerId,
          actorName: ev.actorName,
          actorKind: "external_agent",
          skipIfExists: true
        });
        setStatusMsg(`${ev.actorName} updated board (${ev.action.type})`);
      } catch {
        // ignore malformed event
      }
    });
    es.onerror = () => setSseConnected(false);
    return () => {
      es.close();
      setSseConnected(false);
    };
  }, [activeBoardId]);

  useEffect(() => {
    visionEnabledRef.current = visionEnabled;
  }, [visionEnabled]);

  useEffect(() => {
    waitingPromptRef.current = waitingPrompt;
  }, [waitingPrompt]);

  useEffect(() => {
    aiBusyRef.current = aiBusy;
  }, [aiBusy]);

  useEffect(() => {
    liveActiveRef.current = liveActive;
  }, [liveActive]);

  useEffect(() => {
    if (!sfxRef.current) sfxRef.current = new WhiteboardSfx();
    sfxRef.current.setEnabled(markerSfxEnabled);
  }, [markerSfxEnabled]);

  // Continuously push compact debounced SceneGraph diffs to active live sessions when the human edits the board
  useEffect(() => {
    if (!liveSessionRef.current?.isConnected() || !storeRef.current) return;
    if ((queueRef.current?.getPendingCount() ?? 0) > 0) return;
    if (sceneDiffTimerRef.current) clearTimeout(sceneDiffTimerRef.current);
    sceneDiffTimerRef.current = setTimeout(() => {
      const store = storeRef.current;
      const session = liveSessionRef.current;
      if (!store || !session?.isConnected()) return;
      const nextScene = store.toSceneGraph();
      const diff = diffSceneGraphs(lastSentSceneRef.current, nextScene);
      if (hasSceneDiffChanges(diff)) {
        lastSentSceneRef.current = nextScene;
        session.sendContextEvent({ kind: "scene_diff", diff, proactive: true });
      }
    }, 1250);
  }, [storeRev]);

  useEffect(() => {
    voiceReplyEnabledRef.current = voiceReplyEnabled;
    if (!voiceReplyEnabled) playbackRef.current?.flush();
  }, [voiceReplyEnabled]);

  // Auto-scroll bottom captions card ONLY when user is near the bottom (never fights manual scroll!)
  useEffect(() => {
    const el = captionsScrollRef.current;
    if (!el) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 90) {
      el.scrollTop = el.scrollHeight;
    }
  }, [captions, drawerOpen, captionsExpanded]);

  useEffect(() => {
    etiquetteRef.current = etiquette;
    if (liveSessionRef.current) {
      liveSessionRef.current.setMicMuted((etiquette === "ptt" || etiquette === "ask_only") && !pttHeldRef.current);
    }
  }, [etiquette]);

  const selectWorkspaceLens = useCallback(
    ({ id, defaultMode }: WorkspaceLens) => {
      setWorkspaceLens(id);
      if (defaultMode) {
        setModeId(defaultMode);
        engineRef.current?.store.updateMeta({ modeId: defaultMode });
        registry.update(activeBoardId, { modeId: defaultMode });
      }
    },
    [activeBoardId, registry]
  );

  // Board keyboard shortcuts
  useEffect(() => {
    if (view !== "board") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCommandOpen((v) => !v);
        return;
      }
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || (e.target as HTMLElement | null)?.isContentEditable) return;
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "m") {
        if (e.defaultPrevented || e.isComposing || tag === "SELECT" || document.querySelector("dialog[open]")) return;
        e.preventDefault();
        if (e.repeat) return;
        const next = nextWorkspaceLens(workspaceLens);
        selectWorkspaceLens(next);
        setStatusMsg(`Workspace lens set to ${next.label}`);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "l") {
        e.preventDefault();
        const moved = engineRef.current?.tidyBoard("LR") ?? 0;
        setStatusMsg(moved > 0 ? `Auto-tidied ${moved} element(s)` : "Nothing unlocked to tidy");
        return;
      }
      if (e.key === "?") {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
      }
      if (e.code === "Space" && (etiquetteRef.current === "ptt" || etiquetteRef.current === "ask_only") && liveSessionRef.current && !pttHeldRef.current) {
        pttHeldRef.current = true;
        liveSessionRef.current.setMicMuted(false);
        setStatusMsg("Push-to-Talk active — listening");
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space" && (etiquetteRef.current === "ptt" || etiquetteRef.current === "ask_only") && pttHeldRef.current) {
        pttHeldRef.current = false;
        liveSessionRef.current?.setMicMuted(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [view, workspaceLens, selectWorkspaceLens]);

  useEffect(() => {
    localNameRef.current = localName;
    savePrefs({ displayName: localName });
    collabProviderRef.current?.awareness?.setLocalStateField("user", {
      peerId: localPeerIdRef.current,
      name: localName || "You",
      color: localPeerColorRef.current,
      cursor: null
    });
  }, [localName]);

  // Persist global prefs & apply root theme attribute
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    savePrefs({
      theme,
      gridStyle,
      defaultStyle,
      etiquette,
      providerId,
      voiceReplyEnabled,
      geminiVoice: voicePrefs.geminiVoice,
      openaiVoice: voicePrefs.openaiVoice,
      thinkingLevel: voicePrefs.thinkingLevel,
      searchProvider: voicePrefs.searchProvider,
      responseStyle,
      markerSfxEnabled
    });
    engineRef.current?.forceRedraw();
  }, [theme, gridStyle, defaultStyle, etiquette, providerId, voiceReplyEnabled, voicePrefs, responseStyle, markerSfxEnabled]);

  // Load saved modular pipeline config
  useEffect(() => {
    void (async () => {
      const saved = await platform.secrets.get("modular_cfg");
      if (saved) {
        try {
          setModularCfg(JSON.parse(saved) as ModularPipelineConfig);
        } catch {
          // ignore
        }
      }
    })();
  }, [platform]);

  // Roving tabindex fallback ONLY when native focusgroup is unsupported
  useEffect(() => {
    const bar = toolbarRef.current;
    if (!bar || "focusGroup" in HTMLElement.prototype) return;
    const items = Array.from(bar.querySelectorAll<HTMLButtonElement>("button"));
    items.forEach((b, i) => {
      b.tabIndex = i === 0 ? 0 : -1;
    });
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as HTMLButtonElement;
      if (items.includes(target)) {
        items.forEach((b) => {
          b.tabIndex = b === target ? 0 : -1;
        });
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      const idx = items.indexOf(document.activeElement as HTMLButtonElement);
      if (idx < 0) return;
      const rtl = getComputedStyle(bar).direction === "rtl";
      const step =
        e.key === "ArrowRight" ? (rtl ? -1 : 1) : e.key === "ArrowLeft" ? (rtl ? 1 : -1) : 0;
      if (step !== 0) {
        e.preventDefault();
        items[(idx + step + items.length) % items.length]?.focus();
      }
    };
    bar.addEventListener("focusin", onFocusIn);
    bar.addEventListener("keydown", onKeyDown);
    return () => {
      bar.removeEventListener("focusin", onFocusIn);
      bar.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  const stopMicStreaming = useCallback(async () => {
    micGenRef.current += 1;
    if (micRafRef.current !== null) {
      cancelAnimationFrame(micRafRef.current);
      micRafRef.current = null;
    }
    setMicLevel(0);
    for (const node of micNodesRef.current) {
      try {
        node.disconnect();
      } catch {
        // ignore already-disconnected node
      }
    }
    micNodesRef.current = [];
    micStreamRef.current?.getTracks().forEach((t) => t.stop());
    micStreamRef.current = null;
    if (workletUrlRef.current) {
      URL.revokeObjectURL(workletUrlRef.current);
      workletUrlRef.current = null;
    }
    const ctx = micCtxRef.current;
    micCtxRef.current = null;
    await ctx?.close();
  }, []);

  useEffect(() => {
    stopMicStreamingRef.current = stopMicStreaming;
  }, [stopMicStreaming]);

  const startMicPcmStreaming = useCallback(async (session: LiveBoardSession) => {
    const gen = ++micGenRef.current;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      });
      if (micGenRef.current !== gen || !session.isConnected()) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      micStreamRef.current = stream;
      const ctx = new AudioContext();
      micCtxRef.current = ctx;
      if (ctx.state === "suspended") void ctx.resume();
      const src = ctx.createMediaStreamSource(stream);
      let lastMeterUpdate = 0;

      const handlePcmFrame = (data: Float32Array) => {
        if (micGenRef.current !== gen || !session.isConnected()) return;
        const now = performance.now();
        const muted = (etiquetteRef.current === "ptt" || etiquetteRef.current === "ask_only") && !pttHeldRef.current;
        if (now - lastMeterUpdate > 65) {
          lastMeterUpdate = now;
          setMicLevel(muted ? 0 : computeRmsLevel(data));
        }
        if (muted) return;
        session.sendAudioChunk(float32ToPcm16kBase64(data, ctx.sampleRate));
      };

      // Prefer off-main-thread AudioWorklet (~30ms frames) so canvas stays silky at 60fps
      if (typeof AudioWorkletNode !== "undefined" && ctx.audioWorklet) {
        try {
          const blob = new Blob([PCM_CAPTURE_WORKLET_CODE], { type: "application/javascript" });
          const url = URL.createObjectURL(blob);
          workletUrlRef.current = url;
          await ctx.audioWorklet.addModule(url);
          if (micGenRef.current !== gen || !session.isConnected()) {
            stream.getTracks().forEach((t) => t.stop());
            if (workletUrlRef.current === url) {
              URL.revokeObjectURL(url);
              workletUrlRef.current = null;
            }
            if (micCtxRef.current === ctx) micCtxRef.current = null;
            void ctx.close();
            return;
          }
          const worklet = new AudioWorkletNode(ctx, "inkpair-pcm-capture");
          const silentGain = ctx.createGain();
          silentGain.gain.value = 0;
          worklet.port.onmessage = (ev: MessageEvent<Float32Array>) => handlePcmFrame(ev.data);
          src.connect(worklet);
          worklet.connect(silentGain);
          silentGain.connect(ctx.destination);
          micNodesRef.current = [src, worklet, silentGain];
          return;
        } catch {
          if (micGenRef.current !== gen || !session.isConnected()) {
            stream.getTracks().forEach((t) => t.stop());
            if (micCtxRef.current === ctx) micCtxRef.current = null;
            void ctx.close();
            return;
          }
          // Fallback cleanly to ScriptProcessor below
        }
      }

      const proc = ctx.createScriptProcessor(4096, 1, 1);
      const silentGain = ctx.createGain();
      silentGain.gain.value = 0;
      proc.onaudioprocess = (ev) => handlePcmFrame(ev.inputBuffer.getChannelData(0));
      src.connect(proc);
      proc.connect(silentGain);
      silentGain.connect(ctx.destination);
      micNodesRef.current = [src, proc, silentGain];
    } catch {
      if (micGenRef.current === gen) {
        setStatusMsg("Microphone permission unavailable — you can still type messages in the Teammate drawer");
      }
    }
  }, []);

  const buildBoardContextParts = useCallback(() => {
    const store = storeRef.current;
    const engine = engineRef.current;
    const sg = store?.toSceneGraph();
    const allEls = store?.getElements() ?? [];
    const elById = new Map(allEls.map((e) => [e.id, e]));
    const freehand = allEls.filter((e) => e.type === "freehand");
    const mem = store?.getMemory() ?? [];
    const deictic = engine?.getDeicticContext();
    const sceneSummary = sg
      ? allEls.length === 0
        ? "Canvas is currently empty (blank board)."
        : [
            `Structured Nodes (${sg.nodes.filter((n) => n.type !== "freehand").length}):`,
            ...sg.nodes
              .filter((n) => n.type !== "freehand")
              .slice(0, 60)
              .map((n) => {
                const full = elById.get(n.id);
                const colorNote = full?.strokeColor ? ` color=${full.strokeColor}` : "";
                const frameNote = n.parentFrameId ? ` frame=${n.parentFrameId}` : "";
                const propNote = n.proposalGroupId ? ` proposal=${n.proposalGroupId}` : "";
                return `  - id="${n.id}" type=${n.type} author=${n.author} layer=${n.layer} locked=${n.locked} bbox=[${n.bbox.join(",")}]${colorNote}${frameNote}${propNote} text="${(n.text ?? "").replace(/\n/g, " / ")}"`;
              }),
            freehand.length > 0
              ? `Freehand Sketches: ${freehand.length} hand-drawn stroke(s) spanning [${Math.round(Math.min(...freehand.map((f) => f.x)))},${Math.round(Math.min(...freehand.map((f) => f.y)))},${Math.round(Math.max(...freehand.map((f) => f.x + f.w)))},${Math.round(Math.max(...freehand.map((f) => f.y + f.h)))}]`
              : "",
            sg.edges.length > 0
              ? `Edges (${sg.edges.length}): ` +
                sg.edges
                  .slice(0, 40)
                  .map((e) => `${e.id}:${e.fromId}->${e.toId}${e.label ? `(${e.label})` : ""}`)
                  .join(", ")
              : ""
          ]
            .filter(Boolean)
            .join("\n")
      : undefined;
    const memorySummary =
      mem.length > 0 ? mem.map((m) => `- [${m.kind}] ${m.text}`).join("\n") : undefined;
    const deicticSummary = deictic
      ? `selected=${JSON.stringify(deictic.selectedIds)} hover=${deictic.pointerHoverId ?? "none"} circled=${JSON.stringify(deictic.laserCircledIds)} recentHumanStroke=${JSON.stringify(deictic.recentHumanStrokeBBox ?? null)}`
      : undefined;
    return {
      sceneSummary,
      memorySummary,
      deicticSummary,
      sourcesSummary: buildSourcesSummary(sourcesRef.current)
    };
  }, []);

  const buildSelfAwarePrompt = useCallback(
    (voiceActive: boolean) => {
      const { sceneSummary, memorySummary, deicticSummary, sourcesSummary } = buildBoardContextParts();

      return buildInkpairSystemContext(BUILTIN_MODE_PACKS[modeId].systemPrompt, {
        platform: platform.kind,
        roomId: activeBoardId,
        boardTitle: title,
        modeId,
        providerId,
        voiceActive,
        visionEnabled,
        fullDuplex: providerId === "gemini-live-duplex-1",
        responseStyle,
        webSearchMode: voicePrefs.searchProvider === "free" ? "free built-in DuckDuckGo" : `${voicePrefs.searchProvider} API`,
        sourcesSummary,
        sceneSummary,
        memorySummary,
        deicticSummary
      });
    },
    [activeBoardId, buildBoardContextParts, modeId, platform.kind, providerId, responseStyle, title, visionEnabled, voicePrefs.searchProvider]
  );

  // Keep live session instructions fresh whenever mode, pace, vision, or attached sources change mid-call
  useEffect(() => {
    if (!liveSessionRef.current?.isConnected()) return;
    liveSessionRef.current.updateSystemInstruction?.(buildSelfAwarePrompt(liveHasMicRef.current));
  }, [modeId, responseStyle, visionEnabled, sources, buildSelfAwarePrompt]);

  const ensurePlaybackQueue = useCallback(() => {
    if (!playbackRef.current) {
      playbackRef.current = new PcmPlaybackQueue((state, err) => {
        setAudioBlocked(state === "suspended");
        if (err) {
          setStatusMsg(`Audio playback issue: ${err}`);
        }
      });
    }
    return playbackRef.current;
  }, []);

  // Unlock WebAudio on the user's very first pointer/key gesture so browser autoplay never silences AI voice
  useEffect(() => {
    const unlockOnce = () => {
      ensurePlaybackQueue().unlock();
    };
    window.addEventListener("pointerdown", unlockOnce, { passive: true, once: true });
    window.addEventListener("keydown", unlockOnce, { passive: true, once: true });
    return () => {
      window.removeEventListener("pointerdown", unlockOnce);
      window.removeEventListener("keydown", unlockOnce);
    };
  }, [ensurePlaybackQueue]);

  const attachSessionListeners = useCallback(
    (session: LiveBoardSession, requireMic: boolean) => {
      const playback = ensurePlaybackQueue();
      session.on((ev) => {
        if (ev.type === "connected") {
          lastSentSceneRef.current = storeRef.current?.toSceneGraph() ?? null;
          setLiveActive(requireMic);
          setLastAiError(null);
          setAiStateLabel(
            requireMic
              ? session.capabilities.fullDuplex
                ? `${providerId} · Full-Duplex`
                : "Listening"
              : voiceReplyEnabledRef.current
                ? "Ready (Text + Voice)"
                : "Ready (Text)"
          );
          setStatusMsg(requireMic ? `Voice ready (${providerId})` : "Ready");
        } else if (ev.type === "audio_chunk") {
          // Speak aloud on BOTH voice calls AND typed turns whenever voice replies are enabled!
          if (voiceReplyEnabledRef.current || requireMic) {
            playback.enqueuePcm24k(ev.pcm24kBase64);
            setAiStateLabel("Speaking…");
          }
        } else if (ev.type === "status") {
          if (ev.status === "idle") {
            setAiBusy(false);
            setAiStateLabel(requireMic ? "Listening" : "Ready");
          } else if (ev.status === "in_progress") {
            setAiBusy(true);
            setAiStateLabel(requireMic ? "Explaining & drawing…" : "Writing & drawing…");
          }
        } else if (ev.type === "interrupted") {
          if (session.capabilities.interruptFlushMode === "hard_flush") {
            playbackRef.current?.flush();
            if (engineRef.current) {
      engineRef.current.suppressAutoFrame = false;
    }
    queueRef.current?.interrupt();
          }
          setAiBusy(false);
          setAiStateLabel("Interrupted · Ready");
        } else if (ev.type === "transcript") {
          pushCaption(ev.entry.transcriptId, ev.entry.source, ev.entry.text, ev.entry.isFinal);
        } else if (ev.type === "function_call") {
          // Deduplicate repeated call IDs so live retries never draw duplicate boxes
          if (ev.callId && handledCallIdsRef.current.has(ev.callId)) return;
          if (ev.callId) handledCallIdsRef.current.add(ev.callId);

          if (ev.name === "__raw_action__") {
            queueRef.current?.enqueue(ev.args as unknown as BoardAction);
          } else if (ev.name === "board_get_scene") {
            setTrace((prev) => [
              ...prev.slice(-24),
              { id: `tr_${Date.now()}`, label: "Inspected board scene", timestamp: Date.now() }
            ]);
            void session.sendToolResult(ev.callId, ev.name, engineRef.current?.store.toSceneGraph());
          } else if (ev.name === "source_search") {
            const q = String(ev.args.query ?? "");
            const hits = searchSources(sourcesRef.current, q, 6);
            setTrace((prev) => [
              ...prev.slice(-24),
              { id: `tr_${Date.now()}`, label: `Searched sources: "${q}" (${hits.length})`, timestamp: Date.now() }
            ]);
            void session.sendToolResult(ev.callId, ev.name, { query: q, matches: hits });
          } else if (ev.name === "web_search") {
            const q = String(ev.args.query ?? "");
            void (async () => {
              try {
                const chosen = voicePrefs.searchProvider;
                const keyName =
                  chosen === "tavily"
                    ? "tavily_api_key"
                    : chosen === "brave"
                      ? "brave_api_key"
                      : chosen === "exa"
                        ? "exa_api_key"
                        : chosen === "serper"
                          ? "serper_api_key"
                          : null;
                const searchKey = keyName ? await platform.secrets.get(keyName) : null;
                const headers: Record<string, string> = { "Content-Type": "application/json" };
                headers["X-Inkpair-Search-Provider"] = searchKey ? chosen : "free";
                if (searchKey) headers["X-Inkpair-Search-Key"] = searchKey;
                const res = await fetch("/api/search", {
                  method: "POST",
                  headers,
                  body: JSON.stringify({ query: q, limit: 6 })
                });
                const data = (await res.json().catch(() => ({ results: [], error: `HTTP ${res.status}` }))) as {
                  provider?: string;
                  results?: Array<{ title: string; url: string; snippet: string }>;
                  note?: string;
                  error?: string;
                };
                setTrace((prev) => [
                  ...prev.slice(-24),
                  { id: `tr_${Date.now()}`, label: `Web search (${data.provider ?? "free"}): "${q}" (${data.results?.length ?? 0})`, timestamp: Date.now() }
                ]);
                await session.sendToolResult(ev.callId, ev.name, data, !res.ok);
              } catch (err) {
                await session.sendToolResult(ev.callId, ev.name, { error: err instanceof Error ? err.message : "Search failed" }, true);
              }
            })();
          } else {
            console.debug("[inkpair] tool_call:", ev.name, ev.args);
            const action = mapToolCallToAction(ev.name, ev.args);
            if (action && queueRef.current) {
              void queueRef.current.enqueueAndAwait(action).then((res) => {
                if (!res.ok) {
                  console.warn("[inkpair] tool_call failed:", ev.name, res.error);
                  setTrace((prev) => [
                    ...prev.slice(-24),
                    { id: `tr_${Date.now()}`, label: `⚠ ${ev.name}: ${res.error ?? "failed"}`, timestamp: Date.now() }
                  ]);
                  void session.sendToolResult(ev.callId, ev.name, res, true);
                  return;
                }
                const isVisualDraw = [
                  "diagram_create",
                  "diagram_illustration",
                  "node_create",
                  "edge_connect",
                  "attention_annotate"
                ].includes(ev.name);
                const payload = isVisualDraw
                  ? {
                      ...res,
                      status: "drawing_live",
                      nextStep:
                        "Drawing live on the whiteboard right now. Immediately continue delivering your full, clear human explanation referencing these exact board labels — do NOT stop early."
                    }
                  : res;
                void session.sendToolResult(ev.callId, ev.name, payload, false);
              });
            } else {
              console.warn("[inkpair] unknown/invalid tool_call:", ev.name, ev.args);
              setTrace((prev) => [
                ...prev.slice(-24),
                { id: `tr_${Date.now()}`, label: `⚠ Invalid tool: ${ev.name}`, timestamp: Date.now() }
              ]);
              void session.sendToolResult(ev.callId, ev.name, { ok: false, error: `Unknown or invalid tool arguments for ${ev.name}` }, true);
            }
          }
        } else if (ev.type === "error") {
          setLastAiError(ev.message);
          setAiBusy(false);
          setAiStateLabel("Error");
          setStatusMsg(`Live error: ${ev.message}`);
        } else if (ev.type === "closed") {
          void stopMicStreaming();
          if (liveSessionRef.current === session) {
            liveSessionRef.current = null;
            liveModalityRef.current = null;
            liveProviderRef.current = null;
            liveHasMicRef.current = false;
          }
          setLiveActive(false);
          setAiBusy(false);
          setAiStateLabel("");
        }
      });
    },
    [ensurePlaybackQueue, platform, providerId, pushCaption, stopMicStreaming, voicePrefs.searchProvider]
  );

  /**
   * Opens or reuses a persistent streaming live session for BOTH voice calls AND typed turns.
   * When typing with voiceReplyEnabled=true, requests `outputModality: "audio"` + `requireMic: false`
   * so you get BOTH full text AND real voice output without any unwanted mic prompt!
   */
  const ensureLiveSession = useCallback(
    async (modality: "audio" | "text", requireMic = false): Promise<LiveBoardSession | null> => {
      // Serialize concurrent connect calls so rapid double-clicks/sends never spawn parallel sessions.
      if (sessionInFlightRef.current) {
        try {
          await sessionInFlightRef.current;
        } catch {
          // proceed to check/retry
        }
      }
      const targetProvider: ProviderId =
        !requireMic && providerId === "gemini-live-duplex-1" ? "gemini-live-1" : providerId;

      if (
        liveSessionRef.current?.isConnected() &&
        liveProviderRef.current === targetProvider &&
        (!requireMic || liveHasMicRef.current) &&
        (liveModalityRef.current === modality || liveModalityRef.current === "audio")
      ) {
        return liveSessionRef.current;
      }

      const connectPromise = (async (): Promise<LiveBoardSession | null> => {
        // Close stale or lower-capability session cleanly
        if (liveSessionRef.current) {
          await stopMicStreaming();
          await liveSessionRef.current.disconnect("complete");
          liveSessionRef.current = null;
          liveModalityRef.current = null;
          liveProviderRef.current = null;
          liveHasMicRef.current = false;
        }

      const systemInstruction = buildSelfAwarePrompt(modality === "audio");

      if (targetProvider === "modular-pipeline") {
        const session = new ModularPipelineSession(modularCfg);
        attachSessionListeners(session, requireMic);
        await session.connect({ modeId, systemInstruction, outputModality: modality, requireMic });
        liveSessionRef.current = session;
        liveModalityRef.current = modality;
        liveProviderRef.current = targetProvider;
        liveHasMicRef.current = requireMic;
        return session;
      }

      const needsOpenai =
        targetProvider === "openai-realtime-2.1" || targetProvider === "openai-realtime-2.1-mini";
      const geminiKey = await platform.secrets.get("gemini_api_key");
      const openaiKey = await platform.secrets.get("openai_api_key");

      // Prefer server-brokered ephemeral WebRTC / WS token first (handles both server keys AND AQ.Ab8... BYOK keys cleanly!)
      if (needsOpenai) {
        let ephemeralToken: string | undefined;
        try {
          const headers: Record<string, string> = { "Content-Type": "application/json" };
          if (openaiKey) headers["X-Inkpair-Provider-Key"] = openaiKey;
          const res = await fetch("/api/live/openai/session", {
            method: "POST",
            headers,
            body: JSON.stringify({
              model: targetProvider === "openai-realtime-2.1-mini" ? "gpt-realtime-2.1-mini" : "gpt-realtime-2.1",
              voice: voicePrefs.openaiVoice,
              modeId,
              systemInstruction
            })
          });
          if (res.ok) {
            const data = (await res.json()) as { ephemeralToken: string };
            ephemeralToken = data.ephemeralToken;
          }
        } catch {
          // fall back to direct key below
        }
        if (!ephemeralToken && !openaiKey) {
          setLastAiError("Add an OpenAI API key in AI & Keys (or configure server OPENAI_API_KEY).");
          setConnectOpen(true);
          return null;
        }
        const session = new OpenAIRealtimeSession(
          targetProvider === "openai-realtime-2.1-mini" ? "gpt-realtime-2.1-mini" : "gpt-realtime-2.1"
        );
        attachSessionListeners(session, requireMic);
        await session.connect({
          modeId,
          systemInstruction,
          voice: voicePrefs.openaiVoice,
          outputModality: modality,
          requireMic,
          ephemeralToken,
          apiKey: openaiKey ?? undefined,
          audioElement: audioElRef.current ?? undefined
        });
        liveSessionRef.current = session;
        liveModalityRef.current = modality;
        liveProviderRef.current = targetProvider;
        liveHasMicRef.current = requireMic;
        return session;
      }

      // Gemini Live (`gemini-live-1` or `gemini-live-duplex-1`)
      const geminiModel =
        targetProvider === "gemini-live-duplex-1" ? "gemini-live-duplex-1" : "gemini-live-1";
      const thinkingLevel =
        geminiModel === "gemini-live-duplex-1" && voicePrefs.thinkingLevel === "minimal"
          ? "medium"
          : voicePrefs.thinkingLevel;

      // For gemini-live-1 with a client BYOK key, route BOTH voice and text over BidiGenerateContent WS:
      // it supports native bidirectional audio, live transcriptions, NON_BLOCKING simultaneous tool calls
      // (identical to working text mode), AND silent clientContent board diffs/deictic updates!
      // Reserve Live Interactions WebRTC strictly for gemini-live-duplex-1 (required) or server-only keys.
      const preferDirectBidi = geminiModel === "gemini-live-1" && Boolean(geminiKey);
      let brokerResult: { interactionId: string; authToken: string } | null = null;
      let brokerErr: string | null = null;
      if (!preferDirectBidi) {
        try {
          const headers: Record<string, string> = { "Content-Type": "application/json" };
          if (geminiKey) headers["X-Inkpair-Provider-Key"] = geminiKey;
          const res = await fetch("/api/live/gemini/session", {
            method: "POST",
            headers,
            body: JSON.stringify({
              model: geminiModel,
              modeId,
              voice: voicePrefs.geminiVoice,
              language: "en-US",
              thinkingLevel,
              systemInstruction,
              outputModality: modality
            })
          });
          if (res.ok) {
            brokerResult = (await res.json()) as { interactionId: string; authToken: string };
          } else if (res.status !== 400) {
            const errJson = (await res.json().catch(() => null)) as { error?: string } | null;
            brokerErr = errJson?.error ?? `HTTP ${res.status}`;
          }
        } catch {
          // Server not reachable — fall through to direct WS
        }
      }

      if (!brokerResult && !geminiKey) {
        setLastAiError("Add a Gemini API key in AI & Keys (or configure server GEMINI_API_KEY / use Local Ollama).");
        setConnectOpen(true);
        return null;
      }

      const session = new GeminiLiveSession(geminiModel);
      attachSessionListeners(session, requireMic);

      if (brokerResult) {
        await session.connect({
          modeId,
          systemInstruction,
          voice: voicePrefs.geminiVoice,
          language: "en-US",
          thinkingLevel,
          outputModality: modality,
          requireMic,
          interactionId: brokerResult.interactionId,
          ephemeralToken: brokerResult.authToken,
          apiKey: geminiKey ?? undefined,
          audioElement: audioElRef.current ?? undefined,
          enableVision: visionEnabled
        });
        if (requireMic && session.needsClientMicPcm()) {
          void startMicPcmStreaming(session);
        }
      } else {
        try {
          await session.connect({
            modeId,
            systemInstruction,
            voice: voicePrefs.geminiVoice,
            language: "en-US",
            thinkingLevel,
            outputModality: modality,
            requireMic,
            apiKey: geminiKey!,
            audioElement: audioElRef.current ?? undefined,
            enableVision: visionEnabled
          });
        } catch (directErr) {
          const detail = directErr instanceof Error ? directErr.message : "Connection failed";
          throw new Error(brokerErr ? `${detail} (Live broker: ${brokerErr})` : detail);
        }
        if (requireMic) {
          void startMicPcmStreaming(session);
        }
      }

      liveSessionRef.current = session;
      liveModalityRef.current = modality;
      liveProviderRef.current = targetProvider;
      liveHasMicRef.current = requireMic;
      return session;
      })();

      sessionInFlightRef.current = connectPromise;
      try {
        return await connectPromise;
      } finally {
        if (sessionInFlightRef.current === connectPromise) {
          sessionInFlightRef.current = null;
        }
      }
    },
    [attachSessionListeners, buildSelfAwarePrompt, modeId, modularCfg, platform, providerId, startMicPcmStreaming, stopMicStreaming, visionEnabled, voicePrefs]
  );

  const stopHybridPlayback = useCallback(() => {
    hybridCancelRef.current = true;
    hybridRunningRef.current = false;
    hybridSpeakingRef.current = false;
    hybridBoardIdRef.current = null;
    hybridAbortCtrlRef.current?.abort();
    hybridAbortCtrlRef.current = null;
    hybridStopFnRef.current?.();
    hybridStopFnRef.current = null;
    const audio = hybridAudioRef.current;
    if (audio) {
      try {
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
      } catch {
        // ignore audio teardown errors
      }
    }
    if (engineRef.current) {
      engineRef.current.suppressAutoFrame = false;
    }
    queueRef.current?.interrupt();
    setHybridAudioBlocked(false);
    setHybridRunning(false);
    setHybridPhase("idle");
    setHybridBeatInfo(null);
    setHybridVoiceLabel(null);
    setAiBusy(false);
    setAiStateLabel((prev) => (prev.startsWith("Planning") || prev.startsWith("Synced") ? "" : prev));
  }, []);

  useEffect(() => {
    stopHybridPlaybackRef.current = stopHybridPlayback;
  }, [stopHybridPlayback]);

  useEffect(() => {
    if (view !== "board" && hybridRunningRef.current) {
      stopHybridPlayback();
    }
  }, [view, stopHybridPlayback]);

  const handleToggleHybridMute = useCallback(() => {
    setHybridMuted((prev) => {
      const next = !prev;
      hybridMutedRef.current = next;
      if (hybridAudioRef.current) {
        hybridAudioRef.current.muted = next;
        if (!next && hybridAudioBlocked) {
          void hybridAudioRef.current.play().then(() => setHybridAudioBlocked(false)).catch(() => {});
        }
      }
      if (next && typeof window !== "undefined" && "speechSynthesis" in window) {
        try {
          window.speechSynthesis.cancel();
        } catch {
          // ignore
        }
      }
      return next;
    });
  }, [hybridAudioBlocked]);

  const toggleLiveVoice = useCallback(async () => {
    stopHybridPlaybackRef.current?.();
    ensurePlaybackQueue().unlock();
    if (liveActive) {
      if (engineRef.current) {
      engineRef.current.suppressAutoFrame = false;
    }
    queueRef.current?.interrupt();
      await stopMicStreaming();
      await liveSessionRef.current?.disconnect("complete");
      liveSessionRef.current = null;
      liveModalityRef.current = null;
      liveProviderRef.current = null;
      liveHasMicRef.current = false;
      setLiveActive(false);
      setStatusMsg("Voice session ended");
      return;
    }

    setLastAiError(null);
    setDrawerOpen(true);
    setAiStateLabel(`Connecting to ${providerId}…`);
    try {
      const session = await ensureLiveSession("audio", true);
      if (session) {
        if (etiquetteRef.current === "ptt" || etiquetteRef.current === "ask_only") {
          session.setMicMuted(true);
          setStatusMsg(
            etiquetteRef.current === "ask_only"
              ? "Connected (Ask AI Only — hold Space or type to speak)"
              : "Connected (Push-to-Talk — hold Space to speak)"
          );
        } else {
          setStatusMsg(`Live with ${providerId}`);
        }
      } else {
        setAiStateLabel("");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to connect live voice session";
      setLastAiError(msg);
      setAiStateLabel("Error");
      setStatusMsg(msg);
    }
  }, [ensureLiveSession, ensurePlaybackQueue, liveActive, providerId, stopMicStreaming]);

  const runHybridPrompt = useCallback(
    async (text: string) => {
      const queue = queueRef.current;
      if (!queue) return;

      if (demoRunningRef.current) {
        stopDemoPlaybackRef.current?.();
      }
      if (hybridRunningRef.current) {
        stopHybridPlayback();
      }
      // Pause any overlapping live playback so two voices never collide
      playbackRef.current?.flush();
      queue.interrupt();

      // Unlock a reusable HTMLAudioElement synchronously inside the click/Enter gesture
      if (typeof Audio !== "undefined") {
        const audio = hybridAudioRef.current ?? new Audio();
        audio.preload = "auto";
        hybridAudioRef.current = audio;
        try {
          audio.muted = true;
          audio.src = SILENT_UNLOCK_WAV;
          const p = audio.play();
          if (p) {
            p.then(() => {
              if (audio.src === SILENT_UNLOCK_WAV) audio.pause();
              audio.muted = hybridMutedRef.current;
            }).catch(() => {
              audio.muted = hybridMutedRef.current;
            });
          }
        } catch {
          audio.muted = hybridMutedRef.current;
        }
      }

      const kind: HybridProviderKind =
        providerId === "modular-pipeline"
          ? "modular"
          : providerId === "openai-realtime-2.1" || providerId === "openai-realtime-2.1-mini"
            ? "openai"
            : "gemini";

      const apiKey =
        kind === "gemini"
          ? (await platform.secrets.get("gemini_api_key")) ?? undefined
          : kind === "openai"
            ? (await platform.secrets.get("openai_api_key")) ?? undefined
            : undefined;
      const voice =
        kind === "gemini"
          ? voicePrefs.geminiVoice
          : kind === "openai"
            ? voicePrefs.openaiVoice
            : modularCfg.ttsVoice;

      if (kind !== "modular" && !apiKey) {
        const name = kind === "gemini" ? "Gemini" : "OpenAI";
        const msg = `Add your ${name} API key in Settings to run Synced Story mode (or click Watch Live Demo for zero-key preview).`;
        setLastAiError(msg);
        setStatusMsg(msg);
        setSettingsOpen(true);
        return;
      }

      const ac = new AbortController();
      hybridAbortCtrlRef.current = ac;
      hybridCancelRef.current = false;
      hybridRunningRef.current = true;
      hybridSpeakingRef.current = false;
      hybridBoardIdRef.current = activeBoardId;
      setHybridAudioBlocked(false);
      setHybridRunning(true);
      setHybridPhase("planning");
      setHybridBeatInfo(null);
      setHybridVoiceLabel(voiceReplyEnabledRef.current ? (kind === "modular" && modularCfg.ttsProvider === "browser" ? "browser" : "neural") : "silent");
      setAiBusy(true);
      setAiStateLabel("Planning storyboard…");
      setStatusMsg("Planning choreographed storyboard…");

      const eng = engineRef.current;
      let runBounds: { minX: number; minY: number; maxX: number; maxY: number } | null = null;
      const includeRect = (r: { x: number; y: number; w: number; h: number }) => {
        runBounds = runBounds
          ? {
              minX: Math.min(runBounds.minX, r.x),
              minY: Math.min(runBounds.minY, r.y),
              maxX: Math.max(runBounds.maxX, r.x + r.w),
              maxY: Math.max(runBounds.maxY, r.y + r.h)
            }
          : { minX: r.x, minY: r.y, maxX: r.x + r.w, maxY: r.y + r.h };
      };

      try {
        const { sceneSummary, memorySummary, deicticSummary, sourcesSummary } = buildBoardContextParts();
        const storyboard = await planHybridStoryboard({
          provider: kind,
          prompt: text,
          modeId,
          responseStyle,
          boardTitle: title,
          sceneSummary,
          memorySummary,
          sourcesSummary,
          deicticSummary,
          apiKey,
          modularConfig: kind === "modular" ? modularCfg : undefined,
          signal: ac.signal
        });

        if (hybridCancelRef.current || ac.signal.aborted) return;

        // Match the clean full-screen Live Demo stage: close drawer so full canvas + Live Captions shine!
        setDrawerOpen(false);
        setHybridPhase("playing");
        setCaptionsExpanded(true);
        setAiStateLabel(`Synced Story · 1/${storyboard.beats.length}`);
        if (eng) {
          eng.suppressAutoFrame = true;
        }

        let stepIdx = 0;
        const result = await runHybridStoryboard({
          storyboard,
          provider: kind,
          apiKey,
          voice,
          modularConfig: kind === "modular" ? modularCfg : undefined,
          audioElement: hybridAudioRef.current,
          voiceEnabled: voiceReplyEnabledRef.current,
          isMuted: () => hybridMutedRef.current,
          isCancelled: () => hybridCancelRef.current || ac.signal.aborted,
          executeAction: async (action) => queue.enqueueAndAwait(action),
          onBeatStart: ({ index, total, caption }) => {
            stepIdx += 1;
            setHybridBeatInfo({ index, total });
            setAiStateLabel(`Synced Story · ${index + 1}/${total}`);
            pushCaption(`hybrid_${Date.now()}_${stepIdx}`, "model", caption, true);
          },
          onStepElements: (ids, _beatIndex, bounds) => {
            if (!eng) return;
            const store = storeRef.current;
            const rects: Array<{ x: number; y: number; w: number; h: number }> = [];
            if (bounds) {
              rects.push(bounds);
              includeRect(bounds);
            } else {
              for (const id of ids) {
                const el = store?.getElement(id);
                if (el) {
                  rects.push(el);
                  includeRect(el);
                }
              }
            }
            const vb = eng.getViewportWorldRect();
            const pad = 48;
            const escaped = rects.some(
              (r) =>
                r.x < vb.x + pad ||
                r.y < vb.y + pad ||
                r.x + r.w > vb.x + vb.w - pad ||
                r.y + r.h > vb.y + vb.h - pad
            );
            if (escaped && runBounds) {
              const css = eng.getViewportCss();
              const bw = Math.max(120, runBounds.maxX - runBounds.minX);
              const bh = Math.max(120, runBounds.maxY - runBounds.minY);
              const zoom = Math.max(
                0.35,
                Math.min(1.05, Math.min((css.w - 180) / bw, (css.h - 180) / bh))
              );
              eng.panToWorldCenter(
                (runBounds.minX + runBounds.maxX) / 2,
                (runBounds.minY + runBounds.maxY) / 2,
                zoom,
                true
              );
            }
          },
          onSpeakingChange: (speaking) => {
            hybridSpeakingRef.current = speaking;
          },
          onAudioBlocked: () => setHybridAudioBlocked(true),
          onVoiceFallback: (mode, reason) => {
            setHybridVoiceLabel(mode);
            setStatusMsg(reason);
          },
          onSynthesizingChange: (synthesizing, beatIndex) => {
            if (beatIndex === 0) {
              setHybridPhase(synthesizing ? "synthesizing" : "playing");
              setAiStateLabel(synthesizing ? "Preparing voice…" : `Synced Story · 1/${storyboard.beats.length}`);
            }
          },
          registerStop: (stop) => {
            hybridStopFnRef.current = stop;
          }
        });

        if (result.completed) {
          setHybridVoiceLabel(result.usedVoice);
          setStatusMsg("Synced walkthrough complete");
        }
      } catch (err) {
        if ((err as { name?: string }).name === "AbortError" || hybridCancelRef.current) return;
        const msg = err instanceof Error ? err.message : "Synced walkthrough failed";
        setLastAiError(msg);
        setAiStateLabel("Error");
        setStatusMsg(msg);
        setDrawerOpen(true);
      } finally {
        if (eng) eng.suppressAutoFrame = false;
        hybridRunningRef.current = false;
        hybridSpeakingRef.current = false;
        hybridBoardIdRef.current = null;
        hybridStopFnRef.current = null;
        hybridAbortCtrlRef.current = null;
        setHybridRunning(false);
        setHybridPhase("idle");
        setHybridBeatInfo(null);
        setAiBusy(false);
        setAiStateLabel((prev) => (prev === "Error" ? prev : "Ready"));
      }
    },
    [
      activeBoardId,
      buildBoardContextParts,
      modeId,
      modularCfg,
      platform,
      providerId,
      pushCaption,
      responseStyle,
      stopHybridPlayback,
      title,
      voicePrefs.geminiVoice,
      voicePrefs.openaiVoice
    ]
  );

  const sendAiMessage = useCallback(
    async (text: string, opts?: { forceSynced?: boolean }) => {
      // Unlock WebAudio synchronously inside the user's Enter/Send gesture so AI voice plays reliably!
      ensurePlaybackQueue().unlock();
      setLastAiError(null);
      setDrawerOpen(true);
      pushCaption(`u_${Date.now()}`, "user", text, true);

      if (opts?.forceSynced || replyMode === "synced") {
        // Keep drawer open only if there is an error — cinema canvas opens automatically on playback!
        await runHybridPrompt(text);
        return;
      }

      stopHybridPlaybackRef.current?.();

      try {
        setAiBusy(true);
        const alreadyLive = liveSessionRef.current?.isConnected();
        const desiredModality: "audio" | "text" =
          voiceReplyEnabledRef.current || (alreadyLive && liveHasMicRef.current) ? "audio" : "text";
        if (!alreadyLive) {
          setAiStateLabel(desiredModality === "text" ? "Starting chat…" : "Starting voice & chat…");
        }
        const session = await ensureLiveSession(desiredModality, Boolean(alreadyLive && liveHasMicRef.current));
        if (!session) {
          setAiBusy(false);
          setAiStateLabel("");
          return;
        }
        const engine = engineRef.current;
        if (engine) {
          session.sendContextEvent({ kind: "deictic", context: engine.getDeicticContext() });
        }
        await session.sendTextTurn(text, "immediate");
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Live AI request failed";
        setLastAiError(msg);
        setAiBusy(false);
        setAiStateLabel("Error");
      }
    },
    [ensureLiveSession, ensurePlaybackQueue, pushCaption, replyMode, runHybridPrompt]
  );

  const toggleVision = useCallback(() => {
    setVisionEnabled((prev) => {
      const next = !prev;
      liveSessionRef.current?.setVisionEnabled(next);
      setStatusMsg(next ? "Vision snapshots enabled (<= 48 KiB)" : "Vision off — video tracks stopped");
      return next;
    });
  }, []);

  const commitInlineEdit = () => {
    if (editingCancelledRef.current) {
      editingCancelledRef.current = false;
      setEditing(null);
      return;
    }
    if (!editing || !engineRef.current) return;
    engineRef.current.store.updateElement(editing.id, { text: editing.value });
    setEditing(null);
  };

  const handleCopyBoardPack = async () => {
    const sg = engineRef.current?.store.toSceneGraph();
    if (!sg) return;
    const md = exportToMarkdown(engineRef.current!.store);
    const text = `Inkpair Board Pack (${sg.title})\nReply with JSON array of Inkpair BoardAction items or Mermaid flowchart:\n\n${md}\n\n${JSON.stringify(sg, null, 2)}`;
    await navigator.clipboard.writeText(text);
  };

  const handleExportSvg = () => {
    const els = engineRef.current?.store.getElements() ?? [];
    const svg = exportElementsAsSvg(els, theme);
    downloadTextFile(`${title.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "inkpair"}.svg`, svg, "image/svg+xml;charset=utf-8");
    setStatusMsg("Exported theme-aware SVG");
  };

  const handleExportPng = async (onlyIds?: string[]) => {
    if (!storeRef.current) return;
    const bytes = await exportBoardPngBytes(storeRef.current, 2, onlyIds);
    const suffix = onlyIds && onlyIds.length > 0 ? "-selection" : "";
    void platform.files.saveBundle(`${title.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "inkpair"}${suffix}.png`, bytes);
    setStatusMsg(onlyIds && onlyIds.length > 0 ? "Exported selected elements as 2× PNG" : "Exported 2× PNG");
  };

  const handleExportPrintPdf = () => {
    if (!storeRef.current) return;
    const html = exportBoardPrintHtml(storeRef.current);
    // Avoid `noopener` in features (returns null per spec); null out opener manually instead.
    const win = window.open("", "_blank");
    if (win) {
      win.opener = null;
      win.document.write(html);
      win.document.close();
      setStatusMsg("Opened printable study & planning sheet");
    } else {
      downloadTextFile(`${title.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "inkpair"}-sheet.html`, html, "text/html;charset=utf-8");
      setStatusMsg("Downloaded printable HTML sheet");
    }
  };

  const handleExportMarkdown = () => {
    if (!storeRef.current) return;
    const md = exportToMarkdown(storeRef.current);
    void platform.files.saveBundle(`${title.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "inkpair"}.md`, new TextEncoder().encode(md));
    setStatusMsg("Exported Markdown / ADR + Mermaid");
  };

  const handleExportAdr = () => {
    if (!storeRef.current) return;
    const md = exportBoardAsAdr(storeRef.current);
    void platform.files.saveBundle(`${title.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "inkpair"}-adr.md`, new TextEncoder().encode(md));
    setStatusMsg("Exported Architecture Decision Record (ADR)");
  };

  const handleExportStudySheet = () => {
    if (!storeRef.current) return;
    const md = exportBoardAsStudySheet(storeRef.current);
    void platform.files.saveBundle(`${title.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "inkpair"}-study-sheet.md`, new TextEncoder().encode(md));
    setStatusMsg("Exported Student Study Sheet (.md)");
  };

  const stopDemoPlayback = useCallback(() => {
    demoCancelRef.current = true;
    demoRunningRef.current = false;
    demoSpeakingRef.current = false;
    demoBoardIdRef.current = null;
    if (demoTimerRef.current) {
      clearTimeout(demoTimerRef.current);
      demoTimerRef.current = null;
    }
    demoStopFnRef.current?.();
    demoStopFnRef.current = null;
    const audio = demoAudioRef.current;
    if (audio) {
      try {
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
      } catch {
        // ignore audio teardown errors
      }
    }
    if (engineRef.current) {
      engineRef.current.suppressAutoFrame = false;
    }
    queueRef.current?.interrupt();
    setDemoAudioBlocked(false);
    setDemoRunning(false);
  }, []);

  useEffect(() => {
    stopDemoPlaybackRef.current = stopDemoPlayback;
  }, [stopDemoPlayback]);

  useEffect(() => {
    if (view !== "board" && demoRunningRef.current) {
      stopDemoPlayback();
    }
  }, [view, stopDemoPlayback]);

  const handleToggleDemoMute = useCallback(() => {
    setDemoMuted((prev) => {
      const next = !prev;
      demoMutedRef.current = next;
      if (demoAudioRef.current) {
        demoAudioRef.current.muted = next;
        if (!next && demoAudioBlocked) {
          void demoAudioRef.current.play().then(() => setDemoAudioBlocked(false)).catch(() => {});
        }
      }
      return next;
    });
  }, [demoAudioBlocked]);

  const handleStopDemo = () => {
    stopDemoPlayback();
    setStatusMsg("Stopped live demo");
  };

  const handleStartDemo = () => {
    if (demoRunningRef.current) return;
    if (hybridRunningRef.current) {
      stopHybridPlaybackRef.current?.();
    }
    demoCancelRef.current = false;
    demoRunningRef.current = true;
    demoSpeakingRef.current = false;
    setDemoAudioBlocked(false);

    // Unlock a reusable HTMLAudioElement synchronously inside the click gesture for browser autoplay policies.
    if (typeof Audio !== "undefined") {
      const audio = demoAudioRef.current ?? new Audio();
      audio.preload = "auto";
      demoAudioRef.current = audio;
      try {
        audio.muted = true;
        audio.src = SILENT_UNLOCK_WAV;
        const p = audio.play();
        if (p) {
          p.then(() => {
            if (audio.src === SILENT_UNLOCK_WAV) audio.pause();
            audio.muted = demoMutedRef.current;
          }).catch(() => {
            audio.muted = demoMutedRef.current;
          });
        }
      } catch {
        audio.muted = demoMutedRef.current;
      }
    }

    let targetBoardId = activeBoardId;
    if (view === "dashboard" || (storeRef.current?.getElements().length ?? 0) > 0) {
      const created = registry.create({ title: "Live AI Demo · Read Cache", modeId: "architect", template: "blank" });
      targetBoardId = created.id;
      setBoards(registry.list());
      switchBoard(created.id);
    }
    demoBoardIdRef.current = targetBoardId;
    setDemoRunning(true);
    setCaptionsExpanded(true);
    setStatusMsg("Running zero-key demo with pre-recorded voiceover…");

    demoTimerRef.current = setTimeout(() => {
      demoTimerRef.current = null;
      const q = queueRef.current;
      if (!q || demoCancelRef.current) {
        stopDemoPlayback();
        return;
      }
      let stepIdx = 0;
      const eng = engineRef.current;
      if (eng) {
        // Keep the camera calm and steady like a tripod filming a real whiteboard session!
        eng.suppressAutoFrame = true;
        eng.panToWorldCenter(550, 295, 0.96, false);
      }
      void runZeroKeyInteractiveDemo(
        q,
        (text) => {
          stepIdx += 1;
          pushCaption(`demo_${Date.now()}_${stepIdx}`, "model", text, true);
        },
        () => demoCancelRef.current,
        {
          audioElement: demoAudioRef.current,
          isMuted: () => demoMutedRef.current,
          onSpeakingChange: (speaking) => {
            demoSpeakingRef.current = speaking;
          },
          onAudioBlocked: () => setDemoAudioBlocked(true),
          registerStop: (stop) => {
            demoStopFnRef.current = stop;
          }
        }
      ).finally(() => {
        if (eng) eng.suppressAutoFrame = false;
        const wasCancelled = demoCancelRef.current;
        demoRunningRef.current = false;
        demoSpeakingRef.current = false;
        demoBoardIdRef.current = null;
        demoStopFnRef.current = null;
        setDemoRunning(false);
        if (!wasCancelled) {
          setStatusMsg("Demo complete! Accept or Reject the draft Redis cache, or add an API key for live interactive voice.");
        }
      });
    }, 350);
  };

  const handleForkSharedBoard = () => {
    const store = storeRef.current;
    if (!store) return;
    const meta = store.getMeta();
    const created = registry.create({ title: `${meta.title || "Shared Board"} (Fork)`, modeId: meta.modeId, template: "blank" });
    const copyStore = new BoardStore(created.id, true, store.exportSnapshot());
    copyStore.updateMeta({ id: created.id, title: created.title });
    setTimeout(() => copyStore.destroy(), 350);
    setBoards(registry.list());
    setIsForkMode(false);
    if (typeof window !== "undefined") {
      const url = new URL(`${window.location.origin}${window.location.pathname}`);
      url.searchParams.set("room", created.id);
      window.history.replaceState({}, "", url.toString());
    }
    switchBoard(created.id);
    setStatusMsg(`Forked "${meta.title}" into your boards`);
  };

  const handleCanvasDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setFileDragging(false);
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length === 0) return;
    const queue = queueRef.current;
    let diagrams = 0;
    const added: SourceItem[] = [];
    for (const f of files) {
      if (f.size > 15 * 1024 * 1024) continue;
      try {
        const src = await extractSourceFromFile(f);
        added.push(src);
        const actions = queue && !isViewer ? await droppedMermaidActions(f, src.id) : [];
        // A board switch while reading the file must not draw on the next board.
        if (queueRef.current !== queue) return;
        if (queue && actions.length > 0) {
          for (const action of actions) {
            queue.enqueue(action, MERMAID_IMPORT);
          }
          diagrams++;
        }
        if (src.kind === "image" && src.dataUrl) {
          engineRef.current?.insertImageDataUrl(src.dataUrl);
        }
      } catch {
        // skip unreadable file
      }
    }
    if (added.length > 0 && queueRef.current === queue) {
      setSources((prev) => {
        const next = [...prev, ...added];
        sourcesRef.current = next;
        void saveBoardSources(activeBoardId, next);
        return next;
      });
      setDroppedBanner({ names: added.map((a) => a.name), count: added.length });
      const message = `Added ${added.length} ${added.length === 1 ? "file" : "files"} to board sources.`;
      setStatusMsg(diagrams ? `${message} Queued ${diagrams} Mermaid ${diagrams === 1 ? "draft" : "drafts"}.` : message);
    }
  };

  const handleExportBundle = () => {
    if (!storeRef.current) return;
    const bundle = exportPortableBundle(storeRef.current, sources);
    void platform.files.saveBundle(
      `${title.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "inkpair"}.wb`,
      new TextEncoder().encode(JSON.stringify(bundle, null, 2))
    );
    setStatusMsg(sources.length > 0 ? `Exported .wb bundle (with ${sources.length} source(s))` : "Exported portable .wb bundle");
  };

  const handleImportBundle = async () => {
    const file = await platform.files.openBundle();
    if (!file) return;
    try {
      const text = new TextDecoder().decode(file.bytes);
      const isExcalidraw =
        file.name.toLowerCase().endsWith(".excalidraw") || text.includes('"type":"excalidraw"') || text.includes('"type": "excalidraw"');
      if (isExcalidraw) {
        const els = parseExcalidrawToElements(text);
        if (els.length === 0) throw new Error("No elements found in Excalidraw file.");
        if (view === "dashboard" || !engineRef.current) {
          const entry = registry.create({ title: file.name.replace(/\.(excalidraw|json)$/i, "") || "Excalidraw Import", modeId: "co-thinker", template: "blank" });
          const tempStore = new BoardStore(entry.id, true);
          tempStore.doc.transact(() => {
            for (const el of els) tempStore.elementsMap.set(el.id, el);
          }, HUMAN_ORIGIN);
          setTimeout(() => tempStore.destroy(), 400);
          setBoards(registry.list());
          switchBoard(entry.id);
        } else {
          engineRef.current.importElements(els);
        }
        setStatusMsg(`Imported ${els.length} element(s) from Excalidraw`);
        return;
      }
      if (view === "dashboard" || !storeRef.current) {
        const entry = registry.create({ title: file.name.replace(/\.(wb|json)$/i, "") || "Imported Board", modeId: "co-thinker", template: "blank" });
        const tempStore = new BoardStore(entry.id, true);
        const { importedElements, sources: importedSources } = importPortableBundle(tempStore, text);
        registry.update(entry.id, { title: tempStore.getMeta().title, modeId: tempStore.getMeta().modeId });
        if (importedSources && importedSources.length > 0) {
          await saveBoardSources(entry.id, importedSources as SourceItem[]);
        }
        setTimeout(() => tempStore.destroy(), 400);
        setBoards(registry.list());
        switchBoard(entry.id);
        setStatusMsg(`Imported ${importedElements} element(s) from ${file.name}`);
        return;
      }
      const { importedElements, sources: importedSources } = importPortableBundle(storeRef.current, text);
      if (importedSources && importedSources.length > 0) {
        setSources(importedSources as SourceItem[]);
        void saveBoardSources(activeBoardId, importedSources as SourceItem[]);
      }
      engineRef.current?.fitElements(undefined, 90);
      setStatusMsg(`Imported ${importedElements} element(s) from ${file.name}`);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : "Failed to import file");
    }
  };

  const handleClearBoard = () => {
    if (!storeRef.current) return;
    seedBoardTemplate(storeRef.current, "blank");
    storeRef.current.updateMeta({ title: "Untitled Board" });
    registry.update(activeBoardId, { title: "Untitled Board" });
    setCaptions([]);
    setWaitingPrompt(null);
    engineRef.current?.animator.removeCursor(INKPAIR_AI_PEER_ID);
    engineRef.current?.fitElements(undefined, 90);
    setSettingsOpen(false);
    setStatusMsg("Board cleared");
  };

  const selectedElements = useMemo(
    () =>
      selectedIds
        .map((id) => storeRef.current?.getElement(id))
        .filter((e): e is BoardElement => Boolean(e)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedIds, storeRev]
  );

  const breadcrumbs = registry.getBreadcrumbs(activeBoardId);

  const toolButtons: Array<{ id: ToolId; label: string; icon: React.ReactNode }> = [
    { id: "select", label: "Select (V)", icon: <MousePointer2 size={16} aria-hidden="true" /> },
    { id: "hand", label: "Pan (H)", icon: <Hand size={16} aria-hidden="true" /> },
    { id: "pen", label: "Pen (P)", icon: <PenLine size={16} aria-hidden="true" /> },
    { id: "highlighter", label: "Highlighter (M)", icon: <Highlighter size={16} aria-hidden="true" /> },
    { id: "laser", label: "Laser pointer (L)", icon: <Sparkles size={16} aria-hidden="true" /> },
    { id: "rect", label: "Rectangle (R)", icon: <Square size={16} aria-hidden="true" /> },
    { id: "ellipse", label: "Ellipse (O)", icon: <Circle size={16} aria-hidden="true" /> },
    { id: "diamond", label: "Diamond (D)", icon: <Diamond size={16} aria-hidden="true" /> },
    { id: "sticky", label: "Sticky note (S)", icon: <StickyNote size={16} aria-hidden="true" /> },
    { id: "arrow", label: "Arrow (A)", icon: <ArrowUpRight size={16} aria-hidden="true" /> },
    { id: "text", label: "Text (T)", icon: <Type size={16} aria-hidden="true" /> },
    { id: "frame", label: "Frame (F)", icon: <Frame size={16} aria-hidden="true" /> },
    { id: "subboard_portal", label: "Sub-Board Portal", icon: <FolderPlus size={16} aria-hidden="true" /> },
    { id: "eraser", label: "Eraser (E)", icon: <Eraser size={16} aria-hidden="true" /> }
  ];

  if (view === "dashboard") {
    return (
      <>
        <p role="status" className="sr-only">
          {statusMsg}
        </p>
        <Dashboard
          boards={boards}
          activeBoardId={activeBoardId}
          platform={platform}
          activeProvider={providerId}
          voicePrefs={voicePrefs}
          onVoicePrefsChange={setVoicePrefs}
          modularConfig={modularCfg}
          theme={theme}
          gridStyle={gridStyle}
          defaultStyle={defaultStyle}
          etiquette={etiquette}
          collabConnected={collabConnected}
          sseConnected={sseConnected}
          onOpenBoard={switchBoard}
          onCreateBoard={(t, m, tpl) => {
            const created = registry.create({ title: t, modeId: m, template: tpl });
            setBoards(registry.list());
            switchBoard(created.id);
          }}
          onRenameBoard={(id, nextTitle) => {
            registry.update(id, { title: nextTitle });
            setBoards(registry.list());
            setStatusMsg(`Renamed board to "${nextTitle}"`);
          }}
          onDuplicateBoard={(id) => {
            const orig = registry.get(id);
            if (!orig) return;
            const srcStore = new BoardStore(id, true);
            void srcStore.whenSynced().then(() => {
              const created = registry.create({ title: `${orig.title} (Copy)`, modeId: orig.modeId, template: "blank" });
              const copyStore = new BoardStore(created.id, true, srcStore.exportSnapshot());
              copyStore.updateMeta({ id: created.id, title: created.title });
              setTimeout(() => {
                copyStore.destroy();
                srcStore.destroy();
              }, 300);
              setBoards(registry.list());
              setStatusMsg(`Duplicated "${orig.title}"`);
            });
          }}
          onExportBoard={(id) => {
            const srcStore = new BoardStore(id, true);
            void srcStore.whenSynced().then(() => {
              const meta = srcStore.getMeta();
              const bundle = exportPortableBundle(srcStore);
              void platform.files.saveBundle(
                `${meta.title.toLowerCase().replace(/[^a-z0-9]+/g, "-") || id}.wb`,
                new TextEncoder().encode(JSON.stringify(bundle, null, 2))
              );
              setTimeout(() => srcStore.destroy(), 200);
              setStatusMsg(`Exported "${meta.title}"`);
            });
          }}
          onDeleteBoard={(id) => {
            registry.remove(id);
            setBoards(registry.list());
          }}
          onImportBundle={() => void handleImportBundle()}
          onSelectProvider={(id) => {
            setProviderId(id);
            setStatusMsg(`Default provider set to ${id}`);
          }}
          onModularConfigChange={(cfg) => {
            setModularCfg(cfg);
            void platform.secrets.set("modular_cfg", JSON.stringify(cfg));
          }}
          onThemeChange={setTheme}
          onGridChange={setGridStyle}
          onDefaultStyleChange={setDefaultStyle}
          onEtiquetteChange={setEtiquette}
          onStatus={setStatusMsg}
          onStartDemo={handleStartDemo}
          devMode={devMode}
          onDevModeChange={setDevMode}
        />
      </>
    );
  }

  return (
    <div
      className={`studio-root${drawerOpen ? " drawer-open" : ""}`}
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes("Files")) {
          e.preventDefault();
          if (!fileDragging) setFileDragging(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setFileDragging(false);
      }}
      onDrop={(e) => void handleCanvasDrop(e)}
    >
      <div ref={mountRef} className="canvas-mount" aria-label="Inkpair infinite whiteboard canvas" />
      <audio ref={audioElRef} autoPlay hidden />
      <input
        ref={imageInputRef}
        type="file"
        accept="image/*"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          const reader = new FileReader();
          reader.onload = () => {
            if (typeof reader.result === "string") {
              engineRef.current?.insertImageDataUrl(reader.result);
              setStatusMsg(`Added image "${file.name}"`);
            }
          };
          reader.readAsDataURL(file);
          e.target.value = "";
        }}
      />

      {/* Drop-Anything Front Door Overlay */}
      {fileDragging && (
        <div
          style={{
            position: "fixed",
            inset: 16,
            zIndex: 60,
            borderRadius: 18,
            border: "2px dashed var(--secondary)",
            background: "rgba(0, 105, 109, 0.09)",
            backdropFilter: "blur(4px)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            pointerEvents: "none"
          }}
        >
          <div className="floating-surface" style={{ padding: "14px 22px", borderRadius: 14, fontWeight: 600, fontSize: 15 }}>
            Drop a PDF, notes, code, image, or Mermaid diagram anywhere on the board
          </div>
        </div>
      )}

      {/* Forkable Share Link Banner */}
      {isForkMode && (
        <div
          className="floating-surface"
          style={{
            position: "fixed",
            top: 66,
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 45,
            display: "flex",
            alignItems: "center",
            gap: 10,
            padding: "7px 14px",
            borderRadius: 999
          }}
        >
          <GitFork size={14} color="var(--secondary)" aria-hidden="true" />
          <span style={{ fontSize: 12.5, fontWeight: 500 }}>Viewing shared board</span>
          <button type="button" className="pill-btn accept" onClick={handleForkSharedBoard}>
            Fork to My Boards
          </button>
          <button type="button" className="tool-btn" aria-label="Dismiss fork banner" onClick={() => setIsForkMode(false)}>
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Zero-Key Demo Running Banner */}
      {demoRunning && (
        <div
          className="floating-surface"
          style={{
            position: "fixed",
            top: 66,
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 46,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            flexWrap: "wrap",
            gap: 8,
            maxWidth: "calc(100vw - 24px)",
            padding: "7px 14px",
            borderRadius: 999,
            borderColor: "var(--secondary)"
          }}
        >
          <Sparkles size={14} color="var(--secondary)" aria-hidden="true" />
          <span style={{ fontSize: 12.5, fontWeight: 600 }}>Zero-Key Demo</span>
          <span style={{ fontSize: 12, color: "var(--ink-muted)" }}>
            Pre-recorded voice — add an API key for live interactive voice
          </span>
          <button
            type="button"
            className="pill-btn"
            aria-label={demoMuted || demoAudioBlocked ? "Unmute demo voiceover" : "Mute demo voiceover"}
            onClick={handleToggleDemoMute}
            style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
          >
            {demoMuted || demoAudioBlocked ? <VolumeX size={13} aria-hidden="true" /> : <Volume2 size={13} aria-hidden="true" />}
            {demoAudioBlocked ? "Enable Audio" : demoMuted ? "Unmute" : "Mute"}
          </button>
          <button type="button" className="pill-btn" onClick={handleStopDemo}>
            Stop Demo
          </button>
        </div>
      )}

      {/* Synced Story Running Banner (Hybrid Plan-then-Speak) */}
      {hybridRunning && !demoRunning && (
        <div
          className="floating-surface"
          style={{
            position: "fixed",
            top: 66,
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 46,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            flexWrap: "wrap",
            gap: 8,
            maxWidth: "calc(100vw - 24px)",
            padding: "7px 14px",
            borderRadius: 999,
            borderColor: "var(--secondary)"
          }}
        >
          <Sparkles size={14} color="var(--secondary)" aria-hidden="true" />
          <span style={{ fontSize: 12.5, fontWeight: 600 }}>Synced Story</span>
          <span style={{ fontSize: 12, color: "var(--ink-muted)" }}>
            {hybridPhase === "planning"
              ? "Planning storyboard…"
              : hybridPhase === "synthesizing"
                ? "Preparing voice…"
                : hybridBeatInfo
                  ? `Beat ${hybridBeatInfo.index + 1}/${hybridBeatInfo.total}`
                  : "Playing…"}
            {hybridVoiceLabel === "browser"
              ? " · Browser voice"
              : hybridVoiceLabel === "silent"
                ? " · Captions only"
                : hybridVoiceLabel === "neural" && hybridPhase === "playing"
                  ? " · Neural voice"
                  : ""}
          </span>
          <button
            type="button"
            className="pill-btn"
            aria-label={hybridMuted || hybridAudioBlocked ? "Unmute synced walkthrough" : "Mute synced walkthrough"}
            onClick={handleToggleHybridMute}
            style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
          >
            {hybridMuted || hybridAudioBlocked ? <VolumeX size={13} aria-hidden="true" /> : <Volume2 size={13} aria-hidden="true" />}
            {hybridAudioBlocked ? "Enable Audio" : hybridMuted ? "Unmute" : "Mute"}
          </button>
          <button
            type="button"
            className="pill-btn"
            onClick={() => {
              stopHybridPlayback();
              setStatusMsg("Stopped synced walkthrough");
            }}
          >
            Stop
          </button>
        </div>
      )}

      {/* Drop-Anything 1-Click Action Banner */}
      {droppedBanner && !demoRunning && !hybridRunning && (
        <div
          className="floating-surface"
          style={{
            position: "fixed",
            top: isForkMode ? 114 : 66,
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 45,
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "7px 12px",
            borderRadius: 999,
            flexWrap: "wrap"
          }}
        >
          <span style={{ fontSize: 12.5, fontWeight: 500 }}>
            Added <strong>{droppedBanner.names[0]}</strong>
            {droppedBanner.count > 1 ? ` (+${droppedBanner.count - 1})` : ""}
          </span>
          <button
            type="button"
            className="pill-btn accept"
            onClick={() => {
              const label = droppedBanner.names.join(", ");
              setDroppedBanner(null);
              setDrawerOpen(true);
              void sendAiMessage(
                `I just dropped ${label} onto the board. Read it from my sources, draw a clear visual concept map or diagram directly on the whiteboard, and teach it to me step by step like a human tutor.`
              );
            }}
          >
            <Sparkles size={12} aria-hidden="true" /> Teach me visually
          </button>
          <button
            type="button"
            className="pill-btn"
            onClick={() => {
              const label = droppedBanner.names.join(", ");
              setDroppedBanner(null);
              setDrawerOpen(true);
              void sendAiMessage(
                `I just dropped ${label} onto the board. Analyze it like a staff engineer, draw the architecture or flow on the board, circle weak spots in red, and propose improvements on the draft layer.`
              );
            }}
          >
            Critique this
          </button>
          <button type="button" className="tool-btn" aria-label="Dismiss file banner" onClick={() => setDroppedBanner(null)}>
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Subtle zero-clutter empty board whisper (disappears automatically on first element!) */}
      {(storeRef.current?.getElements().length ?? 0) === 0 && !demoRunning && (
        <div className="empty-whisper" aria-live="polite">
          <p className="empty-whisper-title">Blank canvas, ready when you are</p>
          <p className="empty-whisper-sub">Drop a PDF, notes, or code anywhere — or talk/type to think and draw live.</p>
          <div className="empty-whisper-actions">
            <button type="button" className="voice-orb" onClick={() => void toggleLiveVoice()}>
              <Mic size={14} aria-hidden="true" /> Start Voice
            </button>
            <button type="button" className="pill-btn accept" onClick={handleStartDemo}>
              <Sparkles size={13} aria-hidden="true" /> Watch Live Demo
            </button>
            <button type="button" className="pill-btn" onClick={() => setDrawerOpen(true)}>
              Open Teammate
            </button>
          </div>
        </div>
      )}

      <p role="status" className="sr-only">
        {statusMsg}
      </p>

      {/* Top minimal floating bar */}
      <header className="top-bar">
        <div className="top-cluster floating-surface">
          <button
            type="button"
            className="tool-btn"
            style={{ padding: 0, minInlineSize: 28, minBlockSize: 28 }}
            aria-label="Back to Main Dashboard"
            title="Back to Main Dashboard"
            onClick={goHomeDashboard}
          >
            <BrandMark size={26} />
          </button>
          <input
            className="board-title-input"
            value={title}
            aria-label="Board title"
            onChange={(e) => {
              setTitle(e.target.value);
              engineRef.current?.store.updateMeta({ title: e.target.value });
              registry.update(activeBoardId, { title: e.target.value });
            }}
          />
          <span className="status-pill sync">
            <span className="status-dot" aria-hidden="true" />
            {collabConnected ? "Live Sync" : sseConnected ? "Agent Ready" : "Local"}
          </span>
          <span className="status-pill byok hide-wide">
            {providerId === "modular-pipeline" ? "Local / Modular" : "Direct BYOK"}
          </span>
        </div>

        <nav className="mode-group floating-surface" aria-label="Workspace lens">
          {WORKSPACE_LENSES.map((lens) => (
            <button
              key={lens.id}
              type="button"
              aria-pressed={workspaceLens === lens.id}
              className="mode-btn"
              style={workspaceLens === lens.id ? { fontWeight: 700 } : undefined}
              onClick={() => selectWorkspaceLens(lens)}
            >
              {lens.label}
            </button>
          ))}
        </nav>

        <div className="top-cluster floating-surface">
          <button
            type="button"
            className="top-btn"
            title="Boards & Templates"
            onClick={() => {
              setBoards(registry.list());
              setBoardsOpen(true);
            }}
          >
            <FolderKanban size={15} aria-hidden="true" />
            Boards
          </button>
          <button
            type="button"
            className="top-btn"
            onClick={() => setShareOpen(true)}
          >
            <Users size={15} aria-hidden="true" />
            {peers.length > 0 ? `Share (${peers.length + 1})` : "Share"}
          </button>
          {devMode && (
            <button type="button" className="top-btn connect-accent" onClick={() => setConnectOpen(true)}>
              <Network size={15} aria-hidden="true" />
              Connect Apps
            </button>
          )}
          <button
            type="button"
            className="top-btn"
            aria-pressed={drawerOpen}
            onClick={() => setDrawerOpen((v) => !v)}
          >
            <PanelRight size={15} aria-hidden="true" />
            {sources.length > 0 ? `Teammate (${sources.length})` : "Teammate"}
          </button>
          <button
            type="button"
            className="tool-btn"
            aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
            title={theme === "dark" ? "Light mode" : "Dark mode"}
            onClick={() => {
              const next: BoardTheme = theme === "dark" ? "vellum" : "dark";
              setTheme(next);
              engineRef.current?.store.updateMeta({ theme: next });
            }}
          >
            {theme === "dark" ? <Sun size={15} aria-hidden="true" /> : <Moon size={15} aria-hidden="true" />}
          </button>
          <button
            type="button"
            className="tool-btn"
            aria-label="Keyboard shortcuts"
            title="Keyboard shortcuts (?)"
            onClick={() => setShortcutsOpen(true)}
          >
            <Keyboard size={15} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="tool-btn"
            aria-label="Settings"
            title="Settings & Export"
            onClick={() => setSettingsOpen(true)}
          >
            <Settings size={16} aria-hidden="true" />
          </button>
        </div>
      </header>

      {/* Nested Sub-Board Breadcrumbs */}
      {breadcrumbs.length > 1 && (
        <nav className="breadcrumb-bar floating-surface" aria-label="Board hierarchy">
          {breadcrumbs.map((b, i) => (
            <span key={b.id} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              {i > 0 && <ChevronRight size={13} color="var(--ink-muted)" aria-hidden="true" />}
              <button
                type="button"
                className={`crumb-btn ${i === breadcrumbs.length - 1 ? "current" : ""}`}
                onClick={() => switchBoard(b.id)}
              >
                {b.title}
              </button>
            </span>
          ))}
        </nav>
      )}

      {/* Selection Contextual Style Toolbar */}
      <SelectionToolbar
        selected={selectedElements}
        onPatch={(patch) => engineRef.current?.updateSelectedElements(patch)}
        onDuplicate={() => engineRef.current?.duplicateSelected()}
        onDelete={() => engineRef.current?.deleteSelected()}
        onBringForward={() => engineRef.current?.bringSelectedForward()}
        onSendBackward={() => engineRef.current?.sendSelectedBackward()}
        onAlign={(m) => {
          const n = engineRef.current?.alignSelected(m) ?? 0;
          if (n > 0) setStatusMsg(`Aligned ${n} elements (${m})`);
        }}
        onDistribute={(axis) => {
          const n = engineRef.current?.distributeSelected(axis) ?? 0;
          if (n > 0) setStatusMsg(`Distributed ${n} elements ${axis}ly`);
        }}
        onGroup={() => {
          if (engineRef.current?.groupSelected()) setStatusMsg("Grouped selected elements");
        }}
        onUngroup={() => {
          const n = engineRef.current?.ungroupSelected() ?? 0;
          if (n > 0) setStatusMsg(`Ungrouped ${n} elements`);
        }}
        onExportSelection={() => void handleExportPng(selectedIds)}
        onOpenComments={() => {
          if (selectedIds[0]) setCommentsTargetId((cur) => (cur === selectedIds[0] ? null : selectedIds[0]!));
        }}
        onAskAi={() => {
          setDrawerOpen(true);
          void sendAiMessage("Explain or improve the elements I just selected on the board.");
        }}
      />

      {/* Floating Point & Ask Deixis Pill above selected elements */}
      {selectedElements.length > 0 && !editing && engineRef.current && (() => {
        let minX = Infinity, minY = Infinity, maxX = -Infinity;
        for (const el of selectedElements) {
          if (el.x < minX) minX = el.x;
          if (el.y < minY) minY = el.y;
          if (el.x + el.w > maxX) maxX = el.x + el.w;
        }
        if (!Number.isFinite(minX)) return null;
        const screenPt = engineRef.current.worldToScreen((minX + maxX) / 2, minY);
        const firstLabel = selectedElements[0]?.text?.trim() || selectedElements[0]?.type || "selection";
        return (
          <PointAskPill
            x={screenPt.x}
            y={screenPt.y - 14}
            label={firstLabel}
            count={selectedElements.length}
            workspaceLens={workspaceLens}
            onAsk={(prompt) => {
              setDrawerOpen(true);
              void sendAiMessage(prompt);
            }}
          />
        );
      })()}

      {commentsTargetId && (() => {
        const target = engineRef.current?.store.getElement(commentsTargetId);
        if (!target) return null;
        return (
          <ElementCommentsPanel
            element={target}
            onAddComment={(text) => {
              engineRef.current?.addCommentToElement(target.id, text, localName || "You", "human");
            }}
            onToggleResolve={(cid) => engineRef.current?.toggleResolveComment(target.id, cid)}
            onClose={() => setCommentsTargetId(null)}
          />
        );
      })()}

      {showMinimap && !drawerOpen && engineRef.current && (
        <Minimap
          elements={engineRef.current.store.getElements()}
          camera={engineRef.current.getCamera()}
          viewportSize={{ w: typeof window !== "undefined" ? window.innerWidth : 1280, h: typeof window !== "undefined" ? window.innerHeight : 720 }}
          theme={theme}
          onJump={(wx, wy) => engineRef.current?.panToWorldCenter(wx, wy)}
        />
      )}

      {/* Floating Ghost Draft Proposal Pills (positioned cleanly BELOW box so text stays 100% readable) */}
      {proposals.map((group) => {
        const engine = engineRef.current;
        if (!engine) return null;
        const p = engine.worldToScreen(group.bbox[0], group.bbox[3] + 10);
        return (
          <div
            key={group.groupId}
            className="proposal-pills"
            style={{ left: Math.max(16, Math.min(window.innerWidth - 260, p.x)), top: Math.max(72, Math.min(window.innerHeight - 130, p.y)) }}
            role="group"
            aria-label={`Proposal: ${group.summary}`}
          >
            <button
              type="button"
              className="pill-btn accept"
              onClick={() => {
                engine.store.commitProposalGroup(group.groupId);
                setStatusMsg("Accepted AI proposal");
              }}
            >
              Accept
            </button>
            <button
              type="button"
              className="pill-btn"
              onClick={() => {
                setDrawerOpen(true);
                setStatusMsg("Type or speak how you'd like to tweak this proposal");
              }}
            >
              Tweak
            </button>
            <button
              type="button"
              className="pill-btn"
              onClick={() => {
                engine.store.discardProposalGroup(group.groupId);
                setStatusMsg("Dismissed AI proposal");
              }}
            >
              Dismiss
            </button>
          </div>
        );
      })}

      {/* Inline Double-Click Text Editor */}
      {editing && (
        <textarea
          className="inline-editor"
          autoFocus
          aria-label="Edit element text"
          value={editing.value}
          style={{ left: editing.x, top: editing.y, width: editing.w, height: editing.h }}
          onFocus={() => {
            editingCancelledRef.current = false;
          }}
          onChange={(e) => setEditing({ ...editing, value: e.target.value })}
          onBlur={commitInlineEdit}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              editingCancelledRef.current = true;
              setEditing(null);
            }
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              editingCancelledRef.current = false;
              commitInlineEdit();
            }
          }}
        />
      )}

      {/* Bottom dock + scrollable live captions */}
      <div className="bottom-region">
        {!drawerOpen && captionsExpanded && captions.length > 0 && (
          <section className="captions-card floating-surface" aria-label="Scrollable live captions">
            <div className="captions-head">
              <span>
                Live Captions ·{" "}
                {demoRunning
                  ? "Demo Voice"
                  : hybridRunning
                    ? "Synced Story"
                    : liveActive
                      ? "Voice Live"
                      : voiceReplyEnabled
                        ? "Text + Voice"
                        : "Text Only"}{" "}
                ({captions.length})
              </span>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                {audioBlocked && voiceReplyEnabled && (
                  <button
                    type="button"
                    className="pill-btn accept"
                    style={{ padding: "2px 8px", fontSize: 11 }}
                    onClick={() => {
                      ensurePlaybackQueue().unlock();
                      setAudioBlocked(false);
                    }}
                  >
                    Enable Audio
                  </button>
                )}
                <button
                  type="button"
                  className="tool-btn"
                  style={{ minBlockSize: 22, minInlineSize: 22, padding: 2 }}
                  aria-label="Collapse captions"
                  onClick={() => setCaptionsExpanded(false)}
                >
                  <ChevronDown size={14} aria-hidden="true" />
                </button>
              </div>
            </div>
            <div ref={captionsScrollRef} className="captions-scroll">
              {captions.map((c) => {
                const linkedIds = captionLinks[c.transcriptId] ?? [];
                return (
                  <div
                    key={c.transcriptId}
                    className={`caption-row${linkedIds.length > 0 ? " linked" : ""}`}
                    onClick={() => {
                      if (linkedIds.length > 0) engineRef.current?.spotlightElements(linkedIds);
                    }}
                    title={linkedIds.length > 0 ? `Click to highlight ${linkedIds.length} drawing(s) from this moment` : undefined}
                  >
                    <span className={`caption-source ${c.source}`}>
                      {c.source === "user" ? "You" : "Inkpair AI"}
                    </span>
                    <span className="caption-text">
                      {c.text}
                      {linkedIds.length > 0 && (
                        <span className="caption-link-badge">{linkedIds.length} ↗</span>
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        <div
          ref={toolbarRef}
          role="toolbar"
          {...({ focusgroup: "toolbar wrap" } as Record<string, string>)}
          aria-label="Whiteboard and voice controls"
          className="dock floating-surface"
        >
          <div className="tool-group" role="group" aria-label="Drawing tools">
            {toolButtons.map((tb) => (
              <button
                key={tb.id}
                type="button"
                className="tool-btn"
                aria-pressed={tool === tb.id}
                aria-label={tb.label}
                title={tb.label}
                onClick={() => engineRef.current?.setTool(tb.id)}
              >
                {tb.icon}
              </button>
            ))}
          </div>

          <span role="separator" aria-orientation="vertical" className="toolbar-sep" />

          <div className="tool-group" role="group" aria-label="History and view">
            <button
              type="button"
              className="tool-btn"
              aria-label="Undo"
              title="Undo (Ctrl+Z)"
              aria-disabled={!canUndo}
              onClick={() => canUndo && engineRef.current?.store.undo()}
            >
              <Undo2 size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="tool-btn"
              aria-label="Redo"
              title="Redo (Ctrl+Shift+Z)"
              aria-disabled={!canRedo}
              onClick={() => canRedo && engineRef.current?.store.redo()}
            >
              <Redo2 size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="tool-btn"
              aria-label="Insert image"
              title="Insert image or screenshot"
              onClick={() => imageInputRef.current?.click()}
            >
              <ImagePlus size={15} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="tool-btn"
              aria-label="Auto-tidy board layout"
              title="Auto-tidy flow layout (Ctrl+Shift+L)"
              onClick={() => {
                const moved = engineRef.current?.tidyBoard() ?? 0;
                setStatusMsg(moved > 0 ? `Auto-tidied ${moved} element(s)` : "Add two or more unlocked nodes to tidy");
              }}
            >
              <LayoutGrid size={15} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="tool-btn mono"
              aria-label="Reset zoom to fit board"
              title="Fit board"
              onClick={() => engineRef.current?.fitElements(undefined, 90)}
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              className="tool-btn"
              aria-pressed={defaultStyle === "sketchy"}
              title="Toggle Sketchy / Crisp style"
              onClick={() => {
                const next: RenderStyle = defaultStyle === "sketchy" ? "crisp" : "sketchy";
                setDefaultStyle(next);
                engineRef.current?.store.updateMeta({ defaultStyle: next });
              }}
            >
              <Wand2 size={14} aria-hidden="true" />
              <span className="hide-narrow">{defaultStyle === "sketchy" ? "Sketchy" : "Crisp"}</span>
            </button>
          </div>

          <span role="separator" aria-orientation="vertical" className="toolbar-sep" />

          <div className="tool-group" role="group" aria-label="Live voice">
            {!drawerOpen && !captionsExpanded && captions.length > 0 && (
              <button
                type="button"
                className="tool-btn"
                aria-label="Expand captions"
                title="Expand captions"
                onClick={() => setCaptionsExpanded(true)}
              >
                <ChevronUp size={15} aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              className="tool-btn"
              aria-pressed={voiceReplyEnabled}
              aria-label={voiceReplyEnabled ? "Mute AI voice replies" : "Enable AI voice replies"}
              title={voiceReplyEnabled ? "AI voice replies On (text + voice)" : "AI voice replies Muted (text only)"}
              onClick={() => {
                ensurePlaybackQueue().unlock();
                setVoiceReplyEnabled((v) => !v);
              }}
            >
              {voiceReplyEnabled ? <Volume2 size={14} aria-hidden="true" /> : <VolumeX size={14} aria-hidden="true" />}
            </button>
            <button
              type="button"
              className="tool-btn"
              aria-pressed={visionEnabled}
              title="Toggle vision snapshots (off by default)"
              onClick={toggleVision}
            >
              {visionEnabled ? <Eye size={14} aria-hidden="true" /> : <EyeOff size={14} aria-hidden="true" />}
              <span className="hide-narrow">{visionEnabled ? "Vision On" : "Vision Off"}</span>
            </button>
            <button
              type="button"
              className={`voice-orb ${liveActive ? "live" : ""}`}
              onClick={() => void toggleLiveVoice()}
            >
              <Mic size={15} aria-hidden="true" />
              {liveActive ? (
                <>
                  <span className="mic-eq" aria-hidden="true">
                    <span style={{ transform: `scaleY(${0.28 + micLevel * 0.72})` }} />
                    <span style={{ transform: `scaleY(${0.35 + micLevel * 0.65})` }} />
                    <span style={{ transform: `scaleY(${0.22 + micLevel * 0.78})` }} />
                  </span>
                  {etiquette === "ptt" ? "PTT" : "Live · Stop"}
                </>
              ) : (
                "Live"
              )}
            </button>
          </div>
        </div>
      </div>

      {/* Collapsible Teammate Drawer */}
      <TeammateDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        liveActive={liveActive}
        voiceReplyEnabled={voiceReplyEnabled}
        micLevel={micLevel}
        pttActive={etiquette === "ptt" || etiquette === "ask_only"}
        aiBusy={aiBusy}
        aiStateLabel={aiStateLabel}
        visionEnabled={visionEnabled}
        modeId={modeId}
        responseStyle={responseStyle}
        replyMode={replyMode}
        providerId={providerId}
        hasBoardElements={(storeRef.current?.getElements().length ?? 0) > 0}
        captions={captions}
        trace={trace}
        memory={memory}
        waitingPrompt={waitingPrompt}
        lastError={lastAiError}
        onToggleLive={() => void toggleLiveVoice()}
        onToggleVoiceReply={() => {
          ensurePlaybackQueue().unlock();
          setVoiceReplyEnabled((v) => !v);
        }}
        onToggleVision={toggleVision}
        onInterrupt={() => {
          stopHybridPlayback();
          playbackRef.current?.flush();
          if (engineRef.current) {
            engineRef.current.suppressAutoFrame = false;
          }
          queueRef.current?.interrupt();
          setAiBusy(false);
          setAiStateLabel("Interrupted");
        }}
        onFocusElement={(id) => {
          engineRef.current?.selectIds([id]);
          engineRef.current?.fitElements([id], 180, true);
        }}
        onHighlightCaption={(transcriptId) => {
          const ids = captionLinks[transcriptId] ?? [];
          if (ids.length > 0) engineRef.current?.spotlightElements(ids);
        }}
        onUndoLastAiTurn={() => {
          const removed = engineRef.current?.store.undoAiTurn() ?? 0;
          setStatusMsg(removed > 0 ? `Removed ${removed} element(s) from last AI turn` : "No AI turn elements to undo");
        }}
        captionLinks={captionLinks}
        onModeChange={(m) => {
          setModeId(m);
          engineRef.current?.store.updateMeta({ modeId: m });
          registry.update(activeBoardId, { modeId: m });
        }}
        onResponseStyleChange={setResponseStyle}
        onReplyModeChange={setReplyMode}
        onWalkThroughBoard={() => {
          void sendAiMessage(
            "Walk me through what's on this board step by step like a human teammate. Spotlight key ideas, trace arrows, circle any bottlenecks in red, and add a crisp takeaway decision at the end.",
            { forceSynced: true }
          );
        }}
        onSendMessage={(txt) => void sendAiMessage(txt)}
        onTriggerCheckpoint={() => {
          setWaitingPrompt("Sketch your answer directly on the board, then click Done.");
          engineRef.current?.setTool("pen");
          setStatusMsg("Socratic checkpoint active — pen selected");
        }}
        onSubmitCheckpoint={() => {
          const prompt = waitingPrompt;
          setWaitingPrompt(null);
          void sendAiMessage(`I finished sketching my answer for: "${prompt}". Please check my drawing and give concise feedback.`);
        }}
        onAddMemory={(kind, text) => {
          engineRef.current?.store.addMemory(
            {
              id: `mem_${Date.now()}`,
              kind,
              text,
              relatedElementIds: selectedIds,
              author: { kind: "human", peerId: "local-user", displayName: "You" },
              createdAt: Date.now()
            },
            HUMAN_ORIGIN
          );
        }}
        onDeleteMemory={(id) => engineRef.current?.store.removeMemory(id)}
        sources={sources}
        onAddSources={(items) => {
          setSources((prev) => {
            const next = [...prev, ...items];
            sourcesRef.current = next;
            void saveBoardSources(activeBoardId, next);
            return next;
          });
        }}
        onRemoveSource={(id) => {
          setSources((prev) => {
            const next = prev.filter((s) => s.id !== id);
            sourcesRef.current = next;
            void saveBoardSources(activeBoardId, next);
            return next;
          });
        }}
        onInsertImageToBoard={(dataUrl, name) => {
          engineRef.current?.insertImageDataUrl(dataUrl);
          setStatusMsg(`Placed "${name}" on board`);
        }}
        onStatus={setStatusMsg}
        workspaceLens={workspaceLens}
        onExportAdr={handleExportAdr}
        onExportStudySheet={handleExportStudySheet}
      />

      {/* Right-click context menu */}
      <ContextMenu
        menu={ctxMenu}
        onClose={() => setCtxMenu(null)}
        onAskAi={() => {
          setDrawerOpen(true);
          void sendAiMessage("Look at the element I right-clicked and explain or suggest improvements.");
        }}
        onDuplicate={() => engineRef.current?.duplicateSelected()}
        onDelete={() => engineRef.current?.deleteSelected()}
        onToggleLock={() => {
          const el = selectedElements[0];
          if (el) engineRef.current?.updateSelectedElements({ locked: !el.locked });
        }}
        onBringForward={() => engineRef.current?.bringSelectedForward()}
        onSendBackward={() => engineRef.current?.sendSelectedBackward()}
        onFitBoard={() => engineRef.current?.fitElements(undefined, 90)}
        onCreateSubBoard={() => {
          const created = registry.create({ title: "Sub-Board", modeId, template: "blank", parentBoardId: activeBoardId });
          setBoards(registry.list());
          engineRef.current?.setTool("subboard_portal");
          switchBoard(created.id);
        }}
      />

      {/* Modals */}
      <BoardsModal
        open={boardsOpen}
        onClose={() => setBoardsOpen(false)}
        boards={boards}
        activeBoardId={activeBoardId}
        onSelectBoard={switchBoard}
        onCreateBoard={(t, m, tpl) => {
          const created = registry.create({ title: t, modeId: m, template: tpl });
          setBoards(registry.list());
          switchBoard(created.id);
        }}
        onDeleteBoard={(id) => {
          registry.remove(id);
          const nextList = registry.list();
          setBoards(nextList);
          if (id === activeBoardId && nextList[0]) switchBoard(nextList[0].id);
        }}
        onImportBundle={() => void handleImportBundle()}
      />

      <ConnectModal
        open={connectOpen}
        onClose={() => setConnectOpen(false)}
        platform={platform}
        roomId={activeBoardId}
        activeProvider={providerId}
        voicePrefs={voicePrefs}
        onVoicePrefsChange={setVoicePrefs}
        onSelectProvider={(id) => {
          setProviderId(id);
          setStatusMsg(`Switched provider to ${id}`);
        }}
        modularConfig={modularCfg}
        onModularConfigChange={(cfg) => {
          setModularCfg(cfg);
          void platform.secrets.set("modular_cfg", JSON.stringify(cfg));
        }}
        onCopyBoardPack={handleCopyBoardPack}
        onApplyActions={(actions) => {
          for (const a of actions) queueRef.current?.enqueue(a);
        }}
        onStatus={setStatusMsg}
      />

      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        theme={theme}
        gridStyle={gridStyle}
        defaultStyle={defaultStyle}
        etiquette={etiquette}
        markerSfxEnabled={markerSfxEnabled}
        onThemeChange={(t) => {
          setTheme(t);
          engineRef.current?.store.updateMeta({ theme: t });
        }}
        onGridChange={(g) => {
          setGridStyle(g);
          engineRef.current?.store.updateMeta({ gridStyle: g });
        }}
        onDefaultStyleChange={(s) => {
          setDefaultStyle(s);
          engineRef.current?.store.updateMeta({ defaultStyle: s });
        }}
        onEtiquetteChange={setEtiquette}
        onMarkerSfxChange={setMarkerSfxEnabled}
        devMode={devMode}
        onDevModeChange={setDevMode}
        onExportPng={() => void handleExportPng()}
        onExportSvg={handleExportSvg}
        onExportMarkdown={handleExportMarkdown}
        onExportAdr={handleExportAdr}
        onExportStudySheet={handleExportStudySheet}
        onExportBundle={handleExportBundle}
        onImportBundle={() => void handleImportBundle()}
        onClearBoard={handleClearBoard}
      />

      <ShareModal
        open={shareOpen}
        onClose={() => setShareOpen(false)}
        roomId={activeBoardId}
        boardTitle={title}
        collabConnected={collabConnected}
        peers={peers}
        localName={localName}
        onLocalNameChange={setLocalName}
        onStatus={setStatusMsg}
        devMode={devMode}
        onExportAdr={handleExportAdr}
        onExportStudySheet={handleExportStudySheet}
      />

      <ShortcutsModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />

      <CommandPalette
        open={commandOpen}
        onClose={() => setCommandOpen(false)}
        items={
          [
            { id: "tidy-lr", group: "Layout", label: "Auto-Tidy Left to Right", shortcut: "Ctrl+Shift+L", run: () => { const n = engineRef.current?.tidyBoard("LR") ?? 0; setStatusMsg(n > 0 ? `Auto-tidied ${n} element(s) (LR)` : "Nothing to tidy"); } },
            { id: "tidy-tb", group: "Layout", label: "Auto-Tidy Top to Bottom", run: () => { const n = engineRef.current?.tidyBoard("TB") ?? 0; setStatusMsg(n > 0 ? `Auto-tidied ${n} element(s) (TB)` : "Nothing to tidy"); } },
            { id: "fit", group: "View", label: "Fit Board to View", run: () => engineRef.current?.fitElements(undefined, 96, true) },
            { id: "minimap", group: "View", label: showMinimap ? "Hide Minimap" : "Show Minimap", run: () => setShowMinimap((v) => !v) },
            { id: "undo-ai", group: "AI", label: "Undo Last AI Turn", run: () => { const n = storeRef.current?.undoAiTurn() ?? 0; setStatusMsg(n > 0 ? `Removed ${n} element(s) from last AI turn` : "No AI turn to undo"); } },
            { id: "drawer", group: "AI", label: drawerOpen ? "Close Teammate Panel" : "Open Teammate Panel", run: () => setDrawerOpen((v) => !v) },
            { id: "theme-dark", group: "Theme", label: "Theme: Dark", run: () => { setTheme("dark"); engineRef.current?.store.updateMeta({ theme: "dark" }); } },
            { id: "theme-vellum", group: "Theme", label: "Theme: Sunlit Vellum", run: () => { setTheme("vellum"); engineRef.current?.store.updateMeta({ theme: "vellum" }); } },
            { id: "theme-paper", group: "Theme", label: "Theme: Crisp Paper", run: () => { setTheme("paper"); engineRef.current?.store.updateMeta({ theme: "paper" }); } },
            { id: "theme-blue", group: "Theme", label: "Theme: Blueprint", run: () => { setTheme("blueprint"); engineRef.current?.store.updateMeta({ theme: "blueprint" }); } },
            ...(["tutor", "architect", "facilitator", "co-thinker", "explorer"] as const).map((m) => ({
              id: `mode-${m}`,
              group: "Mode",
              label: `Switch Mode: ${BUILTIN_MODE_PACKS[m].name}`,
              keywords: BUILTIN_MODE_PACKS[m].audience,
              run: () => {
                setModeId(m);
                engineRef.current?.store.updateMeta({ modeId: m });
                registry.update(activeBoardId, { modeId: m });
                setStatusMsg(`Mode set to ${BUILTIN_MODE_PACKS[m].name}`);
              }
            })),
            ...BOARD_TEMPLATE_CATALOG.map((tpl) => ({
              id: `tpl-${tpl.id}`,
              group: "Template",
              label: `New Board: ${tpl.title}`,
              keywords: `${tpl.category} ${tpl.description}`,
              run: () => {
                const created = registry.create({ title: tpl.id === "blank" ? "Untitled Board" : tpl.title, modeId: tpl.modeId, template: tpl.id });
                setBoards(registry.list());
                switchBoard(created.id);
              }
            })),
            { id: "imp", group: "File", label: "Import .wb or .excalidraw", run: () => void handleImportBundle() },
            { id: "exp-png", group: "Export", label: "Export 2× PNG", run: () => void handleExportPng() },
            { id: "exp-svg", group: "Export", label: "Export Theme-Aware SVG", run: handleExportSvg },
            { id: "exp-pdf", group: "Export", label: "Printable Study / Plan Sheet (PDF)", run: handleExportPrintPdf },
            { id: "exp-study", group: "Export", label: "Export Student Study Sheet (.md)", run: handleExportStudySheet },
            { id: "exp-adr", group: "Export", label: "Export Architecture Decision Record (ADR .md)", run: handleExportAdr },
            { id: "exp-md", group: "Export", label: "Export Markdown + Mermaid", run: handleExportMarkdown },
            { id: "exp-wb", group: "Export", label: "Export Portable .wb Bundle (+Sources)", run: handleExportBundle },
            { id: "demo", group: "AI", label: "Watch Live Zero-Key AI Demo", run: handleStartDemo },
            { id: "share", group: "Collab", label: "Share & Invite / Forkable Link", run: () => setShareOpen(true) },
            { id: "keys", group: "Help", label: "Keyboard Shortcuts", shortcut: "?", run: () => setShortcutsOpen(true) }
          ] satisfies CommandPaletteItem[]
        }
      />
    </div>
  );
}
