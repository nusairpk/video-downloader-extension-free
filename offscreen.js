import { fetchWithCredentialFallback, parseM3u8 } from './lib/hls.js';
import { formatBytes, sanitizeFilename } from './lib/media.js';
import { muxFmp4Chunks } from './lib/mp4-muxer.js';
import { Transmuxer } from './lib/vendor/mux-mp4.js';

const CONCURRENCY = 4;
const activeControllers = new Map();

function createAbortError() {
  const err = new Error('Download cancelled.');
  err.name = 'AbortError';
  return err;
}

function isAbortError(err, signal) {
  return Boolean(signal?.aborted || err?.name === 'AbortError');
}

function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  if (total < 60) return `${total}s`;
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  if (mins < 60) return `${mins}m ${secs}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m`;
}

export function cancelHlsJob(jobId, controllers = activeControllers) {
  if (!jobId || !controllers) return false;
  const controller = controllers.get(jobId);
  if (!controller) return false;
  controller.abort();
  return true;
}

export function transmuxToFmp4(segments, trackType) {
  const transmuxer = new Transmuxer({ remux: false, keepOriginalTimestamps: true });
  const out = [];
  let hasInit = false;
  transmuxer.on('data', (seg) => {
    if (seg.type !== trackType || !(seg.data?.byteLength > 0)) return;
    if (!hasInit && seg.initSegment) {
      hasInit = true;
      out.push(seg.initSegment);
    }
    out.push(seg.data);
  });
  for (const seg of segments) {
    transmuxer.push(seg instanceof Uint8Array ? seg : new Uint8Array(seg));
    transmuxer.flush();
  }
  return out;
}

function defaultSendMessage(msg) {
  return globalThis.chrome.runtime.sendMessage(msg);
}

function emitProgress(sendMessage, jobId, streamUrl, phase, percent, message, extra = {}) {
  try {
    Promise.resolve(
      sendMessage({
        type: 'HLS_PROGRESS',
        jobId,
        streamUrl,
        phase,
        percent,
        message,
        ...extra,
      })
    ).catch(() => {});
  } catch {
    // Popup or background may not be listening
  }
}

export async function fetchWithRange(url, byteRange, fetchFn = globalThis.fetch, fullCache = null, signal = undefined) {
  if (signal?.aborted) {
    throw createAbortError();
  }
  const hasRange = Boolean(byteRange && Number.isFinite(byteRange.start) && Number.isFinite(byteRange.end));

  if (hasRange && fullCache && fullCache.has(url)) {
    const cached = fullCache.get(url);
    return cached.slice(byteRange.start, byteRange.end + 1);
  }

  const headers = {};
  if (hasRange) {
    headers.Range = `bytes=${byteRange.start}-${byteRange.end}`;
  }

  const res = await fetchWithCredentialFallback(url, { headers, ...(signal ? { signal } : {}) }, fetchFn);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching segment`);
  }

  const buf = await res.arrayBuffer();
  if (signal?.aborted) {
    throw createAbortError();
  }
  const bytes = new Uint8Array(buf);

  // If server ignored Range header and returned 200 OK full resource, cache once and slice
  if (hasRange && res.status === 200) {
    if (fullCache) {
      fullCache.set(url, bytes);
    }
    return bytes.slice(byteRange.start, byteRange.end + 1);
  }
  return bytes;
}

async function fetchPlaylist(url, fetchFn = globalThis.fetch, depth = 0, signal = undefined) {
  if (signal?.aborted) {
    throw createAbortError();
  }
  if (depth > 3) {
    throw new Error('HLS playlist redirect depth exceeded.');
  }
  const res = await fetchWithCredentialFallback(url, signal ? { signal } : {}, fetchFn);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching playlist`);
  }
  const text = await res.text();
  if (signal?.aborted) {
    throw createAbortError();
  }
  const parsed = parseM3u8(text, url);
  if (!parsed) {
    throw new Error('Invalid HLS playlist.');
  }
  if (parsed.isEncrypted) {
    throw new Error('Encrypted/DRM HLS streams are not supported.');
  }
  if (parsed.type === 'master') {
    if (parsed.variants.length === 0) {
      throw new Error('No playable variants in HLS playlist.');
    }
    return await fetchPlaylist(parsed.variants[0].url, fetchFn, depth + 1, signal);
  }
  if (parsed.segments.length === 0) {
    throw new Error('HLS playlist has no media segments.');
  }
  return parsed;
}

export async function fetchTrackSegments(playlist, onUnitDone, fetchFn = globalThis.fetch, signal = undefined) {
  const tasks = [];
  if (playlist.initSegment) {
    tasks.push({ url: playlist.initSegment.url, byteRange: playlist.initSegment.byteRange });
  }
  for (const seg of playlist.segments) {
    tasks.push({ url: seg.url, byteRange: seg.byteRange });
  }

  if (tasks.length === 0) return [];

  const results = new Array(tasks.length);
  const fullCache = new Map();
  const probedUrls = new Set();
  const inFlightProbes = new Map();
  let cursor = 0;

  async function worker() {
    while (cursor < tasks.length) {
      if (signal?.aborted) {
        throw createAbortError();
      }
      const idx = cursor;
      cursor += 1;
      const task = tasks[idx];

      if (task.byteRange && !fullCache.has(task.url)) {
        if (!probedUrls.has(task.url)) {
          probedUrls.add(task.url);
          let resolveProbe;
          const probePromise = new Promise((resolve) => {
            resolveProbe = resolve;
          });
          inFlightProbes.set(task.url, probePromise);
          try {
            results[idx] = await fetchWithRange(task.url, task.byteRange, fetchFn, fullCache, signal);
          } finally {
            inFlightProbes.delete(task.url);
            resolveProbe();
          }
          onUnitDone(results[idx].byteLength);
          continue;
        }
        const pendingProbe = inFlightProbes.get(task.url);
        if (pendingProbe) {
          await pendingProbe;
          if (signal?.aborted) {
            throw createAbortError();
          }
        }
      }

      results[idx] = await fetchWithRange(task.url, task.byteRange, fetchFn, fullCache, signal);
      onUnitDone(results[idx].byteLength);
    }
  }

  const workerCount = Math.min(CONCURRENCY, tasks.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

function assembleHlsFiles(stem, videoPlaylist, videoBuffers, audioPlaylist, audioBuffers) {
  const mp4File = (name, vBufs, aBufs = []) => ({
    chunks: muxFmp4Chunks(vBufs, aBufs),
    mimeType: 'video/mp4',
    filename: sanitizeFilename(name, 'video/mp4'),
  });

  if (!audioPlaylist) {
    if (videoPlaylist.container === 'fmp4') return [mp4File(stem, videoBuffers)];
    return [{ chunks: videoBuffers.slice(), mimeType: 'video/mp2t', filename: sanitizeFilename(stem, 'video/mp2t') }];
  }

  const videoFmp4 = videoPlaylist.container === 'fmp4' ? videoBuffers : transmuxToFmp4(videoBuffers, 'video');
  const audioFmp4 = audioPlaylist.container === 'fmp4' ? audioBuffers : transmuxToFmp4(audioBuffers, 'audio');
  if (videoFmp4.length > 0 && audioFmp4.length > 0) {
    return [mp4File(stem, videoFmp4, audioFmp4)];
  }

  // Fallback if a track uses a codec mux.js cannot transmux (e.g. non-AAC audio in TS)
  const files = [
    videoFmp4.length > 0
      ? mp4File(stem, videoFmp4)
      : { chunks: videoBuffers.slice(), mimeType: 'video/mp2t', filename: sanitizeFilename(stem, 'video/mp2t') },
  ];
  if (audioBuffers.length > 0) {
    const audioMime =
      audioPlaylist.container === 'fmp4'
        ? 'audio/mp4'
        : /\.aac$/i.test(new URL(audioPlaylist.segments[0].url).pathname) ? 'audio/aac' : 'video/mp2t';
    files.push({
      chunks: audioMime === 'audio/mp4' ? muxFmp4Chunks(audioBuffers) : audioBuffers.slice(),
      mimeType: audioMime,
      filename: sanitizeFilename(`${stem} (audio)`, audioMime),
    });
  }
  return files;
}

function assembleAudioOnlyFile(stem, audioPlaylist, audioBuffers) {
  if (audioPlaylist.container === 'fmp4') {
    return {
      chunks: muxFmp4Chunks(audioBuffers),
      mimeType: 'audio/mp4',
      filename: sanitizeFilename(stem, 'audio/mp4'),
    };
  }
  const audioFmp4 = transmuxToFmp4(audioBuffers, 'audio');
  if (audioFmp4.length > 0) {
    return {
      chunks: muxFmp4Chunks(audioFmp4),
      mimeType: 'audio/mp4',
      filename: sanitizeFilename(stem, 'audio/mp4'),
    };
  }
  const firstSegUrl = audioPlaylist.segments[0]?.url || '';
  let pathname = '';
  try {
    pathname = new URL(firstSegUrl).pathname;
  } catch {
    pathname = firstSegUrl;
  }
  if (/\.aac$/i.test(pathname)) {
    return {
      chunks: audioBuffers.slice(),
      mimeType: 'audio/aac',
      filename: sanitizeFilename(stem, 'audio/aac'),
    };
  }
  throw new Error('No extractable audio track found in this stream.');
}

export async function runHlsJob(
  { jobId, url, audioUrl, audioOnly = false, streamUrl, filename },
  {
    fetchFn = globalThis.fetch,
    sendMessage = defaultSendMessage,
    createObjectURL = (blob) => URL.createObjectURL(blob),
    revokeObjectURL = (blobUrl) => URL.revokeObjectURL(blobUrl),
    controllers = activeControllers,
    now = () => Date.now(),
    signal = undefined,
  } = {}
) {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else if (typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  if (jobId && controllers) {
    controllers.set(jobId, controller);
  }

  try {
    if (controller.signal.aborted) {
      throw createAbortError();
    }

    emitProgress(sendMessage, jobId, streamUrl, 'fetching', 2, 'Reading HLS playlist...');

    const isAudioOnly = Boolean(audioOnly);
    const targetAudioUrl = isAudioOnly ? (audioUrl || url) : null;
    const videoPlaylist = isAudioOnly ? null : await fetchPlaylist(url, fetchFn, 0, controller.signal);
    const audioPlaylist = isAudioOnly
      ? await fetchPlaylist(targetAudioUrl, fetchFn, 0, controller.signal)
      : (audioUrl ? await fetchPlaylist(audioUrl, fetchFn, 0, controller.signal) : null);

    const totalUnits =
      (videoPlaylist ? (videoPlaylist.initSegment ? 1 : 0) + videoPlaylist.segments.length : 0) +
      (audioPlaylist ? (audioPlaylist.initSegment ? 1 : 0) + audioPlaylist.segments.length : 0);

    let completedUnits = 0;
    let downloadedBytes = 0;
    const downloadStartedAt = now();
    const onUnitDone = (unitBytes = 0) => {
      completedUnits += 1;
      downloadedBytes += Number.isFinite(unitBytes) ? unitBytes : 0;
      const pct = Math.min(92, Math.round((completedUnits / Math.max(1, totalUnits)) * 90) + 2);
      let etaSeconds = null;
      if (completedUnits >= 2 && completedUnits < totalUnits) {
        const elapsedSec = (now() - downloadStartedAt) / 1000;
        if (elapsedSec >= 0.5) {
          etaSeconds = Math.max(1, Math.round((elapsedSec / completedUnits) * (totalUnits - completedUnits)));
        }
      }
      const etaStr = etaSeconds !== null ? formatEta(etaSeconds) : '';
      const label = `Downloading ${completedUnits}/${totalUnits} · ${formatBytes(downloadedBytes)}${etaStr ? ` · ~${etaStr} left` : ''}`;
      emitProgress(
        sendMessage,
        jobId,
        streamUrl,
        'fetching',
        pct,
        label,
        { bytesDownloaded: downloadedBytes, etaSeconds }
      );
    };

    const [videoBuffers, audioBuffers] = await Promise.all([
      videoPlaylist ? fetchTrackSegments(videoPlaylist, onUnitDone, fetchFn, controller.signal) : Promise.resolve([]),
      audioPlaylist ? fetchTrackSegments(audioPlaylist, onUnitDone, fetchFn, controller.signal) : Promise.resolve([]),
    ]);

    if (controller.signal.aborted) {
      throw createAbortError();
    }

    const stem = (filename || 'video').replace(/\.(mp4|ts|m4a|aac)$/i, '');
    let files;
    if (isAudioOnly) {
      emitProgress(sendMessage, jobId, streamUrl, 'muxing', 95, 'Assembling audio...', {
        bytesDownloaded: downloadedBytes,
      });
      files = [assembleAudioOnlyFile(stem, audioPlaylist, audioBuffers)];
    } else {
      emitProgress(
        sendMessage,
        jobId,
        streamUrl,
        'muxing',
        95,
        audioPlaylist ? 'Muxing video + audio...' : 'Assembling file...',
        { bytesDownloaded: downloadedBytes }
      );
      files = assembleHlsFiles(stem, videoPlaylist, videoBuffers, audioPlaylist, audioBuffers);
    }

    videoBuffers.length = 0;
    audioBuffers.length = 0;

    for (let i = 0; i < files.length; i += 1) {
      if (controller.signal.aborted) {
        throw createAbortError();
      }
      const blob = new Blob(files[i].chunks, { type: files[i].mimeType });
      files[i].chunks = null;
      const blobUrl = createObjectURL(blob);
      const res = await sendMessage({
        type: 'OFFSCREEN_BLOB_READY',
        jobId,
        streamUrl,
        blobUrl,
        filename: files[i].filename,
        keepJob: i < files.length - 1,
      });
      if (!res?.ok) {
        revokeObjectURL(blobUrl);
        emitProgress(sendMessage, jobId, streamUrl, 'error', 0, res?.error || 'Download failed.');
        return;
      }
    }

    emitProgress(sendMessage, jobId, streamUrl, 'done', 100, `Saved ${files.map((f) => f.filename).join(' + ')}`, {
      bytesDownloaded: downloadedBytes,
    });
  } catch (err) {
    if (isAbortError(err, controller.signal)) {
      emitProgress(sendMessage, jobId, streamUrl, 'cancelled', 0, 'Download cancelled.');
    } else {
      emitProgress(sendMessage, jobId, streamUrl, 'error', 0, err?.message || 'HLS download failed.');
    }
  } finally {
    if (jobId && controllers) {
      controllers.delete(jobId);
    }
    if (signal && typeof signal.removeEventListener === 'function') {
      signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

export function createJobQueue({
  maxConcurrent = 2,
  runJob = (job) => runHlsJob(job),
  sendMessage = defaultSendMessage,
  cancelActive = cancelHlsJob,
} = {}) {
  const pending = [];
  let running = 0;

  function pump() {
    while (running < maxConcurrent && pending.length > 0) {
      const nextJob = pending.shift();
      running += 1;
      Promise.resolve()
        .then(() => runJob(nextJob))
        .catch(() => {})
        .finally(() => {
          running -= 1;
          pump();
        });
    }
  }

  return {
    enqueue(job) {
      if (running >= maxConcurrent) {
        pending.push(job);
        emitProgress(sendMessage, job.jobId, job.streamUrl, 'queued', 0, 'Queued...');
        return;
      }
      pending.push(job);
      pump();
    },
    cancel(jobId) {
      const idx = pending.findIndex((item) => item?.jobId === jobId);
      if (idx !== -1) {
        const [removed] = pending.splice(idx, 1);
        emitProgress(sendMessage, removed.jobId, removed.streamUrl, 'cancelled', 0, 'Download cancelled.');
        return true;
      }
      return cancelActive(jobId);
    },
  };
}

const defaultJobQueue = createJobQueue({ maxConcurrent: 2, runJob: (msg) => runHlsJob(msg) });

if (typeof globalThis.chrome !== 'undefined' && globalThis.chrome?.runtime?.onMessage) {
  globalThis.chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'OFFSCREEN_DOWNLOAD_HLS') {
      defaultJobQueue.enqueue(message);
      sendResponse({ ok: true });
      return false;
    }
    if (message?.type === 'OFFSCREEN_CANCEL_HLS' && typeof message.jobId === 'string') {
      defaultJobQueue.cancel(message.jobId);
      sendResponse({ ok: true });
      return false;
    }
    if (message?.type === 'OFFSCREEN_REVOKE_BLOB' && typeof message.blobUrl === 'string') {
      URL.revokeObjectURL(message.blobUrl);
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });
}
