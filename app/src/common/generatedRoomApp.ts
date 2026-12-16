/**
 * The deliberately small wire contract for an Agent-generated Task Room App.
 * This is an internal V0 contract, not a public SDK or package format.
 */

export const GENERATED_ROOM_APP_VERSION = 1 as const
export const MAX_GENERATED_APPS_PER_ROOM = 4
export const MAX_GENERATED_APP_BUNDLE_BYTES = 48 * 1024
export const MAX_GENERATED_APP_STATE_BYTES = 16 * 1024
export const MAX_GENERATED_APP_UPDATE_BYTES = 4 * 1024
// Generated state writes are more expensive than ordinary App messages because
// every accepted update persists and broadcasts the Room snapshot.
export const GENERATED_APP_STATE_WINDOW_MS = 10 * 1000
export const GENERATED_APP_STATE_MAX_MUTATIONS_PER_WINDOW = 40
export const GENERATED_APP_STATE_MAX_BYTES_PER_WINDOW = 64 * 1024
export const GENERATED_APP_CHUNK_SIZE = 16 * 1024

const MAX_TITLE_LENGTH = 80
const MAX_HTML_LENGTH = 20 * 1024
const MAX_CSS_LENGTH = 12 * 1024
const MAX_JS_LENGTH = 32 * 1024
const SAFE_TITLE = /^[^<>\u0000-\u001f\u007f]+$/

export interface GeneratedRoomAppBundle {
  version: typeof GENERATED_ROOM_APP_VERSION
  manifest: {
    title: string
    networkOrigins: []
  }
  html: string
  css: string
  js: string
  initialState: Record<string, unknown>
}

export interface GeneratedRoomAppPublication {
  appInstanceId: string
  taskRequestId: string
  title: string
  bundleBytes: number
  /** Replaceable application bundle revision; stateRevision is separate. */
  bundleRevision: number
  stateRevision: number
  createdAt: number
  updatedAt: number
}

export interface GeneratedRoomAppDocument {
  publication: GeneratedRoomAppPublication
  bundle: GeneratedRoomAppBundle
  state: Record<string, unknown>
}

export type GeneratedRoomAppValidation =
  | { ok: true; bundle: GeneratedRoomAppBundle; bytes: number }
  | { ok: false; error: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]) {
  const actual = Object.keys(value).sort()
  const expected = [...keys].sort()
  return (
    actual.length === expected.length &&
    actual.every((key, index) => key === expected[index])
  )
}

function serializedBytes(value: unknown): number | null {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength
  } catch {
    return null
  }
}

function safeJsonObject(
  value: unknown,
  maxBytes: number
): value is Record<string, unknown> {
  if (!isRecord(value)) return false
  const bytes = serializedBytes(value)
  return bytes !== null && bytes <= maxBytes
}

const UNSAFE_SOURCE =
  /\u0000|<\/script|<iframe\b|<object\b|<embed\b|javascript:/i
const UNSAFE_MARKUP_SOURCE =
  /\u0000|<\/script|<\/style|<script\b|<style\b|<meta\b|<base\b|<link\b|<iframe\b|<object\b|<embed\b|javascript:/i

function safeSource(
  value: unknown,
  maxLength: number,
  markup = false
): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLength &&
    !(markup ? UNSAFE_MARKUP_SOURCE : UNSAFE_SOURCE).test(value)
  )
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

const SHA256_BASE64 =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

function base64FromBytes(bytes: Uint8Array): string {
  let encoded = ""
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index]
    const hasB = index + 1 < bytes.length
    const hasC = index + 2 < bytes.length
    const b = hasB ? bytes[index + 1] : 0
    const c = hasC ? bytes[index + 2] : 0
    const triple = (a << 16) | (b << 8) | c
    encoded += SHA256_BASE64[(triple >>> 18) & 63]
    encoded += SHA256_BASE64[(triple >>> 12) & 63]
    encoded += hasB ? SHA256_BASE64[(triple >>> 6) & 63] : "="
    encoded += hasC ? SHA256_BASE64[triple & 63] : "="
  }
  return encoded
}

/**
 * Synchronous UTF-8 SHA-256 -> Base64 for the generated iframe CSP. This runs
 * in the browser client bundle, so it stays dependency-free and pure JS.
 */
export function sha256Base64(value: string): string {
  const data = new TextEncoder().encode(value)
  const bitLength = data.length * 8
  const paddedLength = Math.ceil((data.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLength)
  padded.set(data)
  padded[data.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false)
  view.setUint32(paddedLength - 4, bitLength >>> 0, false)
  const hash = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
    0x1f83d9ab, 0x5be0cd19,
  ])
  const words = new Uint32Array(64)
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index++)
      words[index] = view.getUint32(offset + index * 4, false)
    for (let index = 16; index < 64; index++) {
      const x = words[index - 15]
      const y = words[index - 2]
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3)
      const s1 =
        ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10)
      words[index] = (words[index - 16] + s0 + words[index - 7] + s1) >>> 0
    }
    let a = hash[0]
    let b = hash[1]
    let c = hash[2]
    let d = hash[3]
    let e = hash[4]
    let f = hash[5]
    let g = hash[6]
    let h = hash[7]
    for (let index = 0; index < 64; index++) {
      const s1 =
        ((e >>> 6) | (e << 26)) ^
        ((e >>> 11) | (e << 21)) ^
        ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + s1 + ch + SHA256_K[index] + words[index]) >>> 0
      const s0 =
        ((a >>> 2) | (a << 30)) ^
        ((a >>> 13) | (a << 19)) ^
        ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (s0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    hash[0] = (hash[0] + a) >>> 0
    hash[1] = (hash[1] + b) >>> 0
    hash[2] = (hash[2] + c) >>> 0
    hash[3] = (hash[3] + d) >>> 0
    hash[4] = (hash[4] + e) >>> 0
    hash[5] = (hash[5] + f) >>> 0
    hash[6] = (hash[6] + g) >>> 0
    hash[7] = (hash[7] + h) >>> 0
  }
  const digest = new Uint8Array(32)
  const digestView = new DataView(digest.buffer)
  for (let index = 0; index < 8; index++)
    digestView.setUint32(index * 4, hash[index], false)
  return base64FromBytes(digest)
}

export function validateGeneratedRoomAppBundle(
  value: unknown
): GeneratedRoomAppValidation {
  if (!isRecord(value))
    return { ok: false, error: "generated_app_bundle_object" }
  if (
    !hasOnlyKeys(value, [
      "version",
      "manifest",
      "html",
      "css",
      "js",
      "initialState",
    ]) ||
    value.version !== GENERATED_ROOM_APP_VERSION ||
    !isRecord(value.manifest) ||
    !hasOnlyKeys(value.manifest, ["title", "networkOrigins"]) ||
    typeof value.manifest.title !== "string" ||
    value.manifest.title.length === 0 ||
    value.manifest.title.length > MAX_TITLE_LENGTH ||
    !SAFE_TITLE.test(value.manifest.title) ||
    !Array.isArray(value.manifest.networkOrigins) ||
    value.manifest.networkOrigins.length !== 0 ||
    !safeSource(value.html, MAX_HTML_LENGTH, true) ||
    !safeSource(value.css, MAX_CSS_LENGTH, true) ||
    !safeSource(value.js, MAX_JS_LENGTH) ||
    !safeJsonObject(value.initialState, MAX_GENERATED_APP_STATE_BYTES)
  )
    return { ok: false, error: "generated_app_bundle_invalid" }

  const bytes = serializedBytes(value)
  if (bytes === null || bytes > MAX_GENERATED_APP_BUNDLE_BYTES)
    return { ok: false, error: "generated_app_bundle_too_large" }

  return {
    ok: true,
    bytes,
    bundle: value as unknown as GeneratedRoomAppBundle,
  }
}

export function validateGeneratedRoomAppState(
  value: unknown
):
  | { ok: true; state: Record<string, unknown>; bytes: number }
  | { ok: false; error: string } {
  if (!safeJsonObject(value, MAX_GENERATED_APP_STATE_BYTES))
    return { ok: false, error: "generated_app_state_invalid" }
  const bytes = serializedBytes(value)
  if (bytes === null || bytes > MAX_GENERATED_APP_STATE_BYTES)
    return { ok: false, error: "generated_app_state_too_large" }
  return { ok: true, state: value, bytes }
}

/**
 * Build the opaque-origin document used by the strict generated iframe. The
 * host bridge is the only way the generated business code can reach Room
 * capabilities; CSP also makes accidental native networking fail closed.
 */
export function generatedRoomAppSrcDoc(bundle: GeneratedRoomAppBundle): string {
  const bridge = `
    (() => {
      const addWinListener = window.addEventListener.bind(window);
      const removeWinListener = window.removeEventListener.bind(window);
      const parentWin = window.parent;
      const uncurry = Function.prototype.call.bind(Function.prototype.call);
      const getDescriptor = Object.getOwnPropertyDescriptor;
      const eventProto = Event.prototype;
      const messageEventProto = MessageEvent.prototype;
      const stopImmediate = getDescriptor(eventProto, "stopImmediatePropagation").value;
      const eventTargetGetter = getDescriptor(eventProto, "target").get;
      const eventIsTrustedDescriptor = getDescriptor(eventProto, "isTrusted");
      const eventIsTrustedGetter = eventIsTrustedDescriptor && eventIsTrustedDescriptor.get;
      const messageEventSourceGetter = getDescriptor(messageEventProto, "source").get;
      const messageEventDataGetter = getDescriptor(messageEventProto, "data").get;
      const messageEventPortsGetter = getDescriptor(messageEventProto, "ports").get;
      const MessagePortCtor = typeof MessagePort === "function" ? MessagePort : null;
      const messagePortProto = MessagePortCtor && MessagePortCtor.prototype;
      const portPostMessageDescriptor = messagePortProto && getDescriptor(messagePortProto, "postMessage");
      const portPostMessageFn = portPostMessageDescriptor && portPostMessageDescriptor.value;
      const portStartDescriptor = messagePortProto && getDescriptor(messagePortProto, "start");
      const portStartFn = portStartDescriptor && portStartDescriptor.value;
      const portOnMessageDescriptor = messagePortProto && getDescriptor(messagePortProto, "onmessage");
      const portOnMessageSetter = portOnMessageDescriptor && portOnMessageDescriptor.set;
      const mapProto = Map.prototype;
      const mapGet = getDescriptor(mapProto, "get").value;
      const mapSet = getDescriptor(mapProto, "set").value;
      const mapDelete = getDescriptor(mapProto, "delete").value;
      const mapSizeGetter = getDescriptor(mapProto, "size").get;
      const setProto = Set.prototype;
      const setHas = getDescriptor(setProto, "has").value;
      const setAdd = getDescriptor(setProto, "add").value;
      const setDelete = getDescriptor(setProto, "delete").value;
      const MapCtor = Map;
      const SetCtor = Set;
      const PromiseCtor = Promise;
      const ElementCtor = Element;
      const closestFn = Element.prototype.closest;
      const setTimer = window.setTimeout.bind(window);
      const clearTimer = window.clearTimeout.bind(window);
      try {
        Object.defineProperty(window, "RTCPeerConnection", { value: undefined, configurable: false, writable: false });
        Object.defineProperty(window, "webkitRTCPeerConnection", { value: undefined, configurable: false, writable: false });
      } catch {}
      function readEventTarget(event) {
        try { return uncurry(eventTargetGetter, event); } catch { return event.target; }
      }
      function readEventIsTrusted(event) {
        if (!eventIsTrustedGetter) return event.isTrusted;
        try { return uncurry(eventIsTrustedGetter, event); } catch { return event.isTrusted; }
      }
      function readMessageEventSource(event) {
        try { return uncurry(messageEventSourceGetter, event); } catch { return event.source; }
      }
      function readMessageEventData(event) {
        try { return uncurry(messageEventDataGetter, event); } catch { return event.data; }
      }
      function readMessageEventPorts(event) {
        try { return uncurry(messageEventPortsGetter, event); } catch { return event.ports; }
      }
      function postToPort(target, message) {
        if (portPostMessageFn) uncurry(portPostMessageFn, target, message);
        else target.postMessage(message);
      }
      function startPort(target) {
        if (portStartFn) uncurry(portStartFn, target);
        else target.start();
      }
      function setPortOnMessage(target, handler) {
        if (portOnMessageSetter) uncurry(portOnMessageSetter, target, handler);
        else target.onmessage = handler;
      }
      let port = null;
      let appInstanceId = "";
      let bundleRevision = 0;
      let nextCapabilityRequest = 0;
      let revision = 0;
      let sharedState = {};
      let activeControlClick = false;
      let controlClickExpiry = null;
      const pendingCapabilityLimit = 4;
      const capabilityTimeoutMs = 10000;
      const pendingCapabilities = new MapCtor();
      const sharedListeners = new SetCtor();
      const participantListeners = new SetCtor();
      const api = {
        app: { get appInstanceId() { return appInstanceId; } },
        self: null,
        participants: [],
        events: {
          onSharedChange(listener) { if (typeof listener === "function") uncurry(setAdd, sharedListeners, listener); return () => uncurry(setDelete, sharedListeners, listener); },
          onParticipants(listener) { if (typeof listener === "function") uncurry(setAdd, participantListeners, listener); return () => uncurry(setDelete, participantListeners, listener); }
        },
        shared: {
          get() { return sharedState; },
          get revision() { return revision; },
          set(next) {
            if (!port || !next || typeof next !== "object" || Array.isArray(next)) return false;
            postToPort(port, { type: "sendGeneratedState", appInstanceId, expectedRevision: revision, state: next });
            return true;
          }
        },
        capabilities: {
          observe(capabilityId) { return requestCapability(capabilityId, "observe"); },
          invoke(capabilityId, action, args = {}) { return requestCapability(capabilityId, "invoke", action, args); }
        }
      };
      function requestCapability(capabilityId, operation, action, args) {
        if (!port) return PromiseCtor.resolve({ ok: false, error: "unavailable" });
        if (!activeControlClick) return PromiseCtor.resolve({ ok: false, error: "unauthorized" });
        activeControlClick = false;
        if (controlClickExpiry !== null) clearTimer(controlClickExpiry);
        controlClickExpiry = null;
        if (uncurry(mapSizeGetter, pendingCapabilities) >= pendingCapabilityLimit)
          return PromiseCtor.resolve({ ok: false, error: "busy" });
        const requestId = "cap-" + (++nextCapabilityRequest).toString(36) + "-" + Math.random().toString(36).slice(2, 10);
        return new PromiseCtor((resolve) => {
          const timeout = setTimer(() => {
            uncurry(mapDelete, pendingCapabilities, requestId);
            resolve({ type: "runtime-capability-result", requestId, ok: false, error: "timeout" });
          }, capabilityTimeoutMs);
          uncurry(mapSet, pendingCapabilities, requestId, (result) => {
            clearTimer(timeout);
            resolve(result);
          });
          postToPort(port, { type: "capabilityRequest", appInstanceId, bundleRevision, requestId, capabilityId, operation, ...(action === undefined ? {} : { action }), ...(args === undefined ? {} : { args }) });
        });
      }
      addWinListener("click", (event) => {
        const target = readEventTarget(event);
        if (!readEventIsTrusted(event) || !(target instanceof ElementCtor) || !uncurry(closestFn, target, "button, input, select, textarea, a[href], [role='button']")) return;
        if (controlClickExpiry !== null) clearTimer(controlClickExpiry);
        activeControlClick = true;
        controlClickExpiry = setTimer(() => {
          activeControlClick = false;
          controlClickExpiry = null;
        }, 0);
      }, true);
      window.free4chat = api;
      function onBootstrap(event) {
        if (readMessageEventSource(event) !== parentWin) return;
        const message = readMessageEventData(event);
        const ports = readMessageEventPorts(event);
        const transferred = ports && ports[0];
        if (!message || message.type !== "room-app-bootstrap" || !transferred) return;
        uncurry(stopImmediate, event);
        removeWinListener("message", onBootstrap, true);
        appInstanceId = message.appInstanceId;
        bundleRevision = message.bundleRevision;
        port = transferred;
        setPortOnMessage(port, (incoming) => {
          const value = readMessageEventData(incoming);
          if (!value || value.appInstanceId !== appInstanceId) return;
          if (value.type === "ready") {
            api.self = value.self;
            api.participants = value.participants || [];
            if (value.shared) { sharedState = value.shared.state || {}; revision = value.shared.revision || 0; }
            for (const listener of participantListeners) listener(api.participants);
            for (const listener of sharedListeners) listener(sharedState, revision, value.shared && value.shared.sourceParticipantId);
            return;
          }
          if (value.type === "capability_result") {
            const resolve = uncurry(mapGet, pendingCapabilities, value.requestId);
            if (!resolve) return;
            uncurry(mapDelete, pendingCapabilities, value.requestId);
            resolve(value.result);
            return;
          }
          if (value.type === "shared_state") {
            sharedState = value.state || {};
            revision = value.revision || 0;
            for (const listener of sharedListeners) listener(sharedState, revision, value.sourceParticipantId);
            return;
          }
          if (value.type === "participant_join" || value.type === "participant_leave") {
            api.participants = value.type === "participant_join"
              ? [...api.participants.filter((p) => p.participantId !== value.participant.participantId), value.participant]
              : api.participants.filter((p) => p.participantId !== value.participant.participantId);
            for (const listener of participantListeners) listener(api.participants);
          }
        });
        startPort(port);
        postToPort(port, { type: "ready", appInstanceId, handshakeToken: message.handshakeToken });
      }
      addWinListener("message", onBootstrap, true);
    })();
  `
  const script = (source: string) =>
    source.replace(/\r\n?/g, "\n").replace(/<\/script/gi, "<\\/script")
  const bridgeScript = script(bridge)
  const bundleScript = script(bundle.js)
  const cssContent = script(bundle.css).replace(/<\/style/gi, "<\\/style")
  const bridgeHash = sha256Base64(bridgeScript)
  const bundleHash = sha256Base64(bundleScript)
  const csp = `default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; script-src 'sha256-${bridgeHash}' 'sha256-${bundleHash}'; connect-src 'none'; img-src data:;`
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><script>${bridgeScript}</script><style>${cssContent}</style></head><body>${script(
    bundle.html
  )}<script>${bundleScript}</script></body></html>`
}
