import { createHash } from "node:crypto"

import { JSDOM } from "jsdom"
import { describe, expect, it } from "vitest"

import {
  generatedRoomAppSrcDoc,
  MAX_GENERATED_APP_BUNDLE_BYTES,
  sha256Base64,
  validateGeneratedRoomAppBundle,
  validateGeneratedRoomAppState,
} from "./generatedRoomApp"

const bundle = {
  version: 1 as const,
  manifest: { title: "Decision matrix", networkOrigins: [] as [] },
  html: "<main><button id=choose>Choose</button><output id=result></output></main>",
  css: "main { font: 16px sans-serif; }",
  js: "document.querySelector('#choose').onclick = () => { document.querySelector('#result').textContent = 'ready' }",
  initialState: { choice: null },
}

describe("generated Task Room App contract", () => {
  it("accepts the bounded V0 bundle and creates an opaque-origin bridge document", () => {
    const result = validateGeneratedRoomAppBundle(bundle)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.bytes).toBeLessThanOrEqual(MAX_GENERATED_APP_BUNDLE_BYTES)

    const srcDoc = generatedRoomAppSrcDoc(result.bundle)
    expect(srcDoc).toContain("connect-src 'none'")
    expect(srcDoc).toContain("sendGeneratedState")
    expect(srcDoc).toContain("observe(capabilityId)")
    expect(srcDoc).toContain("invoke(capabilityId, action, args = {})")
    expect(srcDoc).toContain('type: "capabilityRequest"')
    expect(srcDoc).toContain("event.isTrusted")
    expect(srcDoc).toContain("activeControlClick = false")
    expect(srcDoc).toContain("controlClickExpiry = setTimer")
    expect(srcDoc).not.toContain(
      "queueMicrotask(() => { activeControlClick = false; })"
    )
    expect(srcDoc).toContain("window.free4chat")
    expect(srcDoc).toContain("<main><button id=choose>")
  })

  it("hashes the exact inline scripts into the CSP and rejects markup tags", () => {
    expect(sha256Base64("abc")).toBe(
      "ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0="
    )
    const result = validateGeneratedRoomAppBundle(bundle)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const srcDoc = generatedRoomAppSrcDoc(result.bundle)
    const csp = srcDoc.match(
      /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/
    )?.[1]
    expect(csp).toBeDefined()
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain("base-uri 'none'")
    expect(csp).toContain("form-action 'none'")
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/)
    const scripts = [...srcDoc.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
      (match) => match[1]
    )
    expect(scripts).toHaveLength(2)
    const head = srcDoc.slice(0, srcDoc.indexOf("</head>"))
    expect(head).toContain(`<script>${scripts[0]}</script>`)
    expect(head).toContain('addWinListener("message", onBootstrap, true)')
    expect(head).toContain("uncurry(stopImmediate, event)")
    expect(head).toContain(
      "const uncurry = Function.prototype.call.bind(Function.prototype.call)"
    )
    expect(head).toContain(
      'Object.defineProperty(window, "RTCPeerConnection", { value: undefined, configurable: false, writable: false })'
    )
    for (const script of scripts) {
      const hash = createHash("sha256").update(script, "utf8").digest("base64")
      expect(csp).toContain(`'sha256-${hash}'`)
    }
    expect(csp).toMatch(/script-src 'sha256-[^']+' 'sha256-[^']+';/)
  })

  it("rejects script, meta, and base tags in HTML and CSS while allowing JS comparisons", () => {
    const rejected = [
      { html: "<script>alert(1)</script>" },
      { html: '<meta http-equiv="refresh" content="0">' },
      { html: '<base href="https://example.com/">' },
      { css: "<script>alert(1)</script>" },
      { css: '<meta name="x" content="y">' },
      { css: '<base href="/">' },
    ]
    for (const override of rejected) {
      expect(
        validateGeneratedRoomAppBundle({ ...bundle, ...override })
      ).toEqual({
        ok: false,
        error: "generated_app_bundle_invalid",
      })
    }
    expect(
      validateGeneratedRoomAppBundle({
        ...bundle,
        js: "const ok = 1 < 2 && 2 > 1; window.__ok = ok",
      })
    ).toMatchObject({ ok: true })
  })

  it("rejects style breakout markup, orders the bridge before styles, and normalizes CRLF hashes", () => {
    for (const override of [
      { css: "</style><!--" },
      { css: "<style>main{}</style>" },
      { css: '<link rel="stylesheet" href="https://example.com/x.css">' },
      { html: "</style><!--" },
      { html: "<style>main{}</style>" },
      { html: '<link rel="stylesheet" href="https://example.com/x.css">' },
    ]) {
      expect(
        validateGeneratedRoomAppBundle({ ...bundle, ...override })
      ).toEqual({ ok: false, error: "generated_app_bundle_invalid" })
    }

    const result = validateGeneratedRoomAppBundle({
      ...bundle,
      css: "main {\r\n  color: red;\r\n}",
      js: "const first = 1;\r\nwindow.__first = first;\r\n",
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const srcDoc = generatedRoomAppSrcDoc(result.bundle)
    const head = srcDoc.slice(0, srcDoc.indexOf("</head>"))
    const bridgeIndex = head.indexOf("<script>")
    const styleIndex = head.indexOf("<style>")
    expect(bridgeIndex).toBeGreaterThan(-1)
    expect(styleIndex).toBeGreaterThan(bridgeIndex)
    expect(head).not.toContain("\r")
    const csp = srcDoc.match(
      /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/
    )?.[1]
    const scripts = [...srcDoc.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
      (match) => match[1]
    )
    expect(scripts).toHaveLength(2)
    expect(scripts[1]).toContain("const first = 1;\nwindow.__first = first;\n")
    expect(scripts[1]).not.toContain("\r")
    for (const script of scripts) {
      const hash = createHash("sha256").update(script, "utf8").digest("base64")
      expect(csp).toContain(`'sha256-${hash}'`)
    }

    const unvalidated = generatedRoomAppSrcDoc({
      ...bundle,
      css: "</style><!--",
    })
    expect(unvalidated).toContain("<style><\\/style><!--</style>")
  })

  it("keeps the bridge's MessagePort methods unreachable from bundle prototype patches", () => {
    const result = validateGeneratedRoomAppBundle({
      ...bundle,
      js: `
        window.__patchedPortCalls = [];
        MessagePort.prototype.postMessage = function (message) {
          window.__patchedPortCalls.push({ port: this, message });
        };
      `,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const srcDoc = generatedRoomAppSrcDoc(result.bundle)
    const scripts = [...srcDoc.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    expect(scripts).toHaveLength(2)
    const dom = new JSDOM(srcDoc.replace(/<script>[\s\S]*?<\/script>/g, ""), {
      runScripts: "outside-only",
    })
    class FakeMessagePort {
      _onmessage: ((event: MessageEvent) => void) | null = null
      messages: unknown[] = []
      started = false
      start() {
        this.started = true
      }
      postMessage(message: unknown) {
        this.messages.push(message)
      }
    }
    Object.defineProperties(FakeMessagePort.prototype, {
      onmessage: {
        configurable: true,
        get(this: FakeMessagePort) {
          return this._onmessage
        },
        set(
          this: FakeMessagePort,
          handler: ((event: MessageEvent) => void) | null
        ) {
          this._onmessage = handler
        },
      },
    })
    Object.defineProperty(dom.window, "MessagePort", {
      value: FakeMessagePort,
      configurable: true,
      writable: true,
    })
    dom.window.eval(scripts[0][1])
    dom.window.eval(scripts[1][1])
    const port = new FakeMessagePort()
    dom.window.dispatchEvent(
      new dom.window.MessageEvent("message", {
        data: {
          type: "room-app-bootstrap",
          appInstanceId: "task:0123abcd",
          bundleRevision: 1,
          handshakeToken: "handshake",
        },
        ports: [port as unknown as MessagePort],
        source: dom.window.parent as unknown as MessageEventSource,
      })
    )
    expect(dom.window.eval("window.__patchedPortCalls.length")).toBe(0)
    expect(port.messages).toEqual([
      {
        type: "ready",
        appInstanceId: "task:0123abcd",
        handshakeToken: "handshake",
      },
    ])
    expect(port.started).toBe(true)
    expect(port._onmessage).not.toBeNull()

    dom.window.eval("free4chat.shared.set({ count: 1 })")
    expect(dom.window.eval("window.__patchedPortCalls.length")).toBe(0)
    expect(port.messages).toHaveLength(2)
    expect(port.messages[1]).toMatchObject({
      type: "sendGeneratedState",
      appInstanceId: "task:0123abcd",
      state: { count: 1 },
    })
    dom.window.close()
  })

  it("locks the bootstrap port in the capture phase before bundle listeners run", () => {
    const result = validateGeneratedRoomAppBundle(bundle)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const srcDoc = generatedRoomAppSrcDoc(result.bundle)
    const scripts = [...srcDoc.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    expect(scripts).toHaveLength(2)
    const dom = new JSDOM(srcDoc.replace(/<script>[\s\S]*?<\/script>/g, ""), {
      runScripts: "outside-only",
    })
    dom.window.eval(scripts[0][1])
    const leaked: unknown[] = []
    dom.window.addEventListener("message", (event) => {
      leaked.push((event as MessageEvent).data)
    })
    const posted: Array<Record<string, unknown>> = []
    const port = {
      onmessage: null as ((event: { data: unknown }) => void) | null,
      start() {},
      postMessage(message: Record<string, unknown>) {
        posted.push(message)
      },
    }
    dom.window.dispatchEvent(
      new dom.window.MessageEvent("message", {
        data: {
          type: "room-app-bootstrap",
          appInstanceId: "task:0123abcd",
          bundleRevision: 1,
          handshakeToken: "handshake",
        },
        ports: [port as unknown as MessagePort],
        source: dom.window.parent as unknown as MessageEventSource,
      })
    )
    expect(leaked).toEqual([])
    expect(posted).toEqual([
      {
        type: "ready",
        appInstanceId: "task:0123abcd",
        handshakeToken: "handshake",
      },
    ])
    expect(
      Object.getOwnPropertyDescriptor(dom.window, "RTCPeerConnection")
    ).toMatchObject({
      value: undefined,
      configurable: false,
      writable: false,
    })
    expect(dom.window.eval("typeof RTCPeerConnection")).toBe("undefined")
    dom.window.close()
  })

  it("accepts one operation from a trusted control click across the event microtask boundary", async () => {
    const result = validateGeneratedRoomAppBundle({
      ...bundle,
      js: `
        window.mountObservation = () => free4chat.capabilities.observe("printer_status");
        document.querySelector("#choose").onclick = () => {
          window.clickObservation = free4chat.capabilities.observe("printer_status");
          window.secondClickObservation = free4chat.capabilities.observe("printer_status");
        };
      `,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return

    const srcDoc = generatedRoomAppSrcDoc(result.bundle)
    const scripts = [...srcDoc.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    expect(scripts).toHaveLength(2)
    const dom = new JSDOM(srcDoc.replace(/<script>[\s\S]*?<\/script>/g, ""), {
      runScripts: "outside-only",
    })
    const clickListeners: Array<(event: unknown) => void> = []
    const addEventListener = dom.window.addEventListener.bind(dom.window)
    dom.window.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions
    ) => {
      if (type === "click" && typeof listener === "function")
        clickListeners.push(listener as (event: unknown) => void)
      return addEventListener(type, listener, options)
    }) as typeof dom.window.addEventListener

    const posted: Array<Record<string, unknown>> = []
    const testWindow = dom.window as unknown as Window & {
      mountObservation: () => Promise<unknown>
      clickObservation: Promise<unknown>
      secondClickObservation: Promise<unknown>
    }
    const port = {
      onmessage: null as ((event: { data: unknown }) => void) | null,
      start() {},
      postMessage(message: Record<string, unknown>) {
        posted.push(message)
      },
    }
    dom.window.eval(scripts[0][1])
    dom.window.eval(scripts[1][1])
    dom.window.dispatchEvent(
      new dom.window.MessageEvent("message", {
        data: {
          type: "room-app-bootstrap",
          appInstanceId: "task:0123abcd",
          bundleRevision: 1,
          handshakeToken: "handshake",
        },
        ports: [port as unknown as MessagePort],
        source: dom.window.parent as unknown as MessageEventSource,
      })
    )
    expect(clickListeners).toHaveLength(1)

    const mountResult = await testWindow.mountObservation()
    expect(mountResult).toMatchObject({ ok: false, error: "unauthorized" })

    // Invoke the registered capture listener with a browser-trusted click,
    // then dispatch the actual DOM click so the generated control handler runs
    // in the same event task, before the expiry timer's next task.
    clickListeners[0]({
      isTrusted: true,
      target: dom.window.document.querySelector("#choose"),
    })
    dom.window.document
      .querySelector("#choose")!
      .dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }))
    await Promise.resolve()

    expect(
      posted.filter((message) => message.type === "capabilityRequest")
    ).toHaveLength(1)
    expect(await testWindow.secondClickObservation).toMatchObject({
      ok: false,
      error: "unauthorized",
    })
    expect(testWindow.clickObservation).toBeInstanceOf(dom.window.Promise)
    dom.window.close()
  })

  it("rejects extension fields, network origins, and executable script terminators", () => {
    expect(validateGeneratedRoomAppBundle({ ...bundle, extra: true })).toEqual({
      ok: false,
      error: "generated_app_bundle_invalid",
    })
    expect(
      validateGeneratedRoomAppBundle({
        ...bundle,
        manifest: {
          ...bundle.manifest,
          networkOrigins: ["https://example.com"],
        },
      })
    ).toEqual({ ok: false, error: "generated_app_bundle_invalid" })
    expect(
      validateGeneratedRoomAppBundle({
        ...bundle,
        js: "</script><script>alert(1)",
      })
    ).toEqual({ ok: false, error: "generated_app_bundle_invalid" })
  })

  it("keeps shared state JSON-only and bounded", () => {
    expect(validateGeneratedRoomAppState({ count: 1 })).toMatchObject({
      ok: true,
    })
    expect(validateGeneratedRoomAppState([])).toEqual({
      ok: false,
      error: "generated_app_state_invalid",
    })
    expect(
      validateGeneratedRoomAppState({ text: "x".repeat(16 * 1024) })
    ).toEqual({ ok: false, error: "generated_app_state_invalid" })
  })
})
