import { OfficeParser } from "officeparser"
import { posix } from "node:path"
import sharp, { type OutputInfo } from "sharp"

/** Largest file the read tool will download and extract. */
export const MAX_BYTES = 25 * 1024 * 1024

export type Extracted =
	| { kind: "text"; text: string; note?: string }
	| { kind: "image"; data: Buffer; mimeType: string; note: string }

/** `hint` is appended to messages about files that cannot be shown inline; it names whichever tools can fetch the original. */
export type ExtractOptions = { pages?: string; ocr?: boolean; hint?: string }

const IMAGE_PASSTHROUGH: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp"
}
const IMAGE_CONVERT: Record<string, true> = { tif: true, tiff: true, avif: true }
const OFFICE: Record<string, true> = {
	docx: true, docm: true, pptx: true, pptm: true, ppsx: true, xlsx: true, xlsm: true, odt: true, ods: true, odp: true, odg: true, rtf: true, epub: true
}
const LEGACY_OFFICE: Record<string, true> = { doc: true, xls: true, ppt: true }

// Images travel as base64 inside the tool result, and ChatGPT fails to show multi-MiB results. So only small originals pass
// through; anything else is re-encoded as JPEG (alpha flattened onto white), shrinking until it fits IMAGE_MAX_BYTES.
const IMAGE_MAX_BYTES = 1024 * 1024
const IMAGE_MAX_SIDE = 8192
const IMAGE_ATTEMPTS = [
	{ pixels: 4 * 1024 * 1024, quality: 85 },
	{ pixels: 2 * 1024 * 1024, quality: 75 },
	{ pixels: 1024 * 1024, quality: 65 }
]

// OCR costs a few seconds per page; without an explicit range only this many pages are read.
const OCR_DEFAULT_PAGES = "1-10"

// The slice of officeparser's AST that this module reads.
type Node = { type: string; text?: string; metadata?: { sheetName?: string; pageNumber?: number; col?: number }; children?: Node[] }
type Ast = {
	type: string
	content: Node[]
	metadata?: { pages?: number }
	to: (type: "text", config?: unknown) => Promise<{ value: string }>
}

const TEXT_CONFIG = { textConfig: { preserveLayout: true, pageSeparator: "\n\n" } }

async function parse(buf: Buffer, config: object = {}): Promise<Ast> {
	return (await OfficeParser.parseOffice(buf, config)) as unknown as Ast
}

/** `to` reads `this.content`, so a shallow copy holding one node renders just that node. */
const nodeText = async (ast: Ast, node: Node) => (await { ...ast, content: [node] }.to("text", TEXT_CONFIG)).value.trim()

function sheetsText(ast: Ast): string {
	return ast.content
		.filter(n => n.type === "sheet")
		.map(sheet => {
			const rows = (sheet.children ?? []).map(row => {
				const cells: string[] = []
				// Empty cells are absent from the AST, so place each cell by its column index.
				for (const c of row.children ?? []) cells[c.metadata?.col ?? cells.length] = (c.text ?? "").replace(/[\t\r\n]+/g, " ")
				return Array.from(cells, v => v ?? "").join("\t")
			})
			return `## Sheet: ${sheet.metadata?.sheetName ?? "?"}\n${rows.join("\n")}`
		})
		.join("\n\n")
}

async function slidesText(ast: Ast): Promise<string> {
	const parts: string[] = []
	for (const [i, slide] of ast.content.entries()) parts.push(`--- Slide ${i + 1} ---\n${await nodeText(ast, slide)}`)
	return parts.join("\n\n")
}

async function pdf(buf: Buffer, { pages, ocr }: ExtractOptions): Promise<Extracted> {
	const pdfParserConfig = pages ? { pageRange: pages } : {}
	const render = async (ast: Ast, pageText: (p: Node) => Promise<string>) => {
		const out: string[] = []
		for (const p of ast.content) out.push(`--- Page ${p.metadata?.pageNumber ?? "?"} ---\n${await pageText(p)}`)
		return out.join("\n\n")
	}
	const ast = await parse(buf, { pdfParserConfig })
	const total = ast.metadata?.pages
	const range = pages ? ` (pages ${pages} of ${total ?? "?"})` : ""
	const text = await render(ast, p => nodeText(ast, p))
	if (text.replace(/--- Page \d+ ---|\s/g, "")) {
		const count = total === undefined ? "" : `PDF has ${total} pages${pages ? `; showing ${pages}` : ""}.`
		return { kind: "text", text, note: count || undefined }
	}

	if (!ocr)
		return {
			kind: "text",
			text: "",
			note: `This PDF has no text layer${range}: it is probably scanned. Call again with ocr=true (and pages, e.g. "1-5"; OCR takes a few seconds per page) to recognise the text.`
		}
	const effective = pages ?? OCR_DEFAULT_PAGES
	const scanned = await parse(buf, { extractAttachments: true, ocr: true, pdfParserConfig: { pageRange: effective } })
	// OCR output lives on each page's flattened text; to("text") only prints image placeholders.
	const ocrText = await render(scanned, async p => (p.text ?? "").replace(/[ \t]{2,}/g, " ").trim())
	const done = scanned.content.map(p => p.metadata?.pageNumber).filter((n): n is number => n !== undefined)
	const read = done.length ? (done.length === 1 ? `${done[0]}` : `${Math.min(...done)}-${Math.max(...done)}`) : effective
	return { kind: "text", text: ocrText, note: `OCR of pages ${read} (PDF has ${total ?? "?"} pages). Recognition can contain errors. Use pages="..." for other pages.` }
}

async function image(buf: Buffer, ext: string, hint = ""): Promise<Extracted> {
	const meta = await sharp(buf).metadata()
	const w = meta.width ?? 0
	const h = meta.height ?? 0
	const longSide = Math.max(w, h)
	const label = `${(meta.format ?? ext).toUpperCase()} ${w}x${h}, ${(buf.length / 1048576).toFixed(2)} MiB`

	const mimeType = IMAGE_PASSTHROUGH[ext]
	if (mimeType && buf.length <= IMAGE_MAX_BYTES && longSide <= IMAGE_MAX_SIDE && w * h <= IMAGE_ATTEMPTS[0].pixels) return { kind: "image", data: buf, mimeType, note: label }

	let out: { data: Buffer; info: OutputInfo } | undefined
	for (const { pixels, quality } of IMAGE_ATTEMPTS) {
		const bound = Math.round(longSide * Math.min(1, IMAGE_MAX_SIDE / longSide, Math.sqrt(pixels / (w * h))))
		out = await sharp(buf)
			.rotate()
			.resize({ width: bound, height: bound, fit: "inside", withoutEnlargement: true })
			.flatten({ background: "#ffffff" })
			.jpeg({ quality })
			.toBuffer({ resolveWithObject: true })
		if (out.data.length <= IMAGE_MAX_BYTES) break
	}
	const { data, info } = out!
	const note = `${label}, resized to ${info.width}x${info.height} JPEG (${(data.length / 1024).toFixed(0)} KiB) for viewing.${hint}`
	return { kind: "image", data, mimeType: "image/jpeg", note }
}

function decodeText(buf: Buffer, ext: string, hint = ""): string {
	if (buf[0] === 0xff && buf[1] === 0xfe) return buf.toString("utf16le").replace(/^\uFEFF/, "")
	if (buf.subarray(0, 8192).includes(0))
		throw new Error(`Cannot read ${ext ? "." + ext : "this"} file: it is binary and not a supported document or image type.${hint}`)
	return buf.toString("utf8").replace(/^\uFEFF/, "")
}

/** Turns a file's bytes into something a model can read: text, or a viewable image. */
export async function extract(buf: Buffer, name: string, opts: ExtractOptions): Promise<Extracted> {
	const ext = posix.extname(name).slice(1).toLowerCase()
	if (Object.hasOwn(IMAGE_PASSTHROUGH, ext) || Object.hasOwn(IMAGE_CONVERT, ext)) return image(buf, ext, opts.hint)
	if (Object.hasOwn(LEGACY_OFFICE, ext)) throw new Error(`.${ext} is a legacy binary Office format. Save it as .${ext}x and read that instead.`)
	if (ext === "pdf") return pdf(buf, opts)
	if (!Object.hasOwn(OFFICE, ext)) return { kind: "text", text: decodeText(buf, ext, opts.hint) }

	const ast = await parse(buf)
	if (ast.type === "xlsx" || ast.type === "ods") return { kind: "text", text: sheetsText(ast) }
	if (ast.type === "pptx" || ast.type === "odp") return { kind: "text", text: await slidesText(ast) }
	return { kind: "text", text: (await ast.to("text", TEXT_CONFIG)).value }
}
