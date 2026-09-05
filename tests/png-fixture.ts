import { deflateSync } from "node:zlib";

/**
 * Minimal PNG writer for evidence tests.
 *
 * The evidence validator decodes real bytes rather than trusting the capture
 * call, so its tests must feed it real bytes too. Building them here keeps the
 * validator dependency-free and lets a test describe a capture by its rows --
 * inked, blank, or a mixture -- which is exactly what the validator judges.
 */

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const WHITE = [255, 255, 255] as const;
export const INK = [16, 16, 16] as const;

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, body: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  const typed = Buffer.concat([Buffer.from(type, "ascii"), body]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([length, typed, crc]);
}

/** Builds an 8-bit RGBA PNG whose rows are produced by `row`. */
export function buildPng(
  width: number,
  height: number,
  row: (y: number) => readonly [number, number, number],
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.writeUInt8(8, 8);
  ihdr.writeUInt8(6, 9);
  const raw = Buffer.alloc((width * 4 + 1) * height);
  let offset = 0;
  for (let y = 0; y < height; y += 1) {
    raw.writeUInt8(0, offset);
    offset += 1;
    const [r, g, b] = row(y);
    for (let x = 0; x < width; x += 1) {
      // Alternate pixels so "content" rows are genuinely textured, not flat.
      const lit = x % 2 === 0;
      raw.writeUInt8(lit ? r : 255, offset);
      raw.writeUInt8(lit ? g : 255, offset + 1);
      raw.writeUInt8(lit ? b : 255, offset + 2);
      raw.writeUInt8(255, offset + 3);
      offset += 4;
    }
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
