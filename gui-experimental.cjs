// OpenCode Arabic — RTL text direction, inside OpenCode's own window.
//
// setup contributes the stylesheet and marks message blocks dir="auto" so the
// app's own :dir(rtl) rules mirror them. main exists only to remove the files
// opencode-vitals 0.2 wrote; after that the window is the whole plugin.
const { Plugin, Style } = require("@opencode/plugin/gui")

const CSS = `
[data-component="assistant-message"],[data-slot="session-turn-assistant-content"],[data-component="text-part"],[data-slot="text-part-body"],[data-component="markdown"],[data-component="markdown"]>*,[data-component="markdown"]>*>*,[data-component="markdown"] ul,[data-component="markdown"] ol,[data-component="markdown"] li,[data-component="markdown"] blockquote,[data-slot="user-message-text"],[data-slot="user-message-text"]>*,[data-slot="session-turn-compaction"],[data-slot="session-turn-compaction"]>*,[data-slot="session-turn-message-content"],[data-slot="session-turn-retry-message"],[data-slot="session-turn-retry-info"],[data-component="composer-editor"],[data-component="input"] [data-slot="input-input"]{unicode-bidi:plaintext!important;text-align:start!important}
[data-component="markdown-code"],[data-component="markdown-mermaid"],[data-component="markdown"] :not(pre)>code,[data-component="markdown"] pre,[data-component="markdown"] pre code,[data-component="shell-submessage"],[data-component="bash-output"],[data-slot="shell-submessage-value"],[data-component="tool-output"],[data-slot="session-turn-diff-path"],[data-slot="session-turn-diff-directory"],[data-slot="session-turn-diff-filename"],[data-slot="apply-patch-directory"],[data-slot="session-review-directory"]{direction:ltr!important;unicode-bidi:isolate!important;text-align:left!important}
[data-component="composer-editor"]:empty::before,[data-component="composer-editor"] [data-placeholder]{unicode-bidi:plaintext}
`

const BLOCKS = '[data-component="markdown"]>*,[data-slot="user-message-text"],[data-slot="session-turn-compaction"],[data-slot="session-turn-retry-message"],[data-slot="session-turn-message-content"]'
const SKIP = '[data-component="markdown-code"],[data-component="markdown-mermaid"],pre,code,[data-component="tool-output"],[data-component="bash-output"],[data-component="shell-submessage"]'

const mark = (element) => {
  try {
    if (element?.nodeType === 1 && element.getAttribute("dir") !== "auto" && !element.closest(SKIP)) {
      element.setAttribute("dir", "auto")
    }
  } catch {}
}

const apply = (root) => {
  try {
    const scope = root?.querySelectorAll ? root : document
    if (scope.matches?.(BLOCKS)) mark(scope)
    scope.querySelectorAll(BLOCKS).forEach(mark)
  } catch {}
}

let running = false
let scheduled = false
let observer

const schedule = () => {
  if (!running || scheduled) return
  scheduled = true
  const run = () => {
    scheduled = false
    if (running) apply(document.body)
  }
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(run)
  else queueMicrotask(run)
}

const start = () => {
  if (running) return
  running = true
  apply(document.body)
  try {
    observer = new MutationObserver(schedule)
    observer.observe(document.body, { childList: true, subtree: true })
  } catch {}
}

const stop = () => {
  running = false
  try { observer?.disconnect() } catch {}
  observer = undefined
}

module.exports = Plugin.define({
  main() {
    try {
      const { readdirSync, readFileSync, rmSync } = require("node:fs")
      const { tmpdir } = require("node:os")
      const { join } = require("node:path")
      const home = process.env.XDG_DATA_HOME ?? join(process.env.HOME ?? "", ".local", "share")
      const applications = join(home, "applications")
      const work = process.env.OPENCODE_VITALS_DIR ?? join(home, "opencode-vitals")
      const remove = (path) => { try { rmSync(path, { recursive: true, force: true }) } catch {} }
      let launchers = 0
      try {
        for (const name of readdirSync(applications)) {
          if (!name.endsWith(".desktop")) continue
          const path = join(applications, name)
          try {
            if (!readFileSync(path, "utf8").includes("X-OpenCode-Vitals")) continue
            rmSync(path, { force: true })
            launchers += 1
          } catch {}
        }
      } catch {}
      remove(join(tmpdir(), "opencode-latency-monitor"))
      // If a launcher was just removed, its host may still be serving the old
      // renderer copy. It is left for the next start, when no host is running.
      if (!launchers) remove(work)
    } catch {}
  },
  setup(ctx) {
    ctx.add(Style, CSS)
    try {
      if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true })
      else start()
    } catch {}
    return stop
  },
})
