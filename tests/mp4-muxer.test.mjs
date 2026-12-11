import test from 'node:test';
import assert from 'node:assert/strict';
import { muxFmp4Chunks, muxFmp4Tracks, parseBoxes } from '../lib/mp4-muxer.js';

function concat(...arrays) {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

function makeBox(type, payload) {
  const out = new Uint8Array(8 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.length, false);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function makeMvhd(timescale = 1000) {
  const payload = new Uint8Array(100); // version 0: 4 + 96 bytes
  const view = new DataView(payload.buffer);
  view.setUint32(12, timescale, false); // timescale
  view.setUint32(96, 2, false); // next_track_ID = 2
  return makeBox('mvhd', payload);
}

function makeTkhd(trackId) {
  const payload = new Uint8Array(84); // version 0
  const view = new DataView(payload.buffer);
  view.setUint32(12, trackId, false); // track_ID
  return makeBox('tkhd', payload);
}

function makeMdhd(timescale) {
  const payload = new Uint8Array(24); // version 0
  const view = new DataView(payload.buffer);
  view.setUint32(12, timescale, false);
  return makeBox('mdhd', payload);
}

function makeTrex(trackId) {
  const payload = new Uint8Array(24); // version+flags(4) + 5*uint32(20)
  const view = new DataView(payload.buffer);
  view.setUint32(4, trackId, false);
  view.setUint32(8, 1, false); // default_sample_description_index
  return makeBox('trex', payload);
}

function makeInit(trackId, timescale) {
  const ftyp = makeBox('ftyp', new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0]));
  const mdia = makeBox('mdia', makeMdhd(timescale));
  const trak = makeBox('trak', concat(makeTkhd(trackId), mdia));
  const mvex = makeBox('mvex', makeTrex(trackId));
  const moov = makeBox('moov', concat(makeMvhd(1000), trak, mvex));
  return concat(ftyp, moov);
}

function makeFragment(seqNum, trackId, decodeTime, sampleBytes) {
  const mfhdPayload = new Uint8Array(8);
  new DataView(mfhdPayload.buffer).setUint32(4, seqNum, false);
  const mfhd = makeBox('mfhd', mfhdPayload);

  const tfhdPayload = new Uint8Array(8);
  new DataView(tfhdPayload.buffer).setUint32(4, trackId, false);
  const tfhd = makeBox('tfhd', tfhdPayload);

  const tfdtPayload = new Uint8Array(8); // version 0
  new DataView(tfdtPayload.buffer).setUint32(4, decodeTime, false);
  const tfdt = makeBox('tfdt', tfdtPayload);

  const traf = makeBox('traf', concat(tfhd, tfdt));
  const moof = makeBox('moof', concat(mfhd, traf));
  const mdat = makeBox('mdat', new Uint8Array(sampleBytes));
  return concat(moof, mdat);
}

test('muxFmp4Tracks combines video and audio init/fragments with rewritten track IDs and chronological interleaving', () => {
  const videoInit = makeInit(1, 90000);
  const videoFrag1 = makeFragment(1, 1, 0, [1, 1, 1]);       // t = 0s
  const videoFrag2 = makeFragment(2, 1, 180000, [2, 2, 2]);  // t = 2s

  const audioInit = makeInit(1, 48000);
  const audioFrag1 = makeFragment(1, 1, 48000, [9, 9]);      // t = 1s
  const audioFrag2 = makeFragment(2, 1, 144000, [8, 8]);     // t = 3s

  const muxed = muxFmp4Tracks(
    [videoInit, videoFrag1, videoFrag2],
    [audioInit, audioFrag1, audioFrag2]
  );

  const top = parseBoxes(muxed);
  assert.deepEqual(
    top.map((b) => b.type),
    ['ftyp', 'moov', 'moof', 'mdat', 'moof', 'mdat', 'moof', 'mdat', 'moof', 'mdat']
  );

  // Inspect combined moov
  const moovBox = top[1];
  const moovChildren = parseBoxes(muxed, moovBox.offset + moovBox.headerSize, moovBox.offset + moovBox.size);
  const traks = moovChildren.filter((b) => b.type === 'trak');
  assert.equal(traks.length, 2);

  const getTrackId = (trak) => {
    const kids = parseBoxes(muxed, trak.offset + trak.headerSize, trak.offset + trak.size);
    const tkhd = kids.find((k) => k.type === 'tkhd');
    return new DataView(muxed.buffer, muxed.byteOffset + tkhd.offset + tkhd.headerSize + 12, 4).getUint32(0, false);
  };
  assert.deepEqual(traks.map(getTrackId), [1, 2]);

  const mvex = moovChildren.find((b) => b.type === 'mvex');
  const trexes = parseBoxes(muxed, mvex.offset + mvex.headerSize, mvex.offset + mvex.size).filter((b) => b.type === 'trex');
  assert.equal(trexes.length, 2);
  assert.deepEqual(
    trexes.map((t) => new DataView(muxed.buffer, muxed.byteOffset + t.offset + t.headerSize + 4, 4).getUint32(0, false)),
    [1, 2]
  );

  // Inspect interleaved moof order: t=0s (v1), t=1s (a1), t=2s (v2), t=3s (a2)
  const moofs = top.filter((b) => b.type === 'moof');
  const fragSummary = moofs.map((m) => {
    const kids = parseBoxes(muxed, m.offset + m.headerSize, m.offset + m.size);
    const mfhd = kids.find((k) => k.type === 'mfhd');
    const traf = kids.find((k) => k.type === 'traf');
    const trafKids = parseBoxes(muxed, traf.offset + traf.headerSize, traf.offset + traf.size);
    const tfhd = trafKids.find((k) => k.type === 'tfhd');
    return {
      seq: new DataView(muxed.buffer, muxed.byteOffset + mfhd.offset + mfhd.headerSize + 4, 4).getUint32(0, false),
      trackId: new DataView(muxed.buffer, muxed.byteOffset + tfhd.offset + tfhd.headerSize + 4, 4).getUint32(0, false),
    };
  });

  assert.deepEqual(fragSummary, [
    { seq: 1, trackId: 1 },
    { seq: 2, trackId: 2 },
    { seq: 3, trackId: 1 },
    { seq: 4, trackId: 2 },
  ]);
});

test('muxFmp4Tracks handles single video track without audio cleanly', () => {
  const videoInit = makeInit(1, 90000);
  const videoFrag = makeFragment(5, 1, 0, [7, 7, 7]);
  const out = muxFmp4Tracks([videoInit, videoFrag], []);
  const top = parseBoxes(out);
  assert.deepEqual(top.map((b) => b.type), ['ftyp', 'moov', 'moof', 'mdat']);
});

test('muxFmp4Tracks preserves non-1 track_ID on single-track fMP4 and keeps intervening boxes before mdat', () => {
  const videoInit = makeInit(101, 90000);
  const mfhdPayload = new Uint8Array(8);
  new DataView(mfhdPayload.buffer).setUint32(4, 1, false);
  const tfhdPayload = new Uint8Array(8);
  new DataView(tfhdPayload.buffer).setUint32(4, 101, false);
  const moof = makeBox('moof', concat(makeBox('mfhd', mfhdPayload), makeBox('traf', makeBox('tfhd', tfhdPayload))));
  const freeBox = makeBox('free', new Uint8Array([0, 0, 0, 0]));
  const mdat = makeBox('mdat', new Uint8Array([4, 5, 6]));

  const out = muxFmp4Tracks([videoInit, concat(moof, freeBox, mdat)], []);
  const top = parseBoxes(out);
  assert.deepEqual(top.map((b) => b.type), ['ftyp', 'moov', 'moof', 'free', 'mdat']);

  const outMoof = top[2];
  const moofKids = parseBoxes(out, outMoof.offset + outMoof.headerSize, outMoof.offset + outMoof.size);
  const traf = moofKids.find((k) => k.type === 'traf');
  const trafKids = parseBoxes(out, traf.offset + traf.headerSize, traf.offset + traf.size);
  const tfhd = trafKids.find((k) => k.type === 'tfhd');
  const moofTrackId = new DataView(out.buffer, out.byteOffset + tfhd.offset + tfhd.headerSize + 4, 4).getUint32(0, false);
  assert.equal(moofTrackId, 101);
});

test('muxFmp4Tracks strips tfhd base-data-offset (0x01), sets default-base-is-moof (0x020000), and adjusts trun data_offset', () => {
  const videoInit = makeInit(1, 90000);
  const mfhdPayload = new Uint8Array(8);
  new DataView(mfhdPayload.buffer).setUint32(4, 1, false);

  // tfhd with base-data-offset-present (0x000001): version(1)+flags(3)+trackId(4)+baseDataOffset(8) = 16 bytes
  const tfhdPayload = new Uint8Array(16);
  const tfhdView = new DataView(tfhdPayload.buffer);
  tfhdView.setUint32(0, 0x00000001, false); // flags = base-data-offset-present
  tfhdView.setUint32(4, 1, false); // track_ID = 1
  tfhdView.setUint32(12, 999999, false); // stale absolute base_data_offset

  // trun with data-offset-present (0x000001): version+flags(4)+sampleCount(4)+dataOffset(4) = 12 bytes
  // orig moof size = 8 + (8+8 mfhd) + (8 + (8+16 tfhd) + (8+12 trun)) = 8 + 16 + 52 = 76; mdat payload at 76 + 8 = 84
  const trunPayload = new Uint8Array(12);
  const trunView = new DataView(trunPayload.buffer);
  trunView.setUint32(0, 0x00000001, false);
  trunView.setUint32(4, 1, false);
  trunView.setInt32(8, 84, false);

  const moof = makeBox('moof', concat(makeBox('mfhd', mfhdPayload), makeBox('traf', concat(makeBox('tfhd', tfhdPayload), makeBox('trun', trunPayload)))));
  const mdat = makeBox('mdat', new Uint8Array([10, 20, 30]));

  const out = muxFmp4Tracks([videoInit, concat(moof, mdat)], []);
  const top = parseBoxes(out);
  const outMoof = top.find((b) => b.type === 'moof');
  assert.equal(outMoof.size, moof.length - 8);

  const moofKids = parseBoxes(out, outMoof.offset + outMoof.headerSize, outMoof.offset + outMoof.size);
  const traf = moofKids.find((k) => k.type === 'traf');
  const trafKids = parseBoxes(out, traf.offset + traf.headerSize, traf.offset + traf.size);
  const outTfhd = trafKids.find((k) => k.type === 'tfhd');
  const outTrun = trafKids.find((k) => k.type === 'trun');

  const outFlags = new DataView(out.buffer, out.byteOffset + outTfhd.offset + outTfhd.headerSize, 4).getUint32(0, false) & 0x00ffffff;
  assert.equal(outFlags & 0x000001, 0);
  assert.equal(outFlags & 0x020000, 0x020000);

  const outDataOffset = new DataView(out.buffer, out.byteOffset + outTrun.offset + outTrun.headerSize + 8, 4).getInt32(0, false);
  assert.equal(outDataOffset, 84 - 8);
});

test('muxFmp4Tracks rebases non-zero tfdt to 0, clears 0xffffffff durations, writes mehd, and sets default-base-is-moof (0x020000)', () => {
  const makeMuxJsStyleInit = (trackId, timescale) => {
    const ftyp = makeBox('ftyp', new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0]));
    const mvhdPayload = new Uint8Array(100);
    const mv = new DataView(mvhdPayload.buffer);
    mv.setUint32(12, 90000, false);
    mv.setUint32(16, 0xffffffff, false); // live unknown duration -> 13:15:21 if left unpatched
    mv.setUint32(96, 0xffffffff, false);

    const tkhdPayload = new Uint8Array(84);
    const tv = new DataView(tkhdPayload.buffer);
    tv.setUint32(12, trackId, false);
    tv.setUint32(20, 0xffffffff, false);

    const mdhdPayload = new Uint8Array(24);
    const dv = new DataView(mdhdPayload.buffer);
    dv.setUint32(12, timescale, false);
    dv.setUint32(16, 0xffffffff, false);

    const trak = makeBox('trak', concat(makeBox('tkhd', tkhdPayload), makeBox('mdia', makeBox('mdhd', mdhdPayload))));
    return concat(ftyp, makeBox('moov', concat(makeBox('mvhd', mvhdPayload), trak, makeBox('mvex', makeTrex(trackId)))));
  };

  const makeFragWithTrun = (seq, trackId, tfdtTicks, sampleDur, sampleCount) => {
    const mfhdPayload = new Uint8Array(8);
    new DataView(mfhdPayload.buffer).setUint32(4, seq, false);
    const tfhdPayload = new Uint8Array(12); // flags=0x08 (default-sample-duration-present), missing 0x020000
    const tfhdView = new DataView(tfhdPayload.buffer);
    tfhdView.setUint32(0, 0x00000008, false);
    tfhdView.setUint32(4, trackId, false);
    tfhdView.setUint32(8, sampleDur, false);

    const tfdtPayload = new Uint8Array(12); // version 1
    tfdtPayload[0] = 1;
    const tfdtView = new DataView(tfdtPayload.buffer);
    tfdtView.setUint32(4, Math.floor(tfdtTicks / 0x100000000), false);
    tfdtView.setUint32(8, tfdtTicks >>> 0, false);

    const trunPayload = new Uint8Array(8);
    new DataView(trunPayload.buffer).setUint32(4, sampleCount, false);

    const moof = makeBox('moof', concat(makeBox('mfhd', mfhdPayload), makeBox('traf', concat(makeBox('tfhd', tfhdPayload), makeBox('tfdt', tfdtPayload), makeBox('trun', trunPayload)))));
    return concat(moof, makeBox('mdat', new Uint8Array([1, 2, 3, 4])));
  };

  // Start at ~13h15m (47700s): video at 47700.0s, audio at 47700.1s; 2s duration
  const vInit = makeMuxJsStyleInit(1, 90000);
  const aInit = makeMuxJsStyleInit(1, 48000);
  const vFrag = makeFragWithTrun(1, 1, 47700 * 90000, 3000, 60); // 2.0s
  const aFrag = makeFragWithTrun(1, 1, Math.round(47700.1 * 48000), 1024, 90); // 1.92s (ends at +2.02s)

  const out = muxFmp4Tracks([vInit, vFrag], [aInit, aFrag]);
  const top = parseBoxes(out);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);

  // Check mvhd duration (~2.02s in 90kHz) & next_track_ID = 3, plus mehd in mvex
  const moov = top.find((b) => b.type === 'moov');
  const moovKids = parseBoxes(out, moov.offset + moov.headerSize, moov.offset + moov.size);
  const mvhd = moovKids.find((b) => b.type === 'mvhd');
  const mvhdDur = dv.getUint32(mvhd.offset + mvhd.headerSize + 16, false);
  const nextTrack = dv.getUint32(mvhd.offset + mvhd.headerSize + 96, false);
  assert.equal(nextTrack, 3);
  assert.ok(mvhdDur >= 180000 && mvhdDur <= 185000);

  const mvex = moovKids.find((b) => b.type === 'mvex');
  const mehd = parseBoxes(out, mvex.offset + mvex.headerSize, mvex.offset + mvex.size).find((b) => b.type === 'mehd');
  assert.ok(mehd);
  assert.equal(dv.getUint32(mehd.offset + mehd.headerSize + 4, false), mvhdDur);

  // Check rebased tfdt (0 for video, ~0.1s = 4800 ticks for audio) and tfhd 0x020000
  const moofs = top.filter((b) => b.type === 'moof');
  const readMoofInfo = (m) => {
    const traf = parseBoxes(out, m.offset + m.headerSize, m.offset + m.size).find((k) => k.type === 'traf');
    const kids = parseBoxes(out, traf.offset + traf.headerSize, traf.offset + traf.size);
    const tfhd = kids.find((k) => k.type === 'tfhd');
    const tfdt = kids.find((k) => k.type === 'tfdt');
    const p = tfdt.offset + tfdt.headerSize;
    return {
      tfhdFlags: dv.getUint32(tfhd.offset + tfhd.headerSize, false) & 0x00ffffff,
      tfdt: dv.getUint32(p + 4, false) * 0x100000000 + dv.getUint32(p + 8, false),
    };
  };
  const vInfo = readMoofInfo(moofs[0]);
  const aInfo = readMoofInfo(moofs[1]);
  assert.equal(vInfo.tfhdFlags & 0x020000, 0x020000);
  assert.equal(aInfo.tfhdFlags & 0x020000, 0x020000);
  assert.equal(vInfo.tfdt, 0);
  assert.equal(aInfo.tfdt, 4800);
});

test('muxFmp4Tracks computes next_track_ID above max track_ID and patches size=0 mdat boxes', () => {
  const ftyp = makeBox('ftyp', new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0]));
  const mvhdPayload = new Uint8Array(100);
  const mv = new DataView(mvhdPayload.buffer);
  mv.setUint32(12, 1000, false);
  mv.setUint32(96, 0xffffffff, false);
  const trak = makeBox('trak', concat(makeTkhd(101), makeBox('mdia', makeMdhd(90000))));
  const init = concat(ftyp, makeBox('moov', concat(makeBox('mvhd', mvhdPayload), trak, makeBox('mvex', makeTrex(101)))));

  const mfhdPayload = new Uint8Array(8);
  new DataView(mfhdPayload.buffer).setUint32(4, 1, false);
  const tfhdPayload = new Uint8Array(8);
  new DataView(tfhdPayload.buffer).setUint32(4, 101, false);
  const moof = makeBox('moof', concat(makeBox('mfhd', mfhdPayload), makeBox('traf', makeBox('tfhd', tfhdPayload))));

  // mdat with size === 0 (extends to EOF)
  const eofMdat = new Uint8Array(11);
  eofMdat.set([0, 0, 0, 0, 0x6d, 0x64, 0x61, 0x74, 1, 2, 3]);
  const frag1 = concat(moof, eofMdat);
  const frag2 = makeFragment(2, 101, 90000, [4, 5, 6]);

  const out = muxFmp4Tracks([init, frag1, frag2], []);
  const top = parseBoxes(out);
  assert.deepEqual(top.map((b) => b.type), ['ftyp', 'moov', 'moof', 'mdat', 'moof', 'mdat']);
  assert.equal(top[3].size, 11);

  const moov = top[1];
  const moovKids = parseBoxes(out, moov.offset + moov.headerSize, moov.offset + moov.size);
  const mvhd = moovKids.find((b) => b.type === 'mvhd');
  const nextTrackId = new DataView(out.buffer, out.byteOffset + mvhd.offset + mvhd.headerSize + 96, 4).getUint32(0, false);
  assert.equal(nextTrackId, 102);
});

test('muxFmp4Tracks rescales audio edts/elst from audio movie timescale to video movie timescale', () => {
  const vInit = makeInit(1, 90000);
  const vFrag = makeFragment(1, 1, 0, [1, 2]);

  const ftyp = makeBox('ftyp', new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0]));
  const elstPayload = new Uint8Array(20); // v0: version/flags(4) + count(4) + segment_duration(4) + media_time(4) + rate(4)
  const ev = new DataView(elstPayload.buffer);
  ev.setUint32(4, 1, false);
  ev.setUint32(8, 96000, false); // 2.0s in 48000 movie timescale
  ev.setUint32(16, 0x00010000, false);
  const edts = makeBox('edts', makeBox('elst', elstPayload));
  const aTrak = makeBox('trak', concat(makeTkhd(1), edts, makeBox('mdia', makeMdhd(48000))));
  const aInit = concat(ftyp, makeBox('moov', concat(makeMvhd(48000), aTrak, makeBox('mvex', makeTrex(1)))));
  const aFrag = makeFragment(1, 1, 0, [3, 4]);

  const out = muxFmp4Tracks([vInit, vFrag], [aInit, aFrag]);
  const top = parseBoxes(out);
  const moov = top.find((b) => b.type === 'moov');
  const moovKids = parseBoxes(out, moov.offset + moov.headerSize, moov.offset + moov.size);
  const traks = moovKids.filter((b) => b.type === 'trak');
  const aOutEdts = parseBoxes(out, traks[1].offset + traks[1].headerSize, traks[1].offset + traks[1].size).find((b) => b.type === 'edts');
  const aOutElst = parseBoxes(out, aOutEdts.offset + aOutEdts.headerSize, aOutEdts.offset + aOutEdts.size).find((b) => b.type === 'elst');
  const rescaledDur = new DataView(out.buffer, out.byteOffset + aOutElst.offset + aOutElst.headerSize + 8, 4).getUint32(0, false);
  assert.equal(rescaledDur, 2000); // 2.0s in video's 1000 movie timescale
});

test('muxFmp4Tracks preserves pre-muxed multi-track fMP4 without rebasing tfdt across different track timescales', () => {
  const ftyp = makeBox('ftyp', new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0]));
  const trak1 = makeBox('trak', concat(makeTkhd(1), makeBox('mdia', makeMdhd(90000))));
  const trak2 = makeBox('trak', concat(makeTkhd(2), makeBox('mdia', makeMdhd(48000))));
  const init = concat(ftyp, makeBox('moov', concat(makeMvhd(1000), trak1, trak2, makeBox('mvex', concat(makeTrex(1), makeTrex(2))))));

  const fragV = makeFragment(1, 1, 90000, [1, 2, 3]);
  const fragA = makeFragment(2, 2, 48000, [4, 5, 6]);

  const out = muxFmp4Tracks([init, fragV, fragA], []);
  const top = parseBoxes(out);
  const moofs = top.filter((b) => b.type === 'moof');
  assert.equal(moofs.length, 2);

  const readTfdt = (m) => {
    const traf = parseBoxes(out, m.offset + m.headerSize, m.offset + m.size).find((b) => b.type === 'traf');
    const tfdt = parseBoxes(out, traf.offset + traf.headerSize, traf.offset + traf.size).find((b) => b.type === 'tfdt');
    return new DataView(out.buffer, out.byteOffset + tfdt.offset + tfdt.headerSize + 4, 4).getUint32(0, false);
  };
  assert.equal(readTfdt(moofs[0]), 90000);
  assert.equal(readTfdt(moofs[1]), 48000);
});

test('muxFmp4Chunks returns chunk array matching muxFmp4Tracks byte-for-byte', () => {
  const vInit = makeInit(1, 90000);
  const vFrag = makeFragment(1, 1, 0, [5, 6, 7, 8]);
  const aInit = makeInit(1, 48000);
  const aFrag = makeFragment(1, 1, 0, [9, 10]);

  const chunks = muxFmp4Chunks([vInit, vFrag], [aInit, aFrag]);
  assert.ok(Array.isArray(chunks) && chunks.length > 1);
  assert.ok(chunks.every((c) => c instanceof Uint8Array));
  assert.deepEqual(Buffer.concat(chunks), Buffer.from(muxFmp4Tracks([vInit, vFrag], [aInit, aFrag])));
});
