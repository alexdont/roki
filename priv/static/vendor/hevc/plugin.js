// src/index.ts
import { CustomVideoDecoder, registerDecoder, VideoSample } from "mediabunny";
import { HEVCDecoder } from "@hevcjs/core/decoder";

// src/bitstream.ts
function readStreamConfig(codecString, description) {
  if (!description) {
    return {
      profileIdc: profileFromCodecString(codecString),
      chromaFormatIdc: null,
      bitDepthLuma: null,
      nalLengthSize: 0,
      parameterSets: null
    };
  }
  const record = toUint8Array(description);
  if (record.byteLength < 23) throw new Error("HEVC decoder config description is too short");
  const nalUnits = [];
  const numArrays = record[22];
  let off = 23;
  for (let a = 0; a < numArrays; a++) {
    if (off + 3 > record.byteLength) throw new Error("Truncated HEVC decoder config description");
    const numNalus = record[off + 1] << 8 | record[off + 2];
    off += 3;
    for (let n = 0; n < numNalus; n++) {
      if (off + 2 > record.byteLength) throw new Error("Truncated HEVC decoder config description");
      const size = record[off] << 8 | record[off + 1];
      off += 2;
      if (off + size > record.byteLength) throw new Error("Truncated HEVC decoder config description");
      nalUnits.push(record.subarray(off, off + size));
      off += size;
    }
  }
  return {
    profileIdc: record[1] & 31,
    chromaFormatIdc: record[16] & 3,
    bitDepthLuma: (record[17] & 7) + 8,
    nalLengthSize: (record[21] & 3) + 1,
    parameterSets: nalUnits.length > 0 ? joinAnnexB(nalUnits) : null
  };
}
function packetToAnnexB(data, nalLengthSize) {
  if (nalLengthSize === 0) return data;
  const nalUnits = [];
  let off = 0;
  while (off + nalLengthSize <= data.byteLength) {
    let size = 0;
    for (let i = 0; i < nalLengthSize; i++) size = size * 256 + data[off + i];
    off += nalLengthSize;
    if (off + size > data.byteLength) throw new Error("NAL unit overruns its packet");
    nalUnits.push(data.subarray(off, off + size));
    off += size;
  }
  return joinAnnexB(nalUnits);
}
function profileFromCodecString(codec) {
  const match = /^(?:hev1|hvc1)\.[A-C]?(\d+)\./i.exec(codec);
  return match ? Number(match[1]) : null;
}
function joinAnnexB(nalUnits) {
  const out = new Uint8Array(nalUnits.reduce((sum, n) => sum + 4 + n.byteLength, 0));
  let off = 0;
  for (const nal of nalUnits) {
    out[off + 3] = 1;
    out.set(nal, off + 4);
    off += 4 + nal.byteLength;
  }
  return out;
}
function toUint8Array(source) {
  if (source instanceof Uint8Array) return source;
  if (ArrayBuffer.isView(source)) return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  return new Uint8Array(source);
}

// src/frames.ts
function packFrame(frame, i420p10) {
  const ySize = frame.y.length;
  const cSize = frame.cb.length;
  const { width, height, cvsId, poc } = frame;
  if (frame.bitDepth === 10 && i420p10) {
    const data2 = new Uint16Array(ySize + 2 * cSize);
    data2.set(frame.y);
    data2.set(frame.cb, ySize);
    data2.set(frame.cr, ySize + cSize);
    return { format: "I420P10", data: data2, width, height, cvsId, poc };
  }
  const data = new Uint8Array(ySize + 2 * cSize);
  if (frame.bitDepth > 8) {
    const shift = frame.bitDepth - 8;
    let off = 0;
    for (const plane of [frame.y, frame.cb, frame.cr]) {
      for (let i = 0; i < plane.length; i++) data[off + i] = plane[i] >> shift;
      off += plane.length;
    }
  } else {
    data.set(frame.y);
    data.set(frame.cb, ySize);
    data.set(frame.cr, ySize + cSize);
  }
  return { format: "I420", data, width, height, cvsId, poc };
}

// src/output-timestamps.ts
var OutputTimestamps = class {
  constructor() {
    this._pending = [];
    this._suppressed = [];
  }
  /** A packet was fed. */
  add(slot) {
    let i = this._pending.length;
    while (i > 0 && this._pending[i - 1].timestamp > slot.timestamp) i--;
    this._pending.splice(i, 0, slot);
  }
  /** Pictures the decoder reported as decoded-but-not-output. */
  noteSuppressed(pictures) {
    for (const picture of pictures) this._suppressed.push(picture);
  }
  /** The slot of the next output frame, or null if no packet is left to give one. */
  next(frame) {
    for (let i = this._suppressed.length - 1; i >= 0; i--) {
      if (displaysBefore(this._suppressed[i], frame)) {
        this._suppressed.splice(i, 1);
        this._pending.shift();
      }
    }
    return this._pending.shift() ?? null;
  }
  /** After a flush: nothing left in the decoder can claim a slot. */
  reset() {
    this._pending.length = 0;
    this._suppressed.length = 0;
  }
};
function displaysBefore(a, b) {
  return a.cvsId !== b.cvsId ? a.cvsId < b.cvsId : a.poc < b.poc;
}

// src/worker-client.ts
var MAX_IN_FLIGHT = 4;
var DecodeWorkerClient = class _DecodeWorkerClient {
  constructor(_worker, _onOutput, _onError) {
    this._worker = _worker;
    this._onOutput = _onOutput;
    this._onError = _onError;
    this._inFlight = 0;
    this._wake = [];
    this._flush = null;
    this._failure = null;
    _worker.onmessage = (event) => this._receive(event.data);
    _worker.onerror = (event) => this._fail(new Error(`HEVC decode worker: ${event.message}`));
  }
  /** Starts the worker and resolves once its decoder is ready. */
  static open(worker, init, onOutput, onError) {
    return new Promise((resolve, reject) => {
      const failed = (error) => {
        worker.terminate();
        reject(error);
      };
      worker.onmessage = (event) => {
        if (event.data.type === "ready") resolve(new _DecodeWorkerClient(worker, onOutput, onError));
        else if (event.data.type === "error") failed(new Error(event.data.message));
      };
      worker.onerror = (event) => failed(new Error(`HEVC decode worker: ${event.message}`));
      worker.postMessage({ type: "init", ...init });
    });
  }
  async decode(packet) {
    if (this._failure) throw this._failure;
    const data = packet.slice().buffer;
    this._inFlight++;
    this._worker.postMessage({ type: "decode", data }, [data]);
    while (this._inFlight >= MAX_IN_FLIGHT && !this._failure) {
      await new Promise((resolve) => this._wake.push(resolve));
    }
    if (this._failure) throw this._failure;
  }
  /** Resolves with the frames left in the decoder, after every packet sent before it. */
  flush() {
    if (this._failure) return Promise.reject(this._failure);
    return new Promise((resolve, reject) => {
      this._flush = { resolve, reject };
      this._worker.postMessage({ type: "flush" });
    });
  }
  close() {
    this._worker.postMessage({ type: "close" });
    this._worker.terminate();
  }
  _receive(message) {
    switch (message.type) {
      case "output":
        this._inFlight--;
        this._wake.shift()?.();
        this._onOutput(message.suppressed, message.frames);
        break;
      case "flushed":
        this._flush?.resolve(message.frames);
        this._flush = null;
        break;
      case "error":
        this._fail(new Error(message.message));
        break;
    }
  }
  _fail(error) {
    if (this._failure) return;
    this._failure = error;
    this._worker.terminate();
    this._flush?.reject(error);
    this._flush = null;
    for (const wake of this._wake.splice(0)) wake();
    this._onError(error);
  }
};
async function createWorker(workerUrl) {
  const sameOrigin = typeof location === "undefined" || new URL(workerUrl, location.href).origin === location.origin;
  if (sameOrigin) return new Worker(workerUrl);
  const response = await fetch(workerUrl);
  if (!response.ok) throw new Error(`HEVC decode worker: ${workerUrl}: HTTP ${response.status}`);
  const blobUrl = URL.createObjectURL(new Blob([await response.text()], { type: "application/javascript" }));
  const worker = new Worker(blobUrl);
  worker.addEventListener("message", () => URL.revokeObjectURL(blobUrl), { once: true });
  return worker;
}

// src/index.ts
var DECODABLE_PROFILES = [1, 2];
var PROBE_CODECS = {
  1: "hvc1.1.6.L93.B0",
  2: "hvc1.2.4.L93.B0"
};
var YIELD_EVERY_MS = 50;
var settings = null;
var registration = null;
function registerHevcDecoder(options = {}) {
  registration ?? (registration = register(options).catch((error) => {
    registration = null;
    throw error;
  }));
  return registration;
}
async function register(options) {
  const { force = false, workerUrl, ...decoderOptions } = options;
  const profiles = /* @__PURE__ */ new Set();
  for (const profile of DECODABLE_PROFILES) {
    if (force || !await nativelyDecodes(PROBE_CODECS[profile])) profiles.add(profile);
  }
  let worker = null;
  if (workerUrl !== void 0) {
    const absWorkerUrl = absolute(workerUrl);
    const wasmUrl = absolute(decoderOptions.wasmUrl ?? "hevc-decode.js", absWorkerUrl);
    const wasmBinaryUrl = absolute(decoderOptions.wasmBinaryUrl ?? "hevc-decode.wasm", wasmUrl);
    worker = { workerUrl: absWorkerUrl, wasmUrl, wasmBinaryUrl };
  }
  settings = { decoderOptions, worker, profiles, i420p10: supportsI420P10() };
  registerDecoder(HevcDecoder);
}
function absolute(url, base) {
  return new URL(url, base ?? (typeof location === "undefined" ? void 0 : location.href)).href;
}
async function nativelyDecodes(codec) {
  if (typeof VideoDecoder === "undefined") return false;
  try {
    return (await VideoDecoder.isConfigSupported({ codec })).supported === true;
  } catch {
    return false;
  }
}
function supportsI420P10() {
  if (typeof VideoFrame === "undefined") return true;
  try {
    const format = "I420P10";
    new VideoFrame(new Uint16Array(6), { format, codedWidth: 2, codedHeight: 2, timestamp: 0 }).close();
    return true;
  } catch {
    return false;
  }
}
var HevcDecoder = class extends CustomVideoDecoder {
  constructor() {
    super(...arguments);
    this._worker = null;
    this._local = null;
    this._nalLengthSize = 0;
    this._lastYield = 0;
    this._timestamps = new OutputTimestamps();
  }
  static supports(codec, config) {
    if (!settings || codec !== "hevc") return false;
    const stream = readStreamConfig(config.codec, config.description);
    return stream.profileIdc !== null && settings.profiles.has(stream.profileIdc) && (stream.chromaFormatIdc === null || stream.chromaFormatIdc === 1) && (stream.bitDepthLuma === null || stream.bitDepthLuma <= 10);
  }
  async init() {
    const stream = readStreamConfig(this.config.codec, this.config.description);
    const { worker, decoderOptions, i420p10 } = settings;
    if (worker) {
      this._worker = await DecodeWorkerClient.open(
        await createWorker(worker.workerUrl),
        {
          wasmUrl: worker.wasmUrl,
          wasmBinaryUrl: worker.wasmBinaryUrl,
          nalLengthSize: stream.nalLengthSize,
          parameterSets: stream.parameterSets,
          i420p10
        },
        (suppressed, frames) => {
          this._timestamps.noteSuppressed(suppressed);
          this._emit(frames);
        },
        (error) => this.onError(error)
      );
      return;
    }
    this._nalLengthSize = stream.nalLengthSize;
    this._local = await HEVCDecoder.create(decoderOptions);
    if (stream.parameterSets) this._local.feed(stream.parameterSets);
    this._lastYield = performance.now();
  }
  async decode(packet) {
    this._timestamps.add({ timestamp: packet.timestamp, duration: packet.duration });
    if (this._worker) return this._worker.decode(packet.data);
    const decoder = this._local;
    decoder.feed(packetToAnnexB(packet.data, this._nalLengthSize));
    this._timestamps.noteSuppressed(decoder.takeSuppressedPictures());
    this._emit(decoder.drain().map((frame) => packFrame(frame, settings.i420p10)));
    if (performance.now() - this._lastYield > YIELD_EVERY_MS) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      this._lastYield = performance.now();
    }
  }
  async flush() {
    const frames = this._worker ? await this._worker.flush() : this._local.flush().map((frame) => packFrame(frame, settings.i420p10));
    this._emit(frames);
    this._timestamps.reset();
  }
  close() {
    this._worker?.close();
    this._worker = null;
    this._local?.destroy();
    this._local = null;
  }
  _emit(frames) {
    for (const frame of frames) {
      const slot = this._timestamps.next(frame);
      if (!slot) continue;
      this.onSample(toVideoSample(frame, slot));
    }
  }
};
function toVideoSample(frame, slot) {
  const { format, data, width: codedWidth, height: codedHeight } = frame;
  if (typeof VideoFrame !== "undefined") {
    const videoFrame = new VideoFrame(data, {
      // TypeScript's DOM types predate I420P10, which WebCodecs defines (here and in the probe)
      format,
      codedWidth,
      codedHeight,
      timestamp: Math.round(slot.timestamp * 1e6),
      duration: Math.round(slot.duration * 1e6)
    });
    return new VideoSample(videoFrame, { timestamp: slot.timestamp, duration: slot.duration });
  }
  return new VideoSample(data, {
    format,
    codedWidth,
    codedHeight,
    timestamp: slot.timestamp,
    duration: slot.duration
  });
}
export {
  registerHevcDecoder
};
//# sourceMappingURL=index.js.map