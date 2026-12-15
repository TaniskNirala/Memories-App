import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  detectBufferFormat,
  getFfmpegBin,
  isHeicBuffer,
  needsImageConversion,
} from './heic.ts';
import {
  buildVideoTranscodeArgs,
  generateServerThumbnail,
  isAlreadyWebPlayableVideo,
  makeWebCompatible,
  parseFfmpegProbeOutput,
  probeMedia,
  type UploadedFile,
} from './transcode.ts';
import {
  isAllowedUploadMime,
  isDangerousExtension,
  normalizeMimeType,
  safeExtensionForUpload,
} from '../security/media.ts';

function buildFtypBox(major: string, compat: string[]): Buffer {
  const size = 16 + compat.length * 4;
  const buf = Buffer.alloc(size);
  buf.writeUInt32BE(size, 0);
  buf.write('ftyp', 4, 'ascii');
  buf.write(major.padEnd(4, ' ').slice(0, 4), 8, 'ascii');
  buf.writeUInt32BE(0, 12);
  compat.forEach((b, idx) => {
    buf.write(b.padEnd(4, ' ').slice(0, 4), 16 + idx * 4, 'ascii');
  });
  return buf;
}

test('ISO-BMFF detection never misclassifies HEVC videos as HEIC still images', () => {
  const androidHevcMp4 = buildFtypBox('mp42', ['isom', 'mp42', 'hevc', 'hvc1']);
  assert.equal(isHeicBuffer(androidHevcMp4), false);
  assert.equal(detectBufferFormat(androidHevcMp4), 'video');
  assert.equal(needsImageConversion(androidHevcMp4, 'VID_2026.mp4', false), false);

  const iosHevcMov = buildFtypBox('qt  ', ['qt  ', 'hevx']);
  assert.equal(isHeicBuffer(iosHevcMov), false);
  assert.equal(detectBufferFormat(iosHevcMov), 'video');
  assert.equal(needsImageConversion(iosHevcMov, 'IMG_1234.MOV', false), false);

  const realHeicStill = buildFtypBox('heic', ['mif1', 'heic']);
  assert.equal(isHeicBuffer(realHeicStill), true);
  assert.equal(detectBufferFormat(realHeicStill), 'heic');
  assert.equal(needsImageConversion(realHeicStill, 'IMG_1234.jpg', false), true);

  const mif1HeicStill = buildFtypBox('mif1', ['mif1', 'heic', 'heix']);
  assert.equal(isHeicBuffer(mif1HeicStill), true);
  assert.equal(detectBufferFormat(mif1HeicStill), 'heic');

  const avifStill = buildFtypBox('avif', ['mif1', 'avif']);
  assert.equal(isHeicBuffer(avifStill), false);
  assert.equal(detectBufferFormat(avifStill), 'avif');
});

test('parseFfmpegProbeOutput handles HDR HEVC commas, attached pic cover art, and portrait rotation', () => {
  const iphoneHdrStderr = `
Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'IMG_9999.MOV':
  Duration: 00:00:12.40, start: 0.000000, bitrate: 18500 kb/s
  Stream #0:0[0x1](und): Video: hevc (Main 10) (hvc1 / 0x31637668), yuv420p10le(tv, bt2020nc/bt2020/arib-std-b67), 3840x2160, 18200 kb/s, 60 fps (default)
    Side data:
      displaymatrix: rotation of -90.00 degrees
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 48000 Hz, stereo, fltp, 192 kb/s
`;
  const hdr = parseFfmpegProbeOutput(iphoneHdrStderr);
  assert.equal(hdr.video, 'hevc');
  assert.equal(hdr.pixFmt, 'yuv420p10le');
  assert.equal(hdr.audio, 'aac');
  assert.equal(hdr.width, 2160); // swapped for -90° portrait rotation
  assert.equal(hdr.height, 3840);
  assert.equal(hdr.rotation, -90);
  assert.ok(hdr.durationSec && Math.abs(hdr.durationSec - 12.4) < 0.05);
  assert.equal(isAlreadyWebPlayableVideo('.mp4', hdr), false);

  const attachedPicStderr = `
Input #0, matroska,webm, from 'clip.mkv':
  Duration: 00:00:05.00, start: 0.000000
  Stream #0:0: Video: mjpeg (Baseline), yuvj420p(pc, bt470bg/unknown/unknown), 600x600 [SAR 1:1 DAR 1:1], 90k tbr (attached pic)
  Stream #0:1: Video: h264 (High, 4:2:0), yuv420p(progressive), 1280x720, 30 fps
  Stream #0:2: Audio: ac3, 48000 Hz, 5.1(side), fltp, 384 kb/s
`;
  const mkv = parseFfmpegProbeOutput(attachedPicStderr);
  assert.equal(mkv.video, 'h264');
  assert.equal(mkv.pixFmt, 'yuv420p');
  assert.equal(mkv.width, 1280);
  assert.equal(mkv.height, 720);
  assert.equal(mkv.audio, 'ac3');
  assert.equal(isAlreadyWebPlayableVideo('.mkv', mkv), false);
  assert.equal(isAlreadyWebPlayableVideo('.mp4', mkv), false); // ac3 not web-safe in MP4
  assert.equal(isAlreadyWebPlayableVideo('.mp4', { ...mkv, audio: 'aac' }), true);
});

test('buildVideoTranscodeArgs produces safe even-dimension, bounded-thread, stereo-AAC faststart args', () => {
  const reencodeArgs = buildVideoTranscodeArgs({
    inputPath: '/tmp/in.mov',
    outputPath: '/tmp/out.mp4',
    info: { video: 'hevc', audio: 'pcm_s16be', pixFmt: 'yuv420p10le', width: 1079, height: 1921 },
    mode: 'reencode',
    threads: 2,
  });
  assert.ok(reencodeArgs.includes('libx264'));
  assert.ok(reencodeArgs.includes('yuv420p'));
  assert.ok(reencodeArgs.includes('-threads') && reencodeArgs[reencodeArgs.indexOf('-threads') + 1] === '2');
  const vfVal = reencodeArgs[reencodeArgs.indexOf('-vf') + 1];
  assert.match(vfVal, /trunc\(iw\/2\)\*2:trunc\(ih\/2\)\*2/);
  assert.ok(reencodeArgs.includes('-ac') && reencodeArgs[reencodeArgs.indexOf('-ac') + 1] === '2');
  assert.ok(reencodeArgs.includes('-max_muxing_queue_size'));
  assert.ok(reencodeArgs.includes('+faststart'));

  const noAudioArgs = buildVideoTranscodeArgs({
    inputPath: '/tmp/in.mov',
    outputPath: '/tmp/out.mp4',
    info: { video: 'hevc', audio: 'amr_nb' },
    mode: 'reencode-no-audio',
  });
  assert.ok(noAudioArgs.includes('-an'));
  assert.equal(noAudioArgs.includes('-c:a'), false);
});

test('upload extension and MIME helpers handle extensionless & dotted mobile videos safely while rejecting active files', () => {
  assert.equal(safeExtensionForUpload('1000012345', 'video/mp4', '.bin'), '.mp4');
  assert.equal(safeExtensionForUpload('trip.2026', 'video/quicktime', '.bin'), '.mov');
  assert.equal(safeExtensionForUpload('clip', 'video/mp4; codecs="avc1.42E01E"', '.bin'), '.mp4');
  assert.equal(normalizeMimeType('video/mp4; codecs="avc1.42E01E"'), 'video/mp4');
  assert.equal(isAllowedUploadMime('video/mp4; codecs="avc1.42E01E"'), true);

  assert.equal(isDangerousExtension('evil.html', 'video/mp4'), true);
  assert.equal(isDangerousExtension('xss.svg', 'image/jpeg'), true);
  assert.equal(isDangerousExtension('script.js', 'video/mp4'), true);
  assert.equal(isDangerousExtension('camera.ts', 'video/mp2t'), false);
  assert.equal(isDangerousExtension('trip.2026', 'video/mp4'), false);
});

test('real ffmpeg transcode converts odd-dimension MOV with PCM audio and silent MKV to playable MP4 + JPEG thumbnail', async (t) => {
  const ffmpeg = await getFfmpegBin();
  if (!ffmpeg) {
    t.skip('ffmpeg binary unavailable in test environment');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nest-vid-test-'));
  try {
    // 1. Odd-dimension 321x241 QuickTime MOV with PCM audio (would previously crash libx264!)
    const oddMovPath = path.join(tmpDir, 'odd_screen_recording.mov');
    const genMov = spawnSync(ffmpeg, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=1.2:size=321x241:rate=15',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.2',
      '-c:v', 'mpeg4', '-c:a', 'pcm_s16le',
      oddMovPath,
    ]);
    assert.equal(genMov.status, 0, `ffmpeg fixture generation failed: ${genMov.stderr?.toString()}`);

    const movFile: UploadedFile = {
      path: oddMovPath,
      filename: path.basename(oddMovPath),
      originalname: 'odd_screen_recording.mov',
      mimetype: 'video/quicktime',
      size: fs.statSync(oddMovPath).size,
    };

    const progressMarks: number[] = [];
    const movRes = await makeWebCompatible(movFile, {
      onProgress: (pct) => progressMarks.push(pct),
    });

    assert.equal(movRes.converted, true);
    assert.equal(movFile.mimetype, 'video/mp4');
    assert.ok(movFile.filename.endsWith('.mp4'));
    assert.ok(progressMarks.includes(100));

    const movOutInfo = await probeMedia(ffmpeg, movFile.path);
    assert.equal(movOutInfo.video, 'h264');
    assert.equal(movOutInfo.audio, 'aac');
    assert.equal(movOutInfo.pixFmt, 'yuv420p');
    assert.equal((movOutInfo.width || 0) % 2, 0);
    assert.equal((movOutInfo.height || 0) % 2, 0);

    // Server thumbnail generation on converted video
    const thumb = await generateServerThumbnail(movFile.path, true, tmpDir);
    assert.ok(thumb, 'should generate a server JPEG thumbnail');
    assert.equal(thumb!.file.mimetype, 'image/jpeg');
    assert.ok(thumb!.file.size > 200);

    // 2. Silent MKV video -> H.264 MP4
    const mkvPath = path.join(tmpDir, 'silent_clip.mkv');
    const genMkv = spawnSync(ffmpeg, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=1.0:r=15',
      '-c:v', 'mpeg4', '-an',
      mkvPath,
    ]);
    assert.equal(genMkv.status, 0, `ffmpeg mkv fixture generation failed: ${genMkv.stderr?.toString()}`);

    const mkvFile: UploadedFile = {
      path: mkvPath,
      filename: path.basename(mkvPath),
      originalname: 'silent_clip.mkv',
      mimetype: 'video/x-matroska',
      size: fs.statSync(mkvPath).size,
    };

    const mkvRes = await makeWebCompatible(mkvFile);
    assert.equal(mkvRes.converted, true);
    assert.equal(mkvFile.mimetype, 'video/mp4');
    const mkvOutInfo = await probeMedia(ffmpeg, mkvFile.path);
    assert.equal(mkvOutInfo.video, 'h264');
    assert.equal(mkvOutInfo.audio, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
