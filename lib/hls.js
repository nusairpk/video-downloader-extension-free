import { getHeader, getQualityLabel, inferQualityFromUrl } from './media.js';

const HLS_MIME_TOKENS = [
  'mpegurl',
];

export async function fetchWithCredentialFallback(url, options = {}, fetchFn = globalThis.fetch) {
  if (typeof fetchFn !== 'function') {
    throw new Error('fetch is unavailable');
  }
  try {
    return await fetchFn(url, { ...options, credentials: 'include' });
  } catch (err) {
    if (options?.signal?.aborted || err?.name === 'AbortError') {
      throw err;
    }
    return await fetchFn(url, { ...options, credentials: 'omit' });
  }
}

function resolveUrl(rawUri, baseUrl) {
  try {
    return new URL(rawUri, baseUrl).href;
  } catch {
    return null;
  }
}

function parseAttributes(attrString) {
  const attrs = {};
  if (!attrString) return attrs;
  const regex = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/gi;
  let match;
  while ((match = regex.exec(attrString)) !== null) {
    const key = match[1].toUpperCase();
    const value = match[3] !== undefined ? match[3] : match[2].trim();
    attrs[key] = value;
  }
  return attrs;
}

function parseByteRange(rawRange, lastEndOffset) {
  if (!rawRange) return null;
  const cleaned = rawRange.replace(/^"|"$/g, '').trim();
  const match = /^(\d+)(?:@(\d+))?$/.exec(cleaned);
  if (!match) return null;
  const length = Number.parseInt(match[1], 10);
  if (!Number.isFinite(length) || length <= 0) return null;
  const start = match[2] !== undefined ? Number.parseInt(match[2], 10) : lastEndOffset;
  if (!Number.isFinite(start) || start < 0) return null;
  return { start, end: start + length - 1 };
}

export function isHlsCandidate({ url, contentType = '', headers = [] } = {}) {
  if (!url || typeof url !== 'string') return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  const pathname = parsed.pathname.toLowerCase();
  const mime = (contentType || getHeader(headers, 'content-type')).split(';')[0].trim().toLowerCase();

  if (pathname.endsWith('.m3u8')) {
    return !mime || mime.includes('mpegurl') || mime.startsWith('text/') || mime === 'application/octet-stream';
  }
  return HLS_MIME_TOKENS.some((token) => mime.includes(token));
}

export function parseM3u8(text, baseUrl) {
  if (!text || typeof text !== 'string' || !text.includes('#EXTM3U')) {
    return null;
  }

  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const isMaster = lines.some((line) => line.startsWith('#EXT-X-STREAM-INF:'));

  if (isMaster) {
    const audioGroups = new Map();
    const audioUrls = new Set();
    let isEncrypted = false;

    for (const line of lines) {
      if (line.startsWith('#EXT-X-SESSION-KEY:')) {
        const keyAttrs = parseAttributes(line.slice('#EXT-X-SESSION-KEY:'.length));
        if ((keyAttrs.METHOD || 'NONE').toUpperCase() !== 'NONE') {
          isEncrypted = true;
        }
        continue;
      }
      if (!line.startsWith('#EXT-X-MEDIA:')) continue;
      const attrs = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
      if ((attrs.TYPE || '').toUpperCase() !== 'AUDIO') continue;
      if (!attrs.URI || !attrs['GROUP-ID']) continue;
      const resolvedAudio = resolveUrl(attrs.URI, baseUrl);
      if (!resolvedAudio) continue;
      audioUrls.add(resolvedAudio);
      const groupId = attrs['GROUP-ID'];
      const track = {
        groupId,
        url: resolvedAudio,
        name: attrs.NAME || '',
        language: attrs.LANGUAGE || '',
        isDefault: (attrs.DEFAULT || '').toUpperCase() === 'YES',
        autoSelect: (attrs.AUTOSELECT || '').toUpperCase() === 'YES',
      };
      if (!audioGroups.has(groupId)) {
        audioGroups.set(groupId, []);
      }
      audioGroups.get(groupId).push(track);
    }

    const getAudioTracksForGroup = (groupId) => {
      if (!groupId || !audioGroups.has(groupId)) return [];
      const list = audioGroups.get(groupId);
      const ordered = [
        ...list.filter((t) => t.isDefault),
        ...list.filter((t) => !t.isDefault && t.autoSelect),
        ...list.filter((t) => !t.isDefault && !t.autoSelect),
      ];
      const seenUrls = new Set();
      const tracks = [];
      for (const t of ordered) {
        if (seenUrls.has(t.url)) continue;
        seenUrls.add(t.url);
        tracks.push({
          url: t.url,
          name: t.name,
          language: t.language,
          isDefault: t.isDefault,
        });
      }
      return tracks;
    };

    const variantsByUrl = new Map();
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
      const attrs = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));

      let uriLine = '';
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j].startsWith('#EXT-X-STREAM-INF:')) {
          i = j - 1;
          break;
        }
        if (!lines[j].startsWith('#')) {
          uriLine = lines[j];
          i = j;
          break;
        }
      }
      if (!uriLine) continue;
      const resolvedUrl = resolveUrl(uriLine, baseUrl);
      if (!resolvedUrl) continue;

      let width = null;
      let height = null;
      if (attrs.RESOLUTION) {
        const resMatch = /^(\d+)x(\d+)$/i.exec(attrs.RESOLUTION);
        if (resMatch) {
          width = Number.parseInt(resMatch[1], 10);
          height = Number.parseInt(resMatch[2], 10);
        }
      }

      const bandwidth = attrs.BANDWIDTH ? Number.parseInt(attrs.BANDWIDTH, 10) : 0;
      const audioTracks = getAudioTracksForGroup(attrs.AUDIO);
      const audioTrack = audioTracks[0] || null;
      const quality =
        getQualityLabel(width, height) ||
        inferQualityFromUrl(resolvedUrl) ||
        (bandwidth > 0 ? `${Math.round(bandwidth / 1000)}k` : 'Auto');

      const variant = {
        url: resolvedUrl,
        bandwidth: Number.isFinite(bandwidth) ? bandwidth : 0,
        width,
        height,
        quality,
        codecs: attrs.CODECS || '',
        audioGroupId: attrs.AUDIO || null,
        audioUrl: audioTrack ? audioTrack.url : null,
        audioTracks,
      };

      // The same video URL is often listed once per audio group (AAC, AC-3, EC-3).
      // Prefer AAC: AC-3/EC-3 audio plays silent in browsers and most default players.
      const existing = variantsByUrl.get(resolvedUrl);
      const isAac = (v) => /mp4a/i.test(v.codecs);
      if (
        !existing ||
        (isAac(variant) && !isAac(existing)) ||
        (isAac(variant) === isAac(existing) && variant.bandwidth > existing.bandwidth)
      ) {
        variantsByUrl.set(resolvedUrl, variant);
      }
    }

    const isDolbyOnlyAudio = (v) => /\b(ac-3|ec-3)\b/i.test(v.codecs) && !/mp4a/i.test(v.codecs);
    const sortedVariants = Array.from(variantsByUrl.values()).sort((a, b) => {
      const aPixels = a.width && a.height ? a.width * a.height : 0;
      const bPixels = b.width && b.height ? b.width * b.height : 0;
      if (bPixels !== aPixels) return bPixels - aPixels;
      if (isDolbyOnlyAudio(a) !== isDolbyOnlyAudio(b)) {
        return isDolbyOnlyAudio(a) ? 1 : -1;
      }
      return (b.bandwidth || 0) - (a.bandwidth || 0);
    });

    // Keep all variant + audio URLs in childUrls so lower-bitrate duplicates never surface as separate cards
    const childUrls = [
      ...sortedVariants.map((v) => v.url),
      ...Array.from(audioUrls),
    ];

    // Keep only the highest-bandwidth variant per resolution
    const seenResolutions = new Set();
    const variants = sortedVariants.filter((v) => {
      if (!v.width || !v.height) return true;
      const key = `${v.width}x${v.height}`;
      if (seenResolutions.has(key)) return false;
      seenResolutions.add(key);
      return true;
    });

    return {
      type: 'master',
      isEncrypted,
      variants,
      childUrls,
    };
  }

  // Media playlist
  let initSegment = null;
  let isEncrypted = false;
  let hasEndList = false;
  let totalDuration = 0;
  let pendingDuration = 0;
  let pendingRawByteRange = null;
  const lastEndByUri = new Map();
  const segments = [];

  for (const line of lines) {
    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-KEY:'.length));
      const method = (attrs.METHOD || 'NONE').toUpperCase();
      if (method !== 'NONE') {
        isEncrypted = true;
      }
      continue;
    }

    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MAP:'.length));
      if (attrs.URI) {
        const resolvedMap = resolveUrl(attrs.URI, baseUrl);
        if (resolvedMap) {
          const mapRange = parseByteRange(attrs.BYTERANGE, 0);
          initSegment = { url: resolvedMap, byteRange: mapRange };
        }
      }
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      const durStr = line.slice('#EXTINF:'.length).split(',')[0].trim();
      const dur = Number.parseFloat(durStr);
      pendingDuration = Number.isFinite(dur) && dur > 0 ? dur : 0;
      continue;
    }

    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingRawByteRange = line.slice('#EXT-X-BYTERANGE:'.length).trim();
      continue;
    }

    if (line === '#EXT-X-ENDLIST') {
      hasEndList = true;
      continue;
    }

    if (line.startsWith('#')) {
      continue;
    }

    const dur = pendingDuration;
    const rawRange = pendingRawByteRange;
    pendingDuration = 0;
    pendingRawByteRange = null;

    const resolvedSeg = resolveUrl(line, baseUrl);
    if (!resolvedSeg) continue;

    let segRange = null;
    if (rawRange) {
      const prevEnd = lastEndByUri.get(resolvedSeg) || 0;
      segRange = parseByteRange(rawRange, prevEnd);
      if (segRange) {
        lastEndByUri.set(resolvedSeg, segRange.end + 1);
      }
    }

    segments.push({
      url: resolvedSeg,
      duration: dur,
      byteRange: segRange,
    });
    totalDuration += dur;
  }

  const firstSegPath = segments[0] ? new URL(segments[0].url).pathname.toLowerCase() : '';
  const isFmp4 =
    Boolean(initSegment) ||
    /\.(m4s|mp4|m4v|m4a|cmfv|cmfa)$/i.test(firstSegPath);

  return {
    type: 'media',
    container: isFmp4 ? 'fmp4' : 'ts',
    initSegment,
    segments,
    totalDuration: Math.round(totalDuration * 1000) / 1000,
    isEncrypted,
    isLive: !hasEndList && segments.length > 0,
  };
}
