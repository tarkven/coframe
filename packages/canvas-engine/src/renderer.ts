import rough from "roughjs";
import { getStroke } from "perfect-freehand";
import type { BoardElement, BoardTheme, GridStyle, Point } from "@inkpair/schema";
import {
  computeMultiPathTip,
  computePerimeterPolyline,
  computePolylineTip,
  easeInOutCubic,
  easeOutCubic,
  type AnimatedStroke,
  type EdgeWalk,
  type EmphasisMark,
  type HighlightRing,
  type LaserTrail,
  type LiveCursor,
  type MoveAnimation,
  type SpotlightState
} from "./animator.js";
import { THEME_PALETTES, type ThemePalette } from "./themes.js";
import { formatMathText, getCodeTokenColor, parseMarkdownTable, tokenizeCodeLine } from "./rich-render.js";

const roughGenerator = rough.generator();
const roughOutlineCache = new Map<string, Point[]>();

function flattenRoughDrawableStroke(drawable: ReturnType<typeof roughGenerator.rectangle>): Point[] {
  const pts: Point[] = [];
  for (const set of drawable.sets) {
    if (set.type !== "path") continue;
    let cx = 0;
    let cy = 0;
    for (const op of set.ops) {
      if (op.op === "move") {
        cx = op.data[0]!;
        cy = op.data[1]!;
        pts.push({ x: cx, y: cy });
      } else if (op.op === "lineTo") {
        cx = op.data[0]!;
        cy = op.data[1]!;
        pts.push({ x: cx, y: cy });
      } else if (op.op === "bcurveTo") {
        const [x1, y1, x2, y2, x3, y3] = op.data;
        const steps = 6;
        for (let s = 1; s <= steps; s++) {
          const t = s / steps;
          const u = 1 - t;
          const bx = u * u * u * cx + 3 * u * u * t * x1! + 3 * u * t * t * x2! + t * t * t * x3!;
          const by = u * u * u * cy + 3 * u * u * t * y1! + 3 * u * t * t * y2! + t * t * t * y3!;
          pts.push({ x: bx, y: by });
        }
        cx = x3!;
        cy = y3!;
      }
    }
  }
  return pts;
}

/**
 * Returns the EXACT RoughJS stroke polyline cached per element geometry/seed so animating
 * sketchy shapes from 0% -> 100% completes seamlessly with ZERO vertex jump at 100%!
 */
function getSeamlessSketchOutline(el: BoardElement, strokeColor: string, strokeDash?: number[]): Point[] | null {
  if (el.style !== "sketchy" || el.type === "code_block" || el.type === "frame" || el.type === "text") {
    return null;
  }
  const key = `${el.id}:${el.type}:${el.seed}:${Math.round(el.x)}:${Math.round(el.y)}:${Math.round(el.w)}:${Math.round(el.h)}:${el.strokeWidth}:${strokeDash?.join(",") ?? ""}`;
  const cached = roughOutlineCache.get(key);
  if (cached) return cached;
  if (roughOutlineCache.size > 600) roughOutlineCache.clear();

  const opts = {
    seed: el.seed,
    roughness: el.type === "sticky" ? 0.65 : el.type === "ellipse" ? 1.05 : el.type === "diamond" ? 1.0 : 0.72,
    bowing: 0.45,
    disableMultiStroke: true,
    stroke: strokeColor,
    strokeWidth: el.strokeWidth,
    strokeLineDash: strokeDash
  };
  let drawable: ReturnType<typeof roughGenerator.rectangle>;
  if (el.type === "ellipse") {
    drawable = roughGenerator.ellipse(el.x + el.w / 2, el.y + el.h / 2, el.w, el.h, opts);
  } else if (el.type === "diamond") {
    drawable = roughGenerator.polygon(
      [
        [el.x + el.w / 2, el.y],
        [el.x + el.w, el.y + el.h / 2],
        [el.x + el.w / 2, el.y + el.h],
        [el.x, el.y + el.h / 2]
      ],
      opts
    );
  } else {
    drawable = roughGenerator.rectangle(el.x, el.y, el.w, el.h, opts);
  }
  const pts = flattenRoughDrawableStroke(drawable);
  if (pts.length >= 2) {
    roughOutlineCache.set(key, pts);
    return pts;
  }
  return null;
}

export interface SnapGuide {
  axis: "x" | "y";
  value: number;
  start: number;
  end: number;
}

const imageCache = new Map<string, HTMLImageElement>();
const imageLoadCallbacks = new Set<() => void>();
const roughCanvasCache = new WeakMap<HTMLCanvasElement, ReturnType<typeof rough.canvas>>();

function getRoughCanvas(canvas: HTMLCanvasElement): ReturnType<typeof rough.canvas> {
  let rc = roughCanvasCache.get(canvas);
  if (!rc) {
    rc = rough.canvas(canvas);
    roughCanvasCache.set(canvas, rc);
  }
  return rc;
}

function notifyImageLoad(): void {
  imageLoadCallbacks.forEach((cb) => cb());
}

export function setImageLoadCallback(cb: () => void): () => void {
  imageLoadCallbacks.add(cb);
  return () => {
    imageLoadCallbacks.delete(cb);
  };
}

export interface CameraState {
  x: number;
  y: number;
  zoom: number;
}

export function getFreehandPath2D(points: Point[], size = 4): Path2D | null {
  if (points.length < 2) return null;
  const input = points.map((p) => [p.x, p.y, p.pressure ?? 0.5]);
  const outline = getStroke(input, {
    size,
    thinning: 0.55,
    smoothing: 0.65,
    streamline: 0.45,
    simulatePressure: points.every((p) => p.pressure === undefined)
  });
  if (outline.length === 0) return null;
  const path = new Path2D();
  const first = outline[0]!;
  path.moveTo(first[0]!, first[1]!);
  for (let i = 0; i < outline.length; i++) {
    const p0 = outline[i]!;
    const p1 = outline[(i + 1) % outline.length]!;
    path.quadraticCurveTo(p0[0]!, p0[1]!, (p0[0]! + p1[0]!) / 2, (p0[1]! + p1[1]!) / 2);
  }
  path.closePath();
  return path;
}

export function drawBackgroundGrid(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  camera: CameraState,
  theme: BoardTheme,
  gridStyle: GridStyle
): void {
  const palette = THEME_PALETTES[theme];
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, width, height);
  if (gridStyle === "none") return;

  const baseStep = 32;
  let step = baseStep * camera.zoom;
  while (step < 14) step *= 2;
  while (step > 96) step /= 2;

  const offsetX = ((-camera.x * camera.zoom) % step + step) % step;
  const offsetY = ((-camera.y * camera.zoom) % step + step) % step;

  ctx.save();
  if (gridStyle === "dots") {
    const r = Math.max(1, Math.min(1.6, camera.zoom));
    ctx.fillStyle = palette.gridStrong;
    ctx.beginPath();
    for (let x = offsetX; x < width; x += step) {
      for (let y = offsetY; y < height; y += step) {
        ctx.moveTo(x + r, y);
        ctx.arc(x, y, r, 0, Math.PI * 2);
      }
    }
    ctx.fill();
  } else if (gridStyle === "grid") {
    ctx.strokeStyle = palette.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = offsetX; x < width; x += step) {
      ctx.moveTo(Math.round(x) + 0.5, 0);
      ctx.lineTo(Math.round(x) + 0.5, height);
    }
    for (let y = offsetY; y < height; y += step) {
      ctx.moveTo(0, Math.round(y) + 0.5);
      ctx.lineTo(width, Math.round(y) + 0.5);
    }
    ctx.stroke();
  } else if (gridStyle === "ruled") {
    ctx.strokeStyle = palette.gridStrong;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let y = offsetY; y < height; y += step * 1.25) {
      ctx.moveTo(0, Math.round(y) + 0.5);
      ctx.lineTo(width, Math.round(y) + 0.5);
    }
    ctx.stroke();
  }
  ctx.restore();
}

const DEFAULT_INK_SET = new Set(["#1b1c1a", "#1f2328", "#111827", "#f2f0ed", "#f0f4f8"]);
const DEFAULT_CARD_FILL_SET = new Set(["#ffffff", "#20221f", "#163654"]);
const DEFAULT_STICKY_FILL_SET = new Set(["#fff5db", "#fef3c7", "#3b311b", "#243b53"]);
const DEFAULT_STICKY_STROKE_SET = new Set(["#d9b96b", "#d97706", "#9e7e36", "#627d98", "#1f2328"]);
const DEFAULT_CODE_FILL_SET = new Set(["#f5f3ef", "#f3f4f6", "#1c1e1b", "#0d2236"]);
const DEFAULT_AI_ACCENT_SET = new Set(["#00696d", "#6ad5da", "#48b8bd", "#7be0d6"]);
const DEFAULT_HUMAN_ACCENT_SET = new Set(["#6e2517", "#ffb4a5", "#ffd08a"]);
const DEFAULT_RED_PEN_SET = new Set(["#ba1a1a", "#ff897d", "#ff8a80"]);

function parseHexRgb(hex: string): [number, number, number] | null {
  const clean = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16)
  ];
}

function relativeLuminance(rgb: [number, number, number]): number {
  const chan = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * chan(rgb[0]) + 0.7152 * chan(rgb[1]) + 0.0722 * chan(rgb[2]);
}

function isLightHex(hex: string | undefined): boolean | null {
  if (!hex) return null;
  const rgb = parseHexRgb(hex);
  if (!rgb) return null;
  return relativeLuminance(rgb) > 0.45;
}

/**
 * Bidirectionally adapts theme-default element colors across ALL four themes
 * (`vellum` / `paper` / `dark` / `blueprint`) so switching Dark ↔ Light never leaves
 * dark-filled AI boxes, unreadable text, or mismatched accent cursors behind.
 */
export function resolveElementColors(
  el: Pick<BoardElement, "type" | "strokeColor" | "fillColor" | "author" | "annotationKind">,
  theme: BoardTheme
): { strokeColor: string; fillColor: string | undefined; textColor: string; mutedTextColor: string } {
  const palette = THEME_PALETTES[theme];
  const rawStroke = (el.strokeColor ?? "").trim();
  const normStroke = rawStroke.toLowerCase();

  let strokeColor: string;
  if (!rawStroke) {
    strokeColor = el.author.kind === "ai" ? palette.aiAccent : palette.ink;
  } else if (el.type === "sticky" && DEFAULT_STICKY_STROKE_SET.has(normStroke)) {
    strokeColor = palette.stickyStroke;
  } else if (DEFAULT_INK_SET.has(normStroke)) {
    strokeColor = palette.ink;
  } else if (DEFAULT_AI_ACCENT_SET.has(normStroke)) {
    strokeColor = palette.aiAccent;
  } else if (DEFAULT_HUMAN_ACCENT_SET.has(normStroke)) {
    strokeColor = palette.humanAccent;
  } else if (DEFAULT_RED_PEN_SET.has(normStroke)) {
    strokeColor = palette.redPen;
  } else {
    strokeColor = rawStroke;
  }

  const rawFill = el.fillColor === "transparent" ? undefined : el.fillColor?.trim();
  const normFill = rawFill?.toLowerCase();
  let fillColor: string | undefined;
  if (!rawFill) {
    fillColor = undefined;
  } else if (DEFAULT_CARD_FILL_SET.has(normFill!)) {
    fillColor = palette.cardFill;
  } else if (DEFAULT_STICKY_FILL_SET.has(normFill!)) {
    fillColor = palette.stickyFill;
  } else if (DEFAULT_CODE_FILL_SET.has(normFill!)) {
    fillColor = palette.codeFill;
  } else {
    fillColor = rawFill;
  }

  const effectiveBg =
    fillColor ??
    (el.type === "sticky"
      ? palette.stickyFill
      : el.type === "code_block"
        ? palette.codeFill
        : el.type === "frame" || el.type === "text"
          ? palette.bg
          : palette.cardFill);

  const bgLight = isLightHex(effectiveBg);
  let textColor =
    el.type === "text" && rawStroke && !DEFAULT_INK_SET.has(normStroke)
      ? strokeColor
      : el.annotationKind === "hint"
        ? palette.redPen
        : palette.ink;
  let mutedTextColor = palette.inkMuted;

  // Hard contrast safeguard: never render dark ink on a dark custom fill (or light ink on a light fill).
  if (bgLight === false && isLightHex(textColor) === false) {
    textColor = "#F2F0ED";
    mutedTextColor = "#C9C1BC";
  } else if (bgLight === true && isLightHex(textColor) === true) {
    textColor = "#1B1C1A";
    mutedTextColor = "#55423F";
  }

  return { strokeColor, fillColor, textColor, mutedTextColor };
}

export function resolveAccentColor(color: string, kind: LiveCursor["kind"], theme: BoardTheme): string {
  const palette = THEME_PALETTES[theme];
  const norm = color.trim().toLowerCase();
  if (DEFAULT_AI_ACCENT_SET.has(norm)) return palette.aiAccent;
  if (DEFAULT_HUMAN_ACCENT_SET.has(norm)) return palette.humanAccent;
  if (DEFAULT_RED_PEN_SET.has(norm)) return palette.redPen;
  return kind === "ai" && !color ? palette.aiAccent : color;
}

export function drawElement(
  ctx: CanvasRenderingContext2D,
  el: BoardElement,
  theme: BoardTheme,
  revealProgress = 1,
  extraOpacity = 1,
  svgPaths?: Point[][]
): void {
  const palette = THEME_PALETTES[theme];
  const rc = getRoughCanvas(ctx.canvas);
  const strokeDash =
    el.layer === "draft"
      ? [7, 5]
      : el.strokeDash === "dashed"
        ? [8, 6]
        : el.strokeDash === "dotted"
          ? [2, 5]
          : undefined;

  ctx.save();
  ctx.globalAlpha = el.opacity * extraOpacity * (el.layer === "draft" ? 0.72 : 1);

  if (el.rotation) {
    const cx = el.x + el.w / 2;
    const cy = el.y + el.h / 2;
    ctx.translate(cx, cy);
    ctx.rotate(el.rotation);
    ctx.translate(-cx, -cy);
  }

  const isSketchy = el.style === "sketchy";
  const resolved = resolveElementColors(el, theme);
  const strokeColor = resolved.strokeColor;
  const baseFill = resolved.fillColor;

  // Progressive stroke-by-stroke SVG sketch reveal for AI illustrations & images (zero instant spawn!)
  if (revealProgress < 1 && el.type === "image") {
    const isDarkTheme = theme === "dark" || theme === "blueprint";
    const imgFade = svgPaths && svgPaths.length > 0
      ? Math.max(0, Math.min(1, (revealProgress - 0.68) / 0.32))
      : easeOutCubic(Math.max(0, Math.min(1, (revealProgress - 0.22) / 0.78)));

    // 1. Softly fade in the crisp rasterized SVG/image once ink strokes are mostly down
    if (el.assetUrl && typeof Image !== "undefined") {
      let img = imageCache.get(el.assetUrl);
      if (!img) {
        img = new Image();
        img.onload = () => notifyImageLoad();
        img.src = el.assetUrl;
        imageCache.set(el.assetUrl, img);
      }
      if (imgFade > 0.01 && img.complete && img.naturalWidth > 0) {
        ctx.save();
        ctx.globalAlpha = el.opacity * extraOpacity * imgFade;
        ctx.drawImage(img, el.x, el.y, el.w, el.h);
        ctx.restore();
      }
    }

    // 2. Draw extracted SVG paths stroke-by-stroke with live nib spark (fading gently as final SVG settles)
    if (svgPaths && svgPaths.length > 0) {
      const sketchT = easeInOutCubic(Math.min(1, revealProgress / 0.86));
      const strokeFade = revealProgress > 0.82 ? Math.max(0, 1 - (revealProgress - 0.82) / 0.18) : 1;
      const { completed, currentPartial, tip } = computeMultiPathTip(svgPaths, sketchT);
      if (strokeFade > 0.01) {
        ctx.save();
        ctx.globalAlpha = el.opacity * extraOpacity * strokeFade;
        ctx.strokeStyle = el.author.kind === "ai" ? palette.aiAccent : (isDarkTheme ? "#EAE8E3" : "#1B1C1A");
        ctx.lineWidth = Math.max(1.8, el.strokeWidth);
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        const drawPoly = (pts: Point[]) => {
          if (pts.length < 2) return;
          ctx.beginPath();
          ctx.moveTo(pts[0]!.x, pts[0]!.y);
          for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i]!.x, pts[i]!.y);
          ctx.stroke();
        };
        for (const p of completed) drawPoly(p);
        if (currentPartial.length >= 2) drawPoly(currentPartial);

        if (sketchT < 0.99) {
          ctx.fillStyle = palette.aiAccent;
          ctx.globalAlpha = 0.25 * strokeFade;
          ctx.beginPath();
          ctx.arc(tip.x, tip.y, 8.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.globalAlpha = strokeFade;
          ctx.beginPath();
          ctx.arc(tip.x, tip.y, 3, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }
    } else {
      // Fallback progressive border sweep for non-SVG images
      const outlineT = easeInOutCubic(Math.min(1, revealProgress / 0.6));
      const { partial } = computePolylineTip(computePerimeterPolyline(el), outlineT);
      if (partial.length >= 2) {
        ctx.save();
        ctx.strokeStyle = strokeColor;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(partial[0]!.x, partial[0]!.y);
        for (let i = 1; i < partial.length; i++) ctx.lineTo(partial[i]!.x, partial[i]!.y);
        ctx.stroke();
        ctx.restore();
      }
    }

    // Subtle final border fades in smoothly at end
    if (imgFade > 0.2) {
      ctx.save();
      ctx.globalAlpha = el.opacity * extraOpacity * imgFade;
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = 1;
      roundRect(ctx, el.x, el.y, el.w, el.h, 8);
      ctx.stroke();
      ctx.restore();
    }
    ctx.restore();
    return;
  }

  // Real progressive pen-drawing reveal for shapes (zero-snap for cards, frames, math, code_block, table!)
  if (
    revealProgress < 1 &&
    el.type !== "freehand" &&
    el.type !== "arrow" &&
    el.type !== "line"
  ) {
    const isDarkTheme = theme === "dark" || theme === "blueprint";
    const outlineT = easeInOutCubic(Math.min(1, revealProgress / 0.66));
    const fillAlpha = Math.max(0, Math.min(1, (revealProgress - 0.34) / 0.44));
    const textT = Math.max(0, Math.min(1, (revealProgress - 0.56) / 0.44));

    const fill =
      baseFill ??
      (el.type === "sticky"
        ? palette.stickyFill
        : el.type === "code_block"
          ? palette.codeFill
          : el.type === "frame"
            ? palette.frameFill
            : el.type === "text"
              ? undefined
              : palette.cardFill);

    // 1. Soft wash fill fades in as perimeter closes
    if (fill && fillAlpha > 0.01) {
      ctx.save();
      ctx.globalAlpha = el.opacity * extraOpacity * fillAlpha * (el.layer === "draft" ? 0.65 : 1);
      ctx.fillStyle = fill;
      if (el.type === "ellipse") {
        ctx.beginPath();
        ctx.ellipse(el.x + el.w / 2, el.y + el.h / 2, el.w / 2, el.h / 2, 0, 0, Math.PI * 2);
        ctx.fill();
      } else if (el.type === "diamond") {
        ctx.beginPath();
        ctx.moveTo(el.x + el.w / 2, el.y);
        ctx.lineTo(el.x + el.w, el.y + el.h / 2);
        ctx.lineTo(el.x + el.w / 2, el.y + el.h);
        ctx.lineTo(el.x, el.y + el.h / 2);
        ctx.closePath();
        ctx.fill();
      } else {
        roundRect(ctx, el.x, el.y, el.w, el.h, el.type === "frame" ? 12 : el.type === "sticky" ? 6 : 8);
        ctx.fill();
      }
      ctx.restore();
    }

    // 1b. Progressive table chrome (header tint + zebra + ruled grid lines) so table never snaps from raw markdown!
    if (el.type === "table" && fillAlpha > 0.02) {
      const tbl = parseMarkdownTable(el.text ?? "");
      const cols = Math.max(1, tbl.headers.length);
      const totalRows = Math.max(1, 1 + tbl.rows.length);
      const colW = el.w / cols;
      const rowH = Math.min(46, Math.max(28, el.h / totalRows));
      const gridT = easeOutCubic(Math.max(0, Math.min(1, (revealProgress - 0.36) / 0.34)));

      ctx.save();
      roundRect(ctx, el.x, el.y, el.w, el.h, 8);
      ctx.clip();
      ctx.globalAlpha = el.opacity * extraOpacity * fillAlpha;
      ctx.fillStyle = palette.aiSoft;
      ctx.fillRect(el.x, el.y, el.w, rowH);
      for (let r = 1; r < totalRows; r++) {
        if (r % 2 === 0) {
          ctx.fillStyle = isDarkTheme ? "rgba(255,255,255,0.025)" : "rgba(27,28,26,0.022)";
          ctx.fillRect(el.x, el.y + r * rowH, el.w, rowH);
        }
      }
      if (gridT > 0.01) {
        ctx.strokeStyle = palette.gridStrong;
        ctx.lineWidth = 1;
        for (let r = 1; r < totalRows; r++) {
          const ry = el.y + r * rowH;
          ctx.beginPath();
          ctx.moveTo(el.x, ry);
          ctx.lineTo(el.x + el.w * gridT, ry);
          ctx.stroke();
        }
        for (let c = 1; c < cols; c++) {
          const rx = el.x + c * colW;
          ctx.beginPath();
          ctx.moveTo(rx, el.y);
          ctx.lineTo(rx, el.y + el.h * gridT);
          ctx.stroke();
        }
      }
      ctx.restore();
    }

    // 1c. Progressive code_block header bar & math badge
    if (el.type === "code_block" && fillAlpha > 0.05) {
      ctx.save();
      ctx.globalAlpha = el.opacity * extraOpacity * fillAlpha;
      ctx.fillStyle = isDarkTheme ? "rgba(106, 213, 218, 0.12)" : "rgba(0, 105, 109, 0.12)";
      roundRect(ctx, el.x + 1, el.y + 1, el.w - 2, 24, 6);
      ctx.fill();
      ctx.font = `600 10.5px "DM Mono", monospace`;
      ctx.fillStyle = palette.aiAccent;
      ctx.fillText((el.language ?? "code").toUpperCase(), el.x + 12, el.y + 16);
      ctx.restore();
    } else if (el.type === "math" && fillAlpha > 0.05) {
      ctx.save();
      ctx.globalAlpha = el.opacity * extraOpacity * fillAlpha;
      ctx.font = `600 10px "DM Mono", monospace`;
      ctx.fillStyle = palette.aiAccent;
      ctx.fillText("∑ FORMULA", el.x + 12, el.y + 15);
      ctx.restore();
    }

    // 2. Seamless progressive outline (uses EXACT RoughJS vertices on sketchy shapes -> zero snap at 100%!)
    if (el.type !== "text") {
      const perimeter = getSeamlessSketchOutline(el, strokeColor, strokeDash) ?? computePerimeterPolyline(el);
      const { partial, tip } = computePolylineTip(perimeter, outlineT);
      if (partial.length >= 2) {
        ctx.save();
        ctx.strokeStyle = strokeColor;
        ctx.lineWidth = el.type === "frame" ? 1.5 : el.strokeWidth;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        if (el.type === "frame") {
          ctx.setLineDash(el.layer === "draft" ? [7, 5] : [6, 4]);
        } else if (strokeDash) {
          ctx.setLineDash(strokeDash);
        }
        ctx.beginPath();
        ctx.moveTo(partial[0]!.x, partial[0]!.y);
        for (let i = 1; i < partial.length; i++) {
          ctx.lineTo(partial[i]!.x, partial[i]!.y);
        }
        ctx.stroke();
        ctx.setLineDash([]);
        if (outlineT < 0.99) {
          // Subtle luminous ink nib spark at active drawing point
          ctx.fillStyle = strokeColor;
          ctx.globalAlpha = 0.25;
          ctx.beginPath();
          ctx.arc(tip.x, tip.y, 9, 0, Math.PI * 2);
          ctx.fill();
          ctx.globalAlpha = 1;
          ctx.beginPath();
          ctx.arc(tip.x, tip.y, 3.2, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }
    }

    // 3. Zero-snap rich progressive text reveal
    if (el.text && textT > 0.02) {
      ctx.save();
      ctx.globalAlpha = el.opacity * extraOpacity * Math.min(1, textT * 1.4);
      if (el.type === "frame") {
        const charCount = Math.max(1, Math.ceil(el.text.length * textT));
        ctx.font = `600 12px "DM Mono", monospace`;
        ctx.fillStyle = el.author.kind === "ai" ? palette.aiAccent : palette.inkMuted;
        ctx.fillText(el.text.slice(0, charCount).toUpperCase(), el.x + 14, el.y + 22);
      } else if (el.type === "math") {
        // Format LaTeX BEFORE slicing so raw backslashes never flash!
        const pretty = formatMathText(el.text);
        const charCount = Math.max(1, Math.ceil(pretty.length * textT));
        ctx.font = `500 ${Math.max(16, el.fontSize + 2)}px "DM Sans", Georgia, serif`;
        ctx.fillStyle = resolved.textColor;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(pretty.slice(0, charCount), el.x + el.w / 2, el.y + el.h / 2 + 6, Math.max(40, el.w - 28));
      } else if (el.type === "code_block") {
        // Syntax-highlighted progressive code reveal line-by-line
        const totalChars = el.text.length;
        let remaining = Math.max(1, Math.ceil(totalChars * textT));
        ctx.font = `400 12.5px "DM Mono", monospace`;
        ctx.textBaseline = "top";
        const codeLines = el.text.split(/\r?\n/);
        const maxRight = el.x + el.w - 10;
        for (let li = 0; li < codeLines.length && remaining > 0; li++) {
          const ly = el.y + 34 + li * 19;
          if (ly > el.y + el.h - 14) break;
          let cx = el.x + 12;
          const tokens = tokenizeCodeLine(codeLines[li]!, el.language);
          for (const tok of tokens) {
            if (remaining <= 0 || cx >= maxRight) break;
            const visible = tok.text.length <= remaining ? tok.text : tok.text.slice(0, remaining);
            ctx.fillStyle = getCodeTokenColor(tok.kind, isDarkTheme);
            ctx.fillText(visible, cx, ly);
            cx += ctx.measureText(visible).width;
            remaining -= visible.length;
          }
          remaining -= 1; // newline budget
        }
      } else if (el.type === "table") {
        // Progressive cell-by-cell table text reveal matching final layout exactly
        const tbl = parseMarkdownTable(el.text);
        const cols = Math.max(1, tbl.headers.length);
        const totalRows = Math.max(1, 1 + tbl.rows.length);
        const colW = el.w / cols;
        const rowH = Math.min(46, Math.max(28, el.h / totalRows));
        const allCells = [tbl.headers, ...tbl.rows];
        const totalCells = Math.max(1, allCells.length * cols);
        const visibleCells = Math.max(1, Math.ceil(totalCells * textT));

        roundRect(ctx, el.x, el.y, el.w, el.h, 8);
        ctx.clip();
        ctx.textBaseline = "middle";
        ctx.textAlign = "left";
        ctx.fillStyle = resolved.textColor;

        let cellIdx = 0;
        ctx.font = `600 12.5px "DM Sans", sans-serif`;
        for (let ci = 0; ci < tbl.headers.length; ci++) {
          if (cellIdx++ >= visibleCells) break;
          ctx.fillText(tbl.headers[ci]!, el.x + ci * colW + 10, el.y + rowH / 2, Math.max(16, colW - 20));
        }
        ctx.font = `400 12.5px "Commissioner", sans-serif`;
        for (let ri = 0; ri < tbl.rows.length; ri++) {
          const cy = el.y + (ri + 1) * rowH + rowH / 2;
          if (cy > el.y + el.h - 4) break;
          const row = tbl.rows[ri]!;
          for (let ci = 0; ci < row.length; ci++) {
            if (cellIdx++ >= visibleCells) break;
            ctx.fillText(row[ci]!, el.x + ci * colW + 10, cy, Math.max(16, colW - 20));
          }
        }
      } else {
        const charCount = Math.max(1, Math.ceil(el.text.length * textT));
        const partialEl: BoardElement = { ...el, text: el.text.slice(0, charCount) };
        if (el.type === "text" && el.annotationKind === "hint") {
          ctx.fillStyle = palette.humanSoft;
          ctx.strokeStyle = palette.redPen;
          ctx.lineWidth = 1;
          roundRect(ctx, el.x - 6, el.y - 2, el.w + 12, el.h + 4, 8);
          ctx.fill();
          ctx.stroke();
        }
        drawWrappedText(ctx, partialEl, palette, el.type === "text" ? 4 : 14, resolved);
      }
      ctx.restore();
    }

    ctx.restore();
    return;
  }

  switch (el.type) {
    case "frame": {
      ctx.fillStyle = baseFill ?? palette.frameFill;
      roundRect(ctx, el.x, el.y, el.w, el.h, 12);
      ctx.fill();
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = 1.5;
      ctx.setLineDash(el.layer === "draft" ? [7, 5] : [6, 4]);
      roundRect(ctx, el.x, el.y, el.w, el.h, 12);
      ctx.stroke();
      ctx.setLineDash([]);
      if (el.text) {
        ctx.font = `600 12px "DM Mono", monospace`;
        ctx.fillStyle = el.author.kind === "ai" ? palette.aiAccent : palette.inkMuted;
        ctx.fillText(el.text.toUpperCase(), el.x + 14, el.y + 22);
      }
      break;
    }

    case "table": {
      const fill = baseFill ?? palette.cardFill;
      ctx.save();
      ctx.shadowColor = theme === "dark" || theme === "blueprint" ? "rgba(0,0,0,0.35)" : "rgba(27,28,26,0.07)";
      ctx.shadowBlur = 10;
      ctx.shadowOffsetY = 3;
      ctx.fillStyle = fill;
      roundRect(ctx, el.x, el.y, el.w, el.h, 8);
      ctx.fill();
      ctx.restore();

      const tbl = parseMarkdownTable(el.text ?? "");
      const cols = Math.max(1, tbl.headers.length);
      const totalRows = Math.max(1, 1 + tbl.rows.length);
      const colW = el.w / cols;
      const rowH = Math.min(46, Math.max(28, el.h / totalRows));

      // Header row tint
      ctx.save();
      roundRect(ctx, el.x, el.y, el.w, el.h, 8);
      ctx.clip();
      ctx.fillStyle = palette.aiSoft;
      ctx.fillRect(el.x, el.y, el.w, rowH);

      // Zebra tint on alternating rows
      for (let r = 1; r < totalRows; r++) {
        if (r % 2 === 0) {
          ctx.fillStyle = theme === "dark" || theme === "blueprint" ? "rgba(255,255,255,0.025)" : "rgba(27,28,26,0.022)";
          ctx.fillRect(el.x, el.y + r * rowH, el.w, rowH);
        }
      }

      // Grid lines
      ctx.strokeStyle = palette.gridStrong;
      ctx.lineWidth = 1;
      for (let r = 1; r < totalRows; r++) {
        const ry = el.y + r * rowH;
        ctx.beginPath();
        ctx.moveTo(el.x, ry);
        ctx.lineTo(el.x + el.w, ry);
        ctx.stroke();
      }
      for (let c = 1; c < cols; c++) {
        const rx = el.x + c * colW;
        ctx.beginPath();
        ctx.moveTo(rx, el.y);
        ctx.lineTo(rx, el.y + el.h);
        ctx.stroke();
      }

      // Header text & body cells
      ctx.textBaseline = "middle";
      ctx.textAlign = "left";
      ctx.font = `600 12.5px "DM Sans", sans-serif`;
      ctx.fillStyle = resolved.textColor;
      tbl.headers.forEach((hText, ci) => {
        ctx.fillText(hText, el.x + ci * colW + 10, el.y + rowH / 2, Math.max(16, colW - 20));
      });
      ctx.font = `400 12.5px "Commissioner", sans-serif`;
      tbl.rows.forEach((row, ri) => {
        const cy = el.y + (ri + 1) * rowH + rowH / 2;
        if (cy > el.y + el.h - 4) return;
        row.forEach((cell, ci) => {
          ctx.fillText(cell, el.x + ci * colW + 10, cy, Math.max(16, colW - 20));
        });
      });
      ctx.restore();

      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = el.strokeWidth;
      if (strokeDash) ctx.setLineDash(strokeDash);
      roundRect(ctx, el.x, el.y, el.w, el.h, 8);
      ctx.stroke();
      ctx.setLineDash([]);
      break;
    }

    case "rect":
    case "sticky":
    case "code_block":
    case "subboard_portal":
    case "math": {
      const fill =
        baseFill ??
        (el.type === "sticky"
          ? palette.stickyFill
          : el.type === "code_block"
            ? palette.codeFill
            : palette.cardFill);
      const border = el.type === "sticky" && el.strokeColor === "#1f2328" ? palette.stickyStroke : strokeColor;
      const isDarkTheme = theme === "dark" || theme === "blueprint";

      // Subtle tactile elevation shadow for crisp hierarchy
      if (revealProgress >= 0.99 && el.opacity >= 0.85) {
        ctx.save();
        ctx.shadowColor = isDarkTheme ? "rgba(0,0,0,0.34)" : "rgba(27,28,26,0.07)";
        ctx.shadowBlur = el.type === "sticky" ? 12 : 8;
        ctx.shadowOffsetY = el.type === "sticky" ? 4 : 2;
        ctx.fillStyle = fill;
        roundRect(ctx, el.x, el.y, el.w, el.h, el.type === "sticky" ? 6 : 8);
        ctx.fill();
        ctx.restore();
      }

      if (isSketchy && el.type !== "code_block") {
        rc.rectangle(el.x, el.y, el.w, el.h, {
          seed: el.seed,
          roughness: el.type === "sticky" ? 0.65 : 0.72,
          bowing: 0.45,
          disableMultiStroke: true,
          stroke: border,
          strokeWidth: el.strokeWidth,
          strokeLineDash: strokeDash,
          fill,
          fillStyle: "solid"
        });
      } else {
        ctx.fillStyle = fill;
        roundRect(ctx, el.x, el.y, el.w, el.h, el.type === "sticky" ? 6 : 8);
        ctx.fill();
        ctx.strokeStyle = border;
        ctx.lineWidth = el.strokeWidth;
        if (strokeDash) ctx.setLineDash(strokeDash);
        roundRect(ctx, el.x, el.y, el.w, el.h, el.type === "sticky" ? 6 : 8);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      if (el.type === "sticky") {
        // Subtle corner fold detail for tactile paper feel
        ctx.save();
        ctx.fillStyle = isDarkTheme ? "rgba(255,255,255,0.09)" : "rgba(27,28,26,0.07)";
        ctx.beginPath();
        ctx.moveTo(el.x + el.w - 14, el.y + el.h);
        ctx.lineTo(el.x + el.w, el.y + el.h - 14);
        ctx.lineTo(el.x + el.w - 14, el.y + el.h - 14);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }

      if (el.semanticRole === "quiz_blank") {
        ctx.font = `600 10px "DM Mono", monospace`;
        ctx.fillStyle = palette.humanAccent;
        ctx.fillText("YOUR TURN · DOUBLE-CLICK", el.x + 12, el.y + el.h - 10);
      }

      if (el.type === "subboard_portal") {
        ctx.font = `600 11px "DM Mono", monospace`;
        ctx.fillStyle = palette.aiAccent;
        ctx.fillText("↗ SUB-BOARD", el.x + 14, el.y + el.h - 12);
      }

      if (el.type === "math") {
        ctx.font = `600 10px "DM Mono", monospace`;
        ctx.fillStyle = palette.aiAccent;
        ctx.fillText("∑ FORMULA", el.x + 12, el.y + 15);
        if (el.text) {
          const pretty = formatMathText(el.text);
          ctx.save();
          ctx.font = `500 ${Math.max(16, el.fontSize + 2)}px "DM Sans", Georgia, serif`;
          ctx.fillStyle = resolved.textColor;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(pretty, el.x + el.w / 2, el.y + el.h / 2 + 6, Math.max(40, el.w - 28));
          ctx.restore();
        }
        break;
      }

      if (el.type === "code_block") {
        ctx.fillStyle = isDarkTheme ? "rgba(106, 213, 218, 0.12)" : "rgba(0, 105, 109, 0.12)";
        roundRect(ctx, el.x + 1, el.y + 1, el.w - 2, 24, 6);
        ctx.fill();
        ctx.font = `600 10.5px "DM Mono", monospace`;
        ctx.fillStyle = palette.aiAccent;
        ctx.fillText((el.language ?? "code").toUpperCase(), el.x + 12, el.y + 16);

        if (el.text) {
          ctx.save();
          ctx.font = `400 12.5px "DM Mono", monospace`;
          ctx.textBaseline = "top";
          const codeLines = el.text.split(/\r?\n/);
          const maxRight = el.x + el.w - 10;
          for (let li = 0; li < codeLines.length; li++) {
            const ly = el.y + 34 + li * 19;
            if (ly > el.y + el.h - 14) break;
            let cx = el.x + 12;
            const tokens = tokenizeCodeLine(codeLines[li]!, el.language);
            for (const tok of tokens) {
              if (cx >= maxRight) break;
              ctx.fillStyle = getCodeTokenColor(tok.kind, isDarkTheme);
              ctx.fillText(tok.text, cx, ly);
              cx += ctx.measureText(tok.text).width;
            }
          }
          ctx.restore();
        }
        break;
      }

      if (el.text) {
        drawWrappedText(ctx, el, palette, 14, resolved);
      }
      break;
    }

    case "image": {
      if (el.assetUrl && typeof Image !== "undefined") {
        let img = imageCache.get(el.assetUrl);
        if (!img) {
          img = new Image();
          img.onload = () => notifyImageLoad();
          img.src = el.assetUrl;
          imageCache.set(el.assetUrl, img);
        }
        if (img.complete && img.naturalWidth > 0) {
          ctx.drawImage(img, el.x, el.y, el.w, el.h);
        } else {
          ctx.fillStyle = palette.codeFill;
          roundRect(ctx, el.x, el.y, el.w, el.h, 8);
          ctx.fill();
          ctx.font = `500 12px "DM Mono", monospace`;
          ctx.fillStyle = palette.inkMuted;
          ctx.fillText("Loading image…", el.x + 14, el.y + 24);
        }
      }
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = 1;
      roundRect(ctx, el.x, el.y, el.w, el.h, 8);
      ctx.stroke();
      break;
    }

    case "ellipse": {
      const fill = baseFill ?? palette.cardFill;
      if (isSketchy) {
        rc.ellipse(el.x + el.w / 2, el.y + el.h / 2, el.w, el.h, {
          seed: el.seed,
          roughness: 1.05,
          stroke: strokeColor,
          strokeWidth: el.strokeWidth,
          strokeLineDash: strokeDash,
          fill,
          fillStyle: "solid"
        });
      } else {
        ctx.beginPath();
        ctx.ellipse(el.x + el.w / 2, el.y + el.h / 2, el.w / 2, el.h / 2, 0, 0, Math.PI * 2);
        ctx.fillStyle = fill;
        ctx.fill();
        ctx.strokeStyle = strokeColor;
        ctx.lineWidth = el.strokeWidth;
        if (strokeDash) ctx.setLineDash(strokeDash);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      if (el.text) drawWrappedText(ctx, el, palette, 14, resolved);
      break;
    }

    case "diamond": {
      const fill = baseFill ?? palette.cardFill;
      const pts: Array<[number, number]> = [
        [el.x + el.w / 2, el.y],
        [el.x + el.w, el.y + el.h / 2],
        [el.x + el.w / 2, el.y + el.h],
        [el.x, el.y + el.h / 2]
      ];
      if (isSketchy) {
        rc.polygon(pts, {
          seed: el.seed,
          roughness: 1.0,
          stroke: strokeColor,
          strokeWidth: el.strokeWidth,
          strokeLineDash: strokeDash,
          fill,
          fillStyle: "solid"
        });
      } else {
        ctx.beginPath();
        ctx.moveTo(pts[0]![0], pts[0]![1]);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i]![0], pts[i]![1]);
        ctx.closePath();
        ctx.fillStyle = fill;
        ctx.fill();
        ctx.strokeStyle = strokeColor;
        ctx.lineWidth = el.strokeWidth;
        if (strokeDash) ctx.setLineDash(strokeDash);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      if (el.text) drawWrappedText(ctx, el, palette, 14, resolved);
      break;
    }

    case "text": {
      if (el.text) {
        if (el.annotationKind === "hint") {
          ctx.fillStyle = palette.humanSoft;
          ctx.strokeStyle = palette.redPen;
          ctx.lineWidth = 1;
          roundRect(ctx, el.x - 6, el.y - 2, el.w + 12, el.h + 4, 8);
          ctx.fill();
          ctx.stroke();
        }
        drawWrappedText(ctx, el, palette, 4, resolved);
      }
      break;
    }

    case "freehand": {
      if (!el.points || el.points.length < 2) break;
      const count = Math.max(2, Math.ceil(el.points.length * revealProgress));
      const slice = el.points.slice(0, count);
      const path = getFreehandPath2D(slice, Math.max(2, el.strokeWidth * 1.45));
      if (path) {
        ctx.fillStyle = strokeColor;
        ctx.fill(path);
      }
      break;
    }

    case "arrow":
    case "line": {
      if (!el.points || el.points.length < 2) break;
      const shaftT = revealProgress < 1 ? easeOutCubic(Math.min(1, revealProgress / 0.86)) : 1;
      const { partial, tip } = computePolylineTip(el.points, shaftT);
      if (partial.length < 2) break;

      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = el.strokeWidth;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      if (isSketchy && revealProgress >= 1) {
        rc.linearPath(
          partial.map((p) => [p.x, p.y] as [number, number]),
          {
            seed: el.seed,
            roughness: 0.65,
            bowing: 0.35,
            disableMultiStroke: true,
            stroke: strokeColor,
            strokeWidth: el.strokeWidth,
            strokeLineDash: strokeDash
          }
        );
      } else {
        if (strokeDash) ctx.setLineDash(strokeDash);
        ctx.beginPath();
        ctx.moveTo(partial[0]!.x, partial[0]!.y);
        for (let i = 1; i < partial.length; i++) {
          ctx.lineTo(partial[i]!.x, partial[i]!.y);
        }
        ctx.stroke();
        ctx.setLineDash([]);
      }

      if (revealProgress < 0.86) {
        ctx.save();
        ctx.fillStyle = strokeColor;
        ctx.globalAlpha = 0.28;
        ctx.beginPath();
        ctx.arc(tip.x, tip.y, 7.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      if (el.type === "arrow" && el.endArrow !== "none" && revealProgress > 0.78) {
        drawArrowhead(ctx, partial[partial.length - 2]!, partial[partial.length - 1]!, strokeColor, el.strokeWidth);
      }
      if (el.type === "arrow" && el.startArrow !== "none" && revealProgress > 0.2) {
        drawArrowhead(ctx, partial[1]!, partial[0]!, strokeColor, el.strokeWidth);
      }
      if (el.text && revealProgress > 0.56) {
        // Compute true geometric midpoint of the longest polyline segment
        let bestMid = {
          x: (partial[0]!.x + partial[partial.length - 1]!.x) / 2,
          y: (partial[0]!.y + partial[partial.length - 1]!.y) / 2
        };
        let bestLen = -1;
        for (let i = 0; i < partial.length - 1; i++) {
          const a = partial[i]!;
          const b = partial[i + 1]!;
          const len = Math.hypot(b.x - a.x, b.y - a.y);
          if (len > bestLen) {
            bestLen = len;
            bestMid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
          }
        }
        const labelAlpha = Math.min(1, (revealProgress - 0.56) / 0.34);
        ctx.save();
        ctx.globalAlpha *= labelAlpha;
        ctx.font = `500 12px "DM Mono", monospace`;
        const tw = ctx.measureText(el.text).width;
        ctx.fillStyle = palette.bg;
        roundRect(ctx, bestMid.x - tw / 2 - 6, bestMid.y - 11, tw + 12, 20, 5);
        ctx.fill();
        ctx.strokeStyle = palette.gridStrong;
        ctx.lineWidth = 1;
        roundRect(ctx, bestMid.x - tw / 2 - 6, bestMid.y - 11, tw + 12, 20, 5);
        ctx.stroke();
        ctx.fillStyle = palette.ink;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(el.text, bestMid.x, bestMid.y - 1);
        ctx.textAlign = "left";
        ctx.restore();
      }
      break;
    }

    default:
      break;
  }

  if (el.locked) {
    ctx.font = `600 10px "DM Mono", monospace`;
    ctx.fillStyle = palette.inkMuted;
    ctx.fillText("LOCK", el.x + el.w - 32, el.y - 6);
  }

  const rawComments = el.meta?.comments;
  if (Array.isArray(rawComments)) {
    const openCount = rawComments.filter((c) => c && typeof c === "object" && !(c as { resolved?: boolean }).resolved).length;
    if (openCount > 0) {
      const bx = el.x + el.w - 10;
      const by = el.y - 4;
      ctx.save();
      ctx.fillStyle = palette.humanAccent;
      ctx.beginPath();
      ctx.arc(bx, by, 10, 0, Math.PI * 2);
      ctx.fill();
      ctx.font = `700 10px "DM Mono", monospace`;
      ctx.fillStyle = theme === "dark" || theme === "blueprint" ? "#161715" : "#FFFFFF";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(openCount), bx, by + 0.5);
      ctx.restore();
    }
  }

  ctx.restore();
}

function drawWrappedText(
  ctx: CanvasRenderingContext2D,
  el: BoardElement,
  palette: ThemePalette,
  pad = 14,
  resolvedText?: { textColor: string; mutedTextColor: string }
): void {
  if (!el.text) return;
  const isMono = el.type === "code_block" || el.type === "math";
  const fontSize = el.type === "code_block" ? 13 : el.fontSize;
  const fontFamily = isMono ? `"DM Mono", monospace` : `"Commissioner", "DM Sans", sans-serif`;
  ctx.font = `${el.type === "rect" || el.type === "diamond" ? "500" : "400"} ${fontSize}px ${fontFamily}`;
  ctx.fillStyle = resolvedText
    ? resolvedText.textColor
    : el.type === "text" && el.strokeColor !== "#1f2328"
      ? el.strokeColor
      : el.annotationKind === "hint"
        ? palette.redPen
        : palette.ink;
  ctx.textBaseline = "top";

  const maxWidth = Math.max(24, el.w - pad * 2);
  const rawLines = el.text.split("\n");
  const lines: string[] = [];

  for (const raw of rawLines) {
    const words = raw.split(" ");
    let current = "";
    for (const word of words) {
      const test = current ? `${current} ${word}` : word;
      if (ctx.measureText(test).width > maxWidth && current) {
        lines.push(current);
        current = word;
      } else {
        current = test;
      }
    }
    lines.push(current);
  }

  const lineH = fontSize * 1.42;
  const totalH = lines.length * lineH;
  const startY =
    el.type === "sticky" || el.type === "code_block" || el.type === "text"
      ? el.y + pad
      : el.y + Math.max(pad, (el.h - totalH) / 2);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const y = startY + i * lineH;
    if (y > el.y + el.h - 4) break;
    if (el.textAlign === "center" || el.type === "diamond" || el.type === "ellipse") {
      ctx.textAlign = "center";
      ctx.fillText(line, el.x + el.w / 2, y, maxWidth);
    } else if (el.textAlign === "right") {
      ctx.textAlign = "right";
      ctx.fillText(line, el.x + el.w - pad, y, maxWidth);
    } else {
      ctx.textAlign = "left";
      // Subtle bold first line on structured node cards with multi-line subtext
      if (i === 0 && lines.length > 1 && el.type === "rect") {
        ctx.font = `600 ${fontSize}px "DM Sans", sans-serif`;
      } else if (i === 1 && el.type === "rect") {
        ctx.font = `400 ${Math.max(12, fontSize - 2)}px "DM Mono", monospace`;
        ctx.fillStyle = resolvedText ? resolvedText.mutedTextColor : palette.inkMuted;
      }
      ctx.fillText(line, el.x + pad, y, maxWidth);
    }
  }
  ctx.textAlign = "left";
}

function drawArrowhead(
  ctx: CanvasRenderingContext2D,
  prev: Point,
  tip: Point,
  color: string,
  width: number
): void {
  const angle = Math.atan2(tip.y - prev.y, tip.x - prev.x);
  const len = Math.max(10, width * 4.2);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(tip.x, tip.y);
  ctx.lineTo(tip.x - len * Math.cos(angle - Math.PI / 6), tip.y - len * Math.sin(angle - Math.PI / 6));
  ctx.lineTo(tip.x - len * Math.cos(angle + Math.PI / 6), tip.y - len * Math.sin(angle + Math.PI / 6));
  ctx.closePath();
  ctx.fill();
}

export function slicePolyline(points: Point[], progress: number): Point[] {
  if (progress >= 1 || points.length < 2) return points;
  let total = 0;
  const segs: number[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const d = Math.hypot(points[i + 1]!.x - points[i]!.x, points[i + 1]!.y - points[i]!.y);
    segs.push(d);
    total += d;
  }
  const target = total * Math.max(0, progress);
  const out: Point[] = [points[0]!];
  let acc = 0;
  for (let i = 0; i < segs.length; i++) {
    const len = segs[i]!;
    if (acc + len >= target) {
      const rem = len > 0 ? (target - acc) / len : 0;
      const a = points[i]!;
      const b = points[i + 1]!;
      out.push({ x: a.x + (b.x - a.x) * rem, y: a.y + (b.y - a.y) * rem });
      break;
    }
    acc += len;
    out.push(points[i + 1]!);
  }
  return out;
}

export function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

export function drawLiveOverlay(
  ctx: CanvasRenderingContext2D,
  theme: BoardTheme,
  camera: CameraState,
  animatedStrokes: AnimatedStroke[],
  lasers: LaserTrail[],
  rings: HighlightRing[],
  cursors: Iterable<LiveCursor>,
  selectedElements: BoardElement[],
  draftStroke: BoardElement | null,
  now = performance.now(),
  marqueeRect: { x: number; y: number; w: number; h: number } | null = null,
  snapGuides: SnapGuide[] = [],
  emphasisMarks: EmphasisMark[] = [],
  edgeWalks: EdgeWalk[] = [],
  spotlight: SpotlightState | null = null,
  spotlightElements: BoardElement[] = [],
  viewportWorld?: { x: number; y: number; w: number; h: number },
  moves: MoveAnimation[] = []
): void {
  const palette = THEME_PALETTES[theme];

  // Spotlight focus veil: gently dims background nodes while keeping target cluster razor crisp!
  if (spotlight && spotlightElements.length > 0 && viewportWorld) {
    const elapsed = now - spotlight.startedAt;
    const t = Math.min(1, elapsed / spotlight.durationMs);
    const fadeIn = Math.min(1, elapsed / 260);
    const fadeOut = t < 0.82 ? 1 : Math.max(0, 1 - (t - 0.82) / 0.18);
    const veilAlpha = 0.58 * fadeIn * fadeOut;
    if (veilAlpha > 0.01) {
      ctx.save();
      ctx.globalAlpha = veilAlpha;
      ctx.fillStyle = palette.bg;
      ctx.fillRect(viewportWorld.x - 40, viewportWorld.y - 40, viewportWorld.w + 80, viewportWorld.h + 80);
      ctx.restore();

      const accent = resolveAccentColor(spotlight.color, "ai", theme);
      for (const el of spotlightElements) {
        drawElement(ctx, el, theme, 1, 1);
        ctx.save();
        ctx.globalAlpha = 0.42 * fadeIn * fadeOut;
        ctx.strokeStyle = accent;
        ctx.lineWidth = 2.4 / camera.zoom;
        roundRect(ctx, el.x - 6 / camera.zoom, el.y - 6 / camera.zoom, el.w + 12 / camera.zoom, el.h + 12 / camera.zoom, 12 / camera.zoom);
        ctx.stroke();
        ctx.restore();
      }
      if (spotlight.label) {
        const first = spotlightElements[0]!;
        ctx.save();
        ctx.globalAlpha = fadeIn * fadeOut;
        ctx.font = `600 ${12 / camera.zoom}px "DM Sans", sans-serif`;
        const tw = ctx.measureText(spotlight.label).width;
        const lx = first.x;
        const ly = first.y - 28 / camera.zoom;
        ctx.fillStyle = accent;
        roundRect(ctx, lx, ly, tw + 16 / camera.zoom, 22 / camera.zoom, 11 / camera.zoom);
        ctx.fill();
        ctx.fillStyle = isLightHex(accent) ? "#1B1C1A" : "#FFFFFF";
        ctx.textBaseline = "middle";
        ctx.fillText(spotlight.label, lx + 8 / camera.zoom, ly + 11 / camera.zoom);
        ctx.restore();
      }
    }
  }

  // Magnetic alignment snap guides while dragging human shapes
  if (snapGuides.length > 0) {
    ctx.save();
    ctx.strokeStyle = palette.aiAccent;
    ctx.lineWidth = 1 / camera.zoom;
    ctx.setLineDash([4 / camera.zoom, 4 / camera.zoom]);
    ctx.globalAlpha = 0.72;
    for (const g of snapGuides) {
      ctx.beginPath();
      if (g.axis === "x") {
        ctx.moveTo(g.value, g.start);
        ctx.lineTo(g.value, g.end);
      } else {
        ctx.moveTo(g.start, g.value);
        ctx.lineTo(g.end, g.value);
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  // Marquee multi-select box
  if (marqueeRect) {
    ctx.save();
    ctx.fillStyle = "rgba(0, 105, 109, 0.08)";
    ctx.strokeStyle = palette.aiAccent;
    ctx.lineWidth = 1.25 / camera.zoom;
    ctx.setLineDash([5 / camera.zoom, 4 / camera.zoom]);
    ctx.fillRect(marqueeRect.x, marqueeRect.y, marqueeRect.w, marqueeRect.h);
    ctx.strokeRect(marqueeRect.x, marqueeRect.y, marqueeRect.w, marqueeRect.h);
    ctx.restore();
  }

  // Animated in-progress AI strokes (including stroke-by-stroke SVG sketches)
  for (const s of animatedStrokes) {
    drawElement(ctx, s.element, theme, s.progress, s.fadeOpacity, s.svgPaths);
  }

  // Smoothly gliding AI-moved elements with subtle lift shadow
  for (const m of moves) {
    const eased = easeInOutCubic(m.progress);
    const curX = m.fromX + (m.toX - m.fromX) * eased;
    const curY = m.fromY + (m.toY - m.fromY) * eased;
    const lift = Math.sin(m.progress * Math.PI);
    const ghostEl: BoardElement = { ...m.element, x: curX, y: curY };
    ctx.save();
    ctx.shadowColor = theme === "dark" || theme === "blueprint" ? "rgba(0,0,0,0.42)" : "rgba(27,28,26,0.16)";
    ctx.shadowBlur = 14 * lift + 4;
    ctx.shadowOffsetY = 6 * lift + 2;
    drawElement(ctx, ghostEl, theme, 1, 0.96);
    ctx.restore();
  }

  // Human in-progress stroke / shape preview
  if (draftStroke) {
    drawElement(ctx, draftStroke, theme, 1, 0.92);
  }

  // Selection outlines & resize handles
  for (const el of selectedElements) {
    ctx.save();
    ctx.strokeStyle = palette.selection;
    ctx.lineWidth = 1.5 / camera.zoom;
    ctx.setLineDash([4 / camera.zoom, 3 / camera.zoom]);
    ctx.strokeRect(el.x - 5 / camera.zoom, el.y - 5 / camera.zoom, el.w + 10 / camera.zoom, el.h + 10 / camera.zoom);
    ctx.setLineDash([]);
    const hs = 8 / camera.zoom;
    const handles = [
      [el.x - 5 / camera.zoom, el.y - 5 / camera.zoom],
      [el.x + el.w + 5 / camera.zoom, el.y - 5 / camera.zoom],
      [el.x + el.w + 5 / camera.zoom, el.y + el.h + 5 / camera.zoom],
      [el.x - 5 / camera.zoom, el.y + el.h + 5 / camera.zoom]
    ];
    ctx.fillStyle = palette.bg;
    for (const [hx, hy] of handles) {
      ctx.fillRect(hx! - hs / 2, hy! - hs / 2, hs, hs);
      ctx.strokeRect(hx! - hs / 2, hy! - hs / 2, hs, hs);
    }
    ctx.restore();
  }

  // Red-pen spotlight circles — draw themselves with a brisk 360° hand sweep first!
  for (const r of rings) {
    const ringColor = resolveAccentColor(r.color, "ai", theme);
    const elapsed = now - r.startedAt;
    const t = Math.min(1, elapsed / r.durationMs);
    const sweepT = easeOutCubic(Math.min(1, elapsed / 340));
    const alpha = t < 0.8 ? 1 : 1 - (t - 0.8) / 0.2;
    const pulse = sweepT >= 1 ? 1 + Math.sin(t * Math.PI * 3.5) * 0.032 : 1;
    ctx.save();
    ctx.globalAlpha = Math.max(0, alpha);
    ctx.strokeStyle = ringColor;
    ctx.lineWidth = 2.6 / camera.zoom;
    ctx.setLineDash([8 / camera.zoom, 6 / camera.zoom]);
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.ellipse(
      r.x,
      r.y,
      r.rx * pulse,
      r.ry * pulse,
      0,
      -Math.PI * 0.65,
      -Math.PI * 0.65 + sweepT * Math.PI * 2
    );
    ctx.stroke();
    ctx.setLineDash([]);
    if (r.label && sweepT > 0.65) {
      const lblAlpha = Math.min(1, (sweepT - 0.65) / 0.35);
      ctx.globalAlpha = Math.max(0, alpha * lblAlpha);
      ctx.font = `600 ${12 / camera.zoom}px "DM Sans", sans-serif`;
      const tw = ctx.measureText(r.label).width;
      const lx = r.x + r.rx * 0.72;
      const ly = r.y - r.ry * 0.85;
      ctx.fillStyle = palette.humanSoft;
      roundRect(ctx, lx, ly - 10 / camera.zoom, tw + 16 / camera.zoom, 22 / camera.zoom, 11 / camera.zoom);
      ctx.fill();
      ctx.strokeStyle = ringColor;
      ctx.lineWidth = 1 / camera.zoom;
      ctx.stroke();
      ctx.fillStyle = ringColor;
      ctx.textBaseline = "middle";
      ctx.fillText(r.label, lx + 8 / camera.zoom, ly + 1 / camera.zoom);
    }
    ctx.restore();
  }

  // Real animated human emphasis marks: check, cross, wavy underline, marker swipe, circle, hint, point!
  for (const m of emphasisMarks) {
    const color = resolveAccentColor(m.color, "ai", theme);
    const elapsed = now - m.startedAt;
    const t = Math.min(1, elapsed / m.durationMs);
    const drawT = easeOutCubic(Math.min(1, elapsed / 380));
    const alpha = t < 0.8 ? 1 : Math.max(0, 1 - (t - 0.8) / 0.2);

    ctx.save();
    ctx.globalAlpha = Math.max(0, alpha);
    ctx.strokeStyle = color;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    if (m.kind === "highlight") {
      // Wide translucent highlighter swipe left-to-right behind key content
      ctx.globalAlpha = Math.max(0, alpha * 0.28);
      ctx.fillStyle = color;
      roundRect(ctx, m.x - 4, m.y - 2, (m.w + 8) * drawT, m.h + 4, 6);
      ctx.fill();
    } else if (m.kind === "underline") {
      // Expressive wavy hand-drawn underline beneath node
      const startX = m.x + 2;
      const endX = m.x + m.w - 2;
      const baseY = m.y + m.h + 9 / camera.zoom;
      const span = (endX - startX) * drawT;
      const steps = 20;
      ctx.lineWidth = 3 / camera.zoom;
      ctx.beginPath();
      for (let i = 0; i <= steps; i++) {
        const px = startX + (span * i) / steps;
        const py = baseY + Math.sin(i * 1.15) * (2.6 / camera.zoom);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
    } else if (m.kind === "check") {
      // Animated checkmark beside top-right corner
      const bx = m.x + m.w - 10 / camera.zoom;
      const by = m.y - 8 / camera.zoom;
      const size = 26 / camera.zoom;
      const p1 = { x: bx, y: by + size * 0.48 };
      const p2 = { x: bx + size * 0.36, y: by + size * 0.86 };
      const p3 = { x: bx + size, y: by + size * 0.12 };
      ctx.fillStyle = palette.bg;
      ctx.beginPath();
      ctx.arc(bx + size * 0.5, by + size * 0.5, size * 0.62, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = 3.2 / camera.zoom;
      ctx.beginPath();
      const firstT = Math.min(1, drawT * 2);
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p1.x + (p2.x - p1.x) * firstT, p1.y + (p2.y - p1.y) * firstT);
      if (drawT > 0.5) {
        const secondT = (drawT - 0.5) * 2;
        ctx.lineTo(p2.x + (p3.x - p2.x) * secondT, p2.y + (p3.y - p2.y) * secondT);
      }
      ctx.stroke();
    } else if (m.kind === "cross") {
      // Bold two-stroke red X slash across node
      ctx.lineWidth = 3.4 / camera.zoom;
      const pad = 8 / camera.zoom;
      const s1 = Math.min(1, drawT * 2);
      ctx.beginPath();
      ctx.moveTo(m.x + pad, m.y + pad);
      ctx.lineTo(m.x + pad + (m.w - pad * 2) * s1, m.y + pad + (m.h - pad * 2) * s1);
      ctx.stroke();
      if (drawT > 0.5) {
        const s2 = (drawT - 0.5) * 2;
        ctx.beginPath();
        ctx.moveTo(m.x + m.w - pad, m.y + pad);
        ctx.lineTo(m.x + m.w - pad - (m.w - pad * 2) * s2, m.y + pad + (m.h - pad * 2) * s2);
        ctx.stroke();
      }
    } else if (m.kind === "point") {
      // Soft radiating beacon ring at target center
      const cx = m.x + m.w / 2;
      const cy = m.y + m.h / 2;
      const r = (18 + Math.sin(elapsed * 0.008) * 6) / camera.zoom;
      ctx.lineWidth = 2.2 / camera.zoom;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = Math.max(0, alpha * 0.16);
      ctx.fillStyle = color;
      ctx.fill();
    } else {
      // circle / hint: expressive hand-drawn ellipse loop
      const cx = m.x + m.w / 2;
      const cy = m.y + m.h / 2;
      const rx = m.w / 2 + 20 / camera.zoom;
      const ry = m.h / 2 + 16 / camera.zoom;
      const pulse = drawT >= 1 ? 1 + Math.sin(t * Math.PI * 3.5) * 0.025 : 1;
      ctx.lineWidth = 2.6 / camera.zoom;
      ctx.setLineDash([8 / camera.zoom, 5 / camera.zoom]);
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx * pulse, ry * pulse, 0, -Math.PI * 0.68, -Math.PI * 0.68 + drawT * Math.PI * 2.08);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    if (m.label && drawT > 0.55) {
      const lblAlpha = Math.min(1, (drawT - 0.55) / 0.45);
      ctx.globalAlpha = Math.max(0, alpha * lblAlpha);
      ctx.font = `600 ${12 / camera.zoom}px "DM Sans", sans-serif`;
      const tw = ctx.measureText(m.label).width;
      const lx = m.x + m.w * 0.7;
      const ly = m.y - 24 / camera.zoom;
      ctx.fillStyle = palette.humanSoft;
      roundRect(ctx, lx, ly - 10 / camera.zoom, tw + 16 / camera.zoom, 22 / camera.zoom, 11 / camera.zoom);
      ctx.fill();
      ctx.strokeStyle = color;
      ctx.lineWidth = 1 / camera.zoom;
      ctx.stroke();
      ctx.fillStyle = color;
      ctx.textBaseline = "middle";
      ctx.fillText(m.label, lx + 8 / camera.zoom, ly + 1 / camera.zoom);
    }
    ctx.restore();
  }

  // Animated flow-packet walks gliding along existing arrows
  for (const w of edgeWalks) {
    const color = resolveAccentColor(w.color, "ai", theme);
    const elapsed = now - w.startedAt;
    const t = Math.min(1, elapsed / w.durationMs);
    const travelT = easeInOutCubic(Math.min(1, t / 0.88));
    const fade = t < 0.88 ? 1 : Math.max(0, 1 - (t - 0.88) / 0.12);
    const { partial, tip } = computePolylineTip(w.points, travelT);
    if (partial.length >= 2) {
      ctx.save();
      ctx.globalAlpha = fade * 0.65;
      ctx.strokeStyle = color;
      ctx.lineWidth = 4.5 / camera.zoom;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.beginPath();
      ctx.moveTo(partial[0]!.x, partial[0]!.y);
      for (let i = 1; i < partial.length; i++) ctx.lineTo(partial[i]!.x, partial[i]!.y);
      ctx.stroke();

      // Glowing traveling packet dot
      ctx.globalAlpha = fade * 0.28;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(tip.x, tip.y, 13 / camera.zoom, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = fade;
      ctx.beginPath();
      ctx.arc(tip.x, tip.y, 5.5 / camera.zoom, 0, Math.PI * 2);
      ctx.fill();

      if (w.label) {
        ctx.font = `600 ${11.5 / camera.zoom}px "DM Sans", sans-serif`;
        const tw = ctx.measureText(w.label).width;
        const lx = tip.x + 10 / camera.zoom;
        const ly = tip.y - 22 / camera.zoom;
        ctx.fillStyle = color;
        roundRect(ctx, lx, ly, tw + 14 / camera.zoom, 20 / camera.zoom, 10 / camera.zoom);
        ctx.fill();
        ctx.fillStyle = isLightHex(color) ? "#1B1C1A" : "#FFFFFF";
        ctx.textBaseline = "middle";
        ctx.fillText(w.label, lx + 7 / camera.zoom, ly + 10 / camera.zoom);
      }
      ctx.restore();
    }
  }

  // Laser trails
  for (const l of lasers) {
    const t = Math.min(1, (now - l.startedAt) / l.durationMs);
    const alpha = 1 - t;
    ctx.save();
    ctx.globalAlpha = Math.max(0, alpha);
    ctx.strokeStyle = l.color;
    ctx.lineWidth = 4 / camera.zoom;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(l.points[0]!.x, l.points[0]!.y);
    for (let i = 1; i < l.points.length; i++) ctx.lineTo(l.points[i]!.x, l.points[i]!.y);
    ctx.stroke();
    ctx.restore();
  }

  // Multiplayer & AI Cursors (live body language: voice waveform halo, thinking shimmer, angled marker nib + motion trail!)
  for (const c of cursors) {
    const cursorColor = resolveAccentColor(c.color, c.kind, theme);
    const labelTextColor = isLightHex(cursorColor) === true ? "#1B1C1A" : "#FFFFFF";

    // Subtle tapered ink motion ribbon behind fast AI drawing sweeps
    if (c.trail && c.trail.length > 2) {
      ctx.save();
      ctx.lineCap = "round";
      ctx.strokeStyle = cursorColor;
      for (let i = 1; i < c.trail.length; i++) {
        const prev = c.trail[i - 1]!;
        const curr = c.trail[i]!;
        const age = Math.max(0, 1 - (now - curr.at) / 260);
        ctx.globalAlpha = age * 0.24;
        ctx.lineWidth = (age * 3.5) / camera.zoom;
        ctx.beginPath();
        ctx.moveTo(prev.x, prev.y);
        ctx.lineTo(curr.x, curr.y);
        ctx.stroke();
      }
      ctx.restore();
    }

    ctx.save();
    const s = 1 / camera.zoom;
    ctx.translate(c.x, c.y);
    ctx.scale(s, s);

    // Live speaking / listening / thinking aura so your eyes never have to leave the board!
    if (c.kind === "ai" && c.activity === "speaking") {
      const amp = Math.max(0.18, c.audioLevel ?? 0.35);
      const pulse = 1 + Math.sin(now * 0.012) * 0.12;
      ctx.fillStyle = cursorColor;
      ctx.globalAlpha = 0.12 + amp * 0.14;
      ctx.beginPath();
      ctx.arc(4, 6, (15 + amp * 16) * pulse, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = cursorColor;
      ctx.globalAlpha = 0.48;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(4, 6, (12 + amp * 20) * pulse, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;
    } else if (c.kind === "ai" && c.activity === "thinking") {
      const breathe = 0.5 + 0.5 * Math.sin(now * 0.006);
      ctx.strokeStyle = cursorColor;
      ctx.globalAlpha = 0.22 + breathe * 0.38;
      ctx.lineWidth = 1.6;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.arc(4, 6, 13 + breathe * 6, now * 0.002, now * 0.002 + Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
    } else if (c.kind === "ai" && c.activity === "listening") {
      const breathe = 0.5 + 0.5 * Math.sin(now * 0.0035);
      ctx.strokeStyle = cursorColor;
      ctx.globalAlpha = 0.18 + breathe * 0.16;
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.arc(4, 6, 11 + breathe * 4, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    if (c.penDown) {
      // Tactile contact glow + angled felt-tip marker silhouette
      ctx.fillStyle = cursorColor;
      ctx.globalAlpha = 0.24;
      ctx.beginPath();
      ctx.arc(0, 0, 10, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.save();
      ctx.rotate(-0.18);
      ctx.fillStyle = cursorColor;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(6, -12);
      ctx.lineTo(14, -7);
      ctx.lineTo(5, 3);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = "#FFFFFF";
      ctx.lineWidth = 1.3;
      ctx.stroke();
      ctx.restore();
    } else {
      // Pointer arrow
      ctx.fillStyle = cursorColor;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(0, 17);
      ctx.lineTo(5, 13);
      ctx.lineTo(13, 12);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = "#FFFFFF";
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    // Name + status pill
    const label = c.statusLabel ? `${c.displayName} · ${c.statusLabel}` : c.displayName;
    ctx.font = `600 12px "DM Sans", sans-serif`;
    const tw = ctx.measureText(label).width;
    roundRect(ctx, 14, 14, tw + 16, 24, 12);
    ctx.fillStyle = cursorColor;
    ctx.fill();
    ctx.fillStyle = labelTextColor;
    ctx.textBaseline = "middle";
    ctx.fillText(label, 22, 26);
    ctx.restore();
  }
}
