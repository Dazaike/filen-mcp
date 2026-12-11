import type { FileEncryptionVersion, FilenSDK } from "@filen/sdk"
import { randomBytes } from "node:crypto"
import type http from "node:http"
import { posix } from "node:path"
import { Readable } from "node:stream"
import type { ReadableStream as WebReadableStream } from "node:stream/web"

const TTL_MS = 30 * 60 * 1000

type Entry = {
	expires: number
	name: string
	size: number
	file: { uuid: string; bucket: string; region: string; version: FileEncryptionVersion; key: string; chunks: number }
}

export type DownloadLink = { url: string; name: string; size: number; expiresAt: string }

export type DownloadLinks = {
	/** Registers a link for the file at `p` (a Filen path). Throws if it is missing or a directory. */
	create(p: string): Promise<DownloadLink>
	/** Serves `GET /dl/<token>/<name>`. Returns the served file's name, or null when the token is unknown or expired. */
	serve(token: string, req: http.IncomingMessage, res: http.ServerResponse): string | null
}

/**
 * Short-lived, per-file download URLs served by the gateway. The token alone authorises one file,
 * so a link can be shared without exposing the gateway secret. The file is streamed (and decrypted)
 * from Filen on each request, with no size limit.
 */
export function createDownloadLinks(sdk: FilenSDK, publicBase: string): DownloadLinks {
	const entries = new Map<string, Entry>()
	const sweep = () => {
		for (const [token, e] of entries) if (e.expires < Date.now()) entries.delete(token)
	}

	return {
		async create(p) {
			sweep()
			const s = await sdk.fs().stat({ path: p })
			if (s.type === "directory") throw new Error(`Only files can be linked; "${p}" is a directory.`)
			const name = posix.basename(p)
			const token = randomBytes(18).toString("hex")
			const expires = Date.now() + TTL_MS
			entries.set(token, {
				expires,
				name,
				size: s.size,
				file: { uuid: s.uuid, bucket: s.bucket, region: s.region, version: s.version, key: s.key, chunks: s.chunks }
			})
			return { url: `${publicBase}/dl/${token}/${encodeURIComponent(name)}`, name, size: s.size, expiresAt: new Date(expires).toISOString() }
		},

		serve(token, req, res) {
			sweep()
			const e = entries.get(token)
			if (!e || (req.method !== "GET" && req.method !== "HEAD")) {
				res.writeHead(404).end()
				return null
			}
			// setHeaders (not writeHead) keeps the headers readable via getHeader, which the gateway uses for its log line.
			res.setHeaders(
				new Map<string, string | number>([
					["content-type", "application/octet-stream"],
					["content-length", e.size],
					["content-disposition", `attachment; filename="${e.name.replace(/[^\x20-\x7e]|["\\]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(e.name)}`],
					["x-content-type-options", "nosniff"],
					["cache-control", "private, no-store"]
				])
			)
			if (req.method === "HEAD" || e.size === 0) {
				res.end()
				return e.name
			}
			const source = Readable.fromWeb(sdk.cloud().downloadFileToReadableStream({ ...e.file, size: e.size }) as unknown as WebReadableStream)
			source.on("error", () => res.destroy())
			res.on("close", () => source.destroy())
			source.pipe(res)
			return e.name
		}
	}
}
