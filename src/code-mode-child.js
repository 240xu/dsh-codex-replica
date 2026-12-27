// Isolated child-process runtime for the Code Mode `exec` tool.
//
// The user script executes in a fresh V8 context created with
// `vm.constants.DONT_CONTEXTIFY` and code generation from strings disabled.
// Host functions/objects are never placed on the context global: a small
// bootstrap IIFE captures the IPC/timer bridge in a closure, deletes the
// temporary globals, and installs only context-realm wrappers. All data
// crossing the bridge is exchanged as JSON strings, so context code can never
// reach child-realm Function/Object prototypes.

import vm from 'node:vm'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const MAX_TIMER_DELAY_MS = 2_147_483_647

let watchdogProcess
let watchdogPipe

// A detached watchdog monitors the DSH parent process from outside the V8
// isolate. When the parent dies, the watchdog kills this child even while the
// script is blocked in a synchronous loop.
function startParentWatchdog() {
  if (process.platform === 'win32') return
  const parentPid = Number(process.ppid)
  if (!Number.isInteger(parentPid) || parentPid <= 0) return
  try {
    const watchdogPath = fileURLToPath(new URL('./code-mode-watchdog.js', import.meta.url))
    const child = spawn(process.execPath, [watchdogPath, String(parentPid), String(process.pid)], {
      stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
      detached: true,
      windowsHide: true,
    })
    child.on('error', () => {})
    child.unref()
    watchdogProcess = child
    watchdogPipe = child.stdio?.[3]
    if (typeof watchdogPipe?.unref === 'function') watchdogPipe.unref()
  } catch {
    // Best effort; the parent still kills this child on normal disposal.
  }
}

const BOOTSTRAP_SOURCE = String.raw`
(() => {
  'use strict';
  const ipcCall = globalThis.__dshIpcCall;
  const setToolResultHandlerHost = globalThis.__dshSetToolResultHandler;
  const sendOutputHost = globalThis.__dshSendOutput;
  const sendMediaHost = globalThis.__dshSendMedia;
  const sendStoreHost = globalThis.__dshSendStore;
  const sendNotifyHost = globalThis.__dshSendNotify;
  const sendYieldHost = globalThis.__dshSendYield;
  const setYieldResumeHost = globalThis.__dshSetYieldResume;
  const exitHost = globalThis.__dshRequestExit;
  const setTimerHost = globalThis.__dshSetTimer;
  const clearTimerHost = globalThis.__dshClearTimer;
  const toolsJson = globalThis.__dshToolsJson;
  const storeJson = globalThis.__dshStoreJson;
  delete globalThis.__dshIpcCall;
  delete globalThis.__dshSetToolResultHandler;
  delete globalThis.__dshSendOutput;
  delete globalThis.__dshSendMedia;
  delete globalThis.__dshSendStore;
  delete globalThis.__dshSendNotify;
  delete globalThis.__dshSendYield;
  delete globalThis.__dshSetYieldResume;
  delete globalThis.__dshRequestExit;
  delete globalThis.__dshSetTimer;
  delete globalThis.__dshClearTimer;
  delete globalThis.__dshToolsJson;
  delete globalThis.__dshStoreJson;
  delete globalThis.console;
  delete globalThis.Atomics;
  delete globalThis.SharedArrayBuffer;
  delete globalThis.WebAssembly;

  const toolWaiters = new Map();
  let nextToolId = 1;
  const yieldResolvers = [];
  setYieldResumeHost(() => {
    const resolvers = yieldResolvers.splice(0);
    for (const resolve of resolvers) resolve();
  });
  setToolResultHandlerHost((responseJson) => {
    let response;
    try { response = JSON.parse(responseJson); } catch { return; }
    if (response === null || typeof response !== 'object') return;
    const waiter = toolWaiters.get(response.id);
    if (waiter === undefined) return;
    toolWaiters.delete(response.id);
    if (response.ok === true) waiter.resolve(response.value);
    else if (response.stringError === true) waiter.reject(String(response.error ?? 'Tool call failed'));
    else waiter.reject(new Error(String(response.error ?? 'Tool call failed')));
  });

  function yieldControl() {
    return new Promise((resolve) => {
      yieldResolvers.push(resolve);
      sendYieldHost();
    });
  }

  function requestTool(name, input) {
    return new Promise((resolve, reject) => {
      let inputJson;
      try {
        inputJson = JSON.stringify(input === undefined ? null : input);
      } catch {
        reject(new Error('tool input is not JSON-serializable'));
        return;
      }
      if (typeof inputJson !== 'string') {
        reject(new Error('tool input is not JSON-serializable'));
        return;
      }
      const id = nextToolId++;
      toolWaiters.set(id, { resolve, reject });
      try {
        ipcCall(JSON.stringify({ id, name, inputJson }));
      } catch {
        toolWaiters.delete(id);
        reject(new Error('tool bridge unavailable'));
      }
    });
  }

  function normalizeToolIdentifier(name) {
    let normalized = '';
    for (const ch of String(name)) {
      const code = ch.codePointAt(0);
      const asciiAlpha = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
      const asciiDigit = code >= 48 && code <= 57;
      const valid = normalized.length === 0
        ? (ch === '_' || ch === '$' || asciiAlpha)
        : (ch === '_' || ch === '$' || asciiAlpha || asciiDigit);
      normalized += valid ? ch : '_';
    }
    return normalized.length === 0 ? '_' : normalized;
  }
  const specs = JSON.parse(toolsJson);
  const tools = {};
  const allTools = [];
  for (const spec of specs) {
    const name = String(spec.name);
    const identifier = normalizeToolIdentifier(name);
    const description = String(spec.description ?? '');
    const wrapper = async function(input) {
      return await requestTool(name, input);
    };
    if (!Object.prototype.hasOwnProperty.call(tools, identifier)) {
      Object.defineProperty(tools, identifier, {
        value: wrapper,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    if (typeof spec.signature === 'string') {
      allTools.push({ name: identifier, description, signature: spec.signature });
    } else {
      allTools.push({ name: identifier, description });
    }
  }

  function formatValue(value) {
    if (value === undefined) return 'undefined';
    if (value === null) return 'null';
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint' || typeof value === 'symbol') {
      return String(value);
    }
    try {
      const json = JSON.stringify(value);
      return typeof json === 'string' ? json : String(value);
    } catch (error) {
      if (error !== null && typeof error === 'object' && typeof error.stack === 'string' && error.stack.length > 0) {
        throw error.stack;
      }
      throw String(error);
    }
  }

  function serializeJsonValue(value) {
    if (value === undefined) return { present: false };
    let json;
    try {
      json = JSON.stringify(value);
    } catch (error) {
      if (error !== null && typeof error === 'object' && typeof error.stack === 'string' && error.stack.length > 0) {
        throw error.stack;
      }
      throw String(error);
    }
    if (typeof json !== 'string') {
      throw 'failed to serialize JavaScript value: expected value at line 1 column 1';
    }
    const reserved = [
      '{"$serde_json::private::RawValue":',
      ',"$serde_json::private::RawValue":',
      '{"$serde_json::private::Number":',
      ',"$serde_json::private::Number":',
    ];
    for (const needle of reserved) {
      if (json.includes(needle)) {
        throw 'failed to serialize JavaScript value: reserved JSON object key';
      }
    }
    try {
      return { present: true, value: JSON.parse(json), json };
    } catch (error) {
      throw 'failed to serialize JavaScript value: ' + String(error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : error);
    }
  }

  function appendOutput(value) {
    const text = formatValue(value);
    if (text !== undefined) sendOutputHost(text);
  }

  function notifyOutput(value) {
    const text = formatValue(value);
    if (text.trim().length === 0) throw 'notify expects non-empty text';
    sendNotifyHost(text);
  }

  const IMAGE_HELPER_EXPECTS_MESSAGE = 'image expects a non-empty image URL string, an object with image_url and optional detail, or a raw MCP image block';
  const AUDIO_HELPER_EXPECTS_MESSAGE = 'audio expects a non-empty audio URL string, an object with audio_url, or a raw MCP audio block';
  const REMOTE_IMAGE_URL_ERROR = 'Tool call failed: remote image URLs are not supported in tool outputs. Pass a base64 data URI instead';
  const INVALID_IMAGE_URL_ERROR = 'Tool call failed: invalid image output. Pass a base64 data URI instead';
  const INVALID_AUDIO_URL_ERROR = 'Tool call failed: invalid audio output. Pass a base64 data URI instead';
  const VALID_IMAGE_DETAILS = new Set(['auto', 'low', 'high', 'original']);
  const MAX_PROMPT_AUDIO_INPUT_BYTES = 50 * 1024 * 1024;
  const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

  function decodeBase64Strict(payload) {
    if (payload.length === 0) return new Uint8Array(0);
    if (payload.length % 4 !== 0) return undefined;
    let padding = 0;
    if (payload.endsWith('==')) padding = 2;
    else if (payload.endsWith('=')) padding = 1;
    const output = new Uint8Array((payload.length / 4) * 3 - padding);
    let offset = 0;
    for (let index = 0; index < payload.length; index += 4) {
      const a = BASE64_ALPHABET.indexOf(payload[index]);
      const b = BASE64_ALPHABET.indexOf(payload[index + 1]);
      const third = payload[index + 2];
      const fourth = payload[index + 3];
      const last = index + 4 === payload.length;
      const c = third === '=' ? 0 : BASE64_ALPHABET.indexOf(third);
      const d = fourth === '=' ? 0 : BASE64_ALPHABET.indexOf(fourth);
      if (a < 0 || b < 0 || c < 0 || d < 0) return undefined;
      if ((third === '=' || fourth === '=') && !last) return undefined;
      if (third === '=' && fourth !== '=') return undefined;
      if (padding === 1 && (third === '=' || fourth !== '=')) return undefined;
      if (padding === 2 && (third !== '=' || fourth !== '=')) return undefined;
      const bits = (a << 18) | (b << 12) | (c << 6) | d;
      if (offset < output.length) output[offset++] = (bits >> 16) & 0xff;
      if (offset < output.length) output[offset++] = (bits >> 8) & 0xff;
      if (offset < output.length) output[offset++] = bits & 0xff;
    }
    return output;
  }

  function wavDurationSeconds(bytes) {
    const readU16 = (offset) => bytes[offset] | (bytes[offset + 1] << 8);
    const readU32 = (offset) => (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
    const ascii = (offset, length) => {
      let text = '';
      for (let index = 0; index < length; index += 1) text += String.fromCharCode(bytes[offset + index]);
      return text;
    };
    if (bytes.length < 12 || ascii(0, 4) !== 'RIFF' || ascii(8, 4) !== 'WAVE') return undefined;
    let offset = 12;
    let format;
    while (bytes.length - offset >= 8) {
      const chunkId = ascii(offset, 4);
      const size = readU32(offset + 4);
      const body = offset + 8;
      const available = bytes.length - body;
      const chunkLength = Math.min(size, available);
      if (chunkId === 'fmt ') {
        if (chunkLength < 2) return undefined;
        let encoding = readU16(body);
        if (encoding === 0xfffe) {
          if (chunkLength < 40) return undefined;
          const expected = [0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71];
          for (let index = 0; index < 14; index += 1) {
            if (bytes[body + 26 + index] !== expected[index]) return undefined;
          }
          encoding = readU16(body + 24);
        }
        if (encoding !== 1 && encoding !== 3) return undefined;
        if (chunkLength < 14) return undefined;
        const sampleRate = readU32(body + 4);
        const blockAlign = readU16(body + 12);
        if (sampleRate === 0 || blockAlign === 0) return undefined;
        format = { sampleRate, blockAlign };
      } else if (chunkId === 'data') {
        if (format === undefined) return undefined;
        return (Math.floor(chunkLength / format.blockAlign)) / format.sampleRate;
      }
      const next = body + size + (size % 2);
      if (next > bytes.length) return undefined;
      offset = next;
    }
    return undefined;
  }

  function audioUrlDurationIsShort(audioUrl) {
    const comma = audioUrl.indexOf(',');
    if (comma < 0) return false;
    const metadata = audioUrl.slice(0, comma);
    const payload = audioUrl.slice(comma + 1);
    const parts = metadata.split(';');
    if (!parts.slice(1).some((part) => part.toLowerCase() === 'base64')) return false;
    if (payload.length > Math.floor((MAX_PROMPT_AUDIO_INPUT_BYTES + 2) / 3) * 4) return false;
    const bytes = decodeBase64Strict(payload);
    if (bytes === undefined) return false;
    const duration = wavDurationSeconds(bytes);
    return duration !== undefined && duration < 0.025;
  }

  function emitAudioUrl(audioUrl) {
    if (audioUrlDurationIsShort(audioUrl)) {
      appendOutput('Audio output omitted because the clip is shorter than 25 ms; use a longer clip.');
      return;
    }
    sendMediaHost('audio', audioUrl);
  }

  function parseOutputDetail(value) {
    if (value === null || value === undefined) return undefined;
    if (typeof value !== 'string') throw 'image detail must be a string when provided';
    return value;
  }

  function mcpMediaUrl(block, expectedType, expectsMessage) {
    if (block.type !== expectedType) {
      throw expectedType + ' only accepts MCP ' + expectedType + ' blocks, got "' + String(block.type) + '"';
    }
    if (typeof block.data !== 'string' || block.data.length === 0) {
      throw expectedType + ' expected MCP ' + expectedType + ' data';
    }
    let mimeType;
    if (block.mimeType !== undefined) mimeType = block.mimeType;
    else if (block.mime_type !== undefined) mimeType = block.mime_type;
    if (typeof mimeType !== 'string' || mimeType.length === 0) mimeType = undefined;
    return /^data:/i.test(block.data)
      ? block.data
      : 'data:' + (mimeType || 'application/octet-stream') + ';base64,' + block.data;
  }

  function normalizeOutputImageUrl(url) {
    if (typeof url !== 'string' || url.length === 0) throw IMAGE_HELPER_EXPECTS_MESSAGE;
    const colon = url.indexOf(':');
    if (colon < 0) throw INVALID_IMAGE_URL_ERROR;
    const scheme = url.slice(0, colon).toLowerCase();
    if (scheme === 'http' || scheme === 'https') throw REMOTE_IMAGE_URL_ERROR;
    if (scheme !== 'data') throw INVALID_IMAGE_URL_ERROR;
    return url;
  }

  function normalizeOutputImage(value, detailOverrideProvided, detailOverride) {
    let explicitDetail;
    if (detailOverrideProvided) explicitDetail = parseOutputDetail(detailOverride);
    let imageUrl;
    if (typeof value === 'string') {
      imageUrl = value;
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      if (value.image_url !== undefined) {
        if (typeof value.image_url !== 'string') throw IMAGE_HELPER_EXPECTS_MESSAGE;
        const objectDetail = parseOutputDetail(value.detail);
        if (explicitDetail === undefined) explicitDetail = objectDetail;
        imageUrl = value.image_url;
      } else {
        if (typeof value.type !== 'string') throw IMAGE_HELPER_EXPECTS_MESSAGE;
        imageUrl = mcpMediaUrl(value, 'image', IMAGE_HELPER_EXPECTS_MESSAGE);
      }
    } else {
      throw IMAGE_HELPER_EXPECTS_MESSAGE;
    }
    normalizeOutputImageUrl(imageUrl);
    if (explicitDetail !== undefined && !VALID_IMAGE_DETAILS.has(explicitDetail.toLowerCase())) {
      throw 'image detail must be one of: auto, low, high, original';
    }
    return imageUrl;
  }

  function normalizeOutputAudio(value) {
    let audioUrl;
    if (typeof value === 'string') {
      audioUrl = value;
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      if (value.audio_url !== undefined) {
        if (typeof value.audio_url !== 'string') throw AUDIO_HELPER_EXPECTS_MESSAGE;
        audioUrl = value.audio_url;
      } else {
        if (typeof value.type !== 'string') throw AUDIO_HELPER_EXPECTS_MESSAGE;
        audioUrl = mcpMediaUrl(value, 'audio', AUDIO_HELPER_EXPECTS_MESSAGE);
      }
    } else {
      throw AUDIO_HELPER_EXPECTS_MESSAGE;
    }
    if (audioUrl.length === 0) throw AUDIO_HELPER_EXPECTS_MESSAGE;
    const colon = audioUrl.indexOf(':');
    if (colon < 0 || audioUrl.slice(0, colon).toLowerCase() !== 'data') throw INVALID_AUDIO_URL_ERROR;
    return audioUrl;
  }

  function appendImage(value) {
    const url = normalizeOutputImage(value, arguments.length > 1, arguments[1]);
    sendMediaHost('image', url);
  }

  function appendAudio(value) {
    const url = normalizeOutputAudio(value);
    emitAudioUrl(url);
  }

  function emitContentBlock(block) {
    const parsed = serializeJsonValue(block);
    if (!parsed.present) throw 'content expects one MCP ContentBlock';
    const data = parsed.value;
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      throw 'content expects one MCP ContentBlock';
    }
    if (data.type === 'text') {
      if (typeof data.text !== 'string') throw 'content expects one MCP ContentBlock';
      if (data._meta !== null && typeof data._meta === 'object' && !Array.isArray(data._meta)
        && data._meta['codex/encryptedContent'] === true) {
        throw 'content cannot emit encrypted MCP text';
      }
      appendOutput(data.text);
      return;
    }
    if (data.type === 'image' || data.type === 'audio') {
      if (typeof data.data !== 'string') throw 'content expects one MCP ContentBlock';
      if (data.mimeType !== undefined && typeof data.mimeType !== 'string') {
        throw 'content expects one MCP ContentBlock';
      }
      if (data.mime_type !== undefined && typeof data.mime_type !== 'string') {
        throw 'content expects one MCP ContentBlock';
      }
      const mimeType = typeof data.mimeType === 'string'
        ? data.mimeType
        : (typeof data.mime_type === 'string' ? data.mime_type : 'application/octet-stream');
      const url = /^data:/i.test(data.data) ? data.data : 'data:' + mimeType + ';base64,' + data.data;
      if (data.type === 'audio') emitAudioUrl(url);
      else sendMediaHost('image', url);
      return;
    }
    if (data.type === 'resource_link') {
      if (typeof data.uri !== 'string' || typeof data.name !== 'string') {
        throw 'content expects one MCP ContentBlock';
      }
      if (data.description !== undefined && typeof data.description !== 'string') throw 'content expects one MCP ContentBlock';
      if (data.mimeType !== undefined && typeof data.mimeType !== 'string') throw 'content expects one MCP ContentBlock';
      if (data.title !== undefined && typeof data.title !== 'string') throw 'content expects one MCP ContentBlock';
      if (data.size !== undefined && typeof data.size !== 'number') throw 'content expects one MCP ContentBlock';
      if (data.icons !== undefined && !Array.isArray(data.icons)) throw 'content expects one MCP ContentBlock';
      appendOutput(JSON.stringify(data));
      return;
    }
    if (data.type === 'resource') {
      const resource = data.resource;
      if (resource === null || typeof resource !== 'object' || Array.isArray(resource)
        || typeof resource.uri !== 'string'
        || (typeof resource.text !== 'string' && typeof resource.blob !== 'string')) {
        throw 'content expects one MCP ContentBlock';
      }
      if (resource.mimeType !== undefined && typeof resource.mimeType !== 'string') throw 'content expects one MCP ContentBlock';
      appendOutput(JSON.stringify(data));
      return;
    }
    throw 'content expects one MCP ContentBlock';
  }

  function contentOutput(value) {
    if (typeof value === 'string') {
      emitContentBlock(value);
      return;
    }
    let iterate;
    if (value !== null && value !== undefined) {
      iterate = value[Symbol.iterator];
    }
    if (typeof iterate !== 'function') {
      emitContentBlock(value);
      return;
    }
    const blocks = { [Symbol.iterator]: () => Reflect.apply(iterate, value, []) };
    for (const block of blocks) emitContentBlock(block);
  }

  function asSettled(promises) {
    let ready = [];
    let pending = 0;
    let wake;
    let closed = false;

    function settle(result) {
      pending--;
      if (closed) return;
      ready.push(result);
      if (wake) {
        const resolve = wake;
        wake = undefined;
        resolve();
      }
    }

    const keyed = promises instanceof Map;
    let position = 0;
    try {
      for (const entry of promises) {
        const [index, promise] = keyed ? entry : [position++, entry];
        pending++;
        Promise.resolve(promise).then(
          (value) => settle({ index, status: 'fulfilled', value }),
          (reason) => settle({ index, status: 'rejected', reason }),
        );
      }
    } catch (error) {
      closed = true;
      throw error;
    }

    return (async function* () {
      try {
        while (pending > 0 || ready.length > 0) {
          if (ready.length === 0) {
            await new Promise((resolve) => {
              wake = resolve;
            });
          }
          const batch = ready;
          ready = [];
          yield* batch;
        }
      } finally {
        closed = true;
        ready = [];
      }
    })();
  }

  async function streamSettled(promises, emit) {
    if (typeof emit !== 'function') {
      throw new TypeError('stream_settled requires a callback');
    }
    for await (const result of asSettled(promises)) {
      await emit(result);
    }
  }

  function appendGeneratedImage(value) {
    if (value === null || typeof value !== 'object') {
      throw 'generatedImage expects an image generation result object';
    }
    let outputHint;
    if (value.output_hint !== undefined) {
      if (typeof value.output_hint !== 'string') {
        throw 'generatedImage output_hint must be a string when provided';
      }
      outputHint = value.output_hint;
    }
    const url = normalizeOutputImage(value, false, undefined);
    sendMediaHost('image', url, 'high');
    if (outputHint !== undefined) sendOutputHost(outputHint);
  }

  const storeMap = new Map(JSON.parse(storeJson));
  function coerceStoreKey(rawKey, helperName) {
    if (typeof rawKey === 'symbol') throw helperName + ' key must be a string';
    try {
      return String(rawKey);
    } catch {
      throw helperName + ' key must be a string';
    }
  }
  function storeValue(rawKey, value) {
    const key = coerceStoreKey(rawKey, 'store');
    const serialized = serializeJsonValue(value);
    if (!serialized.present) {
      throw 'Unable to store ' + JSON.stringify(key) + '. Only plain serializable objects can be stored.';
    }
    storeMap.set(key, serialized.json);
    sendStoreHost(key, serialized.json);
  }
  function loadValue(rawKey) {
    const key = coerceStoreKey(rawKey, 'load');
    const json = storeMap.get(key);
    if (json === undefined) return undefined;
    return JSON.parse(json);
  }

  const activeTimers = new Set();
  function setTimeoutInContext(callback, delayMs) {
    if (typeof callback !== 'function') {
      throw 'setTimeout expects a function callback';
    }
    let delay = Number(delayMs);
    if (!Number.isFinite(delay) || delay < 0) delay = 0;
    delay = Math.trunc(delay);
    const id = setTimerHost(() => {
      activeTimers.delete(id);
      callback();
    }, delay);
    activeTimers.add(id);
    return id;
  }
  function clearTimeoutInContext(timeoutId) {
    if (timeoutId === undefined || timeoutId === null) return;
    let numeric;
    try {
      numeric = Number(timeoutId);
    } catch {
      throw 'clearTimeout expects a numeric timeout id';
    }
    if (!Number.isFinite(numeric) || numeric <= 0) return;
    const id = Math.trunc(numeric);
    activeTimers.delete(id);
    clearTimerHost(id);
  }

  function exitNow() {
    exitHost();
  }

  Object.defineProperties(globalThis, {
    tools: { value: tools, enumerable: true, writable: true, configurable: true },
    ALL_TOOLS: { value: allTools, enumerable: true, writable: true, configurable: true },
    text: { value: appendOutput, enumerable: true, writable: true, configurable: true },
    notify: { value: notifyOutput, enumerable: true, writable: true, configurable: true },
    image: { value: appendImage, enumerable: true, writable: true, configurable: true },
    audio: { value: appendAudio, enumerable: true, writable: true, configurable: true },
    content: { value: contentOutput, enumerable: true, writable: true, configurable: true },
    as_settled: { value: asSettled, enumerable: true, writable: true, configurable: true },
    stream_settled: { value: streamSettled, enumerable: true, writable: true, configurable: true },
    generatedImage: { value: appendGeneratedImage, enumerable: true, writable: true, configurable: true },
    store: { value: storeValue, enumerable: true, writable: true, configurable: true },
    load: { value: loadValue, enumerable: true, writable: true, configurable: true },
    exit: { value: exitNow, enumerable: true, writable: true, configurable: true },
    setTimeout: { value: setTimeoutInContext, enumerable: true, writable: true, configurable: true },
    clearTimeout: { value: clearTimeoutInContext, enumerable: true, writable: true, configurable: true },
    yield_control: { value: yieldControl, enumerable: true, writable: true, configurable: true },
  });
})()
`

function rewriteYieldControlCalls(source) {
  const text = String(source)
  const calls = []
  const regexAllowedAfter = new Set(['', '(', '[', '{', ',', ';', ':', '=', '!', '?', '&', '|', '+', '-', '*', '%', '^', '~', '<', '>', 'return', 'throw', 'case', 'delete', 'void', 'typeof', 'instanceof', 'in', 'of', 'new', 'yield', 'await', 'else', 'do'])
  const skipString = (index, quote) => {
    let cursor = index + 1
    while (cursor < text.length) {
      if (text[cursor] === '\\') cursor += 2
      else if (text[cursor] === quote) return cursor + 1
      else cursor += 1
    }
    return cursor
  }
  const skipLineComment = (index) => {
    let cursor = index + 2
    while (cursor < text.length && text[cursor] !== '\n') cursor += 1
    return cursor
  }
  const skipBlockComment = (index) => {
    const end = text.indexOf('*/', index + 2)
    return end === -1 ? text.length : end + 2
  }
  const skipRegex = (index) => {
    let cursor = index + 1
    let inClass = false
    while (cursor < text.length) {
      const ch = text[cursor]
      if (ch === '\\') {
        cursor += 2
        continue
      }
      if (ch === '[') inClass = true
      else if (ch === ']') inClass = false
      else if (ch === '/' && !inClass) {
        cursor += 1
        while (cursor < text.length && /[a-z]/i.test(text[cursor])) cursor += 1
        return cursor
      } else if (ch === '\n') {
        return cursor
      }
      cursor += 1
    }
    return cursor
  }
  const skipTemplate = (index) => {
    let cursor = index + 1
    while (cursor < text.length) {
      const ch = text[cursor]
      if (ch === '\\') {
        cursor += 2
        continue
      }
      if (ch === '`') return cursor + 1
      if (ch === '$' && text[cursor + 1] === '{') {
        cursor += 2
        let depth = 1
        while (cursor < text.length && depth > 0) {
          const inner = text[cursor]
          if (inner === "'" || inner === '"') {
            cursor = skipString(cursor, inner)
            continue
          }
          if (inner === '`') {
            cursor = skipTemplate(cursor)
            continue
          }
          if (inner === '/' && text[cursor + 1] === '/') {
            cursor = skipLineComment(cursor)
            continue
          }
          if (inner === '/' && text[cursor + 1] === '*') {
            cursor = skipBlockComment(cursor)
            continue
          }
          if (inner === '{') depth += 1
          else if (inner === '}') depth -= 1
          cursor += 1
        }
        continue
      }
      cursor += 1
    }
    return cursor
  }
  let cursor = 0
  let previous = ''
  while (cursor < text.length) {
    const ch = text[cursor]
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      cursor += 1
      continue
    }
    if (ch === '/' && text[cursor + 1] === '/') {
      cursor = skipLineComment(cursor)
      continue
    }
    if (ch === '/' && text[cursor + 1] === '*') {
      cursor = skipBlockComment(cursor)
      continue
    }
    if (ch === "'" || ch === '"') {
      cursor = skipString(cursor, ch)
      previous = 'value'
      continue
    }
    if (ch === '`') {
      cursor = skipTemplate(cursor)
      previous = 'value'
      continue
    }
    if (ch === '/') {
      if (regexAllowedAfter.has(previous)) {
        cursor = skipRegex(cursor)
        previous = 'value'
      } else {
        cursor += 1
        previous = '/'
      }
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = cursor
      cursor += 1
      while (cursor < text.length && /[A-Za-z0-9_$]/.test(text[cursor])) cursor += 1
      const word = text.slice(start, cursor)
      if (word === 'yield_control' && previous !== '.' && previous !== '?.' && previous !== 'function' && previous !== 'await') {
        let lookahead = cursor
        while (lookahead < text.length && /\s/.test(text[lookahead])) lookahead += 1
        if (text[lookahead] === '(') {
          lookahead += 1
          while (lookahead < text.length && /\s/.test(text[lookahead])) lookahead += 1
          if (text[lookahead] === ')') calls.push(start)
        }
      }
      previous = word
      continue
    }
    if (/[0-9]/.test(ch)) {
      while (cursor < text.length && /[0-9A-Za-z._]/.test(text[cursor])) cursor += 1
      previous = 'value'
      continue
    }
    previous = ch
    cursor += 1
  }
  if (calls.length === 0) return text
  let result = ''
  let last = 0
  for (const index of calls) {
    result += text.slice(last, index) + 'await '
    last = index
  }
  return result + text.slice(last)
}

function renderScriptError(error, maxExecMainLine) {
  try {
    if (error !== null && typeof error === 'object') {
      const name = typeof error.name === 'string' && error.name.length > 0 ? error.name : undefined
      const message = typeof error.message === 'string' ? error.message : undefined
      if (message !== undefined) {
        if (message.length === 0) return name ?? 'Error'
        const heading = name !== undefined ? `${name}: ${message}` : message
        const stack = typeof error.stack === 'string' ? error.stack : ''
        const frames = stack
          .split('\n')
          .filter((line) => {
            const match = /\bexec_main\.mjs:(\d+):(\d+)/.exec(line)
            if (match === null) return false
            if (typeof maxExecMainLine === 'number' && maxExecMainLine >= 0) {
              const lineNumber = Number(match[1])
              return lineNumber >= 1 && lineNumber <= maxExecMainLine
            }
            return true
          })
        return frames.length > 0 ? `${heading}\n${frames.join('\n')}` : heading
      }
      const stack = typeof error.stack === 'string' ? error.stack : undefined
      if (stack !== undefined) return stack
    }
    return String(error)
  } catch {
    return '[unrenderable error]'
  }
}

function finish(message) {
  if (finished) return
  finished = true
  try {
    for (const handle of activeHostTimers.values()) clearTimeout(handle)
  } catch {
    // Best effort timer cleanup.
  }
  activeHostTimers.clear()
  if (typeof process.send !== 'function') return
  try {
    process.send(message)
  } catch {
    // Parent is gone; disconnect handler exits.
  }
}

let finished = false
let started = false
const activeHostTimers = new Map()
let nextHostTimerId = 1
let deliverToolResult = undefined
let deliverYieldResume = undefined

function sendMessage(message) {
  try {
    process.send?.(message)
  } catch {
    // Parent is gone; exit below.
  }
}

function handleStart(message) {
  if (started) return
  started = true
  const source = String(message.code ?? '')
  const maxExecMainLine = source.split('\n').length
  const context = vm.createContext(vm.constants.DONT_CONTEXTIFY, {
    name: 'codex-exec',
    codeGeneration: { strings: false, wasm: false },
  })

  context.__dshIpcCall = (requestJson) => {
    if (finished || typeof requestJson !== 'string') return
    let request
    try {
      request = JSON.parse(requestJson)
    } catch {
      return
    }
    if (request === null || typeof request !== 'object') return
    const id = Number(request.id)
    const name = String(request.name ?? '')
    if (!Number.isFinite(id) || name.length === 0) return
    sendMessage({ type: 'tool', id, name, inputJson: typeof request.inputJson === 'string' ? request.inputJson : 'null' })
  }
  context.__dshSetToolResultHandler = (handler) => {
    if (typeof handler === 'function') deliverToolResult = handler
  }
  context.__dshSetYieldResume = (handler) => {
    if (typeof handler === 'function') deliverYieldResume = handler
  }
  context.__dshSendOutput = (text) => {
    if (finished || typeof text !== 'string') return
    sendMessage({ type: 'output', text })
  }
  context.__dshSendMedia = (kind, url, detail) => {
    if (finished || (kind !== 'image' && kind !== 'audio') || typeof url !== 'string' || url.length === 0) return
    sendMessage({
      type: 'media',
      kind,
      url,
      ...(kind === 'image' && typeof detail === 'string' && detail.length > 0 ? { detail } : {}),
    })
  }
  context.__dshSendStore = (key, json) => {
    if (finished || typeof key !== 'string' || typeof json !== 'string') return
    sendMessage({ type: 'store', key, json })
  }
  context.__dshSendNotify = (text) => {
    if (finished || typeof text !== 'string') return
    sendMessage({ type: 'notify', text })
  }
  context.__dshSendYield = () => {
    if (finished) return
    sendMessage({ type: 'yield' })
  }
  context.__dshRequestExit = () => {
    finish({ type: 'done', ok: true })
  }
  context.__dshSetTimer = (callback, delay) => {
    if (typeof callback !== 'function') return 0
    const id = nextHostTimerId++
    let safeDelay = Number(delay)
    if (!Number.isFinite(safeDelay) || safeDelay < 0) safeDelay = 0
    if (safeDelay > MAX_TIMER_DELAY_MS) safeDelay = MAX_TIMER_DELAY_MS
    const handle = setTimeout(() => {
      activeHostTimers.delete(id)
      if (finished) return
      try {
        callback()
      } catch (error) {
        if (!finished) finish({ type: 'done', ok: false, error: renderScriptError(error, maxExecMainLine) })
      }
    }, safeDelay)
    activeHostTimers.set(id, handle)
    return id
  }
  context.__dshClearTimer = (id) => {
    const key = Number(id)
    const handle = activeHostTimers.get(key)
    if (handle !== undefined) {
      clearTimeout(handle)
      activeHostTimers.delete(key)
    }
  }
  context.__dshToolsJson = JSON.stringify(Array.isArray(message.tools) ? message.tools : [])
  context.__dshStoreJson = typeof message.storeJson === 'string' ? message.storeJson : '[]'

  try {
    const bootstrap = new vm.Script(BOOTSTRAP_SOURCE, { filename: 'codex-exec-bootstrap.js' })
    bootstrap.runInContext(context)
  } catch (error) {
    finish({ type: 'done', ok: false, error: `bootstrap failed: ${renderScriptError(error)}` })
    return
  }

  const wrapSource = (code) => `(async () => {\n${code}\n})()`
  let script
  try {
    script = new vm.Script(wrapSource(rewriteYieldControlCalls(source)), { filename: 'exec_main.mjs', lineOffset: -1 })
  } catch (error) {
    try {
      script = new vm.Script(wrapSource(source), { filename: 'exec_main.mjs', lineOffset: -1 })
    } catch {
      finish({ type: 'done', ok: false, error: renderScriptError(error, maxExecMainLine) })
      return
    }
  }

  Promise.resolve()
    .then(async () => {
      const promise = script.runInContext(context)
      await promise
      finish({ type: 'done', ok: true })
    })
    .catch((error) => {
      if (error !== null && typeof error === 'object' && error.__dshCodeModeExit === true) {
        finish({ type: 'done', ok: true })
        return
      }
      finish({ type: 'done', ok: false, error: renderScriptError(error, maxExecMainLine) })
    })
}

process.on('unhandledRejection', () => {
  // Codex discards unawaited promises when a cell finishes; do not let one
  // crash the child before the script itself settles.
})

process.on('disconnect', () => {
  if (!finished) {
    finished = true
    for (const handle of activeHostTimers.values()) clearTimeout(handle)
    activeHostTimers.clear()
  }
  process.exit(0)
})

process.on('message', (message) => {
  if (message === null || typeof message !== 'object') return
  if (message.type === 'start') {
    handleStart(message)
  } else if (message.type === 'yield-resume') {
    if (typeof deliverYieldResume === 'function') {
      try { deliverYieldResume() } catch { /* context handler failure */ }
    }
  } else if (message.type === 'tool-result') {
    if (typeof deliverToolResult !== 'function') return
    const response = {
      id: message.id,
      ok: message.ok === true,
      ...(message.ok === true
        ? { value: message.value }
        : {
            error: String(message.error ?? 'Tool call failed'),
            ...(message.stringError === true ? { stringError: true } : {}),
          }),
    }
    let responseJson
    try {
      responseJson = JSON.stringify(response)
    } catch {
      responseJson = JSON.stringify({ id: message.id, ok: false, error: 'Tool result is not JSON-serializable' })
    }
    if (typeof responseJson !== 'string') {
      responseJson = JSON.stringify({ id: message.id, ok: false, error: 'Tool result is not JSON-serializable' })
    }
    try { deliverToolResult(responseJson) } catch { /* context handler failure */ }
  }
})

startParentWatchdog()
sendMessage({ type: 'ready' })
