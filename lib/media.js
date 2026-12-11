const DIRECT_EXTENSIONS = new Set([
  'mp4',
  'webm',
  'mov',
  'm4v',
  'mp3',
  'm4a',
  'ogg',
  'wav',
  'flac',
]);

const EXCLUDED_EXTENSIONS = new Set([
  'm3u8',
  'm3u',
  'mpd',
  'ts',
  'm4s',
]);

const EXCLUDED_MIME_TOKENS = [
  'mpegurl',
  'dash+xml',
  'f4m',
  'vnd.ms-sstr',
  'mp2t',
  'iso.segment',
  'vnd.dlna.mpeg-tts',
];

const BINARY_FALLBACK_MIMES = new Set([
  'application/octet-stream',
  'binary/octet-stream',
  'application/force-download',
  'application/mp4',
  'application/ogg',
]);

const MIME_TO_EXT = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-m4v': 'm4v',
  'video/ogg': 'ogg',
  'video/mp2t': 'ts',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
};

const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function normalizeMime(rawMime) {
  if (!rawMime || typeof rawMime !== 'string') return '';
  return rawMime.split(';')[0].trim().toLowerCase();
}

export function getHeader(headers, targetName) {
  if (!Array.isArray(headers)) return '';
  const lower = targetName.toLowerCase();
  for (const header of headers) {
    if (header && typeof header.name === 'string' && header.name.toLowerCase() === lower) {
      return typeof header.value === 'string' ? header.value : '';
    }
  }
  return '';
}

function getUrlExtension(pathname) {
  if (!pathname) return '';
  const lastSegment = pathname.split('/').filter(Boolean).pop() || '';
  const dotIndex = lastSegment.lastIndexOf('.');
  if (dotIndex <= 0 || dotIndex === lastSegment.length - 1) return '';
  return lastSegment.slice(dotIndex + 1).toLowerCase();
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function extractSizeBytes(headers) {
  const contentRange = getHeader(headers, 'content-range');
  if (contentRange) {
    const match = /bytes\s+\d+-\d+\/(\d+)/i.exec(contentRange);
    if (match) {
      const total = Number.parseInt(match[1], 10);
      if (Number.isFinite(total) && total >= 0) {
        return total;
      }
    }
    if (/bytes\s+\d+-\d+\/\*/i.test(contentRange)) {
      return null;
    }
  }

  const contentLength = getHeader(headers, 'content-length');
  if (contentLength) {
    const length = Number.parseInt(contentLength.trim(), 10);
    if (Number.isFinite(length) && length >= 0) {
      return length;
    }
  }

  return null;
}

export function sanitizeFilename(rawName, mimeType = '') {
  const normalizedMime = normalizeMime(mimeType);
  const inferredExt = MIME_TO_EXT[normalizedMime] || '';

  let base = typeof rawName === 'string' ? rawName : '';
  base = base.split(/[\\/]/).pop() || '';
  base = base.replace(/\.\./g, '');
  base = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  base = base.trim().replace(/^\.+|\.+$/g, '');

  if (!base) {
    base = 'media';
  }

  const extMatch = /\.([a-z0-9]{2,5})$/i.exec(base);
  const candidateExt = extMatch ? extMatch[1].toLowerCase() : '';
  const hasMediaExt = Boolean(
    candidateExt && (DIRECT_EXTENSIONS.has(candidateExt) || (inferredExt && candidateExt === inferredExt))
  );
  let stem = hasMediaExt ? base.slice(0, -extMatch[0].length) : base;
  let ext = hasMediaExt ? candidateExt : '';

  if (RESERVED_WINDOWS_NAMES.test(stem)) {
    stem = `media_${stem}`;
  }

  if (!ext && inferredExt) {
    ext = inferredExt;
  }

  const maxStemLength = 160;
  if (stem.length > maxStemLength) {
    stem = stem.slice(0, maxStemLength);
  }
  stem = stem.trim().replace(/\.+$/, '') || 'media';

  return ext ? `${stem}.${ext}` : stem;
}

export function formatBytes(bytes) {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return 'Unknown size';
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(1)} ${units[unitIndex]}`;
}

const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mov', 'm4v']);
const AUDIO_EXTENSIONS = new Set(['mp3', 'm4a', 'ogg', 'wav', 'flac']);

export function getQualityLabel(width, height) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  const shortSide = Math.round(Math.min(width, height));
  if (shortSide >= 2160) return '4K';
  if (shortSide >= 1440) return '1440p';
  if (shortSide >= 1080) return '1080p';
  if (shortSide >= 720) return '720p';
  if (shortSide >= 480) return '480p';
  if (shortSide >= 360) return '360p';
  if (shortSide >= 240) return '240p';
  return `${shortSide}p`;
}

export function inferQualityFromUrl(url) {
  if (!url || typeof url !== 'string') return null;
  let target = url;
  try {
    const parsed = new URL(url);
    target = `${parsed.pathname} ${parsed.search}`;
  } catch {
    // Use raw string
  }

  const dimMatch = /(?:^|[^0-9])(\d{3,4})x(\d{3,4})(?:[^0-9]|$)/i.exec(target);
  if (dimMatch) {
    const w = Number.parseInt(dimMatch[1], 10);
    const h = Number.parseInt(dimMatch[2], 10);
    if (w >= 160 && h >= 120 && w <= 7680 && h <= 7680) {
      return getQualityLabel(w, h);
    }
  }

  const pMatch = /(?:^|[^a-z0-9])(2160|1440|1080|720|540|480|360|240)[pw](?:[^a-z0-9]|$)/i.exec(target);
  if (pMatch) {
    return pMatch[1] === '2160' ? '4K' : `${pMatch[1]}p`;
  }

  if (/(?:^|[^a-z0-9])(4k|uhd)(?:[^a-z0-9]|$)/i.test(target)) {
    return '4K';
  }

  return null;
}

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return '';
  }
  const total = Math.round(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const secStr = String(secs).padStart(2, '0');
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${secStr}`;
  }
  return `${mins}:${secStr}`;
}

export function isVideoItem(item) {
  if (!item) return false;
  const mime = normalizeMime(item.mimeType);
  if (mime.startsWith('video/')) return true;
  if (mime.startsWith('audio/')) return false;
  const fmt = typeof item.format === 'string' ? item.format.toLowerCase() : '';
  return VIDEO_EXTENSIONS.has(fmt);
}

export function isAudioItem(item) {
  if (!item) return false;
  const mime = normalizeMime(item.mimeType);
  if (mime.startsWith('audio/')) return true;
  if (mime.startsWith('video/')) return false;
  const fmt = typeof item.format === 'string' ? item.format.toLowerCase() : '';
  return AUDIO_EXTENSIONS.has(fmt);
}

export function classifyMedia({
  url,
  contentType = '',
  headers = [],
  source = 'network',
  pageTitle = '',
  width = null,
  height = null,
  duration = null,
  poster = '',
} = {}) {
  if (!url || typeof url !== 'string') return null;

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  const mimeType = normalizeMime(contentType || getHeader(headers, 'content-type'));
  const ext = getUrlExtension(parsed.pathname);

  if (EXCLUDED_EXTENSIONS.has(ext)) {
    return null;
  }
  if (EXCLUDED_MIME_TOKENS.some((token) => mimeType.includes(token))) {
    return null;
  }

  const isDirectExt = DIRECT_EXTENSIONS.has(ext);
  const isMediaMime = mimeType.startsWith('video/') || mimeType.startsWith('audio/');
  const isAllowedExtMime = !mimeType || isMediaMime || BINARY_FALLBACK_MIMES.has(mimeType);
  if (!isMediaMime && !(isDirectExt && isAllowedExtMime)) {
    return null;
  }

  const formatExt = isDirectExt
    ? ext
    : (MIME_TO_EXT[mimeType] || (mimeType.split('/')[1] || 'MEDIA').replace(/^x-/, ''));
  const format = formatExt.toUpperCase();

  const rawSegment = safeDecode(parsed.pathname.split('/').filter(Boolean).pop() || '');
  const filename = sanitizeFilename(rawSegment || pageTitle || 'media', mimeType || (isDirectExt ? `video/${ext}` : ''));
  const sizeBytes = extractSizeBytes(headers);

  const cleanWidth = Number.isFinite(width) && width > 0 ? Math.round(width) : null;
  const cleanHeight = Number.isFinite(height) && height > 0 ? Math.round(height) : null;
  const cleanDuration = Number.isFinite(duration) && duration > 0 ? duration : null;
  const cleanPoster = typeof poster === 'string' && /^https?:\/\//i.test(poster) ? poster : '';
  const quality = getQualityLabel(cleanWidth, cleanHeight) || inferQualityFromUrl(parsed.href);

  return {
    kind: 'direct',
    url: parsed.href,
    filename,
    mimeType,
    format,
    sizeBytes,
    width: cleanWidth,
    height: cleanHeight,
    duration: cleanDuration,
    poster: cleanPoster,
    quality,
    source,
    detectedAt: Date.now(),
  };
}

export function mergeMediaItems(existing = [], incoming = [], maxItems = 100) {
  const map = new Map();

  for (const item of existing) {
    if (item && item.url) {
      map.set(item.url, { ...item });
    }
  }

  for (const item of incoming) {
    if (!item || !item.url) continue;
    const prev = map.get(item.url);
    if (!prev) {
      map.set(item.url, { ...item });
      continue;
    }

    const sizeBytes =
      typeof item.sizeBytes === 'number' && typeof prev.sizeBytes === 'number'
        ? Math.max(prev.sizeBytes, item.sizeBytes)
        : (item.sizeBytes ?? prev.sizeBytes ?? null);

    const width = item.width || prev.width || null;
    const height = item.height || prev.height || null;
    const duration = item.duration || prev.duration || null;
    const poster = item.poster || prev.poster || '';
    const quality = getQualityLabel(width, height) || item.quality || prev.quality || null;
    const variants = Array.isArray(item.variants) && item.variants.length > 0
      ? item.variants
      : (Array.isArray(prev.variants) ? prev.variants : undefined);
    const childUrls = Array.isArray(item.childUrls) && item.childUrls.length > 0
      ? item.childUrls
      : (Array.isArray(prev.childUrls) ? prev.childUrls : undefined);

    const prevIsGeneric = !prev.filename || prev.filename.startsWith('media.') || prev.filename === 'video.mp4' || prev.filename === 'video.ts';
    const itemIsGeneric = !item.filename || item.filename.startsWith('media.') || item.filename === 'video.mp4' || item.filename === 'video.ts';

    map.set(item.url, {
      ...prev,
      ...item,
      kind: item.kind === 'hls' || prev.kind === 'hls' ? 'hls' : 'direct',
      filename: !prevIsGeneric || itemIsGeneric ? (prev.filename || item.filename) : item.filename,
      mimeType: item.mimeType || prev.mimeType || '',
      format: prev.format || item.format || 'MEDIA',
      sizeBytes,
      width,
      height,
      duration,
      poster,
      quality,
      ...(variants ? { variants } : {}),
      ...(childUrls ? { childUrls } : {}),
      source: prev.source === 'network' || item.source === 'network' ? 'network' : 'dom',
      detectedAt: Math.max(prev.detectedAt || 0, item.detectedAt || 0),
    });
  }

  return Array.from(map.values())
    .sort((a, b) => (b.detectedAt || 0) - (a.detectedAt || 0))
    .slice(0, maxItems);
}

function extractMediaTokens(url) {
  const tokens = new Set();
  if (!url || typeof url !== 'string') return tokens;
  const matches = url.match(/[a-f0-9]{16,}/gi);
  if (matches) {
    for (const m of matches) {
      tokens.add(m.toLowerCase());
    }
  }
  return tokens;
}

export function filterRedundantMediaItems(items = []) {
  const hlsItems = items.filter((item) => item && item.kind === 'hls');
  if (hlsItems.length === 0) return items;

  const coveredChildUrls = new Set();
  const hlsTokens = new Set();

  for (const hls of hlsItems) {
    if (Array.isArray(hls.childUrls)) {
      for (const u of hls.childUrls) {
        if (u && u !== hls.url) coveredChildUrls.add(u);
      }
    }
    if (Array.isArray(hls.variants)) {
      for (const v of hls.variants) {
        if (v?.url && v.url !== hls.url) coveredChildUrls.add(v.url);
        if (v?.audioUrl && v.audioUrl !== hls.url) coveredChildUrls.add(v.audioUrl);
      }
    }
    for (const tok of extractMediaTokens(hls.url)) {
      hlsTokens.add(tok);
    }
  }

  return items.filter((item) => {
    if (!item || !item.url) return false;

    if (item.kind === 'hls') {
      const isMaster =
        (Array.isArray(item.childUrls) && item.childUrls.length > 0) ||
        (Array.isArray(item.variants) && item.variants.some((v) => v?.url && v.url !== item.url));
      if (!isMaster && coveredChildUrls.has(item.url)) {
        return false;
      }
      return true;
    }

    // Hide CMAF sub-tracks (.cmfv. / .cmfa.) only when a detected HLS stream shares the same media ID token
    const isCmafTrack = /\.cmf[va]\./i.test(item.url) || /\/(expMp4|cmf[va])\//i.test(item.url);
    if (isCmafTrack) {
      if (coveredChildUrls.has(item.url)) return false;
      const itemTokens = extractMediaTokens(item.url);
      for (const tok of itemTokens) {
        if (hlsTokens.has(tok)) return false;
      }
    }

    return true;
  });
}

export function filterMediaItems(items = [], { query = '', type = 'all' } = {}) {
  const normalizedQuery = typeof query === 'string' ? query.trim().toLowerCase() : '';
  const normalizedType = typeof type === 'string' ? type.toLowerCase() : 'all';

  return items.filter((item) => {
    if (!item) return false;

    if (normalizedType === 'hls' && item.kind !== 'hls') {
      return false;
    }
    if (normalizedType === 'video' && item.kind !== 'hls' && !isVideoItem(item)) {
      return false;
    }
    if (normalizedType === 'audio' && !isAudioItem(item)) {
      return false;
    }

    if (!normalizedQuery) return true;

    const fields = [item.filename, item.url, item.format, item.quality];
    if (Array.isArray(item.variants)) {
      for (const v of item.variants) {
        if (v?.quality) fields.push(v.quality);
      }
    }
    return fields.some((field) => typeof field === 'string' && field.toLowerCase().includes(normalizedQuery));
  });
}
