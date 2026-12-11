import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  isHeicName,
  isNonWebImageName,
  isNonWebVideoName,
  isNonWebAudioName,
  isHeicBuffer,
  detectBufferFormat,
  needsImageConversion,
  extractJpegDimensions,
  convertImageToJpeg,
  getFfmpegBin,
  getImageMagickBin,
} from './heic.ts';
import { makeWebCompatible, generateServerThumbnail, probeMedia } from './transcode.ts';

const execFileAsync = promisify(execFile);

function makeFtypHeader(majorBrand: string, compatibleBrands: string[] = []): Buffer {
  const size = 16 + compatibleBrands.length * 4;
  const buf = Buffer.alloc(size);
  buf.writeUInt32BE(size, 0);
  buf.write('ftyp', 4, 'ascii');
  buf.write(majorBrand.padEnd(4, ' ').slice(0, 4), 8, 'ascii');
  buf.writeUInt32BE(0, 12);
  compatibleBrands.forEach((brand, idx) => {
    buf.write(brand.padEnd(4, ' ').slice(0, 4), 16 + idx * 4, 'ascii');
  });
  return buf;
}

test('extension classifiers cover HEIC, RAW, non-web videos, and non-web audio', () => {
  assert.equal(isHeicName('IMG_1234.HEIC'), true);
  assert.equal(isHeicName('shot.heif'), true);
  assert.equal(isHeicName('camera.HIF'), true);
  assert.equal(isHeicName('photo.jpg'), false);

  assert.equal(isNonWebImageName('scan.tif'), true);
  assert.equal(isNonWebImageName('raw.dng'), true);
  assert.equal(isNonWebImageName('design.psd'), true);
  assert.equal(isNonWebImageName('photo.webp'), false);

  assert.equal(isNonWebVideoName('movie.mkv'), true);
  assert.equal(isNonWebVideoName('clip.avi'), true);
  assert.equal(isNonWebVideoName('raw.hevc'), true);
  assert.equal(isNonWebVideoName('web.mp4'), false);

  assert.equal(isNonWebAudioName('voice.amr'), true);
  assert.equal(isNonWebAudioName('studio.aiff'), true);
  assert.equal(isNonWebAudioName('track.mp3'), false);
});

test('isHeicBuffer & detectBufferFormat distinguish HEIC/HEVC from AVIF, MP4, and JPEG', () => {
  const heicMajor = makeFtypHeader('heic', ['mif1', 'heic']);
  const mif1Heix = makeFtypHeader('mif1', ['msf1', 'heix']);
  const hevcCompat = makeFtypHeader('mif1', ['hevc']);
  const avifBuf = makeFtypHeader('avif', ['mif1', 'miaf']);
  const mp4Buf = makeFtypHeader('isom', ['iso2', 'avc1', 'mp41']);
  const jpegBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  const tiffBuf = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const bmpBuf = Buffer.from([
    0x42, 0x4d, 0x36, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x36, 0x00, 0x00, 0x00, 0x28, 0x00, 0x00, 0x00,
  ]);

  assert.equal(isHeicBuffer(heicMajor), true);
  assert.equal(isHeicBuffer(mif1Heix), true);
  assert.equal(isHeicBuffer(hevcCompat), true);
  assert.equal(isHeicBuffer(avifBuf), false);
  assert.equal(isHeicBuffer(mp4Buf), false);
  assert.equal(isHeicBuffer(jpegBuf), false);

  assert.equal(detectBufferFormat(heicMajor), 'heic');
  assert.equal(detectBufferFormat(avifBuf), 'avif');
  assert.equal(detectBufferFormat(mp4Buf), 'video');
  assert.equal(detectBufferFormat(jpegBuf), 'jpeg');
  assert.equal(detectBufferFormat(tiffBuf), 'tiff');
  assert.equal(detectBufferFormat(bmpBuf), 'bmp');

  // Critical regression check: raw HEIC bytes saved under a .jpg name MUST trigger conversion!
  assert.equal(needsImageConversion(heicMajor, 'legacy_thumb.jpg'), true);
  assert.equal(needsImageConversion(tiffBuf, 'scan.jpg'), true);
  assert.equal(needsImageConversion(jpegBuf, 'normal.jpg'), false);
  assert.equal(needsImageConversion(avifBuf, 'modern.avif', true), true);
});

test('real media conversion pipeline converts HEIC, disguised HEIC-as-JPG, TIFF, HEVC MKV, and AIFF with live progress', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nest-media-test-'));
  try {
    const magick = await getImageMagickBin();
    const ffmpeg = await getFfmpegBin();
    assert.ok(ffmpeg, 'ffmpeg-static or system ffmpeg should be available');

    // 1. Create a real HEIC image using ImageMagick (or skip HEIC creation if unavailable)
    const samplePng = path.join(tmpDir, 'source.png');
    await execFileAsync(ffmpeg, [
      '-y',
      '-f', 'lavfi',
      '-i', 'color=c=0xf59e0b:s=320x240:d=1',
      '-frames:v', '1',
      samplePng,
    ]);

    if (magick) {
      const realHeic = path.join(tmpDir, 'photo.heic');
      await execFileAsync(magick, [samplePng, realHeic]);
      const heicBytes = fs.readFileSync(realHeic);
      assert.equal(isHeicBuffer(heicBytes), true, 'generated HEIC should match HEIC magic bytes');

      // Direct convertImageToJpeg even when filename lies (.jpg)
      const convertedJpeg = await convertImageToJpeg(heicBytes, { extHint: 'jpg' });
      assert.ok(convertedJpeg, 'convertImageToJpeg should produce JPEG bytes');
      assert.equal(convertedJpeg[0], 0xff);
      assert.equal(convertedJpeg[1], 0xd8);
      const dims = extractJpegDimensions(convertedJpeg);
      assert.deepEqual(dims, { width: 320, height: 240 });

      // makeWebCompatible on a raw HEIC file masquerading as .jpg
      const disguisedPath = path.join(tmpDir, 'legacy_thumb.jpg');
      fs.copyFileSync(realHeic, disguisedPath);
      const imgProgress: number[] = [];
      const disguisedFile = {
        path: disguisedPath,
        filename: 'legacy_thumb.jpg',
        originalname: 'legacy_thumb.jpg',
        mimetype: 'image/jpeg',
        size: fs.statSync(disguisedPath).size,
      };
      const imgRes = await makeWebCompatible(disguisedFile, {
        onProgress: (pct) => imgProgress.push(pct),
      });
      assert.equal(imgRes.converted, true);
      assert.equal(imgRes.width, 320);
      assert.equal(imgRes.height, 240);
      assert.ok(imgProgress.length > 0, 'image conversion should emit progress callbacks');
      const outHeader = fs.readFileSync(disguisedFile.path).subarray(0, 3);
      assert.equal(outHeader[0], 0xff);
      assert.equal(outHeader[1], 0xd8);

      // Server-side thumbnail generation for photos
      const photoThumb = await generateServerThumbnail(disguisedFile.path, false, tmpDir);
      assert.ok(photoThumb && fs.existsSync(photoThumb.file.path), 'photo server thumbnail should exist');
      const thumbDims = extractJpegDimensions(fs.readFileSync(photoThumb.file.path));
      assert.deepEqual(thumbDims, { width: 320, height: 240 });
    }

    // 2. TIFF image conversion via makeWebCompatible
    const sampleTiff = path.join(tmpDir, 'scan.tif');
    await execFileAsync(ffmpeg, ['-y', '-i', samplePng, sampleTiff]);
    const tiffFile = {
      path: sampleTiff,
      filename: 'scan.tif',
      originalname: 'scan.tif',
      mimetype: 'image/tiff',
      size: fs.statSync(sampleTiff).size,
    };
    const tiffRes = await makeWebCompatible(tiffFile);
    assert.equal(tiffRes.converted, true);
    assert.ok(tiffFile.filename.endsWith('.jpg'));
    assert.equal(fs.readFileSync(tiffFile.path)[0], 0xff);
    assert.equal(fs.readFileSync(tiffFile.path)[1], 0xd8);

    // 3. Non-web MKV video transcode to web H.264 8-bit yuv420p MP4 with live progress
    const sampleMkv = path.join(tmpDir, 'clip.mkv');
    await execFileAsync(ffmpeg, [
      '-y',
      '-f', 'lavfi',
      '-i', 'testsrc=duration=1.5:size=320x240:rate=15',
      '-f', 'lavfi',
      '-i', 'sine=frequency=440:duration=1.5',
      '-c:v', 'mpeg4',
      '-c:a', 'libmp3lame',
      sampleMkv,
    ]);
    const videoProgress: number[] = [];
    const mkvFile = {
      path: sampleMkv,
      filename: 'clip.mkv',
      originalname: 'clip.mkv',
      mimetype: 'video/x-matroska',
      size: fs.statSync(sampleMkv).size,
    };
    const vidRes = await makeWebCompatible(mkvFile, {
      onProgress: (pct) => videoProgress.push(pct),
    });
    assert.equal(vidRes.converted, true);
    assert.ok(mkvFile.filename.endsWith('.mp4'));
    assert.ok(videoProgress.length > 0, 'video transcode should emit progress callbacks');
    const probed = await probeMedia(ffmpeg, mkvFile.path);
    assert.equal(probed.video, 'h264');
    assert.equal(probed.audio, 'aac');
    assert.equal(probed.pixFmt, 'yuv420p');

    // Server-side video thumbnail extraction
    const videoThumb = await generateServerThumbnail(mkvFile.path, true, tmpDir);
    assert.ok(videoThumb && fs.existsSync(videoThumb.file.path), 'video server thumbnail should exist');
    const videoThumbBytes = fs.readFileSync(videoThumb.file.path);
    assert.equal(videoThumbBytes[0], 0xff);
    assert.equal(videoThumbBytes[1], 0xd8);

    // 4. Non-web AIFF audio transcode to MP3
    const sampleAiff = path.join(tmpDir, 'voice.aiff');
    await execFileAsync(ffmpeg, [
      '-y',
      '-f', 'lavfi',
      '-i', 'sine=frequency=520:duration=1',
      sampleAiff,
    ]);
    const audioProgress: number[] = [];
    const aiffFile = {
      path: sampleAiff,
      filename: 'voice.aiff',
      originalname: 'voice.aiff',
      mimetype: 'audio/aiff',
      size: fs.statSync(sampleAiff).size,
    };
    const audioRes = await makeWebCompatible(aiffFile, {
      onProgress: (pct) => audioProgress.push(pct),
    });
    assert.equal(audioRes.converted, true);
    assert.ok(aiffFile.filename.endsWith('.mp3'));
    assert.ok(audioProgress.length > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
