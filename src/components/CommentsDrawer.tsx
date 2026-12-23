import React, { useState, useEffect, useRef } from 'react';
import { ReactionIcon } from './Icons.tsx';
import { X, Send, Trash2, Edit2, CornerDownRight, Check, ChevronLeft, ChevronRight, Film, Music, FileText, FileCode2 } from 'lucide-react';
import { FeedItem, CommentItem, GroupMember, PostFile } from '../types/index.ts';
import { useAuth, apiFetch } from '../context/AuthContext.tsx';
import { Avatar } from './ui/kit.tsx';
import { useFeedback } from './ui/Feedback.tsx';
import { formatCount } from '../lib/format.ts';
import { isVideoMedia, isAudioMedia, getVideoPosterUrl } from '../utils/videoThumbnail.ts';
import { isPdfMedia, isHtmlMedia, getMediaNoun } from '../utils/mediaTypes.ts';

interface CommentsDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  item: FeedItem | null;
  groupId?: string;
  initialFileId?: string | null;
  highlightCommentId?: string;
  onReactionToggle?: (targetId: string, groupId: string, emoji: string) => void;
  onCommentCountChange?: (info: {
    itemId: string;
    targetType: 'post' | 'album' | 'file';
    targetId: string;
    count: number;
  }) => void;
}

const EMOJIS = ['❤️', '🔥', '😂', '👏', '🎉', '😮'];

export const CommentsDrawer: React.FC<CommentsDrawerProps> = ({
  isOpen,
  onClose,
  item,
  groupId,
  initialFileId = null,
  highlightCommentId,
  onReactionToggle,
  onCommentCountChange,
}) => {
  const { toast } = useFeedback();
  useAuth();
  const [comments, setComments] = useState<CommentItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [text, setText] = useState('');
  const [replyingTo, setReplyingTo] = useState<CommentItem | null>(null);
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null);
  const [editText, setEditText] = useState('');
  const [groupMembers, setGroupMembers] = useState<GroupMember[]>([]);
  const [showMentionSuggestions, setShowMentionSuggestions] = useState(false);
  const [mentionFilter, setMentionFilter] = useState('');
  const [selectedFileId, setSelectedFileId] = useState<string | null>(initialFileId);
  const [liveCountsByTarget, setLiveCountsByTarget] = useState<Record<string, number>>({});

  const inputRef = useRef<HTMLInputElement>(null);

  const activeGroupId =
    groupId ||
    item?.activeGroupId ||
    item?.placements?.[0]?.groupId ||
    (item?.placements?.[0] as any)?.group_id;

  const postFiles: PostFile[] = item?.type === 'single_post' ? item.files || [] : [];
  const hasMultiplePhotos = item?.type === 'single_post' && postFiles.length > 1;
  const activeFileIndex =
    hasMultiplePhotos && selectedFileId
      ? postFiles.findIndex((f) => f.id === selectedFileId)
      : -1;
  const activeFile = activeFileIndex >= 0 ? postFiles[activeFileIndex] : null;

  const commentTargetType: 'post' | 'album' | 'file' = activeFile
    ? 'file'
    : item?.type === 'single_post'
      ? 'post'
      : 'album';
  const commentTargetId = activeFile ? activeFile.id : item?.id || '';

  // Sync scope when drawer opens or target item/initialFileId changes
  useEffect(() => {
    if (!isOpen || !item) return;
    const files = item.type === 'single_post' ? item.files || [] : [];
    const canTargetFile =
      files.length > 1 && Boolean(initialFileId) && files.some((f) => f.id === initialFileId);
    setSelectedFileId(canTargetFile ? (initialFileId ?? null) : null);
    setText('');
    setReplyingTo(null);
    setEditingCommentId(null);
    setLiveCountsByTarget({});
  }, [isOpen, item?.id, initialFileId]);

  const fetchComments = async (
    targetTypeArg = commentTargetType,
    targetIdArg = commentTargetId
  ) => {
    if (!item || !activeGroupId || !targetIdArg) return;
    setLoading(true);
    try {
      const res = await apiFetch(
        `/api/comments?targetType=${encodeURIComponent(targetTypeArg)}&targetId=${encodeURIComponent(targetIdArg)}&groupId=${encodeURIComponent(activeGroupId)}`
      );
      if (res.ok) {
        const data = await res.json();
        const loaded: CommentItem[] = data.comments || [];
        setComments(loaded);
        const activeCount = loaded.filter((c) => !c.isDeleted).length;
        const targetKey = `${targetTypeArg}:${targetIdArg}`;
        setLiveCountsByTarget((prev) => ({ ...prev, [targetKey]: activeCount }));
        onCommentCountChange?.({
          itemId: item.id,
          targetType: targetTypeArg,
          targetId: targetIdArg,
          count: activeCount,
        });
      }
    } catch (e) {
      console.error('Failed to load comments', e);
    } finally {
      setLoading(false);
    }
  };

  const fetchGroupMembers = async () => {
    if (!activeGroupId) return;
    try {
      const res = await apiFetch(`/api/comments/group-members/${activeGroupId}`);
      if (res.ok) {
        const data = await res.json();
        setGroupMembers(data.members || []);
      }
    } catch (err) {
      console.error('Load group members failed', err);
    }
  };

  useEffect(() => {
    if (isOpen && item && activeGroupId && commentTargetId) {
      fetchComments(commentTargetType, commentTargetId);
      setReplyingTo(null);
      setEditingCommentId(null);
    }
  }, [isOpen, item?.id, activeGroupId, commentTargetType, commentTargetId]);

  useEffect(() => {
    if (isOpen && activeGroupId) {
      fetchGroupMembers();
    }
  }, [isOpen, activeGroupId]);

  // Scroll to and highlight targeted comment from notifications
  useEffect(() => {
    if (!highlightCommentId || comments.length === 0) return;
    const timer = setTimeout(() => {
      const el = document.getElementById(`comment-${highlightCommentId}`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }, 200);
    return () => clearTimeout(timer);
  }, [highlightCommentId, comments]);

  if (!isOpen || !item) return null;

  // Handle typing & @mentions
  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    setText(val);

    const cursorPos = e.target.selectionStart || 0;
    const textBeforeCursor = val.slice(0, cursorPos);
    const lastAt = textBeforeCursor.lastIndexOf('@');

    if (lastAt !== -1 && !textBeforeCursor.slice(lastAt).includes(' ')) {
      const query = textBeforeCursor.slice(lastAt + 1).toLowerCase();
      setMentionFilter(query);
      setShowMentionSuggestions(true);
    } else {
      setShowMentionSuggestions(false);
    }
  };

  const insertMention = (username: string) => {
    const cursorPos = inputRef.current?.selectionStart || 0;
    const textBefore = text.slice(0, cursorPos);
    const lastAt = textBefore.lastIndexOf('@');
    const newText = textBefore.slice(0, lastAt) + `@${username} ` + text.slice(cursorPos);
    setText(newText);
    setShowMentionSuggestions(false);
    inputRef.current?.focus();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!text.trim()) return;

    try {
      const res = await apiFetch('/api/comments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetType: commentTargetType,
          targetId: commentTargetId,
          groupId: activeGroupId,
          text: text.trim(),
          parentId: replyingTo ? replyingTo.id : null,
        }),
      });

      if (res.ok) {
        setText('');
        setReplyingTo(null);
        fetchComments(commentTargetType, commentTargetId);
      } else {
        const err = await res.json().catch(() => ({}));
        toast(err.error || 'Could not post comment. Please try again.', 'error');
      }
    } catch (err) {
      console.error('Failed to post comment', err);
      toast('Could not post comment. Please try again.', 'error');
    }
  };

  const handleEditSubmit = async (commentId: string) => {
    if (!editText.trim()) return;
    try {
      const res = await apiFetch(`/api/comments/${commentId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: editText.trim() }),
      });
      if (res.ok) {
        setEditingCommentId(null);
        fetchComments(commentTargetType, commentTargetId);
      }
    } catch (err) {
      console.error('Edit comment failed', err);
      toast('Could not edit the comment. Please try again.', 'error');
    }
  };

  const handleDeleteComment = async (commentId: string) => {
    try {
      const res = await apiFetch(`/api/comments/${commentId}`, { method: 'DELETE' });
      if (res.ok) {
        fetchComments(commentTargetType, commentTargetId);
      } else {
        toast('Could not delete the comment. Please try again.', 'error');
      }
    } catch (err) {
      console.error('Delete comment failed', err);
      toast('Could not delete the comment. Please try again.', 'error');
    }
  };

  const activeFileNoun = activeFile ? getMediaNoun(activeFile) : 'Photo';

  const fileCountsSum = postFiles.reduce((sum, f) => {
    const key = `file:${f.id}`;
    return sum + (key in liveCountsByTarget ? liveCountsByTarget[key] : f.commentsCount || 0);
  }, 0);

  const memoryFallbackCount =
    item.type === 'single_post' && typeof item.memoryCommentsCount === 'number'
      ? item.memoryCommentsCount
      : Math.max(0, (item.commentsCount || 0) - fileCountsSum);

  const memoryTabCount =
    `post:${item.id}` in liveCountsByTarget
      ? liveCountsByTarget[`post:${item.id}`]
      : memoryFallbackCount;

  const activeFileTabCount = activeFile
    ? `file:${activeFile.id}` in liveCountsByTarget
      ? liveCountsByTarget[`file:${activeFile.id}`]
      : activeFile.commentsCount || 0
    : fileCountsSum;

  // Group comments into root threads
  const rootComments = comments.filter((c) => !c.parentId);
  const repliesByParent: Record<string, CommentItem[]> = {};
  for (const c of comments) {
    if (c.parentId) {
      if (!repliesByParent[c.parentId]) repliesByParent[c.parentId] = [];
      repliesByParent[c.parentId].push(c);
    }
  }

  const showEveryone = 'everyone'.startsWith(mentionFilter);
  const filteredMembers = groupMembers.filter((m) => {
    const dName = m.displayName || (m as any).display_name || m.username || '';
    const uName = m.username || '';
    return uName.toLowerCase().includes(mentionFilter) || dName.toLowerCase().includes(mentionFilter);
  });

  return (
    <div
      className="scrim z-[80] !p-0 sm:!p-4 !items-end sm:!items-center"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full sm:max-w-lg bg-[var(--bg-card)] border-t sm:border border-[var(--border-color)] rounded-t-3xl sm:rounded-[26px] shadow-[0_24px_60px_-28px_rgba(0,0,0,0.85)] flex flex-col max-h-[88dvh] h-[78dvh] sm:h-[75vh] overflow-hidden pb-[env(safe-area-inset-bottom,0px)] sm:pb-0">
        {/* Grab bar affordance for mobile */}
        <div className="w-10 h-1 bg-[var(--border-color)] rounded-full mx-auto my-2 sm:hidden" />

        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3 border-b border-[var(--border-color)]">
          <div className="min-w-0">
            <h3 className="font-display font-bold text-sm text-[var(--text-primary)] truncate">
              {activeFile ? `${activeFileNoun} #${activeFileIndex + 1} Conversation` : 'Circle Conversation'}
            </h3>
            <span className="text-[11px] text-[var(--accent-coral)]">
              {activeGroupId ? 'Private to this circle placement' : 'No circle selected'}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close comments"
            className="w-8 h-8 rounded-full flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface)] transition shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Multi-photo scope switcher: Whole Memory vs Individual Photo */}
        {activeGroupId && hasMultiplePhotos && (
          <div className="px-4 py-2.5 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/45 space-y-2">
            <div className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-color)]">
              <button
                type="button"
                onClick={() => setSelectedFileId(null)}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition whitespace-nowrap cursor-pointer ${
                  !activeFile
                    ? 'bg-[var(--bg-card)] text-[var(--text-primary)] shadow-xs border border-[var(--border-subtle)]'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                Whole Memory ({formatCount(memoryTabCount)})
              </button>
              <button
                type="button"
                onClick={() => {
                  if (!activeFile && postFiles[0]) {
                    setSelectedFileId(postFiles[0].id);
                  }
                }}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition whitespace-nowrap cursor-pointer ${
                  activeFile
                    ? 'bg-[var(--accent-coral)] text-white shadow-xs'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                {activeFile
                  ? `${activeFileNoun} #${activeFileIndex + 1} (${formatCount(activeFileTabCount)})`
                  : `By Photo (${formatCount(fileCountsSum)})`}
              </button>
            </div>

            {activeFile && (
              <div className="flex items-center justify-between gap-2.5 px-2.5 py-1.5 rounded-xl bg-[var(--bg-card)] border border-[var(--border-subtle)]">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-9 h-9 rounded-lg overflow-hidden bg-neutral-900 border border-[var(--border-color)] shrink-0 flex items-center justify-center">
                    {isAudioMedia(activeFile) ? (
                      <Music className="w-4 h-4 text-amber-400" />
                    ) : isPdfMedia(activeFile) ? (
                      <FileText className="w-4 h-4 text-rose-300" />
                    ) : isHtmlMedia(activeFile) ? (
                      <FileCode2 className="w-4 h-4 text-sky-300" />
                    ) : isVideoMedia(activeFile) && !getVideoPosterUrl(activeFile) ? (
                      <Film className="w-4 h-4 text-amber-400" />
                    ) : (
                      <img
                        src={
                          isVideoMedia(activeFile)
                            ? getVideoPosterUrl(activeFile)
                            : activeFile.thumbUrl || activeFile.viewUrl
                        }
                        alt={`${activeFileNoun} #${activeFileIndex + 1}`}
                        className="w-full h-full object-cover"
                      />
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-[var(--text-primary)] truncate">
                      {activeFileNoun} #{activeFileIndex + 1} of {postFiles.length}
                    </p>
                    <p className="text-[10.5px] text-[var(--text-muted)] truncate">
                      Comments here appear only on this item
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    aria-label="Previous photo"
                    title="Previous photo"
                    onClick={() => {
                      const prevIdx = (activeFileIndex - 1 + postFiles.length) % postFiles.length;
                      setSelectedFileId(postFiles[prevIdx].id);
                    }}
                    className="w-7 h-7 rounded-lg flex items-center justify-center bg-[var(--bg-surface)] hover:bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition cursor-pointer"
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label="Next photo"
                    title="Next photo"
                    onClick={() => {
                      const nextIdx = (activeFileIndex + 1) % postFiles.length;
                      setSelectedFileId(postFiles[nextIdx].id);
                    }}
                    className="w-7 h-7 rounded-lg flex items-center justify-center bg-[var(--bg-surface)] hover:bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition cursor-pointer"
                  >
                    <ChevronRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {!activeGroupId ? (
          <div className="flex-1 flex flex-col items-center justify-center p-6 text-center">
            <p className="text-xs text-[var(--text-secondary)] max-w-xs leading-relaxed">
              This memory hasn't been placed in a circle yet. Use <strong>"Share to a group"</strong> on the memory card to share it into a circle first.
            </p>
          </div>
        ) : (
          <>
            {/* Reaction quick bar */}
            <div className="flex items-center justify-center gap-2 py-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/50">
              <span className="text-[11px] text-[var(--text-muted)] mr-1">React:</span>
              {EMOJIS.map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  onClick={() => onReactionToggle && onReactionToggle(item.id, activeGroupId, emoji)}
                  className="w-8 h-8 flex items-center justify-center hover:scale-125 transition text-base"
                >
                  <ReactionIcon reaction={emoji} className="w-5 h-5" />
                </button>
              ))}
            </div>

            {/* Scrollable Comments List */}
            <div className="flex-1 overflow-y-auto p-4 space-y-3">
              {loading ? (
                <div className="text-center py-8 text-xs text-[var(--text-muted)]">Loading comments...</div>
              ) : rootComments.length === 0 ? (
                <div className="text-center py-12 text-xs text-[var(--text-muted)]">
                  {activeFile
                    ? `No comments on ${activeFileNoun} #${activeFileIndex + 1} yet. Be the first to comment!`
                    : 'No comments in this circle yet. Start the conversation!'}
                </div>
              ) : (
            rootComments.map((comment) => (
              <div key={comment.id} className="space-y-2">
                {/* Root Comment */}
                <div
                  id={`comment-${comment.id}`}
                  className={`p-2.5 rounded-xl text-xs border transition-all duration-300 ${
                    comment.id === highlightCommentId
                      ? 'bg-amber-500/15 border-amber-400 ring-2 ring-amber-400 shadow-md shadow-amber-500/20'
                      : 'bg-[var(--bg-surface)] border-[var(--border-subtle)]'
                  } ${comment.isDeleted ? 'opacity-50 italic' : ''}`}
                >
                  <div className="flex items-center justify-between mb-1">
                    <div className="flex items-center gap-1.5">
                      <Avatar
                        name={comment.author.displayName}
                        color={comment.author.avatarColor}
                        src={comment.author.avatarUrl}
                        size={20}
                        className="shadow-2xs"
                      />
                      <span className="font-bold text-[var(--text-primary)]">
                        {comment.author.displayName}
                      </span>
                      <span className="text-[10px] text-[var(--text-muted)]">
                        @{comment.author.username}
                      </span>
                    </div>

                    <div className="flex items-center gap-1">
                      <span className="text-[10px] text-[var(--text-muted)]">
                        {new Date(comment.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </span>
                      {comment.canEdit && !comment.isDeleted && (
                        <button
                          onClick={() => {
                            setEditingCommentId(comment.id);
                            setEditText(comment.text);
                          }}
                          className="p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        >
                          <Edit2 className="w-3 h-3" />
                        </button>
                      )}
                      {comment.canDelete && !comment.isDeleted && (
                        <button
                          onClick={() => handleDeleteComment(comment.id)}
                          className="p-1 text-[var(--text-muted)] hover:text-rose-400"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  </div>

                  {editingCommentId === comment.id ? (
                    <div className="mt-2 flex items-center gap-2">
                      <input
                        type="text"
                        value={editText}
                        onChange={(e) => setEditText(e.target.value)}
                        className="flex-1 px-2.5 py-1 text-xs rounded-lg bg-[var(--bg-card)] border border-[var(--border-color)] text-[var(--text-primary)]"
                      />
                      <button
                        onClick={() => handleEditSubmit(comment.id)}
                        className="px-2 py-1 bg-emerald-600 text-white rounded text-xs"
                      >
                        <Check className="w-3 h-3" />
                      </button>
                      <button
                        onClick={() => setEditingCommentId(null)}
                        className="px-2 py-1 bg-[var(--bg-surface)] hover:bg-[var(--bg-surface-elevated)] border border-[var(--border-color)] text-[var(--text-secondary)] rounded text-xs"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <p className="text-[var(--text-primary)] leading-relaxed">{comment.text}</p>
                  )}

                  {!comment.isDeleted && (
                    <button
                      onClick={() => {
                        setReplyingTo(comment);
                        inputRef.current?.focus();
                      }}
                      className="mt-1 text-[11px] font-medium text-[var(--accent-coral)] hover:underline flex items-center gap-1"
                    >
                      <CornerDownRight className="w-3 h-3" /> Reply
                    </button>
                  )}
                </div>

                {/* Threaded Replies */}
                {repliesByParent[comment.id]?.map((reply) => (
                  <div key={reply.id} className="ml-5 pl-2.5 border-l-2 border-[var(--border-color)] space-y-1">
                    <div
                      id={`comment-${reply.id}`}
                      className={`p-2 rounded-xl text-xs transition-all duration-300 ${
                        reply.id === highlightCommentId
                          ? 'bg-amber-500/15 border border-amber-400 ring-2 ring-amber-400 shadow-md shadow-amber-500/20'
                          : 'bg-[var(--bg-surface-elevated)]'
                      } ${reply.isDeleted ? 'opacity-50 italic' : ''}`}
                    >
                      <div className="flex items-center justify-between mb-1">
                        <div className="flex items-center gap-1.5">
                          <span className="font-bold text-[var(--text-primary)]">
                            {reply.author.displayName}
                          </span>
                          <span className="text-[10px] text-[var(--text-muted)]">
                            @{reply.author.username}
                          </span>
                        </div>
                        {reply.canDelete && !reply.isDeleted && (
                          <button
                            onClick={() => handleDeleteComment(reply.id)}
                            className="p-1 text-[var(--text-muted)] hover:text-rose-400"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                      <p className="text-[var(--text-primary)] leading-relaxed">{reply.text}</p>
                    </div>
                  </div>
                ))}
              </div>
            ))
          )}
        </div>

        {/* Input Bar & Mentions Suggestions */}
        <div className="relative p-3 border-t border-[var(--border-color)] bg-[var(--bg-card)]">
          {/* @mention autocomplete popup */}
          {showMentionSuggestions && (showEveryone || filteredMembers.length > 0) && (
            <div className="absolute bottom-full left-3 right-3 mb-2 max-h-36 overflow-y-auto bg-[var(--bg-surface-elevated)] border border-[var(--border-color)] rounded-xl shadow-xl p-1 z-30">
              <span className="text-[10px] uppercase font-bold text-[var(--text-muted)] px-2 py-0.5 block">
                Members in this circle
              </span>
              {showEveryone && (
                <button
                  type="button"
                  onClick={() => insertMention('everyone')}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-left hover:bg-[var(--bg-card)] text-xs text-[var(--text-primary)]"
                >
                  <span className="w-4 h-4 rounded-full bg-amber-500 text-neutral-950 flex items-center justify-center text-[9px] font-bold">@</span>
                  <span className="font-semibold">everyone</span>
                  <span className="text-[10px] text-[var(--text-muted)]">Notify all members of this circle</span>
                </button>
              )}
              {filteredMembers.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => insertMention(m.username)}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-left hover:bg-[var(--bg-card)] text-xs text-[var(--text-primary)]"
                >
                  <Avatar name={m.displayName} color={m.avatarColor} src={m.avatarUrl} size={16} />
                  <span className="font-semibold">{m.displayName}</span>
                  <span className="text-[10px] text-[var(--text-muted)] font-mono">@{m.username}</span>
                </button>
              ))}
            </div>
          )}

          {replyingTo && (
            <div className="flex items-center justify-between mb-1.5 px-2 py-1 rounded bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)]">
              <span>Replying to <strong>@{replyingTo.author.username}</strong></span>
              <button onClick={() => setReplyingTo(null)} className="text-[var(--text-muted)] hover:text-white">
                <X className="w-3 h-3" />
              </button>
            </div>
          )}

          <form onSubmit={handleSubmit} className="flex items-center gap-2">
            <input
              ref={inputRef}
              type="text"
              value={text}
              onChange={handleInputChange}
              placeholder={
                activeFile
                  ? `Comment on ${activeFileNoun} #${activeFileIndex + 1}... (use @ to mention)`
                  : 'Add a comment... (use @ to mention friends or @everyone)'
              }
              className="flex-1 px-3 py-2 text-xs rounded-xl bg-[var(--bg-surface)] border border-[var(--border-color)] text-[var(--text-primary)] placeholder-[var(--text-muted)] focus:outline-hidden"
            />
            <button
              type="submit"
              disabled={!text.trim()}
              aria-label="Send comment"
              className="p-2 rounded-xl bg-[var(--accent-coral)] hover:opacity-90 disabled:opacity-40 text-white transition playful-btn shrink-0"
            >
              <Send className="w-4 h-4" />
            </button>
          </form>
        </div>
        </>
      )}
      </div>
    </div>
  );
};