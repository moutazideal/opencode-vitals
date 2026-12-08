import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import vm from "node:vm"

const ROOT = new URL("..", import.meta.url)
const read = (name) => readFileSync(new URL(name, ROOT), "utf8")
const Style = Symbol("style")

class FakeObserver {
  static instances = []
  constructor(callback) {
    this.callback = callback
    this.observed = null
    this.disconnected = false
    FakeObserver.instances.push(this)
  }
  observe(target, options) {
    this.observed = { target, options }
  }
  disconnect() {
    this.disconnected = true
  }
}

function load({ document, process = { env: {} }, require: custom } = {}) {
  const sandbox = {
    module: { exports: {} },
    exports: {},
    process,
    document,
    MutationObserver: FakeObserver,
    requestAnimationFrame: (run) => {
      run()
      return 1
    },
    queueMicrotask,
    require: custom ?? ((id) => {
      assert.equal(id, "@opencode/plugin/gui")
      return { Plugin: { define: (definition) => definition }, Style }
    }),
  }
  vm.runInNewContext(read("gui-experimental.cjs"), sandbox, { filename: "gui-experimental.cjs" })
  return sandbox.module.exports
}

test("the package is one GUI file and nothing else", () => {
  const manifest = JSON.parse(read("package.json"))
  assert.equal(manifest.name, "opencode-vitals")
  assert.deepEqual(manifest.exports, { "./gui-experimental": "./gui-experimental.cjs" })
  assert.equal(manifest.main, undefined)
  assert.deepEqual(manifest.files, ["gui-experimental.cjs", "README.md", "LICENSE"])
  assert.ok(existsSync(new URL("gui-experimental.cjs", ROOT)))
  for (const gone of ["index.js", "readout.mjs", "host.mjs", "renderer", "docs", "scripts"]) {
    assert.ok(!existsSync(new URL(gone, ROOT)), `${gone} should be gone`)
  }
})

test("setup contributes the Arabic stylesheet and chooses direction from content", () => {
  const element = (text, closest = () => null) => ({
    nodeType: 1,
    textContent: text,
    attributes: new Map(),
    closest,
    getAttribute(name) {
      return this.attributes.get(name) ?? null
    },
    setAttribute(name, value) {
      this.attributes.set(name, value)
    },
    matches: () => false,
  })
  const arabic = element("الحساس على GPIO14 — صح؟")
  const latinFirst = element("ESP GPIO أي — للريلاي GPIO؟")
  const english = element("This is a test كلمة")
  const latinOnly = element("ESP32 GPIO14")
  const code = element("ESP GPIO أي — للريلاي GPIO؟", () => ({ tagName: "PRE" }))
  const body = {
    nodeType: 1,
    querySelectorAll: () => [arabic, latinFirst, english, latinOnly, code],
    matches: () => false,
  }
  const definition = load({
    document: { readyState: "complete", body, addEventListener: () => {} },
  })

  let css = null
  const cleanup = definition.setup({
    add: (registry, value) => {
      assert.equal(registry, Style)
      css = value
    },
  })

  assert.equal(typeof cleanup, "function")
  assert.ok(css.includes("unicode-bidi:normal!important"))
  assert.ok(css.includes("unicode-bidi:plaintext!important"))
  assert.ok(css.includes("text-align:start!important"))
  assert.ok(css.includes("direction:ltr!important"))
  assert.ok(css.includes('[data-slot="user-message-text"]'))
  assert.ok(css.includes('[data-component="composer-editor"]'))
  assert.ok(css.includes('[data-component="markdown-code"]'))
  assert.equal(arabic.getAttribute("dir"), "rtl")
  assert.equal(latinFirst.getAttribute("dir"), "rtl")
  assert.equal(english.getAttribute("dir"), "ltr")
  assert.equal(latinOnly.getAttribute("dir"), "ltr")
  assert.equal(code.getAttribute("dir"), null)
  assert.equal(FakeObserver.instances.length, 1)
  assert.equal(FakeObserver.instances[0].observed.options.subtree, true)
  assert.equal(FakeObserver.instances[0].observed.options.characterData, true)

  cleanup()
  assert.equal(FakeObserver.instances[0].disconnected, true)
})

test("main removes the old launcher and the old renderer copy", () => {
  const root = mkdtempSync(join(tmpdir(), "opencode-rtl-"))
  const applications = join(root, "applications")
  const work = join(root, "opencode-vitals")
  const temp = join(root, "tmp")
  mkdirSync(applications, { recursive: true })
  mkdirSync(join(work, "renderer"), { recursive: true })
  mkdirSync(join(temp, "opencode-latency-monitor"), { recursive: true })
  writeFileSync(join(applications, "ai.opencode.desktop.desktop"), "[Desktop Entry]\nX-OpenCode-Vitals=readout\n")
  writeFileSync(join(applications, "someone-else.desktop"), "[Desktop Entry]\nName=Other\n")
  writeFileSync(join(work, "renderer", "index.html"), "old copy")
  writeFileSync(join(temp, "opencode-latency-monitor", "session-totals.json"), "{}")

  const fs = { readdirSync, readFileSync, rmSync }
  const path = { join }
  const definition = load({
    process: { env: { XDG_DATA_HOME: root } },
    require: (id) => {
      if (id === "@opencode/plugin/gui") return { Plugin: { define: (item) => item }, Style }
      if (id === "node:fs") return fs
      if (id === "node:os") return { tmpdir: () => temp }
      if (id === "node:path") return path
      throw new Error(`unexpected module: ${id}`)
    },
  })

  try {
    definition.main()
    assert.equal(existsSync(join(applications, "ai.opencode.desktop.desktop")), false)
    assert.equal(existsSync(join(applications, "someone-else.desktop")), true)
    assert.equal(existsSync(work), true)
    assert.equal(existsSync(join(temp, "opencode-latency-monitor")), false)

    definition.main()
    assert.equal(existsSync(work), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
