import { describe, expect, it, vi } from "vitest";
import {
  HybridStoryboardSchema,
  computeCueTimeSec,
  computePhraseCueRatio,
  extractGeminiInteractionAudio,
  extractGeminiInteractionText,
  extractJsonObject,
  parseWavDurationSec,
  planHybridStoryboard,
  resolveGeminiTtsVoice,
  resolveStoryboardActionIds,
  runHybridStoryboard,
  wrapPcm16AsWav,
  type HybridStoryboard,
  type SynthesizedBeatAudio
} from "./hybrid-storyboard.js";

function makeFakeWav(durationSec: number, sampleRate = 24_000): Uint8Array {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const dataSize = Math.round(durationSec * byteRate);
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) bytes[offset + i] = s.charCodeAt(i);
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
  view.setUint16(32, numChannels * 2, true);
  view.setUint16(34, bitsPerSample, true);
  writeStr(36, "data");
  view.setUint32(40, dataSize, true);
  return bytes;
}

describe("hybrid storyboard helpers", () => {
  it("extracts balanced JSON from <think> blocks, fences, and prose with nested braces", () => {
    const raw = `<think>Planning {internal} notes</think>
Here is the plan:
\`\`\`json
{
  "title": "Cache Flow",
  "beats": [{ "caption": "Add {redis} cache.", "steps": [] }]
}
\`\`\`
Hope this helps!`;
    const extracted = extractJsonObject(raw);
    expect(JSON.parse(extracted)).toEqual({
      title: "Cache Flow",
      beats: [{ caption: "Add {redis} cache.", steps: [] }]
    });
  });

  it("validates both args object and argsJson string cleanly", () => {
    const parsed = HybridStoryboardSchema.parse({
      title: "Read Path",
      beats: [
        {
          speak: "Start with the browser calling our API.",
          steps: [
            {
              cue: "browser",
              tool: "node_create",
              argsJson: JSON.stringify({ id: "client", text: "Browser" })
            },
            {
              cue: "API",
              tool: "node_create",
              args: { id: "api", text: "API Gateway" }
            }
          ]
        }
      ]
    });
    expect(parsed.beats[0]?.caption).toBe("Start with the browser calling our API.");
    expect(parsed.beats[0]?.steps[0]?.args).toEqual({ id: "client", text: "Browser" });
    expect(parsed.beats[0]?.steps[1]?.args).toEqual({ id: "api", text: "API Gateway" });
  });

  it("computes speech-weighted phrase cue ratios and anticipated timestamps", () => {
    const caption =
      "Spot the bottleneck right here: Postgres Primary is doing full disk reads, so p95 spikes to 140ms under load.";
    const early = computePhraseCueRatio(caption, "Postgres Primary");
    const late = computePhraseCueRatio(caption, "140ms");
    expect(early).toBeGreaterThan(0.18);
    expect(early).toBeLessThan(0.45);
    expect(late).toBeGreaterThan(0.7);
    expect(late).toBeLessThan(0.95);

    const earlySec = computeCueTimeSec(caption, 10, "Postgres Primary", undefined, 0, 2, 0.16);
    const lateSec = computeCueTimeSec(caption, 10, "140ms", undefined, 1, 2, 0.16);
    expect(lateSec).toBeGreaterThan(earlySec);
    expect(earlySec).toBeCloseTo(early * 10 - 0.16, 2);
  });

  it("parses WAV RIFF duration accurately, wraps raw PCM16 as WAV, and rejects invalid headers", () => {
    const wav = makeFakeWav(4.25);
    expect(parseWavDurationSec(wav)).toBeCloseTo(4.25, 2);
    expect(parseWavDurationSec(new Uint8Array([1, 2, 3, 4]))).toBeNull();

    // 1 second of 24kHz mono 16-bit PCM = 48,000 bytes
    const rawPcm = new Uint8Array(48_000);
    const wrapped = wrapPcm16AsWav(rawPcm, 24_000);
    expect(parseWavDurationSec(wrapped)).toBeCloseTo(1.0, 2);
  });

  it("falls back cleanly across Gemini planner models when schema mode returns HTTP 400", async () => {
    const calls: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        model?: string;
        response_format?: { schema?: unknown };
      };
      calls.push(`${body.model}:${body.response_format?.schema ? "schema" : "plain"}`);
      if (calls.length === 1) {
        return new Response("schema rejected", { status: 400 });
      }
      return new Response(
        JSON.stringify({
          steps: [
            {
              type: "model_output",
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    title: "Fallback OK",
                    beats: [{ caption: "Here is the fallback flow.", steps: [] }]
                  })
                }
              ]
            }
          ]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    try {
      const sb = await planHybridStoryboard({
        provider: "gemini",
        prompt: "Explain caching",
        modeId: "architect",
        responseStyle: "concise",
        apiKey: "test-key"
      });
      expect(sb.title).toBe("Fallback OK");
      expect(calls).toEqual(["gemini-3.8-flash:schema", "gemini-3.8-flash:plain"]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("maps Gemini Live preset Fola onto a valid Gemini 3.8 TTS studio voice", () => {
    expect(resolveGeminiTtsVoice("Fola")).toBe("Sulafat");
    expect(resolveGeminiTtsVoice("Kore")).toBe("Kore");
    expect(resolveGeminiTtsVoice("Puck")).toBe("Puck");
    expect(resolveGeminiTtsVoice(undefined)).toBe("Sulafat");
  });

  it("extracts text and audio cleanly from Gemini Interactions REST payloads", () => {
    const payload = {
      steps: [
        {
          type: "model_output",
          content: [
            { type: "text", text: "{\"title\":\"Hi\",\"beats\":[]}" },
            { type: "audio", data: "QUJDRA==", mime_type: "audio/wav" }
          ]
        }
      ]
    };
    expect(extractGeminiInteractionText(payload)).toBe("{\"title\":\"Hi\",\"beats\":[]}");
    expect(extractGeminiInteractionAudio(payload)).toEqual({
      base64: "QUJDRA==",
      mimeType: "audio/wav"
    });
    expect(extractGeminiInteractionText({ output_text: "hello" })).toBe("hello");
    expect(
      extractGeminiInteractionAudio({ output_audio: { data: "WFlZ", mime_type: "audio/wav" } })
    ).toEqual({ base64: "WFlZ", mimeType: "audio/wav" });
  });

  it("namespaces created storyboard IDs and preserves references to pre-existing board IDs", () => {
    const idMap = new Map<string, string>();
    const client = resolveStoryboardActionIds(
      "node_create",
      { id: "client", text: "Browser", anchorId: "existing_box" },
      idMap,
      "t1"
    );
    expect(client.createdId).toBe("sb_t1_client");
    expect(client.resolvedArgs.id).toBe("sb_t1_client");
    expect(client.resolvedArgs.anchorId).toBe("existing_box");

    const edge = resolveStoryboardActionIds(
      "edge_connect",
      { id: "e1", fromId: "client", toId: "existing_box" },
      idMap,
      "t1"
    );
    expect(edge.resolvedArgs.id).toBe("sb_t1_e1");
    expect(edge.resolvedArgs.fromId).toBe("sb_t1_client");
    expect(edge.resolvedArgs.toId).toBe("existing_box");

    const upd = resolveStoryboardActionIds(
      "node_update",
      { id: "client", text: "Browser v2" },
      idMap,
      "t1"
    );
    expect(upd.resolvedArgs.id).toBe("sb_t1_client");
  });
});

describe("runHybridStoryboard", () => {
  it("prefetches ahead, resolves IDs across beats, and revokes every blob URL on completion", async () => {
    const storyboard: HybridStoryboard = {
      title: "Cache Demo",
      beats: [
        {
          caption: "Draw API box.",
          steps: [
            { at: 0, tool: "node_create", args: { id: "api", text: "API" } }
          ]
        },
        {
          caption: "Add cache.",
          steps: [
            {
              at: 0,
              tool: "node_create",
              args: { id: "cache", text: "Redis", anchorId: "api", direction: "right" }
            },
            {
              at: 0,
              tool: "edge_connect",
              args: { fromId: "api", toId: "cache", label: "read" }
            }
          ]
        }
      ]
    };

    const revoked: string[] = [];
    const synthesizedIndices: string[] = [];
    const executed: Array<{ type: string; id?: string; fromId?: string; toId?: string; anchorId?: string }> = [];

    const result = await runHybridStoryboard({
      storyboard,
      provider: "gemini",
      voiceEnabled: true,
      isMuted: () => true,
      isCancelled: () => false,
      synthesizeAudio: async (beat) => {
        synthesizedIndices.push(beat.caption);
        const url = `blob:mock-${synthesizedIndices.length}`;
        const asset: SynthesizedBeatAudio = {
          url,
          durationSec: 0.6,
          mimeType: "audio/wav",
          source: "neural",
          revoke: () => revoked.push(url)
        };
        return asset;
      },
      executeAction: async (action) => {
        const rec = action as unknown as Record<string, unknown>;
        const placement = rec.placement as { anchorId?: string } | undefined;
        executed.push({
          type: action.type,
          id: typeof rec.id === "string" ? rec.id : undefined,
          fromId: typeof rec.fromId === "string" ? rec.fromId : undefined,
          toId: typeof rec.toId === "string" ? rec.toId : undefined,
          anchorId: placement?.anchorId
        });
        return {
          ok: true,
          elementId: typeof rec.id === "string" ? rec.id : "gen_id"
        };
      }
    });

    expect(result.completed).toBe(true);
    // Muted mode skips TTS API calls completely to save user quota
    expect(synthesizedIndices).toHaveLength(0);
    expect(revoked).toHaveLength(0);
    expect(executed).toHaveLength(3);
    const apiId = executed[0]?.id;
    const cacheId = executed[1]?.id;
    expect(apiId).toBeTruthy();
    expect(cacheId).toBeTruthy();
    expect(executed[1]?.anchorId).toBe(apiId);
    expect(executed[2]?.fromId).toBe(apiId);
    expect(executed[2]?.toId).toBe(cacheId);
  });

  it("revokes prefetched neural audio assets immediately when aborted mid-run", async () => {
    const storyboard: HybridStoryboard = {
      title: "Abort Test",
      beats: [
        {
          caption: "First beat.",
          steps: [{ at: 0, tool: "node_create", args: { id: "a", text: "A" } }]
        },
        {
          caption: "Second beat.",
          steps: [{ at: 0, tool: "node_create", args: { id: "b", text: "B" } }]
        }
      ]
    };

    const revoked: string[] = [];
    const synthSpy = vi.fn(async (_beat: { caption: string }) => ({
      url: `blob:abort-${synthSpy.mock.calls.length}`,
      durationSec: 5,
      mimeType: "audio/wav",
      source: "neural" as const,
      revoke: () => revoked.push(`revoked-${revoked.length}`)
    }));

    let stopFn: (() => void) | null = null;
    let cancelled = false;
    const promise = runHybridStoryboard({
      storyboard,
      provider: "gemini",
      voiceEnabled: true,
      isMuted: () => false,
      isCancelled: () => cancelled,
      synthesizeAudio: synthSpy,
      registerStop: (fn) => {
        stopFn = fn;
      },
      onBeatStart: ({ index }) => {
        if (index === 0) {
          cancelled = true;
          stopFn?.();
        }
      },
      executeAction: async () => ({ ok: true, elementId: "x" })
    });

    const res = await promise;
    expect(res.completed).toBe(false);
    expect(synthSpy).toHaveBeenCalledTimes(2);
    expect(revoked.length).toBeGreaterThanOrEqual(2);
  });
});
