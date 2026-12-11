import { McpServer } from "@modelcontextprotocol/server"
import type { FilenSDK } from "@filen/sdk"
import fsp from "node:fs/promises"
import { isAbsolute, dirname as localDirname, posix } from "node:path"
import * as z from "zod/v4"
import type { DownloadLinks } from "./downloads.js"
import { extract, MAX_BYTES, type Extracted } from "./extract.js"
import { fetchPublicHttps } from "./safeFetch.js"

const DEFAULT_PAGE_CHARS = 200_000
const MAX_PAGE_CHARS = 1_000_000
const MAX_LIST = 1000

const ok = (v: unknown) => ({ content: [{ type: "text" as const, text: typeof v === "string" ? v : JSON.stringify(v, null, 2) }] })

/** Normalizes any input to an absolute POSIX cloud path; `..` cannot climb above `/`. */
function cloudPath(p: string): string {
	const n = posix.normalize("/" + p.replaceAll("\\", "/"))
	return n.length > 1 && n.endsWith("/") ? n.slice(0, -1) : n
}

const iso = (ms: number) => new Date(ms).toISOString()

async function tryStat(sdk: FilenSDK, p: string) {
	try {
		return await sdk.fs().stat({ path: p })
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return null
		throw e
	}
}

/** Explicit projection: the raw stat object contains the file's encryption key. */
async function describe(sdk: FilenSDK, p: string) {
	const s = await sdk.fs().stat({ path: p })
	if (s.type === "directory") return { path: p, type: "directory" as const, name: s.name, modified: iso(s.mtimeMs), uuid: s.uuid }
	return {
		path: p,
		type: "file" as const,
		name: s.name,
		size: s.size,
		mime: s.mime,
		modified: iso(s.mtimeMs),
		created: iso(s.birthtimeMs),
		uuid: s.uuid
	}
}

function guardRoot(p: string) {
	if (p === "/") throw new Error('Refusing to modify the drive root "/".')
}

function requireAbsolute(local: string) {
	if (!isAbsolute(local)) throw new Error("localPath must be an absolute path.")
}

async function dirUuid(sdk: FilenSDK, p: string): Promise<string> {
	const uuid = await sdk.fs().pathToItemUUID({ path: p, type: "directory" })
	if (!uuid) throw new Error(`Directory not found: ${p}`)
	return uuid
}

/** Checks what the SDK's rename/cp skip: destination clash, self-nesting, missing parent. */
async function checkDestination(sdk: FilenSDK, from: string, to: string) {
	if (await tryStat(sdk, to)) throw new Error(`Destination already exists: ${to}`)
	if (to.startsWith(from + "/")) throw new Error("Cannot move or copy a directory into itself.")
	const parent = posix.dirname(to)
	if (!(await sdk.fs().pathToItemUUID({ path: parent, type: "directory" })))
		throw new Error(`Destination parent directory does not exist: ${parent}. Create it with filen_mkdir first.`)
}

const READ = { readOnlyHint: true } as const
const WRITE = { readOnlyHint: false, destructiveHint: false } as const
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true } as const

/** One slice of extracted text, plus a footer telling the model how to fetch the rest. */
function textPage(text: string, offset: number, maxChars: number, note?: string): string {
	if (offset > text.length) throw new Error(`offset ${offset} is past the end of the file (${text.length} characters).`)
	let end = Math.min(text.length, offset + maxChars)
	if (end < text.length && end > offset && (text.charCodeAt(end - 1) & 0xfc00) === 0xd800) end-- // keep surrogate pairs whole
	const footer: string[] = note ? [note] : []
	if (end < text.length) footer.push(`Showing characters ${offset}-${end} of ${text.length}. To continue, call filen_read_file again with offset=${end}.`)
	else if (offset > 0) footer.push(`Showing characters ${offset}-${end} of ${text.length} (end of file).`)
	const body = text.slice(offset, end) || (note ? "" : "[Empty file, or no extractable text.]")
	return [body, footer.length ? `[${footer.join(" ")}]` : ""].filter(Boolean).join("\n\n")
}

function decodeBase64(s: string): Buffer {
	const b64 = s.replace(/^data:[^,]*,/, "").replace(/\s+/g, "")
	if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(b64)) throw new Error("content is not valid base64.")
	return Buffer.from(b64, "base64")
}

type Extras = {
	/** Appended to errors about files that cannot be read inline: names the tools that can fetch the original. */
	hint: string
	downloads?: DownloadLinks
}

function registerReadTools(server: McpServer, sdk: FilenSDK, { hint, downloads }: Extras) {
	let cached: { key: string; extracted: Extracted } | undefined // last text extraction, so paging through a big file does not re-download it
	server.registerTool(
		"filen_list_directory",
		{
			description: "List the contents of a directory in the Filen drive (directories first, then by name).",
			inputSchema: z.object({ path: z.string().default("/").describe('Cloud directory path, e.g. "/Documents". Defaults to the drive root.') }),
			annotations: READ
		},
		async ({ path: raw }) => {
			const p = cloudPath(raw)
			const items = await sdk.cloud().listDirectory({ uuid: await dirUuid(sdk, p) })
			items.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1))
			return ok({
				path: p,
				total: items.length,
				truncated: items.length > MAX_LIST,
				entries: items.slice(0, MAX_LIST).map(i =>
					i.type === "directory"
						? { name: i.name, type: i.type, modified: iso(i.lastModified) }
						: { name: i.name, type: i.type, size: i.size, mime: i.mime, modified: iso(i.lastModified) }
				)
			})
		}
	)

	server.registerTool(
		"filen_stat",
		{
			description: "Get metadata (type, size, mime, timestamps, uuid) of a file or directory.",
			inputSchema: z.object({ path: z.string().describe("Cloud path of the file or directory.") }),
			annotations: READ
		},
		async ({ path: raw }) => ok(await describe(sdk, cloudPath(raw)))
	)

	server.registerTool(
		"filen_search",
		{
			description:
				"Find files and directories whose NAME contains the query (case-insensitive substring) under a directory. Searches names only, not file content.",
			inputSchema: z.object({
				query: z.string().min(1).describe("Substring to look for in item names."),
				path: z.string().default("/").describe("Cloud directory to search under. Defaults to the drive root."),
				limit: z.number().int().min(1).max(500).default(100).describe("Maximum number of matches to return (1-500).")
			}),
			annotations: READ
		},
		async ({ query, path: raw, limit }) => {
			const base = cloudPath(raw)
			const tree = await sdk.cloud().getDirectoryTree({ uuid: await dirUuid(sdk, base) })
			const needle = query.toLowerCase()
			const matches: { path: string; type: "file" | "directory"; size?: number }[] = []
			let truncated = false
			for (const [rel, item] of Object.entries(tree)) {
				if (item.parent === "base" || item.name.startsWith("CANNOT_DECRYPT_")) continue
				if (!item.name.toLowerCase().includes(needle)) continue
				if (matches.length >= limit) {
					truncated = true
					break
				}
				const full = posix.join(base, rel)
				matches.push(item.type === "file" ? { path: full, type: "file", size: item.size } : { path: full, type: "directory" })
			}
			return ok({ query, path: base, truncated, matches })
		}
	)

	server.registerTool(
		"filen_read_file",
		{
			description:
				`Read a file from the drive (max ${MAX_BYTES / 1048576} MiB). Text files (txt, md, json, csv, code, html, ...) are returned as UTF-8. ` +
				"PDF, Word (docx), Excel (xlsx), PowerPoint (pptx), OpenDocument, RTF and EPUB files are converted to text. " +
				"Images (png, jpg, gif, webp, tiff, avif) are returned as viewable images, downscaled if large. " +
				"Long text comes back in pages: continue with the offset given at the end of the previous response. Scanned PDFs have no text layer; pass ocr=true for those.",
			inputSchema: z.object({
				path: z.string().describe("Cloud path of the file."),
				offset: z.number().int().min(0).default(0).describe("Character offset to start reading at, to continue a long file."),
				maxChars: z.number().int().min(1).max(MAX_PAGE_CHARS).default(DEFAULT_PAGE_CHARS).describe(`Maximum characters to return (up to ${MAX_PAGE_CHARS}).`),
				pages: z.string().regex(/^\d+(-\d+)?(,\d+(-\d+)?)*$/).optional().describe('PDF only: page range to read, e.g. "1-5,9".'),
				ocr: z.boolean().default(false).describe("PDF only: recognise text in a scanned PDF that has no text layer. Slow (a few seconds per page); reads pages 1-10 unless pages is set.")
			}),
			annotations: READ
		},
		async ({ path: raw, offset, maxChars, pages, ocr }) => {
			const p = cloudPath(raw)
			const s = await sdk.fs().stat({ path: p })
			if (s.type === "directory") throw new Error(`Not a file: ${p}`)
			if (s.size > MAX_BYTES) throw new Error(`File is ${s.size} bytes; the limit for reading is ${MAX_BYTES} (${MAX_BYTES / 1048576} MiB).${hint}`)
			const key = `${s.uuid}:${s.mtimeMs}:${s.size}:${pages ?? ""}:${ocr}`
			let ex: Extracted | undefined = cached?.key === key ? cached.extracted : undefined
			if (!ex) {
				ex = await extract(await sdk.fs().readFile({ path: p }), s.name, { pages, ocr, hint })
				if (ex.kind === "text") cached = { key, extracted: ex }
			}
			if (ex.kind === "image")
				return { content: [{ type: "text" as const, text: ex.note }, { type: "image" as const, data: ex.data.toString("base64"), mimeType: ex.mimeType }] }
			return ok(textPage(ex.text, offset, maxChars, ex.note))
		}
	)

	if (downloads) {
		server.registerTool(
			"filen_get_download_link",
			{
				description:
					"Get a temporary (30 minute) download URL for the original, unmodified file, of any size. Give the URL to the user to open in a browser; it cannot be fetched by the model itself.",
				inputSchema: z.object({ path: z.string().describe("Cloud path of the file.") }),
				annotations: READ
			},
			async ({ path: raw }) => ok({ path: cloudPath(raw), ...(await downloads.create(cloudPath(raw))) })
		)
	}

	server.registerTool(
		"filen_quota",
		{ description: "Show used and maximum storage of the Filen account, in bytes.", annotations: READ },
		async () => {
			const s = await sdk.fs().statfs()
			return ok({ usedBytes: s.used, maxBytes: s.max })
		}
	)
}

function registerWriteTools(server: McpServer, sdk: FilenSDK) {
	server.registerTool(
		"filen_write_file",
		{
			description:
				"Create or replace a file (max 25 MiB). Text by default; for binary files such as images, PDFs or Office documents pass base64 content with encoding=base64. Missing parent directories are created. Replacing requires overwrite=true.",
			inputSchema: z.object({
				path: z.string().describe("Cloud path of the file to write."),
				content: z.string().describe("Full file content: UTF-8 text, or base64 when encoding is base64."),
				encoding: z.enum(["utf8", "base64"]).default("utf8").describe("How content is encoded."),
				overwrite: z.boolean().default(false).describe("Replace the file if it already exists.")
			}),
			annotations: DESTRUCTIVE
		},
		async ({ path: raw, content, encoding, overwrite }) => {
			const p = cloudPath(raw)
			guardRoot(p)
			if ((await tryStat(sdk, p)) && !overwrite) throw new Error(`Already exists: ${p}. Pass overwrite=true to replace it.`)
			const data = encoding === "base64" ? decodeBase64(content) : Buffer.from(content, "utf8")
			if (data.length > MAX_BYTES) throw new Error(`Content is ${data.length} bytes; the limit is ${MAX_BYTES}.`)
			await sdk.fs().writeFile({ path: p, content: data })
			return ok(await describe(sdk, p))
		}
	)

	server.registerTool(
		"filen_upload_file",
		{
			description:
				"Save a file the user attached to the chat into the drive (max 25 MiB). `path` is either a folder (the attachment's own name is used) or a full file path. Replacing an existing file requires overwrite=true.",
			inputSchema: z.object({
				file: z
					.object({
						download_url: z.string().describe("Temporary download URL of the attachment, supplied by the client."),
						file_id: z.string(),
						mime_type: z.string().optional(),
						file_name: z.string().optional()
					})
					.describe("The attached file."),
				path: z.string().describe('Destination: a folder such as "/Documents/" (trailing slash) or an existing folder, or a full file path.'),
				overwrite: z.boolean().default(false).describe("Replace the destination file if it already exists.")
			}),
			annotations: DESTRUCTIVE,
			_meta: { "openai/fileParams": ["file"] }
		},
		async ({ file, path: raw, overwrite }) => {
			let p = cloudPath(raw)
			const existing = await tryStat(sdk, p)
			if (existing?.type === "directory" || /[\\/]$/.test(raw)) {
				const name = posix.basename((file.file_name ?? decodeURIComponent(new URL(file.download_url).pathname)).replaceAll("\\", "/"))
				if (!name || name === "." || name === "..") throw new Error("The attachment has no usable file name; pass a full file path in `path`.")
				p = posix.join(p, name)
			}
			guardRoot(p)
			if ((p === cloudPath(raw) ? existing : await tryStat(sdk, p)) && !overwrite) throw new Error(`Already exists: ${p}. Pass overwrite=true to replace it.`)
			await sdk.fs().writeFile({ path: p, content: await fetchPublicHttps(file.download_url, MAX_BYTES) })
			return ok(await describe(sdk, p))
		}
	)

	server.registerTool(
		"filen_mkdir",
		{
			description: "Create a directory, including any missing intermediate directories. Succeeds if it already exists.",
			inputSchema: z.object({ path: z.string().describe("Cloud path of the directory to create.") }),
			annotations: WRITE
		},
		async ({ path: raw }) => {
			const p = cloudPath(raw)
			return ok({ path: p, uuid: await sdk.fs().mkdir({ path: p }) })
		}
	)

	server.registerTool(
		"filen_move",
		{
			description: "Move or rename a file or directory. The destination must not exist and its parent directory must exist.",
			inputSchema: z.object({
				from: z.string().describe("Existing cloud path."),
				to: z.string().describe("New full cloud path (including the new name).")
			}),
			annotations: WRITE
		},
		async ({ from: f, to: t }) => {
			const from = cloudPath(f)
			const to = cloudPath(t)
			guardRoot(from)
			await checkDestination(sdk, from, to)
			await sdk.fs().rename({ from, to })
			return ok(await describe(sdk, to))
		}
	)

	server.registerTool(
		"filen_copy",
		{
			description:
				"Copy a file or directory. Because of end-to-end encryption, copying downloads and re-uploads the data, so it is slow for large trees. The destination must not exist and its parent directory must exist.",
			inputSchema: z.object({
				from: z.string().describe("Existing cloud path."),
				to: z.string().describe("New full cloud path (including the new name).")
			}),
			annotations: WRITE
		},
		async ({ from: f, to: t }) => {
			const from = cloudPath(f)
			const to = cloudPath(t)
			guardRoot(from)
			await checkDestination(sdk, from, to)
			await sdk.fs().cp({ from, to })
			return ok(await describe(sdk, to))
		}
	)

	server.registerTool(
		"filen_delete",
		{
			description: "Move a file or directory to the Filen trash. It can be restored from the Filen app; nothing is permanently deleted.",
			inputSchema: z.object({ path: z.string().describe("Cloud path of the item to trash.") }),
			annotations: DESTRUCTIVE
		},
		async ({ path: raw }) => {
			const p = cloudPath(raw)
			guardRoot(p)
			await sdk.fs().stat({ path: p }) // rm silently ignores missing paths; this makes them throw ENOENT
			await sdk.fs().rm({ path: p, permanent: false })
			return ok(`Moved to trash: ${p}`)
		}
	)
}

function registerLocalFileTools(server: McpServer, sdk: FilenSDK) {
	server.registerTool(
		"filen_upload",
		{
			description:
				"Upload a local file or directory to the drive. `path` is the full destination path including the file or folder name. Overwriting is only supported file-over-file.",
			inputSchema: z.object({
				localPath: z.string().describe("Absolute path of the local file or directory."),
				path: z.string().describe("Full destination cloud path, including the file or folder name."),
				overwrite: z.boolean().default(false).describe("Replace an existing destination file.")
			}),
			annotations: DESTRUCTIVE
		},
		async ({ localPath, path: raw, overwrite }) => {
			const p = cloudPath(raw)
			guardRoot(p)
			requireAbsolute(localPath)
			const src = await fsp.stat(localPath)
			const dest = await tryStat(sdk, p)
			if (dest) {
				if (!overwrite) throw new Error(`Already exists: ${p}. Pass overwrite=true to replace it.`)
				if (src.isDirectory() || dest.type === "directory")
					throw new Error("Overwriting is only supported file-over-file; delete the existing item first with filen_delete.")
			}
			const item = await sdk.fs().upload({ path: p, source: localPath })
			return ok({ path: p, type: item.type, size: item.size })
		}
	)

	server.registerTool(
		"filen_download",
		{
			description: "Download a file from the drive to an absolute local path. Refuses to overwrite an existing local path.",
			inputSchema: z.object({
				path: z.string().describe("Cloud path of the file."),
				localPath: z.string().describe("Absolute local destination path (must not exist).")
			}),
			annotations: WRITE
		},
		async ({ path: raw, localPath }) => {
			const p = cloudPath(raw)
			requireAbsolute(localPath)
			const s = await sdk.fs().stat({ path: p })
			if (s.type === "directory") throw new Error(`Only files can be downloaded; "${p}" is a directory.`)
			if (await fsp.stat(localPath).then(() => true, () => false)) throw new Error(`Local path already exists: ${localPath}`)
			await fsp.mkdir(localDirname(localPath), { recursive: true })
			await sdk.fs().download({ path: p, destination: localPath })
			return ok({ localPath, size: (await fsp.stat(localPath)).size })
		}
	)
}

export type ToolMode = "read-only" | "write" | "full"

/**
 * read-only: read tools (plus download links when the gateway supplies them). write: + create/modify/trash.
 * full: + local upload/download, which touch the local filesystem (never expose those to remote callers).
 */
export function createServer(sdk: FilenSDK, mode: ToolMode = "full", downloads?: DownloadLinks): McpServer {
	const server = new McpServer({ name: "filen", version: "0.1.0" })
	const hint = [downloads && "Use filen_get_download_link to get the original file.", mode === "full" && "Use filen_download to save it to a local path."]
		.filter(Boolean)
		.join(" ")
	registerReadTools(server, sdk, { hint: hint && ` ${hint}`, downloads })
	if (mode !== "read-only") registerWriteTools(server, sdk)
	if (mode === "full") registerLocalFileTools(server, sdk)
	return server
}
