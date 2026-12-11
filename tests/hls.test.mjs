import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchWithCredentialFallback, isHlsCandidate, parseM3u8 } from '../lib/hls.js';

test('isHlsCandidate matches m3u8 URLs and HLS MIME types', () => {
  assert.equal(isHlsCandidate({ url: 'https://v1.pinimg.com/videos/iht/hls/abc.m3u8?token=1' }), true);
  assert.equal(
    isHlsCandidate({
      url: 'https://cdn.example/playlist?id=99',
      headers: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl; charset=utf-8' }],
    }),
    true
  );
  assert.equal(
    isHlsCandidate({
      url: 'https://cdn.example/video.mp4',
      headers: [{ name: 'Content-Type', value: 'video/mp4' }],
    }),
    false
  );
  assert.equal(isHlsCandidate({ url: 'blob:https://example.com/123.m3u8' }), false);
});

test('parseM3u8 parses master playlist variants, resolutions, and linked audio group', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio-aac",NAME="English",DEFAULT=YES,AUTOSELECT=YES,URI="audio/index.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=650000,RESOLUTION=360x640,CODECS="avc1.4d401f",AUDIO="audio-aac"',
    'v360/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=720x1280,CODECS="avc1.640028",AUDIO="audio-aac"',
    'v720/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=480x854,AUDIO="audio-aac"',
    'v480/index.m3u8',
  ].join('\n');

  const parsed = parseM3u8(master, 'https://v1.pinimg.com/videos/hls/1c48ec/master.m3u8');
  assert.equal(parsed.type, 'master');
  assert.equal(parsed.variants.length, 3);
  // Sorted highest quality / bandwidth first
  assert.equal(parsed.variants[0].width, 720);
  assert.equal(parsed.variants[0].height, 1280);
  assert.equal(parsed.variants[0].quality, '720p');
  assert.equal(parsed.variants[0].url, 'https://v1.pinimg.com/videos/hls/1c48ec/v720/index.m3u8');
  assert.equal(parsed.variants[0].audioUrl, 'https://v1.pinimg.com/videos/hls/1c48ec/audio/index.m3u8');
  assert.equal(parsed.variants[2].quality, '360p');
});

test('parseM3u8 prefers the AAC audio group when one video URL is listed for several audio codecs', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="en",DEFAULT=YES,URI="a1/index.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="ac3",NAME="en",DEFAULT=YES,URI="a2/index.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,CODECS="avc1.640020,mp4a.40.2",AUDIO="aac"',
    'v720/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2300000,RESOLUTION=1280x720,CODECS="avc1.640020,ac-3",AUDIO="ac3"',
    'v720/index.m3u8',
  ].join('\n');
  const parsed = parseM3u8(master, 'https://cdn.example/master.m3u8');
  assert.equal(parsed.variants.length, 1);
  assert.equal(parsed.variants[0].audioUrl, 'https://cdn.example/a1/index.m3u8');
});

test('parseM3u8 parses CMAF fMP4 media playlist with EXT-X-MAP and byte ranges', () => {
  const media = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-MAP:URI="video_720w.cmfv.mp4",BYTERANGE="720@0"',
    '#EXTINF:6.000,',
    '#EXT-X-BYTERANGE:120000@720',
    'video_720w.cmfv.mp4',
    '#EXTINF:5.500,',
    '#EXT-X-BYTERANGE:95000',
    'video_720w.cmfv.mp4',
    '#EXT-X-ENDLIST',
  ].join('\n');

  const parsed = parseM3u8(media, 'https://v1.pinimg.com/videos/hls/1c48ec/v720.m3u8');
  assert.equal(parsed.type, 'media');
  assert.equal(parsed.container, 'fmp4');
  assert.equal(parsed.isEncrypted, false);
  assert.equal(parsed.isLive, false);
  assert.equal(parsed.totalDuration, 11.5);
  assert.deepEqual(parsed.initSegment, {
    url: 'https://v1.pinimg.com/videos/hls/1c48ec/video_720w.cmfv.mp4',
    byteRange: { start: 0, end: 719 },
  });
  assert.equal(parsed.segments.length, 2);
  assert.deepEqual(parsed.segments[0].byteRange, { start: 720, end: 120719 });
  // Implicit offset continues from previous end + 1
  assert.deepEqual(parsed.segments[1].byteRange, { start: 120720, end: 215719 });
});

test('parseM3u8 flags encrypted/DRM playlists cleanly', () => {
  const encrypted = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://fairplay-key"',
    '#EXTINF:4.0,',
    'seg1.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');

  const parsed = parseM3u8(encrypted, 'https://cdn.example/drm/index.m3u8');
  assert.equal(parsed.type, 'media');
  assert.equal(parsed.isEncrypted, true);

  const clearWithNone = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=NONE',
    '#EXTINF:4.0,',
    'seg1.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const parsedClear = parseM3u8(clearWithNone, 'https://cdn.example/open/index.m3u8');
  assert.equal(parsedClear.isEncrypted, false);
  assert.equal(parsedClear.container, 'ts');
});

test('parseM3u8 tracks implicit EXT-X-BYTERANGE offsets independently per URI and flags EXT-X-SESSION-KEY', () => {
  const multiUri = [
    '#EXTM3U',
    '#EXTINF:4.0,',
    '#EXT-X-BYTERANGE:100@0',
    'fileA.mp4',
    '#EXTINF:4.0,',
    '#EXT-X-BYTERANGE:200@50',
    'fileB.mp4',
    '#EXTINF:4.0,',
    '#EXT-X-BYTERANGE:50',
    'fileA.mp4',
    '#EXT-X-ENDLIST',
  ].join('\n');

  const parsed = parseM3u8(multiUri, 'https://cdn.example/hls/media.m3u8');
  assert.deepEqual(parsed.segments[0].byteRange, { start: 0, end: 99 });
  assert.deepEqual(parsed.segments[1].byteRange, { start: 50, end: 249 });
  // Implicit offset for fileA continues after fileA's previous end (99 + 1 = 100), not fileB's 250
  assert.deepEqual(parsed.segments[2].byteRange, { start: 100, end: 149 });

  const sessionDrmMaster = [
    '#EXTM3U',
    '#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://drm"',
    '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720',
    '720p.m3u8',
  ].join('\n');
  const parsedMaster = parseM3u8(sessionDrmMaster, 'https://cdn.example/drm/master.m3u8');
  assert.equal(parsedMaster.isEncrypted, true);
});

test('parseM3u8 keeps only highest-bandwidth variant when multiple streams share a resolution', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=720x1280',
    'v720_low.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=720x1280',
    'v720_high.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=600000,RESOLUTION=360x640',
    'v360.m3u8',
  ].join('\n');

  const parsed = parseM3u8(master, 'https://cdn.example/hls/master.m3u8');
  assert.equal(parsed.variants.length, 2);
  assert.equal(parsed.variants[0].url, 'https://cdn.example/hls/v720_high.m3u8');
  assert.equal(parsed.variants[0].bandwidth, 2800000);
  assert.equal(parsed.variants[1].url, 'https://cdn.example/hls/v360.m3u8');
  // Child URLs still include deduplicated lower-bitrate URL so background does not surface it as a separate card
  assert.ok(parsed.childUrls.includes('https://cdn.example/hls/v720_low.m3u8'));
});

test('parseM3u8 prefers AAC over Dolby-only variants across different URLs at the same resolution and ignores orphan STREAM-INF tags', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=9999999,RESOLUTION=1920x1080',
    '#EXT-X-STREAM-INF:BANDWIDTH=2600000,RESOLUTION=1280x720,CODECS="avc1.640020,ec-3"',
    'v720_ec3.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2100000,RESOLUTION=1280x720,CODECS="avc1.640020,mp4a.40.2"',
    'v720_aac.m3u8',
  ].join('\n');

  const parsed = parseM3u8(master, 'https://cdn.example/master.m3u8');
  assert.equal(parsed.variants.length, 1);
  assert.equal(parsed.variants[0].url, 'https://cdn.example/v720_aac.m3u8');
  assert.equal(parsed.variants[0].width, 1280);
});

test('parseM3u8 exposes multiple audioTracks ordered by default/autoselect per variant', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Spanish",LANGUAGE="es",URI="audio_es.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="audio_en.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="French",LANGUAGE="fr",AUTOSELECT=YES,URI="audio_fr.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="aud"',
    'v720.m3u8',
  ].join('\n');

  const parsed = parseM3u8(master, 'https://cdn.example/master.m3u8');
  assert.equal(parsed.variants[0].audioUrl, 'https://cdn.example/audio_en.m3u8');
  assert.deepEqual(parsed.variants[0].audioTracks, [
    { url: 'https://cdn.example/audio_en.m3u8', name: 'English', language: 'en', isDefault: true },
    { url: 'https://cdn.example/audio_fr.m3u8', name: 'French', language: 'fr', isDefault: false },
    { url: 'https://cdn.example/audio_es.m3u8', name: 'Spanish', language: 'es', isDefault: false },
  ]);
});

test('fetchWithCredentialFallback does not retry when aborted', async () => {
  let calls = 0;
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    fetchWithCredentialFallback(
      'https://cdn.example/seg.ts',
      { signal: controller.signal },
      async () => {
        calls += 1;
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      }
    ),
    { name: 'AbortError' }
  );
  assert.equal(calls, 1);
});
