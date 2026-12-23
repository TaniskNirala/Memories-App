import React from 'react';
import { FeedItem, SinglePostFeedItem } from '../../types/index.ts';
import { Sparkles, Images, Play, Maximize2, Grid, Music, FileText, FileCode2 } from 'lucide-react';
import { isVideoMedia, isAudioMedia, getVideoPosterUrl } from '../../utils/videoThumbnail.ts';
import { isPdfMedia, isHtmlMedia, getMediaDisplayName } from '../../utils/mediaTypes.ts';
import { isLivePhotoMedia } from '../../utils/livePhoto.ts';
import { withCompatParam, triggerVideoCompatFallback } from '../../utils/mediaCompat.ts';
import { TgDeletedBadge } from '../TgDeletedBadge.tsx';
import { LivePhotoBadge, LivePhotoPlayer } from '../LivePhotoPlayer.tsx';

export interface PostCollageProps {
  item: SinglePostFeedItem;
  onOpenViewer: (item: FeedItem, initialIndex?: number, initialMode?: 'grid' | 'expanded') => void;
  priority?: boolean;
}

export const PostCollage: React.FC<PostCollageProps> = React.memo(({ item, onOpenViewer, priority = false }) => {
  const files = item.files || [];
  const count = files.length;
  const imgLoading = priority ? 'eager' : 'lazy';

  if (count === 0) {
    return (
      <div className="w-full aspect-16/9 sm:aspect-2/1 rounded-xl bg-neutral-900 border border-[var(--border-color)] flex items-center justify-center mb-3">
        <Sparkles className="w-8 h-8 text-amber-300 opacity-60" />
      </div>
    );
  }

  const handleImageError = (
    e: React.SyntheticEvent<HTMLImageElement>,
    thumbKey?: string | null,
    fullStorageKey?: string | null
  ) => {
    const target = e.currentTarget;
    const stage = target.dataset.fallbackStage || '0';
    const currentSrc = target.currentSrc || target.src;

    // Stage 0: retry current URL with ?compat=1 so server converts raw HEIC/TIFF/RAW bytes on the fly
    if (stage === '0' && currentSrc && !currentSrc.startsWith('data:')) {
      const compatUrl = withCompatParam(currentSrc);
      if (compatUrl && compatUrl !== currentSrc) {
        target.dataset.fallbackStage = '1';
        target.src = compatUrl;
        return;
      }
    }

    // Stage 1: fall back from thumbnail to full storageKey (or vice versa) with ?compat=1
    if ((stage === '0' || stage === '1') && fullStorageKey && fullStorageKey !== thumbKey) {
      target.dataset.fallbackStage = '2';
      target.src = withCompatParam(`/api/storage/view?key=${encodeURIComponent(fullStorageKey)}`);
      return;
    }

    // Stage 2: for local disk keys only (never tg:/tgmsg:/tgparts: keys), try /uploads with ?compat=1
    const fallbackKey = fullStorageKey || thumbKey;
    if ((stage === '0' || stage === '1' || stage === '2') && fallbackKey && !fallbackKey.startsWith('tg:') && !fallbackKey.startsWith('tgmsg:') && !fallbackKey.startsWith('tgparts:')) {
      target.dataset.fallbackStage = '3';
      const clean = fallbackKey.replace(/^[/\\]+/, '').replace(/^uploads[/\\]+/, '');
      target.src = withCompatParam(`/uploads/${clean}`);
      return;
    }

    // Stage 3: clean placeholder
    if (stage !== '4') {
      target.dataset.fallbackStage = '4';
      target.src =
        'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600" viewBox="0 0 800 600"><rect width="100%" height="100%" fill="%23181829"/><circle cx="400" cy="270" r="45" fill="%23f59e0b" opacity="0.2"/><path d="M370 295 L400 245 L430 295 Z" fill="%23f59e0b" opacity="0.8"/><circle cx="430" cy="245" r="9" fill="%23f43f5e" opacity="0.8"/></svg>';
    }
  };

  const renderMediaTile = (
    f: SinglePostFeedItem['files'][number],
    alt: string,
    imgClassName: string
  ) => {
    if (isAudioMedia(f)) {
      return (
        <>
          <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-br from-neutral-800 to-neutral-950 text-amber-400 p-3 text-center gap-1.5">
            <Music className="w-7 h-7" />
            <span className="text-[10px] font-semibold text-white/85 uppercase tracking-wider">Audio Clip</span>
          </div>
          {f.tgDeleted && <TgDeletedBadge compact />}
        </>
      );
    }

    if (isPdfMedia(f)) {
      return (
        <>
          <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-br from-rose-950/80 via-neutral-900 to-neutral-950 text-rose-300 p-3 text-center gap-1.5">
            <FileText className="w-7 h-7" />
            <span className="text-[10px] font-bold text-white/90 uppercase tracking-wider">PDF Document</span>
            <span className="text-[9.5px] text-white/60 line-clamp-1 max-w-[90%]">
              {getMediaDisplayName(f, 'document.pdf')}
            </span>
          </div>
          {f.tgDeleted && <TgDeletedBadge compact />}
        </>
      );
    }

    if (isHtmlMedia(f)) {
      return (
        <>
          <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-br from-sky-950/80 via-neutral-900 to-neutral-950 text-sky-300 p-3 text-center gap-1.5">
            <FileCode2 className="w-7 h-7" />
            <span className="text-[10px] font-bold text-white/90 uppercase tracking-wider">HTML Page</span>
            <span className="text-[9.5px] text-white/60 line-clamp-1 max-w-[90%]">
              {getMediaDisplayName(f, 'page.html')}
            </span>
          </div>
          {f.tgDeleted && <TgDeletedBadge compact />}
        </>
      );
    }

    if (isVideoMedia(f)) {
      const posterUrl = getVideoPosterUrl(f);
      return (
        <>
          {posterUrl ? (
            <img
              src={posterUrl}
              alt={alt}
              loading={imgLoading}
              decoding="async"
              referrerPolicy="no-referrer"
              onError={(e) => handleImageError(e, f.thumbKey, f.storageKey)}
              className={imgClassName}
            />
          ) : (
            <video
              src={f.viewUrl ? `${f.viewUrl}#t=0.1` : undefined}
              muted
              playsInline
              preload="none"
              onError={(e) => triggerVideoCompatFallback(e.currentTarget)}
              onLoadedMetadata={(e) => {
                if (e.currentTarget.videoWidth === 0) triggerVideoCompatFallback(e.currentTarget);
              }}
              className={imgClassName}
            />
          )}
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
            <div className="w-10 h-10 rounded-full bg-black/75 border border-white/25 flex items-center justify-center text-white shadow-lg">
              <Play className="w-4 h-4 fill-current text-amber-400 ml-0.5" />
            </div>
          </div>
          <span className="absolute top-2 left-2 px-1.5 py-0.5 rounded bg-black/75 text-white text-[9px] font-bold uppercase tracking-wider pointer-events-none">
            Video
          </span>
          {f.tgDeleted && <TgDeletedBadge compact />}
        </>
      );
    }

    return (
      <>
        <img
          src={f.thumbUrl || f.viewUrl}
          alt={alt}
          loading={imgLoading}
          decoding="async"
          referrerPolicy="no-referrer"
          onError={(e) => handleImageError(e, f.thumbKey, f.storageKey)}
          className={imgClassName}
        />
        {isLivePhotoMedia(f) && <LivePhotoBadge className="absolute top-2 left-2 z-10" />}
        {f.tgDeleted && <TgDeletedBadge compact />}
      </>
    );
  };

  // 1 photo, video, or audio: Full width
  if (count === 1) {
    const f = files[0];
    if (isAudioMedia(f)) {
      return (
        <div
          onClick={(e) => e.stopPropagation()}
          className="relative w-full rounded-xl overflow-hidden bg-gradient-to-br from-neutral-900 to-neutral-950 border border-[var(--border-color)] p-4 mb-3 flex flex-col gap-2.5"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-amber-400">
              <Music className="w-4 h-4" />
              <span className="text-xs font-semibold text-white">{item.caption || 'Audio Memory'}</span>
            </div>
            <button
              type="button"
              onClick={() => onOpenViewer(item, 0, 'expanded')}
              className="px-2.5 py-1 rounded-full bg-white/10 hover:bg-white/20 text-white text-[11px] font-medium flex items-center gap-1 transition cursor-pointer"
            >
              <Maximize2 className="w-3 h-3 text-amber-400" />
              <span>Expand</span>
            </button>
          </div>
          <audio
            src={f.viewUrl}
            controls
            className="w-full"
            onError={(e) => {
              const el = e.currentTarget;
              if (el.dataset.compatTried) return;
              const compat = withCompatParam(el.currentSrc || el.src);
              if (compat && compat !== (el.currentSrc || el.src)) {
                el.dataset.compatTried = '1';
                el.src = compat;
                el.load();
              }
            }}
          />
          {f.tgDeleted && <TgDeletedBadge position="top-left" />}
        </div>
      );
    }

    if (isPdfMedia(f) || isHtmlMedia(f)) {
      const pdf = isPdfMedia(f);
      const displayName = getMediaDisplayName(f, pdf ? 'document.pdf' : 'page.html');
      return (
        <div
          onClick={() => onOpenViewer(item, 0, 'expanded')}
          className={`relative w-full rounded-xl overflow-hidden cursor-pointer border border-[var(--border-color)] p-3.5 mb-3 flex items-center gap-3 transition group/media ${
            pdf
              ? 'bg-gradient-to-br from-rose-950/60 via-neutral-900 to-neutral-950 hover:border-rose-400/50'
              : 'bg-gradient-to-br from-sky-950/60 via-neutral-900 to-neutral-950 hover:border-sky-400/50'
          }`}
        >
          <div
            className={`w-10 h-10 rounded-lg flex items-center justify-center shrink-0 border ${
              pdf
                ? 'bg-rose-500/15 border-rose-400/30 text-rose-300'
                : 'bg-sky-500/15 border-sky-400/30 text-sky-300'
            }`}
          >
            {pdf ? <FileText className="w-5 h-5" /> : <FileCode2 className="w-5 h-5" />}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 min-w-0">
              <span
                className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider shrink-0 ${
                  pdf ? 'bg-rose-500/20 text-rose-200' : 'bg-sky-500/20 text-sky-200'
                }`}
              >
                {pdf ? 'PDF' : 'HTML'}
              </span>
              <span className="text-[13px] font-semibold text-white truncate">
                {item.caption || displayName}
              </span>
            </div>
            <p className="text-[11px] text-white/65 truncate mt-0.5">
              {displayName}
              {!pdf ? ' • Isolated preview' : ' • Read & download'}
            </p>
          </div>
          <span
            aria-label="Open"
            className="w-8 h-8 rounded-full bg-white/10 group-hover/media:bg-white/20 text-white flex items-center justify-center shrink-0 transition"
          >
            <Maximize2 className="w-3.5 h-3.5 text-amber-400" />
          </span>
          {f.tgDeleted && <TgDeletedBadge position="top-left" />}
        </div>
      );
    }

    if (isVideoMedia(f)) {
      const posterUrl = getVideoPosterUrl(f);
      return (
        <div className="relative w-full aspect-16/9 sm:aspect-2/1 rounded-xl overflow-hidden bg-black border border-[var(--border-color)] mb-3 group/media">
          <video
            src={f.viewUrl}
            poster={posterUrl}
            controls
            playsInline
            preload={posterUrl ? 'none' : 'metadata'}
            onClick={(e) => e.stopPropagation()}
            onError={(e) => triggerVideoCompatFallback(e.currentTarget)}
            onLoadedMetadata={(e) => {
              if (e.currentTarget.videoWidth === 0) triggerVideoCompatFallback(e.currentTarget);
            }}
            className="w-full h-full object-contain bg-black"
          />
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpenViewer(item, 0, 'expanded');
            }}
            className="absolute top-2.5 right-2.5 px-2.5 py-1 rounded-full bg-black/80 hover:bg-black/90 border border-white/20 text-white text-[11px] font-medium flex items-center gap-1 shadow-lg transition cursor-pointer"
            title="Open video in full viewer"
          >
            <Maximize2 className="w-3 h-3 text-amber-400" />
            <span>Expand</span>
          </button>
          {f.tgDeleted && <TgDeletedBadge position="top-left" />}
        </div>
      );
    }

    if (isLivePhotoMedia(f) && f.liveVideoUrl) {
      return (
        <div className="relative w-full aspect-16/9 sm:aspect-2/1 rounded-xl overflow-hidden cursor-pointer bg-neutral-900 border border-[var(--border-color)] mb-3 group/media">
          <LivePhotoPlayer
            stillSrc={f.thumbUrl || f.viewUrl}
            liveVideoSrc={f.liveVideoUrl}
            alt={item.caption || 'Live Photo memory'}
            mode="cover"
            loading={imgLoading}
            fetchPriority={priority ? 'high' : 'auto'}
            onImageError={(e) => handleImageError(e, f.thumbKey, f.storageKey)}
            onSurfaceClick={() => onOpenViewer(item, 0, 'expanded')}
          />
          {f.tgDeleted && <TgDeletedBadge />}
        </div>
      );
    }

    return (
      <div
        onClick={() => onOpenViewer(item, 0, 'expanded')}
        className="relative w-full aspect-16/9 sm:aspect-2/1 rounded-xl overflow-hidden cursor-pointer bg-neutral-900 border border-[var(--border-color)] mb-3 group/media"
      >
        <img
          src={f.thumbUrl || f.viewUrl}
          alt={item.caption || 'Memory photo'}
          loading={imgLoading}
          decoding="async"
          fetchPriority={priority ? 'high' : 'auto'}
          referrerPolicy="no-referrer"
          onError={(e) => handleImageError(e, f.thumbKey, f.storageKey)}
          className="w-full h-full object-cover sm:group-hover/media:scale-[1.02] transition-transform duration-300"
        />
        {f.tgDeleted && <TgDeletedBadge />}
      </div>
    );
  }

  // 2 items: Split columns side-by-side
  if (count === 2) {
    return (
      <div className="relative w-full aspect-16/10 rounded-xl overflow-hidden mb-3 border border-[var(--border-color)] bg-neutral-950 group/media shadow-md">
        <div className="grid grid-cols-2 gap-1.5 w-full h-full">
          {files.map((f, idx) => (
            <div
              key={f.id || idx}
              onClick={(e) => {
                e.stopPropagation();
                onOpenViewer(item, idx, 'expanded');
              }}
              className="relative w-full h-full overflow-hidden cursor-pointer bg-neutral-900"
            >
              {renderMediaTile(
                f,
                `${item.caption || 'Memory'} ${idx + 1}`,
                'w-full h-full object-cover hover:scale-105 transition-transform duration-300'
              )}
            </div>
          ))}
        </div>

        <button
          onClick={(e) => {
            e.stopPropagation();
            onOpenViewer(item, 0, 'grid');
          }}
          className="absolute bottom-2.5 right-2.5 px-2.5 py-1 rounded-full bg-black/80 hover:bg-black/90 border border-white/20 text-white text-[11px] font-medium flex items-center gap-1.5 shadow-lg transition"
        >
          <Images className="w-3.5 h-3.5 text-amber-400" />
          <span>2 Items</span>
        </button>
      </div>
    );
  }

  // 3 items: 1 large feature item on left, 2 stacked on right
  if (count === 3) {
    return (
      <div className="relative w-full aspect-16/10 rounded-xl overflow-hidden mb-3 border border-[var(--border-color)] bg-neutral-950 group/media shadow-md">
        <div className="grid grid-cols-3 gap-1.5 w-full h-full">
          <div
            onClick={(e) => {
              e.stopPropagation();
              onOpenViewer(item, 0, 'expanded');
            }}
            className="col-span-2 relative w-full h-full overflow-hidden cursor-pointer bg-neutral-900"
          >
            {renderMediaTile(
              files[0],
              `${item.caption || 'Memory'} 1`,
              'w-full h-full object-cover hover:scale-105 transition-transform duration-300'
            )}
          </div>

          <div className="col-span-1 grid grid-rows-2 gap-1.5 h-full">
            {files.slice(1, 3).map((f, i) => {
              const realIdx = i + 1;
              return (
                <div
                  key={f.id || realIdx}
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenViewer(item, realIdx, 'expanded');
                  }}
                  className="relative w-full h-full overflow-hidden cursor-pointer bg-neutral-900"
                >
                  {renderMediaTile(
                    f,
                    `${item.caption || 'Memory'} ${realIdx + 1}`,
                    'w-full h-full object-cover hover:scale-105 transition-transform duration-300'
                  )}
                </div>
              );
            })}
          </div>
        </div>

        <button
          onClick={(e) => {
            e.stopPropagation();
            onOpenViewer(item, 0, 'grid');
          }}
          className="absolute bottom-2.5 right-2.5 px-2.5 py-1 rounded-full bg-black/80 hover:bg-black/90 border border-white/20 text-white text-[11px] font-medium flex items-center gap-1.5 shadow-lg transition"
        >
          <Images className="w-3.5 h-3.5 text-amber-400" />
          <span>3 Items</span>
        </button>
      </div>
    );
  }

  // 4 items: 2x2 grid
  if (count === 4) {
    return (
      <div className="relative w-full aspect-16/10 rounded-xl overflow-hidden mb-3 border border-[var(--border-color)] bg-neutral-950 group/media shadow-md">
        <div className="grid grid-cols-2 gap-1.5 w-full h-full">
          {files.map((f, idx) => (
            <div
              key={f.id || idx}
              onClick={(e) => {
                e.stopPropagation();
                onOpenViewer(item, idx, 'expanded');
              }}
              className="relative w-full h-full overflow-hidden cursor-pointer bg-neutral-900"
            >
              {renderMediaTile(
                f,
                `${item.caption || 'Memory'} ${idx + 1}`,
                'w-full h-full object-cover hover:scale-105 transition-transform duration-300'
              )}
            </div>
          ))}
        </div>

        <button
          onClick={(e) => {
            e.stopPropagation();
            onOpenViewer(item, 0, 'grid');
          }}
          className="absolute bottom-2.5 right-2.5 px-2.5 py-1 rounded-full bg-black/80 hover:bg-black/90 border border-white/20 text-white text-[11px] font-medium flex items-center gap-1.5 shadow-lg transition"
        >
          <Images className="w-3.5 h-3.5 text-amber-400" />
          <span>4 Items</span>
        </button>
      </div>
    );
  }

  // 5+ items: 2x2 grid with +N overlay on the 4th item
  const extraCount = count - 4;
  return (
    <div className="relative w-full aspect-16/10 rounded-xl overflow-hidden mb-3 border border-[var(--border-color)] bg-neutral-950 group/media shadow-md">
      <div className="grid grid-cols-2 gap-1.5 w-full h-full">
        {files.slice(0, 4).map((f, idx) => {
          const isFourth = idx === 3;
          return (
            <div
              key={f.id || idx}
              onClick={(e) => {
                e.stopPropagation();
                if (isFourth) {
                  onOpenViewer(item, 0, 'grid');
                } else {
                  onOpenViewer(item, idx, 'expanded');
                }
              }}
              className="relative w-full h-full overflow-hidden cursor-pointer bg-neutral-900 group/cell"
            >
              {renderMediaTile(
                f,
                `${item.caption || 'Memory'} ${idx + 1}`,
                `w-full h-full object-cover transition-transform duration-300 ${
                  isFourth ? 'brightness-75' : 'hover:scale-105'
                }`
              )}

              {isFourth && (
                <div className="absolute inset-0 bg-black/70 flex flex-col items-center justify-center px-2 text-center text-white hover:bg-black/60 transition">
                  <span className="font-display font-bold text-xl sm:text-2xl text-amber-300 leading-none">
                    +{extraCount + 1}
                  </span>
                  <span className="text-[10px] sm:text-xs text-neutral-200 flex items-center gap-1 font-medium mt-1 whitespace-nowrap">
                    <Grid className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                    <span>View {count} Photos</span>
                  </span>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
});
/* ---------------------------------------------------------------------------
   Month rail marker — the anchor for each timeline block
   --------------------------------------------------------------------------- */
