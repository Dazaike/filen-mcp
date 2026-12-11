// On-demand public gateway: ChatGPT -> ngrok static domain -> this HTTP server -> Filen (and Beeper).
// Run: node dist/online.js [--read-only]   Stop: Ctrl+C (the tunnel dies with it).
// Routes: /<secret>/mcp/filen (in-process), /<secret>/mcp/gemini (Gemini audio transcription, enabled when gemini-key.txt
// exists) and /<secret>/mcp/beeper (proxy to Beeper Desktop's local MCP,
// enabled when beeper-token.txt exists). Filen can create/move/copy/trash unless --read-only; upload/download are never exposed
// (they read and write the local disk). The random secret in the URL path is the only credential.
import { FilenSDK } from "@filen/sdk"
import { createMcpHandler } from "@modelcontextprotocol/server"
import { toNodeHandler } from "@modelcontextprotocol/node"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import readline from "node:readline"
import { authFile, loadAuth } from "./auth.js"
import { createServer, type ToolMode } from "./server.js"
import { createTranscribeServer, liveHandler } from "./transcribe.js"
import { createGateway } from "./gateway.js"
import { createDownloadLinks } from "./downloads.js"

const args = process.argv.slice(2)
if (args.some(a => a !== "--read-only")) {
	console.error("Usage: node dist/online.js [--read-only]")
	process.exit(2)
}
const mode: ToolMode = args.includes("--read-only") ? "read-only" : "write"

const auth = loadAuth()
if (!auth) {
	console.error(`filen-mcp: not logged in. Run: node ${path.join(import.meta.dirname, "index.js")} login`)
	process.exit(1)
}

// Persistent secret path segment, stored next to auth.json. Delete the file to rotate.
const secretFile = path.join(path.dirname(authFile()), "online-secret.txt")
if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, randomBytes(24).toString("hex"), { mode: 0o600 })
const SECRET = fs.readFileSync(secretFile, "utf8").trim()
const BASE = `/${SECRET}/mcp`

// ngrok static domain (free: https://dashboard.ngrok.com/domains), stored next to auth.json.
const domainFile = path.join(path.dirname(authFile()), "ngrok-domain.txt")
if (!fs.existsSync(domainFile)) {
	console.error(`filen-mcp: no ngrok domain. Put your static domain (e.g. name.ngrok-free.dev) in ${domainFile}`)
	process.exit(1)
}
const DOMAIN = fs.readFileSync(domainFile, "utf8").trim().replace(/^https?:\/\//, "")

// Optional Beeper Desktop MCP (Settings -> Integrations -> Approved connections); prefer a read-only token.
const beeperTokenFile = path.join(path.dirname(authFile()), "beeper-token.txt")
const BEEPER_TOKEN = fs.existsSync(beeperTokenFile) ? fs.readFileSync(beeperTokenFile, "utf8").trim() : ""
const BEEPER = new URL(process.env.BEEPER_URL || "http://127.0.0.1:23373/v0/mcp")

// Optional Gemini API key (free tier: key from a Google Cloud project with no billing account) for audio transcription.
const geminiKeyFile = path.join(path.dirname(authFile()), "gemini-key.txt")
const GEMINI_KEY = fs.existsSync(geminiKeyFile) ? fs.readFileSync(geminiKeyFile, "utf8").trim() : ""

const sdk = new FilenSDK({
	...auth,
	metadataCache: true,
	connectToSocket: true,
	tmpPath: path.join(os.tmpdir(), "filen-mcp")
})
const downloads = createDownloadLinks(sdk, `https://${DOMAIN}`)
const mcp = toNodeHandler(createMcpHandler(() => createServer(sdk, mode, downloads)), { onerror: e => console.error("mcp error:", e.message) })
const gemini = GEMINI_KEY
	? toNodeHandler(createMcpHandler(() => createTranscribeServer(GEMINI_KEY, `https://${DOMAIN}`)), { onerror: e => console.error("mcp error:", e.message) })
	: undefined

const PORT = Number(process.env.PORT || 8788)
const server = createGateway({
	base: BASE,
	secret: SECRET,
	filen: mcp,
	gemini,
	live: GEMINI_KEY ? liveHandler : undefined,
	downloads,
	beeper: BEEPER_TOKEN ? { url: BEEPER, token: BEEPER_TOKEN } : undefined
})

server.listen(PORT, "127.0.0.1", () => {
	const ngrokBin = [process.env.NGROK, path.join(process.env.LOCALAPPDATA ?? "", "ngrok", "ngrok.exe")].find(p => p && fs.existsSync(p)) || "ngrok"
	const tunnel = spawn(ngrokBin, ["http", `--url=https://${DOMAIN}`, String(PORT), "--log=stdout", "--log-format=json"], {
		stdio: ["ignore", "pipe", "ignore"]
	})
	tunnel.on("error", e => {
		console.error(`Cannot start ngrok (${e.message}). Download: https://ngrok.com/download`)
		process.exit(1)
	})
	readline.createInterface({ input: tunnel.stdout }).on("line", line => {
		let log: { lvl?: string; msg?: string; err?: string }
		try {
			log = JSON.parse(line)
		} catch {
			return
		}
		if (log.lvl === "eror" || log.lvl === "crit") console.error(`ngrok: ${log.err ?? log.msg}`)
		else if (log.msg === "started tunnel") {
			console.log(`Filen mode: ${mode} (${mode === "read-only" ? "no create/move/copy/trash" : "can create, move, copy and trash; never permanent delete"})`)
			console.log(`Tunnel up: https://${DOMAIN} (routes: filen${BEEPER_TOKEN ? ", beeper" : ""}${GEMINI_KEY ? ", gemini" : ""})`)
			// The full URLs contain the secret: print them only to an interactive terminal, never into a redirected log file.
			if (process.stdout.isTTY) {
				console.log(
					`\nConnector URLs (paste into ChatGPT, auth = none):\n\n  filen:  https://${DOMAIN}${BASE}/filen` +
						(BEEPER_TOKEN ? `\n  beeper: https://${DOMAIN}${BASE}/beeper` : "") +
						(GEMINI_KEY ? `\n  gemini: https://${DOMAIN}${BASE}/gemini` : "") +
						"\n\nCtrl+C to stop."
				)
			}
		}
	})
	tunnel.on("exit", code => process.exit(code ?? 0))
	process.on("SIGINT", () => {
		tunnel.kill()
		process.exit(0)
	})
	process.on("exit", () => tunnel.kill())
})
