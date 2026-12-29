import type { ActionQueue } from "@inkpair/ai-core";
import { mapToolCallToAction } from "@inkpair/ai-core";
import type { BoardAction } from "@inkpair/schema";

const DEMO_LATENCY_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 340 170">
  <rect x="0" y="0" width="340" height="170" rx="10" fill="#fbf9f5"/>
  <line x1="42" y1="134" x2="312" y2="134" stroke="#6e6761" stroke-width="1.6"/>
  <line x1="42" y1="26" x2="42" y2="134" stroke="#6e6761" stroke-width="1.6"/>
  <rect x="78" y="42" width="64" height="92" rx="4" fill="#d94f3d" fill-opacity="0.22" stroke="#d94f3d" stroke-width="2"/>
  <rect x="196" y="116" width="64" height="18" rx="4" fill="#00696d" fill-opacity="0.24" stroke="#00696d" stroke-width="2"/>
  <path d="M 148 64 Q 174 52 194 96" fill="none" stroke="#1f6e43" stroke-width="2" stroke-dasharray="4 3"/>
  <text x="110" y="152" text-anchor="middle" font-size="11" font-family="DM Sans, sans-serif" fill="#1b1c1a">Direct DB (140ms)</text>
  <text x="228" y="152" text-anchor="middle" font-size="11" font-family="DM Sans, sans-serif" fill="#1b1c1a">With Redis (6ms)</text>
  <text x="172" y="22" text-anchor="middle" font-size="12" font-weight="600" font-family="DM Sans, sans-serif" fill="#00696d">p95 Read Latency Drop (-95%)</text>
</svg>`;

export interface DemoVoiceoverOptions {
  /** Pre-created HTMLAudioElement unlocked synchronously on the Watch Live Demo click gesture. */
  audioElement?: HTMLAudioElement | null;
  /** Live mute check so toggling Mute mid-beat updates playback smoothly. */
  isMuted?: () => boolean;
  /** Called as each beat's narration starts/stops so the AI cursor displays "Speaking". */
  onSpeakingChange?: (speaking: boolean) => void;
  /** Called once if the browser blocks autoplay so the UI can show an unmute/enable hint. */
  onAudioBlocked?: () => void;
  /** Registers an immediate abort hook invoked when Stop, pen interrupt, or unmount fires. */
  registerStop?: (stop: (() => void) | null) => void;
}

const DEMO_AUDIO_CLIPS = {
  beat1: { src: "/demo/beat-1.mp3", durationSec: 8.568 },
  beat2: { src: "/demo/beat-2.mp3", durationSec: 10.824 },
  beat3: { src: "/demo/beat-3.mp3", durationSec: 9.768 },
  beat4: { src: "/demo/beat-4.mp3", durationSec: 9.312 }
} as const;

/** Tiny valid silent WAV used solely to unlock the reusable HTMLAudioElement inside a click gesture. */
export const SILENT_UNLOCK_WAV =
  "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";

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
 * Zero-Key Interactive Live Demo:
 * Choreographs every box, arrow, red-pen circle, annotation, draft cache, SVG chart,
 * and spotlight directly off `audio.currentTime` so visuals appear in real-time lockstep
 * with the pre-recorded neural voiceover clips under `/demo/beat-*.mp3`.
 */
export async function runZeroKeyInteractiveDemo(
  queue: ActionQueue,
  onCaption: (text: string) => void,
  isCancelled: () => boolean,
  voice?: DemoVoiceoverOptions
): Promise<void> {
  const abortWaiters = new Set<() => void>();
  let activeAudioStop: (() => void) | null = null;
  let audioBlockedNotified = false;

  const registerCancel = (fn: () => void) => {
    abortWaiters.add(fn);
    return () => {
      abortWaiters.delete(fn);
    };
  };

  const stopAll = () => {
    activeAudioStop?.();
    activeAudioStop = null;
    voice?.onSpeakingChange?.(false);
    for (const fn of Array.from(abortWaiters)) {
      fn();
    }
    abortWaiters.clear();
  };

  voice?.registerStop?.(stopAll);

  interface BeatClock {
    waitForCue: (targetSec: number) => Promise<void>;
    waitFinished: () => Promise<void>;
  }

  const startBeat = (
    caption: string,
    clip: { src: string; durationSec: number }
  ): BeatClock => {
    onCaption(caption);
    queue.notifyCaptionText(caption);

    const audio = voice?.audioElement ?? null;
    const beatWallStart = performance.now();
    let audioPlaying = false;
    let audioEnded = false;
    let resolveEnded: (() => void) | null = null;

    const waitAudioEnded = new Promise<void>((resolve) => {
      resolveEnded = resolve;
    });

    const cleanupAudio = () => {
      if (audioEnded) return;
      audioEnded = true;
      if (audio) {
        audio.onended = null;
        audio.onerror = null;
      }
      voice?.onSpeakingChange?.(false);
      if (activeAudioStop === stopThis) activeAudioStop = null;
      resolveEnded?.();
    };

    const stopThis = () => {
      if (audio) {
        try {
          audio.pause();
          audio.currentTime = 0;
        } catch {
          // ignore audio reset failures
        }
      }
      cleanupAudio();
    };

    if (audio && !isCancelled()) {
      activeAudioStop = stopThis;
      audio.onended = cleanupAudio;
      audio.onerror = cleanupAudio;
      audio.muted = Boolean(voice?.isMuted?.());
      audio.src = clip.src;
      try {
        audio.currentTime = 0;
      } catch {
        // safe before metadata loads
      }

      // Kick off playback immediately; cue waits track `audio.currentTime` once active.
      audio
        .play()
        .then(() => {
          if (audioEnded || isCancelled()) {
            stopThis();
            return;
          }
          audioPlaying = true;
          voice?.onSpeakingChange?.(true);
        })
        .catch(() => {
          if (!audioBlockedNotified && !isCancelled()) {
            audioBlockedNotified = true;
            voice?.onAudioBlocked?.();
          }
          cleanupAudio();
        });
    } else {
      cleanupAudio();
    }

    const waitForCue = (targetSec: number): Promise<void> => {
      if (isCancelled() || targetSec <= 0) return Promise.resolve();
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
        const tick = () => {
          if (settled || isCancelled()) {
            finish();
            return;
          }
          // Prefer exact hardware audio clock when playing (even while muted!); fall back to wall clock.
          const elapsedSec =
            audioPlaying && audio
              ? audio.currentTime
              : (performance.now() - beatWallStart) / 1000;
          if (elapsedSec >= targetSec || (audioPlaying && audioEnded)) {
            finish();
            return;
          }
          timer = setTimeout(tick, 35);
        };
        tick();
      });
    };

    const waitFinished = async () => {
      if (isCancelled()) return;
      if (audioPlaying) {
        await waitAudioEnded;
      } else {
        const remainingMs = Math.max(0, clip.durationSec * 1000 - (performance.now() - beatWallStart));
        if (remainingMs > 0 && !isCancelled()) {
          await abortablePause(Math.min(remainingMs, 1800), isCancelled, registerCancel);
        }
      }
    };

    return { waitForCue, waitFinished };
  };

  const runAction = async (
    toolName: string,
    args: Record<string, unknown>,
    durationMs?: number,
    absolutePos?: { x: number; y: number }
  ) => {
    if (isCancelled()) return undefined;
    const raw = mapToolCallToAction(toolName, args);
    if (!raw) return undefined;
    let act: BoardAction = raw;
    if (durationMs !== undefined && "durationMs" in act) {
      act = { ...act, durationMs };
    }
    if (absolutePos && "placement" in act) {
      act = { ...act, placement: { strategy: "absolute", x: absolutePos.x, y: absolutePos.y, gap: 56 } };
    }
    return queue.enqueueAndAwait(act);
  };

  try {
    let titleId: string | undefined;
    let clientId: string | undefined;
    let apiId: string | undefined;
    let dbId: string | undefined;
    let cacheId: string | undefined;

    // Beat 1 (8.57s): Continuous anticipated drawing — pen starts slightly ahead of each noun!
    const b1 = startBeat(
      "Let's sketch the naive read path first: Browser hits the API Gateway, which queries Postgres directly on every single page load.",
      DEMO_AUDIO_CLIPS.beat1
    );

    await b1.waitForCue(0.05);
    titleId = (
      await runAction(
        "node_create",
        { kind: "text", text: "Read Path · Naive vs Cached" },
        240,
        { x: 120, y: 100 }
      )
    )?.elementId;

    await b1.waitForCue(2.2);
    clientId = (
      await runAction(
        "node_create",
        { kind: "rect", text: "Browser", subtext: "10k req/sec" },
        270,
        { x: 120, y: 175 }
      )
    )?.elementId;

    await b1.waitForCue(3.25);
    apiId = (
      await runAction(
        "node_create",
        { kind: "rect", text: "API Gateway", subtext: "Stateless" },
        270,
        { x: 375, y: 175 }
      )
    )?.elementId;
    if (clientId && apiId) {
      await runAction(
        "edge_connect",
        { fromId: clientId, toId: apiId, label: "HTTPS GET" },
        150
      );
    }

    await b1.waitForCue(4.95);
    dbId = (
      await runAction(
        "node_create",
        { kind: "rect", text: "Postgres Primary", subtext: "Disk I/O · 140ms" },
        290,
        { x: 635, y: 175 }
      )
    )?.elementId;
    if (apiId && dbId) {
      await runAction(
        "edge_connect",
        { fromId: apiId, toId: dbId, label: "SELECT *" },
        150
      );
    }
    void titleId;

    await b1.waitForCue(6.9);
    if (dbId) {
      await runAction("cursor_move", { targetId: dbId, statusLabel: "Direct DB hit" });
    }

    await b1.waitFinished();
    if (isCancelled()) return;
    await abortablePause(80, isCancelled, registerCancel);

    // Beat 2 (10.82s): Red-pen circle -> spotlight -> live gesture -> underline + 140ms callout right on cue!
    if (dbId) {
      const b2 = startBeat(
        "Spot the bottleneck right here: Postgres Primary is doing full disk reads for hot items, so p95 latency spikes to 140ms under load.",
        DEMO_AUDIO_CLIPS.beat2
      );

      await b2.waitForCue(0.08);
      await runAction(
        "annotation_mark",
        { targetId: dbId, kind: "circle", color: "#D94F3D" },
        460
      );

      await b2.waitForCue(2.35);
      await runAction(
        "attention_spotlight",
        { targetIds: [dbId], label: "Hot-key bottleneck", color: "#D94F3D" },
        4800
      );

      await b2.waitForCue(5.1);
      await runAction("cursor_move", { targetId: dbId, statusLabel: "Full disk reads" });

      await b2.waitForCue(7.85);
      await runAction(
        "annotation_mark",
        {
          targetId: dbId,
          kind: "underline",
          color: "#D94F3D",
          note: "Hot-key bottleneck (140ms p95)"
        },
        280
      );

      await b2.waitFinished();
      if (isCancelled()) return;
      await abortablePause(80, isCancelled, registerCancel);
    }

    // Beat 3 (9.77s): Begin draft -> glide -> dashed Redis Cache -> dashed arrow -> green check right on "6ms"!
    const b3 = startBeat(
      "Let's evolve it cleanly: I'll propose a Redis Read-Through Cache right below the API Gateway on the draft layer so hot reads return in around 6ms.",
      DEMO_AUDIO_CLIPS.beat3
    );

    await b3.waitForCue(0.05);
    await runAction("proposal_begin", {
      groupId: "demo_redis_cache",
      summary: "Add Redis read-through cache for hot keys"
    });
    if (apiId) {
      await runAction("cursor_move", { targetId: apiId, statusLabel: "Proposing cache…" });
    }

    await b3.waitForCue(1.65);
    cacheId = (
      await runAction(
        "node_create",
        {
          text: "Redis Cache\nIn-memory · 6ms",
          kind: "rect",
          layer: "draft",
          proposalGroupId: "demo_redis_cache"
        },
        300,
        { x: 375, y: 345 }
      )
    )?.elementId;

    await b3.waitForCue(3.75);
    if (apiId && cacheId) {
      await runAction(
        "edge_connect",
        {
          fromId: apiId,
          toId: cacheId,
          label: "Cache hit (95%)",
          layer: "draft",
          proposalGroupId: "demo_redis_cache"
        },
        160
      );
    }

    await b3.waitForCue(5.55);
    if (cacheId) {
      await runAction("cursor_move", { targetId: cacheId, statusLabel: "Draft proposal" });
    }

    await b3.waitForCue(7.85);
    if (cacheId) {
      await runAction(
        "annotation_mark",
        { targetId: cacheId, kind: "check", color: "#1F6E43" },
        360
      );
    }

    await b3.waitFinished();
    if (isCancelled()) return;
    await abortablePause(80, isCancelled, registerCancel);

    // Beat 4 (9.31s): Sketch Latency SVG -> record ADR & spotlight draft -> point at API Gateway!
    const b4 = startBeat(
      "Here's the latency drop sketched visually — you can accept or discard the dashed Redis proposal in the bar below, or click any box to point & ask!",
      DEMO_AUDIO_CLIPS.beat4
    );

    await b4.waitForCue(0.08);
    await runAction(
      "diagram_illustration",
      {
        title: "Latency Comparison",
        svg: DEMO_LATENCY_SVG,
        width: 340,
        height: 170
      },
      620,
      { x: 635, y: 322 }
    );

    await b4.waitForCue(3.05);
    await runAction("memory_record", {
      kind: "decision",
      text: "Introduce Redis read-through cache to cut p95 latency from 140ms to 6ms"
    });
    if (cacheId) {
      await runAction(
        "attention_spotlight",
        { targetIds: [cacheId], label: "Accept or Discard below", color: "#00696D" },
        3400
      );
    }

    await b4.waitForCue(6.95);
    if (apiId) {
      await runAction(
        "attention_point",
        { targetId: apiId, label: "Click any box to point & ask!" },
        2000
      );
    }

    await b4.waitFinished();
  } finally {
    stopAll();
    voice?.registerStop?.(null);
  }
}
