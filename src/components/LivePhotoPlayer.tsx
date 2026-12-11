import React, { useEffect, useRef, useState } from 'react';
import { Volume2, VolumeX } from 'lucide-react';
import { triggerVideoCompatFallback } from '../utils/mediaCompat.ts';

/** Iconic concentric-rings Live Photo glyph */
export const LivePhotoIcon: React.FC<{ className?: string; spinning?: boolean }> = ({
  className = 'w-3.5 h-3.5',
  spinning = false,
}) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={`${className} ${spinning ? 'animate-spin' : ''}`}
    style={spinning ? { animationDuration: '3.2s' } : undefined}
    aria-hidden="true"
  >
    <circle cx="12" cy="12" r="2.2" fill="currentColor" stroke="none" />
    <circle cx="12" cy="12" r="5.6" strokeOpacity="0.9" />
    <circle cx="12" cy="12" r="9.4" strokeDasharray="2.2 2.8" strokeOpacity="0.85" />
  </svg>
);

/** Compact non-interactive badge for multi-photo collage tiles and album grids */
export const LivePhotoBadge: React.FC<{ className?: string }> = ({ className = '' }) => (
  <span
    data-testid="live-photo-badge"
    className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-black/75 backdrop-blur-md border border-white/20 text-white text-[9.5px] font-bold uppercase tracking-wider shadow-md pointer-events-none select-none ${className}`}
  >
    <LivePhotoIcon className="w-3 h-3 text-amber-300" />
    <span>LIVE</span>
  </span>
);

export interface LivePhotoPlayerProps {
  stillSrc: string;
  liveVideoSrc: string;
  alt: string;
  /** 'cover' for timeline cards, 'contain' for fullscreen lightbox */
  mode?: 'cover' | 'contain';
  loading?: 'eager' | 'lazy';
  fetchPriority?: 'high' | 'low' | 'auto';
  onImageLoad?: () => void;
  onImageError?: (e: React.SyntheticEvent<HTMLImageElement>) => void;
  /** Optional click handler on the photo surface (skipped if the user did a press-and-hold) */
  onSurfaceClick?: () => void;
  /** Optional wrapper style for zoom/pan transform in MediaViewerModal */
  mediaTransformStyle?: React.CSSProperties;
  /** Optional max-size style applied to both img and video in contain mode */
  mediaSizeStyle?: React.CSSProperties;
  /** Disable press-and-hold when zoomed in so drag-to-pan works cleanly */
  disableHold?: boolean;
  /** Extra classes on the outer container */
  className?: string;
  /** Position of the interactive LIVE toggle button */
  badgePosition?: 'top-left' | 'bottom-left';
}

export const LivePhotoPlayer: React.FC<LivePhotoPlayerProps> = ({
  stillSrc,
  liveVideoSrc,
  alt,
  mode = 'cover',
  loading = 'lazy',
  fetchPriority = 'auto',
  onImageLoad,
  onImageError,
  onSurfaceClick,
  mediaTransformStyle,
  mediaSizeStyle,
  disableHold = false,
  className = '',
  badgePosition = 'top-left',
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const holdTimerRef = useRef<number | null>(null);
  const didHoldRef = useRef(false);
  const playIntentRef = useRef<'none' | 'click' | 'hover' | 'hold'>('none');

  const [isPlaying, setIsPlaying] = useState(false);
  const [isVideoVisible, setIsVideoVisible] = useState(false);
  const [isMuted, setIsMuted] = useState(true);

  // Reset cleanly whenever media URL changes (e.g., navigating next/prev in lightbox)
  useEffect(() => {
    playIntentRef.current = 'none';
    setIsPlaying(false);
    setIsVideoVisible(false);
    if (holdTimerRef.current) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    const vid = videoRef.current;
    if (vid) {
      try {
        vid.pause();
        vid.currentTime = 0;
      } catch {
        // ignore reset error on unloaded video
      }
    }
  }, [liveVideoSrc, stillSrc]);

  useEffect(() => {
    return () => {
      if (holdTimerRef.current) {
        window.clearTimeout(holdTimerRef.current);
      }
    };
  }, []);

  const stopPlayback = () => {
    playIntentRef.current = 'none';
    setIsPlaying(false);
    setIsVideoVisible(false);
    const vid = videoRef.current;
    if (vid) {
      try {
        vid.pause();
        vid.currentTime = 0;
      } catch {
        // ignore
      }
    }
  };

  const startPlayback = async (intent: 'click' | 'hover' | 'hold', wantAudio: boolean) => {
    const vid = videoRef.current;
    if (!vid) return;
    playIntentRef.current = intent;
    setIsPlaying(true);

    try {
      vid.currentTime = 0;
    } catch {
      // ignore if metadata not yet loaded
    }

    vid.muted = !wantAudio;
    setIsMuted(!wantAudio);

    const stillActive = () => playIntentRef.current !== 'none';

    try {
      await vid.play();
      if (stillActive()) {
        setIsVideoVisible(true);
      }
    } catch {
      // Browser autoplay policy blocked unmuted playback — retry muted seamlessly
      if (wantAudio) {
        vid.muted = true;
        setIsMuted(true);
        try {
          await vid.play();
          if (stillActive()) {
            setIsVideoVisible(true);
          }
          return;
        } catch {
          // ignore
        }
      }
      stopPlayback();
    }
  };

  const handleToggleLiveClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isPlaying && playIntentRef.current === 'click') {
      stopPlayback();
    } else {
      startPlayback('click', true);
    }
  };

  const handleToggleMute = (e: React.MouseEvent) => {
    e.stopPropagation();
    const vid = videoRef.current;
    if (!vid) return;
    const nextMuted = !vid.muted;
    vid.muted = nextMuted;
    setIsMuted(nextMuted);
  };

  const handleBadgeMouseEnter = () => {
    if (playIntentRef.current === 'none') {
      startPlayback('hover', false);
    }
  };

  const handleBadgeMouseLeave = () => {
    if (playIntentRef.current === 'hover') {
      stopPlayback();
    }
  };

  const clearHoldTimer = () => {
    if (holdTimerRef.current) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  };

  const handlePointerDown = (e: React.PointerEvent) => {
    if (disableHold) return;
    // Ignore non-primary mouse buttons or clicks directly on interactive controls
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if ((e.target as HTMLElement)?.closest('button')) return;
    didHoldRef.current = false;
    clearHoldTimer();
    holdTimerRef.current = window.setTimeout(() => {
      didHoldRef.current = true;
      startPlayback('hold', true);
    }, 180);
  };

  const handlePointerEnd = () => {
    clearHoldTimer();
    if (playIntentRef.current === 'hold') {
      stopPlayback();
    }
  };

  const handleSurfaceClick = () => {
    if (didHoldRef.current) {
      didHoldRef.current = false;
      return;
    }
    onSurfaceClick?.();
  };

  const isContain = mode === 'contain';
  const badgePosClass = badgePosition === 'bottom-left' ? 'bottom-2.5 left-2.5' : 'top-2.5 left-2.5';

  return (
    <div
      data-testid="live-photo-player"
      data-live-playing={isPlaying ? 'true' : 'false'}
      onPointerDown={handlePointerDown}
      onPointerUp={handlePointerEnd}
      onPointerLeave={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
      onClick={handleSurfaceClick}
      className={`relative select-none ${isContain ? 'inline-flex items-center justify-center' : 'w-full h-full'} ${className}`}
    >
      {/* Media frame (both still photo and companion video share exact transform & bounds) */}
      <div
        style={mediaTransformStyle}
        className={`relative ${isContain ? 'inline-flex items-center justify-center' : 'w-full h-full'} will-change-transform`}
      >
        <img
          src={stillSrc}
          alt={alt}
          loading={loading}
          decoding="async"
          fetchPriority={fetchPriority}
          referrerPolicy="no-referrer"
          draggable={false}
          onLoad={onImageLoad}
          onError={onImageError}
          style={mediaSizeStyle}
          className={
            isContain
              ? 'w-auto h-auto object-contain rounded-xl shadow-2xl select-none pointer-events-none'
              : 'w-full h-full object-cover sm:group-hover/media:scale-[1.02] transition-transform duration-300'
          }
        />

        <video
          ref={videoRef}
          src={liveVideoSrc}
          muted={isMuted}
          playsInline
          preload="metadata"
          onPlaying={() => {
            if (playIntentRef.current !== 'none') {
              setIsVideoVisible(true);
            }
          }}
          onEnded={() => {
            // Smoothly fade back to the sharp still photo after the motion finishes
            stopPlayback();
          }}
          onError={(e) => {
            if (!triggerVideoCompatFallback(e.currentTarget)) {
              stopPlayback();
            }
          }}
          style={mediaSizeStyle}
          className={`absolute inset-0 w-full h-full ${
            isContain ? 'object-contain rounded-xl' : 'object-cover'
          } pointer-events-none transition-opacity duration-200 ${
            isVideoVisible ? 'opacity-100' : 'opacity-0'
          }`}
        />
      </div>

      {/* Interactive LIVE control pill */}
      <div
        className={`absolute ${badgePosClass} z-20 flex items-center gap-1.5`}
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          data-testid="live-photo-toggle"
          aria-label={isPlaying ? 'Stop Live Photo' : 'Play Live Photo'}
          aria-pressed={isPlaying}
          onClick={handleToggleLiveClick}
          onMouseEnter={handleBadgeMouseEnter}
          onMouseLeave={handleBadgeMouseLeave}
          title={isPlaying ? 'Playing Live Photo — click to stop' : 'Click or hold photo to play Live Photo'}
          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full backdrop-blur-md border text-[10.5px] font-bold uppercase tracking-wider shadow-lg transition-all cursor-pointer active:scale-95 ${
            isPlaying
              ? 'bg-amber-400 text-neutral-950 border-amber-300 shadow-amber-500/30'
              : 'bg-black/75 hover:bg-black/90 text-white border-white/25 hover:border-amber-400/70'
          }`}
        >
          <LivePhotoIcon
            className={`w-3.5 h-3.5 ${isPlaying ? 'text-neutral-950' : 'text-amber-300'}`}
            spinning={isPlaying}
          />
          <span>{isPlaying ? 'LIVE' : 'LIVE'}</span>
        </button>

        {isPlaying && (
          <button
            type="button"
            onClick={handleToggleMute}
            aria-label={isMuted ? 'Unmute Live Photo' : 'Mute Live Photo'}
            title={isMuted ? 'Unmute sound' : 'Mute sound'}
            className="w-7 h-7 rounded-full bg-black/75 hover:bg-black/90 border border-white/25 text-white flex items-center justify-center backdrop-blur-md shadow-lg transition cursor-pointer"
          >
            {isMuted ? <VolumeX className="w-3.5 h-3.5 text-white/80" /> : <Volume2 className="w-3.5 h-3.5 text-amber-300" />}
          </button>
        )}
      </div>
    </div>
  );
};
