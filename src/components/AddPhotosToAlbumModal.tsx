import {
  ALL_MEDIA_ACCEPT,
  extOf,
  fetchServerPreviewUrl,
  needsServerPreview,
  normalizeMediaFiles,
  willNeedServerConversion,
} from '../utils/mediaCompat.ts';
import React, { useState, useRef, useEffect } from 'react';
import {
  X,
  Upload,
  Plus,
  CheckCircle2,
  AlertCircle,
  RefreshCw,
  RotateCw,
  Square,
  Images,
  Sparkles,
  Check,
  Play,
  Music,
  FileText,
  FileCode2,
} from 'lucide-react';
import exifr from 'exifr';
import { apiFetch } from '../context/AuthContext.tsx';
import {
  fetchStorageCapabilities,
  uploadResumableMedia,
  StorageCapabilitiesResponse,
} from '../utils/uploadWithProgress.ts';
import {
  acquireUploadWakeLock,
  clearSavedCompletedMeta,
  getFileFingerprint,
  loadSavedCompletedMeta,
  saveCompletedMeta,
} from '../utils/resumableUpload.ts';
import {
  collectCompletedFiles,
  getQueueStats,
  inferMediaFileType,
  isActiveUploadStatus,
  isUploadAbortError,
  markItemsCanceled,
  prepareQueueForRun,
  shouldAutoPublishAfterBatch,
  type UploadedFileMeta,
  type UploadItemStatus,
} from '../utils/uploadQueue.ts';
import { extractVideoThumbnail } from '../utils/videoThumbnail.ts';
import { detectMotionPhotoFile, pairLivePhotoFiles } from '../utils/livePhoto.ts';
import { MB } from '../lib/format.ts';
import { errMessage } from '../lib/errors.ts';

interface AddPhotosToAlbumModalProps {
  isOpen: boolean;
  onClose: () => void;
  target:
    | { type: 'post'; postId: string; albumTitle?: string }
    | { type: 'collection'; collectionId: string; collectionTitle?: string };
  onSuccess: () => void;
}

interface QueuedItem {
  id: string;
  file: File;
  previewUrl: string;
  status: UploadItemStatus;
  progress: number;
  stageLabel?: string;
  error?: string;
  detectedDate?: string;
  mainBlob?: Blob;
  thumbBlob?: Blob;
  width?: number;
  height?: number;
  uploadedMeta?: UploadedFileMeta;
  hasImagePreview?: boolean;
  previewPending?: boolean;
  needsConversion?: boolean;
  liveVideoFile?: File;
  isMotionPhoto?: boolean;
}

function getAlbumItemFingerprint(item: { file: File; liveVideoFile?: File }): string {
  const base = getFileFingerprint(item.file);
  return item.liveVideoFile ? `${base}__live__${getFileFingerprint(item.liveVideoFile)}` : base;
}

export const AddPhotosToAlbumModal: React.FC<AddPhotosToAlbumModalProps> = ({
  isOpen,
  onClose,
  target,
  onSuccess,
}) => {
  const [activeTab, setActiveTab] = useState<'upload' | 'library'>('upload');
  const [queue, setQueue] = useState<QueuedItem[]>([]);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isPublishing, setIsPublishing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [storageCaps, setStorageCaps] = useState<StorageCapabilitiesResponse | null>(null);

  // Library picker state (for curated collections)
  const [libraryPosts, setLibraryPosts] = useState<any[]>([]);
  const [selectedPostIds, setSelectedPostIds] = useState<string[]>([]);
  const [loadingLibrary, setLoadingLibrary] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragCounterRef = useRef(0);
  const queueRef = useRef<QueuedItem[]>([]);
  const controllersRef = useRef<Map<string, AbortController>>(new Map());
  const batchCanceledRef = useRef(false);

  const setQueueSynced = (updater: QueuedItem[] | ((prev: QueuedItem[]) => QueuedItem[])) => {
    const next = typeof updater === 'function' ? updater(queueRef.current) : updater;
    queueRef.current = next;
    setQueue(next);
  };

  const abortAllControllers = () => {
    controllersRef.current.forEach((ctrl) => {
      try {
        ctrl.abort();
      } catch {
        // ignore
      }
    });
    controllersRef.current.clear();
  };

  // Reset state when modal opens or closes
  useEffect(() => {
    if (isOpen) {
      batchCanceledRef.current = false;
      abortAllControllers();
      setQueueSynced([]);
      setErrorMessage(null);
      setIsProcessing(false);
      setIsPublishing(false);
      setIsDragOver(false);
      setSelectedPostIds([]);
      setActiveTab('upload');
      fetchStorageCapabilities().then((caps) => {
        if (caps) setStorageCaps(caps);
      });

      if (target.type === 'collection') {
        fetchLibraryPosts();
      }
    } else {
      batchCanceledRef.current = true;
      abortAllControllers();
      // Clean up object URLs
      queueRef.current.forEach((q) => {
        try {
          URL.revokeObjectURL(q.previewUrl);
        } catch {
          // revoking a blob URL can only fail if it is already revoked
        }
      });
      queueRef.current = [];
    }
  }, [isOpen]);

  // Keep mobile screen awake during active uploads so screen auto-lock doesn't break transfers
  useEffect(() => {
    if (!isProcessing) return;
    const lock = acquireUploadWakeLock();
    return () => lock.release();
  }, [isProcessing]);

  const fetchLibraryPosts = async () => {
    setLoadingLibrary(true);
    try {
      const res = await apiFetch('/api/feed?limit=50&filter=single');
      if (res.ok) {
        const data = await res.json();
        const posts = (data.items || []).filter((item: any) => item.type === 'single_post');
        setLibraryPosts(posts);
      }
    } catch (e) {
      console.error('Failed to load library posts', e);
    } finally {
      setLoadingLibrary(false);
    }
  };

  const processIncomingFiles = async (files: File[]) => {
    // Fix missing MIME types and convert HEIC/HEIF/TIFF to JPEG where natively supported
    const media = (await normalizeMediaFiles(files)).filter(
      (f) =>
        f.type.startsWith('image/') ||
        f.type.startsWith('video/') ||
        f.type.startsWith('audio/') ||
        f.type === 'application/pdf' ||
        f.type === 'text/html'
    );
    if (media.length === 0) return;

    let valid = media;
    if (storageCaps && storageCaps.maxFileSizeBytes > 0) {
      const oversized = media.filter((f) => f.size > storageCaps.maxFileSizeBytes);
      if (oversized.length > 0) {
        valid = media.filter((f) => f.size <= storageCaps.maxFileSizeBytes);
        setErrorMessage(
          `${oversized.length} file(s) skipped because they exceed the current ${storageCaps.maxFileSizeLabel} upload limit (${oversized[0].name}).`
        );
      }
    }
    if (valid.length === 0) return;

    const pairedEntries = pairLivePhotoFiles(valid);

    const newItems: QueuedItem[] = pairedEntries.map(({ file: f, liveVideoFile }) => {
      const serverPreview = needsServerPreview(f);
      const isDoc =
        f.type === 'application/pdf' ||
        f.type === 'text/html' ||
        /\.(pdf|html|htm)$/i.test(f.name);
      const cachedMeta = loadSavedCompletedMeta(getAlbumItemFingerprint({ file: f, liveVideoFile }));
      return {
        id: crypto.randomUUID(),
        file: f,
        liveVideoFile,
        previewUrl: serverPreview || f.type.startsWith('video/') || isDoc ? '' : URL.createObjectURL(f),
        status: cachedMeta ? ('done' as const) : ('pending' as const),
        progress: cachedMeta ? 100 : 0,
        uploadedMeta: cachedMeta || undefined,
        width: cachedMeta?.width,
        height: cachedMeta?.height,
        hasImagePreview: f.type.startsWith('image/') && !serverPreview,
        previewPending: serverPreview || f.type.startsWith('video/'),
        needsConversion: willNeedServerConversion(f) || Boolean(liveVideoFile && willNeedServerConversion(liveVideoFile)),
      };
    });

    setQueueSynced((prev) => [...prev, ...newItems]);

    for (const qItem of newItems) {
      if (qItem.file.type.startsWith('video/')) {
        extractVideoThumbnail(qItem.file).then((thumb) => {
          setQueueSynced((prev) =>
            prev.map((item) =>
              item.id === qItem.id
                ? {
                    ...item,
                    previewUrl: thumb ? thumb.previewUrl : item.previewUrl,
                    thumbBlob: thumb ? thumb.thumbBlob : item.thumbBlob,
                    width: thumb ? thumb.width : item.width,
                    height: thumb ? thumb.height : item.height,
                    hasImagePreview: Boolean(thumb),
                    previewPending: false,
                  }
                : item
            )
          );
        });
      } else if (qItem.previewPending) {
        fetchServerPreviewUrl(qItem.file).then((url) => {
          setQueueSynced((prev) =>
            prev.map((item) =>
              item.id === qItem.id
                ? { ...item, previewUrl: url || item.previewUrl, hasImagePreview: Boolean(url), previewPending: false }
                : item
            )
          );
        });
      }

      if (!qItem.liveVideoFile && qItem.file.type.startsWith('image/')) {
        detectMotionPhotoFile(qItem.file).then((isMotion) => {
          if (!isMotion) return;
          setQueueSynced((prev) =>
            prev.map((item) => (item.id === qItem.id ? { ...item, isMotionPhoto: true } : item))
          );
        });
      }
    }
  };

  const handleFilesSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files) return;
    const filesArray = Array.from(e.target.files);
    processIncomingFiles(filesArray);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const removeQueueItem = (id: string) => {
    const ctrl = controllersRef.current.get(id);
    if (ctrl) {
      try {
        ctrl.abort();
      } catch {
        // ignore
      }
      controllersRef.current.delete(id);
    }
    setQueueSynced((prev) => {
      const targetItem = prev.find((item) => item.id === id);
      if (targetItem) {
        try {
          URL.revokeObjectURL(targetItem.previewUrl);
        } catch {
          // revoking a blob URL can only fail if it is already revoked
        }
      }
      return prev.filter((item) => item.id !== id);
    });
  };

  const cancelQueueItem = (id: string) => {
    const ctrl = controllersRef.current.get(id);
    if (ctrl) {
      try {
        ctrl.abort();
      } catch {
        // ignore
      }
      controllersRef.current.delete(id);
    }
    setQueueSynced((prev) => markItemsCanceled(prev, id));
  };

  const cancelAllUploads = () => {
    batchCanceledRef.current = true;
    abortAllControllers();
    setQueueSynced((prev) => markItemsCanceled(prev));
    setErrorMessage(null);
  };

  // Drag and drop events
  const handleDragEnter = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current += 1;
    if (e.dataTransfer?.items && e.dataTransfer.items.length > 0) {
      setIsDragOver(true);
    }
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current -= 1;
    if (dragCounterRef.current <= 0) {
      dragCounterRef.current = 0;
      setIsDragOver(false);
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = 'copy';
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current = 0;
    setIsDragOver(false);

    if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
      processIncomingFiles(Array.from(e.dataTransfer.files));
    }
  };

  // Ultra-HD processing: preserve originals under 4096px, downscale giant images with high quality, extract real JPEG posters for videos
  const prepareBlobs = async (
    file: File,
    existingThumb?: Blob,
    preserveOriginalMain = false
  ): Promise<{ mainBlob: Blob; thumbBlob?: Blob; width: number; height: number }> => {
    if (file.type.startsWith('video/')) {
      if (existingThumb) {
        return { mainBlob: file, thumbBlob: existingThumb, width: 1280, height: 720 };
      }
      const extracted = await extractVideoThumbnail(file);
      return {
        mainBlob: file,
        thumbBlob: extracted?.thumbBlob,
        width: extracted?.width || 1280,
        height: extracted?.height || 720,
      };
    }

    return new Promise((resolve) => {
      if (!file.type.startsWith('image/') || file.type.includes('svg') || file.type.includes('gif')) {
        resolve({ mainBlob: file, thumbBlob: file.type.startsWith('image/') ? file : undefined, width: 1200, height: 800 });
        return;
      }

      const img = new Image();
      const objectUrl = URL.createObjectURL(file);

      img.onload = () => {
        URL.revokeObjectURL(objectUrl);
        const naturalWidth = img.naturalWidth || 1200;
        const naturalHeight = img.naturalHeight || 800;

        const maxOriginalDim = 4096;
        const keepOriginal =
          preserveOriginalMain || (naturalWidth <= maxOriginalDim && naturalHeight <= maxOriginalDim && file.size < 25 * MB);

        const maxThumbDimension = 960;
        let tw = naturalWidth;
        let th = naturalHeight;
        if (tw > th) {
          th = Math.round((th * maxThumbDimension) / tw);
          tw = maxThumbDimension;
        } else {
          tw = Math.round((tw * maxThumbDimension) / th);
          th = maxThumbDimension;
        }

        const thumbCanvas = document.createElement('canvas');
        thumbCanvas.width = tw;
        thumbCanvas.height = th;
        const tctx = thumbCanvas.getContext('2d');
        if (tctx) {
          tctx.imageSmoothingEnabled = true;
          tctx.imageSmoothingQuality = 'high';
          tctx.drawImage(img, 0, 0, tw, th);
        }

        thumbCanvas.toBlob(
          (thumbBlob) => {
            if (keepOriginal) {
              resolve({
                mainBlob: file,
                thumbBlob: thumbBlob || file,
                width: naturalWidth,
                height: naturalHeight,
              });
              return;
            }

            const canvas = document.createElement('canvas');
            let w = naturalWidth;
            let h = naturalHeight;
            if (w > h) {
              h = Math.round((h * maxOriginalDim) / w);
              w = maxOriginalDim;
            } else {
              w = Math.round((w * maxOriginalDim) / h);
              h = maxOriginalDim;
            }
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext('2d');
            if (ctx) {
              ctx.imageSmoothingEnabled = true;
              ctx.imageSmoothingQuality = 'high';
              ctx.drawImage(img, 0, 0, w, h);
            }

            canvas.toBlob(
              (mainBlob) => {
                resolve({
                  mainBlob: mainBlob || file,
                  thumbBlob: thumbBlob || file,
                  width: w,
                  height: h,
                });
              },
              'image/jpeg',
              0.95
            );
          },
          'image/jpeg',
          0.88
        );
      };

      img.onerror = () => {
        URL.revokeObjectURL(objectUrl);
        // Never send undecodable raw HEIC/TIFF/RAW bytes as thumbBlob; let server generate JPEG thumb
        resolve({ mainBlob: file, thumbBlob: undefined, width: 1200, height: 800 });
      };

      img.src = objectUrl;
    });
  };

  const commitCompletedToTarget = async (itemsSnapshot?: QueuedItem[]) => {
    const sourceQueue = itemsSnapshot ?? queueRef.current;
    const completed = collectCompletedFiles(sourceQueue);
    if (completed.length === 0) {
      setErrorMessage('No uploaded photos are ready to add yet.');
      return false;
    }

    const uploadedFilesInfo = completed.map(({ itemIndex: _idx, itemId: _id, position: _pos, ...rest }) => ({
      ...rest,
      thumbKey: rest.thumbKey || rest.storageKey,
    }));

    setIsPublishing(true);
    setErrorMessage(null);

    try {
      if (target.type === 'post') {
        const res = await apiFetch(`/api/posts/${target.postId}/files`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ files: uploadedFilesInfo }),
        });

        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.error || 'Failed to add photos to memory post');
        }
      } else {
        const res = await apiFetch('/api/posts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            caption: '',
            files: uploadedFilesInfo,
            albumId: target.collectionId,
            dateBasis: 'taken_at',
          }),
        });

        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.error || 'Failed to add photos to collection');
        }
      }

      sourceQueue.forEach((item) => {
        if (item.status === 'done') {
          clearSavedCompletedMeta(getAlbumItemFingerprint(item));
        }
      });

      onSuccess();
      onClose();
      return true;
    } catch (err) {
      console.error('Add photos commit error:', err);
      setErrorMessage(errMessage(err) || 'Failed to save photos to event. Uploaded items are kept — try again.');
      return false;
    } finally {
      setIsPublishing(false);
    }
  };

  const handleUploadNewPhotos = async (options?: { onlyIds?: string[] }) => {
    if (queueRef.current.length === 0 || isProcessing) return;

    const onlyIds = options?.onlyIds;
    const { nextQueue, targetIds } = prepareQueueForRun(queueRef.current, {
      onlyIds,
      includePending: !onlyIds,
    });

    if (targetIds.size === 0) {
      const stats = getQueueStats(queueRef.current);
      if (stats.allDone) {
        setIsProcessing(true);
        try {
          await commitCompletedToTarget(queueRef.current);
        } finally {
          setIsProcessing(false);
        }
      }
      return;
    }

    batchCanceledRef.current = false;
    setQueueSynced(nextQueue);
    setIsProcessing(true);
    setErrorMessage(null);

    const updateItem = (id: string, patch: Partial<QueuedItem>) => {
      setQueueSynced((prev) => prev.map((it) => (it.id === id ? { ...it, ...patch } : it)));
    };

    try {
      const idsToProcess = nextQueue.filter((it) => targetIds.has(it.id)).map((it) => it.id);

      // Prepare & upload concurrently (2 workers) with resumable parallel chunks
      if (!batchCanceledRef.current) {
        const concurrency = 2;
        let currentIndex = 0;

        const uploadWorker = async () => {
          while (currentIndex < idsToProcess.length) {
            if (batchCanceledRef.current) break;
            const id = idsToProcess[currentIndex++];
            let item = queueRef.current.find((q) => q.id === id);
            if (!item || item.status === 'done' || item.status === 'canceled') continue;

            if (!item.mainBlob) {
              updateItem(id, { status: 'resizing', progress: 0, error: undefined, stageLabel: 'Preparing file…' });
              try {
                let isMotion = Boolean(item.isMotionPhoto);
                if (!isMotion && !item.liveVideoFile && item.file.type.startsWith('image/')) {
                  isMotion = await detectMotionPhotoFile(item.file);
                  if (isMotion) updateItem(id, { isMotionPhoto: true });
                }
                const res = await prepareBlobs(item.file, item.thumbBlob, isMotion);
                if (!batchCanceledRef.current && queueRef.current.find((q) => q.id === id)?.status === 'resizing') {
                  updateItem(id, {
                    mainBlob: res.mainBlob,
                    thumbBlob: res.thumbBlob,
                    width: res.width,
                    height: res.height,
                  });
                }
              } catch {
                if (!batchCanceledRef.current && queueRef.current.find((q) => q.id === id)?.status === 'resizing') {
                  updateItem(id, { mainBlob: item.file });
                }
              }
            }

            item = queueRef.current.find((q) => q.id === id);
            if (!item || item.status === 'done' || item.status === 'canceled' || batchCanceledRef.current) continue;

            const controller = new AbortController();
            controllersRef.current.set(id, controller);

            updateItem(id, { status: 'uploading', progress: 1, error: undefined, stageLabel: 'Starting upload…' });

            try {
              const payloadBlob = item.mainBlob || item.file;
              if (storageCaps && storageCaps.maxFileSizeBytes > 0 && payloadBlob.size > storageCaps.maxFileSizeBytes) {
                throw new Error(`Exceeds ${storageCaps.maxFileSizeLabel} limit`);
              }

              const hasCompanionVideo = Boolean(item.liveVideoFile);

              const data = await uploadResumableMedia(payloadBlob, {
                fileName: item.file.name,
                mimeType: payloadBlob.type || item.file.type || 'application/octet-stream',
                lastModified: item.file.lastModified,
                thumbBlob: item.thumbBlob && item.thumbBlob.type.startsWith('image/') ? item.thumbBlob : undefined,
                width: item.width || 1200,
                height: item.height || 800,
                expectConversion: willNeedServerConversion(item.file) || Boolean(item.isMotionPhoto),
                signal: controller.signal,
                onProgress: (pct, phase, info) => {
                  if (controller.signal.aborted) return;
                  const scaledPct = hasCompanionVideo ? Math.max(1, Math.round(pct * 0.6)) : pct;
                  updateItem(id, {
                    progress: scaledPct,
                    status: phase === 'converting' ? 'converting' : 'uploading',
                    stageLabel: info?.label,
                  });
                },
              });

              let liveVideoKey: string | undefined = data.liveVideoKey || undefined;
              if (item.liveVideoFile) {
                const liveRes = await uploadResumableMedia(item.liveVideoFile, {
                  fileName: item.liveVideoFile.name,
                  mimeType: item.liveVideoFile.type || 'video/quicktime',
                  lastModified: item.liveVideoFile.lastModified,
                  width: item.width || 1200,
                  height: item.height || 800,
                  expectConversion: willNeedServerConversion(item.liveVideoFile),
                  signal: controller.signal,
                  onProgress: (pct, phase, info) => {
                    if (controller.signal.aborted) return;
                    const scaledPct = Math.min(99, Math.max(60, Math.round(60 + pct * 0.39)));
                    updateItem(id, {
                      progress: scaledPct,
                      status: phase === 'converting' ? 'converting' : 'uploading',
                      stageLabel:
                        info?.label ||
                        (phase === 'converting' ? 'Converting Live Photo motion…' : 'Uploading Live Photo motion…'),
                    });
                  },
                });
                liveVideoKey = liveRes.storageKey;
              }

              const uploadedMeta: UploadedFileMeta = {
                storageKey: data.storageKey,
                thumbKey: data.thumbKey || data.storageKey,
                ...(liveVideoKey ? { liveVideoKey } : {}),
                fileType: inferMediaFileType(data.mimeType || item.file.type || 'image/jpeg', data.fileType),
                fileSize: data.fileSize || payloadBlob.size,
                mimeType: data.mimeType || item.file.type || 'image/jpeg',
                width: data.width || item.width || 1200,
                height: data.height || item.height || 800,
              };

              saveCompletedMeta(getAlbumItemFingerprint(item), uploadedMeta);

              updateItem(id, {
                uploadedMeta,
                isMotionPhoto: item.isMotionPhoto || Boolean(data.liveVideoKey),
                status: 'done',
                progress: 100,
                stageLabel: undefined,
                error: undefined,
              });
            } catch (err) {
              if (isUploadAbortError(err) || controller.signal.aborted) {
                updateItem(id, {
                  status: 'canceled',
                  progress: 0,
                  stageLabel: undefined,
                  error: 'Canceled',
                });
              } else {
                console.error('Add photos upload error for', item.file.name, err);
                updateItem(id, {
                  status: 'error',
                  stageLabel: undefined,
                  error: errMessage(err) || 'Upload failed',
                });
              }
            } finally {
              controllersRef.current.delete(id);
            }
          }
        };

        const workers = Array.from(
          { length: Math.min(concurrency, Math.max(1, idsToProcess.length)) },
          () => uploadWorker()
        );
        await Promise.all(workers);
      }

      // 3. Auto-commit only when not canceled and every queued file succeeded
      if (shouldAutoPublishAfterBatch(queueRef.current, batchCanceledRef.current)) {
        await commitCompletedToTarget(queueRef.current);
      }
    } catch (err) {
      console.error('Add photos error:', err);
      setErrorMessage(errMessage(err) || 'Failed to upload and add photos');
    } finally {
      abortAllControllers();
      setIsProcessing(false);
    }
  };

  const handleLinkExistingPhotos = async () => {
    if (selectedPostIds.length === 0 || isProcessing || target.type !== 'collection') return;
    setIsProcessing(true);
    setErrorMessage(null);

    try {
      const res = await apiFetch(`/api/albums/${target.collectionId}/items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ postIds: selectedPostIds }),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || 'Failed to link photos');
      }

      onSuccess();
      onClose();
    } catch (err) {
      setErrorMessage(errMessage(err) || 'Failed to link photos to album');
    } finally {
      setIsProcessing(false);
    }
  };

  const toggleSelectPost = (postId: string) => {
    setSelectedPostIds((prev) =>
      prev.includes(postId) ? prev.filter((id) => id !== postId) : [...prev, postId]
    );
  };

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isProcessing) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, isProcessing, onClose]);

  if (!isOpen) return null;

  const targetTitle =
    target.type === 'post'
      ? target.albumTitle || 'Pre-uploaded Album'
      : target.collectionTitle || 'Curated Album';

  return (
    <div
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onClick={(e) => {
        if (e.target === e.currentTarget && !isProcessing) {
          onClose();
        }
      }}
      className="scrim z-50"
    >
      <div className="relative w-full max-w-xl bg-[var(--bg-card)] border border-[var(--border-color)] rounded-[26px] shadow-[0_24px_60px_-28px_rgba(0,0,0,0.85)] flex flex-col max-h-[90vh] overflow-hidden text-[var(--text-primary)]">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-[var(--border-color)]">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-500">
              <Images className="w-4 h-4" />
            </div>
            <div>
              <h3 className="font-display font-bold text-sm sm:text-base text-[var(--text-primary)]">
                Add Photos to Event
              </h3>
              <p className="text-[11px] text-[var(--text-muted)] line-clamp-1">
                Adding to: <span className="font-semibold text-[var(--accent-coral)]">{targetTitle}</span>
              </p>
            </div>
          </div>

          <button
            onClick={onClose}
            disabled={isProcessing}
            className="w-8 h-8 rounded-full flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface)] transition"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Collection Tab Switcher (if target is collection) */}
        {target.type === 'collection' && (
          <div className="flex items-center border-b border-[var(--border-color)] bg-[var(--bg-surface)] px-5 pt-2">
            <button
              onClick={() => setActiveTab('upload')}
              className={`pb-2.5 px-3 text-xs font-semibold border-b-2 transition flex items-center gap-1.5 ${
                activeTab === 'upload'
                  ? 'border-amber-500 text-amber-500'
                  : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Upload New Photos</span>
            </button>
            <button
              onClick={() => setActiveTab('library')}
              className={`pb-2.5 px-3 text-xs font-semibold border-b-2 transition flex items-center gap-1.5 ${
                activeTab === 'library'
                  ? 'border-amber-500 text-amber-500'
                  : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              <Images className="w-3.5 h-3.5" />
              <span>Select from Library ({selectedPostIds.length})</span>
            </button>
          </div>
        )}

        {/* Content Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {errorMessage && (
            <div className="flex items-center gap-2 p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-500 text-xs">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{errorMessage}</span>
            </div>
          )}

          {activeTab === 'upload' ? (
            <div className="space-y-4">
              <input
                type="file"
                ref={fileInputRef}
                multiple
                accept={ALL_MEDIA_ACCEPT}
                className="hidden"
                onChange={handleFilesSelected}
              />

              {/* Dropzone */}
              <div
                onClick={() => fileInputRef.current?.click()}
                onDragEnter={handleDragEnter}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
                className={`border-2 border-dashed rounded-2xl p-6 sm:p-8 text-center cursor-pointer transition-all duration-200 flex flex-col items-center justify-center space-y-2 group ${
                  isDragOver
                    ? 'border-amber-400 bg-amber-500/15 ring-4 ring-amber-400/25 scale-[1.01]'
                    : 'border-[var(--border-color)] hover:border-amber-400/70 bg-[var(--bg-surface)]/60 hover:bg-[var(--bg-surface)]'
                }`}
              >
                <div
                  className={`w-12 h-12 rounded-2xl flex items-center justify-center transition-all ${
                    isDragOver
                      ? 'bg-amber-500 text-neutral-950 scale-110 shadow-lg shadow-amber-500/30'
                      : 'bg-[var(--bg-surface-elevated)] text-[var(--accent-coral)] group-hover:scale-105'
                  }`}
                >
                  <Upload className={`w-6 h-6 ${isDragOver ? 'animate-bounce' : ''}`} />
                </div>
                <div>
                  <p className="text-xs sm:text-sm font-bold text-[var(--text-primary)]">
                    {isDragOver ? 'Drop files to add!' : 'Drag & drop photos or videos here, or click to browse'}
                  </p>
                  <p className="text-[11px] text-[var(--text-muted)] mt-0.5">
                    {storageCaps
                      ? `All photo, RAW, video & audio formats • Up to ${storageCaps.maxFileSizeLabel} per file`
                      : 'All photo, RAW, video & audio formats • Auto-converts HEIC & HEVC'}
                  </p>
                </div>
              </div>

              {/* Queue List */}
              {queue.length > 0 && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-[var(--text-secondary)] flex items-center gap-1.5">
                      New Media to Add ({queue.length})
                      <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-amber-500/15 text-amber-500 border border-amber-500/20 font-medium">
                        <Sparkles className="w-2.5 h-2.5 inline mr-0.5" /> 4K Ultra-HD
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      disabled={isProcessing}
                      className="text-amber-500 hover:underline font-semibold"
                    >
                      + Add More
                    </button>
                  </div>

                  <div className="grid grid-cols-3 sm:grid-cols-5 gap-2 max-h-48 overflow-y-auto p-1">
                    {queue.map((item, idx) => {
                      const extLabel = extOf(item.file.name).toUpperCase() || 'MEDIA';
                      const itemActive = isActiveUploadStatus(item.status);
                      return (
                      <div
                        key={item.id}
                        data-testid="album-upload-item"
                        data-status={item.status}
                        className="relative aspect-square rounded-xl overflow-hidden bg-neutral-900 border border-[var(--border-color)] group shadow-xs"
                      >
                        {item.file.type.startsWith('audio/') ? (
                          <div className="w-full h-full flex flex-col items-center justify-center bg-neutral-900 text-amber-400 p-1.5 text-center gap-1">
                            <Music className="w-5 h-5" />
                            <span className="text-[8.5px] font-mono text-white/80 line-clamp-1">{item.file.name}</span>
                          </div>
                        ) : item.file.type === 'application/pdf' || /\.pdf$/i.test(item.file.name) ? (
                          <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-br from-rose-950/80 to-neutral-950 text-rose-300 p-1.5 text-center gap-1">
                            <FileText className="w-5 h-5" />
                            <span className="text-[9px] font-mono font-bold text-white">PDF</span>
                          </div>
                        ) : item.file.type === 'text/html' || /\.(html|htm)$/i.test(item.file.name) ? (
                          <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-br from-sky-950/80 to-neutral-950 text-sky-300 p-1.5 text-center gap-1">
                            <FileCode2 className="w-5 h-5" />
                            <span className="text-[9px] font-mono font-bold text-white">HTML</span>
                          </div>
                        ) : item.hasImagePreview && item.previewUrl ? (
                          <img
                            src={item.previewUrl}
                            alt={item.file.name}
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <div className="w-full h-full flex flex-col items-center justify-center bg-neutral-900 text-amber-300 p-1 text-center gap-0.5">
                            {item.previewPending ? (
                              <RefreshCw className="w-4 h-4 animate-spin text-amber-400" />
                            ) : item.file.type.startsWith('video/') ? (
                              <Play className="w-4 h-4 text-amber-400" />
                            ) : (
                              <Sparkles className="w-4 h-4 text-amber-400" />
                            )}
                            <span className="text-[9px] font-mono text-white">{extLabel}</span>
                          </div>
                        )}
                        {(item.liveVideoFile || item.isMotionPhoto) && (
                          <span
                            data-testid="album-upload-live-badge"
                            className="absolute top-1 left-1 px-1.5 py-0.5 rounded-md bg-black/80 border border-amber-400/50 text-amber-300 text-[8.5px] font-bold uppercase tracking-wider flex items-center gap-1 z-10"
                          >
                            <span className="inline-block w-2 h-2 rounded-full border border-amber-300" />
                            <span>LIVE</span>
                          </span>
                        )}
                        <span className="absolute bottom-1 left-1 px-1.5 py-0.5 rounded bg-black/70 text-[9px] font-mono text-white flex items-center gap-0.5 z-10">
                          {item.file.type.startsWith('video/') && <Play className="w-2.5 h-2.5 fill-current text-amber-400" />}
                          <span>+{idx + 1}</span>
                        </span>

                        {/* Per-item status overlays */}
                        {item.status === 'resizing' && (
                          <div className="absolute inset-0 bg-black/65 flex items-center justify-center text-white text-[9.5px] z-10">
                            <span className="animate-pulse">Preparing…</span>
                          </div>
                        )}
                        {item.status === 'converting' && (
                          <div className="absolute inset-0 bg-black/80 flex flex-col items-center justify-center text-white gap-0.5 px-1.5 text-center z-10">
                            <RefreshCw className="w-3.5 h-3.5 animate-spin text-amber-400" />
                            <span className="text-[8.5px] font-semibold text-amber-300">Converting…</span>
                            <span className="text-[9.5px] font-mono font-bold text-amber-200">
                              {Math.max(1, Math.min(99, item.progress))}%
                            </span>
                          </div>
                        )}
                        {item.status === 'uploading' && (
                          <div className="absolute inset-0 bg-black/75 flex flex-col items-center justify-center text-white gap-0.5 px-1.5 text-center z-10">
                            <RefreshCw className="w-3.5 h-3.5 animate-spin text-sky-400" />
                            <span className="text-[9.5px] font-mono font-bold text-sky-300">
                              {Math.max(1, Math.min(99, item.progress))}%
                            </span>
                          </div>
                        )}
                        {item.status === 'done' && (
                          <div className="absolute inset-0 bg-black/45 flex flex-col items-center justify-center gap-0.5 text-emerald-400 z-10">
                            <CheckCircle2 className="w-5 h-5 drop-shadow" />
                            <span className="text-[8.5px] font-bold uppercase tracking-wider text-emerald-200">Saved</span>
                          </div>
                        )}
                        {item.status === 'error' && (
                          <div
                            className="absolute inset-0 bg-black/80 flex flex-col items-center justify-center text-rose-300 p-1 text-center gap-1 z-10"
                            title={item.error || 'Upload failed'}
                          >
                            <AlertCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                            <span className="text-[8.5px] line-clamp-1 text-rose-200">{item.error || 'Failed'}</span>
                            {!isProcessing && (
                              <button
                                type="button"
                                onClick={() => handleUploadNewPhotos({ onlyIds: [item.id] })}
                                aria-label={`Retry ${item.file.name}`}
                                className="px-1.5 py-0.5 rounded bg-rose-500 hover:bg-rose-400 text-white text-[9px] font-bold flex items-center gap-0.5 transition cursor-pointer"
                              >
                                <RotateCw className="w-2.5 h-2.5" />
                                <span>Retry</span>
                              </button>
                            )}
                          </div>
                        )}
                        {item.status === 'canceled' && (
                          <div className="absolute inset-0 bg-black/80 flex flex-col items-center justify-center text-amber-300 p-1 text-center gap-1 z-10">
                            <span className="text-[8.5px] font-bold uppercase tracking-wider text-amber-200">Canceled</span>
                            {!isProcessing && (
                              <button
                                type="button"
                                onClick={() => handleUploadNewPhotos({ onlyIds: [item.id] })}
                                aria-label={`Retry ${item.file.name}`}
                                className="px-1.5 py-0.5 rounded bg-amber-500 hover:bg-amber-400 text-neutral-950 text-[9px] font-bold flex items-center gap-0.5 transition cursor-pointer"
                              >
                                <RotateCw className="w-2.5 h-2.5" />
                                <span>Retry</span>
                              </button>
                            )}
                          </div>
                        )}

                        {itemActive && (
                          <button
                            type="button"
                            onClick={() => cancelQueueItem(item.id)}
                            aria-label={`Cancel upload for ${item.file.name}`}
                            title="Cancel this upload"
                            className="absolute top-1 right-1 w-6 h-6 sm:w-5 sm:h-5 bg-black/85 hover:bg-rose-500 rounded-full flex items-center justify-center text-white transition shadow-xs z-20 cursor-pointer"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        )}
                        {!isProcessing && (
                          <button
                            type="button"
                            onClick={() => removeQueueItem(item.id)}
                            aria-label={`Remove ${item.file.name}`}
                            className="absolute top-1 right-1 w-6 h-6 sm:w-5 sm:h-5 bg-black/75 hover:bg-rose-500 rounded-full flex items-center justify-center text-white opacity-100 sm:opacity-0 sm:group-hover:opacity-100 focus-within:opacity-100 transition shadow-xs z-20 cursor-pointer"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Recovery banner when items failed/canceled while completed items are preserved */}
              {!isProcessing && (() => {
                const stats = getQueueStats(queue);
                if (stats.retryable === 0 && !(stats.done > 0 && !stats.allDone)) return null;
                const retryIds = queue.filter((q) => q.status === 'error' || q.status === 'canceled').map((q) => q.id);
                const summaryParts: string[] = [];
                if (stats.done > 0) summaryParts.push(`${stats.done} saved`);
                if (stats.failed > 0) summaryParts.push(`${stats.failed} failed`);
                if (stats.canceled > 0) summaryParts.push(`${stats.canceled} canceled`);
                if (stats.pending > 0) summaryParts.push(`${stats.pending} pending`);
                return (
                  <div className="p-3 rounded-xl border bg-amber-500/10 border-amber-500/30 flex flex-col gap-2 text-xs">
                    <div className="flex items-start gap-2 text-[var(--text-primary)]">
                      <AlertCircle className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
                      <div className="min-w-0 flex-1">
                        <p className="font-semibold leading-snug">{summaryParts.join(' · ')}</p>
                        <p className="text-[11px] text-[var(--text-muted)] leading-snug">
                          {stats.done > 0
                            ? 'Completed photos are kept safe and will not be re-uploaded.'
                            : 'Retry unfinished items or remove any you want to skip.'}
                        </p>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {retryIds.length > 0 && (
                        <button
                          type="button"
                          onClick={() => handleUploadNewPhotos({ onlyIds: retryIds })}
                          className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-600 text-neutral-950 font-semibold text-[11px] transition flex items-center gap-1.5 cursor-pointer"
                        >
                          <RotateCw className="w-3 h-3" />
                          <span>
                            {stats.failed > 0
                              ? `Retry Failed (${retryIds.length})`
                              : `Retry Canceled (${retryIds.length})`}
                          </span>
                        </button>
                      )}
                      {stats.done > 0 && (
                        <button
                          type="button"
                          onClick={async () => {
                            setIsProcessing(true);
                            try {
                              await commitCompletedToTarget(queueRef.current);
                            } finally {
                              setIsProcessing(false);
                            }
                          }}
                          className="px-3 py-1.5 rounded-lg bg-[var(--bg-card)] hover:bg-[var(--bg-surface-elevated)] border border-[var(--border-color)] text-[var(--text-primary)] font-semibold text-[11px] transition flex items-center gap-1.5 cursor-pointer"
                        >
                          <CheckCircle2 className="w-3 h-3 text-emerald-500" />
                          <span>Add {stats.done} Ready</span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })()}

              {/* Live Conversion / Upload Progress bar */}
              {isProcessing && (() => {
                const stats = getQueueStats(queue);
                const convertingItem = queue.find((q) => q.status === 'converting');
                const activeItem = convertingItem || queue.find((q) => q.status === 'uploading' || q.status === 'resizing');
                const isConv = Boolean(convertingItem) && !isPublishing;
                const phaseLabel = isPublishing
                  ? 'Adding photos to event…'
                  : convertingItem
                    ? convertingItem.stageLabel || `Converting ${convertingItem.file.name} for web…`
                    : activeItem?.stageLabel || `Uploading ${Math.min(stats.done + 1, queue.length)} of ${queue.length}…`;
                return (
                  <div
                    className={`space-y-2 p-3 rounded-xl border ${
                      isConv
                        ? 'bg-amber-500/10 border-amber-500/35'
                        : 'bg-[var(--bg-surface)] border-[var(--border-color)]'
                    }`}
                  >
                    <div className="flex justify-between items-center gap-2 text-[11px] text-[var(--text-primary)] font-medium">
                      <span className="flex items-center gap-1.5 truncate">
                        <RefreshCw
                          className={`w-3.5 h-3.5 shrink-0 animate-spin ${
                            isConv ? 'text-amber-500' : 'text-[var(--accent-coral)]'
                          }`}
                        />
                        <span className="truncate">{phaseLabel}</span>
                      </span>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="font-mono font-bold">{Math.max(2, stats.overallProgress)}%</span>
                        {!isPublishing && (
                          <button
                            type="button"
                            onClick={cancelAllUploads}
                            aria-label="Stop all uploads"
                            className="px-2 py-0.5 rounded-lg text-[10.5px] font-semibold bg-rose-500/15 hover:bg-rose-500/25 text-rose-500 border border-rose-500/30 transition flex items-center gap-1 cursor-pointer"
                          >
                            <Square className="w-2.5 h-2.5 fill-current" />
                            <span>Stop</span>
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="w-full h-2 rounded-full bg-[var(--bg-surface-elevated)] overflow-hidden">
                      <div
                        className={`h-full transition-all duration-200 ${
                          isConv
                            ? 'bg-gradient-to-r from-amber-400 via-amber-500 to-orange-500'
                            : 'bg-gradient-to-r from-amber-500 to-rose-500'
                        }`}
                        style={{ width: `${Math.max(4, stats.overallProgress)}%` }}
                      />
                    </div>
                    {!isPublishing && (
                      <p className="text-[10.5px] text-[var(--text-muted)] leading-snug">
                        Resumable upload · progress is saved automatically if your screen locks or connection drops.
                      </p>
                    )}
                  </div>
                );
              })()}
            </div>
          ) : (
            /* Library Picker Tab (for Collections) */
            <div className="space-y-3">
              <p className="text-xs text-[var(--text-muted)]">
                Select existing memory posts from your library to include in this collection:
              </p>

              {loadingLibrary ? (
                <div className="py-12 flex flex-col items-center justify-center text-[var(--text-muted)] gap-2">
                  <RefreshCw className="w-5 h-5 animate-spin text-amber-500" />
                  <span className="text-xs">Loading library memories...</span>
                </div>
              ) : libraryPosts.length === 0 ? (
                <div className="py-12 text-center text-xs text-[var(--text-muted)]">
                  No memory posts found in library.
                </div>
              ) : (
                <div className="grid grid-cols-3 sm:grid-cols-4 gap-2 max-h-72 overflow-y-auto p-1">
                  {libraryPosts.map((post) => {
                    const firstFile = post.files?.[0];
                    const isSelected = selectedPostIds.includes(post.id);
                    return (
                      <div
                        key={post.id}
                        onClick={() => toggleSelectPost(post.id)}
                        className={`relative aspect-square rounded-xl overflow-hidden cursor-pointer border-2 transition ${
                          isSelected
                            ? 'border-amber-500 ring-2 ring-amber-500/30'
                            : 'border-[var(--border-subtle)] hover:border-amber-400/60'
                        }`}
                      >
                        <img
                          src={firstFile?.thumbUrl || firstFile?.viewUrl}
                          alt={post.caption || 'Memory'}
                          className="w-full h-full object-cover"
                        />
                        {isSelected && (
                          <div className="absolute inset-0 bg-amber-500/25 flex items-center justify-center">
                            <div className="w-6 h-6 rounded-full bg-amber-500 text-neutral-950 flex items-center justify-center shadow-md">
                              <Check className="w-3.5 h-3.5 stroke-[3]" />
                            </div>
                          </div>
                        )}
                        {post.files?.length > 1 && (
                          <span className="absolute bottom-1 right-1 px-1.5 py-0.5 rounded bg-black/70 text-[9px] font-mono text-white">
                            +{post.files.length}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer Actions */}
        {(() => {
          const stats = getQueueStats(queue);
          const isConv = queue.some((q) => q.status === 'converting') && !isPublishing;
          return (
            <div className="px-5 py-3.5 border-t border-[var(--border-color)] flex items-center justify-between gap-3 bg-[var(--bg-surface)]">
              {activeTab === 'upload' && isProcessing && !isPublishing ? (
                <button
                  type="button"
                  onClick={cancelAllUploads}
                  className="px-4 py-2 rounded-xl text-xs font-semibold text-rose-500 bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/30 transition flex items-center gap-1.5 cursor-pointer"
                >
                  <Square className="w-3 h-3 fill-current" />
                  <span>Stop Upload</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onClose}
                  disabled={isProcessing}
                  className="px-4 py-2 text-xs font-semibold text-[var(--text-muted)] hover:text-[var(--text-primary)] transition disabled:opacity-40 cursor-pointer"
                >
                  Cancel
                </button>
              )}

              {activeTab === 'upload' ? (
                <button
                  type="button"
                  onClick={() => handleUploadNewPhotos()}
                  disabled={isProcessing || queue.length === 0}
                  className="px-5 py-2 rounded-xl bg-gradient-to-r from-amber-500 to-rose-500 hover:opacity-95 text-white font-semibold text-xs transition flex items-center gap-1.5 shadow-md disabled:opacity-40 cursor-pointer"
                >
                  {isProcessing ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      <span>
                        {isPublishing ? 'Adding to Event…' : isConv ? 'Converting…' : 'Uploading to Event…'}
                      </span>
                    </>
                  ) : stats.allDone ? (
                    <>
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>Add {stats.done} Ready</span>
                    </>
                  ) : stats.retryable > 0 ? (
                    <>
                      <RotateCw className="w-3.5 h-3.5" />
                      <span>
                        {stats.pending > 0
                          ? `Upload & Retry (${stats.retryable + stats.pending})`
                          : stats.failed > 0
                            ? `Retry Failed (${stats.retryable})`
                            : `Retry Canceled (${stats.retryable})`}
                      </span>
                    </>
                  ) : (
                    <>
                      <Plus className="w-3.5 h-3.5" />
                      <span>
                        Add {queue.length > 0 ? `${queue.length} Item${queue.length === 1 ? '' : 's'}` : 'to Event'}
                      </span>
                    </>
                  )}
                </button>
              ) : (
            <button
              type="button"
              onClick={handleLinkExistingPhotos}
              disabled={isProcessing || selectedPostIds.length === 0}
              className="px-5 py-2 rounded-xl bg-gradient-to-r from-amber-500 to-rose-500 hover:opacity-95 text-white font-semibold text-xs transition flex items-center gap-1.5 shadow-md disabled:opacity-40"
            >
              {isProcessing ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  <span>Linking...</span>
                </>
              ) : (
                <>
                  <Check className="w-3.5 h-3.5" />
                  <span>Link {selectedPostIds.length} Selected</span>
                </>
              )}
                </button>
              )}
            </div>
          );
        })()}
      </div>
    </div>
  );
};
