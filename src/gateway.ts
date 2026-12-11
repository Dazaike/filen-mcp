import http from "node:http"
import type { DownloadLinks } from "./downloads.js"

// HTTP front for the public tunnel: routes /<base>/filen and /<base>/gemini (in-process MCP handlers) and /<base>/beeper
// (reverse proxy to Beeper Desktop), and logs every JSON-RPC exchange: method, tool name, arguments, outcome.

type Rpc = {
	id?: string | number | null
	method?: string
	params?: { name?: string; arguments?: unknown; clientInfo?: { name?: string; version?: string } }
	result?: { isError?: boolean; content?: { type?: string; text?: string }[]; tools?: unknown[] }
	error?: { message?: string }
}

type Beeper = { url: URL; token: string }

export type GatewayOptions = {
	base: string
	secret: string // only used to keep it out of logs
	filen: (req: http.IncomingMessage, res: http.ServerResponse, parsedBody?: unknown) => Promise<void>
	gemini?: GatewayOptions["filen"]
	live?: (req: http.IncomingMessage, res: http.ServerResponse, id: string, from: number) => void // GET /gemini-live/<id>, polled by the widget
	downloads?: DownloadLinks
	beeper?: Beeper
}

const MAX_BODY = 4 * 1024 * 1024
const CAPTURE_MAX = 8 * 1024 * 1024
const PARSE_ERROR = JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null })

const time = () => new Date().toLocaleTimeString("en-GB")

function oneLine(s: string, max = 300): string {
	const t = s.replace(/\s+/g, " ").trim()
	return t.length > max ? t.slice(0, max) + "…" : t
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text)
	} catch {
		return undefined
	}
}

const asRpc = (v: unknown): Rpc[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]) as Rpc[]

/** Replies arrive as plain JSON or as SSE `data:` frames. */
function parseReplies(text: string): Rpc[] {
	const frames = text
		.split("\n")
		.filter(l => l.startsWith("data:"))
		.flatMap(l => asRpc(parseJson(l.slice(5).trim())))
	return frames.length ? frames : asRpc(parseJson(text))
}

const textOf = (r: Rpc["result"]) =>
	r?.content
		?.filter(c => c.type === "text")
		.map(c => c.text ?? "")
		.join("") ?? ""

function describeCall(m: Rpc): string {
	if (m.method === "tools/call") {
		const args = JSON.stringify(m.params?.arguments ?? {}).replace(/("download_url":")[^"]*/g, "$1<redacted>")
		return `tools/call ${m.params?.name} ${oneLine(args)}`
	}
	if (m.method === "initialize") return `initialize ${m.params?.clientInfo?.name ?? "?"} ${m.params?.clientInfo?.version ?? ""}`.trim()
	return m.method ?? "?"
}

function outcome(r: Rpc | undefined): string {
	if (!r) return "no response"
	if (r.error) return `ERROR ${oneLine(r.error.message ?? "unknown")}`
	if (r.result?.isError) return `ERROR ${oneLine(textOf(r.result))}`
	if (r.result?.tools) return `${r.result.tools.length} tools`
	const text = textOf(r.result)
	return text ? `ok ${text.length} chars: ${oneLine(text, 120)}` : "ok"
}

function logExchange(route: string, req: http.IncomingMessage, res: http.ServerResponse, sent: Rpc[], received: { text: string; bytes: number; truncated: boolean }, ms: number) {
	const replies = new Map(parseReplies(received.text).map(r => [r.id, r]))
	const status = res.statusCode === 200 || res.statusCode === 202 ? "" : ` [HTTP ${res.statusCode}]`
	const who = route.padEnd(6)
	if (sent.length === 0) {
		console.log(`${time()} ${who} ${req.method}${status} (${ms}ms)`)
		return
	}
	for (const m of sent) {
		// A reply past the capture limit is cut mid-JSON and cannot be parsed; report its size instead.
		const tail = m.id === undefined ? "(notification)" : received.truncated ? `-> ok (${(received.bytes / 1048576).toFixed(1)} MiB response)` : `-> ${outcome(replies.get(m.id))}`
		console.log(`${time()} ${who} ${describeCall(m)} ${tail}${status} (${ms}ms)`)
	}
}

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
	const chunks: Buffer[] = []
	let size = 0
	for await (const chunk of req) {
		size += (chunk as Buffer).length
		if (size > MAX_BODY) throw new Error("request body too large")
		chunks.push(chunk as Buffer)
	}
	return Buffer.concat(chunks)
}

/** Tees everything written to `res`; returns the captured text (first CAPTURE_MAX bytes) and whether it was cut short. */
function captureResponse(res: http.ServerResponse): () => { text: string; bytes: number; truncated: boolean } {
	const chunks: Buffer[] = []
	let size = 0
	let total = 0
	const keep = (chunk: unknown) => {
		const buf = typeof chunk === "string" || chunk instanceof Uint8Array ? Buffer.from(chunk as string) : null
		if (!buf) return
		total += buf.length
		if (size >= CAPTURE_MAX) return
		chunks.push(buf)
		size += buf.length
	}
	const write = res.write.bind(res) as (...a: unknown[]) => boolean
	const end = res.end.bind(res) as (...a: unknown[]) => http.ServerResponse
	res.write = ((chunk: unknown, ...rest: unknown[]) => {
		keep(chunk)
		return write(chunk, ...rest)
	}) as typeof res.write
	res.end = ((chunk?: unknown, ...rest: unknown[]) => {
		keep(chunk)
		return end(chunk, ...rest)
	}) as typeof res.end
	return () => ({ text: Buffer.concat(chunks).toString("utf8"), bytes: total, truncated: total > size })
}

function proxyToBeeper(b: Beeper, req: http.IncomingMessage, res: http.ServerResponse, search: string, body: Buffer) {
	const headers: http.OutgoingHttpHeaders = { ...req.headers, host: b.url.host, authorization: `Bearer ${b.token}` }
	// Beeper derives its own address from forwarded headers and would call itself over HTTPS.
	// Dropping accept-encoding keeps its replies uncompressed, so they can be logged.
	for (const k of Object.keys(headers)) {
		if (/^(x-forwarded-|cf-|x-real-ip|forwarded|cdn-loop|true-client-ip|origin|referer|accept-encoding)/.test(k)) delete headers[k]
	}
	const up = http.request({ host: b.url.hostname, port: b.url.port, path: b.url.pathname + search, method: req.method, headers }, ur => {
		res.writeHead(ur.statusCode ?? 502, ur.headers)
		ur.pipe(res)
	})
	up.on("error", e => {
		if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" })
		res.end(`Beeper unreachable: ${e.message}`)
	})
	res.on("close", () => up.destroy())
	up.end(body)
}

export function createGateway(o: GatewayOptions): http.Server {
	return http.createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", "http://x")
		const dl = /^\/dl\/([0-9a-f]{36})\/[^/]*$/.exec(url.pathname)
		if (dl && o.downloads) {
			// The link token authorises one file; it is never logged.
			const t0 = Date.now()
			const name = o.downloads.serve(dl[1], req, res)
			res.on("close", () => {
				const mib = (Number(res.getHeader("content-length") ?? 0) / 1048576).toFixed(1)
				console.log(`${time()} dl     ${name ?? "(unknown link)"} [HTTP ${res.statusCode}] ${mib} MiB${res.writableFinished ? "" : " ABORTED"} (${Date.now() - t0}ms)`)
			})
			return
		}
		const live = /^\/gemini-live\/([0-9a-f]{48})$/.exec(url.pathname)
		if (live && o.live) {
			// Polled every ~1 s by the widget; the job id is the credential. Not logged.
			o.live(req, res, live[1], Number(url.searchParams.get("from")) || 0)
			return
		}
		const target =
			url.pathname === `${o.base}/filen`
				? "filen"
				: url.pathname === `${o.base}/gemini` && o.gemini
					? "gemini"
					: url.pathname === `${o.base}/beeper` && o.beeper
						? "beeper"
						: null
		if (!target) {
			res.writeHead(404).end()
			console.log(`${time()} 404    ${req.method} ${url.pathname.replace(o.secret, "<secret>")}`)
			return
		}
		const t0 = Date.now()
		const received = captureResponse(res)
		try {
			const body = await readBody(req)
			const json = body.length ? parseJson(body.toString("utf8")) : undefined
			const sent = asRpc(json)
			res.on("close", () => logExchange(target, req, res, sent, received(), Date.now() - t0))
			if (req.method === "POST" && json === undefined) {
				res.writeHead(400, { "content-type": "application/json" }).end(PARSE_ERROR)
			} else if (target === "filen" || target === "gemini") {
				await (target === "gemini" ? o.gemini! : o.filen)(req, res, json)
			} else if (o.beeper) {
				proxyToBeeper(o.beeper, req, res, url.search, body)
			}
		} catch (e) {
			console.error(`${time()} ${target} error: ${(e as Error).message}`)
			if (!res.headersSent) res.writeHead(500)
			res.end()
		}
	})
}
