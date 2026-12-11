// Live transcript panel shown inline in ChatGPT (MCP Apps UI resource). It receives { liveUrl } from the
// start tool's structuredContent, then polls that URL (CORS-open, unguessable job id) and renders text as it arrives.
export const WIDGET_URI = "ui://widget/gemini-live-v1.html"

export const WIDGET_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{--bg:#fff;--fg:#1a1a1a;--muted:#6b6b6b;--line:#e3e3e3;--panel:#f6f6f6;--ts:#2f6fdd;--snd:#b26a00;--ok:#1f9d55;--err:#d93025}
:root[data-theme=dark]{--bg:#212121;--fg:#ececec;--muted:#9b9b9b;--line:#3a3a3a;--panel:#171717;--ts:#7aa7ff;--snd:#f0b45b;--ok:#3fb950;--err:#ff6b61}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:13px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
#head{display:flex;align-items:center;gap:8px;padding:8px 12px;border-bottom:1px solid var(--line)}
#dot{width:8px;height:8px;border-radius:50%;background:var(--muted);flex:none}
#dot.run{background:var(--ts);animation:p 1s ease-in-out infinite}
#dot.done{background:var(--ok)}#dot.error{background:var(--err)}
@keyframes p{50%{opacity:.25}}
@media (prefers-reduced-motion:reduce){#dot.run{animation:none}}
#state{font-weight:600}#meta{color:var(--muted);flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
button{font:inherit;color:var(--fg);background:transparent;border:1px solid var(--line);border-radius:6px;padding:2px 10px;cursor:pointer}
button:hover{background:var(--panel)}
#box{height:300px;overflow:auto;padding:10px 12px;background:var(--panel);font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12.5px}
.l{white-space:pre-wrap;word-break:break-word}
.t{color:var(--ts)}.s{font-weight:600}.snd{color:var(--snd);font-style:italic}
#err{display:none;padding:8px 12px;color:var(--err);border-top:1px solid var(--line)}
</style></head><body>
<div id="head"><span id="dot"></span><span id="state">Waiting for the transcription to start</span><span id="meta"></span><button id="copy" hidden>Copy</button></div>
<div id="box" role="log" aria-live="off"></div>
<div id="err"></div>
<script>
(function () {
  var $ = function (id) { return document.getElementById(id) }
  var box = $("box"), text = "", from = 0, liveUrl = "", started = false, final = false, fails = 0, lastStatus = "running", model = "", elapsed = 0
  function theme() { var t = window.openai && window.openai.theme; document.documentElement.dataset.theme = t || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light") }
  theme()
  function fmt(ms) { var s = Math.floor(ms / 1000); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0") }
  function line(s) {
    var d = document.createElement("div"); d.className = "l"
    var m = /^(\\s*\\[[0-9:]+\\])(\\s*)(.*)$/.exec(s)
    var rest = s
    if (m) { var ts = document.createElement("span"); ts.className = "t"; ts.textContent = m[1] + m[2]; d.appendChild(ts); rest = m[3] }
    if (/^\\[sound:/i.test(rest)) { d.classList.add("snd"); d.appendChild(document.createTextNode(rest)); return d }
    var sp = /^(Speaker [^:]{1,12}:)(.*)$/.exec(rest)
    if (sp) { var b = document.createElement("span"); b.className = "s"; b.textContent = sp[1]; d.appendChild(b); d.appendChild(document.createTextNode(sp[2])) }
    else d.appendChild(document.createTextNode(rest))
    return d
  }
  function render() {
    var near = box.scrollHeight - box.scrollTop - box.clientHeight < 40
    var frag = document.createDocumentFragment()
    text.split("\\n").forEach(function (l) { frag.appendChild(line(l)) })
    box.replaceChildren(frag)
    if (near) box.scrollTop = box.scrollHeight
  }
  function header() {
    var dot = $("dot"), state = $("state"), meta = $("meta")
    var n = text ? text.split("\\n").filter(Boolean).length : 0
    dot.className = lastStatus === "running" ? "run" : lastStatus
    if (lastStatus === "running") { state.textContent = "Transcribing…"; meta.textContent = fmt(elapsed) + (model ? " · " + model : "") + (n ? " · " + n + " lines" : "") }
    else if (lastStatus === "done") { state.textContent = "Done"; meta.textContent = fmt(elapsed) + (model ? " · " + model : "") + " · " + n + " lines"; $("copy").hidden = false }
    else { state.textContent = "Failed"; meta.textContent = n ? "partial transcript kept" : ""; if (n) $("copy").hidden = false }
  }
  async function poll() {
    try {
      var r = await fetch(liveUrl + "?from=" + from, { cache: "no-store", headers: { "ngrok-skip-browser-warning": "1" } })
      var j = await r.json()
      fails = 0
      if (j.status === "missing") { lastStatus = "error"; $("err").style.display = "block"; $("err").textContent = "This transcription is no longer available (the gateway restarted or it expired)."; final = true }
      else {
        if (j.text) { text += j.text; render() }
        from = j.next; lastStatus = j.status; model = j.model || model; elapsed = j.elapsedMs || elapsed
        if (j.status === "error") { $("err").style.display = "block"; $("err").textContent = j.error || "Transcription failed." }
        if (j.status !== "running") final = true
      }
      header()
    } catch (e) {
      if (++fails >= 8) { lastStatus = "error"; $("err").style.display = "block"; $("err").textContent = "Lost connection to the gateway."; header(); final = true }
    }
    if (!final) setTimeout(poll, 800)
  }
  function begin(out) {
    if (started || !out || !out.liveUrl) return
    started = true; liveUrl = out.liveUrl; poll()
  }
  $("copy").onclick = function () { navigator.clipboard && navigator.clipboard.writeText(text) }

  // MCP Apps bridge: handshake, then wait for the tool result.
  var rid = 0, pending = {}
  function rpc(method, params) { return new Promise(function (res) { var id = ++rid; pending[id] = res; parent.postMessage({ jsonrpc: "2.0", id: id, method: method, params: params }, "*") }) }
  addEventListener("message", function (e) {
    var m = e.data
    if (!m || m.jsonrpc !== "2.0") return
    if (m.id != null && !m.method) { if (pending[m.id]) { pending[m.id](m); delete pending[m.id] } return }
    if (m.method === "ui/notifications/tool-result") begin(m.params && m.params.structuredContent)
  })
  rpc("ui/initialize", { protocolVersion: "2026-01-26", appInfo: { name: "gemini-live", version: "0.1.0" }, appCapabilities: {} })
    .then(function () { parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} }, "*") })
  // ChatGPT compatibility alias.
  if (window.openai) begin(window.openai.toolOutput)
  addEventListener("openai:set_globals", function () { theme(); begin(window.openai && window.openai.toolOutput) })
})()
</script></body></html>`
