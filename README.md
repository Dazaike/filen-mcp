# filen-mcp

Your Filen drive is end-to-end encrypted, which is great right up until you want an AI to read a file from it. This repository fixes that. Decryption happens on your machine through the official `@filen/sdk`, and the model gets plain text, images and links. Filen's servers never see a key. Neither does anyone else.

Two ways to run it:

- **stdio:** a normal local MCP server for your desktop MCP host. Zero network exposure.
- **online gateway:** the same server behind a fixed ngrok domain, so ChatGPT can reach it. Also proxies Beeper. Comes with a control GUI, because typing commands is for people with free time.

`zero-fluff` `no cloud middleman` `trash only, never permanent delete`

## Requirements

- Node 22.23.4 or newer (or 24.22.1+, 26.12.1+). Older releases have a Brotli bug that one of the parsers openly complains about.
- A Filen account.
- For the online gateway: an ngrok account (the free plan gives you one static domain) and `ngrok.exe` installed.
- For the control GUI: Windows. Either AutoHotkey v2 for `gateway.ahk`, or a Rust toolchain plus the MSVC build tools and Windows SDK for the native `gateway-gui`. Yes, Windows only. No, we are not sorry.

## Quickstart

```bash
npm install
npm run build
npm run login
```

`login` asks for your email, password and 2FA code, then saves the session. The password and the 2FA code are never stored. If it echoes your password, file a complaint with your terminal.

Where the session lives:

| OS | Path |
|---|---|
| Windows | `%APPDATA%\filen-mcp\auth.json` |
| Linux / macOS | `$XDG_CONFIG_HOME/filen-mcp/auth.json`, or `~/.config/filen-mcp/auth.json` |

Override with `FILEN_MCP_AUTH`. That file holds your decrypted master keys in plaintext, protected only by your user profile's file permissions, exactly like Filen's own clients. Keep it private. Change your Filen password and the session dies: run `npm run login` again.

### stdio mode

Point your MCP host at the built entrypoint:

```json
{ "mcpServers": { "filen": { "command": "node", "args": ["C:/path/to/filen-mcp/dist/index.js"] } } }
```

Run `npm run build` after every source change. The host runs `dist/`, not your good intentions.

## Tools

| Tool | Does | Where |
|---|---|---|
| `filen_list_directory` | Lists a folder, directories first | everywhere |
| `filen_stat` | Type, size, mime, timestamps. Never leaks the encryption key | everywhere |
| `filen_search` | Case-insensitive substring match on **names** under a folder. Not file content | everywhere |
| `filen_read_file` | Reads text, PDF, Office, EPUB, images. See below | everywhere |
| `filen_quota` | Used and max storage | everywhere |
| `filen_get_download_link` | 30-minute link to the original file, any size | gateway only |
| `filen_write_file` | Create or replace a file. Text, or base64 for binary | write mode |
| `filen_upload_file` | Save a ChatGPT attachment into the drive | write mode |
| `filen_mkdir` | Create a folder, intermediates included | write mode |
| `filen_move` | Move or rename | write mode |
| `filen_copy` | Copy. Downloads and re-uploads, because encryption, so it is slow on big trees | write mode |
| `filen_delete` | Moves to the Filen trash. Restore from the Filen app | write mode |
| `filen_upload` / `filen_download` | Local disk to drive and back | stdio only |

What you get per mode: stdio runs all 13. The gateway runs 12 by default (`--read-only` drops it to 6). `filen_upload` and `filen_download` are never exposed online, because letting a remote caller touch your local disk is how people end up in incident reports.

Guards that are not negotiable: nothing ever calls permanent delete, the drive root `/` cannot be written, moved, copied or deleted, `..` cannot climb out of `/`, and overwriting needs an explicit `overwrite=true`.

### What `filen_read_file` can swallow

Max file size is 25 MiB.

| Type | You get |
|---|---|
| txt, md, json, csv, code, html, anything without binary bytes | UTF-8 text (UTF-16 LE with a BOM also works) |
| pdf | Text with `--- Page N ---` markers. `pages="1-5,9"` picks pages |
| scanned pdf | A hint. Pass `ocr=true` to actually read it |
| docx, odt, rtf, epub | Text, tables as pipes |
| xlsx, ods | `## Sheet: name` blocks, tab-separated |
| pptx, odp | `--- Slide N ---` blocks |
| png, jpg, gif, webp, tiff, avif | A viewable image |

How it behaves:

- **Paging:** text comes back 200,000 characters at a time (up to 1,000,000). The footer tells the model which `offset` to use next. The most recent file is cached, so paging through it does not re-download it.
- **OCR:** roughly 3 seconds per page, English only. Reads pages 1 to 10 unless you pass `pages`. The first run downloads about 5 MB of language data and caches it as `eng.traineddata` in the working directory. Photographed menus come out as abstract poetry. Real scans come out fine.
- **Images:** anything over 1 MiB or about 4 megapixels is re-encoded as JPEG, shrunk until it fits 1 MiB, with transparency flattened onto white. Multi-megabyte tool results make ChatGPT give up, and we learned that the fun way. Use `filen_get_download_link` for the original.
- **Not supported:** legacy `.doc`, `.xls`, `.ppt` (save them as the modern versions), zip, audio, video, executables. They get a clear error, not garbage.

## Online gateway

`npm run online` starts an HTTP server on `127.0.0.1:8788` and an ngrok tunnel to your static domain. Everything below lives in the same folder as `auth.json`.

1. Install ngrok and run `ngrok config add-authtoken <your-token>`.
2. Claim your free static domain at `dashboard.ngrok.com/domains`.
3. Put the bare hostname (for example `name.ngrok-free.dev`) in `ngrok-domain.txt`.
4. Run it:

```bash
npm run online                 # write mode (default)
npm run online -- --read-only  # reads only
```

The secret path segment is generated on first run and saved as `online-secret.txt`. Delete the file to rotate it. In a terminal the gateway prints the connector URLs. When its output is redirected to a file (the GUI does this) it prints only the domain, so your secret does not end up in a log.

| Route | What |
|---|---|
| `https://<domain>/<secret>/mcp/filen` | This server |
| `https://<domain>/<secret>/mcp/beeper` | Proxy to Beeper Desktop's local MCP. Enabled when `beeper-token.txt` exists |
| `https://<domain>/<secret>/mcp/gemini` | Audio transcription through Gemini. Enabled when `gemini-key.txt` exists |
| `https://<domain>/dl/<token>/<name>` | One-file download link, valid 30 minutes. Contains no secret |

Optional environment: `PORT`, `NGROK` (path to the binary), `BEEPER_URL`.

### Connecting ChatGPT

Settings, Connectors, Advanced, enable Developer mode, create a connector, paste the URL, set authentication to **None**. ChatGPT caches the tool list when you create the connector. Change the tools and it will not notice. Delete the connector, add it again, and test in a new chat.

### Control GUIs

Two front ends for the same job. Pick one. They do not know about each other, so do not run both.

- **`gateway.ahk`:** AutoHotkey v2. Double-click it.
- **`gateway-gui/`:** a native Rust (egui) rewrite with a tray icon and no script interpreter. Build it with `cargo build --release` inside `gateway-gui/`. It finds `dist\online.js` by walking up from the exe, or from `GATEWAY_ROOT` if you set it.

Both do the same things. Dark mode, because we are not animals.

- Start and Stop, with live status for the gateway, the tunnel and Beeper Desktop.
- A checkbox for Filen write access. It is ticked by default.
- Copy buttons for each connector URL.
- A collapsible live log of every request: route, method, tool, arguments, result and timing.
- Hide to tray keeps everything running. Closing the window, or Exit in the tray menu, stops the gateway and ngrok too. That is intentional.

## Security model

Be honest with yourself about this part.

- **The URL is the password.** The only credential is the random path segment. Anyone who has the connector URL can use every route behind it, including writes unless you started with `--read-only`. Do not paste it in public places. Rotating is one deleted file.
- **Beeper is not scoped by this gateway.** What it can do depends on the permissions of the Beeper token you created. Use a read-only token.
- **Download links are separate.** Each link is a random token for one file and expires in 30 minutes. Sharing a link does not reveal the gateway secret.
- **Attachment fetching is locked down.** `filen_upload_file` only fetches `https` URLs on port 443 at public addresses. Loopback, private ranges, link-local addresses and redirects are refused, checked at connect time so DNS tricks do not help.
- **The log is private.** It records tool arguments and short previews of results, including file paths and Beeper search terms. The GUI writes it to `gateway.log` next to `auth.json` and overwrites it on every start. Attachment `download_url`s and link tokens are never written to it.
- **Nothing is permanently deleted.** Trash is the ceiling.

## Source map

| File | Job |
|---|---|
| `src/index.ts` | stdio entrypoint and the `login` subcommand |
| `src/auth.ts` | session storage and the login prompt |
| `src/server.ts` | every tool and every guard |
| `src/extract.ts` | PDF, Office, OCR and image handling |
| `src/online.ts` | the gateway entrypoint and ngrok |
| `src/gateway.ts` | routing and request logging |
| `src/downloads.ts` | per-file download links |
| `src/safeFetch.ts` | the SSRF-guarded fetch |
| `src/transcribe.ts`, `src/widget.ts` | the Gemini transcription route |
| `gateway.ahk` | the AutoHotkey control GUI |
| `gateway-gui/` | the native Rust control GUI |

## Gotchas

- Search matches names only. Content search would need an index that Filen does not maintain for us.
- `filen_copy` is slow on purpose. Encrypted data has to travel to your machine and back.
- Browser downloads on ngrok's free plan may show a one-time warning page. Click through.
- This project depends on `@filen/sdk`, which is AGPL-3.0, so this repository is AGPL-3.0 as well. See [License](#license).

## Scripts

| Command | Does |
|---|---|
| `npm run build` | Compile to `dist/` |
| `npm run typecheck` | Type check without emitting |
| `npm run login` | Log in and save the session |
| `npm run online` | Start the gateway and tunnel |

If something here does not work, re-read the section above it. The problem is probably still between your chair and your keyboard.

## License

AGPL-3.0, full text in `LICENSE`. If you run a modified version as a network service, the AGPL says you owe your users the source. Do not email us about it.
