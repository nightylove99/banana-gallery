"""One JSON-speaking command line for Gallery and thin downstream adapters."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys

from .client import DEFAULT_API_BASE, GalleryClient, LegacyAdapter
from .runtime import GALLERY_ROOT, GalleryError, invalid

EXIT_CODES = {
    "invalid_input": 2,
    "network": 3,
    "timeout": 4,
    "blocked": 5,
    "cancelled": 5,
    "rate_limited": 5,
    "provider_error": 5,
    "uncertain": 6,
    "save_failed": 6,
}
FAILURE_PRIORITY = (
    "uncertain", "save_failed", "blocked", "invalid_input", "network", "timeout",
    "cancelled", "rate_limited", "provider_error",
)


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise invalid(message)

    def print_help(self, file=None):
        super().print_help(file or sys.stderr)


def _prompt_options(parser, required=False):
    group = parser.add_mutually_exclusive_group(required=required)
    group.add_argument("--prompt")
    group.add_argument("--prompt-file", metavar="PATH|-")


def _model_options(parser):
    parser.add_argument("--provider")
    parser.add_argument("--model")
    parser.add_argument("--aspect-ratio")
    parser.add_argument("--image-size")
    parser.add_argument("--quality")
    parser.add_argument("--reference-note", dest="reference_note", action="append", default=None,
                        help="Per-reference slot note (repeatable in reference order)")
    parser.add_argument("--reference-notes-file", metavar="PATH|-",
                        help="UTF-8 JSON array, one string per reference slot")


def _watch_submit_options(parser):
    parser.add_argument("--watch", action="store_true",
                        help="Submit and keep watching via SSE until settled (ideal for background tasks)")
    parser.add_argument("--watch-timeout", type=float, default=1800,
                        help="Timeout in seconds when --watch is set (0 waits until settled; default 1800)")
    parser.add_argument("--output-dir", type=Path,
                        help="With --watch, download completed image(s) into this directory")
    parser.add_argument("--preview", action="store_true",
                        help="With --watch and --output-dir, download 1024px lightweight WebP previews")
    parser.add_argument("--contact-sheet", type=Path,
                        help="With --watch, save a server-stitched JPEG contact sheet of completed work(s) here")


def _download_options(parser):
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--output-dir", type=Path, help="Defaults to a private temporary directory")
    group.add_argument("--no-download", action="store_true")


def _listing_options(parser):
    parser.add_argument("--from", dest="from_date")
    parser.add_argument("--to", dest="to_date")
    parser.add_argument("--limit", type=int, default=20)
    parser.add_argument("--cursor")


def build_parser():
    parser = Parser(description=__doc__,
                    epilog="Exit codes: 0 success, 2 invalid input, 3 connection failure, "
                           "4 timeout, 5 rejected/failed task, 6 uncertain outcome or save failure.")
    parser.add_argument("--api-base", help=f"Defaults to BANANA_GALLERY_URL or {DEFAULT_API_BASE}")
    parser.add_argument("--token", help="Bearer token; prefer BANANA_GALLERY_TOKEN to avoid shell history")
    parser.add_argument("--gallery-root", type=Path, default=GALLERY_ROOT)
    parser.add_argument("--no-start", action="store_true")
    commands = parser.add_subparsers(dest="command", required=True)

    ensure = commands.add_parser("ensure", help="Check that the Gallery API is ready")
    ensure.add_argument("--timeout", type=float, default=90)
    models = commands.add_parser("models", help="List the Gallery model catalogue")
    models.add_argument("--provider")
    models.add_argument("--available-only", action="store_true")

    generate = commands.add_parser("generate", help="Submit a generation with a stable key")
    generate.add_argument("--key", required=True)
    _prompt_options(generate, required=True)
    _model_options(generate)
    generate.add_argument("--reference", action="extend", nargs="+",
                          help="Local image path, work:#CODE (generated image), or ref:#CODE:N (Nth reference)")
    _watch_submit_options(generate)

    iterate = commands.add_parser("iterate", help="Submit a new task from a work's frozen input")
    iterate.add_argument("--from", dest="source_code", required=True)
    iterate.add_argument("--key", required=True)
    _prompt_options(iterate)
    _model_options(iterate)
    iterate.add_argument("--reference", action="extend", nargs="+",
                         help="Replace all references with local path(s) or work:#CODE / ref:#CODE:N handles")
    iterate.add_argument("--append-reference", action="extend", nargs="+",
                         help="Append local path(s) or work:#CODE / ref:#CODE:N handles")
    iterate.add_argument("--replace-reference", action="append", metavar="SLOT=SOURCE",
                         help="Replace 1-based reference slot with local path or work:#CODE / ref:#CODE:N")
    iterate.add_argument("--remove-reference", action="append", type=int, metavar="SLOT",
                         help="Remove 1-based reference slot")
    iterate.add_argument("--clear-references", action="store_true")
    _watch_submit_options(iterate)

    batch = commands.add_parser("batch", help="Submit a manifest or resume a batch state")
    batch_input = batch.add_mutually_exclusive_group(required=True)
    batch_input.add_argument("--manifest", metavar="PATH|-",
                             help="JSON schemaVersion 1: items (recommended) or matrix (prompts x referenceGroups)")
    batch_input.add_argument("--resume", type=Path, metavar="STATE")
    batch.add_argument("--state", type=Path)
    batch.add_argument("--base-dir", type=Path)
    batch.add_argument("--submit-timeout", type=float, default=180)
    _watch_submit_options(batch)

    for name in ("status", "wait", "watch", "cancel"):
        if name == "watch":
            help_text = "Watch one or more tasks or a batch via SSE until settled (defaults to no download)"
        else:
            help_text = f"{name.capitalize()} one or more tasks or a whole batch"
        command = commands.add_parser(name, help=help_text)
        if name == "cancel":
            target = command.add_mutually_exclusive_group(required=True)
            target.add_argument("task_id", nargs="?")
            target.add_argument("--batch", type=Path, metavar="STATE")
            target.add_argument("--key", help="Look up a submission by its stable key")
        else:
            command.add_argument("task_ids", nargs="*", metavar="TASK_ID")
            command.add_argument("--batch", type=Path, metavar="STATE")
            command.add_argument("--key", help="Look up a submission by its stable key")
        if name == "wait":
            command.add_argument("--timeout", type=float, default=180)
            _download_options(command)
            command.add_argument("--preview", action="store_true",
                                 help="Download 1024px lightweight WebP preview instead of full-resolution original")
            command.add_argument("--contact-sheet", type=Path,
                                 help="Save a server-stitched JPEG contact sheet of completed work(s) here")
        elif name == "watch":
            command.add_argument("--timeout", type=float, default=1800,
                                 help="Timeout in seconds (0 waits until settled; default 1800)")
            command.add_argument("--output-dir", type=Path,
                                 help="Download completed image(s) into this directory; default: no download")
            command.add_argument("--preview", action="store_true",
                                 help="With --output-dir, download 1024px lightweight WebP preview instead of full original")
            command.add_argument("--contact-sheet", type=Path,
                                 help="Save a server-stitched JPEG contact sheet of completed work(s) here")

    inspect = commands.add_parser("inspect", help="Read one or more works and their frozen generation context")
    inspect.add_argument("codes", nargs="+", metavar="CODE")
    _download_options(inspect)
    inspect.add_argument("--preview", action="store_true",
                         help="Download 1024px lightweight WebP preview(s) instead of full-resolution original(s)")
    inspect.add_argument("--contact-sheet", type=Path,
                         help="Save a server-stitched JPEG contact sheet of the inspected work(s) here")
    works = commands.add_parser("works", help="List gallery entries newest first, ignoring pins")
    recipes = commands.add_parser("recipes", help="List gallery entries with optional complete prompts")
    for listing in (works, recipes):
        _listing_options(listing)
        listing.add_argument("--query")
        listing.add_argument("--favorites", action="store_true", help="Only return favorited entries")
        listing.add_argument("--tag", action="append", help="Filter by tag (repeatable)")
        listing.add_argument("--group", help="Filter by collection/group ID or unique name")
        listing.add_argument("--model", help="Filter by model (provider:model)")
        listing.add_argument("--full-prompt", action="store_true")
        listing.add_argument("--compact", action="store_true",
                             help="Compact digest (workCode, title, date, favorited, tags, model, aspectRatio)")

    history = commands.add_parser("history", help="List compact task history")
    _listing_options(history)
    history.add_argument("--status", action="extend", nargs="+")
    history.add_argument("--provider")

    save = commands.add_parser("save-recipe", help="Save a new gallery entry from an existing entry or a local image")
    source = save.add_mutually_exclusive_group(required=True)
    source.add_argument("--from", dest="source_code")
    source.add_argument("--image", type=Path)
    _prompt_options(save)
    save.add_argument("--title")
    save.add_argument("--tag", action="extend", nargs="+")
    save.add_argument("--source-type")

    tags_cmd = commands.add_parser("tags", help="List tags across active gallery entries")
    tags_cmd.add_argument("--counts", action="store_true", help="Include usage counts sorted descending")

    tag_add = commands.add_parser("tag-add", help="Add tag(s) to one or more active works via /api/v1")
    tag_add.add_argument("--tag", dest="tags", action="append", required=True)
    tag_add.add_argument("--code", "--id", dest="codes", action="append", required=True, metavar="CODE")

    tag_remove = commands.add_parser("tag-remove", help="Remove tag(s) from one or more active works via /api/v1")
    tag_remove.add_argument("--tag", dest="tags", action="append", required=True)
    tag_remove.add_argument("--code", "--id", dest="codes", action="append", required=True, metavar="CODE")

    annotate = commands.add_parser("annotate", help="Update title and/or notes on an active work via /api/v1")
    annotate.add_argument("code")
    annotate.add_argument("--title")
    annotate.add_argument("--notes")

    groups_cmd = commands.add_parser("groups", help="List collections/groups via /api/v1")
    groups_cmd.add_argument("--asset-type", choices=("work", "recipe"))

    create_group = commands.add_parser("create-group", help="Create a collection/group via /api/v1")
    create_group.add_argument("--name", required=True)
    create_group.add_argument("--asset-type", choices=("work", "recipe"), default="work")
    create_group.add_argument("--code", "--id", dest="codes", action="append", default=[], metavar="CODE")

    group_add = commands.add_parser("group-add", help="Add work(s) to a collection/group via /api/v1")
    group_add.add_argument("--group", required=True, metavar="ID_OR_NAME")
    group_add.add_argument("--code", "--id", dest="codes", action="append", required=True, metavar="CODE")

    group_remove = commands.add_parser("group-remove", help="Remove work(s) from a collection/group via /api/v1")
    group_remove.add_argument("--group", required=True, metavar="ID_OR_NAME")
    group_remove.add_argument("--code", "--id", dest="codes", action="append", required=True, metavar="CODE")

    submit = commands.add_parser("submit", help="Compatibility alias: iterate with only a new prompt")
    submit.add_argument("--from", dest="source_code", required=True)
    submit.add_argument("--prompt-file", required=True)
    submit.add_argument("--key", required=True)
    inspire = commands.add_parser("inspire", help="Compatibility gallery search with complete prompts")
    inspire.add_argument("--query", required=True)
    inspire.add_argument("--limit", type=int, default=5)
    return parser


def _text(source):
    try:
        if source != "-":
            return Path(source).expanduser().read_bytes().decode("utf-8")
        stream = getattr(sys.stdin, "buffer", None)
        if stream is None:
            return sys.stdin.read()
        return stream.read().decode("utf-8").replace("\r\n", "\n").replace("\r", "\n")
    except (OSError, UnicodeError) as error:
        raise invalid(f"Cannot read {source}: {error}") from error


def _json_input(source, label):
    try:
        return json.loads(_text(source), parse_constant=_invalid_json_constant)
    except ValueError as error:
        raise invalid(f"Invalid {label} JSON: {error}") from error


def _invalid_json_constant(value):
    raise ValueError(f"Unexpected JSON constant {value}")


def _prepare(args):
    if args.command in {"generate", "iterate", "save-recipe", "submit"}:
        direct_prompt = getattr(args, "prompt", None)
        notes_file = getattr(args, "reference_notes_file", None)
        inline_notes = getattr(args, "reference_note", None)
        if notes_file is not None and inline_notes is not None:
            raise invalid("Cannot combine --reference-note and --reference-notes-file")
        if args.prompt_file == "-" and notes_file == "-":
            raise invalid("Only one of prompt and reference notes can read stdin")
        if args.command == "save-recipe":
            provided = args.prompt_file is not None or direct_prompt is not None
            if (args.image is not None) != provided:
                raise invalid("--image requires a prompt; --from does not accept one")
        args.prompt = _text(args.prompt_file) if args.prompt_file is not None else direct_prompt
        if inline_notes is not None:
            args.reference_notes = list(inline_notes)
        else:
            args.reference_notes = _json_input(notes_file, "reference notes") if notes_file is not None else None
        if notes_file is not None and not isinstance(args.reference_notes, list):
            raise invalid("Reference notes file must contain a JSON array")
    if args.command == "iterate":
        parsed_replaces = []
        for entry in (getattr(args, "replace_reference", None) or []):
            slot_text, sep, source = entry.partition("=")
            if not sep or not source.strip():
                raise invalid(f"Invalid --replace-reference format (expected SLOT=SOURCE): {entry}")
            try:
                slot = int(slot_text.strip())
            except ValueError as error:
                raise invalid(f"Invalid slot index in --replace-reference: {entry}") from error
            parsed_replaces.append((slot, source.strip()))
        args.parsed_replace_references = parsed_replaces or None
    if args.command in {"generate", "iterate", "batch"}:
        if (getattr(args, "output_dir", None) is not None or getattr(args, "preview", False)
                or getattr(args, "contact_sheet", None) is not None) and not getattr(args, "watch", False):
            raise invalid("--output-dir, --preview, and --contact-sheet require --watch")
    if args.command in {"status", "wait", "watch"}:
        provided = sum((bool(args.task_ids), args.batch is not None, args.key is not None))
        if provided != 1:
            raise invalid(f"{args.command} requires exactly one of TASK_ID(s), --batch, or --key")
        args.task_id = args.task_ids[0] if len(args.task_ids) == 1 else None
    if args.command == "inspect":
        args.code = args.codes[0] if len(args.codes) == 1 else None
    if args.command == "batch":
        if args.resume is not None and (args.state is not None or args.base_dir is not None):
            raise invalid("--state and --base-dir are only valid with --manifest")
        if args.manifest is not None:
            args.manifest_value = _json_input(args.manifest, "manifest")
            if args.base_dir is None and args.manifest != "-":
                args.base_dir = Path(args.manifest).expanduser().resolve().parent


def _attach_contact_sheet(client, result, sheet_path):
    if sheet_path is None:
        return result
    codes = []
    if isinstance(result.get("items"), list):
        for item in result["items"]:
            if isinstance(item, dict) and item.get("workCode"):
                codes.append(item["workCode"])
    elif result.get("workCode"):
        codes.append(result["workCode"])
    if codes:
        result["contactSheetPath"] = client.build_contact_sheet(codes[:16], sheet_path)
    return result


def _dispatch(client, args):
    command = args.command
    ready = client.ensure_ready(args.timeout if command == "ensure" else 90)
    if command == "ensure":
        return {"ready": True, "apiBase": ready.api_base, "started": ready.started,
                "session": ready.session, "account": ready.account}
    if command == "models":
        return client.list_models(args.provider, args.available_only)
    if command in {"generate", "iterate"}:
        params = {arg: getattr(args, arg) for arg in
                  ("provider", "model", "aspect_ratio", "image_size", "quality", "reference_notes")}
        params["references"] = args.reference
        if command == "generate":
            submitted = client.generate(args.key, args.prompt, **params)
        else:
            submitted = client.iterate(args.source_code, args.key, prompt=args.prompt,
                                       append_references=args.append_reference,
                                       replace_references=args.parsed_replace_references,
                                       remove_references=args.remove_reference,
                                       clear_references=args.clear_references, **params)
        if getattr(args, "watch", False) and submitted.get("id") and not submitted.get("failure"):
            print(f"Submitted task: {submitted['id']} (key={args.key})", file=sys.stderr, flush=True)
            watched = client.watch_task(submitted["id"], timeout=args.watch_timeout,
                                        output_dir=args.output_dir, download=args.output_dir is not None,
                                        preview=args.preview)
            return _attach_contact_sheet(client, watched, args.contact_sheet)
        return submitted
    if command == "batch":
        if args.resume:
            submitted = client.batch.resume(args.resume, timeout=args.submit_timeout)
        else:
            submitted = client.batch.submit(args.manifest_value, state_path=args.state,
                                            base_dir=args.base_dir, timeout=args.submit_timeout)
        if getattr(args, "watch", False):
            print(f"Batch state: {submitted['statePath']}", file=sys.stderr, flush=True)
            watched = client.batch_watch(submitted["statePath"], timeout=args.watch_timeout,
                                         output_dir=args.output_dir, download=args.output_dir is not None,
                                         preview=args.preview)
            return _attach_contact_sheet(client, watched, args.contact_sheet)
        return submitted
    if command == "status":
        if args.key is not None:
            return client.get_task_status_by_key(args.key)
        if args.batch:
            return client.batch_status(args.batch)
        return client.get_task_status(args.task_ids[0]) if len(args.task_ids) == 1 else client.get_tasks_status(args.task_ids)
    if command == "cancel":
        if args.key is not None:
            return client.cancel_task_by_key(args.key)
        return client.batch_cancel(args.batch) if args.batch else client.cancel_task(args.task_id)
    if command == "wait":
        if args.key is not None:
            res = client.wait_for_key(args.key, timeout=args.timeout, output_dir=args.output_dir,
                                      download=not args.no_download, preview=args.preview)
        elif args.batch:
            res = client.batch_wait(args.batch, timeout=args.timeout, output_dir=args.output_dir,
                                    download=not args.no_download, preview=args.preview)
        elif len(args.task_ids) == 1:
            res = client.wait_for_task(args.task_ids[0], timeout=args.timeout, output_dir=args.output_dir,
                                       download=not args.no_download, preview=args.preview)
        else:
            res = client.wait_for_tasks(args.task_ids, timeout=args.timeout, output_dir=args.output_dir,
                                        download=not args.no_download, preview=args.preview)
        return _attach_contact_sheet(client, res, args.contact_sheet)
    if command == "watch":
        download = args.output_dir is not None
        if args.key is not None:
            res = client.wait_for_key(args.key, timeout=args.timeout, output_dir=args.output_dir,
                                      download=download, use_sse=True, allow_infinite=True, preview=args.preview)
        elif args.batch:
            res = client.batch_watch(args.batch, timeout=args.timeout, output_dir=args.output_dir,
                                     download=download, preview=args.preview)
        elif len(args.task_ids) == 1:
            res = client.watch_task(args.task_ids[0], timeout=args.timeout, output_dir=args.output_dir,
                                    download=download, preview=args.preview)
        else:
            res = client.watch_tasks(args.task_ids, timeout=args.timeout, output_dir=args.output_dir,
                                     download=download, preview=args.preview)
        return _attach_contact_sheet(client, res, args.contact_sheet)
    if command == "inspect":
        if len(args.codes) == 1:
            res = client.inspect_work(args.codes[0], output_dir=args.output_dir,
                                      download=not args.no_download, preview=args.preview)
        else:
            res = client.inspect_works(args.codes, output_dir=args.output_dir,
                                       download=not args.no_download, preview=args.preview)
        return _attach_contact_sheet(client, res, args.contact_sheet)
    if command == "tags":
        return client.list_tags(counts=args.counts)
    if command in {"tag-add", "tag-remove"}:
        results = [
            client.update_work_tags(code, add=args.tags if command == "tag-add" else None,
                                    remove=args.tags if command == "tag-remove" else None)
            for code in args.codes
        ]
        return results[0] if len(results) == 1 else {"items": results}
    if command == "annotate":
        return client.update_work_notes(args.code, notes=args.notes, title=args.title)
    if command == "groups":
        return client.list_groups(asset_type=args.asset_type)
    if command == "create-group":
        return client.create_group(args.name, asset_type=args.asset_type, work_codes=args.codes)
    if command in {"group-add", "group-remove"}:
        return client.update_group_items(
            args.group,
            add=args.codes if command == "group-add" else None,
            remove=args.codes if command == "group-remove" else None,
        )
    if command in {"works", "recipes", "history"}:
        params = {field: getattr(args, field) for field in ("from_date", "to_date", "limit", "cursor")}
        if command == "history":
            return client.list_history(status=args.status, provider=args.provider, **params)
        if command == "recipes":
            return client.list_recipes(query=args.query, full_prompt=args.full_prompt,
                                       favorites=args.favorites, tags=args.tag, group=args.group,
                                       model=args.model, compact=args.compact, **params)
        return client.list_works(query=args.query, full_prompt=args.full_prompt,
                                 favorites=args.favorites, tags=args.tag, group=args.group,
                                 model=args.model, compact=args.compact, **params)
    if command == "save-recipe":
        updates = {"title": args.title, "tags": args.tag, "source_type": args.source_type}
        if args.image is not None:
            return client.save_recipe_from_image(args.image, args.prompt, **updates)
        return client.save_recipe_from_work(args.source_code, **updates)
    legacy = LegacyAdapter(client)
    if command == "submit":
        return legacy.submit_iteration(args.source_code, args.prompt, args.key)
    return legacy.find_recipes(args.query, args.limit)


def _exit(command, result):
    if command not in {"generate", "iterate", "batch", "status", "wait", "watch"}:
        return 0
    failures = [row["failure"]["category"] for row in result.get("items", []) if row.get("failure")]
    if result.get("failure"):
        failures.append(result["failure"]["category"])
    if result.get("timedOut"):
        failures.append("timeout")
    category = next((name for name in FAILURE_PRIORITY if name in failures), None)
    return EXIT_CODES.get(category, 5 if failures else 0)


def _token_redactor(argv):
    # Capture even malformed invocations: argparse can echo their unrecognized arguments.
    values = [os.environ.get("BANANA_GALLERY_TOKEN", "")]
    for index, arg in enumerate(argv):
        if arg == "--":
            break
        option, equals, value = arg.partition("=")
        if option.startswith("--t") and "--token".startswith(option):
            values.append(value if equals else (argv[index + 1] if index + 1 < len(argv) else ""))
    secrets = sorted({value.strip() for value in values if value.strip()}, key=len, reverse=True)

    def redact(value):
        if isinstance(value, str):
            for secret in secrets:
                value = value.replace(secret, "[redacted]")
        elif isinstance(value, dict):
            return {key: redact(item) for key, item in value.items()}
        elif isinstance(value, (list, tuple)):
            return [redact(item) for item in value]
        return value

    return redact


def main(argv=None, *, default_generate_params=None, default_source_type=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    redact = _token_redactor(argv)
    try:
        args = build_parser().parse_args(argv)
        _prepare(args)
        client = GalleryClient(args.api_base, gallery_root=args.gallery_root, no_start=args.no_start, token=args.token,
                               default_generate_params=default_generate_params, default_source_type=default_source_type)
        result = _dispatch(client, args)
        if args.command == "batch" and not getattr(args, "watch", False):
            print(redact(f"Batch state: {result['statePath']}"), file=sys.stderr)
        code = _exit(args.command, result)
    except GalleryError as error:
        print(redact(str(error)), file=sys.stderr)
        result, code = {"error": error.as_dict()}, EXIT_CODES[error.category]
    except (OSError, ValueError) as error:
        print(redact(str(error)), file=sys.stderr)
        result, code = {"error": invalid(str(error)).as_dict()}, 2
    except KeyboardInterrupt:
        result, code = {"error": {"category": "cancelled", "message": "Interrupted"}}, 5
    print(json.dumps(redact(result), ensure_ascii=True, allow_nan=False))
    return code
