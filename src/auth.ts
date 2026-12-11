import { FilenSDK, type FilenSDKConfig } from "@filen/sdk"
import fs from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import readline from "node:readline/promises"
import { Writable } from "node:stream"

export type SavedAuth = Required<
	Pick<FilenSDKConfig, "email" | "masterKeys" | "apiKey" | "publicKey" | "privateKey" | "authVersion" | "baseFolderUUID" | "userId">
>

export function authFile(): string {
	if (process.env.FILEN_MCP_AUTH) return process.env.FILEN_MCP_AUTH
	const base =
		process.platform === "win32"
			? process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming")
			: process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config")
	return path.join(base, "filen-mcp", "auth.json")
}

export function loadAuth(): SavedAuth | null {
	try {
		return JSON.parse(fs.readFileSync(authFile(), "utf8")) as SavedAuth
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return null
		throw e
	}
}

export async function saveAuth(a: SavedAuth): Promise<void> {
	const file = authFile()
	await fsp.mkdir(path.dirname(file), { recursive: true })
	await fsp.writeFile(file, JSON.stringify(a, null, 2), { mode: 0o600 })
}

async function ask(q: string, secret = false): Promise<string> {
	let muted = false
	const out = new Writable({
		write(c, e, cb) {
			if (!muted) process.stdout.write(c, e)
			cb()
		}
	})
	const rl = readline.createInterface({ input: process.stdin, output: out, terminal: true })
	const p = rl.question(q) // prompt text is written synchronously, before muting
	muted = secret
	const v = await p
	rl.close()
	if (secret) process.stdout.write("\n")
	return v
}

export async function runLogin(): Promise<void> {
	const email = (await ask("Filen email: ")).trim()
	const password = await ask("Password: ", true)
	const code = (await ask("2FA code (blank if none): ")).trim()

	const sdk = new FilenSDK()
	await sdk.login({ email, password, twoFactorCode: code || undefined })

	const { masterKeys, apiKey, publicKey, privateKey, authVersion, baseFolderUUID, userId } = sdk.config
	await saveAuth({
		email,
		masterKeys: masterKeys!,
		apiKey: apiKey!,
		publicKey: publicKey!,
		privateKey: privateKey!,
		authVersion: authVersion!,
		baseFolderUUID: baseFolderUUID!,
		userId: userId!
	})
	console.log(`Logged in as ${email}. Session saved to ${authFile()}`)
}
