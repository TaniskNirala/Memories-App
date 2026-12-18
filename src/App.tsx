import React, { useState, useEffect, useMemo, useRef, useCallback, useDeferredValue } from 'react';
import { AuthProvider, useAuth, apiFetch } from './context/AuthContext.tsx';
import { ThemeProvider, useTheme } from './context/ThemeContext.tsx';
import { Header } from './components/Header.tsx';
import { BottomNav } from './components/BottomNav.tsx';
import { SideNav } from './components/SideNav.tsx';
import { HeroRail } from './components/HeroRail.tsx';
import { TimelineFeed } from './components/TimelineFeed.tsx';
import { FeedSearchBar, FeedFilterState } from './components/FeedSearchBar.tsx';
import { AuthScreen } from './components/AuthScreen.tsx';
import { PendingApprovalScreen } from './components/PendingApprovalScreen.tsx';
import { PendingReferencesBanner } from './components/PendingReferencesBanner.tsx';
import { EventsPage } from './components/EventsPage.tsx';
import { CirclesPage } from './components/CirclesPage.tsx';
import { CommandPalette, PaletteAction } from './components/CommandPalette.tsx';
import { OfflineIndicator } from './components/OfflineIndicator.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { FeedItem, Group, NotificationItem, PostFile } from './types/index.ts';
import type { TransferItemsResult } from './components/MoveCopyItemModal.tsx';
import { RefreshCw, Upload, AlertTriangle } from 'lucide-react';
import { Avatar, Modal, PageHero } from './components/ui/kit.tsx';
import { FeedbackProvider, useFeedback } from './components/ui/Feedback.tsx';
import { accentFromName, greeting } from './lib/format.ts';
import { lazyNamed } from './lib/lazyNamed.tsx';
// Heavy screens/modals are code-split so the first page load stays small.
const UploadModal = lazyNamed(() => import('./components/UploadModal.tsx'), 'UploadModal');
const MediaViewerModal = lazyNamed(() => import('./components/MediaViewerModal.tsx'), 'MediaViewerModal');
const CommentsDrawer = lazyNamed(() => import('./components/CommentsDrawer.tsx'), 'CommentsDrawer');
const CollectionDetailModal = lazyNamed(() => import('./components/CollectionDetailModal.tsx'), 'CollectionDetailModal');
const GroupManagementModal = lazyNamed(() => import('./components/GroupManagementModal.tsx'), 'GroupManagementModal');
const SharePlacementModal = lazyNamed(() => import('./components/SharePlacementModal.tsx'), 'SharePlacementModal');
const ProposeCollectionModal = lazyNamed(() => import('./components/ProposeCollectionModal.tsx'), 'ProposeCollectionModal');
const TrashView = lazyNamed(() => import('./components/TrashView.tsx'), 'TrashView');
const ProfilePage = lazyNamed(() => import('./components/ProfilePage.tsx'), 'ProfilePage');
const AdminPanel = lazyNamed(() => import('./components/AdminPanel.tsx'), 'AdminPanel');
const DuplicateCleanerModal = lazyNamed(() => import('./components/DuplicateCleanerModal.tsx'), 'DuplicateCleanerModal');

/* ---------------------------------------------------------------------------
   Hero band: the "where am I" moment at the top of the timeline
   --------------------------------------------------------------------------- */

const MainContent: React.FC = () => {
  const { user, loading, isPending, isAdmin } = useAuth();
  const { toggleTheme } = useTheme();
  const { toast } = useFeedback();

  // Navigation tab
  const [currentTab, setCurrentTab] = useState<'feed' | 'collections' | 'groups' | 'admin' | 'trash' | 'profile'>('feed');
  const centerScrollRef = useRef<HTMLDivElement>(null);

  // Circle deletion modal state
  const [circleToDelete, setCircleToDelete] = useState<Group | null>(null);
  const [deleteCircleLoading, setDeleteCircleLoading] = useState(false);

  // Guard against non-admin users ever accessing or lingering on admin tab
  useEffect(() => {
    if (!isAdmin && currentTab === 'admin') {
      setCurrentTab('feed');
    }
  }, [user?.id, isAdmin, currentTab]);

  // Feed state
  const [feedItems, setFeedItems] = useState<FeedItem[]>([]);
  const [feedLoading, setFeedLoading] = useState(false);
  const [feedCursor, setFeedCursor] = useState<string | null>(null);
  const [hasMoreFeed, setHasMoreFeed] = useState(false);

  // Group filter selected on Left Circle Rail
  const [selectedGroupId, setSelectedGroupId] = useState<string | undefined>(undefined);
  const [groups, setGroups] = useState<Group[]>([]);

  useEffect(() => {
    if (centerScrollRef.current) {
      centerScrollRef.current.scrollTop = 0;
    }
    if (typeof window !== 'undefined' && window.innerWidth < 1024) {
      window.scrollTo({ top: 0 });
    }
  }, [currentTab, selectedGroupId]);

  // Modals state
  const [isUploadOpen, setIsUploadOpen] = useState(false);
  const [dragUploadFiles, setDragUploadFiles] = useState<File[]>([]);
  const [isWindowDragging, setIsWindowDragging] = useState(false);
  const [isGroupsModalOpen, setIsGroupsModalOpen] = useState(false);
  const [isCreateGroupMode, setIsCreateGroupMode] = useState(false);
  const [manageGroupId, setManageGroupId] = useState<string | undefined>(undefined);
  const [isProposeModalOpen, setIsProposeModalOpen] = useState(false);
  const [viewerItem, setViewerItem] = useState<FeedItem | null>(null);
  const [viewerIndex, setViewerIndex] = useState(0);
  const [viewerMode, setViewerMode] = useState<'grid' | 'expanded'>('expanded');
  const [commentsItem, setCommentsItem] = useState<FeedItem | null>(null);
  const [commentsGroupId, setCommentsGroupId] = useState<string | undefined>(undefined);
  const [commentsFileId, setCommentsFileId] = useState<string | null>(null);
  const [highlightCommentId, setHighlightCommentId] = useState<string | undefined>(undefined);
  const [shareItem, setShareItem] = useState<FeedItem | null>(null);
  const [activeCollectionId, setActiveCollectionId] = useState<string | null>(null);
  const [isDuplicatesModalOpen, setIsDuplicatesModalOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);

  // Search & filter state
  const initialFeedFilters: FeedFilterState = {
    searchQuery: '',
    contributorId: 'all',
    tag: 'all',
    startDate: '',
    endDate: '',
  };
  const [feedFilters, setFeedFilters] = useState<FeedFilterState>(initialFeedFilters);
  const deferredSearchQuery = useDeferredValue(feedFilters.searchQuery);

  // Filtered feed items based on search query, contributor, tag, and date range
  const filteredFeedItems = useMemo(() => {
    const q = deferredSearchQuery.trim().toLowerCase();
    return feedItems.filter((item) => {
      // 1. Text Search Query
      if (q) {
        const caption = (item.type === 'single_post' ? item.caption : `${item.title} ${item.description || ''}`).toLowerCase();
        const author = item.type === 'single_post' ? item.owner : item.creator;
        const authorName = (author?.displayName || '').toLowerCase();
        const authorUsername = (author?.username || '').toLowerCase();
        const groupPlacements = (item.placements || []).map((p) => p.groupName.toLowerCase()).join(' ');

        const matchesQuery =
          caption.includes(q) ||
          authorName.includes(q) ||
          authorUsername.includes(q) ||
          groupPlacements.includes(q);

        if (!matchesQuery) return false;
      }

      // 2. Contributor Filter
      if (feedFilters.contributorId && feedFilters.contributorId !== 'all') {
        const author = item.type === 'single_post' ? item.owner : item.creator;
        if (!author || author.id !== feedFilters.contributorId) {
          return false;
        }
      }

      // 3. Tag Filter
      if (feedFilters.tag && feedFilters.tag !== 'all') {
        const targetTag = feedFilters.tag.toLowerCase();
        const cleanTag = targetTag.replace(/^#/, '');
        const text = (item.type === 'single_post' ? item.caption : `${item.title} ${item.description || ''}`).toLowerCase();
        const groupPlacements = (item.placements || []).map((p) => p.groupName.toLowerCase());

        const matchesHashtag = text.includes(`#${cleanTag}`) || text.includes(cleanTag);
        const matchesGroup = groupPlacements.some((g) => g.includes(cleanTag));

        if (!matchesHashtag && !matchesGroup) {
          return false;
        }
      }

      // 4. Date Range Filter
      const rawDate = item.type === 'single_post' ? (item.takenAt || item.sortDate) : (item.eventDate || item.sortDate);
      if (rawDate && (feedFilters.startDate || feedFilters.endDate)) {
        const itemDate = new Date(rawDate);
        if (!isNaN(itemDate.getTime())) {
          if (feedFilters.startDate) {
            const start = new Date(feedFilters.startDate);
            start.setHours(0, 0, 0, 0);
            if (itemDate < start) return false;
          }
          if (feedFilters.endDate) {
            const end = new Date(feedFilters.endDate);
            end.setHours(23, 59, 59, 999);
            if (itemDate > end) return false;
          }
        }
      }

      return true;
    });
  }, [feedItems, deferredSearchQuery, feedFilters.contributorId, feedFilters.tag, feedFilters.startDate, feedFilters.endDate]);

  const isFiltersActive = Boolean(
    feedFilters.searchQuery.trim() ||
    (feedFilters.contributorId && feedFilters.contributorId !== 'all') ||
    (feedFilters.tag && feedFilters.tag !== 'all') ||
    feedFilters.startDate ||
    feedFilters.endDate
  );

  const handleOpenViewer = useCallback((item: FeedItem, initialIndex: number = 0, initialMode?: 'grid' | 'expanded') => {
    setViewerItem(item);
    setViewerIndex(initialIndex);
    if (initialMode) {
      setViewerMode(initialMode);
    } else if (item.type === 'single_post' && item.files.length > 1) {
      setViewerMode('grid');
    } else {
      setViewerMode('expanded');
    }
  }, []);

  const handleOpenComments = useCallback((item: FeedItem, file?: PostFile | null) => {
    setCommentsGroupId(
      selectedGroupId || item.activeGroupId || item.placements?.[0]?.groupId
    );
    setCommentsFileId(file?.id ?? null);
    setHighlightCommentId(undefined);
    setCommentsItem(item);
  }, [selectedGroupId]);

  const handleOpenCollection = useCallback((colId: string) => {
    setActiveCollectionId(colId);
  }, []);

  const handleOpenUploadModal = useCallback(() => {
    setIsUploadOpen(true);
  }, []);

  const handleResetFilters = useCallback(() => {
    setFeedFilters({
      searchQuery: '',
      contributorId: 'all',
      tag: 'all',
      startDate: '',
      endDate: '',
    });
  }, []);

  // Fetch circles/groups
  const fetchGroups = async () => {
    if (!user || isPending) return;
    try {
      const res = await apiFetch('/api/groups');
      if (res.ok) {
        const data = await res.json();
        setGroups(data.groups || []);
      }
    } catch (e) {
      console.error('Failed to fetch groups', e);
    }
  };

  // Fetch feed
  const fetchFeed = async (reset: boolean = false) => {
    if (!user || isPending) return;
    setFeedLoading(true);

    try {
      const params = new URLSearchParams();
      if (selectedGroupId) params.append('groupId', selectedGroupId);
      if (!reset && feedCursor) params.append('cursor', feedCursor);
      params.append('limit', '25');

      const res = await apiFetch(`/api/feed?${params.toString()}`);
      if (res.ok) {
        const data = await res.json();
        if (reset) {
          setFeedItems(data.items || []);
        } else {
          setFeedItems((prev) => [...prev, ...(data.items || [])]);
        }
        setFeedCursor(data.nextCursor);
        setHasMoreFeed(Boolean(data.nextCursor));
      }
    } catch (e) {
      console.error('Failed to fetch feed', e);
    } finally {
      setFeedLoading(false);
    }
  };

  // Refresh feed and circle member avatars when user's profile photo/name/color changes
  useEffect(() => {
    if (user && !isPending) {
      fetchGroups();
      fetchFeed(true);
    }
  }, [user?.id, user?.avatarUrl, user?.avatarColor, user?.displayName, isPending, selectedGroupId]);

  // Global drag-and-drop support: dragging files into window initiates upload
  useEffect(() => {
    let counter = 0;

    const handleWindowDragEnter = (e: DragEvent) => {
      e.preventDefault();
      if (e.dataTransfer?.types?.includes('Files')) {
        counter++;
        setIsWindowDragging(true);
      }
    };

    const handleWindowDragLeave = (e: DragEvent) => {
      e.preventDefault();
      counter--;
      if (counter <= 0) {
        counter = 0;
        setIsWindowDragging(false);
      }
    };

    const handleWindowDragOver = (e: DragEvent) => {
      e.preventDefault();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = 'copy';
      }
    };

    const handleWindowDrop = (e: DragEvent) => {
      e.preventDefault();
      counter = 0;
      setIsWindowDragging(false);

      if (!user || isPending) return;

      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        const filesArray = Array.from(e.dataTransfer.files).filter(
          (f) => f.type.startsWith('image/') || f.type.startsWith('video/') || f.type.startsWith('audio/')
        );
        if (filesArray.length > 0) {
          setDragUploadFiles(filesArray);
          setIsUploadOpen(true);
        }
      }
    };

    window.addEventListener('dragenter', handleWindowDragEnter);
    window.addEventListener('dragleave', handleWindowDragLeave);
    window.addEventListener('dragover', handleWindowDragOver);
    window.addEventListener('drop', handleWindowDrop);

    return () => {
      window.removeEventListener('dragenter', handleWindowDragEnter);
      window.removeEventListener('dragleave', handleWindowDragLeave);
      window.removeEventListener('dragover', handleWindowDragOver);
      window.removeEventListener('drop', handleWindowDrop);
    };
  }, [user, isPending]);

  const handleDeleteCircle = async () => {
    if (!circleToDelete) return;
    setDeleteCircleLoading(true);
    try {
      const res = await apiFetch(`/api/groups/${circleToDelete.id}`, { method: 'DELETE' });
      if (res.ok) {
        if (selectedGroupId === circleToDelete.id) {
          setSelectedGroupId(undefined);
        }
        setCircleToDelete(null);
        fetchGroups();
        fetchFeed(true);
      }
    } catch (e) {
      console.error('Failed to delete circle', e);
    } finally {
      setDeleteCircleLoading(false);
    }
  };

  // ⌘K / Ctrl-K opens the command palette
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const selectedGroup = groups.find((g) => g.id === selectedGroupId);

  // Opening a password-reset link while another account is signed in on this
  // device must show the reset screen instead of silently ignoring the link.
  const hasUrlResetToken = (() => {
    try {
      return Boolean(
        /(?:^|[#?&])token=([A-Za-z0-9_-]+)/.test(window.location.hash) ||
          /(?:^|[#?&])token=([A-Za-z0-9_-]+)/.test(window.location.search)
      );
    } catch {
      return false;
    }
  })();
  const [forcingResetScreen, setForcingResetScreen] = useState(hasUrlResetToken);

  useEffect(() => {
    const checkHash = () => {
      try {
        const hasTok = Boolean(
          /(?:^|[#?&])token=([A-Za-z0-9_-]+)/.test(window.location.hash) ||
            /(?:^|[#?&])token=([A-Za-z0-9_-]+)/.test(window.location.search)
        );
        setForcingResetScreen(hasTok);
      } catch {
        // location access can throw in sandboxed contexts; just skip the reset-link check
      }
    };
    window.addEventListener('hashchange', checkHash);
    window.addEventListener('popstate', checkHash);
    return () => {
      window.removeEventListener('hashchange', checkHash);
      window.removeEventListener('popstate', checkHash);
    };
  }, []);

  // NOTE: all hooks must be declared above the early returns below (React error #310).
  // Handle direct sharing from timeline card dropdown.
  // Plain function (not useCallback) so it always sees the current fetchFeed / user / group state.
  const handleDirectShare = async (itemId: string, itemType: 'post' | 'album', targetGroupId: string) => {
    try {
      const res = await apiFetch('/api/placements/bunch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          itemIds: [itemId],
          itemType,
          groupIds: [targetGroupId],
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await fetchFeed(true);
    } catch (e) {
      console.error('Share to group failed', e);
      toast('Could not share to that circle. Please try again.', 'error');
    }
  };

  const contributorsCount = useMemo(
    () => new Set(feedItems.map((i) => (i.type === 'single_post' ? i.owner.id : i.creator.id))).size,
    [feedItems]
  );

  if (loading) {
    return (
      <div className="app-shell items-center justify-center gap-3">
        <img src="/icon.svg" alt="" className="h-12 w-12 rounded-2xl shadow-[0_14px_30px_-18px_rgba(249,101,95,0.9)]" />
        <span className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.16em] text-[var(--text-muted)]">
          <RefreshCw className="h-3.5 w-3.5 animate-spin" /> opening nest
        </span>
      </div>
    );
  }

  if (!user || forcingResetScreen) {
    return <AuthScreen onResetComplete={() => setForcingResetScreen(false)} />;
  }

  if (isPending) {
    return (
      <div className="app-shell">
        <Header />
        <PendingApprovalScreen />
        <OfflineIndicator />
      </div>
    );
  }

  const handleDeletePost = async (postId: string, permanent: boolean = false) => {
    try {
      const res = await apiFetch(`/api/posts/${postId}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ permanent }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      fetchFeed(true);
    } catch (e) {
      console.error('Delete post failed', e);
      toast('Could not delete the post. Please try again.', 'error');
    }
  };

  const handleDeleteSinglePhoto = async (postId: string, fileId: string) => {
    try {
      const res = await apiFetch(`/api/posts/${postId}/files/${fileId}`, {
        method: 'DELETE',
      });
      if (res.ok) {
        const data = await res.json();
        if (data.postDeleted) {
          setFeedItems((prev) => prev.filter((item) => item.id !== postId));
          setViewerItem(null);
        } else {
          // Update feed item's files in-place
          setFeedItems((prev) =>
            prev.map((item) => {
              if (item.id === postId && item.type === 'single_post') {
                return {
                  ...item,
                  files: item.files.filter((f) => f.id !== fileId),
                };
              }
              return item;
            })
          );
          // If the viewer is currently open on this post, update viewerItem
          setViewerItem((prev) => {
            if (!prev || prev.id !== postId || prev.type !== 'single_post') return prev;
            const updatedFiles = prev.files.filter((f) => f.id !== fileId);
            return {
              ...prev,
              files: updatedFiles,
            };
          });
        }
        // Background refresh feed to ensure server state is completely in sync
        fetchFeed(false);
      }
    } catch (e) {
      console.error('Failed to delete single photo', e);
    }
  };

  const handlePhotoUpdated = (postId: string, updatedFile: any) => {
    setFeedItems((prev) =>
      prev.map((item) => {
        if (item.id === postId && item.type === 'single_post') {
          return {
            ...item,
            files: item.files.map((f) => (f.id === updatedFile.id ? updatedFile : f)),
          };
        }
        return item;
      })
    );
    setViewerItem((prev) => {
      if (!prev || prev.id !== postId || prev.type !== 'single_post') return prev;
      return {
        ...prev,
        files: prev.files.map((f) => (f.id === updatedFile.id ? updatedFile : f)),
      };
    });
    fetchFeed(false);
  };

  const handleItemsTransferred = (result: TransferItemsResult) => {
    if (result.sourcePostDeleted) {
      setFeedItems((prev) => prev.filter((entry) => entry.id !== result.sourcePostId));
      setViewerItem((prev) => (prev?.id === result.sourcePostId ? null : prev));
    } else if (result.action === 'move') {
      setFeedItems((prev) =>
        prev.map((entry) =>
          entry.id === result.sourcePostId && entry.type === 'single_post'
            ? { ...entry, files: result.sourceFiles }
            : entry
        )
      );
      setViewerItem((prev) =>
        prev && prev.id === result.sourcePostId && prev.type === 'single_post'
          ? { ...prev, files: result.sourceFiles }
          : prev
      );
    }

    const verb = result.action === 'move' ? 'Moved' : 'Copied';
    const itemWord = result.transferredCount === 1 ? 'item' : 'items';
    const destLabel = result.createdNewPost ? 'a new post' : 'another post';
    toast(`${verb} ${result.transferredCount} ${itemWord} to ${destLabel}`, 'success');
    fetchFeed(true);
  };

  const handleDeleteAlbum = async (albumId: string, permanent: boolean = false) => {
    try {
      const res = await apiFetch(`/api/albums/${albumId}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ permanent }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      fetchFeed(true);
    } catch (e) {
      console.error('Delete album failed', e);
      toast('Could not delete the collection. Please try again.', 'error');
    }
  };

  const handleAdminOverride = async (postId: string, override: string | null) => {
    try {
      const res = await apiFetch(`/api/posts/${postId}/override-visibility`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ override }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      fetchFeed(true);
    } catch (e) {
      console.error('Visibility override failed', e);
      toast('Could not change visibility. Please try again.', 'error');
    }
  };

  const handleNotificationClick = async (notif: NotificationItem) => {
    const link = notif.link || '';
    if (!link) return;

    const [pathPart, queryPart] = link.split('?');
    const params = new URLSearchParams(queryPart || '');
    const groupId = params.get('group') || undefined;
    const commentId = params.get('comment') || undefined;
    const fileId = params.get('file') || undefined;

    // 1. Post target: /post/:id
    const postMatch = pathPart.match(/^\/post\/([a-zA-Z0-9_-]+)/);
    if (postMatch) {
      const postId = postMatch[1];
      setCurrentTab('feed');
      if (groupId) {
        setSelectedGroupId(groupId);
      }

      let targetPost = feedItems.find((f) => f.id === postId);
      if (!targetPost) {
        try {
          const qs = groupId ? `?groupId=${encodeURIComponent(groupId)}` : '';
          const res = await apiFetch(`/api/posts/${postId}${qs}`);
          if (res.ok) {
            const data = await res.json();
            if (data.post) {
              targetPost = {
                type: 'single_post',
                ...data.post,
              };
            }
          }
        } catch (e) {
          console.error('Failed to load notification post', e);
        }
      }

      if (targetPost) {
        if (fileId && targetPost.type === 'single_post') {
          const fileIdx = targetPost.files.findIndex((f) => f.id === fileId);
          handleOpenViewer(targetPost, fileIdx >= 0 ? fileIdx : 0, 'expanded');
        }
        setCommentsGroupId(groupId);
        setCommentsFileId(fileId || null);
        setHighlightCommentId(commentId);
        setCommentsItem(targetPost);
      }
      return;
    }

    // 2. Album target: /album/:id or /collection/:id
    const albumMatch = pathPart.match(/^\/(?:album|collection)\/([a-zA-Z0-9_-]+)/);
    if (albumMatch) {
      const albumId = albumMatch[1];
      if (commentId) {
        let targetAlbum = feedItems.find((f) => f.id === albumId && f.type === 'collection_card');
        if (!targetAlbum) {
          try {
            const res = await apiFetch(`/api/albums/${albumId}`);
            if (res.ok) {
              const data = await res.json();
              if (data.album) {
                targetAlbum = {
                  type: 'collection_card',
                  ...data.album,
                };
              }
            }
          } catch (e) {
            console.error('Failed to load notification album', e);
          }
        }
        if (targetAlbum) {
          setCommentsGroupId(groupId);
          setCommentsFileId(null);
          setHighlightCommentId(commentId);
          setCommentsItem(targetAlbum);
          return;
        }
      }
      setActiveCollectionId(albumId);
      return;
    }

    // 3. Admin: /admin
    if (pathPart === '/admin') {
      if (isAdmin) setCurrentTab('admin');
      return;
    }

    // 4. Groups / circles: /groups or /circles
    if (pathPart === '/groups' || pathPart === '/circles') {
      setIsGroupsModalOpen(true);
      return;
    }

    // 5. Trash: /trash
    if (pathPart === '/trash') {
      setCurrentTab('trash');
      return;
    }

    // Default fallback:
    setCurrentTab('feed');
  };

  return (
    <div className="app-shell text-[var(--text-primary)] pb-[calc(6.5rem+env(safe-area-inset-bottom,0px))] lg:h-dvh lg:overflow-hidden lg:pb-0">
      <Header
        selectedGroupName={selectedGroup?.name}
        onSelectGroup={(gid) => setSelectedGroupId(gid)}
        onNotificationClick={handleNotificationClick}
        onOpenDuplicates={() => setIsDuplicatesModalOpen(true)}
        onOpenPalette={() => setPaletteOpen(true)}
        onOpenProfile={() => setCurrentTab('profile')}
        onOpenAdmin={() => isAdmin && setCurrentTab('admin')}
        onOpenTrash={() => setCurrentTab('trash')}
        onUserSwitched={() => {
          setSelectedGroupId(undefined);
          fetchGroups();
          fetchFeed(true);
        }}
      />

      <div className="page-wrap flex flex-1 items-start gap-6 pt-4 lg:min-h-0 lg:items-stretch lg:overflow-hidden">
        <SideNav
          currentTab={currentTab}
          onSelectTab={(tab) => {
            if (tab === 'admin' && !isAdmin) {
              setCurrentTab('feed');
              return;
            }
            setCurrentTab(tab);
          }}
          onOpenUpload={() => setIsUploadOpen(true)}
          groups={groups}
          selectedGroupId={selectedGroupId}
          onSelectGroup={(gid) => {
            setSelectedGroupId(gid);
            setCurrentTab('feed');
          }}
          onOpenCreateGroup={() => {
            setIsCreateGroupMode(true);
            setIsGroupsModalOpen(true);
          }}
          onOpenGroupsManager={() => {
            setIsCreateGroupMode(false);
            setIsGroupsModalOpen(true);
          }}
          feedCount={feedItems.length}
          eventCount={feedItems.filter((i) => i.type === 'collection_card').length}
        />

        <main className="min-w-0 flex-1 lg:grid lg:min-h-0 lg:grid-cols-[minmax(0,1fr)_236px] lg:items-stretch lg:gap-6 lg:overflow-hidden xl:grid-cols-[minmax(0,1fr)_264px]">
          {/* Feed pages ride a centred column between nav and hero controls */}
          <div
            ref={centerScrollRef}
            className={
              currentTab === 'feed'
                ? 'mx-auto w-full min-w-0 max-w-[880px] lg:h-full lg:overflow-y-auto lg:overscroll-contain lg:pb-8 lg:pr-1'
                : 'min-w-0 lg:col-span-2 lg:h-full lg:overflow-y-auto lg:overscroll-contain lg:pb-8 lg:pr-1'
            }
          >
          {/* Phones keep the greeting inline; desktop moves it to the right rail */}
          {currentTab === 'feed' && (
            <div className="mb-3.5 space-y-2.5 lg:hidden">
              <HeroRail
                compact
                user={user}
                groupsCount={groups.length}
                memories={feedItems.length}
                contributors={contributorsCount}
                selectedGroupName={selectedGroup?.name}
                selectedGroupDescription={selectedGroup?.description}
                selectedGroupMembers={selectedGroup?.members?.length || selectedGroup?.memberCount}
                selectedGroupIconUrl={selectedGroup?.iconUrl}
                selectedGroupBannerUrl={selectedGroup?.bannerUrl}
                selectedGroupCanEditImages={selectedGroup?.canEditImages}
                onEditGroupImages={() => {
                  setIsCreateGroupMode(false);
                  setManageGroupId(selectedGroup?.id);
                  setIsGroupsModalOpen(true);
                }}
                onOpenUpload={handleOpenUploadModal}
                onOpenGroupsManager={() => {
                  setIsCreateGroupMode(false);
                  setManageGroupId(selectedGroup?.id);
                  setIsGroupsModalOpen(true);
                }}
                onClearGroup={() => setSelectedGroupId(undefined)}
              />

              {/* Mobile & tablet horizontal circle switcher */}
              {groups.length > 0 && (
                <div className="scroll-x -mx-1 flex items-center gap-1.5 px-1 py-0.5">
                  <button
                    type="button"
                    onClick={() => setSelectedGroupId(undefined)}
                    className={`chip shrink-0 !py-1.5 !px-3 !text-[11px] ${
                      selectedGroupId === undefined ? 'chip-active' : ''
                    }`}
                  >
                    All circles
                  </button>
                  {groups.map((g) => {
                    const active = selectedGroupId === g.id;
                    return (
                      <button
                        key={g.id}
                        type="button"
                        onClick={() => setSelectedGroupId(g.id)}
                        className={`chip shrink-0 !py-1.5 !px-3 !text-[11px] ${active ? 'chip-active' : ''}`}
                      >
                        {g.iconUrl ? (
                          <Avatar name={g.name} color={accentFromName(g.name)} src={g.iconUrl} size={16} />
                        ) : (
                          <span
                            className="h-1.5 w-1.5 shrink-0 rounded-full"
                            style={{ background: accentFromName(g.name) }}
                          />
                        )}
                        <span className="max-w-[140px] truncate">{g.name}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* TAB: STREAM / TIMELINE */}
          {currentTab === 'feed' && (
            <div className="space-y-4">
              <PendingReferencesBanner onUpdated={() => fetchFeed(true)} />

              <FeedSearchBar
                filters={feedFilters}
                onFilterChange={setFeedFilters}
                onResetFilters={() => setFeedFilters(initialFeedFilters)}
                items={feedItems}
                filteredCount={filteredFeedItems.length}
                totalCount={feedItems.length}
              />

              <TimelineFeed
                items={filteredFeedItems}
                groups={groups}
                selectedGroupId={selectedGroupId}
                onOpenViewer={handleOpenViewer}
                onOpenComments={(item) => setCommentsItem(item)}
                onOpenCollection={(colId) => setActiveCollectionId(colId)}
                onShareToGroup={handleDirectShare}
                onOpenUpload={() => setIsUploadOpen(true)}
                onDeletePost={handleDeletePost}
                onDeleteAlbum={handleDeleteAlbum}
                onMemoryUpdated={() => fetchFeed(true)}
                onItemsTransferred={handleItemsTransferred}
                isFiltered={isFiltersActive}
                onResetFilters={() => setFeedFilters(initialFeedFilters)}
              />

              {hasMoreFeed && (
                <div className="relative pt-2 text-center">
                  <span aria-hidden className="absolute inset-x-10 top-0 h-px bg-[var(--border-subtle)]" />
                  <button onClick={() => fetchFeed(false)} disabled={feedLoading} className="btn btn-soft relative">
                    {feedLoading ? (
                      <>
                        <RefreshCw className="h-3.5 w-3.5 animate-spin" /> Loading earlier memories…
                      </>
                    ) : (
                      'Load earlier memories'
                    )}
                  </button>
                  <p className="mt-2 text-[10px] text-[var(--text-muted)]">Scroll further back into the archive</p>
                  {feedItems.length <= 3 && (
                    <p className="mx-auto mt-1 max-w-xs text-[9.5px] leading-relaxed text-[var(--text-muted)]/70">
                      Tip: drop photos anywhere on the window to add them instantly · press ⌘K for the palette
                    </p>
                  )}
                </div>
              )}
            </div>
          )}

          {/* TAB: EVENTS */}
          {currentTab === 'collections' && (
            <EventsPage
              items={feedItems}
              groups={groups}
              onOpenCollection={(id) => setActiveCollectionId(id)}
              onOpenComments={(item) => setCommentsItem(item)}
              onPropose={() => setIsProposeModalOpen(true)}
              onOpenUpload={() => setIsUploadOpen(true)}
            />
          )}

          {/* TAB: CIRCLES */}
          {currentTab === 'groups' && (
            <CirclesPage
              groups={groups}
              selectedGroupId={selectedGroupId}
              onSelectGroup={(gid) => {
                setSelectedGroupId(gid);
                setCurrentTab('feed');
              }}
              onManage={(gid) => {
                setIsCreateGroupMode(false);
                setManageGroupId(gid);
                setIsGroupsModalOpen(true);
              }}
              onCreate={() => {
                setIsCreateGroupMode(true);
                setIsGroupsModalOpen(true);
              }}
              onRequestDelete={(g) => setCircleToDelete(g)}
            />
          )}

          {/* TAB: ADMIN STUDIO */}
          {currentTab === 'admin' && isAdmin && <AdminPanel />}

          {/* TAB: TRASH BIN */}
          {currentTab === 'trash' && <TrashView onRestored={() => fetchFeed(true)} />}

          {/* TAB: PROFILE & SETTINGS */}
          {currentTab === 'profile' && <ProfilePage />}
          </div>

          {/* Right hand rail — mirrors the nav so the timeline reads centred */}
          {currentTab === 'feed' && (
            <div className="hidden lg:flex lg:h-full lg:min-h-0 lg:flex-col lg:overflow-hidden">
              <HeroRail
                user={user}
                groupsCount={groups.length}
                memories={feedItems.length}
                contributors={contributorsCount}
                selectedGroupName={selectedGroup?.name}
                selectedGroupDescription={selectedGroup?.description}
                selectedGroupMembers={selectedGroup?.members?.length || selectedGroup?.memberCount}
                selectedGroupIconUrl={selectedGroup?.iconUrl}
                selectedGroupBannerUrl={selectedGroup?.bannerUrl}
                selectedGroupCanEditImages={selectedGroup?.canEditImages}
                onEditGroupImages={() => {
                  setIsCreateGroupMode(false);
                  setManageGroupId(selectedGroup?.id);
                  setIsGroupsModalOpen(true);
                }}
                onOpenUpload={handleOpenUploadModal}
                onOpenGroupsManager={() => {
                  setIsCreateGroupMode(false);
                  setManageGroupId(selectedGroup?.id);
                  setIsGroupsModalOpen(true);
                }}
                onClearGroup={() => setSelectedGroupId(undefined)}
              />
            </div>
          )}
        </main>
      </div>

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        groups={groups}
        isAdmin={isAdmin}
        onSearch={(q) => {
          setFeedFilters({ ...initialFeedFilters, searchQuery: q });
          setCurrentTab('feed');
        }}
        run={(action: PaletteAction) => {
          switch (action.kind) {
            case 'tab':
              if (action.tab === 'admin' && !isAdmin) return;
              setCurrentTab(action.tab);
              break;
            case 'group':
              setSelectedGroupId(action.groupId);
              setCurrentTab('feed');
              break;
            case 'upload':
              setIsUploadOpen(true);
              break;
            case 'duplicates':
              setIsDuplicatesModalOpen(true);
              break;
            case 'newEvent':
              setIsProposeModalOpen(true);
              break;
            case 'theme':
              toggleTheme();
              break;
          }
        }}
      />

      <BottomNav
        currentTab={currentTab}
        onSelectTab={(tab) => {
          if (tab === 'admin' && !isAdmin) {
            setCurrentTab('feed');
          } else {
            setCurrentTab(tab);
          }
        }}
        onOpenUpload={() => setIsUploadOpen(true)}
      />

      {/* Modals */}
      <UploadModal
        isOpen={isUploadOpen}
        onClose={() => {
          setIsUploadOpen(false);
          setDragUploadFiles([]);
        }}
        groups={groups}
        selectedGroupId={selectedGroupId}
        initialFiles={dragUploadFiles}
        onUploadSuccess={() => fetchFeed(true)}
      />

      {/* App-Wide Drag-and-Drop Overlay */}
      {isWindowDragging && !isUploadOpen && (
        <div className="fixed inset-0 z-50 bg-black/85 backdrop-blur-md flex flex-col items-center justify-center p-6 border-4 border-dashed border-amber-400 pointer-events-none animate-in fade-in duration-150">
          <div className="w-20 h-20 rounded-3xl bg-amber-500/20 border-2 border-amber-400/60 flex items-center justify-center text-amber-400 mb-4 animate-bounce shadow-2xl shadow-amber-500/30">
            <Upload className="w-10 h-10" />
          </div>
          <h2 className="font-display font-bold text-2xl text-white mb-2 tracking-tight">
            Drop photos anywhere to share
          </h2>
          <p className="text-xs text-neutral-300 max-w-sm text-center">
            Release your files to start creating a new memory in Ultra-HD 4K quality
          </p>
        </div>
      )}

      {viewerItem && (
        <MediaViewerModal
          item={viewerItem}
          initialIndex={viewerIndex}
          initialMode={viewerMode}
          isOpen={true}
          onClose={() => setViewerItem(null)}
          onOpenComments={(item, file) => {
            setCommentsGroupId(
              selectedGroupId || item.activeGroupId || item.placements?.[0]?.groupId
            );
            setCommentsFileId(file?.id ?? null);
            setHighlightCommentId(undefined);
            setCommentsItem(item);
          }}
          onOpenShareModal={(item) => setShareItem(item)}
          onDeletePost={handleDeletePost}
          onDeleteFile={handleDeleteSinglePhoto}
          onPhotoUpdated={handlePhotoUpdated}
          onOverrideVisibility={handleAdminOverride}
          groups={groups}
          selectedGroupId={selectedGroupId}
          onCircleUpdated={fetchGroups}
          onPermissionsUpdated={() => fetchFeed(true)}
          onItemsTransferred={handleItemsTransferred}
        />
      )}

      <CommentsDrawer
        isOpen={Boolean(commentsItem)}
        onClose={() => {
          setCommentsItem(null);
          setCommentsGroupId(undefined);
          setCommentsFileId(null);
          setHighlightCommentId(undefined);
        }}
        item={commentsItem}
        groupId={commentsGroupId}
        initialFileId={commentsFileId}
        highlightCommentId={highlightCommentId}
        onCommentCountChange={({ itemId, targetType, targetId, count }) => {
          const updateSinglePost = (entry: FeedItem): FeedItem => {
            if (entry.id !== itemId) return entry;
            if (entry.type === 'collection_card') {
              return targetType === 'album' ? { ...entry, commentsCount: count } : entry;
            }
            const nextFiles =
              targetType === 'file'
                ? entry.files.map((f) => (f.id === targetId ? { ...f, commentsCount: count } : f))
                : entry.files;
            const prevFileSum = entry.files.reduce((sum, f) => sum + (f.commentsCount || 0), 0);
            const nextFileSum = nextFiles.reduce((sum, f) => sum + (f.commentsCount || 0), 0);
            const baseMemoryCount =
              typeof entry.memoryCommentsCount === 'number'
                ? entry.memoryCommentsCount
                : Math.max(0, (entry.commentsCount || 0) - prevFileSum);
            const nextMemoryCount = targetType === 'post' ? count : baseMemoryCount;
            return {
              ...entry,
              files: nextFiles,
              memoryCommentsCount: nextMemoryCount,
              commentsCount: nextMemoryCount + nextFileSum,
            };
          };

          setFeedItems((prev) => prev.map(updateSinglePost));
          setViewerItem((prev) => (prev ? updateSinglePost(prev) : prev));
          setCommentsItem((prev) => (prev ? updateSinglePost(prev) : prev));
        }}
        onReactionToggle={async (targetId, groupId, emoji) => {
          try {
            const res = await apiFetch('/api/reactions/toggle', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ targetType: 'post', targetId, groupId, emoji }),
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            fetchFeed(true);
          } catch (e) {
            console.error('Reaction failed', e);
            toast('Could not save your reaction. Please try again.', 'error');
          }
        }}
      />

      <CollectionDetailModal
        collectionId={activeCollectionId}
        isOpen={Boolean(activeCollectionId)}
        onClose={() => setActiveCollectionId(null)}
        onUpdated={() => fetchFeed(true)}
        groups={groups}
        onDeleteAlbum={handleDeleteAlbum}
        onSelectPhoto={(postId, fileIndex = 0, fallbackGroupId) => {
          const contextGroupId = selectedGroupId || fallbackGroupId;
          const found = feedItems.find((i) => i.id === postId);
          if (found) {
            const enriched =
              contextGroupId && !found.activeGroupId
                ? { ...found, activeGroupId: contextGroupId }
                : found;
            handleOpenViewer(enriched, fileIndex, 'expanded');
          } else {
            const qs = contextGroupId ? `?groupId=${encodeURIComponent(contextGroupId)}` : '';
            apiFetch(`/api/posts/${postId}${qs}`)
              .then((r) => r.json())
              .then((data) => {
                if (data.post) {
                  const postItem: FeedItem = {
                    type: 'single_post',
                    ...data.post,
                    activeGroupId:
                      data.post.activeGroupId ||
                      contextGroupId ||
                      data.post.placements?.[0]?.groupId,
                  };
                  handleOpenViewer(postItem, fileIndex, 'expanded');
                }
              });
          }
        }}
      />

      <GroupManagementModal
        isOpen={isGroupsModalOpen}
        onClose={() => {
          setIsGroupsModalOpen(false);
          setIsCreateGroupMode(false);
          setManageGroupId(undefined);
        }}
        groups={groups}
        onRefreshGroups={() => {
          fetchGroups();
          fetchFeed(true);
        }}
        initialCreateMode={isCreateGroupMode}
        initialGroupId={manageGroupId}
        onSelectGroupFeed={(gid) => {
          setSelectedGroupId(gid);
          setCurrentTab('feed');
        }}
        onGroupDeleted={(deletedGid) => {
          if (selectedGroupId === deletedGid) {
            setSelectedGroupId(undefined);
          }
          fetchGroups();
          fetchFeed(true);
        }}
      />

      <SharePlacementModal
        item={shareItem}
        isOpen={Boolean(shareItem)}
        onClose={() => setShareItem(null)}
        groups={groups}
        onShareComplete={() => fetchFeed(true)}
      />

      <ProposeCollectionModal
        isOpen={isProposeModalOpen}
        onClose={() => setIsProposeModalOpen(false)}
        groups={groups}
        onCreated={() => fetchFeed(true)}
      />

      <DuplicateCleanerModal
        isOpen={isDuplicatesModalOpen}
        onClose={() => setIsDuplicatesModalOpen(false)}
        onDuplicatesResolved={() => fetchFeed(true)}
      />

      {/* Circle Deletion Modal */}
      {circleToDelete && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-xs animate-in fade-in duration-100"
          onClick={(e) => {
            if (e.target === e.currentTarget && !deleteCircleLoading) setCircleToDelete(null);
          }}
        >
          <div className="w-full max-w-sm p-5 bg-[var(--bg-card)] border border-[var(--border-color)] rounded-3xl shadow-2xl space-y-4 playful-card">
            <div className="flex items-center gap-2 text-rose-500 font-bold text-sm">
              <AlertTriangle className="w-4 h-4" />
              <span>Delete Circle</span>
            </div>

            <div className="space-y-2 text-xs text-[var(--text-secondary)] leading-relaxed">
              <p>
                Are you sure you want to permanently delete circle <strong>"{circleToDelete.name}"</strong>?
              </p>
              <p className="text-[11px] text-[var(--text-muted)] bg-[var(--bg-surface)] p-2.5 rounded-xl border border-[var(--border-subtle)]">
                Shared photos and memories will remain safely with their respective owners. Only this circle and its membership channel will be removed.
              </p>
            </div>

            <div className="pt-2 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={deleteCircleLoading}
                onClick={() => setCircleToDelete(null)}
                className="px-3 py-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)] transition"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleteCircleLoading}
                onClick={handleDeleteCircle}
                className="px-4 py-1.5 text-xs font-semibold rounded-xl bg-rose-600 hover:bg-rose-500 text-white transition flex items-center gap-1.5 shadow-md disabled:opacity-50"
              >
                {deleteCircleLoading && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
                <span>{deleteCircleLoading ? 'Deleting...' : 'Yes, Delete Circle'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      <OfflineIndicator />
    </div>
  );
};

export default function App() {
  return (
    <ErrorBoundary>
      {/* Auth wraps Theme: the theme is stored on the account, so it needs the
          signed-in user before it can decide which palette to paint. */}
      <AuthProvider>
        <ThemeProvider>
          <FeedbackProvider>
            <MainContent />
          </FeedbackProvider>
        </ThemeProvider>
      </AuthProvider>
    </ErrorBoundary>
  );
}
