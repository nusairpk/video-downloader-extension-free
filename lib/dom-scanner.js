// Self-contained function for chrome.scripting.executeScript (no outer references)
export function scanPageContext(doc) {
  const root = doc || document;
  const byUrl = new Map();
  const thumbnails = [];
  const videoThumbnails = [];
  const seenThumbs = new Set();
  const pageTitle = typeof root.title === 'string' ? root.title.trim() : '';

  const resolveSafeHttpUrl = (value) => {
    if (!value || typeof value !== 'string') return '';
    const trimmed = value.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) return trimmed;
    if (typeof root.baseURI === 'string' && root.baseURI) {
      try {
        const resolved = new URL(trimmed, root.baseURI).href;
        if (resolved.startsWith('http://') || resolved.startsWith('https://')) return resolved;
      } catch {
        return '';
      }
    }
    return '';
  };

  const isSafeThumb = (value) => {
    if (!value || typeof value !== 'string') return '';
    const trimmed = value.trim();
    if (/^data:image\/(jpeg|png|webp|gif);base64,/i.test(trimmed)) return trimmed;
    return resolveSafeHttpUrl(trimmed);
  };

  const addThumb = (value) => {
    const safe = isSafeThumb(value);
    if (!safe || seenThumbs.has(safe)) return safe;
    seenThumbs.add(safe);
    thumbnails.push(safe);
    return safe;
  };

  const captureVideoFrame = (videoEl) => {
    try {
      if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth || !videoEl.videoHeight) return '';
      const maxWidth = 200;
      const scale = Math.min(1, maxWidth / videoEl.videoWidth);
      const canvas = root.createElement('canvas');
      canvas.width = Math.max(1, Math.round(videoEl.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(videoEl.videoHeight * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) return '';
      ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.6);
      return dataUrl.length <= 25000 ? dataUrl : '';
    } catch {
      return '';
    }
  };

  const readMeta = (mediaEl) => {
    if (!mediaEl) return { width: null, height: null, duration: null, poster: '' };
    const width = Number.isFinite(mediaEl.videoWidth) && mediaEl.videoWidth > 0 ? mediaEl.videoWidth : null;
    const height = Number.isFinite(mediaEl.videoHeight) && mediaEl.videoHeight > 0 ? mediaEl.videoHeight : null;
    const duration = Number.isFinite(mediaEl.duration) && mediaEl.duration > 0 ? mediaEl.duration : null;
    const poster = resolveSafeHttpUrl(mediaEl.poster);
    return { width, height, duration, poster };
  };

  const addCandidate = (rawUrl, contentType, meta) => {
    if (!rawUrl || typeof rawUrl !== 'string') return;
    const trimmed = rawUrl.trim();
    if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) return;
    const normalizedType = typeof contentType === 'string' ? contentType.trim() : '';
    const existing = byUrl.get(trimmed);
    if (existing) {
      if (!existing.contentType && normalizedType) existing.contentType = normalizedType;
      if (!existing.width && meta.width) existing.width = meta.width;
      if (!existing.height && meta.height) existing.height = meta.height;
      if (!existing.duration && meta.duration) existing.duration = meta.duration;
      if (!existing.poster && meta.poster) existing.poster = meta.poster;
      return;
    }
    byUrl.set(trimmed, {
      url: trimmed,
      contentType: normalizedType,
      width: meta.width,
      height: meta.height,
      duration: meta.duration,
      poster: meta.poster,
      source: 'dom',
      pageTitle,
    });
  };

  const collectRoots = (scope) => {
    const roots = [];
    const seenRoots = new Set();
    const visit = (node) => {
      if (!node || seenRoots.has(node) || roots.length >= 200) return;
      seenRoots.add(node);
      roots.push(node);
      if (!node.querySelectorAll) return;
      const elements = node.querySelectorAll('*');
      if (!elements) return;
      for (const el of elements) {
        if (el && el.shadowRoot) {
          visit(el.shadowRoot);
        }
      }
    };
    visit(scope);
    return roots;
  };

  const roots = collectRoots(root);

  const videos = [];
  for (const scope of roots) {
    if (scope.querySelectorAll) {
      videos.push(...scope.querySelectorAll('video'));
    }
  }
  for (const videoEl of videos) {
    const meta = readMeta(videoEl);
    let videoThumb = '';

    if (meta.poster) {
      videoThumb = addThumb(meta.poster);
    }

    if (!videoThumb) {
      // Look for an adjacent card/pin poster <img> near this specific video element (crossing shadow boundaries)
      let container = videoEl.parentElement || (videoEl.parentNode && videoEl.parentNode.host) || null;
      for (let depth = 0; depth < 3 && container && !videoThumb; depth += 1) {
        const imgs = container.querySelectorAll ? container.querySelectorAll('img') : [];
        for (const img of imgs) {
          const src = img.currentSrc || img.src || '';
          const w = img.naturalWidth || img.width || 0;
          const h = img.naturalHeight || img.height || 0;
          if (src && (w >= 120 || h >= 120 || (w === 0 && h === 0))) {
            videoThumb = addThumb(src);
            if (videoThumb) break;
          }
        }
        container = container.parentElement || (container.parentNode && container.parentNode.host) || null;
      }
    }

    if (!videoThumb) {
      const frame = captureVideoFrame(videoEl);
      if (frame) videoThumb = addThumb(frame);
    }

    if (videoThumb) {
      videoThumbnails.push({ url: videoThumb, duration: meta.duration });
    }

    addCandidate(videoEl.currentSrc || videoEl.src || '', '', meta);
  }

  for (const scope of roots) {
    if (!scope.querySelectorAll) continue;
    for (const audioEl of scope.querySelectorAll('audio')) {
      addCandidate(audioEl.currentSrc || audioEl.src || '', '', readMeta(audioEl));
    }
    for (const sourceEl of scope.querySelectorAll('video source, audio source')) {
      addCandidate(sourceEl.src || '', sourceEl.type || '', readMeta(sourceEl.parentElement));
    }
  }

  // Fallback page preview meta tags (og:image / twitter:image)
  if (root.querySelector) {
    const og = root.querySelector('meta[property="og:image"], meta[name="twitter:image"]');
    if (og && typeof og.content === 'string') {
      addThumb(og.content);
    }
  }

  return {
    media: Array.from(byUrl.values()),
    pageTitle,
    thumbnails: thumbnails.slice(0, 10),
    videoThumbnails: videoThumbnails.slice(0, 10),
  };
}
