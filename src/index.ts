import { serveStdio } from "@modelcontextprotocol/server/stdio"
import { FilenSDK } from "@filen/sdk"
import os from "node:os"
import path from "node:path"
import { loadAuth, runLogin } from "./auth.js"
import { createServer } from "./server.js"

const cmd = process.argv[2]

if (cmd === "login") {
	await runLogin()
	process.exit(0) // the SDK may leave handles open
}

if (cmd !== undefined) {
	console.error("Usage: filen-mcp [login]")
	process.exit(2)
}

const auth = loadAuth()
if (!auth) {
	console.error(`filen-mcp: not logged in. Run: node ${process.argv[1]} login`)
	process.exit(1)
}

const sdk = new FilenSDK({
	...auth,
	metadataCache: true,
	connectToSocket: true, // keeps the SDK's path cache correct when other Filen clients change the drive
	tmpPath: path.join(os.tmpdir(), "filen-mcp")
})

// the socket would otherwise keep the process alive after the host disconnects
process.stdin.on("close", () => process.exit(0))

void serveStdio(() => createServer(sdk))
console.error("filen-mcp running on stdio")
