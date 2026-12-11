export function concatBuffers(chunks) {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    const view = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    out.set(view, offset);
    offset += view.byteLength;
  }
  return out;
}

export function parseBoxes(bytes, start = 0, end = bytes.length) {
  const boxes = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = start;

  while (offset + 8 <= end) {
    let size = view.getUint32(offset, false);
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7]
    );
    let headerSize = 8;

    if (size === 1) {
      if (offset + 16 > end) break;
      const hi = view.getUint32(offset + 8, false);
      const lo = view.getUint32(offset + 12, false);
      size = hi * 0x100000000 + lo;
      headerSize = 16;
    } else if (size === 0) {
      size = end - offset;
    }

    if (size < headerSize || offset + size > end) {
      break;
    }

    boxes.push({ type, offset, size, headerSize });
    offset += size;
  }

  return boxes;
}

function wrapBox(type, children) {
  const payload = concatBuffers(children);
  const out = new Uint8Array(8 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.length, false);
  for (let i = 0; i < 4; i += 1) {
    out[4 + i] = type.charCodeAt(i);
  }
  out.set(payload, 8);
  return out;
}

function sliceBox(bytes, box) {
  return bytes.slice(box.offset, box.offset + box.size);
}

function viewBox(bytes, box) {
  return bytes.subarray(box.offset, box.offset + box.size);
}

function makeDefaultTrex(trackId) {
  const payload = new Uint8Array(24);
  const view = new DataView(payload.buffer);
  view.setUint32(4, trackId, false); // track_ID
  view.setUint32(8, 1, false); // default_sample_description_index
  return wrapBox('trex', [payload]);
}

function readMvhdTimescale(mvhdBytes) {
  if (!mvhdBytes) return 1000;
  const [box] = parseBoxes(mvhdBytes);
  if (!box) return 1000;
  const version = mvhdBytes[box.offset + box.headerSize];
  const scaleOffset = box.offset + box.headerSize + (version === 1 ? 20 : 12);
  if (scaleOffset + 4 > mvhdBytes.length) return 1000;
  const scale = new DataView(mvhdBytes.buffer, mvhdBytes.byteOffset, mvhdBytes.byteLength).getUint32(scaleOffset, false);
  return scale > 0 ? scale : 1000;
}

function makeMehd(duration) {
  const useV1 = duration > 0xfffffffe;
  const payload = new Uint8Array(useV1 ? 12 : 8);
  const view = new DataView(payload.buffer);
  if (useV1) {
    payload[0] = 1;
    view.setUint32(4, Math.floor(duration / 0x100000000), false);
    view.setUint32(8, duration >>> 0, false);
  } else {
    view.setUint32(4, duration >>> 0, false);
  }
  return wrapBox('mehd', [payload]);
}

function writeBoxDuration(boxBytes, v0Offset, v1Offset, duration) {
  const copy = boxBytes.slice();
  const [box] = parseBoxes(copy);
  if (!box) return copy;
  const base = box.offset + box.headerSize;
  const version = copy[base];
  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  if (version === 1 && base + v1Offset + 8 <= copy.length) {
    view.setUint32(base + v1Offset, Math.floor(duration / 0x100000000), false);
    view.setUint32(base + v1Offset + 4, duration >>> 0, false);
  } else if (base + v0Offset + 4 <= copy.length) {
    view.setUint32(base + v0Offset, Math.min(0xfffffffe, Math.max(0, Math.round(duration))) >>> 0, false);
  }
  return copy;
}

function rewriteMvhd(mvhdBytes, nextTrackId, durationTicks = null) {
  let copy = mvhdBytes.slice();
  const [box] = parseBoxes(copy);
  if (!box) return copy;
  const version = copy[box.offset + box.headerSize];
  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  const nextOffset = box.offset + box.headerSize + (version === 1 ? 108 : 96);
  if (nextOffset + 4 <= copy.length) {
    const current = view.getUint32(nextOffset, false);
    if (current < nextTrackId || current === 0xffffffff) {
      view.setUint32(nextOffset, nextTrackId, false);
    }
  }
  const durOffset = box.offset + box.headerSize + (version === 1 ? 24 : 16);
  if (durationTicks !== null && durationTicks > 0) {
    copy = writeBoxDuration(copy, 16, 24, durationTicks);
  } else if (durOffset + 4 <= copy.length && view.getUint32(durOffset, false) === 0xffffffff) {
    copy = writeBoxDuration(copy, 16, 24, 0);
  }
  return copy;
}

function readTrakId(trakBytes) {
  const [trak] = parseBoxes(trakBytes);
  if (!trak) return 1;
  const children = parseBoxes(trakBytes, trak.offset + trak.headerSize, trak.offset + trak.size);
  const tkhd = children.find((c) => c.type === 'tkhd');
  if (!tkhd) return 1;
  const version = trakBytes[tkhd.offset + tkhd.headerSize];
  const idOffset = tkhd.offset + tkhd.headerSize + (version === 1 ? 20 : 12);
  if (idOffset + 4 > trakBytes.length) return 1;
  return new DataView(trakBytes.buffer, trakBytes.byteOffset, trakBytes.byteLength).getUint32(idOffset, false);
}

function readTrexId(trexBytes) {
  const [trex] = parseBoxes(trexBytes);
  if (!trex) return null;
  const idOffset = trex.offset + trex.headerSize + 4;
  if (idOffset + 4 > trexBytes.length) return null;
  return new DataView(trexBytes.buffer, trexBytes.byteOffset, trexBytes.byteLength).getUint32(idOffset, false);
}

function rewriteTrak(trakBytes, newTrackId, trackDurationTicks = null, movieDurationTicks = null) {
  const [trak] = parseBoxes(trakBytes);
  if (!trak) return trakBytes.slice();
  const children = parseBoxes(trakBytes, trak.offset + trak.headerSize, trak.offset + trak.size);
  const outKids = children.map((kid) => {
    let raw = sliceBox(trakBytes, kid);
    if (kid.type === 'tkhd') {
      if (newTrackId !== null) {
        const version = raw[kid.headerSize];
        const idOffset = kid.headerSize + (version === 1 ? 20 : 12);
        if (idOffset + 4 <= raw.length) {
          new DataView(raw.buffer, raw.byteOffset, raw.byteLength).setUint32(idOffset, newTrackId, false);
        }
      }
      if (movieDurationTicks !== null && movieDurationTicks > 0) {
        raw = writeBoxDuration(raw, 20, 28, movieDurationTicks);
      } else {
        const version = raw[kid.headerSize];
        const durOffset = kid.headerSize + (version === 1 ? 28 : 20);
        if (durOffset + 4 <= raw.length && new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(durOffset, false) === 0xffffffff) {
          raw = writeBoxDuration(raw, 20, 28, 0);
        }
      }
      return raw;
    }
    if (kid.type === 'mdia') {
      const mdiaKids = parseBoxes(raw, kid.headerSize, raw.length);
      return wrapBox(
        'mdia',
        mdiaKids.map((mk) => {
          let mRaw = sliceBox(raw, mk);
          if (mk.type === 'mdhd') {
            if (trackDurationTicks !== null && trackDurationTicks > 0) {
              mRaw = writeBoxDuration(mRaw, 16, 24, trackDurationTicks);
            } else {
              const version = mRaw[mk.headerSize];
              const durOffset = mk.headerSize + (version === 1 ? 24 : 16);
              if (durOffset + 4 <= mRaw.length && new DataView(mRaw.buffer, mRaw.byteOffset, mRaw.byteLength).getUint32(durOffset, false) === 0xffffffff) {
                mRaw = writeBoxDuration(mRaw, 16, 24, 0);
              }
            }
          }
          return mRaw;
        })
      );
    }
    return raw;
  });
  return wrapBox('trak', outKids);
}

function rescaleTrakElst(trakBytes, fromScale, toScale) {
  if (!fromScale || !toScale || fromScale === toScale) return trakBytes;
  const copy = trakBytes.slice();
  const [trak] = parseBoxes(copy);
  if (!trak) return copy;
  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  const trakKids = parseBoxes(copy, trak.offset + trak.headerSize, trak.offset + trak.size);
  const edts = trakKids.find((c) => c.type === 'edts');
  if (!edts) return copy;
  const edtsKids = parseBoxes(copy, edts.offset + edts.headerSize, edts.offset + edts.size);
  const elst = edtsKids.find((c) => c.type === 'elst');
  if (!elst) return copy;

  const base = elst.offset + elst.headerSize;
  const version = copy[base];
  if (base + 8 > copy.length) return copy;
  const entryCount = view.getUint32(base + 4, false);
  let pos = base + 8;

  for (let i = 0; i < entryCount; i += 1) {
    if (version === 1) {
      if (pos + 20 > elst.offset + elst.size) break;
      const hi = view.getUint32(pos, false);
      const lo = view.getUint32(pos + 4, false);
      const scaled = Math.round(((hi * 0x100000000 + lo) * toScale) / fromScale);
      view.setUint32(pos, Math.floor(scaled / 0x100000000), false);
      view.setUint32(pos + 4, scaled >>> 0, false);
      pos += 20;
    } else {
      if (pos + 12 > elst.offset + elst.size) break;
      const dur = view.getUint32(pos, false);
      const scaled = Math.round((dur * toScale) / fromScale);
      view.setUint32(pos, scaled >>> 0, false);
      pos += 12;
    }
  }
  return copy;
}

function rewriteTrexId(trexBytes, newTrackId) {
  const copy = trexBytes.slice();
  const [trex] = parseBoxes(copy);
  if (!trex) return copy;
  const idOffset = trex.offset + trex.headerSize + 4;
  if (idOffset + 4 <= copy.length) {
    new DataView(copy.buffer, copy.byteOffset, copy.byteLength).setUint32(idOffset, newTrackId, false);
  }
  return copy;
}

function readTrackTimescale(trakBytes) {
  const [trak] = parseBoxes(trakBytes);
  if (!trak) return 1000;
  const trakKids = parseBoxes(trakBytes, trak.offset + trak.headerSize, trak.offset + trak.size);
  const mdia = trakKids.find((c) => c.type === 'mdia');
  if (!mdia) return 1000;
  const mdiaKids = parseBoxes(trakBytes, mdia.offset + mdia.headerSize, mdia.offset + mdia.size);
  const mdhd = mdiaKids.find((c) => c.type === 'mdhd');
  if (!mdhd) return 1000;
  const version = trakBytes[mdhd.offset + mdhd.headerSize];
  const scaleOffset = mdhd.offset + mdhd.headerSize + (version === 1 ? 20 : 12);
  if (scaleOffset + 4 > trakBytes.length) return 1000;
  const scale = new DataView(trakBytes.buffer, trakBytes.byteOffset, trakBytes.byteLength).getUint32(scaleOffset, false);
  return scale > 0 ? scale : 1000;
}

function readTrexDefaultDuration(trexBytes) {
  if (!trexBytes) return 0;
  const [trex] = parseBoxes(trexBytes);
  if (!trex) return 0;
  const durOffset = trex.offset + trex.headerSize + 12;
  if (durOffset + 4 > trexBytes.length) return 0;
  return new DataView(trexBytes.buffer, trexBytes.byteOffset, trexBytes.byteLength).getUint32(durOffset, false);
}

function readMoofDecodeTicks(moofBytes) {
  const [moof] = parseBoxes(moofBytes);
  if (!moof) return null;
  const moofKids = parseBoxes(moofBytes, moof.offset + moof.headerSize, moof.offset + moof.size);
  const traf = moofKids.find((c) => c.type === 'traf');
  if (!traf) return null;
  const trafKids = parseBoxes(moofBytes, traf.offset + traf.headerSize, traf.offset + traf.size);
  const tfdt = trafKids.find((c) => c.type === 'tfdt');
  if (!tfdt) return null;

  const view = new DataView(moofBytes.buffer, moofBytes.byteOffset, moofBytes.byteLength);
  const version = moofBytes[tfdt.offset + tfdt.headerSize];
  const valOffset = tfdt.offset + tfdt.headerSize + 4;
  if (version === 1 && valOffset + 8 <= moofBytes.length) {
    const hi = view.getUint32(valOffset, false);
    const lo = view.getUint32(valOffset + 4, false);
    return hi * 0x100000000 + lo;
  }
  if (valOffset + 4 <= moofBytes.length) {
    return view.getUint32(valOffset, false);
  }
  return null;
}

function readMoofDurationTicks(moofBytes, trexDefaultDur = 0) {
  const [moof] = parseBoxes(moofBytes);
  if (!moof) return 0;
  const view = new DataView(moofBytes.buffer, moofBytes.byteOffset, moofBytes.byteLength);
  const moofKids = parseBoxes(moofBytes, moof.offset + moof.headerSize, moof.offset + moof.size);
  const traf = moofKids.find((c) => c.type === 'traf');
  if (!traf) return 0;
  const trafKids = parseBoxes(moofBytes, traf.offset + traf.headerSize, traf.offset + traf.size);

  let defaultSampleDur = trexDefaultDur;
  const tfhd = trafKids.find((c) => c.type === 'tfhd');
  if (tfhd) {
    const base = tfhd.offset + tfhd.headerSize;
    if (base + 8 <= moofBytes.length) {
      const flags = view.getUint32(base, false) & 0x00ffffff;
      let pos = base + 8;
      if (flags & 0x000001) pos += 8;
      if (flags & 0x000002) pos += 4;
      if ((flags & 0x000008) && pos + 4 <= tfhd.offset + tfhd.size) {
        defaultSampleDur = view.getUint32(pos, false);
      }
    }
  }

  let total = 0;
  for (const tk of trafKids) {
    if (tk.type !== 'trun') continue;
    const base = tk.offset + tk.headerSize;
    if (base + 8 > tk.offset + tk.size) continue;
    const flags = view.getUint32(base, false) & 0x00ffffff;
    const sampleCount = view.getUint32(base + 4, false);
    if ((flags & 0x000100) === 0) {
      total += sampleCount * defaultSampleDur;
      continue;
    }
    let pos = base + 8;
    if (flags & 0x000001) pos += 4;
    if (flags & 0x000004) pos += 4;
    const stride =
      4 +
      ((flags & 0x000200) ? 4 : 0) +
      ((flags & 0x000400) ? 4 : 0) +
      ((flags & 0x000800) ? 4 : 0);
    for (let i = 0; i < sampleCount && pos + 4 <= tk.offset + tk.size; i += 1) {
      total += view.getUint32(pos, false);
      pos += stride;
    }
  }
  return total;
}

function rewriteTfdt(tfdtBytes, offsetTicks) {
  if (!offsetTicks || offsetTicks <= 0) return tfdtBytes;
  const copy = tfdtBytes.slice();
  const [box] = parseBoxes(copy);
  if (!box) return copy;
  const base = box.offset + box.headerSize;
  const version = copy[base];
  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  if (version === 1 && base + 12 <= copy.length) {
    const val = view.getUint32(base + 4, false) * 0x100000000 + view.getUint32(base + 8, false);
    const next = Math.max(0, Math.round(val - offsetTicks));
    view.setUint32(base + 4, Math.floor(next / 0x100000000), false);
    view.setUint32(base + 8, next >>> 0, false);
  } else if (base + 8 <= copy.length) {
    const val = view.getUint32(base + 4, false);
    view.setUint32(base + 4, Math.max(0, Math.round(val - offsetTicks)) >>> 0, false);
  }
  return copy;
}

function rewriteTfhd(tfhdBytes, newTrackId) {
  const copy = tfhdBytes.slice();
  const [box] = parseBoxes(copy);
  if (!box) return { bytes: copy, strippedDelta: 0 };

  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  const base = box.offset + box.headerSize;
  if (base + 8 > copy.length) return { bytes: copy, strippedDelta: 0 };

  const versionAndFlags = view.getUint32(base, false);
  const version = (versionAndFlags >>> 24) & 0xff;
  let flags = versionAndFlags & 0x00ffffff;

  if (newTrackId !== null) {
    view.setUint32(base + 4, newTrackId, false);
  }

  // Strip stale absolute base_data_offset (0x000001) and switch to default-base-is-moof (0x020000)
  if ((flags & 0x000001) !== 0 && base + 16 <= copy.length) {
    flags = (flags & ~0x000001) | 0x020000;
    const head = copy.slice(base, base + 8);
    new DataView(head.buffer, head.byteOffset, head.byteLength).setUint32(0, ((version << 24) | flags) >>> 0, false);
    const tail = copy.slice(base + 16);
    return { bytes: wrapBox('tfhd', [head, tail]), strippedDelta: 8 };
  }

  // Players like VLC require default-base-is-moof (0x020000) when trun data_offset is moof-relative
  if ((flags & 0x020000) === 0) {
    flags |= 0x020000;
    view.setUint32(base, ((version << 24) | flags) >>> 0, false);
  }

  return { bytes: copy, strippedDelta: 0 };
}

function adjustTrunDataOffset(trunBytes, delta, origMoofSize, newMoofSize) {
  if (delta === 0) return trunBytes;
  const copy = trunBytes.slice();
  const [box] = parseBoxes(copy);
  if (!box) return copy;
  const base = box.offset + box.headerSize;
  if (base + 12 > copy.length) return copy;
  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  const flags = view.getUint32(base, false) & 0x00ffffff;
  if ((flags & 0x000001) === 0) return copy;

  const origOffset = view.getInt32(base + 8, false);
  const nextOffset = origOffset >= origMoofSize ? origOffset - delta : newMoofSize + 8 + origOffset;
  view.setInt32(base + 8, nextOffset, false);
  return copy;
}

function rewriteMoof(moofBytes, newTrackId, seqNum, tfdtOffsetTicks = 0) {
  const [moof] = parseBoxes(moofBytes);
  if (!moof) return moofBytes.slice();
  const moofKids = parseBoxes(moofBytes, moof.offset + moof.headerSize, moof.offset + moof.size);

  // First pass: rewrite mfhd/tfhd and calculate total bytes stripped from moof
  let totalDelta = 0;
  const processedKids = moofKids.map((kid) => {
    if (kid.type === 'mfhd') {
      const copy = sliceBox(moofBytes, kid);
      const seqOffset = kid.headerSize + 4;
      if (seqOffset + 4 <= copy.length) {
        new DataView(copy.buffer, copy.byteOffset, copy.byteLength).setUint32(seqOffset, seqNum, false);
      }
      return { type: 'mfhd', bytes: copy };
    }
    if (kid.type === 'traf') {
      const trafKids = parseBoxes(moofBytes, kid.offset + kid.headerSize, kid.offset + kid.size);
      const parts = trafKids.map((tk) => {
        const raw = sliceBox(moofBytes, tk);
        if (tk.type === 'tfhd') {
          const res = rewriteTfhd(raw, newTrackId);
          totalDelta += res.strippedDelta;
          return { type: 'tfhd', bytes: res.bytes };
        }
        if (tk.type === 'tfdt') {
          return { type: 'tfdt', bytes: rewriteTfdt(raw, tfdtOffsetTicks) };
        }
        return { type: tk.type, bytes: raw };
      });
      return { type: 'traf', parts };
    }
    return { type: kid.type, bytes: sliceBox(moofBytes, kid) };
  });

  if (totalDelta === 0) {
    const outKids = processedKids.map((item) =>
      item.type === 'traf' ? wrapBox('traf', item.parts.map((p) => p.bytes)) : item.bytes
    );
    return wrapBox('moof', outKids);
  }

  const origMoofSize = moof.size;
  const newMoofSize = origMoofSize - totalDelta;
  const rebuiltKids = processedKids.map((item) => {
    if (item.type !== 'traf') return item.bytes;
    const adjustedParts = item.parts.map((p) =>
      p.type === 'trun' ? adjustTrunDataOffset(p.bytes, totalDelta, origMoofSize, newMoofSize) : p.bytes
    );
    return wrapBox('traf', adjustedParts);
  });

  return wrapBox('moof', rebuiltKids);
}

function extractStreamParts(buffers) {
  let ftyp = null;
  let moov = null;
  const fragments = [];

  for (const raw of buffers) {
    if (!raw || raw.byteLength === 0) continue;
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    const boxes = parseBoxes(bytes);
    for (let i = 0; i < boxes.length; i += 1) {
      const box = boxes[i];
      if (box.type === 'ftyp' && !ftyp) {
        ftyp = viewBox(bytes, box);
      } else if (box.type === 'moov' && !moov) {
        moov = sliceBox(bytes, box);
      } else if (box.type === 'moof') {
        // Collect all trailing boxes belonging to this fragment up to the next moof/moov/ftyp/styp/sidx boundary
        const payloadBoxes = [];
        let sawMdat = false;
        let j = i + 1;
        while (j < boxes.length) {
          const next = boxes[j];
          if (next.type === 'moof' || next.type === 'moov' || next.type === 'ftyp' || next.type === 'styp') {
            break;
          }
          if (next.type === 'sidx' && sawMdat) {
            break;
          }
          if (next.type === 'mdat') {
            sawMdat = true;
          }
          const isEofMdat =
            next.type === 'mdat' &&
            next.size >= 8 &&
            new DataView(bytes.buffer, bytes.byteOffset + next.offset, 4).getUint32(0, false) === 0 &&
            next.size <= 0xffffffff;
          if (isEofMdat) {
            const rawBox = sliceBox(bytes, next);
            new DataView(rawBox.buffer, rawBox.byteOffset, 4).setUint32(0, rawBox.length, false);
            payloadBoxes.push(rawBox);
          } else {
            payloadBoxes.push(viewBox(bytes, next));
          }
          j += 1;
        }
        if (sawMdat) {
          fragments.push({
            moof: sliceBox(bytes, box),
            payloadBoxes,
          });
          i = j - 1;
        }
      }
    }
  }

  return { ftyp, moov, fragments };
}

function extractMoovElements(moovBytes) {
  const [moov] = parseBoxes(moovBytes);
  if (!moov) return { mvhd: null, traks: [], trexes: [], others: [] };
  const kids = parseBoxes(moovBytes, moov.offset + moov.headerSize, moov.offset + moov.size);

  let mvhd = null;
  const traks = [];
  const trexes = [];
  const others = [];

  for (const kid of kids) {
    if (kid.type === 'mvhd') {
      mvhd = sliceBox(moovBytes, kid);
    } else if (kid.type === 'trak') {
      traks.push(sliceBox(moovBytes, kid));
    } else if (kid.type === 'mvex') {
      const mvexKids = parseBoxes(moovBytes, kid.offset + kid.headerSize, kid.offset + kid.size);
      for (const mk of mvexKids) {
        if (mk.type === 'trex') {
          trexes.push(sliceBox(moovBytes, mk));
        }
      }
    } else {
      others.push(sliceBox(moovBytes, kid));
    }
  }

  return { mvhd, traks, trexes, others };
}

function computeTrackDurationTicks(fragments, offsetTicks, defaultTrexDur) {
  let maxEnd = 0;
  let running = 0;
  for (const frag of fragments) {
    const rawTicks = readMoofDecodeTicks(frag.moof);
    const dur = readMoofDurationTicks(frag.moof, defaultTrexDur);
    const start = rawTicks !== null ? Math.max(0, rawTicks - offsetTicks) : running;
    maxEnd = Math.max(maxEnd, start + dur);
    running = start + dur;
  }
  return maxEnd;
}

export function muxFmp4Chunks(videoBuffers = [], audioBuffers = []) {
  const video = extractStreamParts(videoBuffers);
  if (!video.moov) {
    return videoBuffers.map((b) => (b instanceof Uint8Array ? b : new Uint8Array(b)));
  }

  const audio = audioBuffers.length > 0 ? extractStreamParts(audioBuffers) : { ftyp: null, moov: null, fragments: [] };
  const hasAudio = Boolean(audio.moov && audio.fragments.length > 0);

  if (!hasAudio) {
    const vMoov = extractMoovElements(video.moov);
    const isSingleTrack = vMoov.traks.length === 1;
    const movieScale = readMvhdTimescale(vMoov.mvhd);
    const trackScale = isSingleTrack ? readTrackTimescale(vMoov.traks[0]) : 1000;
    const trexDur = isSingleTrack ? readTrexDefaultDuration(vMoov.trexes[0]) : 0;
    const maxTrackId = vMoov.traks.reduce((max, t) => Math.max(max, readTrakId(t)), 1);

    let offsetTicks = 0;
    let trackDurTicks = 0;
    let movieDurTicks = 0;
    if (isSingleTrack) {
      let minTicks = Infinity;
      for (const frag of video.fragments) {
        const t = readMoofDecodeTicks(frag.moof);
        if (t !== null && t < minTicks) minTicks = t;
      }
      offsetTicks = Number.isFinite(minTicks) && minTicks > 0 ? minTicks : 0;
      trackDurTicks = computeTrackDurationTicks(video.fragments, offsetTicks, trexDur);
      movieDurTicks = Math.round((trackDurTicks * movieScale) / trackScale);
    }

    const outMoovKids = [];
    if (vMoov.mvhd) outMoovKids.push(rewriteMvhd(vMoov.mvhd, maxTrackId + 1, movieDurTicks > 0 ? movieDurTicks : null));
    for (let i = 0; i < vMoov.traks.length; i += 1) {
      outMoovKids.push(isSingleTrack && i === 0 ? rewriteTrak(vMoov.traks[0], null, trackDurTicks, movieDurTicks) : vMoov.traks[i]);
    }
    if (vMoov.trexes.length > 0 || movieDurTicks > 0) {
      const mvexKids = movieDurTicks > 0 ? [makeMehd(movieDurTicks), ...vMoov.trexes] : vMoov.trexes;
      outMoovKids.push(wrapBox('mvex', mvexKids));
    }
    outMoovKids.push(...vMoov.others);

    const outChunks = [];
    if (video.ftyp) outChunks.push(video.ftyp);
    outChunks.push(wrapBox('moov', outMoovKids));
    let seq = 1;
    for (const frag of video.fragments) {
      // Preserve original track_IDs in single-track moov/moof verbatim (only normalize seq/tfhd/tfdt)
      outChunks.push(rewriteMoof(frag.moof, null, seq, offsetTicks));
      for (const boxBytes of frag.payloadBoxes) {
        outChunks.push(boxBytes);
      }
      seq += 1;
    }
    return outChunks;
  }

  const vMoov = extractMoovElements(video.moov);
  const aMoov = extractMoovElements(audio.moov);

  if (vMoov.traks.length === 0 || aMoov.traks.length === 0) {
    return videoBuffers.map((b) => (b instanceof Uint8Array ? b : new Uint8Array(b)));
  }

  const videoOrigId = readTrakId(vMoov.traks[0]);
  const audioOrigId = readTrakId(aMoov.traks[0]);

  const videoTrackId = 1;
  const audioTrackId = 2;

  const vMovieScale = readMvhdTimescale(vMoov.mvhd);
  const aMovieScale = readMvhdTimescale(aMoov.mvhd);

  const matchedVideoTrex = vMoov.trexes.find((t) => readTrexId(t) === videoOrigId) || vMoov.trexes[0];
  const matchedAudioTrex = aMoov.trexes.find((t) => readTrexId(t) === audioOrigId) || aMoov.trexes[0];

  const videoTrex = matchedVideoTrex ? rewriteTrexId(matchedVideoTrex, videoTrackId) : makeDefaultTrex(videoTrackId);
  const audioTrex = matchedAudioTrex ? rewriteTrexId(matchedAudioTrex, audioTrackId) : makeDefaultTrex(audioTrackId);

  const videoTimescale = readTrackTimescale(vMoov.traks[0]);
  const audioTimescale = readTrackTimescale(aMoov.traks[0]);

  const vTagged = video.fragments.map((frag, idx) => {
    const rawTicks = readMoofDecodeTicks(frag.moof);
    return {
      trackId: videoTrackId,
      time: rawTicks !== null ? rawTicks / videoTimescale : null,
      order: idx,
      frag,
    };
  });
  const aTagged = audio.fragments.map((frag, idx) => {
    const rawTicks = readMoofDecodeTicks(frag.moof);
    return {
      trackId: audioTrackId,
      time: rawTicks !== null ? rawTicks / audioTimescale : null,
      order: idx,
      frag,
    };
  });

  const taggedFragments = [...vTagged, ...aTagged];
  const allHaveTfdt = taggedFragments.every((entry) => entry.time !== null);

  let minStartSec = Infinity;
  for (const entry of taggedFragments) {
    if (entry.time !== null && entry.time < minStartSec) {
      minStartSec = entry.time;
    }
  }
  if (!Number.isFinite(minStartSec) || minStartSec < 0) {
    minStartSec = 0;
  }

  const videoOffsetTicks = Math.round(minStartSec * videoTimescale);
  const audioOffsetTicks = Math.round(minStartSec * audioTimescale);

  const videoDurTicks = computeTrackDurationTicks(video.fragments, videoOffsetTicks, readTrexDefaultDuration(videoTrex));
  const audioDurTicks = computeTrackDurationTicks(audio.fragments, audioOffsetTicks, readTrexDefaultDuration(audioTrex));
  const videoMovieDurTicks = Math.round((videoDurTicks * vMovieScale) / videoTimescale);
  const audioMovieDurTicks = Math.round((audioDurTicks * vMovieScale) / audioTimescale);
  const movieDurationTicks = Math.max(videoMovieDurTicks, audioMovieDurTicks);

  const videoTrak = rewriteTrak(vMoov.traks[0], videoTrackId, videoDurTicks, videoMovieDurTicks);
  const audioTrak = rewriteTrak(
    rescaleTrakElst(aMoov.traks[0], aMovieScale, vMovieScale),
    audioTrackId,
    audioDurTicks,
    audioMovieDurTicks
  );

  const mvhd = vMoov.mvhd ? rewriteMvhd(vMoov.mvhd, 3, movieDurationTicks) : null;
  const mvexKids = movieDurationTicks > 0 ? [makeMehd(movieDurationTicks), videoTrex, audioTrex] : [videoTrex, audioTrex];
  const combinedMvex = wrapBox('mvex', mvexKids);

  const moovChildren = [];
  if (mvhd) moovChildren.push(mvhd);
  moovChildren.push(videoTrak, audioTrak, combinedMvex, ...vMoov.others);
  const combinedMoov = wrapBox('moov', moovChildren);

  if (allHaveTfdt) {
    taggedFragments.sort((a, b) => {
      if (a.time !== b.time) return a.time - b.time;
      if (a.trackId !== b.trackId) return a.trackId - b.trackId;
      return a.order - b.order;
    });
  } else {
    taggedFragments.sort((a, b) => {
      if (a.order !== b.order) return a.order - b.order;
      return a.trackId - b.trackId;
    });
  }

  const outChunks = [];
  if (video.ftyp) {
    outChunks.push(video.ftyp);
  } else if (audio.ftyp) {
    outChunks.push(audio.ftyp);
  }
  outChunks.push(combinedMoov);

  let seq = 1;
  for (const entry of taggedFragments) {
    const offsetTicks = entry.trackId === videoTrackId ? videoOffsetTicks : audioOffsetTicks;
    outChunks.push(rewriteMoof(entry.frag.moof, entry.trackId, seq, offsetTicks));
    for (const boxBytes of entry.frag.payloadBoxes) {
      outChunks.push(boxBytes);
    }
    seq += 1;
  }

  return outChunks;
}

export function muxFmp4Tracks(videoBuffers = [], audioBuffers = []) {
  return concatBuffers(muxFmp4Chunks(videoBuffers, audioBuffers));
}
