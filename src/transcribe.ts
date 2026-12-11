import { McpServer } from "@modelcontextprotocol/server"
import * as z from "zod/v4"
import { ApiError, GoogleGenAI, createUserContent, createPartFromUri } from "@google/genai"
import { randomBytes } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"
import { WIDGET_HTML, WIDGET_URI } from "./widget.js"
import { createWriteStream } from "node:fs"
import fsp from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { Readable, Transform } from "node:stream"
import { pipeline } from "node:stream/promises"

// Gemini free-tier audio transcription for ChatGPT: the attached file arrives as a temporary download_url
// (openai/fileParams), is fetched to a temp file, uploaded to the Gemini Files API, transcribed, then deleted.

const MODELS = ["gemini-3.8-flash", "gemini-4-hydrogen", "gemini-3.5-flash-lite"]
const MAX_BYTES = 200 * 1024 * 1024
const DEFAULT_PROMPT = `Transcribe this audio.
Rules:
1. One line per segment: [MM:SS] Speaker N: text (use H:MM:SS once past one hour).
2. Identify distinct speakers as Speaker 1, Speaker 2, ... and keep labels consistent. Use a real name only if a speaker states it.
3. Log non-speech sounds on their own line, e.g. [MM:SS] [sound: door creaks], [sound: loud bang], [sound: footsteps], [sound: laughter], [sound: music].
4. Never summarize and never invent speech; write [inaudible] for unintelligible speech.
Output only the transcript.`
const MIME_BY_EXT: Record<string, string> = {
	mp3: "audio/mp3",
	wav: "audio/wav",
	m4a: "audio/m4a",
	aac: "audio/aac",
	ogg: "audio/ogg",
	flac: "audio/flac",
	opus: "audio/opus",
	webm: "audio/webm",
	aiff: "audio/aiff",
	aif: "audio/aiff"
}
const MIME_ALIAS: Record<string, string> = {
	"audio/mpeg": "audio/mp3",
	"audio/x-m4a": "audio/m4a",
	"audio/mp4": "audio/m4a",
	"audio/x-wav": "audio/wav",
	"audio/wave": "audio/wav",
	"audio/x-aiff": "audio/aiff"
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

// Model missing, quota exhausted, or Google overloaded/unavailable: try the next model.
const FALLTHROUGH = new Set([404, 429, 500, 503, 504])

export type Transcript = { text: string; model: string }

/** Streams the transcript: `onText` receives each piece as Gemini writes it. */
export async function transcribeFile(ai: GoogleGenAI, filePath: string, mimeType: string, prompt: string, onText?: (chunk: string, model: string) => void): Promise<Transcript> {
	const up = await ai.files.upload({ file: filePath, config: { mimeType } })
	try {
		let info = up
		for (let waited = 0; info.state === "PROCESSING"; waited += 2000) {
			if (waited >= 60_000) throw new Error("Gemini file processing timed out.")
			await sleep(2000)
			info = await ai.files.get({ name: up.name! })
		}
		if (info.state === "FAILED") throw new Error("Gemini could not process the audio file.")

		let lastMessage = ""
		for (const model of MODELS) {
			let text = ""
			try {
				const stream = await ai.models.generateContentStream({
					model,
					contents: createUserContent([createPartFromUri(info.uri!, info.mimeType ?? mimeType), prompt])
				})
				for await (const chunk of stream) {
					const piece = chunk.text
					if (!piece) continue
					text += piece
					onText?.(piece, model)
				}
			} catch (e) {
				// Switching models is only safe before any text has been shown.
				if (!text && e instanceof ApiError && FALLTHROUGH.has(e.status)) {
					lastMessage = `${model}: ${e.message}`
					continue
				}
				throw e
			}
			if (!text.trim()) throw new Error("Gemini returned no text (audio blocked or silent).")
			return { text: text.trim(), model }
		}
		throw new Error(`All Gemini models failed: ${lastMessage}. Free-tier quota may be exhausted (resets midnight Pacific) or Google is overloaded; retry in a minute.`)
	} finally {
		ai.files.delete({ name: up.name! }).catch(() => {})
	}
}

function checkUrl(raw: string): URL {
	let url: URL
	try {
		url = new URL(raw)
	} catch {
		throw new Error("file.download_url is not a valid URL.")
	}
	const host = url.hostname.replace(/^\[|\]$/g, "")
	if (url.protocol !== "https:" || host === "localhost" || host.endsWith(".localhost") || net.isIP(host) !== 0) {
		throw new Error("file.download_url must be an https URL with a public hostname.")
	}
	return url
}

function resolveMime(declared: string | undefined, fileName: string | undefined): string {
	const m = declared?.split(";")[0].trim().toLowerCase()
	const mapped = m ? (MIME_ALIAS[m] ?? m) : ""
	if (mapped.startsWith("audio/")) return mapped
	const ext = fileName?.split(".").pop()?.toLowerCase()
	const byExt = ext ? MIME_BY_EXT[ext] : undefined
	if (byExt) return byExt
	throw new Error("Unsupported or unknown audio type; supported: mp3, wav, m4a, aac, ogg, flac, opus, webm, aiff.")
}

type Job = { id: string; text: string; status: "running" | "done" | "error"; model: string; error: string; started: number; ended: number }
const jobs = new Map<string, Job>()
const JOB_TTL_MS = 60 * 60_000
const MAX_RUNNING = 3
const WAIT_DEFAULT_S = 45
const WAIT_MAX_S = 55
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "GET, OPTIONS" }

async function runJob(job: Job, ai: GoogleGenAI, dir: string, mime: string, prompt: string): Promise<void> {
	try {
		const { text, model } = await transcribeFile(ai, path.join(dir, "audio"), mime, prompt, (chunk, m) => {
			job.text += chunk
			job.model = m
		})
		job.text = text
		job.model = model
		job.status = "done"
	} catch (e) {
		job.status = "error"
		job.error = e instanceof Error ? e.message : String(e)
	} finally {
		job.ended = Date.now()
		await fsp.rm(dir, { recursive: true, force: true })
		setTimeout(() => jobs.delete(job.id), JOB_TTL_MS).unref()
	}
}

/** GET /gemini-live/<id>?from=<n>: the text produced since offset `from`. Polled by the widget; the unguessable id is the credential. */
export function liveHandler(req: IncomingMessage, res: ServerResponse, id: string, from: number): void {
	if (req.method === "OPTIONS") {
		res.writeHead(204, { ...CORS, "access-control-max-age": "600" }).end()
		return
	}
	const job = jobs.get(id)
	const body = job
		? { status: job.status, text: job.text.slice(from), next: job.text.length, model: job.model, error: job.error, elapsedMs: (job.ended || Date.now()) - job.started }
		: { status: "missing" }
	res.writeHead(job ? 200 : 404, { ...CORS, "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body))
}

export function createTranscribeServer(apiKey: string, publicOrigin: string): McpServer {
	const ai = new GoogleGenAI({ apiKey })
	const server = new McpServer({ name: "gemini-transcribe", version: "0.2.0" })

	server.registerResource(
		"gemini-live-panel",
		WIDGET_URI,
		{ mimeType: "text/html;profile=mcp-app" },
		async () => ({
			contents: [
				{
					uri: WIDGET_URI,
					mimeType: "text/html;profile=mcp-app",
					text: WIDGET_HTML,
					_meta: {
						ui: { prefersBorder: true, csp: { connectDomains: [publicOrigin] } },
						"openai/widgetCSP": { connect_domains: [publicOrigin] },
						"openai/widgetDescription": "Live view of an audio transcription in progress."
					}
				}
			]
		})
	)

	server.registerTool(
		"gemini_transcribe_audio",
		{
			description:
				"Start transcribing an audio file the user attached to the chat, using Google Gemini, and show the user a live panel where the transcript appears as it is written (timestamps, speaker labels, non-speech sound events like door creaks). Returns immediately with a job_id; then call gemini_get_transcript with that job_id to get the finished text. Pass the attached file as `file`; only pass `prompt` to change what is extracted.",
			inputSchema: z.object({
				file: z.strictObject({
					download_url: z.string(),
					file_id: z.string(),
					mime_type: z.string().optional(),
					file_name: z.string().optional()
				}),
				prompt: z.string().optional().describe("Overrides the default transcription instructions.")
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
			_meta: {
				"openai/fileParams": ["file"],
				ui: { resourceUri: WIDGET_URI },
				"openai/outputTemplate": WIDGET_URI,
				"openai/toolInvocation/invoking": "Uploading audio to Gemini…",
				"openai/toolInvocation/invoked": "Transcription started"
			}
		},
		async ({ file, prompt }) => {
			if ([...jobs.values()].filter(j => j.status === "running").length >= MAX_RUNNING) {
				throw new Error("Too many transcriptions are already running; wait for one to finish.")
			}
			const url = checkUrl(file.download_url)
			const res = await fetch(url, { signal: AbortSignal.timeout(120_000) })
			if (!res.ok || !res.body) {
				throw new Error(`Could not download the file from ChatGPT (HTTP ${res.status}); ask the user to re-attach it.`)
			}
			if (Number(res.headers.get("content-length") ?? 0) > MAX_BYTES) throw new Error("File larger than 200 MB.")
			const mime = resolveMime(file.mime_type ?? res.headers.get("content-type") ?? undefined, file.file_name)

			const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "gemini-tr-"))
			try {
				let bytes = 0
				const counter = new Transform({
					transform(chunk: Buffer, _enc, cb) {
						bytes += chunk.length
						cb(bytes > MAX_BYTES ? new Error("File larger than 200 MB.") : null, chunk)
					}
				})
				await pipeline(Readable.fromWeb(res.body as never), counter, createWriteStream(path.join(dir, "audio")))
			} catch (e) {
				await fsp.rm(dir, { recursive: true, force: true })
				throw e
			}

			const id = randomBytes(24).toString("hex")
			const job: Job = { id, text: "", status: "running", model: "", error: "", started: Date.now(), ended: 0 }
			jobs.set(id, job)
			void runJob(job, ai, dir, mime, prompt ?? DEFAULT_PROMPT)
			return {
				content: [
					{
						type: "text" as const,
						text: `Transcription started (job_id ${id}); the user is watching it live in the panel. Call gemini_get_transcript with this job_id to get the finished text (repeat while it reports still running). Do not summarize or invent transcript text before it is done.`
					}
				],
				structuredContent: { jobId: id, liveUrl: `${publicOrigin}/gemini-live/${id}` }
			}
		}
	)

	server.registerTool(
		"gemini_get_transcript",
		{
			description:
				"Get the result of a transcription started by gemini_transcribe_audio. Waits up to about 45 seconds; if the transcription is still running it says so, and you should call it again with the same job_id. When finished, returns the full transcript.",
			inputSchema: z.object({
				job_id: z.string(),
				wait_seconds: z.number().min(0).max(WAIT_MAX_S).optional().describe(`Max seconds to wait (default ${WAIT_DEFAULT_S}).`)
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
		},
		async ({ job_id, wait_seconds }) => {
			const job = jobs.get(job_id)
			if (!job) throw new Error("Unknown or expired job_id; start a new transcription.")
			const deadline = Date.now() + (wait_seconds ?? WAIT_DEFAULT_S) * 1000
			while (job.status === "running" && Date.now() < deadline) await sleep(500)
			if (job.status === "running") {
				const secs = Math.round((Date.now() - job.started) / 1000)
				return { content: [{ type: "text" as const, text: `Still transcribing (${secs}s elapsed). The user can watch it live. Call gemini_get_transcript again with the same job_id.` }] }
			}
			if (job.status === "error") {
				throw new Error(`Transcription failed: ${job.error}${job.text ? " (a partial transcript was shown to the user)" : ""}`)
			}
			return { content: [{ type: "text" as const, text: `${job.text}\n\n(transcribed by ${job.model})` }] }
		}
	)
	return server
}
