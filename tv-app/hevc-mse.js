"use strict";

(() => {
  const TIMESCALE = 90000;
  const MAX_UNIT_QUEUE = 48;
  const MAX_APPEND_QUEUE = 24;
  const MAX_NAL_BYTES = 8 * 1024 * 1024;
  const CLOCK_PROBE_MIN_SAMPLES = 8;
  const CLOCK_PROBE_MIN_SPAN_MS = 500;
  const CLOCK_PROBE_MAX_SAMPLES = 24;
  const ARRIVAL_CLOCK_SKEW_RATIO = 1.6;
  const CLOCK_DRIFT_CHECK_MIN_SPAN_MS = 15000;
  const CLOCK_DRIFT_CORRECTION_RATIO = 1.12;
  const MAX_ARRIVAL_SAMPLE_DURATION = 10 * TIMESCALE;
  const STARTUP_BUFFER_SECONDS = 2;
  const LIVE_EDGE_TARGET_SECONDS = 1.25;
  const LIVE_EDGE_SEEK_COOLDOWN_MS = 5000;
  const LIVE_RATE_NORMAL_LAG_SECONDS = 1.5;
  const LIVE_RATE_FAST_LAG_SECONDS = 3;
  const LIVE_RATE_MODERATE = 1.04;
  const LIVE_RATE_FAST = 1.08;
  const MIN_SAMPLE_DURATION = 1500;
  const MAX_SAMPLE_DURATION = 18000;

  function concat(parts) {
    const arrays = parts.filter((part) => part && part.byteLength).map((part) =>
      part instanceof Uint8Array ? part : new Uint8Array(part));
    const size = arrays.reduce((total, part) => total + part.byteLength, 0);
    const output = new Uint8Array(size);
    let offset = 0;
    for (const part of arrays) {
      output.set(part, offset);
      offset += part.byteLength;
    }
    return output;
  }

  function ascii(value) {
    return Uint8Array.from(String(value), (character) => character.charCodeAt(0));
  }

  function u16(value) {
    return Uint8Array.of((value >>> 8) & 0xff, value & 0xff);
  }

  function u32(value) {
    return Uint8Array.of((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
  }

  function u64(value) {
    let number = BigInt(Math.max(0, Math.trunc(value)));
    const output = new Uint8Array(8);
    for (let index = 7; index >= 0; index -= 1) {
      output[index] = Number(number & 0xffn);
      number >>= 8n;
    }
    return output;
  }

  function box(type, ...payload) {
    const body = concat(payload);
    return concat([u32(body.byteLength + 8), ascii(type), body]);
  }

  function fullBox(type, version, flags, ...payload) {
    return box(type, Uint8Array.of(version & 0xff, (flags >>> 16) & 0xff, (flags >>> 8) & 0xff, flags & 0xff), ...payload);
  }

  function zeros(count) {
    return new Uint8Array(count);
  }

  function identityMatrix() {
    return concat([u32(0x00010000), u32(0), u32(0), u32(0), u32(0x00010000), u32(0), u32(0), u32(0), u32(0x40000000)]);
  }

  function removeEmulationBytes(bytes) {
    const output = [];
    let zeroCount = 0;
    for (const value of bytes) {
      if (zeroCount >= 2 && value === 3) {
        zeroCount = 0;
        continue;
      }
      output.push(value);
      zeroCount = value === 0 ? zeroCount + 1 : 0;
    }
    return Uint8Array.from(output);
  }

  class BitReader {
    constructor(bytes) {
      this.bytes = bytes;
      this.offset = 0;
    }

    read(count) {
      if (count < 0 || count > 32 || this.offset + count > this.bytes.length * 8) throw new Error("truncated_sps");
      let value = 0;
      for (let index = 0; index < count; index += 1) {
        const byte = this.bytes[this.offset >>> 3];
        value = (value * 2) + ((byte >>> (7 - (this.offset & 7))) & 1);
        this.offset += 1;
      }
      return value;
    }

    readBig(count) {
      let value = 0n;
      for (let index = 0; index < count; index += 1) value = (value << 1n) | BigInt(this.read(1));
      return value;
    }

    skip(count) {
      if (this.offset + count > this.bytes.length * 8) throw new Error("truncated_sps");
      this.offset += count;
    }

    ue() {
      let leadingZeros = 0;
      while (this.read(1) === 0) {
        leadingZeros += 1;
        if (leadingZeros > 31) throw new Error("invalid_sps_exp_golomb");
      }
      if (!leadingZeros) return 0;
      return (2 ** leadingZeros) - 1 + this.read(leadingZeros);
    }
  }

  function parseSps(nal) {
    if (!(nal instanceof Uint8Array) || nal.byteLength < 8 || ((nal[0] >>> 1) & 0x3f) !== 33) {
      throw new Error("invalid_sps_nal");
    }
    const reader = new BitReader(removeEmulationBytes(nal.subarray(2)));
    reader.read(4); // sps_video_parameter_set_id
    const maxSubLayersMinus1 = reader.read(3);
    const temporalIdNested = reader.read(1);
    const profileSpace = reader.read(2);
    const tierFlag = reader.read(1);
    const profileIdc = reader.read(5);
    const compatibility = Number(reader.readBig(32));
    const constraints = Array.from({ length: 6 }, () => reader.read(8));
    const levelIdc = reader.read(8);

    const subLayerProfilePresent = [];
    const subLayerLevelPresent = [];
    for (let index = 0; index < maxSubLayersMinus1; index += 1) {
      subLayerProfilePresent.push(reader.read(1));
      subLayerLevelPresent.push(reader.read(1));
    }
    if (maxSubLayersMinus1 > 0) reader.skip((8 - maxSubLayersMinus1) * 2);
    for (let index = 0; index < maxSubLayersMinus1; index += 1) {
      if (subLayerProfilePresent[index]) reader.skip(88);
      if (subLayerLevelPresent[index]) reader.skip(8);
    }

    reader.ue(); // sps_seq_parameter_set_id
    let chromaFormat = reader.ue();
    if (chromaFormat > 3) throw new Error("invalid_sps_chroma_format");
    if (chromaFormat === 3) reader.read(1); // separate_colour_plane_flag
    let width = reader.ue();
    let height = reader.ue();
    if (reader.read(1)) {
      const subWidth = chromaFormat === 1 || chromaFormat === 2 ? 2 : 1;
      const subHeight = chromaFormat === 1 ? 2 : 1;
      const left = reader.ue();
      const right = reader.ue();
      const top = reader.ue();
      const bottom = reader.ue();
      width -= subWidth * (left + right);
      height -= subHeight * (top + bottom);
    }
    const bitDepthLumaMinus8 = reader.ue();
    const bitDepthChromaMinus8 = reader.ue();
    if (width < 1 || height < 1 || width > 16384 || height > 16384 || bitDepthLumaMinus8 > 7 || bitDepthChromaMinus8 > 7) {
      throw new Error("invalid_sps_dimensions");
    }

    const compatibilityHex = compatibility.toString(16).replace(/0+$/i, "") || "0";
    const constraintHex = constraints.map((value) => value.toString(16).padStart(2, "0")).join("").replace(/(?:00)+$/i, "") || "0";
    const profilePrefix = profileSpace ? String.fromCharCode(64 + profileSpace) : "";
    const codec = `hev1.${profilePrefix}${profileIdc}.${compatibilityHex}.${tierFlag ? "H" : "L"}${levelIdc}.${constraintHex}`;
    return {
      profileSpace, tierFlag, profileIdc, compatibility, constraints, levelIdc,
      maxSubLayersMinus1, temporalIdNested, chromaFormat, bitDepthLumaMinus8,
      bitDepthChromaMinus8, width, height, codec,
    };
  }

  function makeHvcC(info, parameterSets) {
    const header = concat([
      Uint8Array.of(1, (info.profileSpace << 6) | (info.tierFlag << 5) | info.profileIdc),
      u32(info.compatibility),
      Uint8Array.from(info.constraints),
      Uint8Array.of(info.levelIdc),
      Uint8Array.of(0xf0, 0), // min_spatial_segmentation_idc
      Uint8Array.of(0xfc), // parallelismType
      Uint8Array.of(0xfc | info.chromaFormat),
      Uint8Array.of(0xf8 | info.bitDepthLumaMinus8),
      Uint8Array.of(0xf8 | info.bitDepthChromaMinus8),
      u16(0), // avgFrameRate
      Uint8Array.of(((info.maxSubLayersMinus1 + 1) << 3) | (info.temporalIdNested << 2) | 3),
      Uint8Array.of(3), // VPS, SPS, PPS arrays
    ]);
    const arrays = [32, 33, 34].map((type) => {
      const nal = parameterSets[type];
      return concat([Uint8Array.of(0x80 | type), u16(1), u16(nal.byteLength), nal]);
    });
    return box("hvcC", header, ...arrays);
  }

  function makeInitSegment(info, parameterSets) {
    const ftyp = box("ftyp", ascii("iso6"), u32(1), ascii("iso6mp41dashcmfc"));
    const mvhd = fullBox("mvhd", 0, 0,
      u32(0), u32(0), u32(TIMESCALE), u32(0), u32(0x00010000), u16(0x0100), u16(0),
      zeros(8), identityMatrix(), zeros(24), u32(2));
    const tkhd = fullBox("tkhd", 0, 7,
      u32(0), u32(0), u32(1), u32(0), u32(0), zeros(8),
      u16(0), u16(0), u16(0), u16(0), identityMatrix(), u32(info.width * 65536), u32(info.height * 65536));
    const mdhd = fullBox("mdhd", 0, 0, u32(0), u32(0), u32(TIMESCALE), u32(0), u16(0x55c4), u16(0));
    const hdlr = fullBox("hdlr", 0, 0, u32(0), ascii("vide"), zeros(12), ascii("Video\0"));
    const vmhd = fullBox("vmhd", 0, 1, u16(0), u16(0), u16(0), u16(0));
    const url = fullBox("url ", 0, 1);
    const dref = fullBox("dref", 0, 0, u32(1), url);
    const dinf = box("dinf", dref);
    const sampleEntry = box("hev1",
      zeros(6), u16(1), u16(0), u16(0), zeros(12),
      u16(info.width), u16(info.height), u32(0x00480000), u32(0x00480000), u32(0), u16(1),
      zeros(32), u16(0x0018), u16(0xffff), makeHvcC(info, parameterSets));
    const stsd = fullBox("stsd", 0, 0, u32(1), sampleEntry);
    const stbl = box("stbl", stsd,
      fullBox("stts", 0, 0, u32(0)),
      fullBox("stsc", 0, 0, u32(0)),
      fullBox("stsz", 0, 0, u32(0), u32(0)),
      fullBox("stco", 0, 0, u32(0)));
    const minf = box("minf", vmhd, dinf, stbl);
    const mdia = box("mdia", mdhd, hdlr, minf);
    const trak = box("trak", tkhd, mdia);
    const trex = fullBox("trex", 0, 0, u32(1), u32(1), u32(0), u32(0), u32(0));
    const moov = box("moov", mvhd, trak, box("mvex", trex));
    return { bytes: concat([ftyp, moov]), codec: info.codec };
  }

  function makeFragment(samples, sequence, decodeTime) {
    const mediaData = concat(samples.map((sample) => sample.data));
    const makeTrun = (offset) => fullBox("trun", 0, 0x000701,
      u32(samples.length), u32(offset), ...samples.flatMap((sample) => [
        u32(sample.duration), u32(sample.data.byteLength), u32(sample.keyframe ? 0x02000000 : 0x01010000),
      ]));
    const makeMoof = (offset) => box("moof",
      fullBox("mfhd", 0, 0, u32(sequence)),
      box("traf",
        fullBox("tfhd", 0, 0x020000, u32(1)),
        fullBox("tfdt", 1, 0, u64(decodeTime)),
        makeTrun(offset)));
    const first = makeMoof(0);
    const moof = makeMoof(first.byteLength + 8);
    return concat([moof, box("mdat", mediaData)]);
  }

  class HevcMseRenderer {
    constructor(video, onEvent = () => {}) {
      if (!window.MediaSource || !window.URL?.createObjectURL) throw new Error("mse_unavailable");
      this.video = video;
      this.onEvent = onEvent;
      this.mediaSource = new MediaSource();
      this.objectUrl = URL.createObjectURL(this.mediaSource);
      this.sourceBuffer = null;
      this.parameterSets = Object.create(null);
      this.spsInfo = null;
      this.accessUnit = null;
      this.fu = null;
      this.lastSequence = null;
      this.lastCompletedTimestamp = null;
      this.pendingSample = null;
      this.firstTimestamp = null;
      this.firstSampleWallTime = null;
      this.lastSampleWallTime = null;
      this.timingMode = "probing";
      this.timingRatio = 0;
      this.timingProbeSamples = [];
      this.clockAnchorWallTime = null;
      this.clockAnchorRtpTimestamp = null;
      this.forceLiveEdgeRecovery = false;
      this.lastLiveEdgeSeekAt = 0;
      this.lastReportedPlaybackRate = null;
      this.playbackRequested = false;
      this.playbackStarting = false;
      this.playbackStarted = false;
      this.lastRawSampleTimestamp = null;
      this.lastTimelineTimestamp = null;
      this.lastTimelineWallTime = null;
      this.sequence = 1;
      this.accessUnits = 0;
      this.keyframes = 0;
      this.nalCount = 0;
      this.started = false;
      this.initialized = false;
      this.initAppending = false;
      this.stopped = false;
      this.unitQueue = [];
      this.sampleQueue = [];
      this.rtpTimestampFirst = null;
      this.rtpTimestampLast = null;
      this.rtpTimestampDeltaCount = 0;
      this.rtpTimestampDeltaLast = 0;
      this.rtpTimestampDeltaMin = null;
      this.rtpTimestampDeltaMax = 0;
      this.rtpTimestampZeroDeltaCount = 0;
      this.fragmentsSubmitted = 0;
      this.samplesSubmitted = 0;
      this.lastFragmentDecodeTime = 0;
      this.lastFragmentSampleCount = 0;
      this.sourceBufferErrorCount = 0;
      this.videoTimeUpdateCount = 0;
      this.lastVideoTimeUpdate = 0;
      this.lastVideoTimeUpdateAt = 0;
      this.firstMediaAppendAt = 0;
      this.flushTimer = 0;
      this.sourceOpenHandler = () => this.maybeInitialize();
      this.mediaSource.addEventListener("sourceopen", this.sourceOpenHandler);
      this.video.addEventListener("loadedmetadata", () => {
        this.emit(`H.265 video dimensions reported by the TV: ${Number(this.video.videoWidth) || 0}×${Number(this.video.videoHeight) || 0}.`, "info");
      });
      this.video.addEventListener("timeupdate", () => {
        this.videoTimeUpdateCount += 1;
        this.lastVideoTimeUpdate = Number(this.video.currentTime) || 0;
        this.lastVideoTimeUpdateAt = Date.now();
      });
      this.video.addEventListener("waiting", () => this.recoverTimelineGap());
      this.video.pause();
      this.video.srcObject = null;
      this.video.src = this.objectUrl;
      this.video.load();
      this.emit("H.265 MediaSource player is ready; waiting for camera parameter sets.", "info");
    }

    emit(message, level = "info") {
      try { this.onEvent(message, level); } catch { /* Diagnostics cannot interrupt media parsing. */ }
    }

    requestPlayback() {
      if (this.playbackRequested) return;
      this.playbackRequested = true;
      this.emit(`Waiting for ${STARTUP_BUFFER_SECONDS.toFixed(1)}s of H.265 buffer before starting playback.`, "info");
      this.maybeStartPlayback();
    }

    maybeStartPlayback() {
      if (!this.playbackRequested || this.playbackStarting || this.playbackStarted || this.stopped) return;
      const ranges = this.sourceBuffer?.buffered;
      if (!ranges?.length) return;
      const start = ranges.start(0);
      const end = ranges.end(0);
      if (end - start < STARTUP_BUFFER_SECONDS) return;
      const currentTime = Number(this.video.currentTime) || 0;
      if (currentTime < start || currentTime >= end) this.video.currentTime = start;
      this.playbackStarting = true;
      try {
        const result = this.video.play();
        if (result?.then) {
          result.then(() => {
            this.playbackStarting = false;
            this.playbackStarted = true;
            this.emit(`H.265 playback started with ${(end - start).toFixed(1)}s buffered.`, "info");
          }).catch((error) => {
            this.playbackStarting = false;
            this.emit(`TV could not start buffered H.265 playback (${error.name || "playback_error"}).`, "error");
          });
        } else {
          this.playbackStarting = false;
          this.playbackStarted = true;
          this.emit(`H.265 playback started with ${(end - start).toFixed(1)}s buffered.`, "info");
        }
      } catch (error) {
        this.playbackStarting = false;
        this.emit(`TV could not start buffered H.265 playback (${error.name || "playback_error"}).`, "error");
      }
    }

    pushRtp(view, payloadStart, payloadEnd, sequence, timestamp, marker) {
      if (this.stopped || payloadEnd - payloadStart < 3) return;
      if (this.lastSequence !== null && sequence !== ((this.lastSequence + 1) & 0xffff)) {
        this.fu = null;
        this.accessUnit = null;
        this.emit("H.265 RTP sequence gap; dropped the incomplete access unit.", "warn");
      }
      this.lastSequence = sequence;
      if (this.accessUnit && this.accessUnit.timestamp !== timestamp) this.finishAccessUnit();
      if (!this.accessUnit) this.accessUnit = { timestamp, nals: [], keyframe: false };
      const packetType = (view.getUint8(payloadStart) >>> 1) & 0x3f;
      if (packetType === 48) {
        this.readAggregationPacket(view, payloadStart, payloadEnd, timestamp);
      } else if (packetType === 49) {
        this.readFragmentationPacket(view, payloadStart, payloadEnd, timestamp);
      } else if (packetType < 48) {
        this.addNal(timestamp, this.copyRange(view, payloadStart, payloadEnd));
      }
      if (marker) {
        if (this.fu) {
          this.fu = null;
          this.accessUnit = null;
          this.emit("H.265 marker arrived before the fragmented NAL completed.", "warn");
        } else {
          this.finishAccessUnit();
        }
      }
    }

    copyRange(view, start, end) {
      const result = new Uint8Array(end - start);
      for (let index = 0; index < result.byteLength; index += 1) result[index] = view.getUint8(start + index);
      return result;
    }

    readAggregationPacket(view, start, end, timestamp) {
      let offset = start + 2;
      while (offset + 2 <= end) {
        const length = view.getUint16(offset, false);
        offset += 2;
        if (!length || offset + length > end) {
          this.emit("Malformed H.265 aggregation packet was ignored.", "warn");
          return;
        }
        this.addNal(timestamp, this.copyRange(view, offset, offset + length));
        offset += length;
      }
    }

    readFragmentationPacket(view, start, end, timestamp) {
      if (end - start < 4) return;
      const fragmentHeader = view.getUint8(start + 2);
      const originalType = fragmentHeader & 0x3f;
      const isStart = (fragmentHeader & 0x80) !== 0;
      const isEnd = (fragmentHeader & 0x40) !== 0;
      if (isStart) {
        const nalHeader = Uint8Array.of((view.getUint8(start) & 0x81) | (originalType << 1), view.getUint8(start + 1));
        this.fu = { timestamp, originalType, length: 2, parts: [nalHeader, this.copyRange(view, start + 3, end)] };
        this.fu.length += end - start - 3;
      } else if (this.fu && this.fu.timestamp === timestamp && this.fu.originalType === originalType) {
        const part = this.copyRange(view, start + 3, end);
        this.fu.parts.push(part);
        this.fu.length += part.byteLength;
      } else {
        this.fu = null;
        this.accessUnit = null;
        this.emit("H.265 fragment arrived without its start packet.", "warn");
        return;
      }
      if (this.fu?.length > MAX_NAL_BYTES) {
        this.fu = null;
        this.accessUnit = null;
        this.emit("Oversize H.265 NAL was dropped.", "warn");
        return;
      }
      if (isEnd && this.fu) {
        const nal = concat(this.fu.parts);
        this.fu = null;
        this.addNal(timestamp, nal);
      }
    }

    addNal(timestamp, nal) {
      if (!nal || nal.byteLength < 2 || nal.byteLength > MAX_NAL_BYTES) return;
      if (!this.accessUnit) this.accessUnit = { timestamp, nals: [], keyframe: false };
      if (this.accessUnit.timestamp !== timestamp) {
        this.finishAccessUnit();
        this.accessUnit = { timestamp, nals: [], keyframe: false };
      }
      const type = (nal[0] >>> 1) & 0x3f;
      this.nalCount += 1;
      if (type === 32 || type === 33 || type === 34) {
        this.parameterSets[type] = nal;
        if (type === 33) {
          try {
            this.spsInfo = parseSps(nal);
            this.emit(`H.265 SPS parsed (${this.spsInfo.width}×${this.spsInfo.height}, ${this.spsInfo.codec}).`, "info");
          } catch (error) {
            this.spsInfo = null;
            this.emit(`H.265 SPS parsing failed (${error.message || "invalid_sps"}).`, "error");
          }
        }
        this.maybeInitialize();
      }
      this.accessUnit.nals.push(nal);
      if (type >= 16 && type <= 21) this.accessUnit.keyframe = true;
    }

    finishAccessUnit() {
      const unit = this.accessUnit;
      this.accessUnit = null;
      if (!unit?.nals.length) return;
      unit.arrivalTime = globalThis.performance?.now?.() ?? Date.now();
      this.recordTimestamp(unit.timestamp);
      this.accessUnits += 1;
      if (unit.keyframe) this.keyframes += 1;
      if (!this.started && !unit.keyframe) return;
      if (unit.keyframe) this.started = true;
      if (!this.initialized) {
        this.unitQueue.push(unit);
        if (this.unitQueue.length > MAX_UNIT_QUEUE) this.unitQueue.shift();
        this.maybeInitialize();
        return;
      }
      this.queueSample(unit);
    }

    recordTimestamp(timestamp) {
      const value = timestamp >>> 0;
      if (this.rtpTimestampFirst === null) this.rtpTimestampFirst = value;
      if (this.rtpTimestampLast !== null) {
        const delta = (value - this.rtpTimestampLast) >>> 0;
        this.rtpTimestampDeltaLast = delta;
        this.rtpTimestampDeltaCount += 1;
        if (delta === 0) this.rtpTimestampZeroDeltaCount += 1;
        if (delta <= 180000) {
          this.rtpTimestampDeltaMin = this.rtpTimestampDeltaMin === null
            ? delta
            : Math.min(this.rtpTimestampDeltaMin, delta);
          this.rtpTimestampDeltaMax = Math.max(this.rtpTimestampDeltaMax, delta);
        }
      }
      this.rtpTimestampLast = value;
    }

    maybeInitialize() {
      if (this.stopped || this.initialized || !this.spsInfo || !this.parameterSets[32] ||
          !this.parameterSets[34] || this.mediaSource.readyState !== "open") return;
      try {
        const init = makeInitSegment(this.spsInfo, this.parameterSets);
        const mimeChoices = [
          `video/mp4; codecs="${init.codec}"`,
          'video/mp4; codecs="hev1"',
          'video/mp4; codecs="hev1.1.6.L93.B0"',
        ];
        const mime = mimeChoices.find((candidate) => MediaSource.isTypeSupported(candidate));
        if (!mime) throw new Error("tv_mse_codec_unsupported");
        this.sourceBuffer = this.mediaSource.addSourceBuffer(mime);
        this.sourceBuffer.mode = "segments";
        this.sourceBuffer.addEventListener("updateend", () => {
          if (this.initAppending) {
            this.initAppending = false;
            this.initialized = true;
            this.emit("H.265 fragmented MP4 decoder initialized.", "info");
            const waiting = this.unitQueue.splice(0);
            for (const unit of waiting) this.queueSample(unit);
          }
          this.pump();
          this.recoverTimelineGap();
          this.maybeStartPlayback();
        });
        this.sourceBuffer.addEventListener("error", () => {
          this.sourceBufferErrorCount += 1;
          this.emit("H.265 SourceBuffer reported a decode error.", "error");
        });
        this.initAppending = true;
        this.sourceBuffer.appendBuffer(init.bytes);
      } catch (error) {
        this.emit(`H.265 MediaSource setup failed (${error.message || error.name || "mse_error"}).`, "error");
      }
    }

    queueSample(unit) {
      if (!unit?.nals.length || !unit.keyframe && !this.started) return;
      const chunks = [];
      for (const nal of unit.nals) chunks.push(u32(nal.byteLength), nal);
      const sample = {
        rawTimestamp: unit.timestamp >>> 0,
        wallTime: Number.isFinite(unit.arrivalTime) ? unit.arrivalTime : (globalThis.performance?.now?.() ?? Date.now()),
        data: concat(chunks),
        duration: 0,
        keyframe: unit.keyframe,
      };
      if (this.timingMode === "probing") {
        this.timingProbeSamples.push(sample);
        const first = this.timingProbeSamples[0];
        const arrivalSpanMs = first ? sample.wallTime - first.wallTime : 0;
        const enoughSamples = this.timingProbeSamples.length >= CLOCK_PROBE_MIN_SAMPLES;
        const enoughSpan = arrivalSpanMs >= CLOCK_PROBE_MIN_SPAN_MS;
        const probeFull = this.timingProbeSamples.length >= CLOCK_PROBE_MAX_SAMPLES;
        if (enoughSamples && (enoughSpan || probeFull)) this.selectTimingMode();
        return;
      }
      this.correctSustainedClockDrift(sample);
      this.queueTimedSample(sample);
    }

    correctSustainedClockDrift(sample) {
      if (this.timingMode !== "rtp" || this.clockAnchorWallTime === null || this.clockAnchorRtpTimestamp === null) return;
      const arrivalSpan = sample.wallTime - this.clockAnchorWallTime;
      if (arrivalSpan < CLOCK_DRIFT_CHECK_MIN_SPAN_MS) return;
      const rtpSpan = ((sample.rawTimestamp - this.clockAnchorRtpTimestamp) >>> 0) / TIMESCALE;
      if (rtpSpan <= 0) return;
      const ratio = arrivalSpan / (rtpSpan * 1000);
      if (ratio <= CLOCK_DRIFT_CORRECTION_RATIO) return;

      this.timingMode = "arrival";
      this.timingRatio = Math.round(ratio * 100) / 100;
      const driftTicks = Math.round(Math.max(0, arrivalSpan - (rtpSpan * 1000)) * (TIMESCALE / 1000));
      if (this.lastTimelineTimestamp !== null) this.lastTimelineTimestamp += driftTicks;
      this.forceLiveEdgeRecovery = false;
      this.emit(
        `H.265 source clock drifted (${ratio.toFixed(2)}× wall/RTP over ${(arrivalSpan / 1000).toFixed(1)}s); switched to arrival timing and compensated ${(driftTicks / TIMESCALE).toFixed(1)}s of accumulated delay.`,
        "warn",
      );
    }

    selectTimingMode() {
      if (this.timingMode !== "probing" || !this.timingProbeSamples.length) return;
      const samples = this.timingProbeSamples.splice(0);
      const first = samples[0];
      const last = samples[samples.length - 1];
      const arrivalSpan = Math.max(0, last.wallTime - first.wallTime) / 1000;
      const rtpSpan = ((last.rawTimestamp - first.rawTimestamp) >>> 0) / TIMESCALE;
      this.timingRatio = rtpSpan > 0 ? Math.round((arrivalSpan / rtpSpan) * 100) / 100 : 0;
      this.timingMode = arrivalSpan >= 0.5 && rtpSpan > 0 && this.timingRatio >= ARRIVAL_CLOCK_SKEW_RATIO
        ? "arrival"
        : "rtp";
      this.clockAnchorWallTime = first.wallTime;
      this.clockAnchorRtpTimestamp = first.rawTimestamp;
      this.emit(
        `H.265 timeline clock selected: ${this.timingMode} (arrival ${arrivalSpan.toFixed(2)}s, RTP ${rtpSpan.toFixed(2)}s, ratio ${this.timingRatio.toFixed(2)}).`,
        "info",
      );
      for (const sample of samples) this.queueTimedSample(sample);
    }

    queueTimedSample(sample) {
      if (this.timingMode === "arrival") {
        const arrivalDelta = this.lastTimelineWallTime === null
          ? 0
          : Math.round(Math.max(0, sample.wallTime - this.lastTimelineWallTime) * (TIMESCALE / 1000));
        const duration = this.lastTimelineTimestamp === null
          ? 0
          : Math.max(MIN_SAMPLE_DURATION, arrivalDelta);
        sample.timestamp = this.lastTimelineTimestamp === null ? 0 : this.lastTimelineTimestamp + duration;
      } else if (this.lastRawSampleTimestamp === null) {
        sample.timestamp = 0;
      } else {
        const rawDelta = (sample.rawTimestamp - this.lastRawSampleTimestamp) >>> 0;
        const arrivalDelta = Math.round(Math.max(0, sample.wallTime - (this.lastTimelineWallTime ?? sample.wallTime)) * (TIMESCALE / 1000));
        const duration = rawDelta > 0
          ? Math.min(MAX_SAMPLE_DURATION, rawDelta)
          : Math.min(MAX_SAMPLE_DURATION, Math.max(MIN_SAMPLE_DURATION, arrivalDelta));
        sample.timestamp = this.lastTimelineTimestamp + duration;
      }
      this.lastRawSampleTimestamp = sample.rawTimestamp;
      this.lastTimelineTimestamp = sample.timestamp;
      this.lastTimelineWallTime = sample.wallTime;
      if (!this.pendingSample) {
        this.pendingSample = sample;
        if (this.firstTimestamp === null) this.firstTimestamp = sample.timestamp;
        if (this.firstSampleWallTime === null) this.firstSampleWallTime = sample.wallTime;
        this.lastSampleWallTime = sample.wallTime;
        return;
      }
      const delta = (sample.timestamp - this.pendingSample.timestamp) >>> 0;
      const maximumDuration = this.timingMode === "arrival" ? MAX_ARRIVAL_SAMPLE_DURATION : MAX_SAMPLE_DURATION;
      this.pendingSample.duration = delta > 0 && delta <= maximumDuration ? delta : 3000;
      this.sampleQueue.push(this.pendingSample);
      this.pendingSample = sample;
      this.lastSampleWallTime = sample.wallTime;
      if (this.sampleQueue.length > MAX_APPEND_QUEUE) this.sampleQueue.splice(0, this.sampleQueue.length - MAX_APPEND_QUEUE);
      this.schedulePump();
    }

    schedulePump() {
      if (this.flushTimer || this.stopped) return;
      this.flushTimer = setTimeout(() => {
        this.flushTimer = 0;
        this.pump();
      }, 180);
    }

    recoverTimelineGap() {
      const ranges = this.sourceBuffer?.buffered;
      if (this.stopped || this.video.paused || !this.initialized || !ranges || ranges.length < 1) return;
      const now = Date.now();
      const lastProgressAt = this.lastVideoTimeUpdateAt || this.firstMediaAppendAt;
      const currentTime = Number(this.video.currentTime) || 0;
      const firstStart = ranges.start(0);
      const latestIndex = ranges.length - 1;
      const latestStart = ranges.start(latestIndex);
      const latestEnd = ranges.end(latestIndex);
      const beforeInitialRange = ranges.length === 1 && this.video.readyState <= 1 && firstStart - currentTime >= 0.5;
      const liveLag = latestEnd - currentTime;
      this.updateLivePlaybackRate(liveLag);
      const discontinuousLiveRange = ranges.length > 1 && latestStart - currentTime >= 1 &&
        now - this.lastLiveEdgeSeekAt >= LIVE_EDGE_SEEK_COOLDOWN_MS;
      if (!this.forceLiveEdgeRecovery && !beforeInitialRange && !discontinuousLiveRange &&
          (!lastProgressAt || now - lastProgressAt < 1500)) return;
      if (!this.forceLiveEdgeRecovery && !beforeInitialRange && !discontinuousLiveRange &&
          (ranges.length < 2 || latestStart - currentTime < 1 || latestEnd - currentTime < 2)) return;

      // A live H.265 SourceBuffer can begin with a short range at zero and then
      // append later camera timestamps after a gap. Tizen stalls at that first
      // range instead of skipping to the available live frames.
      const liveTarget = beforeInitialRange ? firstStart : Math.max(latestStart, latestEnd - LIVE_EDGE_TARGET_SECONDS);
      if (liveTarget - currentTime < 0.5) return;
      try {
        this.video.currentTime = liveTarget;
        this.video.play()?.catch(() => {});
        this.lastVideoTimeUpdateAt = now;
        this.lastLiveEdgeSeekAt = now;
        this.forceLiveEdgeRecovery = false;
        this.emit(beforeInitialRange
          ? `Started H.265 playback at the first buffered frame (${currentTime.toFixed(1)}s → ${liveTarget.toFixed(1)}s).`
          : `Skipped a discontinuous H.265 timeline gap (${currentTime.toFixed(1)}s → ${liveTarget.toFixed(1)}s).`, "warn");
      } catch (error) {
        this.emit(`Could not seek across a stalled H.265 timeline gap (${error.name || "seek_error"}).`, "warn");
      }
    }

    updateLivePlaybackRate(liveLag) {
      let targetRate = Number(this.video.playbackRate) || 1;
      if (this.video.paused) targetRate = 1;
      else if (liveLag >= LIVE_RATE_FAST_LAG_SECONDS) targetRate = LIVE_RATE_FAST;
      else if (liveLag >= LIVE_RATE_NORMAL_LAG_SECONDS) targetRate = LIVE_RATE_MODERATE;
      else if (liveLag < LIVE_RATE_NORMAL_LAG_SECONDS - 0.25) targetRate = 1;
      if (Math.abs((Number(this.video.playbackRate) || 1) - targetRate) < 0.01) return;
      try {
        this.video.playbackRate = targetRate;
        if (this.lastReportedPlaybackRate !== targetRate) {
          this.emit("Adjusted H.265 live catch-up rate to " + targetRate.toFixed(2) + "× (" +
            Math.max(0, liveLag).toFixed(1) + "s buffered ahead).", "info");
          this.lastReportedPlaybackRate = targetRate;
        }
      } catch {
        this.emit("TV does not allow live playback-rate adjustment for H.265.", "warn");
      }
    }

    pump() {
      const sourceBuffer = this.sourceBuffer;
      if (!sourceBuffer || !this.initialized || sourceBuffer.updating || !this.sampleQueue.length || this.stopped) return;
      try {
        const batch = this.sampleQueue.splice(0, Math.min(8, this.sampleQueue.length));
        const decodeTime = this.firstTimestamp === null
          ? 0
          : (batch[0].timestamp - this.firstTimestamp) >>> 0;
        sourceBuffer.appendBuffer(makeFragment(batch, this.sequence++, decodeTime));
        if (!this.firstMediaAppendAt) this.firstMediaAppendAt = Date.now();
        this.fragmentsSubmitted += 1;
        this.samplesSubmitted += batch.length;
        this.lastFragmentDecodeTime = decodeTime;
        this.lastFragmentSampleCount = batch.length;
        const currentTime = Number(this.video.currentTime) || 0;
        if (sourceBuffer.buffered.length && currentTime > 30 && !sourceBuffer.updating) {
          const removeTo = currentTime - 20;
          if (removeTo > 0 && sourceBuffer.buffered.start(0) < removeTo) sourceBuffer.remove(0, removeTo);
        }
        if (this.sampleQueue.length) this.schedulePump();
      } catch (error) {
        if (error.name === "QuotaExceededError") {
          const ranges = sourceBuffer.buffered;
          const currentTime = Number(this.video.currentTime) || 0;
          if (ranges.length && currentTime > 12 && !sourceBuffer.updating) {
            const removeTo = Math.min(currentTime - 8, ranges.end(ranges.length - 1) - 4);
            if (removeTo > ranges.start(0)) {
              sourceBuffer.remove(ranges.start(0), removeTo);
              this.emit("TV media buffer filled; removing already-played H.265 segments.", "warn");
              return;
            }
          }
          this.sampleQueue.splice(0, Math.ceil(this.sampleQueue.length / 3));
          this.emit("TV media buffer is full; skipped older queued H.265 segments.", "warn");
        } else {
          this.emit(`H.265 media append failed (${error.name || "append_error"}).`, "error");
        }
      }
    }

    snapshot() {
      const ranges = (timeRanges) => {
        const result = [];
        if (!timeRanges) return result;
        for (let index = 0; index < Math.min(timeRanges.length, 2); index += 1) {
          result.push([
            Math.round(timeRanges.start(index) * 100) / 100,
            Math.round(timeRanges.end(index) * 100) / 100,
          ]);
        }
        return result;
      };
      const duration = Number(this.mediaSource?.duration);
      return {
        initialized: this.initialized,
        timingMode: this.timingMode,
        timingRatio: this.timingRatio,
        accessUnits: this.accessUnits,
        keyframes: this.keyframes,
        nals: this.nalCount,
        rtpTimestampFirst: this.rtpTimestampFirst,
        rtpTimestampLast: this.rtpTimestampLast,
        rtpTimestampSpanSeconds: this.rtpTimestampFirst === null || this.rtpTimestampLast === null
          ? 0
          : Math.round((((this.rtpTimestampLast - this.rtpTimestampFirst) >>> 0) / TIMESCALE) * 100) / 100,
        sampleArrivalSpanSeconds: this.firstSampleWallTime === null || this.lastSampleWallTime === null
          ? 0
          : Math.round(((this.lastSampleWallTime - this.firstSampleWallTime) / 1000) * 100) / 100,
        rtpTimestampDeltaCount: this.rtpTimestampDeltaCount,
        rtpTimestampDeltaLast: this.rtpTimestampDeltaLast,
        rtpTimestampDeltaMin: this.rtpTimestampDeltaMin,
        rtpTimestampDeltaMax: this.rtpTimestampDeltaMax,
        rtpTimestampZeroDeltaCount: this.rtpTimestampZeroDeltaCount,
        fragmentsSubmitted: this.fragmentsSubmitted,
        samplesSubmitted: this.samplesSubmitted,
        lastFragmentDecodeSeconds: Math.round((this.lastFragmentDecodeTime / TIMESCALE) * 100) / 100,
        lastFragmentSampleCount: this.lastFragmentSampleCount,
        queuedSamples: this.sampleQueue.length,
        sourceBufferUpdating: this.sourceBuffer?.updating === true,
        sourceBufferMode: this.sourceBuffer?.mode || "",
        sourceBufferTimestampOffset: this.sourceBuffer && Number.isFinite(this.sourceBuffer.timestampOffset)
          ? Math.round(this.sourceBuffer.timestampOffset * 100) / 100
          : null,
        sourceBufferRanges: ranges(this.sourceBuffer?.buffered),
        playbackRate: Number(this.video.playbackRate) || 1,
        sourceBufferErrorCount: this.sourceBufferErrorCount,
        mediaSourceState: this.mediaSource?.readyState || "closed",
        mediaSourceDuration: Number.isFinite(duration) ? Math.round(duration * 100) / 100 : null,
        width: this.spsInfo?.width || 0,
        height: this.spsInfo?.height || 0,
        currentTime: Math.round((Number(this.video.currentTime) || 0) * 10) / 10,
        videoTimeUpdateCount: this.videoTimeUpdateCount,
        lastVideoTimeUpdate: Math.round(this.lastVideoTimeUpdate * 10) / 10,
        paused: this.video.paused === true,
        readyState: Number(this.video.readyState) || 0,
        videoWidth: Number(this.video.videoWidth) || 0,
        videoHeight: Number(this.video.videoHeight) || 0,
        videoRanges: ranges(this.video.buffered),
        buffered: this.video.buffered?.length ? Math.round(this.video.buffered.end(this.video.buffered.length - 1) * 10) / 10 : 0,
      };
    }

    stop() {
      this.stopped = true;
      clearTimeout(this.flushTimer);
      if (this.mediaSource?.readyState === "open") {
        try { this.mediaSource.endOfStream(); } catch { /* The TV may already have detached the source. */ }
      }
      this.video.pause();
      try { this.video.playbackRate = 1; } catch { /* Ignore engines with a read-only playback rate. */ }
      this.video.srcObject = null;
      this.video.removeAttribute("src");
      this.video.load();
      if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = "";
    }
  }

  window.TuyaHevcMseRenderer = HevcMseRenderer;
})();
