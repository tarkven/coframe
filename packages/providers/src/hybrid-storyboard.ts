import { base64ToBytes, mapToolCallToAction } from "@inkpair/ai-core";
import type { BoardAction, ModeId } from "@inkpair/schema";
import type { ModularPipelineConfig } from "./modular-pipeline.js";

/** Tool names allowed inside a Hybrid Plan-then-Speak storyboard. */
export const STORYBOARD_TOOL_NAMES = [
  "cursor_move",
  "attention_point",
  "attention_circle_highlight",
  "attention_laser_sweep",
  "attention_spotlight",
  "attention_walk_edge",
  "camera_pan_to",
  "diagram_create",
  "diagram_illustration",
  "node_create",
  "node_update",
  "node_move",
  "edge_connect",
  "sketch_freehand_path",
  "frame_group",
  "annotation_mark",
  "element_erase",
  "proposal_begin",
  "proposal_commit",
  "proposal_discard",
  "teaching_ask_and_wait",
  "teaching_checkpoint",
  "memory_record",
  "board_tidy"
] as const;

export type StoryboardToolName = (typeof STORYBOARD_TOOL_NAMES)[number];

const STORYBOARD_TOOL_SET = new Set<string>(STORYBOARD_TOOL_NAMES);

export interface HybridStoryboardStep {
  cue?: string;
  at?: number;
  tool: StoryboardToolName;
  durationMs?: number;
  args: Record<string, unknown>;
}

export interface HybridStoryboardBeat {
  caption: string;
  style?: string;
  steps: HybridStoryboardStep[];
}

export interface HybridStoryboard {
  title: string;
  beats: HybridStoryboardBeat[];
}

function parseStep(raw: unknown, beatIdx: number, stepIdx: number): { ok: true; data: HybridStoryboardStep } | { ok: false; message: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: `Beat ${beatIdx + 1} step ${stepIdx + 1} must be an object` };
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.tool !== "string" || !STORYBOARD_TOOL_SET.has(obj.tool)) {
    return { ok: false, message: `Beat ${beatIdx + 1} step ${stepIdx + 1} has unsupported tool "${String(obj.tool)}"` };
  }
  let args: Record<string, unknown> = {};
  if (obj.args && typeof obj.args === "object" && !Array.isArray(obj.args)) {
    args = obj.args as Record<string, unknown>;
  } else if (typeof obj.argsJson === "string" && obj.argsJson.trim()) {
    try {
      const parsed = JSON.parse(extractJsonObject(obj.argsJson) || obj.argsJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        args = parsed as Record<string, unknown>;
      }
    } catch {
      args = {};
    }
  }
  const at =
    typeof obj.at === "number" && Number.isFinite(obj.at)
      ? Math.max(0, Math.min(1, obj.at))
      : undefined;
  const durationMs =
    typeof obj.durationMs === "number" && Number.isFinite(obj.durationMs)
      ? Math.max(80, Math.min(8000, obj.durationMs))
      : undefined;
  return {
    ok: true,
    data: {
      cue: typeof obj.cue === "string" && obj.cue.trim() ? obj.cue.trim() : undefined,
      at,
      tool: obj.tool as StoryboardToolName,
      durationMs,
      args
    }
  };
}

/** Validates and normalizes raw storyboard JSON (supports both `caption`/`speak` and `args`/`argsJson`). */
export const HybridStoryboardSchema = {
  safeParse(input: unknown): { success: true; data: HybridStoryboard } | { success: false; error: { issues: Array<{ message: string }> } } {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return { success: false, error: { issues: [{ message: "Storyboard must be a JSON object" }] } };
    }
    const obj = input as Record<string, unknown>;
    const rawTitle = typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : "Guided Walkthrough";
    const title = rawTitle.slice(0, 120);
    if (!Array.isArray(obj.beats) || obj.beats.length === 0) {
      return { success: false, error: { issues: [{ message: "Storyboard must include at least one beat" }] } };
    }
    const beats: HybridStoryboardBeat[] = [];
    for (let i = 0; i < Math.min(obj.beats.length, 8); i++) {
      const rawBeat = obj.beats[i];
      if (!rawBeat || typeof rawBeat !== "object" || Array.isArray(rawBeat)) {
        return { success: false, error: { issues: [{ message: `Beat ${i + 1} must be an object` }] } };
      }
      const b = rawBeat as Record<string, unknown>;
      const caption = (
        typeof b.caption === "string" ? b.caption : typeof b.speak === "string" ? b.speak : ""
      ).trim();
      if (!caption) {
        return { success: false, error: { issues: [{ message: `Beat ${i + 1} must include a spoken caption` }] } };
      }
      const steps: HybridStoryboardStep[] = [];
      const rawSteps = Array.isArray(b.steps) ? b.steps.slice(0, 12) : [];
      for (let s = 0; s < rawSteps.length; s++) {
        const res = parseStep(rawSteps[s], i, s);
        if (res.ok) steps.push(res.data);
      }
      beats.push({
        caption,
        style: typeof b.style === "string" && b.style.trim() ? b.style.trim() : undefined,
        steps
      });
    }
    return { success: true, data: { title, beats } };
  },
  parse(input: unknown): HybridStoryboard {
    const res = this.safeParse(input);
    if (!res.success) {
      throw new Error(res.error.issues[0]?.message ?? "Invalid storyboard");
    }
    return res.data;
  }
};

export type HybridProviderKind = "gemini" | "openai" | "modular";

export interface PlanHybridStoryboardOptions {
  provider: HybridProviderKind;
  prompt: string;
  modeId: ModeId;
  responseStyle: "concise" | "balanced" | "deep";
  boardTitle?: string;
  sceneSummary?: string;
  memorySummary?: string;
  sourcesSummary?: string;
  deicticSummary?: string;
  apiKey?: string;
  modularConfig?: ModularPipelineConfig;
  signal?: AbortSignal;
}

export interface SynthesizeBeatAudioOptions {
  provider: HybridProviderKind;
  text: string;
  style?: string;
  voice?: string;
  apiKey?: string;
  modularConfig?: ModularPipelineConfig;
  signal?: AbortSignal;
}

export interface SynthesizedBeatAudio {
  url: string;
  durationSec: number;
  mimeType: string;
  source: "neural";
  revoke: () => void;
}

export interface StoryboardActionResult {
  ok: boolean;
  elementId?: string;
  nodeIds?: Record<string, string>;
  edgeIds?: string[];
  bounds?: { x: number; y: number; w: number; h: number };
}

export interface RunHybridStoryboardOptions {
  storyboard: HybridStoryboard;
  provider: HybridProviderKind;
  apiKey?: string;
  voice?: string;
  modularConfig?: ModularPipelineConfig;
  audioElement?: HTMLAudioElement | null;
  voiceEnabled?: boolean;
  isMuted?: () => boolean;
  isCancelled: () => boolean;
  /** Runs one mapped BoardAction on the canvas and returns resolved element/node IDs. */
  executeAction: (action: BoardAction) => Promise<StoryboardActionResult | undefined>;
  /** Called right when each beat starts speaking so captions and transcript links stay synced. */
  onBeatStart?: (info: { index: number; total: number; caption: string }) => void;
  /** Called after each step executes with newly created/affected element IDs and optional bounds (useful for calm viewport checks). */
  onStepElements?: (
    elementIds: string[],
    beatIndex: number,
    bounds?: { x: number; y: number; w: number; h: number }
  ) => void;
  /** Called right after all steps inside a beat execute. */
  onBeatElements?: (elementIds: string[], beatIndex: number) => void;
  /** Called whenever speaking begins/stops so the AI cursor halo tracks speech accurately. */
  onSpeakingChange?: (speaking: boolean) => void;
  /** Called once if the browser blocks audio autoplay. */
  onAudioBlocked?: () => void;
  /** Called if neural TTS fails and playback falls back gracefully to browser or visual clock. */
  onVoiceFallback?: (mode: "browser" | "silent", reason: string) => void;
  /** Called while pre-fetching the next beat's audio if needed. */
  onSynthesizingChange?: (synthesizing: boolean, beatIndex: number) => void;
  /** Registers an immediate synchronous abort hook. */
  registerStop?: (stop: (() => void) | null) => void;
  /** Optional custom TTS synthesizer (great for tests). */
  synthesizeAudio?: (beat: HybridStoryboardBeat, signal: AbortSignal) => Promise<SynthesizedBeatAudio | null>;
}

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "from", "into", "that", "this", "then", "have", "will", "your",
  "here", "next", "lets", "just", "over", "each", "also", "when", "what", "make", "like", "right"
]);

/** Valid prebuilt studio voices documented for Gemini 3.8 TTS. */
const GEMINI_TTS_STUDIO_VOICES = new Set([
  "Zephyr", "Puck", "Charon", "Kore", "Fenrir", "Leda", "Orus", "Aoede", "Callirrhoe", "Autonoe",
  "Enceladus", "Iapetus", "Umbriel", "Algieba", "Despina", "Erinome", "Algenib", "Rasalgethi",
  "Laomedeia", "Achernar", "Alnilam", "Schedar", "Gacrux", "Pulcherrima", "Achird",
  "Zubenelgenubi", "Vindemiatrix", "Sadachbia", "Sadaltager", "Sulafat"
]);

/** Maps Gemini Live preset voices (e.g. default `Fola`) onto guaranteed prebuilt Gemini 3.8 TTS studio voices. */
export function resolveGeminiTtsVoice(voice?: string): string {
  const clean = (voice ?? "").trim();
  if (GEMINI_TTS_STUDIO_VOICES.has(clean)) return clean;
  // Default warm narrator voice matching Inkpair's friendly tone
  return "Sulafat";
}

/**
 * Extracts the first balanced JSON object from raw LLM text, cleanly stripping `<think>...</think>`
 * blocks, markdown code fences, or stray intro/outro prose.
 */
export function extractJsonObject(raw: string): string {
  const withoutThink = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const fenced = withoutThink.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim() ?? withoutThink;

  const start = candidate.indexOf("{");
  if (start === -1) return "";

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < candidate.length; i++) {
    const ch = candidate[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        inString = false;
      }
      continue;
    }
    if (ch === "\"") {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return candidate.slice(start, i + 1);
      }
    }
  }
  return candidate.slice(start);
}

/**
 * Wraps headerless 16-bit signed LE mono PCM (`audio/l16`) inside a valid 44-byte RIFF/WAVE container
 * so every browser `<audio>` element can play it natively without `NotSupportedError`.
 */
export function wrapPcm16AsWav(pcmBytes: Uint8Array, sampleRate = 24_000): Uint8Array {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const dataSize = pcmBytes.byteLength;
  const out = new Uint8Array(44 + dataSize);
  const view = new DataView(out.buffer);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) out[offset + i] = s.charCodeAt(i);
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeStr(36, "data");
  view.setUint32(40, dataSize, true);
  out.set(pcmBytes, 44);
  return out;
}

function createTimeoutSignal(
  parent: AbortSignal | undefined,
  timeoutMs: number
): { signal: AbortSignal; cleanup: () => void } {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new DOMException("Timed out", "AbortError")), timeoutMs);
  const onParentAbort = () => ctrl.abort(parent?.reason);
  if (parent) {
    if (parent.aborted) {
      clearTimeout(timer);
      ctrl.abort(parent.reason);
    } else {
      parent.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  return {
    signal: ctrl.signal,
    cleanup: () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
    }
  };
}

/**
 * Parses duration (seconds) synchronously from a RIFF/WAVE binary header (Gemini 3.8 TTS unary default).
 * Returns `null` for non-WAV buffers (e.g. MP3) or malformed headers.
 */
export function parseWavDurationSec(bytes: Uint8Array): number | null {
  if (bytes.byteLength < 44) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (offset: number, len: number) =>
    String.fromCharCode(...bytes.subarray(offset, offset + len));
  if (ascii(0, 4) !== "RIFF" || ascii(8, 4) !== "WAVE") return null;

  let byteRate = 0;
  let dataSize = 0;
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const id = ascii(offset, 4);
    const size = view.getUint32(offset + 4, true);
    const payloadStart = offset + 8;
    if (id === "fmt " && size >= 16 && payloadStart + 12 <= bytes.byteLength) {
      byteRate = view.getUint32(payloadStart + 8, true);
    } else if (id === "data") {
      dataSize = Math.min(size, bytes.byteLength - payloadStart);
      break;
    }
    offset = payloadStart + size + (size % 2);
  }
  if (!byteRate || !dataSize) return null;
  const duration = dataSize / byteRate;
  return Number.isFinite(duration) && duration > 0 && duration < 600 ? duration : null;
}

/** Speech-weighted character score accounting for natural pauses at commas, colons, dashes, and periods. */
export function computeSpeechWeight(text: string): number {
  let weight = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "." || ch === "!" || ch === "?") {
      weight += 3.4;
    } else if (ch === "," || ch === ";" || ch === ":") {
      weight += 1.9;
    } else if (ch === "—" || ch === "–") {
      weight += 2.1;
    } else if (/\s/.test(ch)) {
      weight += 0.35;
    } else {
      weight += 1.0;
    }
  }
  return weight;
}

/** Estimates natural speaking duration (seconds) from a caption when hardware audio metadata isn't available yet. */
export function estimateSpeechDurationSec(caption: string): number {
  const words = caption.trim().split(/\s+/).filter(Boolean).length;
  const pauseCount = (caption.match(/[,;:.!?—–]/g) ?? []).length;
  return Math.max(2.2, Math.min(28, words / 2.65 + pauseCount * 0.22 + 0.35));
}

/** Finds the character index inside `caption` where a cue phrase starts (exact, then significant keyword). */
export function findCueCharIndex(caption: string, cue?: string): number {
  if (!cue) return -1;
  const lowerCap = caption.toLowerCase();
  const cleanCue = cue.trim().toLowerCase();
  if (!cleanCue) return -1;
  const exact = lowerCap.indexOf(cleanCue);
  if (exact >= 0) return exact;

  // Fallback to longest meaningful keyword inside the cue
  const tokens = cleanCue
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t))
    .sort((a, b) => b.length - a.length);
  for (const tok of tokens) {
    const idx = lowerCap.indexOf(tok);
    if (idx >= 0) return idx;
  }
  return -1;
}

/**
 * Computes the normalized spoken progress ratio (0..0.96) for a storyboard step using
 * punctuation-weighted text offsets so cues land tightly on the spoken words.
 */
export function computePhraseCueRatio(
  caption: string,
  cue?: string,
  fallbackAt?: number,
  stepIndex = 0,
  totalSteps = 1
): number {
  const idx = findCueCharIndex(caption, cue);
  if (idx >= 0) {
    const totalW = Math.max(1, computeSpeechWeight(caption));
    const prefixW = computeSpeechWeight(caption.slice(0, idx));
    return Math.max(0, Math.min(0.96, prefixW / totalW));
  }
  if (typeof fallbackAt === "number" && Number.isFinite(fallbackAt)) {
    return Math.max(0, Math.min(0.96, fallbackAt));
  }
  if (totalSteps <= 1) return 0.06;
  return Math.max(0, Math.min(0.88, (stepIndex / totalSteps) * 0.86));
}

/**
 * Converts a storyboard step's cue into a target playback second on the beat's audio timeline,
 * subtracting a small pen-anticipation lead (`leadSec`) so the hand starts moving just before the word.
 */
export function computeCueTimeSec(
  caption: string,
  durationSec: number,
  cue?: string,
  fallbackAt?: number,
  stepIndex = 0,
  totalSteps = 1,
  leadSec = 0.16
): number {
  const safeDur = Math.max(0.5, Number.isFinite(durationSec) ? durationSec : estimateSpeechDurationSec(caption));
  const ratio = computePhraseCueRatio(caption, cue, fallbackAt, stepIndex, totalSteps);
  return Math.max(0, Math.min(safeDur - 0.15, ratio * safeDur - leadSec));
}

/**
 * Resolves storyboard-local node/edge aliases (`"client"`, `"api"`, `"cache"`) to real
 * namespaced element IDs created on the board, while preserving references to pre-existing board IDs.
 */
export function resolveStoryboardActionIds(
  tool: string,
  args: Record<string, unknown>,
  idMap: Map<string, string>,
  turnTag: string
): { resolvedArgs: Record<string, unknown>; localId?: string; createdId?: string } {
  const out: Record<string, unknown> = { ...args };
  const mapRef = (val: unknown): unknown => {
    if (typeof val !== "string") return val;
    return idMap.get(val) ?? val;
  };
  const mapArray = (val: unknown): unknown => {
    if (!Array.isArray(val)) return val;
    return val.map((item) => (typeof item === "string" ? (idMap.get(item) ?? item) : item));
  };

  let localId: string | undefined;
  let createdId: string | undefined;

  const isCreator =
    tool === "node_create" ||
    tool === "edge_connect" ||
    tool === "frame_group" ||
    tool === "annotation_mark" ||
    tool === "diagram_illustration";

  if (isCreator && typeof out.id === "string" && out.id.trim()) {
    localId = out.id.trim();
    const safeLocal = localId.replace(/[^a-zA-Z0-9_-]/g, "_");
    createdId = `sb_${turnTag}_${safeLocal}`;
    idMap.set(localId, createdId);
    out.id = createdId;
  }

  for (const key of ["anchorId", "fromId", "toId", "targetId", "edgeId"]) {
    if (key in out) out[key] = mapRef(out[key]);
  }
  for (const key of ["targetIds", "elementIds"]) {
    if (key in out) out[key] = mapArray(out[key]);
  }
  if (!isCreator && "id" in out) {
    out.id = mapRef(out.id);
  }
  if (tool === "diagram_create" && typeof out.anchorId === "string") {
    out.anchorId = mapRef(out.anchorId);
  }

  return { resolvedArgs: out, localId, createdId };
}

/** Extracts text output cleanly from Gemini Interactions REST responses (supports both `steps[]` and `output_text`). */
export function extractGeminiInteractionText(json: unknown): string {
  if (!json || typeof json !== "object") return "";
  const obj = json as {
    output_text?: unknown;
    outputs?: Array<{ text?: unknown }>;
    steps?: Array<{ type?: string; content?: Array<{ type?: string; text?: unknown }> }>;
  };
  if (typeof obj.output_text === "string" && obj.output_text.trim()) {
    return obj.output_text;
  }
  if (Array.isArray(obj.steps)) {
    const texts: string[] = [];
    for (const step of obj.steps) {
      if (step.type !== "model_output" || !Array.isArray(step.content)) continue;
      for (const part of step.content) {
        if (part.type === "text" && typeof part.text === "string") texts.push(part.text);
      }
    }
    if (texts.length > 0) return texts.join("");
  }
  if (Array.isArray(obj.outputs)) {
    const last = obj.outputs[obj.outputs.length - 1];
    if (typeof last?.text === "string") return last.text;
  }
  return "";
}

/** Extracts base64 audio payload cleanly from Gemini 3.8 TTS Interactions REST responses. */
export function extractGeminiInteractionAudio(
  json: unknown
): { base64: string; mimeType: string } | null {
  if (!json || typeof json !== "object") return null;
  const obj = json as {
    output_audio?: { data?: unknown; mime_type?: unknown };
    steps?: Array<{ type?: string; content?: Array<{ type?: string; data?: unknown; mime_type?: unknown }> }>;
  };
  if (typeof obj.output_audio?.data === "string" && obj.output_audio.data.trim()) {
    return {
      base64: obj.output_audio.data,
      mimeType: typeof obj.output_audio.mime_type === "string" ? obj.output_audio.mime_type : "audio/wav"
    };
  }
  if (Array.isArray(obj.steps)) {
    for (let i = obj.steps.length - 1; i >= 0; i--) {
      const step = obj.steps[i];
      if (step?.type !== "model_output" || !Array.isArray(step.content)) continue;
      for (let j = step.content.length - 1; j >= 0; j--) {
        const part = step.content[j];
        if (part?.type === "audio" && typeof part.data === "string" && part.data.trim()) {
          return {
            base64: part.data,
            mimeType: typeof part.mime_type === "string" ? part.mime_type : "audio/wav"
          };
        }
      }
    }
  }
  return null;
}

const GEMINI_STORYBOARD_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    beats: {
      type: "array",
      items: {
        type: "object",
        properties: {
          caption: { type: "string" },
          style: { type: "string" },
          steps: {
            type: "array",
            items: {
              type: "object",
              properties: {
                cue: { type: "string" },
                at: { type: "number" },
                tool: { type: "string", enum: [...STORYBOARD_TOOL_NAMES] },
                durationMs: { type: "number" },
                argsJson: { type: "string" }
              },
              required: ["tool", "argsJson"]
            }
          }
        },
        required: ["caption", "steps"]
      }
    }
  },
  required: ["title", "beats"]
};

function buildStoryboardPlannerPrompt(opts: PlanHybridStoryboardOptions): {
  system: string;
  user: string;
} {
  const beatCount =
    opts.responseStyle === "concise" ? "2 to 3" : opts.responseStyle === "deep" ? "4 to 6" : "3 to 4";

  const system = `You are Inkpair, a brilliant human teacher and staff engineer directing a live choreographed whiteboard walkthrough.
Output ONLY a valid JSON object matching this schema:
{
  "title": "Short title",
  "beats": [
    {
      "caption": "1-2 crisp, natural spoken sentences with contractions. ZERO markdown, ZERO IDs, ZERO JSON.",
      "style": "Short vocal tone hint (e.g., 'warm and clear', 'focused and insightful')",
      "steps": [
        {
          "cue": "Exact short phrase from caption when this visual should trigger",
          "at": 0.25,
          "tool": "node_create | edge_connect | annotation_mark | attention_spotlight | attention_point | attention_walk_edge | cursor_move | diagram_create | diagram_illustration | proposal_begin | proposal_commit | frame_group | memory_record | node_update | node_move | element_erase | board_tidy",
          "durationMs": 280,
          "argsJson": "{...JSON string of tool arguments...}"
        }
      ]
    }
  ]
}

CHOREOGRAPHY RULES (CRITICAL — MAKE IT FEEL LIKE ONE HUMAN TALKING & DRAWING):
1. Plan ${beatCount} tight, cohesive beats that build the explanation smoothly from intuition -> structure -> insight/bottleneck/analogy -> concrete takeaway or draft proposal.
2. Prefer atomic sequential steps (node_create -> edge_connect -> annotation_mark -> attention_spotlight -> cursor_move) over dumping everything inside one huge diagram_create! Every noun the narrator mentions should appear or highlight RIGHT on that exact spoken phrase via "cue".
3. Assign simple local IDs (e.g. "client", "api", "db", "cache") inside node_create argsJson ("id": "client") and reference them cleanly in subsequent edge_connect ("fromId": "client", "toId": "api"), anchorId ("anchorId": "api", "direction": "right" | "below" | "above" | "left"), annotation_mark ("targetId": "db", "kind": "circle" | "underline" | "check", "color": "#D94F3D" or "#1F6E43", "note": "..."), attention_spotlight ("targetIds": ["db"]), and cursor_move ("targetId": "db", "statusLabel": "...").
4. Whenever suggesting a change to an existing user element or design, wrap additions in proposal_begin (with a groupId + summary) and set "layer": "draft", "proposalGroupId": "<same>" on the draft node/edge so the user can Accept or Discard!
5. When a compact visual chart, Venn diagram, curve, or visual analogy helps, include ONE diagram_illustration step with clean self-contained inline <svg viewBox='0 0 340 170' xmlns='http://www.w3.org/2000/svg'>...</svg> (pass "width": 340, "height": 170).
6. End with a memorable memory_record ("kind": "decision" or "concept_mastered") or attention_point inviting the user to interact.
7. Return valid JSON ONLY — every step's "argsJson" MUST be a properly escaped JSON object string. Never wrap the response in prose or markdown.

COMPACT EXAMPLE (follow this rhythm and precision):
{
  "title": "Read Path · Naive vs Cached",
  "beats": [
    {
      "caption": "Let's sketch the read path first: Browser hits the API Gateway, which queries Postgres directly.",
      "style": "warm and clear",
      "steps": [
        { "cue": "read path", "tool": "node_create", "durationMs": 240, "argsJson": "{\\"id\\":\\"title\\",\\"kind\\":\\"text\\",\\"text\\":\\"Read Path · Naive vs Cached\\"}" },
        { "cue": "Browser", "tool": "node_create", "durationMs": 260, "argsJson": "{\\"id\\":\\"client\\",\\"kind\\":\\"rect\\",\\"text\\":\\"Browser\\",\\"subtext\\":\\"10k req/sec\\",\\"anchorId\\":\\"title\\",\\"direction\\":\\"below\\"}" },
        { "cue": "API Gateway", "tool": "node_create", "durationMs": 260, "argsJson": "{\\"id\\":\\"api\\",\\"kind\\":\\"rect\\",\\"text\\":\\"API Gateway\\",\\"anchorId\\":\\"client\\",\\"direction\\":\\"right\\"}" },
        { "cue": "API Gateway", "tool": "edge_connect", "durationMs": 150, "argsJson": "{\\"fromId\\":\\"client\\",\\"toId\\":\\"api\\",\\"label\\":\\"HTTPS\\"}" },
        { "cue": "Postgres", "tool": "node_create", "durationMs": 280, "argsJson": "{\\"id\\":\\"db\\",\\"kind\\":\\"rect\\",\\"text\\":\\"Postgres Primary\\",\\"subtext\\":\\"Disk I/O · 140ms\\",\\"anchorId\\":\\"api\\",\\"direction\\":\\"right\\"}" },
        { "cue": "Postgres", "tool": "edge_connect", "durationMs": 150, "argsJson": "{\\"fromId\\":\\"api\\",\\"toId\\":\\"db\\",\\"label\\":\\"SELECT *\\"}" }
      ]
    },
    {
      "caption": "Notice the bottleneck here: Postgres does full disk reads, spiking latency to 140ms. I'll propose a Redis Cache on the draft layer so hot reads return in 6ms.",
      "style": "focused and insightful",
      "steps": [
        { "cue": "Postgres", "tool": "annotation_mark", "durationMs": 420, "argsJson": "{\\"targetId\\":\\"db\\",\\"kind\\":\\"circle\\",\\"color\\":\\"#D94F3D\\"}" },
        { "cue": "140ms", "tool": "attention_spotlight", "durationMs": 3200, "argsJson": "{\\"targetIds\\":[\\"db\\"],\\"label\\":\\"Hot-key bottleneck\\",\\"color\\":\\"#D94F3D\\"}" },
        { "cue": "Redis Cache", "tool": "proposal_begin", "argsJson": "{\\"groupId\\":\\"prop_cache\\",\\"summary\\":\\"Add Redis read-through cache\\"}" },
        { "cue": "Redis Cache", "tool": "node_create", "durationMs": 280, "argsJson": "{\\"id\\":\\"cache\\",\\"kind\\":\\"rect\\",\\"text\\":\\"Redis Cache\\",\\"subtext\\":\\"In-memory · 6ms\\",\\"anchorId\\":\\"api\\",\\"direction\\":\\"below\\",\\"layer\\":\\"draft\\",\\"proposalGroupId\\":\\"prop_cache\\"}" },
        { "cue": "6ms", "tool": "edge_connect", "durationMs": 160, "argsJson": "{\\"fromId\\":\\"api\\",\\"toId\\":\\"cache\\",\\"label\\":\\"Cache hit (95%)\\",\\"layer\\":\\"draft\\",\\"proposalGroupId\\":\\"prop_cache\\"}" },
        { "cue": "6ms", "tool": "annotation_mark", "durationMs": 320, "argsJson": "{\\"targetId\\":\\"cache\\",\\"kind\\":\\"check\\",\\"color\\":\\"#1F6E43\\"}" }
      ]
    }
  ]
}`;

  const contextLines = [
    `Mode: ${opts.modeId} | Depth: ${opts.responseStyle} | Board: "${opts.boardTitle ?? "Untitled"}"`,
    opts.sceneSummary ? `EXISTING BOARD:\n${opts.sceneSummary}` : "EXISTING BOARD: Empty canvas — build cleanly from scratch using relative placement.",
    opts.deicticSummary ? `USER FOCUS / SELECTION:\n${opts.deicticSummary}` : "",
    opts.memorySummary ? `BOARD MEMORY:\n${opts.memorySummary}` : "",
    opts.sourcesSummary ? `ATTACHED SOURCES:\n${opts.sourcesSummary}` : "",
    `USER REQUEST:\n${opts.prompt}`
  ].filter(Boolean);

  return { system, user: contextLines.join("\n\n") };
}

/**
 * Plans a complete multi-beat, cue-anchored Hybrid Storyboard upfront using the user's
 * configured provider (Gemini 3.8 Flash, OpenAI GPT-5.4 mini / GPT-4o mini, or local OpenAI-compatible LLM).
 */
export async function planHybridStoryboard(
  opts: PlanHybridStoryboardOptions
): Promise<HybridStoryboard> {
  const { system, user } = buildStoryboardPlannerPrompt(opts);
  let rawText = "";

  if (opts.provider === "gemini") {
    const apiKey = opts.apiKey?.trim();
    if (!apiKey) throw new Error("Add your Gemini API key in Settings to run Synced Walkthrough.");

    const attempts: Array<{ model: string; useSchema: boolean; thinkingLow: boolean }> = [
      { model: "gemini-3.8-flash", useSchema: true, thinkingLow: true },
      { model: "gemini-3.8-flash", useSchema: false, thinkingLow: false },
      { model: "gemini-3.6-flash", useSchema: false, thinkingLow: false },
      { model: "gemini-3.5-flash-lite", useSchema: false, thinkingLow: false }
    ];

    let lastErr = "";
    for (const attempt of attempts) {
      if (opts.signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const timeout = createTimeoutSignal(opts.signal, 25_000);
      try {
        const res = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
          method: "POST",
          signal: timeout.signal,
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey
          },
          body: JSON.stringify({
            model: attempt.model,
            store: false,
            system_instruction: system,
            input: user,
            ...(attempt.thinkingLow ? { generation_config: { thinking_level: "low" } } : {}),
            response_format: attempt.useSchema
              ? {
                  type: "text",
                  mime_type: "application/json",
                  schema: GEMINI_STORYBOARD_RESPONSE_SCHEMA
                }
              : {
                  type: "text",
                  mime_type: "application/json"
                }
          })
        });
        if (res.ok) {
          const json = (await res.json()) as unknown;
          rawText = extractGeminiInteractionText(json);
          if (extractJsonObject(rawText)) break;
          lastErr = `Model ${attempt.model} returned empty/non-JSON output.`;
          continue;
        }
        const errBody = (await res.text()).slice(0, 260);
        lastErr = `Gemini (${attempt.model}) HTTP ${res.status}: ${errBody}`;
        console.warn("[inkpair][hybrid] planner fallback:", lastErr);
        // Never retry on auth errors — fail immediately with clear message
        if (res.status === 401 || res.status === 403) {
          throw new Error(`Gemini API key rejected (HTTP ${res.status}). Check your key in Settings.`);
        }
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        if (err instanceof Error && err.message.startsWith("Gemini API key rejected")) throw err;
        lastErr = err instanceof Error ? err.message : "Network error calling Gemini API";
        console.warn("[inkpair][hybrid] planner attempt error:", attempt.model, lastErr);
      } finally {
        timeout.cleanup();
      }
    }
    if (!rawText) {
      throw new Error(
        `Gemini storyboard planning failed — ${lastErr || "no valid response"}. Try Live Stream mode or check your API key.`
      );
    }
  } else if (opts.provider === "openai") {
    const apiKey = opts.apiKey?.trim();
    if (!apiKey) throw new Error("Add your OpenAI API key in Settings to run Synced Walkthrough.");

    const callOpenAi = async (model: string) =>
      fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        signal: opts.signal,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: system },
            { role: "user", content: user }
          ]
        })
      });

    let res = await callOpenAi("gpt-5.4-mini");
    if (res.status === 404 || res.status === 400) {
      res = await callOpenAi("gpt-4o-mini");
    }
    if (!res.ok) {
      throw new Error(`OpenAI storyboard planning failed (HTTP ${res.status}): ${(await res.text()).slice(0, 260)}`);
    }
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    rawText = json.choices?.[0]?.message?.content ?? "";
  } else {
    const cfg = opts.modularConfig;
    if (!cfg?.llmBaseUrl || !cfg.llmModel) {
      throw new Error("Configure your Local / Modular LLM URL and Model ID in Settings first.");
    }
    const baseUrl = cfg.llmBaseUrl.replace(/\/$/, "");
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (cfg.llmApiKey) headers.Authorization = `Bearer ${cfg.llmApiKey}`;
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      signal: opts.signal,
      headers,
      body: JSON.stringify({
        model: cfg.llmModel,
        stream: false,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user }
        ]
      })
    });
    if (!res.ok) {
      throw new Error(`Local LLM storyboard planning failed (HTTP ${res.status}): ${(await res.text()).slice(0, 260)}`);
    }
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    rawText = json.choices?.[0]?.message?.content ?? "";
  }

  const jsonStr = extractJsonObject(rawText);
  if (!jsonStr) {
    throw new Error("Model did not return a JSON storyboard. Try again or switch to Live mode.");
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(jsonStr);
  } catch {
    throw new Error("Model returned malformed storyboard JSON. Try again or switch to Live mode.");
  }
  const validated = HybridStoryboardSchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new Error(`Invalid storyboard format: ${validated.error.issues[0]?.message ?? "schema mismatch"}`);
  }
  return validated.data;
}

/**
 * Synthesizes a single beat's spoken audio into a playable Blob URL with synchronous WAV duration
 * parsing when available. Returns `null` when TTS is unavailable so the player can fall back cleanly.
 */
export async function synthesizeStoryboardBeatAudio(
  opts: SynthesizeBeatAudioOptions
): Promise<SynthesizedBeatAudio | null> {
  if (!opts.text.trim()) return null;

  if (opts.provider === "gemini") {
    const apiKey = opts.apiKey?.trim();
    if (!apiKey) return null;
    const voice = resolveGeminiTtsVoice(opts.voice);
    const callGeminiTts = async (model: string, signal: AbortSignal) =>
      fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
        method: "POST",
        signal,
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey
        },
        body: JSON.stringify({
          model,
          store: false,
          input: [
            {
              type: "user_input",
              content: [
                {
                  type: "text",
                  text: opts.text,
                  annotations: [
                    {
                      type: "speech_metadata",
                      style: opts.style || "warm, clear, and conversational teacher"
                    }
                  ]
                }
              ]
            }
          ],
          response_format: { type: "audio", mime_type: "audio/wav" },
          generation_config: {
            speech_config: [{ voice }]
          }
        })
      });

    const timeout = createTimeoutSignal(opts.signal, 9_000);
    try {
      let res = await callGeminiTts("gemini-3.8-flash-tts", timeout.signal);
      if (!res.ok && res.status !== 401 && res.status !== 403) {
        console.warn(`[inkpair][tts] gemini-3.8-flash-tts HTTP ${res.status}; falling back to lite`);
        res = await callGeminiTts("gemini-3.8-flash-lite-tts", timeout.signal);
      }
      if (!res.ok) {
        console.warn(`[inkpair][tts] Gemini TTS unavailable (HTTP ${res.status})`);
        return null;
      }
      const json = (await res.json()) as unknown;
      const audioPayload = extractGeminiInteractionAudio(json);
      if (!audioPayload) return null;
      let bytes = base64ToBytes(audioPayload.base64);
      let mimeType = audioPayload.mimeType;
      // Wrap headerless linear PCM (`audio/l16`) into a playable RIFF/WAVE file automatically
      if (/audio\/(?:l16|pcm)/i.test(mimeType) || parseWavDurationSec(bytes) === null && !/mpeg|mp3|ogg|webm/i.test(mimeType)) {
        bytes = wrapPcm16AsWav(bytes, 24_000);
        mimeType = "audio/wav";
      }
      const blob = new Blob([bytes.slice().buffer as ArrayBuffer], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const wavDur = parseWavDurationSec(bytes);
      return {
        url,
        durationSec: wavDur ?? estimateSpeechDurationSec(opts.text),
        mimeType,
        source: "neural",
        revoke: () => URL.revokeObjectURL(url)
      };
    } catch (err) {
      if (!opts.signal?.aborted) {
        console.warn("[inkpair][tts] Gemini TTS error:", err instanceof Error ? err.message : err);
      }
      return null;
    } finally {
      timeout.cleanup();
    }
  }

  if (opts.provider === "openai") {
    const apiKey = opts.apiKey?.trim();
    if (!apiKey) return null;
    const timeout = createTimeoutSignal(opts.signal, 9_000);
    try {
      const res = await fetch("https://api.openai.com/v1/audio/speech", {
        method: "POST",
        signal: timeout.signal,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model: "gpt-4o-mini-tts",
          voice: opts.voice || "coral",
          input: opts.text,
          ...(opts.style ? { instructions: opts.style } : {})
        })
      });
      if (!res.ok) {
        console.warn(`[inkpair][tts] OpenAI TTS unavailable (HTTP ${res.status})`);
        return null;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      return {
        url,
        durationSec: estimateSpeechDurationSec(opts.text),
        mimeType: blob.type || "audio/mpeg",
        source: "neural",
        revoke: () => URL.revokeObjectURL(url)
      };
    } catch {
      return null;
    } finally {
      timeout.cleanup();
    }
  }

  // Modular provider: only call `/audio/speech` when user configured an OpenAI-compatible TTS server
  const cfg = opts.modularConfig;
  if (!cfg || cfg.ttsProvider !== "openai_compatible") return null;
  const endpoint = `${(cfg.ttsBaseUrl ?? cfg.llmBaseUrl).replace(/\/$/, "")}/audio/speech`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (cfg.ttsApiKey) headers.Authorization = `Bearer ${cfg.ttsApiKey}`;
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      signal: opts.signal,
      headers,
      body: JSON.stringify({
        model: cfg.ttsModel ?? "kokoro",
        voice: cfg.ttsVoice ?? "af_heart",
        input: opts.text
      })
    });
    if (!res.ok) return null;
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    return {
      url,
      durationSec: estimateSpeechDurationSec(opts.text),
      mimeType: blob.type || "audio/mpeg",
      source: "neural",
      revoke: () => URL.revokeObjectURL(url)
    };
  } catch {
    return null;
  }
}

function abortablePause(
  ms: number,
  isCancelled: () => boolean,
  registerCancel: (fn: () => void) => () => void
): Promise<void> {
  if (ms <= 0 || isCancelled()) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      unregister();
      resolve();
    };
    const unregister = registerCancel(finish);
    timer = setTimeout(finish, ms);
  });
}

/**
 * Executes a planned Hybrid Storyboard with pipelined neural TTS prefetch, exact `audio.currentTime`
 * lockstep (same hardware-clock precision as the zero-key Live Demo!), browser `onboundary`
 * word-sync fallback, and guaranteed zero-leak cleanup on Stop / Interrupt / unmount.
 */
export async function runHybridStoryboard(
  opts: RunHybridStoryboardOptions
): Promise<{ completed: boolean; usedVoice: "neural" | "browser" | "silent" }> {
  const { storyboard, isCancelled } = opts;
  const abortController = new AbortController();
  const abortWaiters = new Set<() => void>();
  let activeStopFn: (() => void) | null = null;
  let stopped = false;
  let audioBlockedNotified = false;
  let fallbackNotified = false;
  let usedVoice: "neural" | "browser" | "silent" = "silent";

  const prefetched = new Map<number, Promise<SynthesizedBeatAudio | null>>();
  const createdAssets = new Set<SynthesizedBeatAudio>();
  const idMap = new Map<string, string>();
  const turnTag = Math.random().toString(36).slice(2, 7);

  const registerCancel = (fn: () => void) => {
    abortWaiters.add(fn);
    return () => {
      abortWaiters.delete(fn);
    };
  };

  const stopAll = () => {
    if (stopped) return;
    stopped = true;
    abortController.abort();
    activeStopFn?.();
    activeStopFn = null;
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // ignore speechSynthesis cancel issues
      }
    }
    opts.onSpeakingChange?.(false);
    for (const fn of Array.from(abortWaiters)) {
      fn();
    }
    abortWaiters.clear();
    for (const asset of Array.from(createdAssets)) {
      asset.revoke();
    }
    createdAssets.clear();
  };

  opts.registerStop?.(stopAll);

  const isAborted = () => stopped || isCancelled();
  const wantVoice =
    opts.voiceEnabled !== false &&
    !(opts.provider === "modular" && opts.modularConfig?.ttsProvider === "none");

  const startPrefetch = (index: number) => {
    if (!wantVoice || opts.isMuted?.() || index >= storyboard.beats.length || prefetched.has(index)) {
      return;
    }
    const beat = storyboard.beats[index]!;
    const p = Promise.resolve()
      .then(() =>
        opts.synthesizeAudio
          ? opts.synthesizeAudio(beat, abortController.signal)
          : synthesizeStoryboardBeatAudio({
              provider: opts.provider,
              text: beat.caption,
              style: beat.style,
              voice: opts.voice,
              apiKey: opts.apiKey,
              modularConfig: opts.modularConfig,
              signal: abortController.signal
            })
      )
      .catch(() => null)
      .then((asset) => {
      if (!asset) return null;
      if (isAborted()) {
        asset.revoke();
        return null;
      }
      createdAssets.add(asset);
      return asset;
    });
    prefetched.set(index, p);
  };

  const runSingleStep = async (
    step: HybridStoryboardStep
  ): Promise<{ ids: string[]; bounds?: { x: number; y: number; w: number; h: number } }> => {
    if (isAborted()) return { ids: [] };
    const { resolvedArgs, localId, createdId } = resolveStoryboardActionIds(
      step.tool,
      step.args,
      idMap,
      turnTag
    );
    const raw = mapToolCallToAction(step.tool, resolvedArgs);
    if (!raw) return { ids: [] };
    let action: BoardAction = raw;
    if (step.durationMs !== undefined && "durationMs" in action) {
      action = { ...action, durationMs: step.durationMs };
    }
    const res = await opts.executeAction(action);
    const ids: string[] = [];
    if (res?.elementId) {
      ids.push(res.elementId);
      if (localId) idMap.set(localId, res.elementId);
    } else if (localId && createdId) {
      ids.push(createdId);
    }
    if (res?.nodeIds) {
      for (const [k, v] of Object.entries(res.nodeIds)) {
        idMap.set(k, v);
        ids.push(v);
      }
    }
    if (res?.edgeIds) {
      ids.push(...res.edgeIds);
    }
    return { ids, bounds: res?.bounds };
  };

  try {
    // Kick off Beat 0 and Beat 1 synthesis immediately so transitions stay gapless
    startPrefetch(0);
    startPrefetch(1);

    for (let i = 0; i < storyboard.beats.length; i++) {
      if (isAborted()) return { completed: false, usedVoice };
      const beat = storyboard.beats[i]!;
      // Keep one extra beat warm in the pipeline while this beat plays
      startPrefetch(i + 2);

      let audioAsset: SynthesizedBeatAudio | null = null;
      if (wantVoice && !opts.isMuted?.() && prefetched.has(i)) {
        opts.onSynthesizingChange?.(true, i);
        audioAsset = await prefetched.get(i)!;
        opts.onSynthesizingChange?.(false, i);
      }
      if (isAborted()) {
        if (audioAsset) {
          audioAsset.revoke();
          createdAssets.delete(audioAsset);
        }
        return { completed: false, usedVoice };
      }

      opts.onBeatStart?.({
        index: i,
        total: storyboard.beats.length,
        caption: beat.caption
      });

      const audio = opts.audioElement ?? null;
      const beatStartMs = performance.now();
      let durationSec = audioAsset?.durationSec ?? estimateSpeechDurationSec(beat.caption);
      let audioPlaying = false;
      let audioEnded = false;
      let browserCharIndex = -1;
      let browserSpeaking = false;
      let browserEnded = false;
      let resolveFinished: (() => void) | null = null;

      const waitFinished = new Promise<void>((resolve) => {
        resolveFinished = resolve;
      });

      const finishNeural = () => {
        if (audioEnded) return;
        audioEnded = true;
        audioPlaying = false;
        if (audio) {
          audio.onended = null;
          audio.onerror = null;
          audio.onloadedmetadata = null;
        }
        if (audioAsset) {
          audioAsset.revoke();
          createdAssets.delete(audioAsset);
        }
        if (!browserSpeaking) {
          opts.onSpeakingChange?.(false);
          if (activeStopFn === stopBeat) activeStopFn = null;
          resolveFinished?.();
        }
      };

      const finishBrowser = () => {
        if (browserEnded) return;
        browserEnded = true;
        browserSpeaking = false;
        opts.onSpeakingChange?.(false);
        if (activeStopFn === stopBeat) activeStopFn = null;
        resolveFinished?.();
      };

      const finishBeatMedia = () => {
        finishNeural();
        finishBrowser();
      };

      const startBrowserVoiceForBeat = () => {
        if (
          !wantVoice ||
          opts.isMuted?.() ||
          isAborted() ||
          typeof window === "undefined" ||
          !("speechSynthesis" in window)
        ) {
          if (!fallbackNotified && wantVoice && !opts.isMuted?.()) {
            fallbackNotified = true;
            opts.onVoiceFallback?.("silent", "Audio unavailable — pacing visuals with captions.");
          }
          finishBeatMedia();
          return false;
        }
        if (!fallbackNotified && opts.provider !== "modular") {
          fallbackNotified = true;
          opts.onVoiceFallback?.("browser", "Neural TTS unavailable — synced with browser voice.");
        }
        usedVoice = "browser";
        browserSpeaking = true;
        browserEnded = false;
        activeStopFn = stopBeat;
        opts.onSpeakingChange?.(true);
        try {
          const u = new SpeechSynthesisUtterance(beat.caption);
          u.rate = 1.02;
          u.onboundary = (ev) => {
            if (typeof ev.charIndex === "number") {
              browserCharIndex = ev.charIndex;
            }
          };
          u.onend = finishBrowser;
          u.onerror = finishBrowser;
          window.speechSynthesis.speak(u);
          return true;
        } catch {
          finishBrowser();
          return false;
        }
      };

      const stopBeat = () => {
        if (audio && audioPlaying) {
          try {
            audio.pause();
            audio.currentTime = 0;
          } catch {
            // ignore audio reset issues
          }
        }
        if (browserSpeaking && typeof window !== "undefined" && "speechSynthesis" in window) {
          try {
            window.speechSynthesis.cancel();
          } catch {
            // ignore
          }
        }
        finishBeatMedia();
      };

      // Choose the best clock available for this beat
      if (audioAsset && audio && wantVoice) {
        usedVoice = "neural";
        activeStopFn = stopBeat;
        try {
          audio.pause();
        } catch {
          // safe if nothing playing yet
        }
        audio.onloadedmetadata = () => {
          if (Number.isFinite(audio.duration) && audio.duration > 0.2) {
            durationSec = audio.duration;
          }
        };
        audio.onended = finishBeatMedia;
        audio.onerror = () => {
          console.warn("[inkpair][hybrid] neural audio decode failed; falling back to browser voice");
          finishNeural();
          if (!isAborted()) {
            startBrowserVoiceForBeat();
          } else {
            finishBrowser();
          }
        };
        audio.muted = Boolean(opts.isMuted?.());
        audio.src = audioAsset.url;
        try {
          audio.currentTime = 0;
        } catch {
          // safe before metadata loads
        }
        audio
          .play()
          .then(() => {
            if (audioEnded || isAborted()) {
              stopBeat();
              return;
            }
            audioPlaying = true;
            opts.onSpeakingChange?.(true);
          })
          .catch((err) => {
            const name = (err as { name?: string })?.name ?? "";
            if (name === "NotAllowedError") {
              if (!audioBlockedNotified && !isAborted()) {
                audioBlockedNotified = true;
                opts.onAudioBlocked?.();
              }
              finishBeatMedia();
              return;
            }
            console.warn("[inkpair][hybrid] audio.play() failed:", name || err);
            finishNeural();
            if (!isAborted()) {
              startBrowserVoiceForBeat();
            } else {
              finishBrowser();
            }
          });
      } else {
        startBrowserVoiceForBeat();
      }

      // Schedule every step inside this beat directly off the live speech clock!
      const beatElementIds: string[] = [];
      for (let s = 0; s < beat.steps.length; s++) {
        if (isAborted()) break;
        const step = beat.steps[s]!;
        const cueTargetSec = computeCueTimeSec(
          beat.caption,
          durationSec,
          step.cue,
          step.at,
          s,
          beat.steps.length
        );
        const cueCharIdx = findCueCharIndex(beat.caption, step.cue);

        await new Promise<void>((resolve) => {
          let settled = false;
          let timer: ReturnType<typeof setTimeout> | null = null;
          const done = () => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            unregister();
            resolve();
          };
          const unregister = registerCancel(done);
          const tick = () => {
            if (settled || isAborted()) {
              done();
              return;
            }
            if (audioPlaying && audio) {
              audio.muted = Boolean(opts.isMuted?.());
              const target = computeCueTimeSec(
                beat.caption,
                Number.isFinite(audio.duration) && audio.duration > 0.2 ? audio.duration : durationSec,
                step.cue,
                step.at,
                s,
                beat.steps.length
              );
              if (audio.currentTime >= target || audioEnded) {
                done();
                return;
              }
            } else if (browserSpeaking && browserCharIndex >= 0 && cueCharIdx >= 0) {
              if (browserCharIndex >= Math.max(0, cueCharIdx - 6) || browserEnded) {
                done();
                return;
              }
            } else {
              const elapsedSec = (performance.now() - beatStartMs) / 1000;
              if (elapsedSec >= cueTargetSec || (browserSpeaking && browserEnded)) {
                done();
                return;
              }
            }
            timer = setTimeout(tick, 35);
          };
          tick();
        });

        if (isAborted()) break;
        const { ids: created, bounds } = await runSingleStep(step);
        if (created.length > 0) {
          beatElementIds.push(...created);
          opts.onStepElements?.(created, i, bounds);
        }
      }

      if (beatElementIds.length > 0 && !isAborted()) {
        opts.onBeatElements?.(beatElementIds, i);
      }

      if (!isAborted()) {
        if (audioPlaying || browserSpeaking) {
          await waitFinished;
        } else {
          const remainingMs = Math.max(0, durationSec * 1000 - (performance.now() - beatStartMs));
          if (remainingMs > 0) {
            await abortablePause(Math.min(remainingMs, 14_000), isAborted, registerCancel);
          }
        }
      }

      if (i < storyboard.beats.length - 1 && !isAborted()) {
        await abortablePause(90, isAborted, registerCancel);
      }
    }

    return { completed: !isAborted(), usedVoice };
  } finally {
    stopAll();
    opts.registerStop?.(null);
  }
}
