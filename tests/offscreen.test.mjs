import test from 'node:test';
import assert from 'node:assert/strict';
import { cancelHlsJob, createJobQueue, fetchTrackSegments, runHlsJob } from '../offscreen.js';

test('fetchTrackSegments caches HTTP 200 full responses so repeated byte-range segments fetch only once', async () => {
  let fetchCount = 0;
  const fullData = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const fetchFn = async () => {
    fetchCount += 1;
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => fullData.buffer.slice(0),
    };
  };

  const playlist = {
    initSegment: { url: 'https://cdn.example/one.mp4', byteRange: { start: 0, end: 1 } },
    segments: [
      { url: 'https://cdn.example/one.mp4', byteRange: { start: 2, end: 5 } },
      { url: 'https://cdn.example/one.mp4', byteRange: { start: 6, end: 9 } },
    ],
  };

  let progressCalls = 0;
  const chunks = await fetchTrackSegments(playlist, () => { progressCalls += 1; }, fetchFn);
  assert.equal(fetchCount, 1);
  assert.equal(progressCalls, 3);
  assert.deepEqual(Array.from(chunks[0]), [0, 1]);
  assert.deepEqual(Array.from(chunks[1]), [2, 3, 4, 5]);
  assert.deepEqual(Array.from(chunks[2]), [6, 7, 8, 9]);
});

test('runHlsJob emits error on encrypted HLS playlist and emits OFFSCREEN_BLOB_READY for valid TS stream', async () => {
  const messages = [];
  const createdBlobs = [];
  const deps = {
    fetchFn: async (url) => {
      if (url.endsWith('enc.m3u8')) {
        return {
          ok: true,
          status: 200,
          text: async () => '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXTINF:4,\nseg.ts\n#EXT-X-ENDLIST',
        };
      }
      if (url.endsWith('ok.m3u8')) {
        return {
          ok: true,
          status: 200,
          text: async () => '#EXTM3U\n#EXTINF:4,\nseg1.ts\n#EXTINF:4,\nseg2.ts\n#EXT-X-ENDLIST',
        };
      }
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => new Uint8Array([0x47, 0x00, 0x01]).buffer,
      };
    },
    sendMessage: async (msg) => {
      messages.push(msg);
      return { ok: true };
    },
    createObjectURL: (blob) => {
      createdBlobs.push(blob);
      return 'blob:chrome-extension://test/1';
    },
    revokeObjectURL: () => {},
  };

  await runHlsJob({ jobId: 'j1', url: 'https://cdn.example/enc.m3u8', streamUrl: 'https://cdn.example/enc.m3u8', filename: 'x.mp4' }, deps);
  assert.equal(messages.at(-1).phase, 'error');
  assert.match(messages.at(-1).message, /Encrypted\/DRM/i);

  messages.length = 0;
  await runHlsJob({ jobId: 'j2', url: 'https://cdn.example/ok.m3u8', streamUrl: 'https://cdn.example/ok.m3u8', filename: 'Part 1.2.mp4' }, deps);
  const blobReady = messages.find((m) => m.type === 'OFFSCREEN_BLOB_READY');
  assert.ok(blobReady);
  assert.equal(blobReady.filename, 'Part 1.2.ts');
  assert.equal(createdBlobs[0].size, 6);
  assert.equal(messages.at(-1).phase, 'done');
});

// Tiny valid H.264 64x64 MPEG-TS (1.5 KB) and AAC MPEG-TS (752 B) segments
const TINY_VIDEO_TS = Uint8Array.from(
  Buffer.from(
    'R0AREABC8CUAAcEAAP8B/wAB/IAUSBIBBkZGbXBlZwlTZXJ2aWNlMDF3fEPK//////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////9HQAAQAACwDQABwQAAAAHwACqxBLL//////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////0dQABAAArASAAHBAADhAPAAG+EA8AAVvU1W////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////R0EAMAdQAAB7DH4AAAAB4AAAgIAFIQAH2GEAAAABCfAAAAABZ2QACqzZRCbARAAAAwAEAAADAFA8SJZYAAAAAWjr48siwAAAAQYF//+q3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE2NSByMzIyMyAwNDgwY2IwIC0gSC4yNjQvTVBFRy00IEFWQyBjb2RlYyAtIENvcHlsZWZ0IDIwMDMtMjAyNSAtIGh0dHA6Ly93d3cudmlkZW9HAQARbGFuLm9yZy94MjY0Lmh0bWwgLSBvcHRpb25zOiBjYWJhYz0xIHJlZj0zIGRlYmxvY2s9MTowOjAgYW5hbHlzZT0weDM6MHgxMTMgbWU9aGV4IHN1Ym1lPTcgcHN5PTEgcHN5X3JkPTEuMDA6MC4wMCBtaXhlZF9yZWY9MSBtZV9yYW5nZT0xNiBjaHJvbWFfbWU9MSB0cmVsbGlzPTEgOHg4ZGN0PTEgY3FtPTAgZGVhZHpvbmU9MkcBABIxLDExIGZhc3RfcHNraXA9MSBjaHJvbWFfcXBfb2Zmc2V0PS0yIHRocmVhZHM9MiBsb29rYWhlYWRfdGhyZWFkcz0xIHNsaWNlZF90aHJlYWRzPTAgbnI9MCBkZWNpbWF0ZT0xIGludGVybGFjZWQ9MCBibHVyYXlfY29tcGF0PTAgY29uc3RyYWluZWRfaW50cmE9MCBiZnJhbWVzPTMgYl9weXJhbWlkPTIgYl9hZGFwdD0xIGJfRwEAE2JpYXM9MCBkaXJlY3Q9MSB3ZWlnaHRiPTEgb3Blbl9nb3A9MCB3ZWlnaHRwPTIga2V5aW50PTI1MCBrZXlpbnRfbWluPTEwIHNjZW5lY3V0PTQwIGludHJhX3JlZnJlc2g9MCByY19sb29rYWhlYWQ9NDAgcmM9Y3JmIG1idHJlZT0xIGNyZj0yMy4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9NCBpcF9yYXRHAQA0gQD//////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////2lvPTEuNDAgYXE9MToxLjAwAIAAAAFliIQAN//+9vD+BTZWBFCXEc3ofP0ABVdr2uHiL/9UYQ==',
    'base64'
  )
);
const TINY_AUDIO_TS = Uint8Array.from(
  Buffer.from(
    'R0AREABC8CUAAcEAAP8B/wAB/IAUSBIBBkZGbXBlZwlTZXJ2aWNlMDF3fEPK//////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////9HQAAQAACwDQABwQAAAAHwACqxBLL//////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////0dQABAAArASAAHBAADhAPAAD+EA8AC2m8DZ////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////R0EAMFZQAAB7DH4A/////////////////////////////////////////////////////////////////////////////////////////////////////////wAAAcAAW4CABSEAB9hh//FQQAOf/N4CAExhdmM2My4yNC4xMDAAAABADv/xUEABf/wAACAH//FQQAF//AAAIAf/8VBAAX/8AAAgB//xUEABf/wAACAH//FQQAF//AAAIAc=',
    'base64'
  )
);

test('runHlsJob remuxes separate TS video and TS audio into a single MP4 with both tracks', async () => {
  const messages = [];
  const blobs = [];
  const playlists = {
    'https://cdn.example/v.m3u8': '#EXTM3U\n#EXTINF:0.1,\nv1.ts\n#EXT-X-ENDLIST',
    'https://cdn.example/a.m3u8': '#EXTM3U\n#EXTINF:0.1,\na1.ts\n#EXT-X-ENDLIST',
  };
  await runHlsJob(
    { jobId: 'j3', url: 'https://cdn.example/v.m3u8', audioUrl: 'https://cdn.example/a.m3u8', streamUrl: 's', filename: 'Clip.mp4' },
    {
      fetchFn: async (url) => ({
        ok: true,
        status: 200,
        text: async () => playlists[url],
        arrayBuffer: async () => (url.endsWith('v1.ts') ? TINY_VIDEO_TS : TINY_AUDIO_TS).buffer.slice(0),
      }),
      sendMessage: async (msg) => { messages.push(msg); return { ok: true }; },
      createObjectURL: (blob) => { blobs.push(blob); return 'blob:x'; },
      revokeObjectURL: () => {},
    }
  );
  const files = messages.filter((m) => m.type === 'OFFSCREEN_BLOB_READY');
  assert.deepEqual(files.map((f) => [f.filename, f.keepJob]), [['Clip.mp4', false]]);
  assert.equal(blobs[0].type, 'video/mp4');
  const bytes = Buffer.from(await blobs[0].arrayBuffer()).toString('latin1');
  assert.equal((bytes.match(/trak/g) || []).length, 2);
  assert.ok(bytes.includes('avc1') && bytes.includes('mp4a'));
  assert.equal(messages.at(-1).phase, 'done');
});

test('runHlsJob falls back to saving companion audio if audio stream cannot be transmuxed', async () => {
  const messages = [];
  const playlists = {
    'https://cdn.example/v.m3u8': '#EXTM3U\n#EXTINF:4,\nv1.ts\n#EXT-X-ENDLIST',
    'https://cdn.example/a.m3u8': '#EXTM3U\n#EXTINF:4,\na1.aac\n#EXT-X-ENDLIST',
  };
  await runHlsJob(
    { jobId: 'j4', url: 'https://cdn.example/v.m3u8', audioUrl: 'https://cdn.example/a.m3u8', streamUrl: 's', filename: 'Clip.mp4' },
    {
      fetchFn: async (url) => ({
        ok: true,
        status: 200,
        text: async () => playlists[url],
        arrayBuffer: async () => new Uint8Array([1, 2]).buffer,
      }),
      sendMessage: async (msg) => { messages.push(msg); return { ok: true }; },
      createObjectURL: () => 'blob:x',
      revokeObjectURL: () => {},
    }
  );
  const files = messages.filter((m) => m.type === 'OFFSCREEN_BLOB_READY');
  assert.deepEqual(files.map((f) => [f.filename, f.keepJob]), [['Clip.ts', true], ['Clip (audio).aac', false]]);
  assert.equal(messages.at(-1).phase, 'done');
});

test('runHlsJob audioOnly fetches only audioUrl and outputs an .m4a file', async () => {
  const messages = [];
  const blobs = [];
  const fetchedUrls = [];
  const audioPlaylist = '#EXTM3U\n#EXTINF:0.1,\na1.ts\n#EXT-X-ENDLIST';

  await runHlsJob(
    {
      jobId: 'j_audio',
      url: 'https://cdn.example/video_should_not_fetch.m3u8',
      audioUrl: 'https://cdn.example/audio.m3u8',
      audioOnly: true,
      streamUrl: 'https://cdn.example/master.m3u8',
      filename: 'Song.m4a',
    },
    {
      fetchFn: async (url) => {
        fetchedUrls.push(url);
        return {
          ok: true,
          status: 200,
          text: async () => audioPlaylist,
          arrayBuffer: async () => TINY_AUDIO_TS.buffer.slice(0),
        };
      },
      sendMessage: async (msg) => { messages.push(msg); return { ok: true }; },
      createObjectURL: (blob) => { blobs.push(blob); return 'blob:audio'; },
      revokeObjectURL: () => {},
    }
  );

  assert.deepEqual(fetchedUrls, ['https://cdn.example/audio.m3u8', 'https://cdn.example/a1.ts']);
  const blobReady = messages.find((m) => m.type === 'OFFSCREEN_BLOB_READY');
  assert.ok(blobReady);
  assert.equal(blobReady.filename, 'Song.m4a');
  assert.equal(blobs[0].type, 'audio/mp4');
  const bytes = Buffer.from(await blobs[0].arrayBuffer()).toString('latin1');
  assert.equal((bytes.match(/trak/g) || []).length, 1);
  assert.ok(bytes.includes('mp4a'));
  assert.equal(messages.at(-1).phase, 'done');
});

test('runHlsJob reports bytesDownloaded/ETA and emits cancelled when aborted mid-flight', async () => {
  const messages = [];
  let tick = 0;
  let cancelled = false;
  const controllers = new Map();
  const playlist = '#EXTM3U\n#EXTINF:2,\ns1.ts\n#EXTINF:2,\ns2.ts\n#EXTINF:2,\ns3.ts\n#EXTINF:2,\ns4.ts\n#EXTINF:2,\ns5.ts\n#EXT-X-ENDLIST';

  await runHlsJob(
    {
      jobId: 'j_cancel',
      url: 'https://cdn.example/live.m3u8',
      streamUrl: 'https://cdn.example/live.m3u8',
      filename: 'Clip.mp4',
    },
    {
      controllers,
      now: () => {
        tick += 600;
        return tick;
      },
      fetchFn: async (url, opts) => {
        if (url.endsWith('.m3u8')) {
          return { ok: true, status: 200, text: async () => playlist };
        }
        if (url.endsWith('s5.ts')) {
          await new Promise((r) => setTimeout(r, 15));
        }
        if (opts?.signal?.aborted) {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          throw err;
        }
        return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array(2048).buffer };
      },
      sendMessage: async (msg) => {
        messages.push(msg);
        if (!cancelled && msg.phase === 'fetching' && msg.bytesDownloaded >= 4096) {
          cancelled = true;
          assert.equal(cancelHlsJob('j_cancel', controllers), true);
        }
        return { ok: true };
      },
      createObjectURL: () => 'blob:x',
      revokeObjectURL: () => {},
    }
  );

  assert.equal(messages.some((m) => m.phase === 'fetching' && m.bytesDownloaded >= 4096 && m.etaSeconds > 0), true);
  assert.equal(messages.some((m) => m.type === 'OFFSCREEN_BLOB_READY'), false);
  assert.equal(messages.at(-1).phase, 'cancelled');
  assert.equal(controllers.has('j_cancel'), false);
});

test('createJobQueue limits concurrency to maxConcurrent and cancels queued jobs before execution', async () => {
  const messages = [];
  const started = [];
  const resolvers = new Map();

  const queue = createJobQueue({
    maxConcurrent: 2,
    sendMessage: async (msg) => { messages.push(msg); return { ok: true }; },
    runJob: (job) => {
      started.push(job.jobId);
      return new Promise((resolve) => {
        resolvers.set(job.jobId, resolve);
      });
    },
    cancelActive: () => false,
  });

  queue.enqueue({ jobId: 'q1', streamUrl: 's1' });
  queue.enqueue({ jobId: 'q2', streamUrl: 's2' });
  queue.enqueue({ jobId: 'q3', streamUrl: 's3' });
  queue.enqueue({ jobId: 'q4', streamUrl: 's4' });

  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(started, ['q1', 'q2']);
  assert.ok(messages.some((m) => m.jobId === 'q3' && m.phase === 'queued'));
  assert.ok(messages.some((m) => m.jobId === 'q4' && m.phase === 'queued'));

  // Cancel q3 while still queued
  assert.equal(queue.cancel('q3'), true);
  assert.ok(messages.some((m) => m.jobId === 'q3' && m.phase === 'cancelled'));

  // Finish q1 -> q4 starts, q3 never runs
  resolvers.get('q1')();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(started, ['q1', 'q2', 'q4']);

  resolvers.get('q2')();
  resolvers.get('q4')();
  await new Promise((r) => setTimeout(r, 10));
});

test('runHlsJob audioOnly handles fMP4 audio, raw .aac audio, and unextractable TS video-only error', async () => {
  // 1. fMP4 audio container -> .m4a (audio/mp4)
  const fmp4Messages = [];
  const fmp4Blobs = [];
  await runHlsJob(
    { jobId: 'a_fmp4', url: 'https://cdn.example/a.m3u8', audioOnly: true, streamUrl: 's1', filename: 'Track.mp4' },
    {
      fetchFn: async (url) => ({
        ok: true,
        status: 200,
        text: async () => '#EXTM3U\n#EXT-X-MAP:URI="init.m4a"\n#EXTINF:4,\nseg.m4s\n#EXT-X-ENDLIST',
        arrayBuffer: async () => (url.endsWith('init.m4a') ? new Uint8Array([1, 2, 3, 4]) : new Uint8Array([5, 6])).buffer,
      }),
      sendMessage: async (msg) => { fmp4Messages.push(msg); return { ok: true }; },
      createObjectURL: (blob) => { fmp4Blobs.push(blob); return 'blob:fmp4'; },
      revokeObjectURL: () => {},
    }
  );
  const fmp4Ready = fmp4Messages.find((m) => m.type === 'OFFSCREEN_BLOB_READY');
  assert.equal(fmp4Ready.filename, 'Track.m4a');
  assert.equal(fmp4Blobs[0].type, 'audio/mp4');
  assert.equal(fmp4Messages.at(-1).phase, 'done');

  // 2. Raw .aac container -> .aac (audio/aac)
  const aacMessages = [];
  const aacBlobs = [];
  await runHlsJob(
    { jobId: 'a_aac', url: 'https://cdn.example/aac.m3u8', audioOnly: true, streamUrl: 's2', filename: 'Raw.mp4' },
    {
      fetchFn: async () => ({
        ok: true,
        status: 200,
        text: async () => '#EXTM3U\n#EXTINF:4,\nchunk.aac\n#EXT-X-ENDLIST',
        arrayBuffer: async () => new Uint8Array([0xff, 0xf1, 0x50, 0x80]).buffer,
      }),
      sendMessage: async (msg) => { aacMessages.push(msg); return { ok: true }; },
      createObjectURL: (blob) => { aacBlobs.push(blob); return 'blob:aac'; },
      revokeObjectURL: () => {},
    }
  );
  const aacReady = aacMessages.find((m) => m.type === 'OFFSCREEN_BLOB_READY');
  assert.equal(aacReady.filename, 'Raw.aac');
  assert.equal(aacBlobs[0].type, 'audio/aac');
  assert.equal(aacMessages.at(-1).phase, 'done');

  // 3. Unextractable TS video-only stream -> error
  const errMessages = [];
  await runHlsJob(
    { jobId: 'a_err', url: 'https://cdn.example/vonly.m3u8', audioOnly: true, streamUrl: 's3', filename: 'VideoOnly.mp4' },
    {
      fetchFn: async (url) => ({
        ok: true,
        status: 200,
        text: async () => '#EXTM3U\n#EXTINF:0.1,\nv.ts\n#EXT-X-ENDLIST',
        arrayBuffer: async () => (url.endsWith('.ts') ? TINY_VIDEO_TS : new Uint8Array()).buffer.slice(0),
      }),
      sendMessage: async (msg) => { errMessages.push(msg); return { ok: true }; },
      createObjectURL: () => 'blob:err',
      revokeObjectURL: () => {},
    }
  );
  assert.equal(errMessages.at(-1).phase, 'error');
  assert.match(errMessages.at(-1).message, /No extractable audio track/i);
});

test('fetchTrackSegments probes each distinct byte-range URL once on a 200 OK-only server', async () => {
  const fetchCounts = new Map();
  const fileA = new Uint8Array([10, 11, 12, 13, 14, 15]);
  const fileB = new Uint8Array([20, 21, 22, 23, 24, 25]);

  const fetchFn = async (url) => {
    fetchCounts.set(url, (fetchCounts.get(url) || 0) + 1);
    await new Promise((r) => setTimeout(r, 10));
    const data = url.endsWith('a.mp4') ? fileA : fileB;
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => data.buffer.slice(0),
    };
  };

  const playlist = {
    initSegment: { url: 'https://cdn.example/a.mp4', byteRange: { start: 0, end: 1 } },
    segments: [
      { url: 'https://cdn.example/a.mp4', byteRange: { start: 2, end: 5 } },
      { url: 'https://cdn.example/b.mp4', byteRange: { start: 0, end: 2 } },
      { url: 'https://cdn.example/b.mp4', byteRange: { start: 3, end: 5 } },
    ],
  };

  const chunks = await fetchTrackSegments(playlist, () => {}, fetchFn);
  assert.equal(fetchCounts.get('https://cdn.example/a.mp4'), 1);
  assert.equal(fetchCounts.get('https://cdn.example/b.mp4'), 1);
  assert.deepEqual(Array.from(chunks[0]), [10, 11]);
  assert.deepEqual(Array.from(chunks[1]), [12, 13, 14, 15]);
  assert.deepEqual(Array.from(chunks[2]), [20, 21, 22]);
  assert.deepEqual(Array.from(chunks[3]), [23, 24, 25]);
});
