import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  ArrowRightLeft,
  Calendar,
  Check,
  Copy,
  FileCode2,
  FileText,
  FolderPlus,
  Images,
  Music,
  Play,
  RefreshCw,
  Sparkles,
  Users,
} from 'lucide-react';
import { apiFetch } from '../context/AuthContext.tsx';
import { Group, PostFile, SinglePostFeedItem } from '../types/index.ts';
import { Badge, Modal, ModalHeader, SearchBox, Segmented } from './ui/kit.tsx';
import { isAudioMedia, isVideoMedia, getVideoPosterUrl } from '../utils/videoThumbnail.ts';
import { isPdfMedia, isHtmlMedia } from '../utils/mediaTypes.ts';
import { shortDate } from '../lib/format.ts';

export interface TransferTargetPost {
  id: string;
  caption: string;
  takenAt: string;
  isStandalone: boolean;
  itemCount: number;
  thumbUrl: string | null;
  firstFileType: string | null;
  eventTitle: string | null;
  groupNames: string[];
  owner: {
    id: string;
    username: string;
    displayName: string;
  };
}

export interface TransferItemsResult {
  success: boolean;
  action: 'move' | 'copy';
  sourcePostId: string;
  targetPostId: string;
  createdNewPost: boolean;
  sourcePostDeleted: boolean;
  transferredCount: number;
  sourceFiles: PostFile[];
  targetFiles: PostFile[];
}

interface MoveCopyItemModalProps {
  isOpen: boolean;
  onClose: () => void;
  sourcePost: SinglePostFeedItem | null;
  initialFileIds?: string[];
  groups: Group[];
  onTransferred: (result: TransferItemsResult) => void;
}

export const MoveCopyItemModal: React.FC<MoveCopyItemModalProps> = ({
  isOpen,
  onClose,
  sourcePost,
  initialFileIds,
  groups,
  onTransferred,
}) => {
  const [action, setAction] = useState<'copy' | 'move'>('copy');
  const [destinationMode, setDestinationMode] = useState<'existing' | 'new'>('existing');
  const [selectedFileIds, setSelectedFileIds] = useState<string[]>([]);

  const [targets, setTargets] = useState<TransferTargetPost[]>([]);
  const [loadingTargets, setLoadingTargets] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedTargetPostId, setSelectedTargetPostId] = useState<string>('');

  const [newCaption, setNewCaption] = useState('');
  const [newTakenAt, setNewTakenAt] = useState('');
  const [newGroupIds, setNewGroupIds] = useState<string[]>([]);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const files = sourcePost?.files || [];

  useEffect(() => {
    if (!isOpen || !sourcePost) return;

    const validIds = new Set(sourcePost.files.map((f) => f.id));
    const initialValid = (initialFileIds || []).filter((id) => validIds.has(id));
    if (initialValid.length > 0) {
      setSelectedFileIds(initialValid);
    } else if (sourcePost.files.length > 0) {
      setSelectedFileIds([sourcePost.files[0].id]);
    } else {
      setSelectedFileIds([]);
    }

    setAction('copy');
    setDestinationMode('existing');
    setSearchQuery('');
    setSelectedTargetPostId('');
    setNewCaption('');
    setNewTakenAt(
      sourcePost.takenAt ? new Date(sourcePost.takenAt).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10)
    );
    const inheritedGroups = sourcePost.placements?.map((p) => p.groupId).filter(Boolean) || [];
    setNewGroupIds(inheritedGroups);
    setError(null);

    let cancelled = false;
    setLoadingTargets(true);
    apiFetch(`/api/posts/transfer-targets?excludePostId=${encodeURIComponent(sourcePost.id)}`)
      .then((res) => res.json())
      .then((data) => {
        if (cancelled) return;
        const list: TransferTargetPost[] = Array.isArray(data.targets) ? data.targets : [];
        setTargets(list);
        if (list.length === 0) {
          setDestinationMode('new');
        } else {
          setSelectedTargetPostId(list[0].id);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setError('Could not load your other posts right now.');
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingTargets(false);
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen, sourcePost?.id, initialFileIds?.join(',')]);

  const filteredTargets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return targets;
    return targets.filter((t) => {
      const text = [
        t.caption,
        t.eventTitle || '',
        t.owner.displayName,
        t.owner.username,
        t.groupNames.join(' '),
        shortDate(t.takenAt, { year: true }),
      ]
        .join(' ')
        .toLowerCase();
      return text.includes(q);
    });
  }, [targets, searchQuery]);

  if (!sourcePost) return null;

  const toggleFileId = (id: string) => {
    setSelectedFileIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const toggleNewGroupId = (gid: string) => {
    setNewGroupIds((prev) => (prev.includes(gid) ? prev.filter((x) => x !== gid) : [...prev, gid]));
  };

  const movingAllItems = action === 'move' && files.length > 0 && selectedFileIds.length === files.length;
  const canSubmit =
    !submitting &&
    selectedFileIds.length > 0 &&
    (destinationMode === 'new' || Boolean(selectedTargetPostId));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;

    setSubmitting(true);
    setError(null);
    try {
      const body =
        destinationMode === 'existing'
          ? {
              action,
              fileIds: selectedFileIds,
              targetPostId: selectedTargetPostId,
            }
          : {
              action,
              fileIds: selectedFileIds,
              createNewPost: {
                caption: newCaption.trim(),
                takenAt: newTakenAt || undefined,
                groupIds: newGroupIds,
              },
            };

      const res = await apiFetch(`/api/posts/${sourcePost.id}/transfer-items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || 'Could not transfer selected items');
        return;
      }
      onTransferred(data as TransferItemsResult);
      onClose();
    } catch {
      setError('Network error while transferring items. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={isOpen}
      onClose={() => !submitting && onClose()}
      size="lg"
      label="Move or copy items to another post"
    >
      <ModalHeader
        icon={<ArrowRightLeft className="h-4 w-4" />}
        eyebrow="Organize"
        title="Move or copy items"
        subtitle={`From “${sourcePost.caption?.trim() || 'Untitled memory'}”`}
        onClose={() => !submitting && onClose()}
      />

      <form onSubmit={handleSubmit} className="space-y-4 p-5">
        {/* Action Mode: Copy vs Move */}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <Segmented
            value={action}
            onChange={setAction}
            options={[
              { id: 'copy', label: 'Copy to post', icon: <Copy className="h-3.5 w-3.5" /> },
              { id: 'move', label: 'Move to post', icon: <ArrowRight className="h-3.5 w-3.5" /> },
            ]}
          />
          <p className="text-[11px] text-[var(--text-muted)]">
            {action === 'copy'
              ? 'Keeps items here and adds a copy to the destination'
              : 'Removes selected items here and puts them in the destination'}
          </p>
        </div>

        {/* Item picker strip */}
        <div>
          <div className="mb-2 flex items-center justify-between">
            <label className="label !mb-0">
              Select items ({selectedFileIds.length} of {files.length})
            </label>
            {files.length > 1 && (
              <div className="flex items-center gap-2 text-[11px]">
                <button
                  type="button"
                  onClick={() => setSelectedFileIds(files.map((f) => f.id))}
                  className="font-semibold text-[var(--accent-amber)] hover:underline"
                >
                  Select all
                </button>
                <span className="text-[var(--text-muted)]">·</span>
                <button
                  type="button"
                  onClick={() => setSelectedFileIds([])}
                  className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  Clear
                </button>
              </div>
            )}
          </div>

          <div className="scroll-x flex items-center gap-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
            {files.map((file, idx) => {
              const selected = selectedFileIds.includes(file.id);
              const isVideo = isVideoMedia(file);
              const isAudio = isAudioMedia(file);
              const thumb = isVideo ? getVideoPosterUrl(file) || file.thumbUrl : file.thumbUrl || file.viewUrl;

              return (
                <button
                  key={file.id}
                  type="button"
                  onClick={() => toggleFileId(file.id)}
                  aria-pressed={selected}
                  aria-label={`Select item #${idx + 1}`}
                  className={`relative h-16 w-16 shrink-0 overflow-hidden rounded-xl border-2 transition ${
                    selected
                      ? 'border-[var(--accent-amber)] ring-2 ring-[var(--accent-amber)]/35 scale-[1.02]'
                      : 'border-[var(--border-color)] opacity-65 hover:opacity-100'
                  }`}
                >
                  {isAudio ? (
                    <div className="flex h-full w-full items-center justify-center bg-[var(--bg-card)] text-[var(--accent-amber)]">
                      <Music className="h-5 w-5" />
                    </div>
                  ) : isPdfMedia(file) ? (
                    <div className="flex h-full w-full flex-col items-center justify-center gap-0.5 bg-rose-950/60 text-rose-300">
                      <FileText className="h-5 w-5" />
                      <span className="text-[8.5px] font-bold">PDF</span>
                    </div>
                  ) : isHtmlMedia(file) ? (
                    <div className="flex h-full w-full flex-col items-center justify-center gap-0.5 bg-sky-950/60 text-sky-300">
                      <FileCode2 className="h-5 w-5" />
                      <span className="text-[8.5px] font-bold">HTML</span>
                    </div>
                  ) : thumb ? (
                    <img
                      src={thumb}
                      alt={`Item ${idx + 1}`}
                      referrerPolicy="no-referrer"
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center bg-[var(--bg-card)] text-[var(--text-muted)]">
                      <Images className="h-5 w-5" />
                    </div>
                  )}

                  {isVideo && (
                    <span className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/30">
                      <Play className="h-3.5 w-3.5 fill-current text-white" />
                    </span>
                  )}

                  <span className="absolute left-1 top-1 rounded bg-black/75 px-1 text-[9px] font-mono text-white">
                    #{idx + 1}
                  </span>

                  <span
                    className={`absolute bottom-1 right-1 flex h-4 w-4 items-center justify-center rounded-full border text-[10px] ${
                      selected
                        ? 'border-[var(--accent-amber)] bg-[var(--accent-amber)] text-neutral-950'
                        : 'border-white/60 bg-black/50 text-transparent'
                    }`}
                  >
                    <Check className="h-2.5 w-2.5 stroke-[3]" />
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {movingAllItems && (
          <div className="tone-amber rounded-2xl border px-3.5 py-2.5 text-[11px] leading-relaxed">
            Moving every item out of this post will remove the empty source post after transferring your items.
          </div>
        )}

        {/* Destination Picker */}
        <div className="space-y-3 border-t border-[var(--border-subtle)] pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="label !mb-0">Destination post</label>
            <Segmented
              value={destinationMode}
              onChange={setDestinationMode}
              options={[
                { id: 'existing', label: `Existing post (${targets.length})`, icon: <Images className="h-3.5 w-3.5" /> },
                { id: 'new', label: 'New post', icon: <FolderPlus className="h-3.5 w-3.5" /> },
              ]}
            />
          </div>

          {destinationMode === 'existing' ? (
            <div className="space-y-2.5">
              <SearchBox
                value={searchQuery}
                onChange={setSearchQuery}
                placeholder="Filter posts by caption, event, circle, or date…"
              />

              {loadingTargets ? (
                <div className="flex items-center justify-center gap-2 py-8 text-xs text-[var(--text-muted)]">
                  <RefreshCw className="h-4 w-4 animate-spin text-[var(--accent-amber)]" />
                  Loading posts…
                </div>
              ) : filteredTargets.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-[var(--border-color)] bg-[var(--bg-surface)] px-4 py-6 text-center">
                  <p className="text-xs font-semibold text-[var(--text-primary)]">
                    {targets.length === 0 ? 'No other posts to choose from yet' : 'No matching posts found'}
                  </p>
                  <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                    {targets.length === 0
                      ? 'Create a brand-new post with these items instead.'
                      : 'Try a different search term or create a new post.'}
                  </p>
                  <button
                    type="button"
                    onClick={() => setDestinationMode('new')}
                    className="btn btn-soft btn-sm mt-3"
                  >
                    <FolderPlus className="h-3.5 w-3.5" />
                    Create a new post instead
                  </button>
                </div>
              ) : (
                <div className="max-h-56 space-y-1.5 overflow-y-auto pr-1">
                  {filteredTargets.map((target) => {
                    const active = selectedTargetPostId === target.id;
                    return (
                      <button
                        key={target.id}
                        type="button"
                        onClick={() => setSelectedTargetPostId(target.id)}
                        aria-pressed={active}
                        className={`flex w-full items-center gap-3 rounded-2xl border p-2.5 text-left transition ${
                          active
                            ? 'border-[var(--accent-amber)] bg-[var(--accent-amber)]/10'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-color)]'
                        }`}
                      >
                        <div className="relative h-12 w-12 shrink-0 overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)]">
                          {target.firstFileType === 'audio' ? (
                            <div className="flex h-full w-full items-center justify-center text-[var(--accent-amber)]">
                              <Music className="h-4 w-4" />
                            </div>
                          ) : target.thumbUrl ? (
                            <img
                              src={target.thumbUrl}
                              alt=""
                              referrerPolicy="no-referrer"
                              className="h-full w-full object-cover"
                            />
                          ) : (
                            <div className="flex h-full w-full items-center justify-center text-[var(--text-muted)]">
                              <Images className="h-4 w-4" />
                            </div>
                          )}
                        </div>

                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <p className="truncate text-[12.5px] font-bold text-[var(--text-primary)]">
                              {target.caption || 'Untitled memory'}
                            </p>
                            {target.eventTitle && (
                              <Badge tone="amber" className="shrink-0">
                                <Sparkles className="h-2.5 w-2.5" />
                                Event
                              </Badge>
                            )}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-[var(--text-muted)]">
                            <span>{shortDate(target.takenAt, { year: true })}</span>
                            <span>·</span>
                            <span>
                              {target.itemCount} {target.itemCount === 1 ? 'item' : 'items'}
                            </span>
                            {target.eventTitle && (
                              <>
                                <span>·</span>
                                <span className="truncate text-[var(--accent-amber)]">{target.eventTitle}</span>
                              </>
                            )}
                            {target.groupNames.length > 0 && (
                              <>
                                <span>·</span>
                                <span className="truncate">{target.groupNames.join(', ')}</span>
                              </>
                            )}
                          </div>
                        </div>

                        <div
                          className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border ${
                            active
                              ? 'border-[var(--accent-amber)] bg-[var(--accent-amber)] text-neutral-950'
                              : 'border-[var(--border-color)]'
                          }`}
                        >
                          {active && <Check className="h-3 w-3 stroke-[3]" />}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="label" htmlFor="transfer-new-caption">
                    New post caption
                  </label>
                  <input
                    id="transfer-new-caption"
                    type="text"
                    value={newCaption}
                    onChange={(e) => setNewCaption(e.target.value)}
                    placeholder="Optional caption for this post"
                    className="field"
                  />
                </div>
                <div>
                  <label className="label flex items-center gap-1.5" htmlFor="transfer-new-date">
                    <Calendar className="h-3 w-3" /> Date taken
                  </label>
                  <input
                    id="transfer-new-date"
                    type="date"
                    value={newTakenAt}
                    onChange={(e) => setNewTakenAt(e.target.value)}
                    className="field"
                  />
                </div>
              </div>

              {groups.length > 0 && (
                <div>
                  <label className="label flex items-center gap-1.5">
                    <Users className="h-3 w-3" /> Share with circles (optional)
                  </label>
                  <div className="flex flex-wrap gap-1.5">
                    {groups.map((g) => {
                      const active = newGroupIds.includes(g.id);
                      return (
                        <button
                          key={g.id}
                          type="button"
                          onClick={() => toggleNewGroupId(g.id)}
                          aria-pressed={active}
                          className={`chip !py-1 !px-2.5 !text-[11px] ${active ? 'chip-active' : ''}`}
                        >
                          {g.name}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {error && (
          <div className="tone-rose rounded-2xl border px-3.5 py-2.5 text-xs font-medium">{error}</div>
        )}

        <div className="flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] pt-3">
          <button type="button" onClick={onClose} disabled={submitting} className="btn btn-ghost btn-sm">
            Cancel
          </button>
          <button type="submit" disabled={!canSubmit} className="btn btn-primary btn-sm">
            {submitting ? (
              <>
                <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                {action === 'move' ? 'Moving…' : 'Copying…'}
              </>
            ) : (
              <>
                {action === 'move' ? <ArrowRight className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                {action === 'move' ? 'Move' : 'Copy'} {selectedFileIds.length}{' '}
                {selectedFileIds.length === 1 ? 'item' : 'items'}{' '}
                {destinationMode === 'new' ? 'to new post' : 'to post'}
              </>
            )}
          </button>
        </div>
      </form>
    </Modal>
  );
};
