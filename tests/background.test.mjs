import test from 'node:test';
import assert from 'node:assert/strict';
import { scanPageContext } from '../lib/dom-scanner.js';
import { createBackgroundController } from '../background.js';

test('scanPageContext extracts video/audio/source URLs, skips blob/data, and captures per-video thumbnails', () => {
  const mockDoc = {
    title: 'Sample Page',
    querySelectorAll(sel) {
      if (sel === 'video') {
        return [
          {
            currentSrc: 'https://cdn.example/a.mp4',
            src: '',
            duration: 15,
            poster: 'https://cdn.example/thumb1.jpg',
            parentElement: null,
          },
          {
            currentSrc: 'blob:https://example/123',
            src: '',
            duration: 28,
            poster: '',
            parentElement: {
              querySelectorAll() {
                return [{ currentSrc: 'https://cdn.example/thumb2.jpg', naturalWidth: 300, naturalHeight: 400 }];
              },
              parentElement: null,
            },
          },
        ];
      }
      if (sel === 'audio') {
        return [{ currentSrc: '', src: 'https://cdn.example/a.mp4' }];
      }
      if (sel === 'video source, audio source') {
        return [
          { src: 'https://cdn.example/b.webm', type: 'video/webm', parentElement: null },
          { src: 'data:audio/mp3;base64,AA', type: 'audio/mp3', parentElement: null },
        ];
      }
      return [];
    },
  };
  const ctx = scanPageContext(mockDoc);
  assert.deepEqual(
    ctx.media.map((x) => x.url),
    ['https://cdn.example/a.mp4', 'https://cdn.example/b.webm']
  );
  assert.equal(ctx.media[1].contentType, 'video/webm');
  assert.equal(ctx.media[0].pageTitle, 'Sample Page');
  // Second video MUST still capture its own adjacent <img> even though first video already had a poster
  assert.deepEqual(ctx.thumbnails, ['https://cdn.example/thumb1.jpg', 'https://cdn.example/thumb2.jpg']);
  assert.equal(ctx.videoThumbnails.length, 2);
  assert.equal(ctx.videoThumbnails[1].duration, 28);
});

test('background controller stores 200/206 media in session storage, updates badge, handles restricted tabs, resets on navigation, and cleans up on tab close', async () => {
  const store = new Map();
  const badges = [];
  const downloads = [];
  const chromeApi = {
    storage: {
      session: {
        async get(key) {
          return { [key]: store.get(key) };
        },
        async set(obj) {
          for (const [k, v] of Object.entries(obj)) store.set(k, v);
        },
        async remove(key) {
          store.delete(key);
        },
      },
    },
    action: {
      async setBadgeText(arg) {
        badges.push(arg);
      },
      async setBadgeBackgroundColor() {},
    },
    scripting: {
      async executeScript() {
        throw new Error('Cannot access chrome:// URL');
      },
    },
    downloads: {
      async download(opts) {
        downloads.push(opts);
        return 77;
      },
    },
  };

  const ctrl = createBackgroundController(chromeApi);

  // Ignore non-200/206 and background requests without a tab
  await ctrl.handleResponseStarted({
    tabId: -1,
    statusCode: 200,
    url: 'https://cdn.example/ignored.mp4',
    responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }],
  });
  await ctrl.handleResponseStarted({
    tabId: 5,
    statusCode: 404,
    url: 'https://cdn.example/missing.mp4',
    responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }],
  });
  assert.equal(store.size, 0);

  // Store 206 partial video response with full size from Content-Range
  await ctrl.handleResponseStarted({
    tabId: 5,
    statusCode: 206,
    url: 'https://cdn.example/video.mp4',
    responseHeaders: [
      { name: 'Content-Type', value: 'video/mp4' },
      { name: 'Content-Range', value: 'bytes 0-100/9000' },
    ],
  });
  assert.equal(badges.at(-1).text, '1');
  assert.equal(badges.at(-1).tabId, 5);

  // Restricted page: executeScript throws, GET_MEDIA still returns network items safely
  const res = await ctrl.handleMessage({ type: 'GET_MEDIA', tabId: 5 });
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].sizeBytes, 9000);
  assert.equal(res.domScanBlocked, true);

  // Download passes sanitized filename
  const dl = await ctrl.handleMessage({
    type: 'DOWNLOAD_MEDIA',
    url: 'https://cdn.example/video.mp4',
    filename: '../bad:name.mp4',
  });
  assert.equal(dl.ok, true);
  assert.equal(dl.downloadId, 77);
  assert.equal(downloads[0].filename, 'bad_name.mp4');

  // Navigation resets tab bucket and clears badge
  await ctrl.handleTabUpdated(5, { url: 'https://example.com/next' });
  assert.equal((await ctrl.handleMessage({ type: 'GET_MEDIA', tabId: 5 })).items.length, 0);
  assert.equal(badges.at(-1).text, '');

  // Tab removal deletes storage key
  await ctrl.handleTabRemoved(5);
  assert.equal(store.has('tab_media_5'), false);
});

test('GET_MEDIA merges live DOM scan items with stored network items and updates storage/badge', async () => {
  const store = new Map();
  const badges = [];
  const chromeApi = {
    storage: {
      session: {
        async get(key) {
          return { [key]: store.get(key) };
        },
        async set(obj) {
          for (const [k, v] of Object.entries(obj)) store.set(k, v);
        },
        async remove(key) {
          store.delete(key);
        },
      },
    },
    action: {
      async setBadgeText(arg) {
        badges.push(arg);
      },
      async setBadgeBackgroundColor() {},
    },
    scripting: {
      async executeScript() {
        return [
          {
            result: [
              { url: 'https://cdn.example/cached.webm', contentType: 'video/webm', source: 'dom', pageTitle: 'Demo' },
            ],
          },
        ];
      },
    },
    downloads: {
      async download() {
        return 1;
      },
    },
  };

  const ctrl = createBackgroundController(chromeApi);
  const res = await ctrl.handleMessage({ type: 'GET_MEDIA', tabId: 9 });
  assert.equal(res.domScanBlocked, false);
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].format, 'WEBM');
  assert.equal(res.items[0].source, 'dom');
  assert.equal(badges.at(-1).text, '1');

  await ctrl.handleMessage({ type: 'CLEAR_MEDIA', tabId: 9 });
  assert.equal(store.has('tab_media_9'), false);
  assert.equal(badges.at(-1).text, '');
});

test('scanPageContext preserves source type MIME when matching video currentSrc is extensionless', () => {
  const mockDoc = {
    title: 'Player',
    querySelectorAll(sel) {
      if (sel === 'video') {
        return [{
          currentSrc: 'https://cdn.example/watch?id=1',
          src: '',
          videoWidth: 1280,
          videoHeight: 720,
          duration: 42.5,
          poster: 'https://cdn.example/poster.jpg',
          parentElement: null,
        }];
      }
      if (sel === 'video source, audio source') {
        return [{ src: 'https://cdn.example/watch?id=1', type: 'video/mp4', parentElement: null }];
      }
      return [];
    },
  };
  const found = scanPageContext(mockDoc).media;
  assert.equal(found.length, 1);
  assert.equal(found[0].contentType, 'video/mp4');
  assert.equal(found[0].width, 1280);
  assert.equal(found[0].height, 720);
  assert.equal(found[0].duration, 42.5);
  assert.equal(found[0].poster, 'https://cdn.example/poster.jpg');
});

test('handleTabUpdated resets on same-URL reload and preserves media on hash-only URL changes', async () => {
  const store = new Map();
  const chromeApi = {
    storage: {
      session: {
        async get(key) { return { [key]: store.get(key) }; },
        async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
        async remove(key) { store.delete(key); },
      },
    },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    scripting: { async executeScript() { return []; } },
    downloads: { async download() { return 1; } },
  };

  const ctrl = createBackgroundController(chromeApi);
  await ctrl.handleTabUpdated(12, { status: 'loading', url: 'https://example.com/watch?v=1' });
  await ctrl.handleResponseStarted({
    tabId: 12,
    statusCode: 200,
    url: 'https://cdn.example/clip.mp4',
    responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }],
  });

  // Hash-only jump must NOT wipe detected media
  await ctrl.handleTabUpdated(12, { url: 'https://example.com/watch?v=1#t=30' });
  assert.equal((await ctrl.handleMessage({ type: 'GET_MEDIA', tabId: 12 })).items.length, 1);

  // Same-URL reload emits status: 'loading' without url and MUST clear stale media
  await ctrl.handleTabUpdated(12, { status: 'loading' });
  assert.equal((await ctrl.handleMessage({ type: 'GET_MEDIA', tabId: 12 })).items.length, 0);
});

test('background controller detects HLS master playlists, skips encrypted streams, suppresses child CMAF clutter, and attaches page thumbnails', async () => {
  const store = new Map();
  const badges = [];
  const sentMessages = [];
  let offscreenCreated = false;

  const masterText = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a1",DEFAULT=YES,URI="audio.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=720x1280,AUDIO="a1"',
    '720p.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=600000,RESOLUTION=360x640,AUDIO="a1"',
    '360p.m3u8',
  ].join('\n');

  const mediaText = [
    '#EXTM3U',
    '#EXT-X-MAP:URI="1c48ec1a2a4594cd31a3d32185cba9f9_720w.cmfv.mp4"',
    '#EXTINF:12.5,',
    '1c48ec1a2a4594cd31a3d32185cba9f9_720w.cmfv.mp4',
    '#EXT-X-ENDLIST',
  ].join('\n');

  const drmText = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://drm"',
    '#EXTINF:5.0,',
    'seg.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');

  const fetchFn = async (url) => {
    if (url.endsWith('master.m3u8')) return { ok: true, text: async () => masterText };
    if (url.endsWith('720p.m3u8')) return { ok: true, text: async () => mediaText };
    if (url.endsWith('drm.m3u8')) return { ok: true, text: async () => drmText };
    return { ok: false, text: async () => '' };
  };

  const chromeApi = {
    storage: {
      session: {
        async get(key) { return { [key]: store.get(key) }; },
        async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
        async remove(key) { store.delete(key); },
      },
    },
    tabs: {
      async get() { return { title: 'Pinterest' }; },
    },
    action: {
      async setBadgeText(arg) { badges.push(arg); },
      async setBadgeBackgroundColor() {},
    },
    scripting: {
      async executeScript() {
        return [{
          result: {
            media: [],
            pageTitle: 'Pinterest',
            thumbnails: ['https://i.pinimg.com/thumb.jpg'],
          },
        }];
      },
    },
    offscreen: {
      async createDocument() { offscreenCreated = true; },
    },
    runtime: {
      getURL(p) { return `chrome-extension://id/${p}`; },
      async getContexts() { return offscreenCreated ? [{ documentUrl: 'chrome-extension://id/offscreen.html' }] : []; },
      async sendMessage(msg) {
        sentMessages.push(msg);
        return { ok: true };
      },
    },
    downloads: {
      async download() { return 88; },
    },
  };

  const ctrl = createBackgroundController(chromeApi, fetchFn);

  // Raw CMAF sub-track arrives before master playlist
  await ctrl.handleResponseStarted({
    tabId: 3,
    statusCode: 200,
    url: 'https://v1.pinimg.com/videos/iht/expMp4/1c48ec1a2a4594cd31a3d32185cba9f9_360w.cmfv.mp4',
    responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }],
  });

  // Master HLS playlist arrives
  await ctrl.handleResponseStarted({
    tabId: 3,
    statusCode: 200,
    url: 'https://v1.pinimg.com/videos/iht/hls/1c48ec1a2a4594cd31a3d32185cba9f9/master.m3u8',
    responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }],
  });

  // Encrypted/DRM playlist must be ignored
  await ctrl.handleResponseStarted({
    tabId: 3,
    statusCode: 200,
    url: 'https://drm.example.com/drm.m3u8',
    responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }],
  });

  const res = await ctrl.handleMessage({ type: 'GET_MEDIA', tabId: 3 });
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].kind, 'hls');
  assert.equal(res.items[0].filename, 'Pinterest.mp4');
  assert.equal(res.items[0].variants.length, 2);
  assert.equal(res.items[0].quality, '720p');
  assert.equal(res.items[0].duration, 12.5);
  assert.equal(res.items[0].poster, 'https://i.pinimg.com/thumb.jpg');

  // DOWNLOAD_HLS creates offscreen document and dispatches job
  const dl = await ctrl.handleMessage({
    type: 'DOWNLOAD_HLS',
    url: res.items[0].variants[0].url,
    audioUrl: res.items[0].variants[0].audioUrl,
    filename: 'Pinterest.mp4',
  });
  assert.equal(dl.ok, true);
  assert.equal(offscreenCreated, true);
  assert.equal(sentMessages[0].type, 'OFFSCREEN_DOWNLOAD_HLS');
});

test('background controller uses runtime.getContexts, persists blob revocations across restarts, and skips HLS with encrypted audio', async () => {
  const store = new Map();
  const sentMessages = [];
  let createCalls = 0;
  let closeCalls = 0;
  let contexts = [];

  const encAudioMaster = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a1",DEFAULT=YES,URI="enc_audio.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=720x1280,AUDIO="a1"',
    'clear_video.m3u8',
  ].join('\n');
  const clearVideo = '#EXTM3U\n#EXTINF:5,\nseg.mp4\n#EXT-X-ENDLIST';
  const encAudio = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:5,\naseg.m4a\n#EXT-X-ENDLIST';

  const fetchFn = async (url) => {
    if (url.endsWith('master.m3u8')) return { ok: true, text: async () => encAudioMaster };
    if (url.endsWith('clear_video.m3u8')) return { ok: true, text: async () => clearVideo };
    if (url.endsWith('enc_audio.m3u8')) return { ok: true, text: async () => encAudio };
    return { ok: false, text: async () => '' };
  };

  const makeChromeApi = () => ({
    storage: {
      session: {
        async get(key) { return { [key]: store.get(key) }; },
        async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
        async remove(key) { store.delete(key); },
      },
    },
    tabs: { async get() { return { title: 'Test' }; } },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    scripting: { async executeScript() { return []; } },
    offscreen: {
      async createDocument() {
        createCalls += 1;
        contexts = [{ documentUrl: 'chrome-extension://id/offscreen.html' }];
      },
      async closeDocument() {
        closeCalls += 1;
        contexts = [];
      },
    },
    runtime: {
      getURL(p) { return `chrome-extension://id/${p}`; },
      async getContexts() { return contexts; },
      async sendMessage(msg) { sentMessages.push(msg); return { ok: true }; },
    },
    downloads: { async download() { return 555; } },
  });

  const ctrl1 = createBackgroundController(makeChromeApi(), fetchFn);

  // Encrypted audio track must cause the master HLS stream to be skipped
  await ctrl1.handleResponseStarted({
    tabId: 7,
    statusCode: 200,
    url: 'https://cdn.example/enc/master.m3u8',
    responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }],
  });
  assert.equal((await ctrl1.handleMessage({ type: 'GET_MEDIA', tabId: 7 })).items.length, 0);

  // Two DOWNLOAD_HLS calls only create offscreen once via runtime.getContexts
  const dl1 = await ctrl1.handleMessage({ type: 'DOWNLOAD_HLS', url: 'https://cdn.example/a.m3u8', filename: 'a.mp4' });
  const dl2 = await ctrl1.handleMessage({ type: 'DOWNLOAD_HLS', url: 'https://cdn.example/b.m3u8', filename: 'b.mp4' });
  assert.equal(dl1.ok, true);
  assert.equal(dl2.ok, true);
  assert.equal(createCalls, 1);

  // Blob ready stores revocation info in session storage
  await ctrl1.handleMessage({ type: 'OFFSCREEN_BLOB_READY', jobId: dl1.jobId, blobUrl: 'blob:chrome-extension://id/1', filename: 'a.mp4' });
  await ctrl1.handleMessage({ type: 'HLS_PROGRESS', jobId: dl2.jobId, phase: 'done' });

  // Simulate Service Worker restart with a fresh controller reading same session storage
  const ctrl2 = createBackgroundController(makeChromeApi(), fetchFn);
  await ctrl2.handleDownloadChanged({ id: 555, state: { current: 'complete' } });
  assert.ok(sentMessages.some((m) => m.type === 'OFFSCREEN_REVOKE_BLOB' && m.blobUrl === 'blob:chrome-extension://id/1'));
  assert.equal(closeCalls, 1);
});

test('OFFSCREEN_BLOB_READY serializes download registration so immediate downloads.onChanged still revokes Blob', async () => {
  const store = new Map();
  const sentMessages = [];
  let closeCalls = 0;
  let ctrl;

  const chromeApi = {
    storage: {
      session: {
        async get(key) { return { [key]: store.get(key) }; },
        async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
        async remove(key) { store.delete(key); },
      },
    },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    scripting: { async executeScript() { return []; } },
    offscreen: { async closeDocument() { closeCalls += 1; } },
    runtime: {
      getURL(p) { return `chrome-extension://id/${p}`; },
      async getContexts() { return [{ documentUrl: 'chrome-extension://id/offscreen.html' }]; },
      async sendMessage(msg) { sentMessages.push(msg); return { ok: true }; },
    },
    downloads: {
      async download() {
        // Fire onChanged BEFORE downloads.download resolves (fast local blob race!)
        queueMicrotask(() => {
          void ctrl.handleDownloadChanged({ id: 909, state: { current: 'complete' } });
        });
        return 909;
      },
    },
  };

  ctrl = createBackgroundController(chromeApi);
  await ctrl.handleMessage({
    type: 'OFFSCREEN_BLOB_READY',
    jobId: 'j_fast',
    blobUrl: 'blob:chrome-extension://id/fast',
    filename: 'fast.mp4',
  });
  // Wait for queued handleDownloadChanged to finish
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(sentMessages.some((m) => m.type === 'OFFSCREEN_REVOKE_BLOB' && m.blobUrl === 'blob:chrome-extension://id/fast'));
  assert.equal(closeCalls, 1);
});

test('GET_MEDIA assigns distinct per-video thumbnails by duration and never duplicates data: thumbnails', async () => {
  const store = new Map();
  store.set('tab_media_4', [
    { kind: 'hls', url: 'https://cdn.example/v1.m3u8', filename: 'v1.mp4', duration: 12.1, poster: '', variants: [], detectedAt: 2 },
    { kind: 'hls', url: 'https://cdn.example/v2.m3u8', filename: 'v2.mp4', duration: 28.4, poster: '', variants: [], detectedAt: 1 },
  ]);

  const chromeApi = {
    storage: {
      session: {
        async get(key) { return { [key]: store.get(key) }; },
        async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
        async remove(key) { store.delete(key); },
      },
    },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    scripting: {
      async executeScript() {
        return [{
          result: {
            media: [],
            pageTitle: 'Feed',
            thumbnails: ['https://i.pinimg.com/t28.jpg', 'https://i.pinimg.com/t12.jpg'],
            videoThumbnails: [
              { url: 'https://i.pinimg.com/t28.jpg', duration: 28.2 },
              { url: 'https://i.pinimg.com/t12.jpg', duration: 12.0 },
            ],
          },
        }];
      },
    },
    downloads: { async download() { return 1; } },
  };

  const ctrl = createBackgroundController(chromeApi);
  const res = await ctrl.handleMessage({ type: 'GET_MEDIA', tabId: 4 });
  assert.equal(res.items[0].poster, 'https://i.pinimg.com/t12.jpg');
  assert.equal(res.items[1].poster, 'https://i.pinimg.com/t28.jpg');
});

test('background controller retains standalone HLS media playlists and ignores stale DOM scans after navigation', async () => {
  const store = new Map();
  let resolveDomScan;
  const domScanStarted = new Promise((r) => { resolveDomScan = r; });
  let releaseDomScan;
  const domScanGate = new Promise((r) => { releaseDomScan = r; });

  const mediaPlaylist = '#EXTM3U\n#EXTINF:5.0,\nseg1.ts\n#EXTINF:5.0,\nseg2.ts\n#EXT-X-ENDLIST';
  const fetchFn = async (url) => {
    if (url.endsWith('standalone.m3u8')) return { ok: true, text: async () => mediaPlaylist };
    return { ok: false, text: async () => '' };
  };

  let scanCalls = 0;
  const chromeApi = {
    storage: {
      session: {
        async get(key) { return { [key]: store.get(key) }; },
        async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
        async remove(key) { store.delete(key); },
      },
    },
    tabs: { async get() { return { title: 'Live Clip' }; } },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    scripting: {
      async executeScript() {
        scanCalls += 1;
        if (scanCalls === 2) {
          resolveDomScan();
          await domScanGate;
          return [{ result: [{ url: 'https://old.example/stale.mp4', contentType: 'video/mp4', source: 'dom' }] }];
        }
        return [];
      },
    },
    downloads: { async download() { return 1; } },
  };

  const ctrl = createBackgroundController(chromeApi, fetchFn);
  await ctrl.handleResponseStarted({
    tabId: 8,
    statusCode: 200,
    url: 'https://cdn.example/standalone.m3u8',
    responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }],
  });

  const first = await ctrl.handleMessage({ type: 'GET_MEDIA', tabId: 8 });
  assert.equal(first.items.length, 1);
  assert.equal(first.items[0].kind, 'hls');
  assert.equal(first.items[0].filename, 'Live Clip.ts');
  assert.equal(first.items[0].duration, 10);

  // Start a slow GET_MEDIA DOM scan, navigate mid-flight, then finish the stale DOM scan
  const staleReq = ctrl.handleMessage({ type: 'GET_MEDIA', tabId: 8 });
  await domScanStarted;
  await ctrl.handleTabUpdated(8, { status: 'loading', url: 'https://new.example/page' });
  releaseDomScan();
  const staleRes = await staleReq;
  assert.equal(staleRes.items.length, 0);
  assert.equal((store.get('tab_media_8') || []).length, 0);
});

test('scanPageContext traverses nested open shadowRoot elements and resolves host-level thumbnails', () => {
  const hostPoster = {
    currentSrc: 'https://cdn.example/host-poster.jpg',
    naturalWidth: 400,
    naturalHeight: 300,
  };
  const outerCard = {
    querySelectorAll(sel) {
      return sel === 'img' ? [hostPoster] : [];
    },
    parentElement: null,
  };
  const innerShadow = {
    querySelectorAll(sel) {
      if (sel === 'video') {
        return [{
          currentSrc: 'https://cdn.example/shadow-video.mp4',
          src: '',
          duration: 18,
          poster: '',
          parentElement: null,
          parentNode: { host: { parentElement: outerCard } },
        }];
      }
      if (sel === 'audio') {
        return [{ currentSrc: 'https://cdn.example/shadow-audio.mp3', src: '' }];
      }
      if (sel === 'video source, audio source') {
        return [{ src: 'https://cdn.example/shadow-source.webm', type: 'video/webm', parentElement: null }];
      }
      return [];
    },
  };
  const playerHost = { shadowRoot: innerShadow };
  const outerShadow = {
    querySelectorAll(sel) {
      if (sel === '*') return [playerHost];
      return [];
    },
  };
  const rootHost = { shadowRoot: outerShadow };
  const mockDoc = {
    title: 'Shadow Page',
    querySelectorAll(sel) {
      if (sel === '*') return [rootHost];
      return [];
    },
  };

  const ctx = scanPageContext(mockDoc);
  assert.deepEqual(
    ctx.media.map((m) => m.url),
    [
      'https://cdn.example/shadow-video.mp4',
      'https://cdn.example/shadow-audio.mp3',
      'https://cdn.example/shadow-source.webm',
    ]
  );
  assert.deepEqual(ctx.thumbnails, ['https://cdn.example/host-poster.jpg']);
});

test('background controller handles audioOnly HLS downloads, CANCEL_HLS, and cancelled progress', async () => {
  const store = new Map();
  const sentMessages = [];
  let contexts = [];
  let closeCalls = 0;

  const chromeApi = {
    storage: {
      session: {
        async get(key) { return { [key]: store.get(key) }; },
        async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
        async remove(key) { store.delete(key); },
      },
    },
    offscreen: {
      async createDocument() {
        contexts = [{ documentUrl: 'chrome-extension://id/offscreen.html' }];
      },
      async closeDocument() {
        closeCalls += 1;
        contexts = [];
      },
    },
    runtime: {
      getURL(p) { return `chrome-extension://id/${p}`; },
      async getContexts() { return contexts; },
      async sendMessage(msg) {
        sentMessages.push(msg);
        return { ok: true };
      },
    },
    downloads: { async download() { return 1; } },
  };

  const ctrl = createBackgroundController(chromeApi);

  const audioDl = await ctrl.handleMessage({
    type: 'DOWNLOAD_HLS',
    streamUrl: 'https://cdn.example/master.m3u8',
    url: 'https://cdn.example/v.m3u8',
    audioUrl: 'https://cdn.example/a.m3u8',
    audioOnly: true,
    filename: 'Episode 1.mp4',
  });
  assert.equal(audioDl.ok, true);
  assert.equal(sentMessages[0].type, 'OFFSCREEN_DOWNLOAD_HLS');
  assert.equal(sentMessages[0].audioOnly, true);
  assert.equal(sentMessages[0].filename, 'Episode 1.m4a');

  const cancelRes = await ctrl.handleMessage({ type: 'CANCEL_HLS', jobId: audioDl.jobId });
  assert.equal(cancelRes.ok, true);
  assert.ok(sentMessages.some((m) => m.type === 'OFFSCREEN_CANCEL_HLS' && m.jobId === audioDl.jobId));
  assert.equal(store.has('hls_active_jobs'), false);
  assert.equal(closeCalls, 1);

  const dl2 = await ctrl.handleMessage({
    type: 'DOWNLOAD_HLS',
    url: 'https://cdn.example/v2.m3u8',
    filename: 'Clip.mp4',
  });
  await ctrl.handleMessage({ type: 'HLS_PROGRESS', jobId: dl2.jobId, phase: 'cancelled' });
  assert.equal(store.has('hls_active_jobs'), false);
  assert.equal(closeCalls, 2);
});

test('GET_MEDIA prunes stale jobs/blobs when offscreen document is gone and caches inspected HLS URLs per page', async () => {
  const store = new Map();
  store.set('hls_active_jobs', { dead_job: { jobId: 'dead_job', streamUrl: 'https://cdn.example/dead.m3u8' } });
  store.set('hls_blob_urls', { 42: 'blob:chrome-extension://id/dead' });

  let playlistFetches = 0;
  const fetchFn = async () => {
    playlistFetches += 1;
    return { ok: true, text: async () => '#EXTM3U\n#EXTINF:5,\nseg.ts\n#EXT-X-ENDLIST' };
  };

  const chromeApi = {
    storage: {
      session: {
        async get(key) { return { [key]: store.get(key) }; },
        async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
        async remove(key) { store.delete(key); },
      },
    },
    tabs: { async get() { return { title: 'Live' }; } },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    scripting: { async executeScript() { return []; } },
    runtime: {
      getURL(p) { return `chrome-extension://id/${p}`; },
      async getContexts() { return []; }, // offscreen document crashed/gone
    },
    downloads: { async download() { return 1; } },
  };

  const ctrl = createBackgroundController(chromeApi, fetchFn);

  // Stale jobs/blobs must be pruned when offscreen is absent
  const mediaRes = await ctrl.handleMessage({ type: 'GET_MEDIA', tabId: 2 });
  assert.deepEqual(mediaRes.activeJobs, {});
  assert.equal(store.has('hls_active_jobs'), false);
  assert.equal(store.has('hls_blob_urls'), false);

  // Repeated polls of the same HLS playlist on the same page only fetch once
  const hlsEvent = {
    tabId: 2,
    statusCode: 200,
    url: 'https://cdn.example/live/playlist.m3u8',
    responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }],
  };
  await ctrl.handleResponseStarted(hlsEvent);
  await ctrl.handleResponseStarted(hlsEvent);
  await ctrl.handleResponseStarted(hlsEvent);
  assert.equal(playlistFetches, 1);

  // CLEAR_MEDIA and navigation both invalidate the inspection cache
  await ctrl.handleMessage({ type: 'CLEAR_MEDIA', tabId: 2 });
  await ctrl.handleResponseStarted(hlsEvent);
  assert.equal(playlistFetches, 2);

  await ctrl.handleTabUpdated(2, { status: 'loading', url: 'https://example.com/next' });
  await ctrl.handleResponseStarted(hlsEvent);
  assert.equal(playlistFetches, 3);
});

test('DOWNLOAD_HLS serializes ensureOffscreenDocument with concurrent CANCEL_HLS closeDocument', async () => {
  const store = new Map();
  let contexts = [];
  let offscreenOpen = false;
  let sendError = null;

  const chromeApi = {
    storage: {
      session: {
        async get(key) { return { [key]: store.get(key) }; },
        async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
        async remove(key) { store.delete(key); },
      },
    },
    offscreen: {
      async createDocument() {
        await new Promise((r) => setTimeout(r, 10));
        offscreenOpen = true;
        contexts = [{ documentUrl: 'chrome-extension://id/offscreen.html' }];
      },
      async closeDocument() {
        offscreenOpen = false;
        contexts = [];
      },
    },
    runtime: {
      getURL(p) { return `chrome-extension://id/${p}`; },
      async getContexts() { return contexts; },
      async sendMessage(msg) {
        if (msg.type === 'OFFSCREEN_DOWNLOAD_HLS' && !offscreenOpen) {
          sendError = new Error('Receiving end does not exist.');
          throw sendError;
        }
        return { ok: true };
      },
    },
    downloads: { async download() { return 1; } },
  };

  const ctrl = createBackgroundController(chromeApi);
  const job1 = await ctrl.handleMessage({ type: 'DOWNLOAD_HLS', url: 'https://cdn.example/1.m3u8', filename: '1.mp4' });
  assert.equal(job1.ok, true);

  // Cancel job1 and start job2 concurrently — lock must prevent closeDocument from killing job2's offscreen doc
  const [cancelRes, job2] = await Promise.all([
    ctrl.handleMessage({ type: 'CANCEL_HLS', jobId: job1.jobId }),
    ctrl.handleMessage({ type: 'DOWNLOAD_HLS', url: 'https://cdn.example/2.m3u8', filename: '2.mp4' }),
  ]);

  assert.equal(cancelRes.ok, true);
  assert.equal(job2.ok, true);
  assert.equal(sendError, null);
  assert.equal(offscreenOpen, true);
});
