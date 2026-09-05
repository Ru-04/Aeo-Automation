import { readFileSync, statSync } from "node:fs";
import { inflateSync } from "node:zlib";

/**
 * Dependency-free PNG evidence validation.
 *
 * `fullPage: true` is a request, not a guarantee: on every platform the
 * conversation lives in an inner scroll container while <body> never scrolls,
 * so the flag can silently return one screenful and report success. Geometry
 * checks alone are not enough either -- a capture taken during a fade-in can
 * have correct dimensions and no rendered answer. Both failures are recorded
 * in HANDOFF.md sections 4.2 and 7.
 *
 * These helpers therefore decode the saved file rather than trusting the
 * capture call, and are used only after the capture returns.
 */

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface DecodedPng {
  readonly width: number;
  readonly height: number;
  readonly channels: 3 | 4;
  /** Un-filtered pixel data, `width * height * channels` bytes. */
  readonly pixels: Buffer;
}

export interface BlankRegionReport {
  /** Tallest run of consecutive low-ink bands, in pixels. */
  readonly tallestBlankRunPx: number;
  readonly tallestBlankRunStartY: number;
  /** Fraction of sampled pixels across the whole image that differ from the background. */
  readonly overallInkCoverage: number;
}

export interface ScreenshotEvidenceReport {
  readonly path: string;
  readonly bytes: number;
  readonly width: number;
  readonly height: number;
  readonly viewportHeight: number;
  readonly blank: BlankRegionReport;
  readonly checks: readonly {
    readonly name: string;
    readonly passed: boolean;
    readonly note: string;
  }[];
  readonly valid: boolean;
}

export interface ScreenshotEvidenceThresholds {
  readonly minimumBytes: number;
  readonly minimumInkCoverage: number;
  readonly maximumBlankRunPx: number;
  readonly bandHeightPx: number;
  readonly bandInkFloor: number;
  /**
   * Share of pixels dark enough to read as text.
   *
   * `minimumInkCoverage` counts pixels that merely DIFFER from the modal
   * background, so a washed-out capture -- faint grey text on white -- clears it
   * comfortably. On 2026-08-31 every ChatGPT capture in the run scored 10/10
   * checks while rendering at a fraction of full contrast, and the defect was
   * found by a human looking at the file rather than by this validator.
   *
   * Measured on that run: genuine evidence scored 1.28%-4.59% dark pixels, the
   * washed-out captures 0.04%-0.15%. The floor sits between those populations.
   */
  readonly minimumDarkPixelRatio: number;
  /** Luminance at or below which a pixel counts as ink rather than background. */
  readonly darkPixelLuminance: number;
}

export const DEFAULT_EVIDENCE_THRESHOLDS: ScreenshotEvidenceThresholds = Object.freeze({
  minimumBytes: 10_000,
  minimumInkCoverage: 0.01,
  maximumBlankRunPx: 900,
  bandHeightPx: 60,
  bandInkFloor: 0.002,
  minimumDarkPixelRatio: 0.005,
  darkPixelLuminance: 110,
});

function readChunks(data: Buffer): { readonly ihdr: Buffer; readonly idat: Buffer } {
  if (!data.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error("PNG_SIGNATURE_INVALID: file is not a PNG");
  }
  const idatParts: Buffer[] = [];
  let ihdr: Buffer | undefined;
  let offset = 8;
  while (offset + 8 <= data.length) {
    const length = data.readUInt32BE(offset);
    const type = data.toString("ascii", offset + 4, offset + 8);
    const body = data.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") ihdr = body;
    else if (type === "IDAT") idatParts.push(body);
    else if (type === "IEND") break;
    offset += 12 + length;
  }
  if (ihdr === undefined) throw new Error("PNG_IHDR_MISSING: header chunk not found");
  if (idatParts.length === 0) throw new Error("PNG_IDAT_MISSING: no image data");
  return { ihdr, idat: Buffer.concat(idatParts) };
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decodes 8-bit non-interlaced truecolour PNGs, which is what Playwright writes. */
export function decodePng(data: Buffer): DecodedPng {
  const { ihdr, idat } = readChunks(data);
  const width = ihdr.readUInt32BE(0);
  const height = ihdr.readUInt32BE(4);
  const bitDepth = ihdr.readUInt8(8);
  const colorType = ihdr.readUInt8(9);
  const interlace = ihdr.readUInt8(12);

  if (bitDepth !== 8) throw new Error(`PNG_UNSUPPORTED: bit depth ${String(bitDepth)}`);
  if (interlace !== 0) throw new Error("PNG_UNSUPPORTED: interlaced images are not decoded");
  if (colorType !== 2 && colorType !== 6) {
    throw new Error(`PNG_UNSUPPORTED: colour type ${String(colorType)}`);
  }

  const channels: 3 | 4 = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  const raw = inflateSync(idat);
  if (raw.length < (stride + 1) * height) {
    throw new Error("PNG_TRUNCATED: inflated data is shorter than the declared image");
  }

  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const rowStart = y * (stride + 1) + 1;
    const outStart = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const value = raw[rowStart + x] ?? 0;
      const left = x >= channels ? (pixels[outStart + x - channels] ?? 0) : 0;
      const up = y > 0 ? (pixels[outStart - stride + x] ?? 0) : 0;
      const upLeft = y > 0 && x >= channels ? (pixels[outStart - stride + x - channels] ?? 0) : 0;
      let restored: number;
      switch (filter) {
        case 0:
          restored = value;
          break;
        case 1:
          restored = value + left;
          break;
        case 2:
          restored = value + up;
          break;
        case 3:
          restored = value + ((left + up) >> 1);
          break;
        case 4:
          restored = value + paeth(left, up, upLeft);
          break;
        default:
          throw new Error(`PNG_UNSUPPORTED: filter type ${String(filter)}`);
      }
      pixels[outStart + x] = restored & 0xff;
    }
  }
  return { width, height, channels, pixels };
}

function modalBackground(image: DecodedPng, sampleStep: number): readonly [number, number, number] {
  // Quantise to 4 bits per channel so anti-aliasing does not fragment the mode.
  const counts = new Map<number, number>();
  const { width, height, channels, pixels } = image;
  for (let y = 0; y < height; y += sampleStep) {
    for (let x = 0; x < width; x += sampleStep) {
      const index = (y * width + x) * channels;
      const key =
        (((pixels[index] ?? 0) >> 4) << 8) |
        (((pixels[index + 1] ?? 0) >> 4) << 4) |
        ((pixels[index + 2] ?? 0) >> 4);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  let bestKey = 0;
  let bestCount = -1;
  for (const [key, count] of counts) {
    if (count > bestCount) {
      bestCount = count;
      bestKey = key;
    }
  }
  return [((bestKey >> 8) & 0xf) << 4, ((bestKey >> 4) & 0xf) << 4, (bestKey & 0xf) << 4];
}

/**
 * Reports the tallest vertical run of near-empty pixel bands. A capture that
 * has valid dimensions but rendered no answer shows up here as one very tall
 * blank run; a genuine conversation does not.
 */
export function measureBlankRegions(
  image: DecodedPng,
  thresholds: ScreenshotEvidenceThresholds = DEFAULT_EVIDENCE_THRESHOLDS,
): BlankRegionReport {
  const sampleStep = Math.max(1, Math.floor(image.width / 400));
  const [bgR, bgG, bgB] = modalBackground(image, sampleStep * 4);
  const { width, height, channels, pixels } = image;

  let inkTotal = 0;
  let sampleTotal = 0;
  let currentRunPx = 0;
  let currentRunStart = 0;
  let tallestBlankRunPx = 0;
  let tallestBlankRunStartY = 0;

  for (let bandTop = 0; bandTop < height; bandTop += thresholds.bandHeightPx) {
    const bandBottom = Math.min(height, bandTop + thresholds.bandHeightPx);
    let bandInk = 0;
    let bandSamples = 0;
    for (let y = bandTop; y < bandBottom; y += Math.max(1, Math.floor(sampleStep / 2))) {
      for (let x = 0; x < width; x += sampleStep) {
        const index = (y * width + x) * channels;
        const alpha = channels === 4 ? (pixels[index + 3] ?? 255) : 255;
        const distance =
          Math.abs((pixels[index] ?? 0) - bgR) +
          Math.abs((pixels[index + 1] ?? 0) - bgG) +
          Math.abs((pixels[index + 2] ?? 0) - bgB);
        // Transparent pixels count as background, not as content.
        if (alpha > 16 && distance > 48) bandInk += 1;
        bandSamples += 1;
      }
    }
    inkTotal += bandInk;
    sampleTotal += bandSamples;
    const bandCoverage = bandSamples === 0 ? 0 : bandInk / bandSamples;
    if (bandCoverage < thresholds.bandInkFloor) {
      if (currentRunPx === 0) currentRunStart = bandTop;
      currentRunPx += bandBottom - bandTop;
      if (currentRunPx > tallestBlankRunPx) {
        tallestBlankRunPx = currentRunPx;
        tallestBlankRunStartY = currentRunStart;
      }
    } else {
      currentRunPx = 0;
    }
  }

  return {
    tallestBlankRunPx,
    tallestBlankRunStartY,
    overallInkCoverage: sampleTotal === 0 ? 0 : inkTotal / sampleTotal,
  };
}

export interface EvidenceGeometryExpectation {
  readonly viewportHeight: number;
  /** Measured scrollHeight of the conversation container, when known. */
  readonly measuredConversationHeight?: number;
}

/**
 * Validates a saved capture as conversation evidence. Geometry, integrity and
 * blank-render checks only -- semantic checks (prompt present, answer start and
 * end present) are DOM observations and belong with the caller, which passes
 * them in via `semanticChecks`.
 */
/**
 * Share of pixels dark enough to be text.
 *
 * Deliberately independent of the modal-background comparison: the washed-out
 * failure mode keeps plenty of pixels "different from the background" while
 * having almost no pixel dark enough to read.
 */
export function measureDarkPixelRatio(
  image: DecodedPng,
  thresholds: ScreenshotEvidenceThresholds = DEFAULT_EVIDENCE_THRESHOLDS,
): number {
  const { width, height, channels, pixels } = image;
  const step = Math.max(1, Math.floor(width / 400));
  let dark = 0;
  let total = 0;
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const index = (y * width + x) * channels;
      const luminance =
        0.299 * (pixels[index] ?? 0) +
        0.587 * (pixels[index + 1] ?? 0) +
        0.114 * (pixels[index + 2] ?? 0);
      total += 1;
      if (luminance <= thresholds.darkPixelLuminance) dark += 1;
    }
  }
  return total === 0 ? 0 : dark / total;
}

export function validateScreenshotEvidence(
  path: string,
  expectation: EvidenceGeometryExpectation,
  semanticChecks: readonly {
    readonly name: string;
    readonly passed: boolean;
    readonly note: string;
  }[] = [],
  thresholds: ScreenshotEvidenceThresholds = DEFAULT_EVIDENCE_THRESHOLDS,
): ScreenshotEvidenceReport {
  const bytes = statSync(path).size;
  const data = readFileSync(path);
  const image = decodePng(data);
  const blank = measureBlankRegions(image, thresholds);
  const darkPixelRatio = measureDarkPixelRatio(image, thresholds);

  const checks: { name: string; passed: boolean; note: string }[] = [
    {
      name: "png-integrity",
      passed: true,
      note: `decoded ${String(image.width)}x${String(image.height)}, ${String(image.channels)} channels`,
    },
    {
      name: "file-size-sanity",
      passed: bytes >= thresholds.minimumBytes,
      note: `${String(bytes)} bytes; minimum ${String(thresholds.minimumBytes)}`,
    },
    {
      name: "exceeds-viewport-height",
      passed: image.height > expectation.viewportHeight,
      note: `image height ${String(image.height)}; viewport ${String(expectation.viewportHeight)}`,
    },
    {
      name: "no-large-blank-region",
      passed: blank.tallestBlankRunPx <= thresholds.maximumBlankRunPx,
      note: `tallest blank run ${String(blank.tallestBlankRunPx)}px at y=${String(blank.tallestBlankRunStartY)}; maximum ${String(thresholds.maximumBlankRunPx)}px`,
    },
    {
      name: "minimum-ink-coverage",
      passed: blank.overallInkCoverage >= thresholds.minimumInkCoverage,
      note: `coverage ${blank.overallInkCoverage.toFixed(4)}; minimum ${String(thresholds.minimumInkCoverage)}`,
    },
    {
      name: "sufficient-contrast",
      passed: darkPixelRatio >= thresholds.minimumDarkPixelRatio,
      note: `dark pixels ${(darkPixelRatio * 100).toFixed(3)}%; minimum ${(thresholds.minimumDarkPixelRatio * 100).toFixed(3)}%`,
    },
  ];

  if (expectation.measuredConversationHeight !== undefined) {
    // A capture materially shorter than the conversation it claims to show is a
    // clipped answer, which is the exact defect described in HANDOFF.md 4.2.
    const required = Math.floor(expectation.measuredConversationHeight * 0.9);
    checks.push({
      name: "covers-measured-conversation",
      passed: image.height >= required,
      note: `image height ${String(image.height)}; conversation scrollHeight ${String(expectation.measuredConversationHeight)}; required >= ${String(required)}`,
    });
  }

  checks.push(...semanticChecks.map((check) => ({ ...check })));

  return {
    path,
    bytes,
    width: image.width,
    height: image.height,
    viewportHeight: expectation.viewportHeight,
    blank,
    checks: Object.freeze(checks),
    valid: checks.every((check) => check.passed),
  };
}

export function formatEvidenceReport(report: ScreenshotEvidenceReport): string {
  const lines = report.checks.map(
    (check) => `  ${check.passed ? "PASS" : "FAIL"}  ${check.name}: ${check.note}`,
  );
  return `Screenshot evidence ${report.valid ? "VALID" : "REJECTED"} -> ${report.path}\n${lines.join("\n")}`;
}
