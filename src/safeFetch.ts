import dns from "node:dns"
import https from "node:https"
import net from "node:net"

// Used to fetch URLs that an AI client hands us (e.g. ChatGPT attachment download URLs), so they must
// not be able to reach this machine's own services or the local network.
const NON_PUBLIC = new net.BlockList()
for (const [addr, prefix] of [
	["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
	["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4]
] as const)
	NON_PUBLIC.addSubnet(addr, prefix, "ipv4")
for (const [addr, prefix] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const)
	NON_PUBLIC.addSubnet(addr, prefix, "ipv6")

function assertPublic(address: string) {
	const family = net.isIPv6(address) ? "ipv6" : "ipv4"
	// BlockList.check maps IPv4-mapped IPv6 addresses (::ffff:a.b.c.d) onto the IPv4 rules.
	if (NON_PUBLIC.check(address, family)) throw new Error(`Refusing to connect to a non-public address (${address}).`)
}

// Runs at connect time on the addresses actually used, so DNS rebinding cannot swap in a private one.
const publicLookup: net.LookupFunction = (hostname, options, callback) => {
	dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
		if (err) return callback(err, "", 0)
		try {
			for (const a of addresses) assertPublic(a.address)
		} catch (e) {
			return callback(e as Error, "", 0)
		}
		if (options.all) return callback(null, addresses)
		callback(null, addresses[0].address, addresses[0].family)
	})
}

/** GET an https URL (port 443, public hosts only, no redirects) into memory, failing past `maxBytes`. */
export function fetchPublicHttps(rawUrl: string, maxBytes: number, timeoutMs = 60_000): Promise<Buffer> {
	const { promise, resolve, reject } = Promise.withResolvers<Buffer>()
	const tooBig = () => new Error(`File is larger than the ${maxBytes} byte limit.`)
	let url: URL
	try {
		url = new URL(rawUrl)
		if (url.protocol !== "https:") throw new Error("Only https URLs are allowed.")
		if (url.port && url.port !== "443") throw new Error("Only port 443 is allowed.")
		const literal = url.hostname.replace(/^\[|\]$/g, "")
		if (net.isIP(literal)) assertPublic(literal)
	} catch (e) {
		reject(e)
		return promise
	}
	const req = https.get(url, { lookup: publicLookup, timeout: timeoutMs, headers: { "user-agent": "filen-mcp" } }, res => {
		const status = res.statusCode ?? 0
		if (status !== 200) {
			res.resume()
			return reject(new Error(`Download failed: HTTP ${status}${status >= 300 && status < 400 ? " (redirects are not followed)" : ""}.`))
		}
		if (Number(res.headers["content-length"]) > maxBytes) {
			res.resume()
			return reject(tooBig())
		}
		const chunks: Buffer[] = []
		let size = 0
		res.on("data", (c: Buffer) => {
			size += c.length
			if (size > maxBytes) req.destroy(tooBig())
			else chunks.push(c)
		})
		res.on("end", () => resolve(Buffer.concat(chunks)))
		res.on("error", reject)
	})
	req.on("timeout", () => req.destroy(new Error("Download timed out.")))
	req.on("error", reject)
	return promise
}
