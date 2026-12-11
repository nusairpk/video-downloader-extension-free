import {
  filterMediaItems,
  formatBytes,
  formatDuration,
  getQualityLabel,
  isAudioItem,
  isVideoItem,
} from './lib/media.js';

const itemCountEl = document.getElementById('item-count');
const toolbarEl = document.getElementById('toolbar');
const filterInput = document.getElementById('filter-input');
const typeFilter = document.getElementById('type-filter');
const downloadAllBtn = document.getElementById('download-all-btn');
const mediaListEl = document.getElementById('media-list');
const emptyStateEl = document.getElementById('empty-state');
const emptyTitleEl = document.getElementById('empty-title');
const emptyHintEl = document.getElementById('empty-hint');
const statusBannerEl = document.getElementById('status-banner');
const rescanBtn = document.getElementById('rescan-btn');
const clearBtn = document.getElementById('clear-btn');

let activeTabId = null;
let lastDomScanBlocked = false;
let statusTimer = null;
let mediaObserver = null;
let allItems = [];
let activeJobsMap = {};
let cardEntries = [];
const progressViewsByStreamUrl = new Map();
const cardActionsByUrl = new Map();

function showStatus(text, type = 'ok') {
  clearTimeout(statusTimer);
  statusBannerEl.textContent = text;
  statusBannerEl.className = `status-banner ${type}`;
  statusBannerEl.hidden = false;
  statusTimer = setTimeout(() => {
    statusBannerEl.hidden = true;
  }, 3500);
}

function getHostLabel(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function isSafePosterUrl(url) {
  return (
    typeof url === 'string' &&
    (url.startsWith('http://') ||
      url.startsWith('https://') ||
      /^data:image\/(jpeg|png|webp|gif);base64,/i.test(url))
  );
}

function qualityTierClass(label) {
  if (!label) return 'quality-sd';
  if (label === '4K' || label === '1440p') return 'quality-uhd';
  if (label === '1080p' || label === '720p') return 'quality-hd';
  return 'quality-sd';
}

function applyQualityBadge(el, quality, width, height) {
  if (!quality) {
    el.hidden = true;
    return;
  }
  el.textContent = quality;
  el.className = `quality-pill ${qualityTierClass(quality)}`;
  el.title = width && height ? `${width} × ${height}` : `Quality: ${quality}`;
  el.hidden = false;
}

function pauseOtherPlayers(currentPlayer) {
  for (const player of mediaListEl.querySelectorAll('video, audio')) {
    if (player !== currentPlayer && !player.paused) {
      player.pause();
    }
  }
}

function resetMediaObserver() {
  if (mediaObserver) {
    mediaObserver.disconnect();
    mediaObserver = null;
  }
  if (typeof IntersectionObserver !== 'undefined') {
    mediaObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const mediaEl = entry.target;
          const src = mediaEl.dataset.src;
          if (src && !mediaEl.getAttribute('src')) {
            mediaEl.src = src;
          }
          mediaObserver.unobserve(mediaEl);
        }
      },
      { root: document.querySelector('.main'), rootMargin: '120px 0px' }
    );
  }
}

function formatVariantLabel(variant) {
  const parts = [];
  if (variant.quality) parts.push(variant.quality);
  if (variant.width && variant.height) parts.push(`${variant.width}×${variant.height}`);
  if (variant.bandwidth > 0 && parts.length === 0) {
    parts.push(`${Math.round(variant.bandwidth / 1000)} kbps`);
  }
  return parts.join(' · ') || 'Auto';
}

function formatAudioTrackLabel(track, idx) {
  const name = typeof track?.name === 'string' ? track.name.trim() : '';
  const lang = typeof track?.language === 'string' ? track.language.trim() : '';
  if (name && lang && name.toLowerCase() !== lang.toLowerCase()) {
    return `${name} (${lang})`;
  }
  return name || lang || `Audio ${idx + 1}`;
}

function updateCardProgress(streamUrl, progress) {
  const view = progressViewsByStreamUrl.get(streamUrl);
  if (!view) return;

  clearTimeout(view.hideTimer);
  if (progress.jobId) {
    view.jobId = progress.jobId;
  }

  if (progress.phase === 'done') {
    view.wrap.hidden = false;
    view.bar.style.width = '100%';
    view.label.textContent = progress.message || 'Download complete';
    view.downloadBtn.disabled = false;
    view.downloadBtn.textContent = 'Download';
    view.audioBtn.disabled = false;
    view.cancelBtn.hidden = true;
    view.cancelBtn.disabled = false;
    view.jobId = null;
    showStatus(progress.message || 'Download complete.');
    view.hideTimer = setTimeout(() => {
      view.wrap.hidden = true;
    }, 3000);
    return;
  }

  if (progress.phase === 'cancelled') {
    const wasActive = Boolean(view.jobId || !view.wrap.hidden);
    view.wrap.hidden = true;
    view.bar.style.width = '0%';
    view.downloadBtn.disabled = false;
    view.downloadBtn.textContent = 'Download';
    view.audioBtn.disabled = false;
    view.cancelBtn.hidden = true;
    view.cancelBtn.disabled = false;
    view.jobId = null;
    if (wasActive) {
      showStatus(progress.message || 'Download cancelled.');
    }
    return;
  }

  if (progress.phase === 'error') {
    view.wrap.hidden = true;
    view.bar.style.width = '0%';
    view.downloadBtn.disabled = false;
    view.downloadBtn.textContent = 'Download';
    view.audioBtn.disabled = false;
    view.cancelBtn.hidden = true;
    view.cancelBtn.disabled = false;
    view.jobId = null;
    showStatus(progress.message || 'HLS download failed.', 'error');
    return;
  }

  view.wrap.hidden = false;
  view.bar.style.width = `${Math.max(0, Math.min(100, progress.percent || 0))}%`;
  view.label.textContent = progress.message || 'Downloading...';
  view.downloadBtn.disabled = true;
  view.downloadBtn.textContent = progress.phase === 'queued' ? 'Queued' : `${progress.percent || 0}%`;
  view.audioBtn.disabled = true;
  view.cancelBtn.hidden = !view.jobId;
  view.cancelBtn.disabled = false;
}

async function dispatchHlsDownload(item, getSelection, { downloadBtn, audioBtn }) {
  downloadBtn.disabled = true;
  audioBtn.disabled = true;
  downloadBtn.textContent = 'Starting...';
  const sel = getSelection();
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'DOWNLOAD_HLS',
      streamUrl: item.url,
      url: sel.url,
      audioUrl: sel.audioUrl,
      audioOnly: sel.audioOnly,
      filename: item.filename || 'video.mp4',
      format: item.format || 'MP4',
    });
    if (!res?.ok) {
      downloadBtn.disabled = false;
      audioBtn.disabled = false;
      downloadBtn.textContent = 'Download';
      showStatus(res?.error || 'Could not start HLS download.', 'error');
      return false;
    }
    if (res.jobId) {
      if (!activeJobsMap[res.jobId]) {
        activeJobsMap[res.jobId] = {
          jobId: res.jobId,
          streamUrl: item.url,
          phase: 'starting',
          percent: 0,
          message: 'Starting download...',
        };
      }
      const view = progressViewsByStreamUrl.get(item.url);
      if (view && !view.jobId) {
        updateCardProgress(item.url, activeJobsMap[res.jobId]);
      }
    }
    return true;
  } catch (err) {
    downloadBtn.disabled = false;
    audioBtn.disabled = false;
    downloadBtn.textContent = 'Download';
    showStatus(err?.message || 'Could not start HLS download.', 'error');
    return false;
  }
}

function createProgressSection(streamUrl) {
  const wrap = document.createElement('div');
  wrap.className = 'progress-wrap';
  wrap.hidden = true;

  const track = document.createElement('div');
  track.className = 'progress-track';
  const bar = document.createElement('div');
  bar.className = 'progress-bar';
  track.append(bar);

  const progressRow = document.createElement('div');
  progressRow.className = 'progress-row';

  const label = document.createElement('div');
  label.className = 'progress-label';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn btn-cancel';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.hidden = true;
  cancelBtn.addEventListener('click', async () => {
    const view = progressViewsByStreamUrl.get(streamUrl);
    const jobId = view?.jobId;
    if (!jobId) return;
    cancelBtn.disabled = true;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'CANCEL_HLS', jobId });
      if (res?.ok) {
        delete activeJobsMap[jobId];
        updateCardProgress(streamUrl, { jobId, phase: 'cancelled', message: 'Download cancelled.' });
      } else {
        cancelBtn.disabled = false;
      }
    } catch {
      cancelBtn.disabled = false;
    }
  });

  progressRow.append(label, cancelBtn);
  wrap.append(track, progressRow);
  return { wrap, bar, label, cancelBtn };
}

function createHlsCard(item, activeJob) {
  const li = document.createElement('li');
  li.className = 'media-item';

  const row = document.createElement('div');
  row.className = 'hls-card-row';

  const thumbBox = document.createElement('div');
  thumbBox.className = 'thumb-box';

  const placeholder = document.createElement('span');
  placeholder.className = 'thumb-placeholder';
  placeholder.textContent = 'HLS VIDEO';

  if (isSafePosterUrl(item.poster)) {
    const img = document.createElement('img');
    img.className = 'thumb-img';
    img.referrerPolicy = 'no-referrer';
    img.alt = item.filename || 'Video thumbnail';
    img.src = item.poster;
    placeholder.hidden = true;
    img.addEventListener('error', () => {
      img.hidden = true;
      placeholder.hidden = false;
    });
    thumbBox.append(img);
  }
  thumbBox.append(placeholder);

  const durStr = formatDuration(item.duration);
  if (durStr) {
    const durBadge = document.createElement('span');
    durBadge.className = 'thumb-duration';
    durBadge.textContent = durStr;
    thumbBox.append(durBadge);
  }

  const body = document.createElement('div');
  body.className = 'hls-body';

  const titleRow = document.createElement('div');
  titleRow.className = 'hls-title-row';

  const hlsBadge = document.createElement('span');
  hlsBadge.className = 'hls-badge';
  hlsBadge.textContent = 'HLS';

  const nameEl = document.createElement('div');
  nameEl.className = 'media-name';
  nameEl.textContent = item.filename || 'video.mp4';
  nameEl.title = item.url;

  titleRow.append(hlsBadge, nameEl);

  const hostEl = document.createElement('div');
  hostEl.className = 'media-host';
  hostEl.textContent = getHostLabel(item.url);
  hostEl.title = item.url;

  const controls = document.createElement('div');
  controls.className = 'variant-controls';

  const variants = Array.isArray(item.variants) && item.variants.length > 0
    ? item.variants
    : [{ url: item.url, audioUrl: null, quality: item.quality || 'Auto', width: item.width, height: item.height }];

  let selectedVariant = variants[0];
  let selectedAudioUrl = null;

  const formatPill = document.createElement('span');
  formatPill.className = 'format-pill';
  formatPill.textContent = item.format || 'MP4';
  controls.append(formatPill);

  const audioSelect = document.createElement('select');
  audioSelect.className = 'audio-select';
  audioSelect.setAttribute('aria-label', 'Audio track');

  const audioBtn = document.createElement('button');
  audioBtn.type = 'button';
  audioBtn.className = 'btn btn-secondary btn-audio';
  audioBtn.textContent = 'Audio';

  const syncAudioControls = (variant) => {
    const tracks = Array.isArray(variant?.audioTracks) ? variant.audioTracks : [];
    audioSelect.replaceChildren();
    if (tracks.length > 1) {
      tracks.forEach((t, idx) => {
        const opt = document.createElement('option');
        opt.value = t.url;
        opt.textContent = formatAudioTrackLabel(t, idx);
        audioSelect.append(opt);
      });
      audioSelect.hidden = false;
      selectedAudioUrl = tracks[0].url;
    } else {
      audioSelect.hidden = true;
      selectedAudioUrl = tracks[0]?.url || variant?.audioUrl || null;
    }
    audioBtn.hidden = !selectedAudioUrl;
  };

  if (variants.length > 1) {
    const select = document.createElement('select');
    select.className = 'quality-select';
    select.setAttribute('aria-label', 'Video quality');
    variants.forEach((v, idx) => {
      const opt = document.createElement('option');
      opt.value = String(idx);
      opt.textContent = formatVariantLabel(v);
      select.append(opt);
    });
    select.addEventListener('change', () => {
      selectedVariant = variants[Number.parseInt(select.value, 10)] || variants[0];
      syncAudioControls(selectedVariant);
    });
    controls.append(select);
  } else {
    const qBadge = document.createElement('span');
    applyQualityBadge(qBadge, selectedVariant.quality, selectedVariant.width, selectedVariant.height);
    controls.append(qBadge);
  }

  audioSelect.addEventListener('change', () => {
    selectedAudioUrl = audioSelect.value || null;
  });
  syncAudioControls(selectedVariant);
  controls.append(audioSelect, audioBtn);

  const downloadBtn = document.createElement('button');
  downloadBtn.type = 'button';
  downloadBtn.className = 'btn btn-primary';
  downloadBtn.textContent = 'Download';

  const triggerDownload = (audioOnly) =>
    dispatchHlsDownload(
      item,
      () => ({ url: selectedVariant.url, audioUrl: selectedAudioUrl, audioOnly }),
      { downloadBtn, audioBtn }
    );

  downloadBtn.addEventListener('click', () => {
    void triggerDownload(false);
  });
  audioBtn.addEventListener('click', () => {
    void triggerDownload(true);
  });
  cardActionsByUrl.set(item.url, () => triggerDownload(false));

  controls.append(downloadBtn);

  body.append(titleRow, hostEl, controls);
  row.append(thumbBox, body);
  li.append(row);

  const { wrap: progressWrap, bar, label, cancelBtn } = createProgressSection(item.url);
  li.append(progressWrap);

  progressViewsByStreamUrl.set(item.url, {
    wrap: progressWrap,
    bar,
    label,
    downloadBtn,
    audioBtn,
    cancelBtn,
    jobId: activeJob?.jobId || null,
    hideTimer: null,
  });

  if (activeJob) {
    updateCardProgress(item.url, activeJob);
  }

  return li;
}

function createPreviewSection(item, qualityEl, durationEl) {
  if (isVideoItem(item)) {
    const box = document.createElement('div');
    box.className = 'preview-box';

    const video = document.createElement('video');
    video.className = 'preview-video';
    video.controls = true;
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.referrerPolicy = 'no-referrer';
    if (isSafePosterUrl(item.poster)) {
      video.poster = item.poster;
    }
    video.dataset.src = item.url;

    const overlay = document.createElement('div');
    overlay.className = 'preview-overlay';

    const overlayDuration = document.createElement('span');
    overlayDuration.className = 'overlay-badge';
    const initialDur = formatDuration(item.duration);
    overlayDuration.textContent = initialDur;
    overlayDuration.hidden = !initialDur;

    const overlayDims = document.createElement('span');
    overlayDims.className = 'overlay-badge';
    if (item.width && item.height) {
      overlayDims.textContent = `${item.width}×${item.height}`;
    } else {
      overlayDims.hidden = true;
    }

    overlay.append(overlayDims, overlayDuration);

    const fallback = document.createElement('div');
    fallback.className = 'preview-fallback';
    fallback.textContent = 'Preview unavailable (blocked by site) — Download or Copy still works.';
    fallback.hidden = true;

    let nudgedFrame = false;
    video.addEventListener('loadedmetadata', () => {
      const w = video.videoWidth || item.width || null;
      const h = video.videoHeight || item.height || null;
      const detectedQuality = getQualityLabel(w, h) || item.quality;
      applyQualityBadge(qualityEl, detectedQuality, w, h);

      if (w && h) {
        overlayDims.textContent = `${w}×${h}`;
        overlayDims.hidden = false;
      }

      const durStr = formatDuration(video.duration);
      if (durStr) {
        durationEl.textContent = durStr;
        durationEl.hidden = false;
        overlayDuration.textContent = durStr;
        overlayDuration.hidden = false;
      }

      if (!item.poster && !nudgedFrame && video.paused && video.currentTime === 0 && Number.isFinite(video.duration) && video.duration > 0.2) {
        nudgedFrame = true;
        try {
          video.currentTime = 0.1;
        } catch {
          // Ignore seek errors on non-seekable streams
        }
      }
    });

    video.addEventListener('play', () => {
      pauseOtherPlayers(video);
    });

    video.addEventListener('error', () => {
      video.hidden = true;
      overlay.hidden = true;
      fallback.hidden = false;
    });

    box.append(video, overlay, fallback);

    if (mediaObserver) {
      mediaObserver.observe(video);
    } else {
      video.src = item.url;
    }

    return box;
  }

  if (isAudioItem(item)) {
    const audio = document.createElement('audio');
    audio.className = 'preview-audio';
    audio.controls = true;
    audio.preload = 'metadata';
    audio.dataset.src = item.url;

    audio.addEventListener('loadedmetadata', () => {
      const durStr = formatDuration(audio.duration);
      if (durStr) {
        durationEl.textContent = durStr;
        durationEl.hidden = false;
      }
    });

    audio.addEventListener('play', () => {
      pauseOtherPlayers(audio);
    });

    if (mediaObserver) {
      mediaObserver.observe(audio);
    } else {
      audio.src = item.url;
    }

    return audio;
  }

  return null;
}

function createDirectCard(item) {
  const li = document.createElement('li');
  li.className = 'media-item';

  const qualityEl = document.createElement('span');
  applyQualityBadge(qualityEl, item.quality, item.width, item.height);

  const durationEl = document.createElement('span');
  const initialDur = formatDuration(item.duration);
  durationEl.textContent = initialDur;
  durationEl.hidden = !initialDur;

  const previewEl = createPreviewSection(item, qualityEl, durationEl);
  if (previewEl) {
    li.append(previewEl);
  }

  const headingEl = document.createElement('div');
  headingEl.className = 'media-heading';

  const nameEl = document.createElement('div');
  nameEl.className = 'media-name';
  nameEl.textContent = item.filename || 'media';
  nameEl.title = item.url;

  const hostLabel = getHostLabel(item.url);
  headingEl.append(nameEl);
  if (hostLabel) {
    const hostEl = document.createElement('div');
    hostEl.className = 'media-host';
    hostEl.textContent = hostLabel;
    hostEl.title = item.url;
    headingEl.append(hostEl);
  }

  const footerEl = document.createElement('div');
  footerEl.className = 'media-footer';

  const metaEl = document.createElement('div');
  metaEl.className = 'media-meta';

  const formatEl = document.createElement('span');
  formatEl.className = 'format-pill';
  formatEl.textContent = item.format || 'MEDIA';

  const sizeEl = document.createElement('span');
  sizeEl.textContent = formatBytes(item.sizeBytes);

  const sourceEl = document.createElement('span');
  sourceEl.className = 'source-tag';
  sourceEl.textContent = item.source === 'network' ? 'Network' : 'Page';

  metaEl.append(qualityEl, formatEl, durationEl, sizeEl, sourceEl);

  const actionsEl = document.createElement('div');
  actionsEl.className = 'item-actions';

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'btn btn-secondary';
  copyBtn.textContent = 'Copy';
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(item.url);
      showStatus('Copied media URL to clipboard.');
    } catch {
      showStatus('Could not copy URL.', 'error');
    }
  });

  const downloadBtn = document.createElement('button');
  downloadBtn.type = 'button';
  downloadBtn.className = 'btn btn-primary';
  downloadBtn.textContent = 'Download';
  downloadBtn.addEventListener('click', async () => {
    downloadBtn.disabled = true;
    downloadBtn.textContent = 'Starting...';
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'DOWNLOAD_MEDIA',
        url: item.url,
        filename: item.filename,
        mimeType: item.mimeType,
      });
      if (res?.ok) {
        showStatus(`Downloading ${item.filename}`);
      } else {
        showStatus(res?.error || 'Download failed.', 'error');
      }
    } catch (err) {
      showStatus(err?.message || 'Download failed.', 'error');
    } finally {
      downloadBtn.disabled = false;
      downloadBtn.textContent = 'Download';
    }
  });

  actionsEl.append(copyBtn, downloadBtn);
  footerEl.append(metaEl, actionsEl);
  li.append(headingEl, footerEl);
  return li;
}

function getVisibleItems() {
  return filterMediaItems(allItems, {
    query: filterInput.value,
    type: typeFilter.value,
  });
}

function applyFilter() {
  const visible = getVisibleItems();
  const visibleSet = new Set(visible);

  for (const { item, li } of cardEntries) {
    const isVisible = visibleSet.has(item);
    li.hidden = !isVisible;
    if (!isVisible) {
      for (const player of li.querySelectorAll('video, audio')) {
        if (!player.paused) player.pause();
      }
    }
  }

  toolbarEl.hidden = allItems.length === 0;
  itemCountEl.textContent =
    visible.length !== allItems.length ? `${visible.length}/${allItems.length}` : String(allItems.length);
  downloadAllBtn.disabled = visible.length === 0;
  downloadAllBtn.textContent = visible.length > 0 ? `Download All (${visible.length})` : 'Download All';

  if (allItems.length === 0) {
    emptyStateEl.hidden = false;
    if (lastDomScanBlocked) {
      emptyTitleEl.textContent = 'Page scanning unavailable on this tab.';
      emptyHintEl.textContent = 'Chrome and Edge block scripts on internal browser pages and web stores.';
    } else {
      emptyTitleEl.textContent = 'No media detected yet.';
      emptyHintEl.textContent = 'Play a video or audio file on this tab, then click Rescan.';
    }
    return;
  }

  if (visible.length === 0) {
    emptyStateEl.hidden = false;
    emptyTitleEl.textContent = 'No media matches your filter.';
    emptyHintEl.textContent = 'Clear or adjust your search filter to see detected items.';
    return;
  }

  emptyStateEl.hidden = true;
}

function renderList(items, domScanBlocked, activeJobs = {}) {
  lastDomScanBlocked = domScanBlocked;
  allItems = Array.isArray(items) ? items : [];
  activeJobsMap = activeJobs && typeof activeJobs === 'object' ? { ...activeJobs } : {};
  progressViewsByStreamUrl.clear();
  cardActionsByUrl.clear();
  cardEntries = [];
  resetMediaObserver();
  mediaListEl.replaceChildren();

  const jobsByStream = new Map();
  for (const job of Object.values(activeJobsMap)) {
    if (job?.streamUrl) jobsByStream.set(job.streamUrl, job);
  }

  for (const item of allItems) {
    const li = item.kind === 'hls' ? createHlsCard(item, jobsByStream.get(item.url)) : createDirectCard(item);
    cardEntries.push({ item, li });
    mediaListEl.append(li);
  }

  applyFilter();
}

async function loadMedia() {
  rescanBtn.disabled = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || typeof tab.id !== 'number') {
      renderList([], true);
      return;
    }
    activeTabId = tab.id;
    const response = await chrome.runtime.sendMessage({ type: 'GET_MEDIA', tabId: activeTabId });
    if (response?.ok === false) {
      showStatus(response.error || 'Failed to read tab media.', 'error');
    }
    renderList(
      Array.isArray(response?.items) ? response.items : [],
      Boolean(response?.domScanBlocked),
      response?.activeJobs || {}
    );
  } catch (err) {
    renderList([], true);
    showStatus(err?.message || 'Failed to read tab media.', 'error');
  } finally {
    rescanBtn.disabled = false;
  }
}

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === 'HLS_PROGRESS' && message.streamUrl) {
    if (message.jobId) {
      if (message.phase === 'done' || message.phase === 'error' || message.phase === 'cancelled') {
        delete activeJobsMap[message.jobId];
      } else {
        activeJobsMap[message.jobId] = message;
      }
    }
    updateCardProgress(message.streamUrl, message);
  }
});

filterInput.addEventListener('input', () => {
  applyFilter();
});

typeFilter.addEventListener('change', () => {
  applyFilter();
});

downloadAllBtn.addEventListener('click', async () => {
  const visible = getVisibleItems();
  if (visible.length === 0) return;

  downloadAllBtn.disabled = true;
  let started = 0;
  let failed = 0;
  const activeStreamUrls = new Set(
    Object.values(activeJobsMap || {})
      .map((j) => j?.streamUrl)
      .filter(Boolean)
  );

  try {
    for (const item of visible) {
      if (item.kind === 'hls') {
        if (activeStreamUrls.has(item.url)) continue;
        const trigger = cardActionsByUrl.get(item.url);
        if (trigger) {
          const ok = await trigger();
          if (ok) {
            started += 1;
            activeStreamUrls.add(item.url);
          } else {
            failed += 1;
          }
        }
      } else {
        try {
          const res = await chrome.runtime.sendMessage({
            type: 'DOWNLOAD_MEDIA',
            url: item.url,
            filename: item.filename,
            mimeType: item.mimeType,
          });
          if (res?.ok) {
            started += 1;
          } else {
            failed += 1;
          }
        } catch {
          failed += 1;
        }
      }
    }

    if (started > 0 && failed === 0) {
      showStatus(`Started ${started} download${started === 1 ? '' : 's'}.`);
    } else if (started > 0) {
      showStatus(`Started ${started} download${started === 1 ? '' : 's'} (${failed} failed).`, 'error');
    } else if (failed > 0) {
      showStatus('All downloads failed.', 'error');
    } else {
      showStatus('Selected streams are already downloading.');
    }
  } finally {
    const remaining = getVisibleItems();
    downloadAllBtn.disabled = remaining.length === 0;
  }
});

rescanBtn.addEventListener('click', () => {
  void loadMedia();
});

clearBtn.addEventListener('click', async () => {
  if (typeof activeTabId !== 'number') return;
  clearBtn.disabled = true;
  try {
    await chrome.runtime.sendMessage({ type: 'CLEAR_MEDIA', tabId: activeTabId });
    filterInput.value = '';
    typeFilter.value = 'all';
    renderList([], lastDomScanBlocked, {});
    showStatus('Cleared detected media for this tab.');
  } catch (err) {
    showStatus(err?.message || 'Failed to clear media.', 'error');
  } finally {
    clearBtn.disabled = false;
  }
});

void loadMedia();
