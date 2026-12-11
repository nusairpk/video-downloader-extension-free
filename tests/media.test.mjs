import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractSizeBytes,
  sanitizeFilename,
  formatBytes,
  formatDuration,
  getQualityLabel,
  inferQualityFromUrl,
  isVideoItem,
  isAudioItem,
  classifyMedia,
  mergeMediaItems,
  filterRedundantMediaItems,
  filterMediaItems,
} from '../lib/media.js';

test('extractSizeBytes prefers Content-Range total over chunk Content-Length', () => {
  const headers = [
    { name: 'Content-Length', value: '65536' },
    { name: 'Content-Range', value: 'bytes 0-65535/15728640' },
  ];
  assert.equal(extractSizeBytes(headers), 15728640);
  assert.equal(extractSizeBytes([{ name: 'content-length', value: '2048' }]), 2048);
  assert.equal(extractSizeBytes([{ name: 'Content-Range', value: 'bytes 0-10/*' }]), null);
  assert.equal(extractSizeBytes([]), null);
});

test('classifyMedia accepts direct video/audio and rejects playlists and blob URLs', () => {
  const mp4 = classifyMedia({
    url: 'https://cdn.example.com/clips/demo.mp4?token=abc',
    headers: [
      { name: 'Content-Type', value: 'video/mp4; codecs="avc1"' },
      { name: 'Content-Range', value: 'bytes 0-1023/5242880' },
    ],
    source: 'network',
  });
  assert.equal(mp4.format, 'MP4');
  assert.equal(mp4.sizeBytes, 5242880);
  assert.equal(mp4.filename, 'demo.mp4');
  assert.equal(mp4.mimeType, 'video/mp4');
  assert.equal(mp4.source, 'network');

  const extless = classifyMedia({
    url: 'https://cdn.example.com/watch?id=42',
    contentType: 'video/webm; codecs="vp9"',
    source: 'network',
  });
  assert.equal(extless.format, 'WEBM');
  assert.equal(extless.filename, 'watch.webm');

  assert.equal(classifyMedia({ url: 'https://cdn.example.com/live/master.m3u8', contentType: 'application/vnd.apple.mpegurl', source: 'network' }), null);
  assert.equal(classifyMedia({ url: 'https://cdn.example.com/live/master.m3u8', contentType: 'video/mp4', source: 'network' }), null);
  assert.equal(classifyMedia({ url: 'https://cdn.example.com/stream/manifest.mpd', contentType: 'application/dash+xml', source: 'network' }), null);
  assert.equal(classifyMedia({ url: 'blob:https://example.com/uuid-123', contentType: 'video/mp4', source: 'dom' }), null);
  assert.equal(classifyMedia({ url: 'data:video/mp4;base64,AAAA', source: 'dom' }), null);
  assert.equal(classifyMedia({ url: 'https://example.com/index.html', contentType: 'text/html', source: 'network' }), null);
});

test('sanitizeFilename strips Windows-illegal chars, traversal, and appends MIME extension', () => {
  assert.equal(sanitizeFilename('..\\bad:file*name?.mp4', 'video/mp4'), 'bad_file_name_.mp4');
  assert.equal(sanitizeFilename('watch', 'video/webm'), 'watch.webm');
  assert.equal(sanitizeFilename('', 'audio/mpeg'), 'media.mp3');
  assert.equal(sanitizeFilename('clip.mp4', 'video/mp4'), 'clip.mp4');
});

test('mergeMediaItems deduplicates by URL, enriches missing size/mime, and caps length', () => {
  const domItem = { url: 'https://a.com/v.mp4', filename: 'v.mp4', mimeType: '', format: 'MP4', sizeBytes: null, source: 'dom', detectedAt: 1 };
  const netItem = { url: 'https://a.com/v.mp4', filename: 'v.mp4', mimeType: 'video/mp4', format: 'MP4', sizeBytes: 1000, source: 'network', detectedAt: 2 };
  const merged = mergeMediaItems([domItem], [netItem], 100);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].sizeBytes, 1000);
  assert.equal(merged[0].mimeType, 'video/mp4');
  assert.equal(merged[0].source, 'network');

  const many = Array.from({ length: 120 }, (_, i) => ({
    url: `https://a.com/${i}.mp4`, filename: `${i}.mp4`, mimeType: 'video/mp4', format: 'MP4', sizeBytes: 10, source: 'network', detectedAt: i,
  }));
  assert.equal(mergeMediaItems([], many, 100).length, 100);
});

test('formatBytes formats unknown and scaled byte values', () => {
  assert.equal(formatBytes(null), 'Unknown size');
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(5242880), '5.0 MB');
});

test('classifyMedia rejects non-media MIME on .mp4 URLs and extensionless HLS/DASH segment MIMEs', () => {
  assert.equal(
    classifyMedia({
      url: 'https://example.com/player/demo.mp4',
      contentType: 'text/html; charset=utf-8',
      source: 'network',
    }),
    null
  );
  assert.equal(
    classifyMedia({
      url: 'https://example.com/api/clip.mp3',
      contentType: 'application/json',
      source: 'network',
    }),
    null
  );
  // Binary octet-stream with direct .mp4 extension should still be accepted
  const octetMp4 = classifyMedia({
    url: 'https://cdn.example.com/download/clip.mp4',
    contentType: 'application/octet-stream',
    source: 'network',
  });
  assert.equal(octetMp4.format, 'MP4');

  // Extensionless HLS/DASH segment MIME types must be rejected
  assert.equal(
    classifyMedia({
      url: 'https://cdn.example.com/chunk/1042',
      contentType: 'video/mp2t',
      source: 'network',
    }),
    null
  );
  assert.equal(
    classifyMedia({
      url: 'https://cdn.example.com/seg/init',
      contentType: 'video/iso.segment',
      source: 'network',
    }),
    null
  );
});

test('sanitizeFilename appends MIME extension when URL ends in non-media suffix like .php or .1080p', () => {
  assert.equal(sanitizeFilename('stream.php', 'video/mp4'), 'stream.php.mp4');
  assert.equal(sanitizeFilename('clip.1080p', 'video/webm'), 'clip.1080p.webm');
});

test('getQualityLabel maps landscape and portrait dimensions to standard tiers', () => {
  assert.equal(getQualityLabel(3840, 2160), '4K');
  assert.equal(getQualityLabel(2560, 1440), '1440p');
  assert.equal(getQualityLabel(1920, 1080), '1080p');
  assert.equal(getQualityLabel(1080, 1920), '1080p');
  assert.equal(getQualityLabel(1280, 720), '720p');
  assert.equal(getQualityLabel(854, 480), '480p');
  assert.equal(getQualityLabel(640, 360), '360p');
  assert.equal(getQualityLabel(0, 0), null);
  assert.equal(getQualityLabel(null, null), null);
});

test('inferQualityFromUrl extracts resolution hints from URL paths and query params', () => {
  assert.equal(inferQualityFromUrl('https://cdn.example/video_1080p.mp4'), '1080p');
  assert.equal(inferQualityFromUrl('https://cdn.example/clip-1280x720.webm'), '720p');
  assert.equal(inferQualityFromUrl('https://cdn.example/watch?q=4k&file=a.mp4'), '4K');
  assert.equal(inferQualityFromUrl('https://v1.pinimg.com/videos/iht/expMp4/1c48ec1a_360w.cmfv.mp4'), '360p');
  assert.equal(inferQualityFromUrl('https://v1.pinimg.com/videos/iht/expMp4/1c48ec1a_720w.cmfv.mp4'), '720p');
  assert.equal(inferQualityFromUrl('https://cdn.example/a8f3d91c.mp4'), null);
});

test('formatDuration formats seconds into M:SS and H:MM:SS', () => {
  assert.equal(formatDuration(5), '0:05');
  assert.equal(formatDuration(125), '2:05');
  assert.equal(formatDuration(3661), '1:01:01');
  assert.equal(formatDuration(0), '');
  assert.equal(formatDuration(NaN), '');
  assert.equal(formatDuration(Infinity), '');
});

test('classifyMedia and mergeMediaItems preserve video dimensions, duration, poster, and quality', () => {
  const net = classifyMedia({
    url: 'https://cdn.example/a8f3d91c.mp4',
    contentType: 'video/mp4',
    source: 'network',
  });
  const dom = classifyMedia({
    url: 'https://cdn.example/a8f3d91c.mp4',
    contentType: 'video/mp4',
    source: 'dom',
    width: 1920,
    height: 1080,
    duration: 94.6,
    poster: 'https://cdn.example/thumb.jpg',
  });
  assert.equal(dom.quality, '1080p');
  assert.equal(isVideoItem(dom), true);
  assert.equal(isAudioItem(dom), false);

  const merged = mergeMediaItems([net], [dom], 100);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].width, 1920);
  assert.equal(merged[0].height, 1080);
  assert.equal(merged[0].quality, '1080p');
  assert.equal(merged[0].duration, 94.6);
  assert.equal(merged[0].poster, 'https://cdn.example/thumb.jpg');
});

test('filterRedundantMediaItems hides CMAF sub-tracks and child media playlists covered by a master HLS item', () => {
  const master = {
    kind: 'hls',
    url: 'https://v1.pinimg.com/videos/iht/hls/1c48ec1a2a4594cd31a3d32185cba9f9.m3u8',
    filename: 'Pinterest.mp4',
    childUrls: ['https://v1.pinimg.com/videos/iht/hls/1c48ec1a2a4594cd31a3d32185cba9f9_720w.m3u8'],
    variants: [{ url: 'https://v1.pinimg.com/videos/iht/hls/1c48ec1a2a4594cd31a3d32185cba9f9_720w.m3u8', quality: '720p' }],
  };
  const childPlaylist = {
    kind: 'hls',
    url: 'https://v1.pinimg.com/videos/iht/hls/1c48ec1a2a4594cd31a3d32185cba9f9_720w.m3u8',
    filename: 'child.mp4',
    variants: [],
  };
  const cmfv = {
    kind: 'direct',
    url: 'https://v1.pinimg.com/videos/iht/expMp4/1c48ec1a2a4594cd31a3d32185cba9f9_360w.cmfv.mp4',
    filename: '1c48ec1a2a4594cd31a3d32185cba9f9_360w.cmfv.mp4',
  };
  const cmfa = {
    kind: 'direct',
    url: 'https://v1.pinimg.com/videos/iht/expMp4/1c48ec1a2a4594cd31a3d32185cba9f9_audio.cmfa.m4a',
    filename: '1c48ec1a2a4594cd31a3d32185cba9f9_audio.cmfa.m4a',
  };
  const unrelatedMp4 = {
    kind: 'direct',
    url: 'https://cdn.other.com/unrelated.mp4',
    filename: 'unrelated.mp4',
  };

  const filtered = filterRedundantMediaItems([master, childPlaylist, cmfv, cmfa, unrelatedMp4]);
  assert.deepEqual(
    filtered.map((x) => x.url),
    [master.url, unrelatedMp4.url]
  );

  // Unrelated CMAF/expMp4 video on the same Pinterest host with a DIFFERENT media ID must NOT be hidden
  const otherPinMp4 = {
    kind: 'direct',
    url: 'https://v1.pinimg.com/videos/iht/expMp4/99999999999999999999999999999999_720w.mp4',
    filename: '99999999999999999999999999999999_720w.mp4',
  };
  const filteredFeed = filterRedundantMediaItems([master, cmfv, otherPinMp4]);
  assert.deepEqual(
    filteredFeed.map((x) => x.url),
    [master.url, otherPinMp4.url]
  );
});

test('sanitizeFilename appends .ts for video/mp2t without truncating dotted titles', () => {
  assert.equal(sanitizeFilename('Part 1.2', 'video/mp2t'), 'Part 1.2.ts');
  assert.equal(sanitizeFilename('video', 'video/mp2t'), 'video.ts');
  assert.equal(sanitizeFilename(`${'a'.repeat(159)}.extra`, 'video/mp4'), `${'a'.repeat(159)}.mp4`);
});

test('filterRedundantMediaItems preserves standalone HLS media playlists and does not self-delete', () => {
  const standalone = {
    kind: 'hls',
    url: 'https://cdn.example/live/index.m3u8',
    filename: 'Stream.ts',
    variants: [{ url: 'https://cdn.example/live/index.m3u8', quality: 'Auto', audioUrl: null }],
    childUrls: [],
  };
  const filtered = filterRedundantMediaItems([standalone]);
  assert.deepEqual(filtered.map((x) => x.url), [standalone.url]);

  // 1-variant master still suppresses its child media playlist
  const singleVariantMaster = {
    kind: 'hls',
    url: 'https://cdn.example/master.m3u8',
    filename: 'Master.mp4',
    variants: [{ url: 'https://cdn.example/live/index.m3u8', quality: '720p', audioUrl: null }],
    childUrls: ['https://cdn.example/live/index.m3u8'],
  };
  const filteredWithMaster = filterRedundantMediaItems([singleVariantMaster, standalone]);
  assert.deepEqual(filteredWithMaster.map((x) => x.url), [singleVariantMaster.url]);
});

test('mergeMediaItems replaces generic video.mp4 placeholder with a real title filename', () => {
  const prev = { kind: 'hls', url: 'https://a.com/m.m3u8', filename: 'video.mp4', detectedAt: 1 };
  const next = { kind: 'hls', url: 'https://a.com/m.m3u8', filename: 'Episode 1.mp4', detectedAt: 2 };
  const merged = mergeMediaItems([prev], [next], 100);
  assert.equal(merged[0].filename, 'Episode 1.mp4');
});

test('filterMediaItems filters by media type and text query across filename, host, format, and variants', () => {
  const items = [
    {
      kind: 'direct',
      url: 'https://cdn.example.com/clips/intro.mp4',
      filename: 'intro.mp4',
      mimeType: 'video/mp4',
      format: 'MP4',
      quality: '720p',
    },
    {
      kind: 'direct',
      url: 'https://audio.host.org/tracks/podcast.mp3',
      filename: 'podcast.mp3',
      mimeType: 'audio/mpeg',
      format: 'MP3',
      quality: null,
    },
    {
      kind: 'hls',
      url: 'https://stream.tv/live/master.m3u8',
      filename: 'stream.mp4',
      mimeType: 'application/vnd.apple.mpegurl',
      format: 'MP4',
      quality: '1080p',
      variants: [{ quality: '1080p' }, { quality: '480p' }],
    },
  ];

  assert.equal(filterMediaItems(items, { type: 'all' }).length, 3);
  assert.deepEqual(filterMediaItems(items, { type: 'video' }).map((i) => i.filename), ['intro.mp4', 'stream.mp4']);
  assert.deepEqual(filterMediaItems(items, { type: 'audio' }).map((i) => i.filename), ['podcast.mp3']);
  assert.deepEqual(filterMediaItems(items, { type: 'hls' }).map((i) => i.filename), ['stream.mp4']);

  assert.deepEqual(filterMediaItems(items, { query: 'audio.host' }).map((i) => i.filename), ['podcast.mp3']);
  assert.deepEqual(filterMediaItems(items, { query: '480p' }).map((i) => i.filename), ['stream.mp4']);
  assert.deepEqual(filterMediaItems(items, { query: 'MP3', type: 'audio' }).map((i) => i.filename), ['podcast.mp3']);
  assert.deepEqual(filterMediaItems(items, { query: 'MP3', type: 'video' }), []);
});
