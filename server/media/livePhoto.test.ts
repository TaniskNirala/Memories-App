import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findEmbeddedMotionPhoto, extractMotionPhotoFromFile, isValidMp4Start } from './livePhoto.ts';

function buildMinimalJpeg(xmpXml?: string): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  const parts: Buffer[] = [soi];
  if (xmpXml) {
    const xmpPayload = Buffer.from(`http://ns.adobe.com/xap/1.0/\0${xmpXml}`, 'latin1');
    const len = xmpPayload.length + 2;
    const app1 = Buffer.alloc(4);
    app1[0] = 0xff;
    app1[1] = 0xe1;
    app1.writeUInt16BE(len, 2);
    parts.push(app1, xmpPayload);
  }
  // Minimal SOS-like payload padded beyond MIN_JPEG_BYTES (64)
  const body = Buffer.alloc(128, 0x42);
  const eoi = Buffer.from([0xff, 0xd9]);
  parts.push(body, eoi);
  return Buffer.concat(parts);
}

function buildFakeMp4(size = 4096, brand = 'mp42'): Buffer {
  const buf = Buffer.alloc(size, 0x11);
  // 24-byte ftyp box at offset 0
  buf.writeUInt32BE(24, 0);
  buf.write('ftyp', 4, 'ascii');
  buf.write(brand, 8, 'ascii');
  buf.writeUInt32BE(0, 12);
  buf.write('isommp42', 16, 'ascii');
  return buf;
}

test('isValidMp4Start accepts valid MP4/QuickTime brands and rejects HEIC image brand', () => {
  const mp4 = Buffer.concat([Buffer.alloc(100, 0xaa), buildFakeMp4(4096, 'isom')]);
  assert.equal(isValidMp4Start(mp4, 100), true);

  const heic = Buffer.concat([Buffer.alloc(100, 0xaa), buildFakeMp4(4096, 'heic')]);
  assert.equal(isValidMp4Start(heic, 100), false);
});

test('findEmbeddedMotionPhoto detects Google Motion Photo v1 (GCamera:MicroVideoOffset)', () => {
  const mp4 = buildFakeMp4(5120, 'mp42');
  const jpeg = buildMinimalJpeg(
    `<x:xmpmeta><rdf:RDF><rdf:Description GCamera:MicroVideo="1" GCamera:MicroVideoVersion="1" GCamera:MicroVideoOffset="${mp4.length}"/></rdf:RDF></x:xmpmeta>`
  );
  const combined = Buffer.concat([jpeg, mp4]);

  const match = findEmbeddedMotionPhoto(combined);
  assert.ok(match);
  assert.equal(match.format, 'google_xmp_v1');
  assert.equal(match.videoOffset, jpeg.length);
  assert.equal(match.jpegEndOffset, jpeg.length);
});

test('findEmbeddedMotionPhoto detects Google/Android Motion Photo v2 (Container:Directory)', () => {
  const mp4 = buildFakeMp4(6000, 'isom');
  const jpeg = buildMinimalJpeg(
    `<x:xmpmeta><rdf:RDF><rdf:Description GCamera:MotionPhoto="1" Item:Mime="video/mp4" Item:Length="${mp4.length}"/></rdf:RDF></x:xmpmeta>`
  );
  const combined = Buffer.concat([jpeg, mp4]);

  const match = findEmbeddedMotionPhoto(combined);
  assert.ok(match);
  assert.equal(match.format, 'google_xmp_v2');
  assert.equal(match.videoOffset, jpeg.length);
  assert.equal(match.jpegEndOffset, jpeg.length);
});

test('findEmbeddedMotionPhoto detects Samsung Galaxy MotionPhoto_Data marker and trims marker from JPEG', () => {
  const jpeg = buildMinimalJpeg();
  const marker = Buffer.from('MotionPhoto_Data', 'ascii');
  const mp4 = buildFakeMp4(4500, 'mp42');
  const combined = Buffer.concat([jpeg, marker, mp4]);

  const match = findEmbeddedMotionPhoto(combined);
  assert.ok(match);
  assert.equal(match.format, 'samsung');
  assert.equal(match.videoOffset, jpeg.length + marker.length);
  assert.equal(match.jpegEndOffset, jpeg.length);
});

test('findEmbeddedMotionPhoto falls back to post-EOI ftyp detection when XMP is absent', () => {
  const jpeg = buildMinimalJpeg();
  const mp4 = buildFakeMp4(4096, 'qt  ');
  const combined = Buffer.concat([jpeg, mp4]);

  const match = findEmbeddedMotionPhoto(combined);
  assert.ok(match);
  assert.equal(match.format, 'eoi_mp4');
  assert.equal(match.videoOffset, jpeg.length);
  assert.equal(match.jpegEndOffset, jpeg.length);
});

test('findEmbeddedMotionPhoto returns null for standard JPEGs without embedded video', () => {
  const regularJpeg = Buffer.concat([buildMinimalJpeg('<x:xmpmeta>ordinary photo</x:xmpmeta>')]);
  assert.equal(findEmbeddedMotionPhoto(regularJpeg), null);
});

test('extractMotionPhotoFromFile splits Motion Photo into clean JPEG + standalone MP4 on disk', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nest-livephoto-test-'));
  try {
    const jpeg = buildMinimalJpeg();
    const marker = Buffer.from('MotionPhoto_Data', 'ascii');
    const mp4 = buildFakeMp4(4200, 'isom');
    const combined = Buffer.concat([jpeg, marker, mp4]);

    const jpegPath = path.join(tmpDir, 'PXL_20260101.jpg');
    fs.writeFileSync(jpegPath, combined);

    const fileObj = {
      path: jpegPath,
      filename: 'PXL_20260101.jpg',
      originalname: 'PXL_20260101.jpg',
      mimetype: 'image/jpeg',
      size: combined.length,
    };

    const result = await extractMotionPhotoFromFile(fileObj, tmpDir);
    assert.ok(result);
    assert.equal(result.format, 'samsung');
    assert.equal(result.videoFile.mimetype, 'video/mp4');
    assert.equal(result.videoFile.size, mp4.length);

    // Extracted MP4 matches exact payload
    const writtenMp4 = fs.readFileSync(result.videoFile.path);
    assert.equal(Buffer.compare(writtenMp4, mp4), 0);

    // Still JPEG was trimmed cleanly (marker & MP4 removed)
    const trimmedJpeg = fs.readFileSync(jpegPath);
    assert.equal(Buffer.compare(trimmedJpeg, jpeg), 0);
    assert.equal(fileObj.size, jpeg.length);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
