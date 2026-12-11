import {
  classifyMedia,
  filterRedundantMediaItems,
  mergeMediaItems,
  sanitizeFilename,
} from './lib/media.js';
import {
  fetchWithCredentialFallback,
  isHlsCandidate,
  parseM3u8,
} from './lib/hls.js';
import { scanPageContext } from './lib/dom-scanner.js';

const MAX_ITEMS_PER_TAB = 100;
const BADGE_COLOR = '#0f766e';
const OFFSCREEN_DOCUMENT_PATH = 'offscreen.html';
const ACTIVE_JOBS_KEY = 'hls_active_jobs';
const BLOB_MAP_KEY = 'hls_blob_urls';

function tabStorageKey(tabId) {
  return `tab_media_${tabId}`;
}

function tabUrlKey(tabId) {
  return `tab_url_${tabId}`;
}

function stripUrlHash(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}${parsed.search}`;
  } catch {
    return String(rawUrl).split('#')[0];
  }
}

async function fetchPlaylistText(fetchFn, url) {
  if (typeof fetchFn !== 'function') return null;
  try {
    const res = await fetchWithCredentialFallback(url, {}, fetchFn);
    return res && res.ok ? await res.text() : null;
  } catch {
    return null;
  }
}

function assignThumbnailsToHlsItems(items, videoThumbnails, fallbackThumbnails, pageTitle) {
  const usedUrls = new Set(items.filter((it) => it.poster).map((it) => it.poster));
  const usedDataUrls = new Set(items.filter((it) => it.poster?.startsWith('data:')).map((it) => it.poster));
  const remainingVideoThumbs = videoThumbnails.filter((vt) => vt?.url);
  let fallbackIndex = 0;
  let changed = false;

  const canUseThumb = (url) => {
    if (!url) return false;
    if (url.startsWith('data:') && usedDataUrls.has(url)) return false;
    return true;
  };

  const markUsed = (url) => {
    usedUrls.add(url);
    if (url.startsWith('data:')) usedDataUrls.add(url);
  };

  const nextItems = items.map((item) => {
    if (item.kind !== 'hls') return item;
    let updated = item;

    if (!item.poster) {
      let chosen = '';

      // 1. Prefer a video thumbnail whose duration matches this HLS stream (within 1.5s)
      if (Number.isFinite(item.duration) && item.duration > 0) {
        const match = remainingVideoThumbs.find(
          (vt) =>
            Number.isFinite(vt.duration) &&
            Math.abs(vt.duration - item.duration) <= 1.5 &&
            !usedUrls.has(vt.url) &&
            canUseThumb(vt.url)
        );
        if (match) chosen = match.url;
      }

      // 2. Otherwise pick the next unused video or page thumbnail (never duplicating data: URLs)
      if (!chosen) {
        const nextUnused =
          remainingVideoThumbs.find((vt) => !usedUrls.has(vt.url) && canUseThumb(vt.url))?.url ||
          fallbackThumbnails.find((u) => !usedUrls.has(u) && canUseThumb(u));
        if (nextUnused) {
          chosen = nextUnused;
        } else if (fallbackThumbnails.length > 0) {
          // Reuse only HTTP(S) fallback thumbnails if more HLS cards than thumbnails exist
          const httpFallbacks = fallbackThumbnails.filter((u) => !u.startsWith('data:'));
          if (httpFallbacks.length > 0) {
            chosen = httpFallbacks[fallbackIndex % httpFallbacks.length];
            fallbackIndex += 1;
          }
        }
      }

      if (chosen) {
        markUsed(chosen);
        updated = { ...updated, poster: chosen };
        changed = true;
      }
    }

    if (pageTitle && (item.filename === 'video.mp4' || item.filename === 'video.ts')) {
      const extMime = item.format === 'TS' ? 'video/mp2t' : 'video/mp4';
      updated = { ...updated, filename: sanitizeFilename(pageTitle, extMime) };
      changed = true;
    }

    return updated;
  });

  return { items: nextItems, changed };
}

export function createBackgroundController(chromeApi, fetchFn = globalThis.fetch) {
  const tabLocks = new Map();
  const tabGeneration = new Map();
  const inspectedHlsUrls = new Map();
  let stateLock = Promise.resolve();
  let offscreenPromise = null;

  function withTabLock(tabId, fn) {
    const prev = tabLocks.get(tabId) || Promise.resolve();
    const next = prev.then(fn, fn);
    const clear = () => {
      if (tabLocks.get(tabId) === cleanup) {
        tabLocks.delete(tabId);
      }
    };
    const cleanup = next.then(clear, clear);
    tabLocks.set(tabId, cleanup);
    return next;
  }

  function withStateLock(fn) {
    const next = stateLock.then(fn, fn);
    stateLock = next.then(() => {}, () => {});
    return next;
  }

  async function readSessionObject(key) {
    const data = await chromeApi.storage.session.get(key);
    const value = data?.[key];
    return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
  }

  async function writeSessionObject(key, obj) {
    if (Object.keys(obj).length === 0) {
      await chromeApi.storage.session.remove(key);
    } else {
      await chromeApi.storage.session.set({ [key]: obj });
    }
  }

  async function readTabItems(tabId) {
    const key = tabStorageKey(tabId);
    const data = await chromeApi.storage.session.get(key);
    return Array.isArray(data?.[key]) ? data[key] : [];
  }

  async function writeTabItems(tabId, items) {
    const key = tabStorageKey(tabId);
    const cleaned = filterRedundantMediaItems(items);
    if (cleaned.length === 0) {
      await chromeApi.storage.session.remove(key);
    } else {
      await chromeApi.storage.session.set({ [key]: cleaned });
    }
    await updateBadge(tabId, cleaned.length);
    return cleaned;
  }

  async function updateBadge(tabId, count) {
    try {
      const text = count > 99 ? '99+' : count > 0 ? String(count) : '';
      await chromeApi.action.setBadgeText({ tabId, text });
      if (count > 0 && chromeApi.action.setBadgeBackgroundColor) {
        await chromeApi.action.setBadgeBackgroundColor({ tabId, color: BADGE_COLOR });
      }
    } catch {
      // Tab may have closed before badge update completed
    }
  }

  async function getTabTitle(tabId) {
    try {
      const tab = await chromeApi.tabs?.get?.(tabId);
      return typeof tab?.title === 'string' ? tab.title.trim() : '';
    } catch {
      return '';
    }
  }

  async function hasOffscreenDocument() {
    if (typeof chromeApi.runtime?.getContexts === 'function' && typeof chromeApi.runtime?.getURL === 'function') {
      const docUrl = chromeApi.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);
      const contexts = await chromeApi.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT'],
        documentUrls: [docUrl],
      });
      return Array.isArray(contexts) && contexts.length > 0;
    }
    return false;
  }

  async function ensureOffscreenDocument() {
    if (!chromeApi.offscreen) {
      throw new Error('Offscreen API unavailable in this browser.');
    }
    if (await hasOffscreenDocument()) {
      return;
    }
    if (!offscreenPromise) {
      offscreenPromise = chromeApi.offscreen
        .createDocument({
          url: OFFSCREEN_DOCUMENT_PATH,
          reasons: ['BLOBS'],
          justification: 'Fetch and mux non-DRM HLS video and audio segments into a local Blob for download.',
        })
        .catch((err) => {
          if (!String(err?.message || '').includes('Only a single offscreen')) {
            throw err;
          }
        })
        .finally(() => {
          offscreenPromise = null;
        });
    }
    await offscreenPromise;
  }

  async function maybeCloseOffscreenDocument() {
    if (typeof chromeApi.offscreen?.closeDocument !== 'function') return;
    const [jobs, blobs] = await Promise.all([
      readSessionObject(ACTIVE_JOBS_KEY),
      readSessionObject(BLOB_MAP_KEY),
    ]);
    if (Object.keys(jobs).length === 0 && Object.keys(blobs).length === 0) {
      try {
        if (await hasOffscreenDocument()) {
          await chromeApi.offscreen.closeDocument();
        }
      } catch {
        // Ignore close races
      }
    }
  }

  async function handleHlsResponse(details) {
    const startGen = tabGeneration.get(details.tabId) || 0;
    let seenForTab = inspectedHlsUrls.get(details.tabId);
    if (seenForTab?.has(details.url)) return;
    if (!seenForTab) {
      seenForTab = new Set();
      inspectedHlsUrls.set(details.tabId, seenForTab);
    }
    seenForTab.add(details.url);

    const text = await fetchPlaylistText(fetchFn, details.url);
    if (!text) {
      if ((tabGeneration.get(details.tabId) || 0) === startGen) {
        seenForTab.delete(details.url);
      }
      return;
    }

    const parsed = parseM3u8(text, details.url);
    if (!parsed || parsed.isEncrypted) return;

    const tabTitle = await getTabTitle(details.tabId);

    if (parsed.type === 'master') {
      if (parsed.variants.length === 0) return;

      const topVariant = parsed.variants[0];
      let duration = null;
      let container = 'fmp4';

      const mediaText = await fetchPlaylistText(fetchFn, topVariant.url);
      if (mediaText) {
        const mediaParsed = parseM3u8(mediaText, topVariant.url);
        if (mediaParsed && mediaParsed.type === 'media') {
          if (mediaParsed.isEncrypted) return;
          duration = mediaParsed.totalDuration > 0 ? mediaParsed.totalDuration : null;
          container = mediaParsed.container;
        }
      }

      if (topVariant.audioUrl) {
        const audioText = await fetchPlaylistText(fetchFn, topVariant.audioUrl);
        if (audioText) {
          const audioParsed = parseM3u8(audioText, topVariant.audioUrl);
          if (audioParsed && audioParsed.isEncrypted) return;
        }
      }

      if ((tabGeneration.get(details.tabId) || 0) !== startGen) return;

      const format = container === 'ts' && !topVariant.audioUrl ? 'TS' : 'MP4';
      const extMime = format === 'TS' ? 'video/mp2t' : 'video/mp4';
      const filename = sanitizeFilename(tabTitle || 'video', extMime);

      const hlsItem = {
        kind: 'hls',
        url: details.url,
        filename,
        mimeType: 'application/vnd.apple.mpegurl',
        format,
        sizeBytes: null,
        width: topVariant.width,
        height: topVariant.height,
        duration,
        poster: '',
        quality: topVariant.quality,
        variants: parsed.variants,
        childUrls: parsed.childUrls,
        source: 'network',
        detectedAt: Date.now(),
      };

      await withTabLock(details.tabId, async () => {
        if ((tabGeneration.get(details.tabId) || 0) !== startGen) return;
        const existing = await readTabItems(details.tabId);
        const merged = mergeMediaItems(existing, [hlsItem], MAX_ITEMS_PER_TAB);
        await writeTabItems(details.tabId, merged);
      });
      return;
    }

    // Media playlist
    if (parsed.isEncrypted || parsed.segments.length === 0) return;
    if ((tabGeneration.get(details.tabId) || 0) !== startGen) return;

    await withTabLock(details.tabId, async () => {
      if ((tabGeneration.get(details.tabId) || 0) !== startGen) return;
      const existing = await readTabItems(details.tabId);
      const parentMaster = existing.find(
        (item) =>
          item.kind === 'hls' &&
          Array.isArray(item.childUrls) &&
          item.childUrls.includes(details.url)
      );

      if (parentMaster) {
        if (!parentMaster.duration && parsed.totalDuration > 0) {
          parentMaster.duration = parsed.totalDuration;
          await writeTabItems(details.tabId, existing);
        }
        return;
      }

      const format = parsed.container === 'ts' ? 'TS' : 'MP4';
      const extMime = format === 'TS' ? 'video/mp2t' : 'video/mp4';
      const filename = sanitizeFilename(tabTitle || 'video', extMime);

      const singleHls = {
        kind: 'hls',
        url: details.url,
        filename,
        mimeType: 'application/vnd.apple.mpegurl',
        format,
        sizeBytes: null,
        width: null,
        height: null,
        duration: parsed.totalDuration > 0 ? parsed.totalDuration : null,
        poster: '',
        quality: null,
        variants: [
          {
            url: details.url,
            bandwidth: 0,
            width: null,
            height: null,
            quality: 'Auto',
            codecs: '',
            audioGroupId: null,
            audioUrl: null,
          },
        ],
        childUrls: [],
        source: 'network',
        detectedAt: Date.now(),
      };

      const merged = mergeMediaItems(existing, [singleHls], MAX_ITEMS_PER_TAB);
      await writeTabItems(details.tabId, merged);
    });
  }

  async function handleResponseStarted(details) {
    if (!details || typeof details.tabId !== 'number' || details.tabId < 0) return;
    if (details.statusCode !== 200 && details.statusCode !== 206) return;

    if (isHlsCandidate({ url: details.url, headers: details.responseHeaders || [] })) {
      await handleHlsResponse(details);
      return;
    }

    const item = classifyMedia({
      url: details.url,
      headers: details.responseHeaders || [],
      source: 'network',
    });
    if (!item) return;

    await withTabLock(details.tabId, async () => {
      const existing = await readTabItems(details.tabId);
      const merged = mergeMediaItems(existing, [item], MAX_ITEMS_PER_TAB);
      await writeTabItems(details.tabId, merged);
    });
  }

  async function handleTabUpdated(tabId, changeInfo) {
    if (typeof tabId !== 'number' || tabId < 0) return;
    if (!changeInfo) return;

    const isLoading = changeInfo.status === 'loading';
    const hasUrl = typeof changeInfo.url === 'string' && changeInfo.url.length > 0;
    if (!isLoading && !hasUrl) return;

    await withTabLock(tabId, async () => {
      const urlKey = tabUrlKey(tabId);
      if (isLoading) {
        tabGeneration.set(tabId, (tabGeneration.get(tabId) || 0) + 1);
        inspectedHlsUrls.delete(tabId);
        if (hasUrl) {
          await chromeApi.storage.session.set({ [urlKey]: stripUrlHash(changeInfo.url) });
        }
        await writeTabItems(tabId, []);
        return;
      }

      const nextBase = stripUrlHash(changeInfo.url);
      const stored = await chromeApi.storage.session.get(urlKey);
      const prevBase = stored?.[urlKey];
      await chromeApi.storage.session.set({ [urlKey]: nextBase });
      if (prevBase !== nextBase) {
        tabGeneration.set(tabId, (tabGeneration.get(tabId) || 0) + 1);
        inspectedHlsUrls.delete(tabId);
        await writeTabItems(tabId, []);
      }
    });
  }

  async function handleTabRemoved(tabId) {
    if (typeof tabId !== 'number' || tabId < 0) return;
    tabGeneration.delete(tabId);
    inspectedHlsUrls.delete(tabId);
    await withTabLock(tabId, async () => {
      await chromeApi.storage.session.remove(tabStorageKey(tabId));
      await chromeApi.storage.session.remove(tabUrlKey(tabId));
    });
  }

  async function scanTabDom(tabId) {
    try {
      const frameResults = await chromeApi.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: scanPageContext,
      });

      const rawCandidates = [];
      const thumbnails = [];
      const videoThumbnails = [];
      let pageTitle = '';

      if (Array.isArray(frameResults)) {
        for (const entry of frameResults) {
          const r = entry?.result;
          if (!r) continue;
          if (Array.isArray(r)) {
            rawCandidates.push(...r);
          } else {
            if (Array.isArray(r.media)) rawCandidates.push(...r.media);
            if (!pageTitle && typeof r.pageTitle === 'string' && r.pageTitle) pageTitle = r.pageTitle;
            if (Array.isArray(r.thumbnails)) {
              for (const t of r.thumbnails) {
                if (t && !thumbnails.includes(t)) thumbnails.push(t);
              }
            }
            if (Array.isArray(r.videoThumbnails)) {
              for (const vt of r.videoThumbnails) {
                if (vt?.url) videoThumbnails.push(vt);
              }
            }
          }
        }
      }

      const classified = rawCandidates
        .map((candidate) => classifyMedia(candidate))
        .filter(Boolean);
      return { items: classified, thumbnails, videoThumbnails, pageTitle, domScanBlocked: false };
    } catch {
      return { items: [], thumbnails: [], videoThumbnails: [], pageTitle: '', domScanBlocked: true };
    }
  }

  async function handleDownloadChanged(delta) {
    if (!delta || typeof delta.id !== 'number') return;
    const state = delta.state?.current;
    if (state !== 'complete' && state !== 'interrupted') return;

    const blobUrl = await withStateLock(async () => {
      const map = await readSessionObject(BLOB_MAP_KEY);
      const key = String(delta.id);
      const found = map[key] || null;
      if (found) {
        delete map[key];
        await writeSessionObject(BLOB_MAP_KEY, map);
      }
      return found;
    });

    if (!blobUrl) return;

    try {
      await chromeApi.runtime?.sendMessage?.({ type: 'OFFSCREEN_REVOKE_BLOB', blobUrl });
    } catch {
      // Offscreen document may already be closed
    }

    await withStateLock(() => maybeCloseOffscreenDocument());
  }

  async function handleGetMedia(message) {
    const tabId = message.tabId;
    if (typeof tabId !== 'number' || tabId < 0) {
      return { items: [], domScanBlocked: true, activeJobs: {} };
    }

    const startGen = tabGeneration.get(tabId) || 0;
    const { items: domItems, thumbnails, videoThumbnails, pageTitle, domScanBlocked } = await scanTabDom(tabId);
    const merged = await withTabLock(tabId, async () => {
      const existing = await readTabItems(tabId);
      if ((tabGeneration.get(tabId) || 0) !== startGen) {
        const cleaned = filterRedundantMediaItems(existing);
        await updateBadge(tabId, cleaned.length);
        return cleaned;
      }
      const baseItems = domItems.length > 0 ? mergeMediaItems(existing, domItems, MAX_ITEMS_PER_TAB) : existing;
      const enriched = assignThumbnailsToHlsItems(baseItems, videoThumbnails, thumbnails, pageTitle);

      if (domItems.length > 0 || enriched.changed) {
        return await writeTabItems(tabId, enriched.items);
      }
      const cleaned = filterRedundantMediaItems(enriched.items);
      await updateBadge(tabId, cleaned.length);
      return cleaned;
    });

    let activeJobs = await readSessionObject(ACTIVE_JOBS_KEY);
    if (
      Object.keys(activeJobs).length > 0 &&
      typeof chromeApi.runtime?.getContexts === 'function' &&
      !(await hasOffscreenDocument())
    ) {
      activeJobs = await withStateLock(async () => {
        if (!(await hasOffscreenDocument())) {
          await writeSessionObject(ACTIVE_JOBS_KEY, {});
          await writeSessionObject(BLOB_MAP_KEY, {});
          return {};
        }
        return await readSessionObject(ACTIVE_JOBS_KEY);
      });
    }
    return { items: merged, domScanBlocked, activeJobs };
  }

  async function handleClearMedia(message) {
    const tabId = message.tabId;
    if (typeof tabId === 'number' && tabId >= 0) {
      inspectedHlsUrls.delete(tabId);
      await withTabLock(tabId, async () => {
        await writeTabItems(tabId, []);
      });
    }
    return { ok: true };
  }

  function isHttpUrl(value) {
    return typeof value === 'string' && (value.startsWith('http://') || value.startsWith('https://'));
  }

  async function handleDownloadMedia(message) {
    if (!isHttpUrl(message.url)) {
      return { ok: false, error: 'Only HTTP/HTTPS direct media URLs are supported.' };
    }
    try {
      const safeFilename = sanitizeFilename(message.filename || 'media', message.mimeType || '');
      const downloadId = await chromeApi.downloads.download({
        url: message.url,
        filename: safeFilename,
        saveAs: false,
      });
      return { ok: true, downloadId };
    } catch (err) {
      return { ok: false, error: err?.message || 'Download failed.' };
    }
  }

  async function handleDownloadHls(message) {
    const audioOnly = Boolean(message.audioOnly);
    if (audioOnly && message.audioUrl) {
      if (!isHttpUrl(message.audioUrl) || (message.url && !isHttpUrl(message.url))) {
        return { ok: false, error: 'Invalid HLS audio URL.' };
      }
    } else {
      if (!isHttpUrl(message.url)) {
        return { ok: false, error: 'Invalid HLS playlist URL.' };
      }
      if (message.audioUrl && !isHttpUrl(message.audioUrl)) {
        return { ok: false, error: 'Invalid HLS audio URL.' };
      }
    }

    const jobId = `hls_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    try {
      const extMime = audioOnly ? 'audio/mp4' : (message.format === 'TS' ? 'video/mp2t' : 'video/mp4');
      const rawName = audioOnly ? (message.filename || 'audio').replace(/\.(mp4|ts|m4a|aac)$/i, '') : (message.filename || 'video');
      const safeFilename = sanitizeFilename(rawName, extMime);

      await withStateLock(async () => {
        await ensureOffscreenDocument();
        const jobs = await readSessionObject(ACTIVE_JOBS_KEY);
        jobs[jobId] = {
          jobId,
          streamUrl: message.streamUrl || message.url || message.audioUrl,
          phase: 'starting',
          percent: 0,
          message: 'Starting download...',
        };
        await writeSessionObject(ACTIVE_JOBS_KEY, jobs);
      });

      await chromeApi.runtime.sendMessage({
        type: 'OFFSCREEN_DOWNLOAD_HLS',
        jobId,
        url: message.url || message.audioUrl,
        audioUrl: message.audioUrl || null,
        audioOnly,
        streamUrl: message.streamUrl || message.url || message.audioUrl,
        filename: safeFilename,
      });

      return { ok: true, jobId };
    } catch (err) {
      await withStateLock(async () => {
        const jobs = await readSessionObject(ACTIVE_JOBS_KEY);
        delete jobs[jobId];
        await writeSessionObject(ACTIVE_JOBS_KEY, jobs);
        await maybeCloseOffscreenDocument();
      });
      return { ok: false, error: err?.message || 'Could not start HLS download.' };
    }
  }

  async function handleCancelHls(message) {
    if (typeof message.jobId !== 'string' || !message.jobId) {
      return { ok: false, error: 'Invalid job ID.' };
    }
    try {
      await chromeApi.runtime?.sendMessage?.({
        type: 'OFFSCREEN_CANCEL_HLS',
        jobId: message.jobId,
      });
    } catch {
      // Offscreen document may already be closed
    }
    await withStateLock(async () => {
      const jobs = await readSessionObject(ACTIVE_JOBS_KEY);
      delete jobs[message.jobId];
      await writeSessionObject(ACTIVE_JOBS_KEY, jobs);
      await maybeCloseOffscreenDocument();
    });
    return { ok: true };
  }

  async function handleHlsProgress(message) {
    if (message.jobId) {
      await withStateLock(async () => {
        const jobs = await readSessionObject(ACTIVE_JOBS_KEY);
        if (message.phase === 'done' || message.phase === 'error' || message.phase === 'cancelled') {
          delete jobs[message.jobId];
        } else {
          const entry = {
            jobId: message.jobId,
            streamUrl: message.streamUrl,
            phase: message.phase,
            percent: message.percent || 0,
            message: message.message || '',
          };
          if (Number.isFinite(message.bytesDownloaded)) {
            entry.bytesDownloaded = message.bytesDownloaded;
          }
          if (Number.isFinite(message.etaSeconds)) {
            entry.etaSeconds = message.etaSeconds;
          }
          jobs[message.jobId] = entry;
        }
        await writeSessionObject(ACTIVE_JOBS_KEY, jobs);
        if (message.phase === 'error' || message.phase === 'cancelled') {
          await maybeCloseOffscreenDocument();
        }
      });
    }
    return { ok: true };
  }

  async function handleBlobReady(message) {
    // Hold stateLock across downloads.download + BLOB_MAP_KEY write so fast onChanged events wait for the ID
    return await withStateLock(async () => {
      try {
        const downloadId = await chromeApi.downloads.download({
          url: message.blobUrl,
          filename: message.filename || 'video.mp4',
          saveAs: false,
        });
        if (typeof downloadId === 'number') {
          const blobs = await readSessionObject(BLOB_MAP_KEY);
          blobs[String(downloadId)] = message.blobUrl;
          await writeSessionObject(BLOB_MAP_KEY, blobs);
        }
        // keepJob: more files follow for this job, so the offscreen document must stay alive
        if (!message.keepJob) {
          const jobs = await readSessionObject(ACTIVE_JOBS_KEY);
          delete jobs[message.jobId];
          await writeSessionObject(ACTIVE_JOBS_KEY, jobs);
        }
        return { ok: true, downloadId };
      } catch (err) {
        const jobs = await readSessionObject(ACTIVE_JOBS_KEY);
        delete jobs[message.jobId];
        await writeSessionObject(ACTIVE_JOBS_KEY, jobs);
        await maybeCloseOffscreenDocument();
        return { ok: false, error: err?.message || 'Browser rejected download.' };
      }
    });
  }

  const messageHandlers = {
    GET_MEDIA: handleGetMedia,
    CLEAR_MEDIA: handleClearMedia,
    DOWNLOAD_MEDIA: handleDownloadMedia,
    DOWNLOAD_HLS: handleDownloadHls,
    CANCEL_HLS: handleCancelHls,
    HLS_PROGRESS: handleHlsProgress,
    OFFSCREEN_BLOB_READY: handleBlobReady,
  };

  async function handleMessage(message) {
    if (!message || typeof message.type !== 'string') {
      return { ok: false, error: 'Invalid message' };
    }
    const handler = messageHandlers[message.type];
    if (!handler) {
      return { ok: false, error: `Unknown message type: ${message.type}` };
    }
    return await handler(message);
  }

  return {
    handleResponseStarted,
    handleTabUpdated,
    handleTabRemoved,
    handleDownloadChanged,
    handleMessage,
  };
}

if (typeof globalThis.chrome !== 'undefined' && globalThis.chrome?.webRequest?.onResponseStarted) {
  const controller = createBackgroundController(globalThis.chrome);

  globalThis.chrome.webRequest.onResponseStarted.addListener(
    (details) => {
      controller.handleResponseStarted(details).catch(() => {});
    },
    { urls: ['http://*/*', 'https://*/*'] },
    ['responseHeaders']
  );

  globalThis.chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    controller.handleTabUpdated(tabId, changeInfo).catch(() => {});
  });

  globalThis.chrome.tabs.onRemoved.addListener((tabId) => {
    controller.handleTabRemoved(tabId).catch(() => {});
  });

  if (globalThis.chrome.downloads?.onChanged) {
    globalThis.chrome.downloads.onChanged.addListener((delta) => {
      controller.handleDownloadChanged(delta).catch(() => {});
    });
  }

  globalThis.chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (
      message?.type === 'OFFSCREEN_DOWNLOAD_HLS' ||
      message?.type === 'OFFSCREEN_CANCEL_HLS' ||
      message?.type === 'OFFSCREEN_REVOKE_BLOB'
    ) {
      return false;
    }
    controller.handleMessage(message).then(sendResponse, (err) => {
      sendResponse({ ok: false, error: err?.message || 'Unexpected background error.' });
    });
    return true;
  });
}
