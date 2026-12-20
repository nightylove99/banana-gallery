---
name: banana-gallery
description: Use Banana Gallery to inspect images by work code, generate or iterate prompts, reuse external outfit, expression, or pose references, submit resumable reference matrices, or save reusable entries from another project into the unified gallery.
---

# Banana Gallery

Use the CLI from the same Banana Gallery checkout or distribution as this skill. The CLI is Python 3.10+ and uses only the standard library. From an external project, keep its working directory and invoke the Gallery script by absolute path:

```sh
python3 "/path/to/banana-gallery/scripts/banana-gallery.py" ensure
python3 "/path/to/banana-gallery/scripts/banana-gallery.py" models --available-only
```

On Windows use `py -3 "C:\path\to\banana-gallery\scripts\banana-gallery.py"` (for a Windows ZIP, the script is under `app\scripts\`). If the launcher is missing, use `python` when it reports Python 3.10+. Quote any reference or output path containing spaces. Below, `python3 scripts/banana-gallery.py` represents that invocation.

Set `BANANA_GALLERY_URL` to the instance's HTTP(S) origin; the default is `http://127.0.0.1:3333`. If the instance owner provides an Agent token, inject it as `BANANA_GALLERY_TOKEN` from the environment. Do not write it to the project, manifest, or conversation. `--api-base` and `--token` override the environment when placed before the subcommand. Windows and remote URLs never start the service automatically; if a local source checkout is offline, run `npm start` after building it, or use `gallery.cmd start` for a Windows ZIP. For a remote instance use its provided HTTPS entry point. Run `ensure` and `models --available-only` before submitting; the catalogue shows available providers, model IDs, and reference limits.

Use `models --available-only` to check each model's `supportedAspectRatios` and `supportedResolutions`. When you want a specific aspect ratio, pass `--aspect-ratio` to `generate` or `iterate`, or set `aspectRatio` in the batch manifest. Refresh the catalogue after the owner changes image channels in the local web settings. Provider credentials are managed by the owner, not through the Agent API.

The host owner can optionally enable server-side JPEG archiving of newly saved generated works. It does not change Agent receipts or CLI downloads. Agent tokens cannot inspect archive status, retry delivery, or configure or browse the host target.

## First run: zero-cost demo

```sh
python3 scripts/banana-gallery.py generate --provider demo --model banana-demo-v1 --key setup-demo-001 --prompt "An offline setup check"
python3 scripts/banana-gallery.py wait TASK_ID --no-download
```

Use the `id` returned by `generate` as `TASK_ID`. Demo stores a local placeholder; it does not interpret prompts or accept references. If demo is disabled, do not substitute a billable model without approval.

## Prompt iteration

1. Write the prompt as a UTF-8 file (or pass `--prompt-file -` via stdin) and submit. Prefer `generate --key PROJECT-SCENE-v1 --prompt-file prompt.txt --provider PROVIDER --model MODEL --watch` in a background shell command so submission and SSE completion watching happen in one turn (use repeatable `--reference-note "slot note"` instead of creating a separate notes JSON file). When running in an agent that wakes up on background command exit, end your turn right after launching `--watch` / `watch` and let completion wake you up with the `#workCode`.
2. Use `works` to discover entries and owner taste: supports `--query "#WORKCODE"`, `--favorites`, repeatable `--tag`, `--group`, `--model`, `--full-prompt`, and `--compact` (a lightweight digest ideal for reviewing 50–200 recent or favorited works without filling context). `inspect "#CODE1" "#CODE2" --no-download` supports one or multiple work codes in a single call and returns each work's current prompt, notes and references separately from the original generation snapshot. Omit `--no-download` to download the image and current references. Quote codes to preserve `#` in shell commands.
3. Submit an intentional new iteration with `iterate --from "#WORKCODE" --key PROJECT-SCENE-v2 --prompt-file revised.txt --watch`. This reuses the frozen model and ordered references unless overridden; use `--replace-reference 1=local.jpg` (or `1=work:#OTHER` / `1=ref:#OTHER:3`) and `--remove-reference 2` to edit individual reference slots without downloading and re-uploading. If no unambiguous frozen input exists, use `generate` with explicit inputs instead. Generation results automatically enter the unified gallery. Organize and reuse the existing entry with `annotate`, `tag-add`, or `group-add`; no copy is needed. Use `import --image IMAGE --prompt-file prompt.txt` for an external local image and prompt, or `copy --from "#WORKCODE"` only when you need an independent entry.

`inspect` and `wait` downloads do not overwrite existing files; use the actual `imagePath` or `references[].path` returned by the CLI, since filenames may gain a numeric suffix. For quick multi-work or batch visual triage, you can also request `--contact-sheet sheet.jpg` (a single server-stitched grid), or download full originals with `--output-dir` whenever fine visual details matter. Non-destructive organization commands (`tags [--counts]`, `tag-add`, `tag-remove`, `annotate`, `groups`, `create-group`, `group-add`, `group-remove`) all route through scoped `/api/v1` endpoints; favorites and destructive actions remain human-only.

## External reference collections

Select only the image files needed from the external project, or reference existing gallery assets directly with `work:#WORKCODE` (the work's generated image) or `ref:#WORKCODE:N` (the work's 1-based Nth reference image) — no download-and-reupload needed. Local paths are on the **CLI machine**; the CLI uploads bytes, not server-side paths. For a single image use `generate --key PROJECT-LOOK-v1 --prompt-file prompt.txt --provider PROVIDER --model MODEL --reference "references/coat.png" --reference "ref:#OLD:3"`. Ensure the model supports the number of references.

Use decodable raster files with the correct format for their extension; the server verifies the uploaded bytes and returns the filenames to use for subsequent requests.

For multiple heterogeneous scenes or prompts (the common creative-exploration case), prefer a flat `items` manifest (each item may use `prompt` or `promptFile`, optional `references`, `referenceNotes`, `aspectRatio`, `imageSize`). For Cartesian combinations (`prompts × referenceGroups`), adapt [batch-matrix.json](examples/batch-matrix.json) (two prompts × two reference groups submit **four tasks**, not two). Confirm the count, model, and expected cost before running a batch. Use a state path that survives the session:

```sh
python3 scripts/banana-gallery.py batch --manifest batch-items.json --base-dir "/path/to/asset-project" --state gallery-batch.json --watch
python3 scripts/banana-gallery.py status --batch gallery-batch.json
python3 scripts/banana-gallery.py cancel --batch gallery-batch.json
python3 scripts/banana-gallery.py batch --resume gallery-batch.json
python3 scripts/banana-gallery.py watch --batch gallery-batch.json
```

Without `--base-dir`, references are relative to the manifest's directory. `status` and `wait` only observe; `--resume` continues unconfirmed items with their original keys. Do not start a fresh batch to recover a lost response. Change the example paths and provider/model to match the selected files and available catalogue; demo cannot run this reference matrix.

## Receipts and reporting

For high-resolution or queued jobs, prefer `watch` (SSE-backed, default 30 min timeout, `--timeout 0` waits until settled, defaults to no download) over short `wait` loops; `status`, `wait`, and `watch` all accept multiple task IDs (`watch ID1 ID2 ...`), `--key`, or `--batch STATE`. Task receipts include `queueSummary` (`running` / `queued`) and `queuePosition` while queued, so you do not need to poll `history` to check queue congestion. A local timeout does not cancel the task.

Direct HTTP clients can query multiple receipts with `POST /api/v1/tasks/query` and `{"ids":[...]}`. When present, `providerWaitReason: "upstream_retry"` identifies a mandatory wait until `providerCooldownUntil`.

If batch submission gets HTTP `401`, correct the token and resume the same state file. When `workSavePending` is true, even a save error can be temporary: keep waiting on the existing task instead of submitting again.

Give every new generation a stable `--key` (batch state persists its per-item keys). After a timeout or missing receipt, check `status --key ORIGINAL_KEY` first, or `status TASK_ID` if the ID is known. If the server confirms the key is absent, retry only with the **same key and identical input**. Do not work around a conflict or an uncertain result by submitting a new key. Accepted tasks can retry transient upstream failures automatically; poll the existing task rather than starting another. For an entry-point `429`, honor `Retry-After` or wait for a queue slot and keep the same key and input. A failed task with an uncertain result may still have been processed upstream; do not treat it as permission to submit again. Report each saved `#workCode`; distinguish unresolved tasks from work confirmed in the gallery. For direct HTTP reference uploads, reuse the same `Idempotency-Key` to recover a lost upload response (see the API v1 guide).

When monitoring a known task, use its ID or key rather than repeatedly listing history. To cancel a queued task before it starts running, use `cancel TASK_ID`, `cancel --key ORIGINAL_KEY`, or `cancel --batch STATE.json` (already running or finished tasks cannot be cancelled; batch cancel cancels remaining queued items and skips items that have already started or finished). For direct HTTP integration, see [the API v1 guide](../../doc/api-v1.md) in the same checkout.
