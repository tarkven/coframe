import type { ActionQueue } from "@inkpair/ai-core";
import { mapToolCallToAction } from "@inkpair/ai-core";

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
  beat1: "/demo/beat-1.mp3",
  beat2: "/demo/beat-2.mp3",
  beat3: "/demo/beat-3.mp3",
  beat4: "/demo/beat-4.mp3"
} as const;

/** Tiny valid silent WAV used solely to unlock the reusable HTMLAudioElement inside a click gesture. */
export const SILENT_UNLOCK_WAV =
  "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";

function abortablePause(ms: number, isCancelled: () => boolean, registerCancel: (fn: () => void) => () => void): Promise<void> {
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
 * Runs a real choreographed human whiteboard walkthrough directly through ActionQueue
 * with synced pre-recorded neural voiceover clips under `/demo/beat-*.mp3` — no API key required!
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

  const startBeatAudio = (src: string): { played: Promise<boolean>; waitEnded: Promise<void> } => {
    const audio = voice?.audioElement;
    if (!audio || isCancelled()) {
      return { played: Promise.resolve(false), waitEnded: Promise.resolve() };
    }

    let ended = false;
    let resolveEnded: (() => void) | null = null;
    const waitEnded = new Promise<void>((resolve) => {
      resolveEnded = resolve;
    });

    const cleanup = () => {
      if (ended) return;
      ended = true;
      audio.onended = null;
      audio.onerror = null;
      voice?.onSpeakingChange?.(false);
      if (activeAudioStop === stopThis) activeAudioStop = null;
      resolveEnded?.();
    };

    const stopThis = () => {
      try {
        audio.pause();
        audio.currentTime = 0;
      } catch {
        // ignore audio reset failures
      }
      cleanup();
    };

    activeAudioStop = stopThis;
    audio.onended = cleanup;
    audio.onerror = cleanup;
    audio.muted = Boolean(voice?.isMuted?.());
    audio.src = src;
    try {
      audio.currentTime = 0;
    } catch {
      // safe before metadata loads
    }

    const played = audio
      .play()
      .then(() => {
        if (ended || isCancelled()) {
          stopThis();
          return false;
        }
        voice?.onSpeakingChange?.(true);
        return true;
      })
      .catch(() => {
        if (!audioBlockedNotified && !isCancelled()) {
          audioBlockedNotified = true;
          voice?.onAudioBlocked?.();
        }
        cleanup();
        return false;
      });

    return { played, waitEnded };
  };

  const step = async (
    caption: string,
    audioSrc: string,
    fn: () => Promise<unknown>,
    silentAfterMs = 900,
    voicedAfterMs = 360
  ) => {
    if (isCancelled()) return;
    onCaption(caption);
    queue.notifyCaptionText(caption);

    const clip = startBeatAudio(audioSrc);
    await fn();
    if (isCancelled()) {
      stopAll();
      return;
    }

    const didPlay = await clip.played;
    if (didPlay && !isCancelled()) {
      await clip.waitEnded;
    }

    if (!isCancelled()) {
      const delay = didPlay ? voicedAfterMs : silentAfterMs;
      if (delay > 0) await abortablePause(delay, isCancelled, registerCancel);
    }
  };

  try {
    let diagIds: Record<string, string> = {};

    await step(
      "Let's sketch the naive read path first: Browser hits the API Gateway, which queries Postgres directly on every single page load.",
      DEMO_AUDIO_CLIPS.beat1,
      async () => {
        const act = mapToolCallToAction("diagram_create", {
          title: "Read Path · Naive vs Cached",
          layout: "architecture",
          direction: "LR",
          nodes: [
            { id: "client", label: "Browser", subtext: "10k req/sec" },
            { id: "api", label: "API Gateway", subtext: "Stateless" },
            { id: "db", label: "Postgres Primary", subtext: "Disk I/O · 140ms" }
          ],
          edges: [
            { from: "client", to: "api", label: "HTTPS GET" },
            { from: "api", to: "db", label: "SELECT *" }
          ]
        });
        if (act) {
          const res = await queue.enqueueAndAwait(act);
          diagIds = res.nodeIds ?? {};
        }
      },
      1500,
      360
    );

    if (isCancelled()) return;

    if (diagIds.db) {
      await step(
        "Spot the bottleneck right here: Postgres Primary is doing full disk reads for hot items, so p95 latency spikes to 140ms under load.",
        DEMO_AUDIO_CLIPS.beat2,
        async () => {
          const mark = mapToolCallToAction("annotation_mark", {
            targetId: diagIds.db,
            kind: "circle",
            color: "#D94F3D",
            note: "Hot-key bottleneck (140ms p95)"
          });
          if (mark) await queue.enqueueAndAwait(mark);
        },
        1100,
        360
      );
    }

    if (isCancelled()) return;

    let cacheId: string | undefined;
    await step(
      "Let's evolve it cleanly: I'll propose a Redis Read-Through Cache right below the API Gateway on the draft layer so hot reads return in around 6ms.",
      DEMO_AUDIO_CLIPS.beat3,
      async () => {
        const begin = mapToolCallToAction("proposal_begin", {
          groupId: "demo_redis_cache",
          summary: "Add Redis read-through cache for hot keys"
        });
        if (begin) await queue.enqueueAndAwait(begin);

        const cacheAct = mapToolCallToAction("node_create", {
          text: "Redis Cache\nIn-memory · 6ms",
          kind: "rect",
          anchorId: diagIds.api,
          direction: "below",
          layer: "draft",
          proposalGroupId: "demo_redis_cache"
        });
        if (cacheAct) {
          const res = await queue.enqueueAndAwait(cacheAct);
          cacheId = res.elementId;
        }

        if (diagIds.api && cacheId) {
          const edge = mapToolCallToAction("edge_connect", {
            fromId: diagIds.api,
            toId: cacheId,
            label: "Cache hit (95%)",
            layer: "draft",
            proposalGroupId: "demo_redis_cache"
          });
          if (edge) await queue.enqueueAndAwait(edge);
        }
      },
      1200,
      360
    );

    if (isCancelled()) return;

    await step(
      "Here's the latency drop sketched visually — you can accept or discard the dashed Redis proposal in the bar below, or click any box to point & ask!",
      DEMO_AUDIO_CLIPS.beat4,
      async () => {
        const svgAct = mapToolCallToAction("diagram_illustration", {
          title: "Latency Comparison",
          svg: DEMO_LATENCY_SVG,
          w: 340,
          h: 170
        });
        if (svgAct) await queue.enqueueAndAwait(svgAct);

        const mem = mapToolCallToAction("memory_record", {
          kind: "decision",
          text: "Introduce Redis read-through cache to cut p95 latency from 140ms to 6ms"
        });
        if (mem) await queue.enqueueAndAwait(mem);
      },
      500,
      250
    );
  } finally {
    stopAll();
    voice?.registerStop?.(null);
  }
}
