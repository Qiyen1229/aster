/**
 * 記帳畫布的收據照片與 Object URL 生命週期管理（UI-4）：
 * - 以 ref 追蹤所有建立過的 Object URL，在移除照片、關閉檢視器、連續記帳重設、面板關閉動畫完成與卸載時確實 revoke。
 * - 移除或放棄未儲存的 fresh 附件時呼叫 discardAttachments，避免殘留孤兒 blob。
 * - 以 alive / isMountedRef 保護非同步壓縮與讀取，防止卸載後寫入 state 或洩漏 URL。
 */
import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { db } from '@/db/schema';
import type { Attachment } from '@/db/types';
import { discardAttachments, saveImageAttachment } from '@/services/attachments';
import { useUI } from '@/stores/ui';

export interface AddAttachmentItem {
  id: string;
  url: string;
  fresh: boolean;
}

export function useAddAttachments(savedRef: MutableRefObject<boolean>) {
  const [atts, setAtts] = useState<AddAttachmentItem[]>([]);
  const [viewer, setViewer] = useState<string | null>(null);
  const objectUrlsRef = useRef<Set<string>>(new Set());
  const viewerUrlRef = useRef<string | null>(null);
  const freshIdsRef = useRef<string[]>([]);
  const isMountedRef = useRef(true);

  const trackUrl = (url: string) => {
    objectUrlsRef.current.add(url);
    return url;
  };

  const revokeUrl = (url: string | null | undefined) => {
    if (!url) return;
    objectUrlsRef.current.delete(url);
    if (viewerUrlRef.current === url) viewerUrlRef.current = null;
    URL.revokeObjectURL(url);
  };

  const revokeAllUrls = () => {
    for (const url of objectUrlsRef.current) URL.revokeObjectURL(url);
    objectUrlsRef.current.clear();
    viewerUrlRef.current = null;
  };

  useEffect(() => {
    freshIdsRef.current = atts.filter((a) => a.fresh).map((a) => a.id);
  }, [atts]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      revokeAllUrls();
      // eslint-disable-next-line react-hooks/exhaustive-deps -- savedRef is a mutable save-state flag, not a DOM node
      if (!savedRef.current && freshIdsRef.current.length) {
        const ids = freshIdsRef.current;
        freshIdsRef.current = [];
        void discardAttachments(ids);
      }
    };
  }, [savedRef]);

  const loadExistingAttachments = async (attachmentIds: string[], isAlive: () => boolean) => {
    const rows = await db.attachments.bulkGet(attachmentIds);
    if (!isAlive()) return;
    setAtts(rows.filter(Boolean).map((r) => ({ id: r!.id, url: trackUrl(URL.createObjectURL(r!.thumb)), fresh: false })));
  };

  const onPhoto = async (files: FileList | null) => {
    if (!files?.length) return;
    for (const f of Array.from(files).slice(0, 4)) {
      try {
        const a: Attachment = await saveImageAttachment(f);
        if (!isMountedRef.current) {
          void discardAttachments([a.id]);
          continue;
        }
        setAtts((s) => [...s, { id: a.id, url: trackUrl(URL.createObjectURL(a.thumb)), fresh: true }]);
      } catch (e) {
        useUI.getState().showSnack({ text: `照片處理失敗：${(e as Error).message}` });
      }
    }
  };

  const openViewer = async (id: string) => {
    const a = await db.attachments.get(id);
    if (!a || !isMountedRef.current) return;
    if (viewerUrlRef.current) revokeUrl(viewerUrlRef.current);
    const url = trackUrl(URL.createObjectURL(a.blob));
    viewerUrlRef.current = url;
    setViewer(url);
  };

  const closeViewer = () => {
    revokeUrl(viewerUrlRef.current ?? viewer);
    setViewer(null);
  };

  const removeAttachment = (a: AddAttachmentItem) => {
    revokeUrl(a.url);
    setAtts((s) => s.filter((x) => x.id !== a.id));
    if (a.fresh) {
      freshIdsRef.current = freshIdsRef.current.filter((id) => id !== a.id);
      void discardAttachments([a.id]);
    }
  };

  const discardUnsaved = () => {
    if (!savedRef.current) {
      const freshIds = atts.filter((a) => a.fresh).map((a) => a.id);
      if (freshIds.length) {
        freshIdsRef.current = [];
        void discardAttachments(freshIds);
      }
    }
  };

  const clearForReset = () => {
    revokeAllUrls();
    setViewer(null);
    setAtts([]);
  };

  const releaseOnClose = () => {
    revokeAllUrls();
    setViewer(null);
  };

  return {
    atts,
    viewer,
    hasFresh: atts.some((a) => a.fresh),
    loadExistingAttachments,
    onPhoto,
    openViewer,
    closeViewer,
    removeAttachment,
    discardUnsaved,
    clearForReset,
    releaseOnClose,
  };
}
