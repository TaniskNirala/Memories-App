import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isAllowedMediaName,
  isAllowedUploadMime,
  isAllowedImageUploadMime,
  isDangerousExtension,
  isDocumentMime,
  isDocumentName,
  isPdfName,
  isHtmlName,
  safeExtensionForUpload,
  mimeFromName,
} from '../server/security/media.ts';
import {
  formatContentDisposition,
  sanitizeDownloadFileName,
  setContentHeadersForMedia,
} from '../server/security/http.ts';
import {
  isPdfMedia,
  isHtmlMedia,
  isDocumentMedia,
  getMediaKind,
  getMediaNoun,
  getMediaDisplayName,
  deriveDownloadFilename,
  withDownloadParam,
  withSandboxPreviewParam,
} from '../src/utils/mediaTypes.ts';
import { inferMediaFileType } from '../src/utils/uploadQueue.ts';
import { isLivePhotoMedia } from '../src/utils/livePhoto.ts';

test('server media allow-list accepts PDF and HTML/HTM while blocking SVG, XHTML, scripts, and executables', () => {
  assert.equal(isAllowedMediaName('report.pdf'), true);
  assert.equal(isAllowedMediaName('notes.html'), true);
  assert.equal(isAllowedMediaName('archive.htm'), true);
  assert.equal(isDangerousExtension('notes.html', 'text/html'), false);
  assert.equal(isDangerousExtension('report.pdf', 'application/pdf'), false);
  assert.equal(isAllowedUploadMime('application/pdf'), true);
  assert.equal(isAllowedUploadMime('text/html; charset=utf-8'), true);

  // Strictly blocked active/executable formats
  assert.equal(isAllowedMediaName('vector.svg'), false);
  assert.equal(isAllowedMediaName('page.xhtml'), false);
  assert.equal(isAllowedMediaName('shell.php'), false);
  assert.equal(isAllowedMediaName('app.js'), false);
  assert.equal(isAllowedMediaName('bin.exe'), false);
  assert.equal(isDangerousExtension('vector.svg', 'image/svg+xml'), true);
  assert.equal(isDangerousExtension('page.xhtml', 'application/xhtml+xml'), true);
  assert.equal(isDangerousExtension('shell.php', 'image/jpeg'), true);
  assert.equal(isAllowedUploadMime('image/svg+xml'), false);
  assert.equal(isAllowedUploadMime('application/xhtml+xml'), false);
  assert.equal(isAllowedUploadMime('application/javascript'), false);

  // Image-only upload checks remain strictly image-only
  assert.equal(isAllowedImageUploadMime('application/pdf'), false);
  assert.equal(isAllowedImageUploadMime('text/html'), false);
  assert.equal(isAllowedImageUploadMime('image/svg+xml'), false);
  assert.equal(isAllowedImageUploadMime('image/jpeg'), true);
});

test('document helpers and extension resolution handle PDF and HTML cleanly', () => {
  assert.equal(isPdfName('doc.pdf?download=1'), true);
  assert.equal(isHtmlName('page.HTM#top'), true);
  assert.equal(isDocumentName('report.pdf'), true);
  assert.equal(isDocumentName('photo.jpg'), false);
  assert.equal(isDocumentMime('application/pdf'), true);
  assert.equal(isDocumentMime('text/html; charset=utf-8'), true);
  assert.equal(isDocumentMime('image/png'), false);
  assert.equal(mimeFromName('manual.pdf'), 'application/pdf');
  assert.equal(mimeFromName('index.html'), 'text/html');
  assert.equal(mimeFromName('old.htm'), 'text/html');
  assert.equal(safeExtensionForUpload('noext', 'application/pdf'), '.pdf');
  assert.equal(safeExtensionForUpload('noext', 'text/html'), '.html');
});

test('download Content-Disposition sanitizes quotes, paths, and control characters', () => {
  assert.equal(sanitizeDownloadFileName('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeDownloadFileName('my "file"\r\nX-Injected: 1.pdf'), 'my fileX-Injected 1.pdf');
  const header = formatContentDisposition('attachment', 'Vacation "2026"\r\n.pdf');
  assert.ok(header.startsWith('attachment; filename="'));
  assert.ok(!header.includes('\r') && !header.includes('\n'));
  assert.ok(header.includes("filename*=UTF-8''"));
});

test('client mediaTypes helpers classify documents and build clean download URLs/names', () => {
  const pdf = { fileType: 'pdf', mimeType: 'application/pdf', storageKey: 'posts/u1/1700000000_00000000-0000-0000-0000-000000000000_itinerary.pdf', viewUrl: '/api/storage/view?key=posts%2Fu1%2Fitinerary.pdf' };
  const html = { fileType: 'html', mimeType: 'text/html', storageKey: 'posts/u1/page.html', viewUrl: '/api/storage/view?key=posts%2Fu1%2Fpage.html' };
  const photo = { fileType: 'photo', mimeType: 'image/jpeg', storageKey: 'posts/u1/pic.jpg', viewUrl: '/api/storage/view?key=posts%2Fu1%2Fpic.jpg' };

  assert.equal(isPdfMedia(pdf), true);
  assert.equal(isHtmlMedia(html), true);
  assert.equal(isDocumentMedia(pdf), true);
  assert.equal(isDocumentMedia(html), true);
  assert.equal(isDocumentMedia(photo), false);
  assert.equal(getMediaKind(pdf), 'pdf');
  assert.equal(getMediaNoun(pdf), 'PDF');
  assert.equal(getMediaKind(html), 'html');
  assert.equal(getMediaNoun(html), 'HTML');
  assert.equal(inferMediaFileType('application/pdf'), 'pdf');
  assert.equal(inferMediaFileType('text/html; charset=utf-8'), 'html');
  assert.equal(isLivePhotoMedia({ fileType: 'pdf', liveVideoUrl: '/x.mp4' }), false);
  assert.equal(isLivePhotoMedia({ fileType: 'html', liveVideoUrl: '/x.mp4' }), false);

  assert.equal(deriveDownloadFilename(pdf, 'Trip Plan'), 'Trip Plan.pdf');
  assert.equal(deriveDownloadFilename(html, 'Saved Page', 1), 'Saved Page_2.html');
  assert.equal(deriveDownloadFilename(photo), 'pic.jpg');

  const uuidHtml = {
    fileType: 'html',
    mimeType: 'text/html',
    storageKey: 'posts/u1/1798037309877_9a9ec0f3-4c86-47a7-8e01-38a1328bfd1e.html',
    viewUrl: '/api/storage/view?key=posts%2Fu1%2F1798037309877_9a9ec0f3-4c86-47a7-8e01-38a1328bfd1e.html',
  };
  const uuidPdf = {
    fileType: 'pdf',
    mimeType: 'application/pdf',
    storageKey: 'posts/u1/1798037309877_9a9ec0f3-4c86-47a7-8e01-38a1328bfd1e.pdf',
    viewUrl: '/api/storage/view?key=posts%2Fu1%2F1798037309877_9a9ec0f3-4c86-47a7-8e01-38a1328bfd1e.pdf',
  };
  const uuidHtm = {
    fileType: 'html',
    mimeType: 'text/html',
    storageKey: 'posts/u1/1798037309877_9a9ec0f3-4c86-47a7-8e01-38a1328bfd1e.htm',
  };
  assert.equal(getMediaDisplayName(uuidHtml, 'page.html'), 'page.html');
  assert.equal(getMediaDisplayName(uuidPdf, 'document.pdf'), 'document.pdf');
  assert.equal(getMediaDisplayName(pdf, 'document.pdf'), 'itinerary.pdf');
  assert.equal(deriveDownloadFilename(uuidHtml), 'html_file.html');
  assert.equal(deriveDownloadFilename(uuidHtm), 'html_file.htm');

  const dl = withDownloadParam('/api/storage/view?key=posts%2Fu1%2Fpic.jpg', 'Trip Photo.jpg', 'https://example.com');
  assert.equal(dl, '/api/storage/view?key=posts%2Fu1%2Fpic.jpg&download=1&name=Trip+Photo.jpg');

  const previewUrl = withSandboxPreviewParam('/api/storage/view?key=posts%2Fu1%2Fsite.html&download=1', 'https://example.com');
  assert.equal(previewUrl, '/api/storage/view?key=posts%2Fu1%2Fsite.html&sandbox=1');

  const mockRes = () => {
    const headers: Record<string, string> = {};
    return {
      headers,
      setHeader(k: string, v: string) {
        headers[k.toLowerCase()] = v;
      },
      removeHeader(k: string) {
        delete headers[k.toLowerCase()];
      },
    } as any;
  };
  const htmlDefault = mockRes();
  setContentHeadersForMedia(htmlDefault, 'site.html');
  assert.ok(htmlDefault.headers['content-security-policy'].includes("default-src 'none'"));
  assert.ok(!htmlDefault.headers['content-security-policy'].includes('allow-scripts'));

  const htmlInteractive = mockRes();
  setContentHeadersForMedia(htmlInteractive, 'site.html', { interactiveHtml: true });
  assert.ok(htmlInteractive.headers['content-security-policy'].includes('sandbox allow-scripts'));
  assert.ok(!htmlInteractive.headers['content-security-policy'].includes('allow-same-origin'));
  assert.ok(!htmlInteractive.headers['content-security-policy'].includes('allow-top-navigation'));

  const imgAttempt = mockRes();
  setContentHeadersForMedia(imgAttempt, 'pic.jpg', { interactiveHtml: true });
  assert.ok(imgAttempt.headers['content-security-policy'].includes("default-src 'none'"));
  assert.ok(!imgAttempt.headers['content-security-policy'].includes('allow-scripts'));
});
