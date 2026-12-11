import test from 'node:test';
import assert from 'node:assert/strict';
import {
  pairLivePhotoFiles,
  hasMotionPhotoSignature,
  isLivePhotoMedia,
  type LivePhotoFileLike,
} from './livePhoto.ts';

function fakeFile(name: string, type: string, size = 500_000): LivePhotoFileLike {
  return { name, type, size };
}

test('pairLivePhotoFiles pairs Apple iOS HEIC + MOV (case-insensitive) into one Live Photo', () => {
  const files = [
    fakeFile('IMG_1234.HEIC', 'image/heic', 2_100_000),
    fakeFile('img_1234.mov', 'video/quicktime', 3_400_000),
    fakeFile('IMG_9999.JPG', 'image/jpeg', 1_200_000),
  ];

  const paired = pairLivePhotoFiles(files);
  assert.equal(paired.length, 2);
  assert.equal(paired[0].file.name, 'IMG_1234.HEIC');
  assert.equal(paired[0].liveVideoFile?.name, 'img_1234.mov');
  assert.equal(paired[1].file.name, 'IMG_9999.JPG');
  assert.equal(paired[1].liveVideoFile, undefined);
});

test('pairLivePhotoFiles pairs even when the MOV appears before the photo in selection order', () => {
  const files = [
    fakeFile('beach.MOV', 'video/quicktime', 2_500_000),
    fakeFile('beach.jpg', 'image/jpeg', 1_500_000),
  ];

  const paired = pairLivePhotoFiles(files);
  assert.equal(paired.length, 1);
  assert.equal(paired[0].file.name, 'beach.jpg');
  assert.equal(paired[0].liveVideoFile?.name, 'beach.MOV');
});

test('pairLivePhotoFiles does NOT pair oversized full-length videos (>35MB) with same stem', () => {
  const files = [
    fakeFile('vacation.jpg', 'image/jpeg', 1_200_000),
    fakeFile('vacation.mp4', 'video/mp4', 80 * 1024 * 1024),
  ];

  const paired = pairLivePhotoFiles(files);
  assert.equal(paired.length, 2);
  assert.equal(paired[0].file.name, 'vacation.jpg');
  assert.equal(paired[0].liveVideoFile, undefined);
  assert.equal(paired[1].file.name, 'vacation.mp4');
});

test('pairLivePhotoFiles keeps standalone short videos untouched', () => {
  const files = [
    fakeFile('clip_01.mov', 'video/quicktime', 2_000_000),
    fakeFile('photo_02.jpg', 'image/jpeg', 1_000_000),
  ];

  const paired = pairLivePhotoFiles(files);
  assert.equal(paired.length, 2);
  assert.equal(paired[0].file.name, 'clip_01.mov');
  assert.equal(paired[0].liveVideoFile, undefined);
  assert.equal(paired[1].file.name, 'photo_02.jpg');
});

test('hasMotionPhotoSignature detects Google XMP, Samsung MotionPhoto_Data, and post-EOI MP4', () => {
  const googleXmp = new TextEncoder().encode(
    '\xff\xd8\xff\xe1  GCamera:MicroVideo="1" GCamera:MicroVideoOffset="4096" '
  );
  // ensure raw JPEG SOI bytes
  const googleBytes = new Uint8Array(googleXmp.length + 2);
  googleBytes[0] = 0xff;
  googleBytes[1] = 0xd8;
  googleBytes.set(googleXmp.subarray(2), 2);
  assert.equal(hasMotionPhotoSignature(googleBytes), true);

  // Samsung MotionPhoto_Data in tail
  const jpegHead = new Uint8Array(64);
  jpegHead[0] = 0xff;
  jpegHead[1] = 0xd8;
  const samsungTail = new Uint8Array(128);
  samsungTail[10] = 0xff;
  samsungTail[11] = 0xd9;
  const marker = new TextEncoder().encode('MotionPhoto_Data');
  samsungTail.set(marker, 12);
  assert.equal(hasMotionPhotoSignature(jpegHead, samsungTail), true);

  // Post-EOI ftyp mp42
  const eoiTail = new Uint8Array(128);
  eoiTail[20] = 0xff;
  eoiTail[21] = 0xd9;
  eoiTail[25] = 24; // box size = 24
  eoiTail.set(new TextEncoder().encode('ftypmp42'), 26);
  assert.equal(hasMotionPhotoSignature(jpegHead, eoiTail), true);

  // Ordinary JPEG returns false
  const plainJpeg = new Uint8Array(128);
  plainJpeg[0] = 0xff;
  plainJpeg[1] = 0xd8;
  plainJpeg[126] = 0xff;
  plainJpeg[127] = 0xd9;
  assert.equal(hasMotionPhotoSignature(plainJpeg, plainJpeg), false);
});

test('isLivePhotoMedia returns true only for photos with liveVideoUrl or liveVideoKey', () => {
  assert.equal(isLivePhotoMedia({ fileType: 'photo', liveVideoUrl: '/api/storage/view?key=x' }), true);
  assert.equal(isLivePhotoMedia({ fileType: 'photo', liveVideoKey: 'posts/u/live.mp4' }), true);
  assert.equal(isLivePhotoMedia({ fileType: 'photo' }), false);
  assert.equal(isLivePhotoMedia({ fileType: 'video', liveVideoUrl: '/api/storage/view?key=x' }), false);
  assert.equal(isLivePhotoMedia(null), false);
});
