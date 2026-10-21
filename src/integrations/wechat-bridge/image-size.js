"use strict";

/**
 * Read an image's intrinsic size from its header.
 *
 * Why this exists: the database reader reports an outgoing picture as `imageSize` ("64x64",
 * 2026-10-18) and the sender needs the same string to tell "the row we just wrote" from "a photo
 * the operator sent a second later". The sender never sees WeChat's stored copy - it files the
 * picture under a hash of its own payload - so the only shared fact is the pixel size.
 *
 * Header-only, no decoding, no dependencies: PNG (IHDR), GIF (logical screen), JPEG (first SOF),
 * WebP (VP8X / VP8 / VP8L). Anything else returns null, and callers treat "unknown" as "no size
 * gate" rather than as a mismatch.
 */

const fs = require("node:fs");

const HEAD_BYTES = 64 * 1024;

function readImageSize(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(String(filePath || ""), "r");
    const head = Buffer.alloc(HEAD_BYTES);
    const bytes = fs.readSync(fd, head, 0, HEAD_BYTES, 0);
    return parseImageSize(head.subarray(0, bytes));
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* closing a read-only handle cannot fail meaningfully */
      }
    }
  }
}

function parseImageSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  return parsePng(buf) || parseGif(buf) || parseWebp(buf) || parseJpeg(buf);
}

function sized(width, height) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  return w > 0 && h > 0 ? { width: w, height: h } : null;
}

function parsePng(buf) {
  if (buf.length < 24) return null;
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < signature.length; i += 1) {
    if (buf[i] !== signature[i]) return null;
  }
  if (buf.toString("ascii", 12, 16) !== "IHDR") return null;
  return sized(buf.readUInt32BE(16), buf.readUInt32BE(20));
}

function parseGif(buf) {
  if (buf.toString("ascii", 0, 4) !== "GIF8") return null;
  return sized(buf.readUInt16LE(6), buf.readUInt16LE(8));
}

function parseWebp(buf) {
  if (buf.length < 30) return null;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WEBP") return null;
  const fourcc = buf.toString("ascii", 12, 16);
  if (fourcc === "VP8X") {
    return sized(1 + buf.readUIntLE(24, 3), 1 + buf.readUIntLE(27, 3));
  }
  if (fourcc === "VP8 ") {
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
    return sized(buf.readUInt16LE(26) & 0x3fff, buf.readUInt16LE(28) & 0x3fff);
  }
  if (fourcc === "VP8L") {
    if (buf[20] !== 0x2f) return null;
    const bits = buf.readUInt32LE(21);
    const width = 1 + (bits & 0x3fff);
    const height = 1 + ((bits >> 14) & 0x3fff);
    return sized(width, height);
  }
  return null;
}

const JPEG_SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function parseJpeg(buf) {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return null;
    let marker = buf[i + 1];
    while (marker === 0xff && i + 2 < buf.length) {
      i += 1;
      marker = buf[i + 1];
    }
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    if (marker === 0xda) return null;
    const length = buf.readUInt16BE(i + 2);
    if (length < 2) return null;
    if (JPEG_SOF.has(marker)) {
      return sized(buf.readUInt16BE(i + 7), buf.readUInt16BE(i + 5));
    }
    i += 2 + length;
  }
  return null;
}

/** "64x64", the exact shape the database reader puts in `imageSize`; "" when unknown. */
function formatImageSize(size) {
  if (!size || !size.width || !size.height) return "";
  return `${size.width}x${size.height}`;
}

/** Convenience: path -> "WxH" (or ""). */
function imageSizeHint(filePath) {
  return formatImageSize(readImageSize(filePath));
}

module.exports = { readImageSize, parseImageSize, formatImageSize, imageSizeHint };