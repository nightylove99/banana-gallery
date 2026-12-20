# Banana Gallery Agent API v1

Base URL: `http://127.0.0.1:3333/api/v1` for the default local instance. For remote clients use the instance's HTTPS origin. All responses are JSON except protected image downloads. The legacy synchronous `POST /api/generate` now returns `410 SYNC_GENERATE_RETIRED`; submit to the asynchronous task queue instead.

## Authentication

`GET /api/v1/health` is public. A local interactive request without a token keeps the existing loopback session. To authorize an external Agent, set a high-entropy `BANANA_GALLERY_API_TOKEN` in the **server** environment and restart the server. Use a URL-safe random value (for example, 32 random bytes encoded as hex). The client sends `Authorization: Bearer <token>`; the Python CLI reads the value from `BANANA_GALLERY_TOKEN` and the origin from `BANANA_GALLERY_URL`. An invalid or unconfigured Bearer token returns `401` rather than falling back to the interactive session.

A valid token uses the same gallery but can only query, read protected assets (including stitched contact sheets), upload or reuse references from active works, submit, watch, check, and cancel queued tasks, import client image bytes and copy active gallery entries, and manage non-destructive metadata (tags, notes/title, and collection membership). It cannot toggle favorites, merge or delete entries, delete collections, change or purge trash, manage backups, access provider credentials, or import from server-side paths. These operations return `403` even on the local listener. No token is required for normal local web use.

In `cloudflare_access` mode, the remote origin accepts a valid Agent token or the existing Cloudflare Access identity. Keep the browser UI behind Access and tunnel only to the remote origin (`3334` by default), not to either local port. Cloudflare can reject a request before it reaches Gallery: configure the edge to allow authorized machine requests through to the intended API paths and preserve `Authorization`. The v1 paths below and returned `/api/assets/…` URLs cover direct HTTP use. The compatibility CLI also uses `/api/session`, `/api/account/summary`, `/api/generation/models`, `/api/images` (GET), `/api/gallery/works/by-code/:code/context`, `/api/references/upload` and `/api/generation-tasks*`. Do not expose the interactive UI to solve an edge-authentication failure.

## Optional host-side archive

The host owner can set `BANANA_GALLERY_ARCHIVE_DIR` to an **existing absolute directory**, mount the intended disk, and run `npm run archive:init` on the host (use `npm.cmd` on Windows if needed, or `gallery.cmd archive:init` from a Windows ZIP; keep the variable set when starting it). Initialization binds the disk marker to `.archive-config.json` in the Gallery data directory. All target directories must already exist and must not traverse symlinks or junctions.

Edit that local config to sort new generated works. A rule matches when the prompt contains its literal `match` and none of its optional `exclude` phrases. Gallery uses the first matching rule, and both checks are case-insensitive. For example, `{ "match": "三视图", "exclude": ["参考图"], "subdir": "三视图" }` skips prompts that mention “参考图” and lets later rules match. A rule without `target` uses the main directory and requires `subdir`; use `""` for the root. If nothing matches, Gallery uses the main directory's `defaultSubdir`.

To use a separate directory, add `"targets": { "characterSheets": { "dir": "/absolute/path/to/character-sheets" } }` and set `"target": "characterSheets"` on the desired rule. If you omit `subdir`, the work goes directly into that target's root. Mount all configured directories and run `npm run archive:init` again to read or create their authorization markers and fill in `targetToken`; do not edit tokens by hand. Start or restart Gallery after changing the config.

Existing jobs keep their original token and relative path. If a disk is missing, its marker differs, or its target is removed from the config, queued jobs wait rather than falling back to another directory. Restore the original authorized target to resume. Gallery never moves or deletes published copies. An initialized target is not a backup of the Gallery index or original files.

Archive delivery runs after the generated work is saved and does not change the Agent response or CLI download behavior. Only interactive sessions may use `GET /api/archive/status` or parameterless `POST /api/archive/retry`; neither returns a host path or marker token. There is no web API to initialize, select, or browse a target, and scoped Agent tokens cannot read archive status or trigger retries.

## Endpoints

| Method and path | Request and response |
| --- | --- |
| `GET /health` | `{status, version, authMode}`. |
| `GET /models` | `{defaultModel, defaultSettings?, models}`; each model entry includes availability, `supportedAspectRatios`, and `supportedResolutions`. |
| `GET /works` | Lists the unified gallery as `{items, total, nextCursor}`. All entries have a stable `workCode`; existing work codes never change. Search text or a code with `q`; filter dates with `from` / `to` (`YYYY-MM-DD`), favorites with `favorites=true`, tags with repeatable `tag`, collection with `group` (ID or unique exact name), and model with `model` (`provider:model`). The HTTP endpoints return up to 60 entries if `limit` is omitted; an explicit integer `limit` of 1–200 (including 200) is accepted. Pass `nextCursor` as `cursor` for the next page. Newest first by default. Use `fields=full` for complete prompts, `fields=compact` for a lightweight digest (`workCode`, `title`, `createdAt`, `favorited`, `tags`, `model`, `aspectRatio`, `assetType`), or explicitly pass `assetType=work\|recipe` to filter by legacy classification. |
| `GET /works/:code/context` | Any active gallery entry: `id`, `workCode`, protected `imageUrl`, and its **current** `prompt`, `notes` and ordered `references` (with per-reference notes). The original submitted prompt, parameters and reference filenames/notes are separately frozen in `generationTask.input`; `generationTask` is `null` when unavailable or ambiguous. URL-encode the leading `#`, e.g. `%23ABC123`. |
| `POST /works/import` | Multipart upload: JPG/PNG/WebP bytes in `image` and a nonempty `prompt` (up to 20,000 characters), plus optional `title`, `tags` (JSON string array), and `sourceType`. Client uploads only; no server-side paths. Returns the new entry with `id`, `workCode`, `prompt` and `tags`. |
| `POST /works/:code/copy` | JSON `{title?, tags?, sourceType?}`; accepts a URL-encoded work code or an entry ID. Returns the new entry with its own `id` and `workCode`. Shares the original image and reference files, retains the generation snapshot and source lineage, and does not copy collection membership. Title, tags and source type are inherited unless explicitly overridden. Missing or trashed sources return `404`. |
| `POST /references/upload` | Multipart files under the repeated field `references` (up to 16 JPG/PNG/WebP/GIF/AVIF files). Returns `{filenames}` in upload order. The total multipart request is limited to 101 MiB. To recover a lost response, repeat the same upload with its original `Idempotency-Key` header (1–128 printable ASCII characters, no spaces); a successful receipt survives service restart for up to two hours. Use the returned names in a task before the upload lease expires. |
| `POST /references/from-work` | JSON `{workCode, source?: "image"\|"reference", referenceIndex?}`. Resolves an active in-workspace gallery entry's generated image (`source: "image"`, copied into a claimable reference receipt) or 1-based reference slot (`source: "reference"`, reused directly without copying) and returns `{filename, workCode, source, referenceIndex?, note?}` ready for `POST /tasks`. Rejects trashed/unavailable works (`404`) and never accesses arbitrary host paths. |
| `POST /tasks` | JSON `{key, provider, model, prompt, referenceFilenames?, referenceNotes?, aspectRatio?, imageSize?, quality?, sourceAssetId?, sourceTaskId?}`. Returns `202` with the task and its frozen `input`. Same key and input return the existing task, even if its model is no longer in the catalogue; changed input under the same key returns `409`. |
| `GET /tasks` | Compact page `{items, total, nextCursor}`. Filters: repeated `status`, `provider`, `from` (inclusive) / `to` (exclusive) as RFC3339 timestamps, `limit` (1–100, default 20), and `cursor`. Keep filters unchanged when following a cursor. |
| `GET /tasks/:id`, `GET /tasks/by-key/:key` | Detailed public task receipt, including `queueSummary: {running, queued}` and (while queued) 1-based `queuePosition`. The key lookup still identifies a retained trashed task with `deleted: true`. |
| `POST /tasks/query` | JSON `{ids}` (1–100 task ID strings). Returns `{tasks}` with detailed public receipts in request order, deduplicated by ID. Missing, inaccessible or trashed IDs return `{id, status: "not_found", missing: true}`. This operation is read-only. |
| `GET /tasks/events` | Server-Sent Events (`text/event-stream`) stream for 1–100 task IDs (`?ids=id1,id2` or repeated `id=`). Emits `snapshot`, incremental `update`, 15 s `: keepalive` comments, and a final `done` event before closing once all requested tasks settle (including `workSavePending` completion). |
| `POST /works/contact-sheet` | JSON `{workCodes, tileSize?}` (1–16 active works, `tileSize` 256–768, default 512). Returns a server-stitched `image/jpeg` grid with `X-Contact-Sheet-Codes` header for quick multi-work visual review. |
| `GET /tags` | Lists active gallery tags as `{items}` (`?counts=true` returns `[{tag, count}]` sorted by descending frequency). |
| `POST /works/:code/tags` | JSON `{add?, remove?}`. Idempotently adds/removes tags on an active work without touching favorites or deletion state. |
| `POST /works/:code/notes` | JSON `{title?, notes?}`. Updates title and/or notes on an active work without touching favorites or deletion state. |
| `GET /groups`, `POST /groups`, `POST /groups/:id/items` | List collections (`?assetType=work\|recipe`), create a collection (`{name, assetType?, workCodes?}`), or idempotently add/remove members (`{add?, remove?}` accepting work IDs or `#workCode`s; `:id` accepts group ID or unique exact name). Deleting collections remains forbidden for Agent tokens. |
| `POST /tasks/:id/cancel` | Cancels a `queued` task (idempotent if already `cancelled`) and returns the public task receipt. Returns `409` if the task is already running, completed, or otherwise non-cancellable. |

Task receipts include `id`, `key`, `status`, `provider`, `model`, timestamps, and `workCode` once a work is available. Receipts may include `maxRetries` (the number of extra attempts, excluding the first), and detail may include `nextRetryAt`, `result: {imageUrl, width, height}` and `workSavePending`. When a channel is waiting, `providerCooldownUntil` is its earliest possible send time, and optional `providerWaitReason` distinguishes `upstream_retry` (mandatory upstream wait), `cooldown` (local backoff), and `pacing` (spacing between requests). Failure exposes a category and retry/uncertainty flags, not upstream messages, request IDs, runner metadata, or debug paths. A task may be `failed` with `failure.uncertain: true` when the upstream result could not be confirmed; this does not establish that the provider never processed it. Check the task and its `workCode` before reporting a work as saved. Origin-relative image URLs use the same authentication; do not forward the token to other origins.

Choose `aspectRatio` from the target model's `supportedAspectRatios`; for resolution-based models, choose `imageSize` from `supportedResolutions`. Unsupported ratios or resolutions return `400` on new submissions. The accepted ratio and resolution tier are frozen in `input` for replay; they describe the request, not a guarantee of pixel dimensions. Read `result.width` and `result.height` for the generated image's actual size.

When Google is the default channel and no saved model overrides it, its default is Nano Banana 3 (`gemini-nano-banana-3`) at `2K`. Nano Banana 2.1 remains available and saved 2.1 selections are preserved; only Nano Banana 3 accepts `8K`. Nano Banana 3 requires the global endpoint when using Vertex AI, and access depends on the Google project and credentials. High-resolution results can be large and take several minutes. Use `wait TASK_ID --timeout 600` to allow for one long generation, or resume polling the same task if the wait expires; the wait does not cancel generation.

Image uploads must contain a decodable JPG, PNG, WebP, GIF, or AVIF image. A damaged file or mismatched multipart media type returns `400`. The server chooses the storage extension; use the names returned by the API, not the client filename. Protected asset responses use an image media type and `X-Content-Type-Options: nosniff`. A generation provider may support fewer reference formats than the upload endpoint.

Google Gemini and OpenAI-compatible models reflect changes made in the owner’s local web settings without restarting. Updating credentials, the Vertex region, or the OpenAI-compatible base URL also clears that channel’s shared cooldown. Query `GET /models` again after a channel or model change; credentials are never part of the Agent API.

## Typical requests

Set the client environment variables first. These examples use a POSIX shell and curl. On Windows, start the built app with `npm.cmd start` (or `gallery.cmd start` for a ZIP) and use `py -3 scripts/banana-gallery.py ensure`; the ZIP puts the script under `app\scripts\`. The CLI does not start the server on Windows. If the Python launcher is missing, use `python` when it reports Python 3.10+.

```sh
api="${BANANA_GALLERY_URL:-http://127.0.0.1:3333}/api/v1"
curl -fsS "$api/health"
curl -fsS -H "Authorization: Bearer $BANANA_GALLERY_TOKEN" "$api/models"
curl -fsS -H "Authorization: Bearer $BANANA_GALLERY_TOKEN" -H 'Content-Type: application/json' \
  -d '{"key":"first-demo-001","provider":"demo","model":"banana-demo-v1","prompt":"Offline setup test"}' \
  "$api/tasks"
curl -fsS -H "Authorization: Bearer $BANANA_GALLERY_TOKEN" "$api/tasks/by-key/first-demo-001"
```

For zero-config loopback use, omit the Bearer header. Demo uses no paid provider and accepts no references. For a reference-capable model, upload with `-F 'references=@./reference.png'` and pass the returned names as `referenceFilenames`.

Use `works` to search the unified gallery. Generation results enter it automatically; use `annotate`, `tag-add`, or `group-add` to organize an existing entry. Use `import --image IMAGE --prompt-file prompt.txt` to bring in a local image and prompt, or `copy --from "#WORKCODE"` to make an independent entry. Import applies the configured CLI default source type if one is set; copy only changes the source type when `--source-type` is explicit.

The web owner's session can copy via `POST /api/images/:id/copy`, download a dated JPEG bearing the entry's code via `GET /api/images/:id/download`, and organize historical duplicates via `GET /api/gallery/duplicate-pairs` and `POST /api/gallery/duplicate-pairs/merge`. Merging accepts `{keepId, mergeIds, expectedVersions?, onlyIdentical?}`, unions tags, collection membership and flags, and moves copies to trash without deleting their files. These management endpoints do not grant Agent tokens additional access.

While `workSavePending` is true, generation has completed but the gallery entry is not finalized. A simultaneous `workSaveError` describes the last save attempt, not a terminal failure. Both single-task and batch CLI `wait` keep polling within their timeout.

The CLI's `inspect` and `wait` downloads never replace an existing local file. If a filename is already taken, the CLI adds `-1`, `-2`, and so on before the extension. Read the actual saved path from `imagePath` or `references[].path` rather than reconstructing it from the asset URL.

## Legacy compatibility

Existing clients may still use these commands and endpoints:

- `GET /recipes` lists the same gallery as `GET /works`. The explicit `assetType=work|recipe` filter and the CLI `recipes` and `inspire` commands retain their existing behavior.
- `POST /recipes` still accepts JSON `{workId, title?, tags?, sourceType?}` for copying, or multipart `image`, `prompt`, and optional metadata for direct upload. It retains the original response shape and writes `assetType: "recipe"`; the new endpoints write `"work"`. The `save-recipe` CLI command remains available to old scripts.
- Explicit legacy collection classification is still accepted by the HTTP collection endpoints and the CLI `groups` and `create-group` commands.

## Errors and retries

Error bodies are `{error, code?}`. Use HTTP status and `code`, not the human-readable message, in client logic.

| HTTP | Meaning |
| --- | --- |
| `400` / `413` | Invalid input or request body too large. |
| `401` / `403` | Missing/invalid authorization (`INVALID_AGENT_TOKEN` for rejected Bearer credentials), or out-of-scope Agent operation (`AGENT_FORBIDDEN`). |
| `404` | Work, task or reference unavailable; `TASK_KEY_NOT_FOUND` means the key is not visible. |
| `409` | Conflict: e.g. `TASK_KEY_CONFLICT`, or a gallery cursor invalidated by an update. |
| `429` | Throttled (`RATE_LIMITED`, honor `Retry-After`) or active queue full (`QUEUE_FULL`). |
| `500` / `503` | Write not confirmed, internal error, or service/channel temporarily unavailable. |

Import and copy create an entry per successful request. If the response is lost, check the gallery before retrying.

After a timeout or missing submission receipt, check `GET /tasks/by-key/:key` first. If a retry is needed, reuse the same key and exact input. Never create a new key to work around an uncertain result.

If a batch submission was rejected with HTTP `401`, correct `BANANA_GALLERY_TOKEN` and run `batch --resume` on the original state file. The CLI keeps the original keys and skips items with confirmed task IDs.

An entry-point `429` rejects that submission before enqueueing; honor `Retry-After` or wait for a queue slot, then reuse the same key and exact input. An upstream `429` or `503` after acceptance can retry automatically up to four times; other transient service or network failures can retry a fresh generation up to twice. If an original upstream result can be retrieved, subsequent attempts only query that result. Hard quota, authentication, invalid input and content blocks do not auto-retry. The web UI can try a task early during local cooldown or pacing, but never during a mandatory upstream wait. Agent tokens cannot try tasks early.

Use the individual receipt endpoints to monitor a known task. The key lookup can still report a retained deleted receipt; lookup by ID does not expose it. Use the paginated list only to discover or filter tasks.
