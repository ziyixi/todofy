import { crc32 } from "node:zlib";

import { ContentError } from "../../../src/lib/content/errors";

export interface PublishedPicture {
  bytes: Uint8Array;
  /** The size a browser shows: one frame of an animation, after the orientation is applied. */
  width: number;
  height: number;
}

/**
 * The picture as the site publishes it: the same pixels, colour profile, animation and orientation,
 * without what a camera or an editor recorded beside them. JPEG, PNG, WebP and GIF are not
 * re-encoded; their other parts are left out of the file. Only an AVIF with such data is.
 */
export async function publishedPicture(
  source: Uint8Array,
  notionBlockId: string,
): Promise<PublishedPicture> {
  const { default: sharp } = await import("sharp");
  const input = Buffer.from(source.buffer, source.byteOffset, source.byteLength);
  const metadata = await sharp(input).metadata();
  const orientation = metadata.orientation ?? 1;
  let bytes: Buffer;
  if (metadata.format === "jpeg") bytes = pictureOnlyJpeg(input, orientation);
  else if (metadata.format === "png") bytes = pictureOnlyPng(input, orientation);
  else if (metadata.format === "webp") bytes = pictureOnlyWebp(input, orientation);
  else if (metadata.format === "gif") bytes = pictureOnlyGif(input);
  else if (metadata.format === "heif" && metadata.compression === "av1") {
    const depth = metadata.bitsPerSample;
    const bitdepth = depth === 10 || depth === 12 ? depth : 8;
    bytes =
      metadata.exif || metadata.xmp || metadata.iptc
        ? await sharp(input).keepIccProfile().avif({ quality: 90, bitdepth }).toBuffer()
        : input;
  } else {
    throw new ContentError(
      "INVALID_IMAGE",
      `Image block ${notionBlockId} is not a JPEG, PNG, WebP, AVIF or GIF file.`,
    );
  }
  const { width, height } = (await sharp(bytes).metadata()).autoOrient;
  if (!width || !height) {
    throw new ContentError(
      "INVALID_IMAGE",
      `Image block ${notionBlockId} has no readable dimensions.`,
    );
  }
  return { bytes, width, height };
}

/** A TIFF header with one entry, the orientation (0x0112), as EXIF stores it. */
function orientationExif(orientation: number): Buffer {
  const exif = Buffer.from("49492a0008000000010012010300010000000000000000000000", "hex");
  exif.writeUInt16LE(orientation, 18);
  return exif;
}

function needsOrientation(orientation: number): boolean {
  return orientation >= 2 && orientation <= 8;
}

/** The application segments a decoder needs for the right colours; the others describe the photo. */
const JPEG_APPLICATION_SEGMENTS: Record<number, string> = {
  0xe0: "JFIF\0",
  0xe2: "ICC_PROFILE\0",
  0xee: "Adobe",
};

function pictureOnlyJpeg(source: Buffer, orientation: number): Buffer {
  const output = [source.subarray(0, 2)];
  if (needsOrientation(orientation)) {
    const exif = orientationExif(orientation);
    const header = Buffer.from([0xff, 0xe1, 0, 8 + exif.length]);
    output.push(header, Buffer.from("Exif\0\0", "latin1"), exif);
  }
  let start = nextJpegMarker(source, 2);
  // What follows the end marker (0xd9) is not this picture: previews, gain maps, a motion photo's video.
  while (start + 4 <= source.length && source[start + 1] !== 0xd9) {
    const marker = source.readUInt8(start + 1);
    const end = start + 2 + source.readUInt16BE(start + 2);
    const next = nextJpegMarker(source, end);
    const name = JPEG_APPLICATION_SEGMENTS[marker];
    if (marker === 0xda) {
      // The compressed data of a scan runs up to the next marker.
      output.push(source.subarray(start, next));
    } else if (
      marker < 0xe0 ||
      (name && source.toString("latin1", start + 4, start + 4 + name.length) === name)
    ) {
      output.push(source.subarray(start, end));
    }
    start = next;
  }
  output.push(Buffer.from([0xff, 0xd9]));
  return Buffer.concat(output);
}

/** Skips fill bytes, escaped 0xff bytes in compressed data and markers without a segment. */
function nextJpegMarker(source: Buffer, from: number): number {
  for (let at = source.indexOf(0xff, from); at !== -1; at = source.indexOf(0xff, at + 1)) {
    const marker = source[at + 1] ?? 0;
    if (marker > 0x01 && marker !== 0xff && (marker < 0xd0 || marker > 0xd7)) return at;
  }
  return source.length;
}

/** Pixels, transparency, colour and animation. Text, time, EXIF and private chunks are left out. */
const PNG_CHUNKS = new Set(
  (
    "IHDR PLTE IDAT IEND tRNS bKGD sBIT pHYs gAMA cHRM sRGB iCCP cICP mDCV mDCv cLLI cLLi " +
    "acTL fcTL fdAT"
  ).split(" "),
);

function pictureOnlyPng(source: Buffer, orientation: number): Buffer {
  const output = [source.subarray(0, 8)];
  for (let start = 8; start + 12 <= source.length;) {
    const type = source.toString("latin1", start + 4, start + 8);
    const end = start + 12 + source.readUInt32BE(start);
    if (PNG_CHUNKS.has(type)) output.push(source.subarray(start, end));
    if (type === "IHDR" && needsOrientation(orientation)) {
      const body = Buffer.concat([Buffer.from("eXIf", "latin1"), orientationExif(orientation)]);
      output.push(uint32BE(body.length - 4), body, uint32BE(crc32(body)));
    }
    if (type === "IEND") break;
    start = end;
  }
  return Buffer.concat(output);
}

function uint32BE(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

const WEBP_CHUNKS = new Set(["VP8X", "ICCP", "ANIM", "ANMF", "ALPH", "VP8 ", "VP8L"]);
const WEBP_EXIF_FLAG = 0x08;
const WEBP_XMP_FLAG = 0x04;

function pictureOnlyWebp(source: Buffer, orientation: number): Buffer {
  const chunks: Buffer[] = [];
  const fileEnd = Math.min(source.length, 8 + source.readUInt32LE(4));
  for (let start = 12; start + 8 <= fileEnd;) {
    const type = source.toString("latin1", start, start + 4);
    const size = source.readUInt32LE(start + 4);
    const end = start + 8 + size + (size % 2);
    if (WEBP_CHUNKS.has(type)) {
      const chunk = Buffer.from(source.subarray(start, end));
      if (type === "VP8X") {
        const flags = chunk.readUInt8(8) & ~(WEBP_EXIF_FLAG | WEBP_XMP_FLAG);
        chunk.writeUInt8(flags | (needsOrientation(orientation) ? WEBP_EXIF_FLAG : 0), 8);
      }
      chunks.push(chunk);
    }
    start = end;
  }
  if (needsOrientation(orientation)) {
    const exif = orientationExif(orientation);
    chunks.push(Buffer.from(`EXIF${String.fromCharCode(exif.length)}\0\0\0`, "latin1"), exif);
  }
  const body = Buffer.concat(chunks);
  const header = Buffer.from("RIFF\0\0\0\0WEBP", "latin1");
  header.writeUInt32LE(4 + body.length, 4);
  return Buffer.concat([header, body]);
}

/** Application extensions that are part of the picture: looping and the colour profile. */
const GIF_APPLICATIONS = new Set(["NETSCAPE2.0", "ANIMEXTS1.0", "ICCRGBG1012"]);

function pictureOnlyGif(source: Buffer): Buffer {
  let start = 13 + gifColorTableBytes(source[10]);
  const output = [source.subarray(0, start)];
  while (source[start] === 0x21 || source[start] === 0x2c) {
    const extension = source[start] === 0x21;
    // Data comes as length-prefixed blocks, ended by an empty one.
    let end = start + (extension ? 2 : 11 + gifColorTableBytes(source[start + 9]));
    while (source[end]) end += 1 + source.readUInt8(end);
    end += 1;
    const label = source[start + 1];
    const application = source.toString("latin1", start + 3, start + 14);
    const described =
      extension && (label === 0xfe || (label === 0xff && !GIF_APPLICATIONS.has(application)));
    if (!described) output.push(source.subarray(start, end));
    start = end;
  }
  output.push(Buffer.from([0x3b]));
  return Buffer.concat(output);
}

function gifColorTableBytes(flags = 0): number {
  return flags & 0x80 ? 3 * 2 ** ((flags & 0x07) + 1) : 0;
}
