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
  CheckCircle2,
  AlertCircle,
  RefreshCw,
  RotateCw,
  Square,
  Calendar,
  Users,
  Sparkles,
  Crop,
  Copy,
  Layers,
  Images,
  Play,
  Music,
  FileText,
  FileCode2,
} from 'lucide-react';
import exifr from 'exifr';
import { Group } from '../types/index.ts';
import { apiFetch } from '../context/AuthContext.tsx';
import { PhotoEditorModal, PhotoEditorResult } from './PhotoEditorModal.tsx';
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
  chooseFileQueueConcurrency,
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
import { resizeImage, extractPhotoDate } from '../utils/imageProcessing.ts';
import { errMessage } from '../lib/errors.ts';

interface UploadModalProps {
  isOpen: boolean;
  onClose: () => void;
  groups: Group[];
  selectedGroupId?: string;
  onUploadSuccess: () => void;
  initialFiles?: File[];
}

interface QueuedFile {
  id: string;
  file: File;
  previewUrl: string;
  status: UploadItemStatus;
  progress: number;
  stageLabel?: string;
  needsConversion?: boolean;
  previewPending?: boolean;
  mainBlob?: Blob;
  thumbBlob?: Blob;
  mainStorageKey?: string;
  thumbStorageKey?: string;
  uploadedMeta?: UploadedFileMeta;
  error?: string;
  width?: number;
  height?: number;
  detectedDate?: string;
  hasImagePreview?: boolean;
  /** Companion short video for paired Apple iOS Live Photos */
  liveVideoFile?: File;
  /** True when the JPEG contains an embedded Android/Samsung Motion Photo video */
  isMotionPhoto?: boolean;
  /** Avoids scanning the JPEG tail a second time inside startUpload */
  motionChecked?: boolean;
}

function getQueueItemFingerprint(item: { file: File; liveVideoFile?: File }): string {
  const base = getFileFingerprint(item.file);
  return item.liveVideoFile ? `${base}__live__${getFileFingerprint(item.liveVideoFile)}` : base;
}

export const UploadModal: React.FC<UploadModalProps> = ({
  isOpen,
  onClose,
  groups,
  selectedGroupId,
  onUploadSuccess,
  initialFiles,
}) => {
  const [queue, setQueue] = useState<QueuedFile[]>([]);
  const [caption, setCaption] = useState('');
  const [takenAt, setTakenAt] = useState<string>(() => new Date().toISOString().slice(0, 10));
  const [metadataSource, setMetadataSource] = useState<string | null>(null);
  const [dateBasis, setDateBasis] = useState<'taken_at' | 'uploaded_at'>('taken_at');
  const [selectedGroupIds, setSelectedGroupIds] = useState<string[]>(() => {
    if (selectedGroupId) return [selectedGroupId];
    return [];
  });
  const [uploadStructure, setUploadStructure] = useState<'grouped' | 'separate'>('grouped');
  const [isProcessing, setIsProcessing] = useState(false);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [editingQueueItemId, setEditingQueueItemId] = useState<string | null>(null);
  const [detectedDuplicates, setDetectedDuplicates] = useState<
    Array<{ fileName: string; existingPostId: string; existingCaption: string; existingTakenAt: string; existingThumbUrl: string }>
  >([]);
  const [isGeneratingCaption, setIsGeneratingCaption] = useState(false);
  const [captionSuggestions, setCaptionSuggestions] = useState<Array<{ tone: string; text: string }>>([]);
  const [captionTags, setCaptionTags] = useState<string[]>([]);
  const [userTypedCaption, setUserTypedCaption] = useState<string | null>(null);
  const [captionTemporalSummary, setCaptionTemporalSummary] = useState<string | null>(null);
  const [storageCaps, setStorageCaps] = useState<StorageCapabilitiesResponse | null>(null);

  // Sync group selection and fetch active storage capabilities on open
  useEffect(() => {
    if (isOpen) {
      if (selectedGroupId) {
        setSelectedGroupIds([selectedGroupId]);
      } else {
        setSelectedGroupIds([]);
      }
      fetchStorageCapabilities().then((caps) => {
        if (caps) setStorageCaps(caps);
      });
    }
  }, [isOpen, selectedGroupId]);

  // Keep mobile screen awake while uploads are active so screen-lock doesn't interrupt transfers
  useEffect(() => {
    if (!isProcessing) return;
    const lock = acquireUploadWakeLock();
    return () => lock.release();
  }, [isProcessing]);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragCounterRef = useRef(0);
  const queueRef = useRef<QueuedFile[]>([]);
  const controllersRef = useRef<Map<string, AbortController>>(new Map());
  const batchCanceledRef = useRef(false);
  const [isPublishing, setIsPublishing] = useState(false);

  const setQueueSynced = (updater: QueuedFile[] | ((prev: QueuedFile[]) => QueuedFile[])) => {
    const next = typeof updater === 'function' ? updater(queueRef.current) : updater;
    queueRef.current = next;
    setQueue(next);
  };

  const abortAllControllers = () => {
    controllersRef.current.forEach((ctrl) => {
      try {
        ctrl.abort();
      } catch {
        // ignore already aborted controller
      }
    });
    controllersRef.current.clear();
  };

  const resetForm = () => {
    batchCanceledRef.current = true;
    abortAllControllers();
    // Revoke object URLs to avoid memory leaks
    queueRef.current.forEach((item) => {
      if (item.previewUrl) {
        try {
          URL.revokeObjectURL(item.previewUrl);
        } catch {
          // revoking a blob URL can only fail if it is already revoked
        }
      }
    });
    setQueueSynced([]);
    setCaption('');
    setTakenAt(new Date().toISOString().slice(0, 10));
    setMetadataSource(null);
    setDateBasis('taken_at');
    setSelectedGroupIds(selectedGroupId ? [selectedGroupId] : []);
    setUploadStructure('grouped');
    setGlobalError(null);
    setIsProcessing(false);
    setIsPublishing(false);
    setIsDragOver(false);
    setEditingQueueItemId(null);
    setDetectedDuplicates([]);
    setIsGeneratingCaption(false);
    setCaptionSuggestions([]);
    setCaptionTags([]);
    setUserTypedCaption(null);
    setCaptionTemporalSummary(null);
    dragCounterRef.current = 0;
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleSkipDuplicates = () => {
    const duplicateFileNames = new Set(detectedDuplicates.map((d) => d.fileName));
    setQueueSynced((prev) => prev.filter((item) => !duplicateFileNames.has(item.file.name)));
    setDetectedDuplicates([]);
  };

  const checkDuplicates = async (files: File[]) => {
    try {
      const payload = await Promise.all(
        files.map(async (f) => {
          let checksum = '';
          try {
            const slice = f.slice(0, 4 * MB);
            const buf = await slice.arrayBuffer();
            const hashBuf = await crypto.subtle.digest('SHA-256', buf);
            checksum = Array.from(new Uint8Array(hashBuf))
              .map((b) => b.toString(16).padStart(2, '0'))
              .join('');
          } catch (err) {
            console.error('Checksum calculation failed', err);
          }
          return { name: f.name, size: f.size, checksum };
        })
      );

      const res = await apiFetch('/api/posts/check-duplicates', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ files: payload }),
      });

      if (res.ok) {
        const data = await res.json();
        if (data.duplicates && data.duplicates.length > 0) {
          setDetectedDuplicates(data.duplicates);
        }
      }
    } catch (e) {
      console.error('Check duplicates error:', e);
    }
  };

  const handleAutoGenerateCaption = async () => {
    const firstImage = queue.find((q) => q.file.type.startsWith('image/'));
    if (!firstImage) return;

    setIsGeneratingCaption(true);
    try {
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const base64 = (reader.result as string) || '';
          const targetGroup = groups.find((g) => selectedGroupIds.includes(g.id));
          const res = await apiFetch('/api/ai/generate-caption', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              imageBase64: base64,
              tone: 'warm',
              context: caption || undefined,
              takenAt: takenAt || undefined,
              groupName: targetGroup?.name || undefined,
            }),
          });

          if (res.ok) {
            const data = await res.json();
            if (data.caption) {
              // If user hasn't typed a caption, keep AI caption as initial default
              if (!caption.trim()) {
                setCaption(data.caption);
              } else {
                // Keep manual caption intact, save for restoring
                setUserTypedCaption(caption);
              }
              setCaptionSuggestions(data.suggestions || []);
              setCaptionTags(data.tags || []);
              if (data.temporalSummary) {
                setCaptionTemporalSummary(data.temporalSummary);
              }
            }
          }
        } catch (err) {
          console.error('Failed to auto-generate caption:', err);
        } finally {
          setIsGeneratingCaption(false);
        }
      };
      reader.onerror = () => setIsGeneratingCaption(false);
      reader.readAsDataURL(firstImage.file);
    } catch (err) {
      console.error('Auto caption error:', err);
      setIsGeneratingCaption(false);
    }
  };

  const handleSaveQueueEditedPhoto = (result: PhotoEditorResult) => {
    if (!editingQueueItemId) return;
    setQueueSynced((prev) =>
      prev.map((item) => {
        if (item.id === editingQueueItemId) {
          return {
            ...item,
            file: new File([result.blob], item.file.name, { type: 'image/jpeg' }),
            previewUrl: result.previewUrl,
            mainBlob: result.blob,
            thumbBlob: result.thumbBlob,
            width: result.width,
            height: result.height,
          };
        }
        return item;
      })
    );
    setEditingQueueItemId(null);
  };

  const processIncomingFiles = async (filesArray: File[]) => {
    // Fix missing MIME types and convert HEIC/HEIF/TIFF to JPEG so every browser can show them
    const mediaFiles = await normalizeMediaFiles(filesArray);
    if (mediaFiles.length === 0) return;

    let validFiles = mediaFiles;
    if (storageCaps && storageCaps.maxFileSizeBytes > 0) {
      const oversized = mediaFiles.filter((f) => f.size > storageCaps.maxFileSizeBytes);
      if (oversized.length > 0) {
        validFiles = mediaFiles.filter((f) => f.size <= storageCaps.maxFileSizeBytes);
        setGlobalError(
          `${oversized.length} file(s) skipped because they exceed the current ${storageCaps.maxFileSizeLabel} upload limit (${oversized[0].name}).`
        );
      }
    }
    if (validFiles.length === 0) return;

    const pairedEntries = pairLivePhotoFiles(validFiles);

    const newFiles: QueuedFile[] = pairedEntries.map(({ file: f, liveVideoFile }) => {
      const serverPreview = needsServerPreview(f);
      const isDoc =
        f.type === 'application/pdf' ||
        f.type === 'text/html' ||
        /\.(pdf|html|htm)$/i.test(f.name);
      const cachedMeta = loadSavedCompletedMeta(getQueueItemFingerprint({ file: f, liveVideoFile }));
      return {
        id: crypto.randomUUID(),
        file: f,
        liveVideoFile,
        previewUrl: serverPreview || f.type.startsWith('video/') || isDoc ? '' : URL.createObjectURL(f),
        status: cachedMeta ? ('done' as const) : ('pending' as const),
        progress: cachedMeta ? 100 : 0,
        mainStorageKey: cachedMeta?.storageKey,
        thumbStorageKey: cachedMeta?.thumbKey,
        uploadedMeta: cachedMeta || undefined,
        width: cachedMeta?.width,
        height: cachedMeta?.height,
        needsConversion: willNeedServerConversion(f) || Boolean(liveVideoFile && willNeedServerConversion(liveVideoFile)),
        previewPending: serverPreview || f.type.startsWith('video/'),
        hasImagePreview: f.type.startsWith('image/') && !serverPreview,
      };
    });

    setQueueSynced((prev) => [...prev, ...newFiles]);

    // Extract real JPEG poster frames for videos, server JPEG previews for HEIC/TIFF/RAW images,
    // and detect embedded Android/Samsung Motion Photo JPEGs
    for (const qItem of newFiles) {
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
                ? {
                    ...item,
                    previewUrl: url || item.previewUrl,
                    hasImagePreview: Boolean(url),
                    previewPending: false,
                  }
                : item
            )
          );
        });
      }

      if (!qItem.liveVideoFile && qItem.file.type.startsWith('image/')) {
        detectMotionPhotoFile(qItem.file).then((isMotion) => {
          setQueueSynced((prev) =>
            prev.map((item) =>
              item.id === qItem.id
                ? { ...item, motionChecked: true, isMotionPhoto: item.isMotionPhoto || isMotion }
                : item
            )
          );
        });
      }
    }

    // Check for duplicate photos in the selected files
    checkDuplicates(pairedEntries.map((e) => e.file));

    // Inspect files for EXIF DateTimeOriginal / Capture Date
    let detected: string | null = null;
    for (const entry of pairedEntries) {
      const d = await extractPhotoDate(entry.file);
      if (d) {
        detected = d;
        break;
      }
    }

    if (detected) {
      setTakenAt(detected);
      setMetadataSource(`Auto-detected date (${detected}) from photo EXIF metadata`);
    }
  };

  // Process initialFiles when opened via app-wide drop or external trigger
  useEffect(() => {
    if (isOpen && initialFiles && initialFiles.length > 0) {
      processIncomingFiles(initialFiles);
    }
  }, [isOpen, initialFiles]);

  // Reset form whenever modal closes
  useEffect(() => {
    if (!isOpen) {
      resetForm();
    }
  }, [isOpen]);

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
      const filesArray = Array.from(e.dataTransfer.files);
      processIncomingFiles(filesArray);
    }
  };

  const handleClose = () => {
    if (isProcessing) return;
    resetForm();
    onClose();
  };

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isProcessing && !editingQueueItemId) {
        handleClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, isProcessing, editingQueueItemId]);

  if (!isOpen) return null;

  const handleFilesSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files) return;
    const filesArray = Array.from(e.target.files);
    if (filesArray.length === 0) return;
    processIncomingFiles(filesArray);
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
      if (targetItem?.previewUrl) {
        try {
          URL.revokeObjectURL(targetItem.previewUrl);
        } catch {
          // ignore already revoked blob URL
        }
      }
      return prev.filter((item) => item.id !== id);
    });
  };

  const splitLivePhotoItem = (id: string) => {
    setQueueSynced((prev) => {
      const idx = prev.findIndex((item) => item.id === id);
      if (idx === -1) return prev;
      const target = prev[idx];
      if (!target.liveVideoFile) return prev;
      const vidFile = target.liveVideoFile;
      const videoItem: QueuedFile = {
        id: crypto.randomUUID(),
        file: vidFile,
        previewUrl: URL.createObjectURL(vidFile),
        status: 'pending',
        progress: 0,
        needsConversion: willNeedServerConversion(vidFile),
        hasImagePreview: false,
      };
      extractVideoThumbnail(vidFile).then((thumb) => {
        if (!thumb) return;
        setQueueSynced((curr) =>
          curr.map((it) =>
            it.id === videoItem.id
              ? { ...it, previewUrl: thumb.previewUrl, thumbBlob: thumb.thumbBlob, width: thumb.width, height: thumb.height, hasImagePreview: true }
              : it
          )
        );
      });
      const updatedPhoto: QueuedFile = {
        ...target,
        liveVideoFile: undefined,
        needsConversion: willNeedServerConversion(target.file),
      };
      const next = [...prev];
      next.splice(idx, 1, updatedPhoto, videoItem);
      return next;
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
    setGlobalError(null);
  };

  const toggleGroupSelection = (groupId: string) => {
    setSelectedGroupIds((prev) =>
      prev.includes(groupId) ? prev.filter((id) => id !== groupId) : [...prev, groupId]
    );
  };

  const publishCompletedFiles = async (itemsSnapshot?: QueuedFile[]) => {
    const sourceQueue = itemsSnapshot ?? queueRef.current;
    const completedFiles = collectCompletedFiles(sourceQueue);
    if (completedFiles.length === 0) {
      setGlobalError('No uploaded photos are ready to publish yet.');
      return false;
    }

    setIsPublishing(true);
    setGlobalError(null);

    try {
      const defaultDate =
        takenAt && !isNaN(new Date(takenAt).getTime())
          ? new Date(takenAt).toISOString()
          : new Date().toISOString();

      if (uploadStructure === 'separate' && completedFiles.length > 1) {
        for (let i = 0; i < completedFiles.length; i++) {
          const { itemIndex, itemId: _itemId, ...fileItem } = completedFiles[i];
          const queueItem = sourceQueue[itemIndex];
          const fileDate =
            queueItem?.detectedDate && !isNaN(new Date(queueItem.detectedDate).getTime())
              ? new Date(queueItem.detectedDate).toISOString()
              : defaultDate;
          const fileCaption = caption ? `${caption} (${i + 1}/${completedFiles.length})` : '';

          const postPayload = {
            caption: fileCaption || null,
            takenAt: fileDate,
            uploadedAt: new Date().toISOString(),
            dateBasis,
            groupIds: selectedGroupIds,
            files: [{ ...fileItem, position: 0 }],
          };

          const postRes = await apiFetch('/api/posts', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(postPayload),
          });

          if (!postRes.ok) {
            const pErr = await postRes.json().catch(() => ({}));
            throw new Error(pErr.error || 'Failed to create post record');
          }
        }
      } else {
        const cleanFiles = completedFiles.map(({ itemIndex: _idx, itemId: _id, ...rest }) => rest);
        const postPayload = {
          caption,
          takenAt: defaultDate,
          uploadedAt: new Date().toISOString(),
          dateBasis,
          groupIds: selectedGroupIds,
          files: cleanFiles,
        };

        const postRes = await apiFetch('/api/posts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(postPayload),
        });

        if (!postRes.ok) {
          const pErr = await postRes.json().catch(() => ({}));
          throw new Error(pErr.error || 'Failed to create post record');
        }
      }

      // Clear completed-upload recovery cache for published files
      sourceQueue.forEach((item) => {
        if (item.status === 'done') {
          clearSavedCompletedMeta(getQueueItemFingerprint(item));
        }
      });

      resetForm();
      onUploadSuccess();
      onClose();
      return true;
    } catch (err) {
      setGlobalError(errMessage(err) || 'Failed to save memory. Your uploaded files are preserved — try publishing again.');
      return false;
    } finally {
      setIsPublishing(false);
    }
  };

  // Upload runner: preserves completed items, supports per-item & full abort, and retries only failed/canceled/pending items
  const startUpload = async (options?: { onlyIds?: string[] }) => {
    if (queueRef.current.length === 0) {
      setGlobalError('Please select at least one photo or file');
      return;
    }
    if (isProcessing) return;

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
          await publishCompletedFiles(queueRef.current);
        } finally {
          setIsProcessing(false);
        }
      }
      return;
    }

    batchCanceledRef.current = false;
    setQueueSynced(nextQueue);
    setIsProcessing(true);
    setGlobalError(null);

    const updateItem = (id: string, patch: Partial<QueuedFile>) => {
      setQueueSynced((prev) => prev.map((it) => (it.id === id ? { ...it, ...patch } : it)));
    };

    try {
      const idsToProcess = nextQueue.filter((it) => targetIds.has(it.id)).map((it) => it.id);

      // Prepare & upload per worker so file #1 starts transferring immediately instead of waiting on all thumbnails/resizes
      if (!batchCanceledRef.current) {
        const queuedForRun = nextQueue.filter((it) => targetIds.has(it.id));
        const concurrency = chooseFileQueueConcurrency(queuedForRun);
        let currentIndex = 0;

        const uploadWorker = async () => {
          while (currentIndex < idsToProcess.length) {
            if (batchCanceledRef.current) break;
            const id = idsToProcess[currentIndex++];
            let item = queueRef.current.find((q) => q.id === id);
            if (!item || item.status === 'done' || item.status === 'canceled') continue;

            // 1. Prepare / resize on demand right before uploading this item
            if (!item.mainBlob) {
              updateItem(id, { status: 'resizing', progress: 0, error: undefined, stageLabel: 'Preparing file…' });
              try {
                if (item.file.type.startsWith('image/')) {
                  // Ensure Motion Photo detection finishes once before deciding whether to resize the JPEG
                  let isMotion = Boolean(item.isMotionPhoto);
                  if (!isMotion && !item.liveVideoFile && !item.motionChecked) {
                    isMotion = await detectMotionPhotoFile(item.file);
                    updateItem(id, { motionChecked: true, ...(isMotion ? { isMotionPhoto: true } : {}) });
                  }
                  const { mainBlob, thumbBlob, width, height } = await resizeImage(item.file, {
                    preserveOriginalMain: isMotion,
                  });
                  if (!batchCanceledRef.current && queueRef.current.find((q) => q.id === id)?.status === 'resizing') {
                    updateItem(id, { mainBlob, thumbBlob, width, height });
                  }
                } else if (item.file.type.startsWith('video/')) {
                  let thumbBlob = item.thumbBlob;
                  let width = item.width;
                  let height = item.height;
                  if (!thumbBlob) {
                    const extracted = await extractVideoThumbnail(item.file);
                    if (extracted) {
                      thumbBlob = extracted.thumbBlob;
                      width = extracted.width;
                      height = extracted.height;
                    }
                  }
                  if (!batchCanceledRef.current && queueRef.current.find((q) => q.id === id)?.status === 'resizing') {
                    updateItem(id, { mainBlob: item.file, thumbBlob, width, height });
                  }
                } else {
                  updateItem(id, { mainBlob: item.file, thumbBlob: undefined });
                }
              } catch {
                if (!batchCanceledRef.current && queueRef.current.find((q) => q.id === id)?.status === 'resizing') {
                  updateItem(id, {
                    mainBlob: item.file,
                    thumbBlob: item.file.type.startsWith('image/') ? item.thumbBlob : undefined,
                  });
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
                expectConversion: Boolean(item.needsConversion || item.isMotionPhoto),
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

              // For paired Apple iOS Live Photos, upload the companion motion video and link its storageKey
              let liveVideoKey: string | undefined = data.liveVideoKey || undefined;
              if (item.liveVideoFile) {
                if (
                  storageCaps &&
                  storageCaps.maxFileSizeBytes > 0 &&
                  item.liveVideoFile.size > storageCaps.maxFileSizeBytes
                ) {
                  throw new Error(`Live Photo motion exceeds ${storageCaps.maxFileSizeLabel} limit`);
                }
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
                thumbKey: data.thumbKey,
                ...(liveVideoKey ? { liveVideoKey } : {}),
                fileType: inferMediaFileType(data.mimeType || item.file.type || 'image/jpeg', data.fileType),
                mimeType: data.mimeType || item.file.type || 'image/jpeg',
                fileSize: data.fileSize || item.file.size,
                width: data.width || item.width || 1200,
                height: data.height || item.height || 800,
              };

              // Persist completed upload meta so a mobile tab reload won't lose finished items
              saveCompletedMeta(getQueueItemFingerprint(item), uploadedMeta);

              updateItem(id, {
                mainStorageKey: data.storageKey,
                thumbStorageKey: data.thumbKey,
                uploadedMeta,
                isMotionPhoto: item.isMotionPhoto || Boolean(data.liveVideoKey),
                status: 'done',
                stageLabel: undefined,
                error: undefined,
                progress: 100,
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
                console.error('File upload error for', item.file.name, err);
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

      // 3. Only auto-publish when NOT canceled and EVERY item in the queue succeeded
      if (shouldAutoPublishAfterBatch(queueRef.current, batchCanceledRef.current)) {
        await publishCompletedFiles(queueRef.current);
      }
    } catch (err) {
      setGlobalError(errMessage(err) || 'Upload failed');
    } finally {
      abortAllControllers();
      setIsProcessing(false);
    }
  };

  return (
    <div
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onClick={(e) => {
        if (e.target === e.currentTarget && !editingQueueItemId) {
          handleClose();
        }
      }}
      className="scrim z-50"
    >
      <div
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className="relative w-full max-w-lg bg-[var(--bg-card)] border border-[var(--border-color)] rounded-[26px] shadow-[0_24px_60px_-28px_rgba(0,0,0,0.85)] overflow-hidden flex flex-col max-h-[90vh]"
      >
        {/* Full modal drag-over overlay when user drops more files onto an existing queue */}
        {isDragOver && queue.length > 0 && (
          <div
            onDragEnter={handleDragEnter}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            className="absolute inset-0 z-50 bg-black/90 backdrop-blur-sm border-2 border-dashed border-amber-400 flex flex-col items-center justify-center p-6 text-center animate-in fade-in zoom-in-95 duration-150"
          >
            <div className="w-16 h-16 rounded-full bg-amber-500/20 border border-amber-400/50 flex items-center justify-center text-amber-400 mb-3 animate-bounce">
              <Upload className="w-8 h-8" />
            </div>
            <h3 className="text-base font-bold text-white mb-1">Drop to add photos</h3>
            <p className="text-xs text-[var(--text-secondary)]">Files will be added to your current memory upload queue</p>
          </div>
        )}

        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-[var(--border-color)]">
          <div className="flex items-center gap-2">
            <h3 className="font-display font-bold text-base text-[var(--text-primary)]">
              Share Memories
            </h3>
            <span className="text-[11px] text-[var(--accent-coral)] font-mono">
              {storageCaps ? `Up to ${storageCaps.maxFileSizeLabel}` : 'Zero Quota'}
            </span>
          </div>
          <button
            onClick={handleClose}
            disabled={isProcessing}
            className="w-8 h-8 rounded-full flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface)] transition"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {globalError && (
            <div className="flex items-center gap-2 p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-500 text-xs">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{globalError}</span>
            </div>
          )}

          {/* Duplicate Detection Warning Banner */}
          {detectedDuplicates.length > 0 && (
            <div className="tone-amber p-3.5 rounded-2xl border text-xs space-y-2 animate-in fade-in duration-150">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-bold text-[var(--tone-amber-fg)]">
                  <Copy className="w-4 h-4 shrink-0" />
                  <span>{detectedDuplicates.length} Duplicate Photo(s) Detected</span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setDetectedDuplicates([])}
                    className="px-2.5 py-1 rounded-xl bg-[var(--bg-card)] border border-[var(--border-color)] text-[var(--text-primary)] font-bold text-[11px] hover:bg-[var(--bg-surface-elevated)] transition cursor-pointer"
                    title="Keep all photos in the upload queue and upload anyway"
                  >
                    Keep Both
                  </button>
                  <button
                    type="button"
                    onClick={handleSkipDuplicates}
                    className="px-2.5 py-1 rounded-xl bg-amber-500 text-neutral-950 font-bold text-[11px] hover:bg-amber-400 transition shadow-xs cursor-pointer"
                  >
                    Skip Duplicates
                  </button>
                </div>
              </div>
              <p className="text-[11px] text-[var(--text-secondary)] leading-relaxed">
                We detected photos in your upload queue that already exist in your memories. You can skip them with one click or keep both copies.
              </p>
            </div>
          )}

          {/* File Picker & Queue */}
          <div>
            <input
              type="file"
              ref={fileInputRef}
              multiple
              accept={ALL_MEDIA_ACCEPT}
              className="hidden"
              onChange={handleFilesSelected}
            />

            {queue.length === 0 ? (
              <div
                onClick={() => fileInputRef.current?.click()}
                onDragEnter={handleDragEnter}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
                className={`border-2 border-dashed rounded-2xl p-8 sm:p-10 text-center cursor-pointer transition-all duration-200 flex flex-col items-center justify-center space-y-3 group ${
                  isDragOver
                    ? 'border-amber-400 bg-amber-500/15 ring-4 ring-amber-400/25 scale-[1.01] shadow-xl shadow-amber-500/10'
                    : 'border-[var(--border-color)] hover:border-amber-400/70 bg-[var(--bg-surface)]/60 hover:bg-[var(--bg-surface)]'
                }`}
              >
                <div
                  className={`w-14 h-14 rounded-2xl flex items-center justify-center transition-all duration-200 ${
                    isDragOver
                      ? 'bg-amber-500 text-neutral-950 scale-110 rotate-2 shadow-lg shadow-amber-500/40'
                      : 'bg-[var(--bg-surface-elevated)] text-[var(--accent-coral)] group-hover:scale-105 group-hover:text-amber-400'
                  }`}
                >
                  <Upload className={`w-7 h-7 ${isDragOver ? 'animate-bounce' : ''}`} />
                </div>
                <div>
                  <p className="text-sm font-bold text-[var(--text-primary)]">
                    {isDragOver ? 'Drop photos or videos right here!' : 'Drag & drop photos here, or browse'}
                  </p>
                  <p className="text-[11px] text-[var(--text-muted)] mt-1">
                    {storageCaps
                      ? `All photo, RAW, video & audio formats supported • Up to ${storageCaps.maxFileSizeLabel} per file`
                      : 'All photo, RAW, video & audio formats supported • Auto-converts HEIC & HEVC'}
                  </p>
                </div>
                <span className="px-3.5 py-1.5 rounded-full bg-[var(--bg-surface-elevated)] border border-[var(--border-color)] text-xs font-semibold text-[var(--text-primary)] group-hover:border-amber-400 transition shadow-xs">
                  Choose from computer
                </span>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="flex items-center justify-between text-xs">
                  <div className="flex items-center gap-1.5">
                    <span className="font-semibold text-[var(--text-secondary)]">
                      Upload Queue ({queue.length} files)
                    </span>
                    <span className="tone-amber text-[10px] px-1.5 py-0.5 rounded-md font-medium flex items-center gap-1 border">
                      <Sparkles className="w-2.5 h-2.5" /> 4K Ultra-HD
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={isProcessing}
                    className="text-[var(--accent-coral)] hover:underline font-semibold"
                  >
                    + Add More
                  </button>
                </div>

                {/* Live conversion / upload progress banner */}
                {isProcessing && (() => {
                  const stats = getQueueStats(queue);
                  const convertingItem = queue.find((q) => q.status === 'converting');
                  const activeItem = convertingItem || queue.find((q) => q.status === 'uploading' || q.status === 'resizing');
                  const totalPct = stats.overallProgress;
                  const bannerLabel = isPublishing
                    ? 'Saving memory to timeline…'
                    : convertingItem
                      ? convertingItem.stageLabel || `Converting ${convertingItem.file.name} for web…`
                      : activeItem?.stageLabel || `Uploading ${Math.min(stats.done + 1, queue.length)} of ${queue.length}…`;
                  const isConv = Boolean(convertingItem) && !isPublishing;
                  return (
                    <div
                      className={`p-3 rounded-xl border space-y-2 transition-colors ${
                        isConv
                          ? 'bg-amber-500/10 border-amber-500/35 text-[var(--text-primary)]'
                          : 'bg-[var(--bg-surface)] border-[var(--border-color)] text-[var(--text-primary)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="flex items-center gap-2 font-semibold truncate">
                          <RefreshCw
                            className={`w-3.5 h-3.5 shrink-0 animate-spin ${isConv ? 'text-amber-500' : 'text-sky-400'}`}
                          />
                          <span className="truncate">{bannerLabel}</span>
                        </span>
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="font-mono text-[11px] font-bold">{Math.max(2, totalPct)}%</span>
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
                              : 'bg-gradient-to-r from-sky-400 to-indigo-500'
                          }`}
                          style={{ width: `${Math.max(5, Math.min(100, totalPct))}%` }}
                        />
                      </div>
                      {!isPublishing && (
                        <p className="text-[10.5px] text-[var(--text-muted)] leading-snug">
                          Background-ready upload · keeps running when switching tabs and resumes automatically if your connection drops.
                        </p>
                      )}
                    </div>
                  );
                })()}

                {/* Recovery banner when items failed or were canceled while completed photos are preserved */}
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
                    <div
                      data-testid="upload-recovery-banner"
                      className="p-3 rounded-xl border bg-amber-500/10 border-amber-500/30 flex flex-col gap-2 text-xs"
                    >
                      <div className="flex items-start gap-2 text-[var(--text-primary)]">
                        <AlertCircle className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
                        <div className="min-w-0 flex-1">
                          <p className="font-semibold leading-snug">{summaryParts.join(' · ')}</p>
                          <p className="text-[11px] text-[var(--text-muted)] leading-snug">
                            {stats.done > 0
                              ? 'Completed photos are safely kept and will not be re-uploaded.'
                              : 'Retry the unfinished files or remove any you want to skip.'}
                          </p>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {retryIds.length > 0 && (
                          <button
                            type="button"
                            onClick={() => startUpload({ onlyIds: retryIds })}
                            className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-600 text-neutral-950 font-semibold text-[11px] transition flex items-center gap-1.5 cursor-pointer shadow-xs"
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
                                await publishCompletedFiles(queueRef.current);
                              } finally {
                                setIsProcessing(false);
                              }
                            }}
                            className="px-3 py-1.5 rounded-lg bg-[var(--bg-card)] hover:bg-[var(--bg-surface-elevated)] border border-[var(--border-color)] text-[var(--text-primary)] font-semibold text-[11px] transition flex items-center gap-1.5 cursor-pointer"
                          >
                            <CheckCircle2 className="w-3 h-3 text-emerald-500" />
                            <span>Publish {stats.done} Ready</span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })()}

                <div className="grid grid-cols-3 sm:grid-cols-4 gap-2">
                  {queue.map((item) => {
                    const extLabel = extOf(item.file.name).toUpperCase() || 'MEDIA';
                    const itemActive = isActiveUploadStatus(item.status);
                    return (
                    <div
                      key={item.id}
                      data-testid="upload-queue-item"
                      data-status={item.status}
                      className="relative aspect-square rounded-xl overflow-hidden bg-neutral-900 border border-[var(--border-color)] group"
                    >
                      {item.file.type.startsWith('audio/') ? (
                        <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-br from-neutral-800 to-neutral-950 text-amber-400 p-2 text-center gap-1">
                          <Music className="w-6 h-6" />
                          <span className="text-[9px] font-mono text-white/80 line-clamp-1">{item.file.name}</span>
                        </div>
                      ) : item.file.type === 'application/pdf' || /\.pdf$/i.test(item.file.name) ? (
                        <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-br from-rose-950/80 to-neutral-950 text-rose-300 p-2 text-center gap-1">
                          <FileText className="w-6 h-6" />
                          <span className="text-[10px] font-mono font-bold text-white">PDF</span>
                          <span className="text-[8.5px] text-white/75 line-clamp-1">{item.file.name}</span>
                        </div>
                      ) : item.file.type === 'text/html' || /\.(html|htm)$/i.test(item.file.name) ? (
                        <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-br from-sky-950/80 to-neutral-950 text-sky-300 p-2 text-center gap-1">
                          <FileCode2 className="w-6 h-6" />
                          <span className="text-[10px] font-mono font-bold text-white">HTML</span>
                          <span className="text-[8.5px] text-white/75 line-clamp-1">{item.file.name}</span>
                        </div>
                      ) : item.hasImagePreview && item.previewUrl ? (
                        <img
                          src={item.previewUrl}
                          alt={item.file.name}
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-br from-neutral-800 to-neutral-950 text-amber-300 p-2 text-center gap-1">
                          {item.previewPending ? (
                            <>
                              <RefreshCw className="w-4 h-4 animate-spin text-amber-400" />
                              <span className="text-[9px] font-mono text-white/80">Previewing {extLabel}…</span>
                            </>
                          ) : item.file.type.startsWith('video/') ? (
                            <>
                              <Play className="w-5 h-5 text-amber-400" />
                              <span className="text-[10px] font-mono font-bold text-white">{extLabel}</span>
                              <span className="text-[8.5px] text-white/70 line-clamp-1">
                                {item.needsConversion ? 'Auto-convert' : item.file.name}
                              </span>
                            </>
                          ) : (
                            <>
                              <Sparkles className="w-4 h-4 text-amber-400" />
                              <span className="text-[10px] font-mono font-bold text-white">{extLabel}</span>
                              <span className="text-[8.5px] text-white/70">Auto-convert</span>
                            </>
                          )}
                        </div>
                      )}

                      {item.file.type.startsWith('video/') && (
                        <div className="absolute bottom-1 left-1 px-1.5 py-0.5 rounded bg-black/75 text-white text-[9px] font-bold uppercase tracking-wider flex items-center gap-0.5 z-10">
                          <Play className="w-2.5 h-2.5 fill-current text-amber-400" />
                          <span>Video</span>
                        </div>
                      )}

                      {(item.liveVideoFile || item.isMotionPhoto) && (
                        <div
                          data-testid="upload-live-badge"
                          className="absolute top-1 left-1 px-1.5 py-0.5 rounded-md bg-black/80 backdrop-blur-sm border border-amber-400/50 text-amber-300 text-[8.5px] font-bold uppercase tracking-wider flex items-center gap-1 z-10 shadow-xs"
                          title={
                            item.liveVideoFile
                              ? `Live Photo paired with ${item.liveVideoFile.name}`
                              : 'Motion Photo detected — motion clip will be extracted automatically'
                          }
                        >
                          <span className="inline-block w-2 h-2 rounded-full border border-amber-300 ring-1 ring-amber-300/60 ring-offset-1 ring-offset-black/80" />
                          <span>LIVE</span>
                        </div>
                      )}

                      {item.liveVideoFile && !isProcessing && item.status !== 'done' && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            splitLivePhotoItem(item.id);
                          }}
                          title="Split into separate photo and video"
                          className="absolute bottom-1 left-1 px-1.5 py-0.5 rounded bg-black/80 hover:bg-neutral-800 border border-white/20 text-white/90 text-[8.5px] font-semibold z-20 cursor-pointer transition"
                        >
                          Split
                        </button>
                      )}

                      {item.needsConversion && item.status === 'pending' && (
                        <div
                          className={`absolute ${
                            item.file.type.startsWith('video/') ? 'top-1 left-1' : 'bottom-1 right-1'
                          } px-1.5 py-0.5 rounded bg-amber-500/95 text-neutral-950 text-[8.5px] font-bold uppercase tracking-wider z-10 shadow-xs`}
                        >
                          {extLabel} → Web
                        </div>
                      )}

                      {/* Duplicate Badge */}
                      {detectedDuplicates.some((d) => d.fileName === item.file.name) && (
                        <div className="absolute bottom-1 left-1 px-1.5 py-0.5 rounded bg-amber-500 text-neutral-950 font-bold text-[9px] uppercase tracking-wider flex items-center gap-0.5 z-10 shadow-xs">
                          <Copy className="w-2.5 h-2.5" />
                          <span>Duplicate</span>
                        </div>
                      )}

                      {/* Status Overlays */}
                      {item.status === 'resizing' && (
                        <div className="absolute inset-0 bg-black/65 flex items-center justify-center text-white text-[10px] z-10">
                          <span className="animate-pulse">Preparing…</span>
                        </div>
                      )}
                      {item.status === 'converting' && (
                        <div className="absolute inset-0 bg-black/80 flex flex-col items-center justify-center text-white gap-1 px-2 text-center z-10">
                          <RefreshCw className="w-4 h-4 animate-spin text-amber-400" />
                          <span className="text-[9.5px] font-semibold text-amber-300 leading-tight">
                            Converting…
                          </span>
                          <span className="text-[10px] font-mono font-bold text-amber-200">
                            {Math.max(1, Math.min(99, item.progress))}%
                          </span>
                          <div className="w-full h-1.5 rounded-full bg-white/15 overflow-hidden">
                            <div
                              className="h-full bg-amber-400 transition-all duration-150"
                              style={{ width: `${Math.max(6, Math.min(100, item.progress))}%` }}
                            />
                          </div>
                        </div>
                      )}
                      {item.status === 'uploading' && (
                        <div className="absolute inset-0 bg-black/75 flex flex-col items-center justify-center text-white gap-1 px-2 z-10">
                          <RefreshCw className="w-4 h-4 animate-spin text-sky-400" />
                          <span className="text-[9px] font-medium text-white/80">Uploading…</span>
                          <span className="text-[10px] font-mono font-bold text-sky-300">
                            {Math.max(1, Math.min(99, item.progress))}%
                          </span>
                          <div className="w-full h-1 rounded-full bg-white/15 overflow-hidden">
                            <div
                              className="h-full bg-sky-400 transition-all duration-150"
                              style={{ width: `${Math.max(4, Math.min(100, item.progress))}%` }}
                            />
                          </div>
                        </div>
                      )}
                      {item.status === 'done' && (
                        <div className="absolute inset-0 bg-black/45 flex flex-col items-center justify-center gap-0.5 text-emerald-400 z-10">
                          <CheckCircle2 className="w-5 h-5 drop-shadow" />
                          <span className="text-[9px] font-bold uppercase tracking-wider text-emerald-200">
                            Saved
                          </span>
                        </div>
                      )}
                      {item.status === 'error' && (
                        <div
                          className="absolute inset-0 bg-black/80 flex flex-col items-center justify-center text-rose-300 p-1.5 text-center gap-1 z-10"
                          title={item.error || 'Upload failed'}
                        >
                          <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
                          <span className="text-[9px] leading-tight line-clamp-2 text-rose-200">
                            {item.error || 'Failed'}
                          </span>
                          {!isProcessing && (
                            <button
                              type="button"
                              onClick={() => startUpload({ onlyIds: [item.id] })}
                              aria-label={`Retry ${item.file.name}`}
                              className="mt-0.5 px-2 py-0.5 rounded-md bg-rose-500 hover:bg-rose-400 text-white text-[9.5px] font-bold flex items-center gap-1 transition cursor-pointer shadow-xs"
                            >
                              <RotateCw className="w-2.5 h-2.5" />
                              <span>Retry</span>
                            </button>
                          )}
                        </div>
                      )}
                      {item.status === 'canceled' && (
                        <div className="absolute inset-0 bg-black/80 flex flex-col items-center justify-center text-amber-300 p-1.5 text-center gap-1 z-10">
                          <span className="text-[9.5px] font-bold uppercase tracking-wider text-amber-200">
                            Canceled
                          </span>
                          {!isProcessing && (
                            <button
                              type="button"
                              onClick={() => startUpload({ onlyIds: [item.id] })}
                              aria-label={`Retry ${item.file.name}`}
                              className="mt-0.5 px-2 py-0.5 rounded-md bg-amber-500 hover:bg-amber-400 text-neutral-950 text-[9.5px] font-bold flex items-center gap-1 transition cursor-pointer shadow-xs"
                            >
                              <RotateCw className="w-2.5 h-2.5" />
                              <span>Retry</span>
                            </button>
                          )}
                        </div>
                      )}

                      {/* Per-item cancel button while actively uploading/converting/resizing */}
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

                      {/* Edit & Remove controls when idle */}
                      {!isProcessing && (
                        <div className="absolute top-1 right-1 flex items-center gap-1 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 focus-within:opacity-100 transition z-20">
                          {item.status !== 'done' && item.file.type.startsWith('image/') && item.hasImagePreview && item.previewUrl && (
                            <button
                              type="button"
                              onClick={() => setEditingQueueItemId(item.id)}
                              aria-label={`Crop and rotate ${item.file.name}`}
                              className="w-6 h-6 sm:w-5 sm:h-5 bg-black/75 hover:bg-amber-500 hover:text-neutral-950 rounded-full flex items-center justify-center text-white transition shadow-xs cursor-pointer"
                              title="Crop & Rotate photo"
                            >
                              <Crop className="w-3 h-3" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => removeQueueItem(item.id)}
                            aria-label={`Remove ${item.file.name}`}
                            className="w-6 h-6 sm:w-5 sm:h-5 bg-black/75 hover:bg-rose-500 rounded-full flex items-center justify-center text-white transition shadow-xs cursor-pointer"
                            title="Remove file"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </div>
                      )}
                    </div>
                    );
                  })}
                </div>

                {/* Upload Structure Choice (Grouped Album vs Individual Posts) */}
                {queue.length > 1 && (
                  <div className="p-3 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-color)] space-y-2 mt-2">
                    <div className="flex items-center justify-between">
                      <label className="block text-xs font-semibold text-[var(--text-secondary)]">
                        Upload Format ({queue.length} photos)
                      </label>
                      <span className="text-[10px] text-[var(--tone-amber-fg)] font-medium">Choose display style</span>
                    </div>
                    <div className="grid grid-cols-1 min-[400px]:grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setUploadStructure('grouped')}
                        className={`p-2.5 rounded-xl border text-left transition flex flex-col gap-0.5 cursor-pointer ${
                          uploadStructure === 'grouped'
                            ? 'bg-amber-500/15 border-amber-500/50 text-[var(--text-primary)] ring-1 ring-amber-500/30'
                            : 'border-[var(--border-color)] bg-[var(--bg-card)] text-[var(--text-secondary)] hover:border-[var(--accent-amber)]/40'
                        }`}
                      >
                        <span className="text-xs font-bold flex items-center gap-1.5 text-[var(--text-primary)]">
                          <Layers className="w-3.5 h-3.5 text-[var(--accent-amber)]" />
                          <span>Grouped Event Story</span>
                        </span>
                        <span className="text-[10px] text-[var(--text-muted)] leading-tight">
                          1 memory with collage & photo grid
                        </span>
                      </button>

                      <button
                        type="button"
                        onClick={() => setUploadStructure('separate')}
                        className={`p-2.5 rounded-xl border text-left transition flex flex-col gap-0.5 cursor-pointer ${
                          uploadStructure === 'separate'
                            ? 'bg-amber-500/15 border-amber-500/50 text-[var(--text-primary)] ring-1 ring-amber-500/30'
                            : 'border-[var(--border-color)] bg-[var(--bg-card)] text-[var(--text-secondary)] hover:border-[var(--accent-amber)]/40'
                        }`}
                      >
                        <span className="text-xs font-bold flex items-center gap-1.5 text-[var(--text-primary)]">
                          <Images className="w-3.5 h-3.5 text-[var(--accent-amber)]" />
                          <span>Separate Posts</span>
                        </span>
                        <span className="text-[10px] text-[var(--text-muted)] leading-tight">
                          {queue.length} separate posts with individual dates
                        </span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Caption */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="block text-xs font-semibold text-[var(--text-secondary)]">
                Caption
              </label>
              {queue.length > 0 && queue.some((q) => q.file.type.startsWith('image/')) && (
                <button
                  type="button"
                  onClick={handleAutoGenerateCaption}
                  disabled={isGeneratingCaption || isProcessing}
                  className="tone-amber px-2.5 py-1 rounded-lg border hover:opacity-90 transition flex items-center gap-1.5 text-[11px] font-semibold shadow-xs disabled:opacity-50 cursor-pointer"
                  title="Auto-generate caption using Gemini AI"
                >
                  <Sparkles className={`w-3.5 h-3.5 ${isGeneratingCaption ? 'animate-spin' : ''}`} />
                  <span>{isGeneratingCaption ? 'Analyzing photo...' : 'Auto-Generate Caption'}</span>
                </button>
              )}
            </div>

            <textarea
              rows={2}
              value={caption}
              onChange={(e) => setCaption(e.target.value)}
              placeholder="What made this moment special? Type @friend to mention, or click Auto-Generate..."
              className="w-full px-3 py-2 text-xs rounded-xl bg-[var(--bg-surface)] border border-[var(--border-color)] text-[var(--text-primary)] placeholder-[var(--text-muted)] focus:outline-hidden focus:ring-2 focus:ring-[var(--ring-focus)] transition"
            />

            {/* Gemini Caption Suggestions Chips */}
            {captionSuggestions.length > 0 && (
              <div className="mt-2 space-y-1.5 p-2.5 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-color)] animate-in fade-in duration-150">
                <div className="flex items-center justify-between flex-wrap gap-1">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[10px] text-[var(--tone-amber-fg)] font-bold uppercase tracking-wider block">
                      Time-Aware Suggestions
                    </span>
                    {captionTemporalSummary && (
                      <span className="tone-amber text-[10px] px-2 py-0.5 rounded-full border font-medium">
                        {captionTemporalSummary}
                      </span>
                    )}
                  </div>
                  {userTypedCaption && caption !== userTypedCaption && (
                    <button
                      type="button"
                      onClick={() => setCaption(userTypedCaption)}
                      className="text-[10px] text-[var(--tone-amber-fg)] hover:underline font-semibold flex items-center gap-1 transition cursor-pointer"
                    >
                      ↩️ Restore my text
                    </button>
                  )}
                </div>
                <div className="flex flex-col gap-1">
                  {captionSuggestions.map((s, idx) => (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => setCaption(s.text)}
                      className="px-2.5 py-1.5 rounded-lg bg-[var(--bg-card)] hover:bg-[var(--tone-amber-bg)] border border-[var(--border-subtle)] hover:border-[var(--tone-amber-border)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition text-left flex items-start gap-2 group cursor-pointer"
                    >
                      <span className="tone-amber text-[9px] uppercase px-1.5 py-0.5 rounded border font-bold shrink-0">
                        {s.tone}
                      </span>
                      <span className="line-clamp-1 group-hover:text-[var(--text-primary)]">{s.text}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Date Selector & Basis */}
          <div className="space-y-1.5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-semibold text-[var(--text-secondary)] mb-1 flex items-center gap-1">
                  <Calendar className="w-3.5 h-3.5" /> Date Taken
                </label>
                <input
                  type="date"
                  value={takenAt}
                  onChange={(e) => {
                    setTakenAt(e.target.value);
                    setMetadataSource(null);
                  }}
                  className="w-full px-2.5 py-1.5 text-xs rounded-xl bg-[var(--bg-surface)] border border-[var(--border-color)] text-[var(--text-primary)] focus:outline-hidden"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-[var(--text-secondary)] mb-1">
                  Feed Sort Basis
                </label>
                <select
                  value={dateBasis}
                  onChange={(e) => setDateBasis(e.target.value as any)}
                  className="w-full px-2.5 py-1.5 text-xs rounded-xl bg-[var(--bg-surface)] border border-[var(--border-color)] text-[var(--text-primary)] focus:outline-hidden"
                >
                  <option value="taken_at">By Date Taken (Chronological)</option>
                  <option value="uploaded_at">By Date Uploaded (Recent First)</option>
                </select>
              </div>
            </div>

            {/* Detected metadata indicator */}
            {metadataSource && (
              <div className="tone-amber flex items-center gap-1.5 text-[11px] px-2.5 py-1 rounded-lg border animate-in fade-in">
                <Sparkles className="w-3 h-3 shrink-0" />
                <span>{metadataSource}</span>
              </div>
            )}
          </div>

          {/* Circle Placements */}
          <div>
            <div className="flex items-center justify-between gap-2 mb-1">
              <label className="text-xs font-semibold text-[var(--text-secondary)] flex items-center gap-1">
                <Users className="w-3.5 h-3.5 text-[var(--accent-amber)]" /> Share to Circles
              </label>
              <span className={`text-[10px] font-medium px-2 py-0.5 rounded-full border ${
                selectedGroupIds.length === 0
                  ? 'bg-[var(--bg-surface)] text-[var(--text-muted)] border-[var(--border-color)]'
                  : 'tone-amber'
              }`}>
                {selectedGroupIds.length === 0 ? 'Personal (Only You & Admins)' : `Sharing to ${selectedGroupIds.length} circle(s)`}
              </span>
            </div>
            <p className="text-[11px] text-[var(--text-muted)] mb-2">
              Select which friend circles can see this memory. Leave unselected to keep as a private memory only you can see.
            </p>
            <div className="flex items-center gap-2 mb-2">
              <button
                type="button"
                onClick={() => {
                  const ev = groups.find((g) => g.isEveryone);
                  if (ev) {
                    setSelectedGroupIds((prev) =>
                      prev.includes(ev.id) ? prev.filter((id) => id !== ev.id) : [...prev, ev.id]
                    );
                  }
                }}
                className="text-[11px] px-2.5 py-1 rounded-lg bg-[var(--bg-surface)] hover:bg-[var(--bg-surface-elevated)] border border-[var(--border-color)] text-[var(--text-secondary)] font-medium transition"
              >
                {selectedGroupIds.some((id) => groups.find((g) => g.id === id)?.isEveryone)
                  ? 'Remove "Everyone"'
                  : '+ "Everyone" Circle'}
              </button>
              <button
                type="button"
                onClick={() => setSelectedGroupIds([])}
                className="text-[11px] px-2.5 py-1 rounded-lg bg-[var(--bg-surface)] hover:bg-[var(--bg-surface-elevated)] border border-[var(--border-color)] text-[var(--text-muted)] hover:text-[var(--tone-amber-fg)] font-medium transition"
              >
                Keep Private (Only Me)
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5 max-h-32 overflow-y-auto p-1">
              {groups.map((g) => {
                const selected = selectedGroupIds.includes(g.id);
                return (
                  <button
                    key={g.id}
                    type="button"
                    onClick={() => toggleGroupSelection(g.id)}
                    className={`px-3 py-1.5 rounded-xl text-xs font-medium transition flex items-center gap-1.5 ${
                      selected
                        ? 'bg-[var(--accent-coral)] text-white shadow-xs font-semibold'
                        : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-elevated)] border border-[var(--border-color)]'
                    }`}
                  >
                    <span>{g.name}</span>
                    {g.isEveryone && (
                      <span
                        className={`text-[9px] px-1 rounded font-mono ${
                          selected
                            ? 'bg-white/20 text-white'
                            : 'bg-[var(--tone-amber-bg)] text-[var(--tone-amber-fg)] border border-[var(--tone-amber-border)]'
                        }`}
                      >
                        ALL
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Footer */}
        {(() => {
          const stats = getQueueStats(queue);
          const primaryLabel = isProcessing
            ? isPublishing
              ? 'Publishing…'
              : queue.some((q) => q.status === 'converting')
                ? 'Converting…'
                : 'Uploading…'
            : stats.allDone
              ? `Publish ${stats.done} Ready`
              : stats.retryable > 0 && stats.pending === 0
                ? stats.failed > 0
                  ? `Retry Failed (${stats.retryable})`
                  : `Retry Canceled (${stats.retryable})`
                : stats.retryable > 0 && stats.pending > 0
                  ? `Upload & Retry (${stats.retryable + stats.pending})`
                  : 'Share Memory';
          return (
            <div className="px-5 py-3.5 border-t border-[var(--border-color)] flex items-center justify-between gap-3 bg-[var(--bg-card)]">
              {isProcessing && !isPublishing ? (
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
                  onClick={handleClose}
                  disabled={isProcessing}
                  className="px-4 py-2 text-xs font-semibold text-[var(--text-muted)] hover:text-[var(--text-primary)] transition disabled:opacity-40 cursor-pointer"
                >
                  Cancel
                </button>
              )}

              <button
                type="button"
                onClick={() => startUpload()}
                disabled={isProcessing || queue.length === 0}
                className="px-6 py-2 rounded-xl bg-gradient-to-r from-amber-500 to-rose-500 hover:opacity-95 text-white font-semibold text-xs transition flex items-center gap-2 playful-btn shadow-md disabled:opacity-40 cursor-pointer"
              >
                {isProcessing ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>{primaryLabel}</span>
                  </>
                ) : stats.retryable > 0 ? (
                  <>
                    <RotateCw className="w-3.5 h-3.5" />
                    <span>{primaryLabel}</span>
                  </>
                ) : (
                  <span>{primaryLabel}</span>
                )}
              </button>
            </div>
          );
        })()}
      </div>

      {/* Photo Editor for Queued Photo */}
      {editingQueueItemId && (
        <PhotoEditorModal
          isOpen={Boolean(editingQueueItemId)}
          onClose={() => setEditingQueueItemId(null)}
          imageUrl={queue.find((q) => q.id === editingQueueItemId)?.previewUrl || ''}
          imageAlt="Queued Photo"
          onSave={handleSaveQueueEditedPhoto}
          title="Crop & Rotate Photo"
        />
      )}
    </div>
  );
};
