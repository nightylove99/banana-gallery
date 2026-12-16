"""Stable, importable Banana Gallery client. Call ensure_ready before a session."""
from __future__ import annotations

from datetime import date
import json
import os
from pathlib import Path
import re
import time
from urllib.parse import urlencode

from .runtime import (
    GALLERY_ROOT, TERMINAL_FAILURES, GalleryError, Runtime, asset_filename,
    classify_failure, default_state_dir, invalid, remaining, segment, timeout_deadline,
)
from .submission import (
    TASKS, BatchRunner, Submission, image_bytes, image_path as local_image_path, multipart,
    parse_reference_handle, validate_key,
)

DEFAULT_API_BASE = "http://127.0.0.1:3333"
MODEL_OPTIONS = {"provider", "model", "aspectRatio", "imageSize", "quality"}
IMAGES = "/api/images"


def _string_units(value, label, limit, *, nonempty=False):
    if not isinstance(value, str) or (nonempty and not value.strip()):
        raise invalid(f"{label} must be {'a nonempty' if nonempty else 'a'} string")
    try:
        count = len(value.encode("utf-16-le")) // 2
    except UnicodeError as error:
        raise invalid(f"{label} contains invalid Unicode") from error
    if count > limit:
        raise invalid(f"{label} must be at most {limit} UTF-16 code units")


def _references(values):
    if values is None:
        return []
    if not isinstance(values, (list, tuple)):
        raise invalid("References must be a sequence of local image paths or work:/ref: handles")
    return [str(value) if parse_reference_handle(value) is not None else Path(value) for value in values]


def _object(value, label, *required):
    if not isinstance(value, dict) or any(not value.get(name) for name in required):
        raise GalleryError("network", f"Invalid Gallery {label} response")
    return value


def _options(provider, model, aspect_ratio, image_size, quality):
    return {name: value for name, value in {
        "provider": provider, "model": model, "aspectRatio": aspect_ratio,
        "imageSize": image_size, "quality": quality,
    }.items() if value is not None}


def _validate_day(value):
    if value is None:
        return
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value):
        raise invalid("Gallery date filters use YYYY-MM-DD")
    try:
        date.fromisoformat(value)
    except ValueError as error:
        raise invalid("Gallery date filters must be valid calendar dates") from error


class GalleryClient:
    def __init__(self, api_base=None, *, gallery_root=GALLERY_ROOT, no_start=False,
                 state_dir=None, default_generate_params=None, default_source_type=None,
                 poll_interval=1.0, token=None):
        if api_base is None:
            api_base = os.environ.get("BANANA_GALLERY_URL") or DEFAULT_API_BASE
        self.runtime = Runtime(api_base, gallery_root, no_start,
                               state_dir if state_dir is not None else default_state_dir(), token=token)
        self.submission = Submission(self.runtime)
        self.default_generate_params = dict(default_generate_params or {})
        if set(self.default_generate_params) - MODEL_OPTIONS:
            raise invalid("Unknown default generation parameter")
        self.default_source_type = default_source_type
        timeout_deadline(poll_interval)
        self.poll_interval = poll_interval
        self.batch = BatchRunner(self)

    def ensure_ready(self, timeout=90):
        return self.runtime.ensure_ready(timeout)

    def _models(self, deadline=None):
        result = _object(self.runtime.json("GET", "/api/generation/models", deadline=deadline),
                         "models")
        if not isinstance(result.get("models"), list) or any(not isinstance(row, dict) for row in result["models"]):
            raise GalleryError("network", "Invalid Gallery models list")
        return result

    def list_models(self, provider=None, available_only=False):
        result = self._models()
        return {**result, "models": [model for model in result["models"]
                if (provider is None or model.get("provider") == provider)
                and (not available_only or model.get("available"))]}

    @staticmethod
    def _choose_model(catalog, provider, model):
        choices = catalog["models"]
        preferred = catalog.get("defaultModel") or {}
        if provider is None and model is None:
            provider, model = preferred.get("provider"), preferred.get("model")
        if model is None and provider == preferred.get("provider"):
            model = preferred.get("model")
        matching = [item for item in choices if (provider is None or item.get("provider") == provider)
                    and (model is None or item.get("model") == model)]
        if not matching:
            raise invalid("Provider/model combination is not in Gallery's model catalogue")
        result = next((item for item in matching if item.get("available")), matching[0])
        # Existing keys remain recoverable even if their channel is now unavailable;
        # the server is authoritative when a new task actually runs.
        return result

    @staticmethod
    def _canonical_input(definition, options, prompt, inherited, local_count, notes):
        _string_units(prompt, "Prompt", 20000, nonempty=True)
        count = len(inherited) + local_count
        maximum = definition["maxReferenceImages"]
        if count > maximum:
            raise invalid(f"Selected model supports at most {maximum} reference images")
        if notes is not None:
            if not isinstance(notes, (list, tuple)) or len(notes) != count:
                raise invalid("referenceNotes must contain one string per reference slot")
            for note in notes:
                _string_units(note, "Reference note", 500)
        mode = definition.get("referenceAspectRatioMode")
        ratios = definition["supportedAspectRatios"]
        default_ratio = definition["defaultAspectRatio"]
        if count > 0 and mode == "source":
            ratios, default_ratio = ["source"], "source"
        elif count > 0 and mode == "source-or-preset":
            ratios, default_ratio = ["source", *ratios], "source"
        ratio = options.get("aspectRatio", default_ratio)
        if ratio not in ratios:
            raise invalid(f"Unsupported aspect ratio for selected model/references: {ratio}")
        payload = {"prompt": prompt, "provider": definition["provider"], "model": definition["model"],
                   "aspectRatio": ratio, "referenceFilenames": inherited}
        if definition["parameterMode"] == "resolution":
            size = options.get("imageSize", definition.get("defaultResolution") or "2K")
            if size not in definition["supportedResolutions"]:
                raise invalid(f"Unsupported image size for selected model: {size}")
            payload["imageSize"] = size
            fixed_quality = definition.get("fixedQuality")
            if "quality" in options and options["quality"] != fixed_quality:
                raise invalid("Selected resolution model does not support that quality")
            if fixed_quality is not None:
                payload["quality"] = fixed_quality
        else:
            if "imageSize" in options:
                raise invalid("Selected quality model does not accept an image size")
            quality = options.get("quality", "high")
            if quality not in definition["supportedQualities"]:
                raise invalid(f"Unsupported quality for selected model: {quality}")
            payload["quality"] = quality
        if notes is not None:
            payload["referenceNotes"] = list(notes)
        return payload

    def generate(self, key, prompt, *, provider=None, model=None, aspect_ratio=None,
                 image_size=None, quality=None, references=None, reference_notes=None, timeout=180):
        return self._generate(key, prompt, provider=provider, model=model, aspect_ratio=aspect_ratio,
                              image_size=image_size, quality=quality, references=references,
                              reference_notes=reference_notes, deadline=timeout_deadline(timeout))

    def _resolve_reference_handle(self, handle, deadline):
        kind, code, idx = handle
        payload = {"workCode": code, "source": "image" if kind == "work" else "reference"}
        if idx is not None:
            payload["referenceIndex"] = idx
        result = _object(self.runtime.json("POST", "/api/v1/references/from-work", payload, deadline=deadline),
                         "reference handle", "filename")
        return asset_filename(result["filename"])

    def _prepare_mixed_references(self, specs, deadline):
        """Return (resolved_server_filenames, local_paths_to_upload) preserving exact slot order."""
        if not specs:
            return [], []
        if not any(parse_reference_handle(spec) is not None for spec in specs):
            return [], [Path(spec) for spec in specs]
        resolved = [None] * len(specs)
        local_slots = []
        local_paths = []
        for idx, spec in enumerate(specs):
            handle = parse_reference_handle(spec)
            if handle is not None:
                resolved[idx] = self._resolve_reference_handle(handle, deadline)
            else:
                local_slots.append(idx)
                local_paths.append(Path(spec))
        if local_paths:
            prepared = self.submission._prepare_files(local_paths)
            uploaded = self.submission._upload(prepared, deadline)
            for slot_idx, entry in zip(local_slots, uploaded):
                resolved[slot_idx] = entry["name"] if isinstance(entry, dict) else entry
        return resolved, []

    def _generate(self, key, prompt, *, deadline, provider=None, model=None, aspect_ratio=None,
                  image_size=None, quality=None, references=None, reference_notes=None,
                  progress=lambda _: None):
        validate_key(key)
        _string_units(prompt, "Prompt", 20000, nonempty=True)
        refs = _references(references)
        catalog = self._models(deadline)
        explicit = _options(provider, model, aspect_ratio, image_size, quality)
        injected = self.default_generate_params.copy()
        if any(field in injected and field in explicit and injected[field] != explicit[field]
               for field in ("provider", "model")):
            # An explicit different channel should use its own parameter defaults.
            injected = {}
        options = {**injected, **explicit}
        definition = self._choose_model(catalog, options.get("provider"), options.get("model"))
        preferred = catalog.get("defaultSettings") or {}
        if all(preferred.get(field) == definition.get(field) for field in ("provider", "model")):
            options = {**{field: preferred[field] for field in MODEL_OPTIONS if preferred.get(field) is not None},
                       **options}
            if definition.get("referenceAspectRatioMode") == "source" and refs and "aspectRatio" not in explicit:
                options.pop("aspectRatio", None)
            if not refs and options.get("aspectRatio") == "source" and "aspectRatio" not in explicit:
                options.pop("aspectRatio", None)
            if definition["parameterMode"] == "quality" and "imageSize" not in explicit and "imageSize" not in injected:
                options.pop("imageSize", None)
            if definition["parameterMode"] == "resolution" and "quality" not in explicit and "quality" not in injected:
                options.pop("quality", None)
        resolved_refs, local_refs = self._prepare_mixed_references(refs, deadline)
        inputs = self._canonical_input(definition, options, prompt, resolved_refs, len(local_refs), reference_notes)
        return self.submission.submit(key, inputs, local_refs, deadline, progress)

    def inspect_work(self, code, *, output_dir=None, download=False):
        context = _object(self.runtime.json("GET", f"/api/gallery/works/by-code/{segment(code)}/context"),
                          "work context", "id")
        if download:
            context["imagePath"] = self.download_asset(context.get("imageUrl"), output_dir)
            for reference in context.get("references", []):
                reference["path"] = self.download_asset(reference.get("url"), output_dir)
        return context

    def inspect_works(self, codes, *, output_dir=None, download=False):
        return {"items": [self.inspect_work(code, output_dir=output_dir, download=download) for code in codes]}

    def download_asset(self, url, output_dir=None):
        return self.runtime.download_asset(url, output_dir)

    def build_contact_sheet(self, work_codes, output_path, *, tile_size=512):
        return self.runtime.download_contact_sheet(work_codes, output_path, tile_size=tile_size)

    def iterate(self, code, key, *, prompt=None, provider=None, model=None, aspect_ratio=None,
                image_size=None, quality=None, references=None, append_references=None,
                replace_references=None, remove_references=None,
                clear_references=False, reference_notes=None, timeout=180):
        validate_key(key)
        slot_edits = bool(replace_references) or bool(remove_references)
        if sum((references is not None, bool(clear_references), append_references is not None or slot_edits)) > 1:
            raise invalid("Replacement (--reference), --clear-references, and incremental (--append/--replace/--remove) reference modes are mutually exclusive")
        deadline = timeout_deadline(timeout)
        context = _object(self.runtime.json("GET", f"/api/gallery/works/by-code/{segment(code)}/context",
                                           deadline=deadline), "work context", "id")
        if not context.get("generationTask"):
            raise invalid(f"{code} has no unambiguous frozen generation input")
        frozen = _object(context["generationTask"], "frozen generation task", "id")
        original = _object(frozen.get("input"), "frozen input", "provider", "model", "prompt")
        catalog = self._models(deadline)
        selected_provider = provider if provider is not None else (original["provider"] if model is None else None)
        selected_model = model if model is not None else (
            original["model"] if provider is None or provider == original["provider"] else None)
        definition = self._choose_model(catalog, selected_provider, selected_model)
        explicit = _options(provider, model, aspect_ratio, image_size, quality)

        replacing = references is not None or clear_references
        inherited = [] if replacing else [asset_filename(name) for name in original.get("referenceFilenames", [])]
        orig_notes = list(original["referenceNotes"]) if (not replacing and original.get("referenceNotes") is not None) else None
        if orig_notes is not None and len(orig_notes) < len(inherited):
            orig_notes.extend([""] * (len(inherited) - len(orig_notes)))

        if slot_edits:
            replaced_slots = set()
            for slot, source in (replace_references or []):
                if not isinstance(slot, int) or slot < 1 or slot > len(inherited):
                    raise invalid(f"--replace-reference slot {slot} out of range (1..{len(inherited)})")
                if slot in replaced_slots:
                    raise invalid(f"Duplicate --replace-reference for slot {slot}")
                replaced_slots.add(slot)
                resolved_one, local_one = self._prepare_mixed_references(_references([source]), deadline)
                if local_one:
                    prepared = self.submission._prepare_files(local_one)
                    uploaded_one = self.submission._upload(prepared, deadline)
                    resolved_one = [entry["name"] if isinstance(entry, dict) else entry for entry in uploaded_one]
                inherited[slot - 1] = resolved_one[0]
                if orig_notes is not None:
                    orig_notes[slot - 1] = ""
            remove_set = set()
            for slot in (remove_references or []):
                if not isinstance(slot, int) or slot < 1 or slot > len(inherited):
                    raise invalid(f"--remove-reference slot {slot} out of range (1..{len(inherited)})")
                if slot in replaced_slots:
                    raise invalid(f"Cannot both replace and remove reference slot {slot}")
                remove_set.add(slot)
            for slot in sorted(remove_set, reverse=True):
                inherited.pop(slot - 1)
                if orig_notes is not None:
                    orig_notes.pop(slot - 1)

        raw_extra = _references(references if references is not None else append_references)
        resolved_extra, local = self._prepare_mixed_references(raw_extra, deadline)
        inherited = [*inherited, *resolved_extra]
        notes = reference_notes
        if notes is None and orig_notes is not None:
            notes = [*orig_notes, *([""] * (len(resolved_extra) + len(local)))]
        options = {field: original[field] for field in MODEL_OPTIONS if field in original}
        count = len(local) + len(inherited)
        if (count and definition.get("referenceAspectRatioMode") == "source"
                or not count and options.get("aspectRatio") == "source"):
            options.pop("aspectRatio", None)
        if definition["parameterMode"] != "resolution":
            options.pop("imageSize", None)
        if definition["parameterMode"] != "quality" and definition.get("fixedQuality") != options.get("quality"):
            options.pop("quality", None)
        inputs = self._canonical_input(definition, {**options, **explicit},
                                       original["prompt"] if prompt is None else prompt,
                                       inherited, len(local), notes)
        inputs["sourceTaskId"] = frozen["id"]
        if "sourceAssetId" in original:
            inputs["sourceAssetId"] = original["sourceAssetId"]
        return self.submission.submit(key, inputs, local, deadline)

    def get_task_status(self, task_id):
        return self._task_status(task_id)

    def get_tasks_status(self, task_ids):
        items = [self._task_status(task_id) for task_id in task_ids]
        return self._summarize_tasks(items)

    def get_task_status_by_key(self, key):
        validate_key(key)
        job = self.runtime.json("GET", f"{TASKS}/by-key/{segment(key)}")
        return self._normalize_task_status(job)

    @classmethod
    def _summarize_tasks(cls, items, *, timed_out=False):
        completed = sum(1 for item in items if cls._saved(item))
        failed = sum(1 for item in items if not cls._saved(item) and (
            item.get("status") in TERMINAL_FAILURES or bool(item.get("failure"))
        ))
        return {
            "total": len(items),
            "completed": completed,
            "failed": failed,
            "pending": len(items) - completed - failed,
            "timedOut": timed_out,
            "items": items,
        }

    def _is_settled_job(self, job):
        return bool(self._saved(job) or job.get("failure") or job.get("status") in TERMINAL_FAILURES)

    def _watch_ids_sse(self, task_ids, *, deadline=None):
        """Stream SSE task updates until all task_ids settle; return list of receipts or None to fall back to polling."""
        if not task_ids or len(task_ids) > 100:
            return None
        query = urlencode({"ids": ",".join(task_ids)})
        path = f"/api/v1/tasks/events?{query}"
        latest = None
        empty_streams = 0
        while True:
            try:
                saw_event = False
                for event_name, payload in self.runtime.stream_sse(path, deadline=deadline):
                    saw_event = True
                    empty_streams = 0
                    if event_name == "error":
                        return None
                    if isinstance(payload, dict) and isinstance(payload.get("tasks"), list):
                        latest = payload["tasks"]
                        if event_name == "done" or payload.get("settled") is True:
                            return latest
                if not saw_event:
                    empty_streams += 1
                    if empty_streams >= 2:
                        return None
                # Stream ended cleanly before done (e.g. proxy idle close); reconnect if time remains.
                if deadline is not None:
                    remaining(deadline)
                time.sleep(min(1.0, remaining(deadline)) if deadline is not None else 1.0)
            except GalleryError as error:
                if error.status == 404:
                    return None
                if error.category == "timeout":
                    if deadline is not None and (deadline - time.monotonic()) <= 0:
                        raise
                    # Socket read timeout before overall deadline: reconnect.
                    continue
                if error.category == "network":
                    if deadline is not None:
                        remaining(deadline)
                    time.sleep(min(2.0, remaining(deadline)) if deadline is not None else 2.0)
                    continue
                raise

    def wait_for_task(self, task_id, timeout=180, output_dir=None, download=True, *,
                      use_sse=False, allow_infinite=False):
        segment(task_id)
        deadline = timeout_deadline(timeout, allow_infinite=allow_infinite)
        if use_sse:
            try:
                watched = self._watch_ids_sse([task_id], deadline=deadline)
                if watched is not None:
                    raw = watched[0] if watched else None
                    if raw and not raw.get("missing"):
                        job = self._normalize_task_status(raw)
                    else:
                        job = self._task_status(task_id, deadline)
                    if self._saved(job) and download:
                        job = self._download_task(job, output_dir, deadline)
                    return job
            except GalleryError as error:
                if error.category != "timeout":
                    raise
                try:
                    job = self._task_status(task_id)
                except GalleryError:
                    job = {"id": task_id, "status": "pending"}
                job["timedOut"] = True
                job["failure"] = classify_failure(job)
                return job
        job = {"id": task_id, "status": "pending"}
        while True:
            try:
                job = self._task_status(task_id, deadline)
                if self._saved(job):
                    if download:
                        job = self._download_task(job, output_dir, deadline)
                    return job
                if job.get("failure") or job["status"] in TERMINAL_FAILURES:
                    return job
                sleep_s = self.poll_interval if deadline is None else min(self.poll_interval, remaining(deadline))
                time.sleep(sleep_s)
            except GalleryError as error:
                if error.category != "timeout":
                    raise
                job["timedOut"] = True
                job["failure"] = classify_failure(job)
                return job

    def wait_for_tasks(self, task_ids, timeout=180, output_dir=None, download=True, *,
                       use_sse=False, allow_infinite=False):
        for task_id in task_ids:
            segment(task_id)
        deadline = timeout_deadline(timeout, allow_infinite=allow_infinite)
        by_id = {task_id: {"id": task_id, "status": "pending"} for task_id in task_ids}
        downloaded = set()
        if use_sse:
            try:
                watched = self._watch_ids_sse(task_ids, deadline=deadline)
                if watched is not None:
                    for raw in watched:
                        tid = raw.get("id")
                        if not tid:
                            continue
                        if raw.get("missing"):
                            by_id[tid] = {"id": tid, "status": "failed", "failure": {"category": "invalid_input", "message": "Task not found"}}
                        else:
                            job = self._normalize_task_status(raw)
                            if download and self._saved(job):
                                job = self._download_task(job, output_dir, deadline)
                            by_id[tid] = job
                    return self._summarize_tasks([by_id[tid] for tid in task_ids])
            except GalleryError as error:
                if error.category != "timeout":
                    raise
                for tid in task_ids:
                    if not self._is_settled_job(by_id[tid]):
                        try:
                            by_id[tid] = self._task_status(tid)
                        except GalleryError:
                            pass
                return self._summarize_tasks([by_id[tid] for tid in task_ids], timed_out=True)
        while True:
            try:
                for tid in task_ids:
                    if self._is_settled_job(by_id[tid]):
                        continue
                    job = self._task_status(tid, deadline)
                    if download and self._saved(job) and tid not in downloaded:
                        job = self._download_task(job, output_dir, deadline)
                        downloaded.add(tid)
                    by_id[tid] = job
                summary = self._summarize_tasks([by_id[tid] for tid in task_ids])
                if not summary["pending"]:
                    return summary
                sleep_s = self.poll_interval if deadline is None else min(self.poll_interval, remaining(deadline))
                time.sleep(sleep_s)
            except GalleryError as error:
                if error.category != "timeout":
                    raise
                return self._summarize_tasks([by_id[tid] for tid in task_ids], timed_out=True)

    def watch_task(self, task_id, timeout=1800, output_dir=None, download=False):
        return self.wait_for_task(task_id, timeout=timeout, output_dir=output_dir, download=download,
                                  use_sse=True, allow_infinite=True)

    def watch_tasks(self, task_ids, timeout=1800, output_dir=None, download=False):
        return self.wait_for_tasks(task_ids, timeout=timeout, output_dir=output_dir, download=download,
                                   use_sse=True, allow_infinite=True)

    def wait_for_key(self, key, timeout=180, output_dir=None, download=True, *,
                     use_sse=False, allow_infinite=False):
        job = self.get_task_status_by_key(key)
        if self._is_settled_job(job):
            if download and self._saved(job):
                return self._download_task(job, output_dir)
            return job
        return self.wait_for_task(job["id"], timeout=timeout, output_dir=output_dir, download=download,
                                  use_sse=use_sse, allow_infinite=allow_infinite)

    def batch_watch(self, state_path, timeout=1800, output_dir=None, download=False):
        return self.batch.batch_watch(state_path, timeout=timeout, output_dir=output_dir, download=download)

    def _task_status(self, task_id, deadline=None):
        job = self.runtime.json("GET", f"{TASKS}/{segment(task_id)}", deadline=deadline)
        return self._normalize_task_status(job)

    @staticmethod
    def _normalize_task_status(job):
        _object(job, "task status", "id", "status")
        if job["status"] not in TERMINAL_FAILURES | {"queued", "running", "completed"}:
            raise GalleryError("network", "Unknown Gallery task status")
        failure = classify_failure(job)
        if job["status"] == "completed" and job.get("workSavePending"):
            job.pop("failure", None)
        elif failure:
            if job["status"] in {"queued", "running"} and not job.get("workSaveError"):
                job.pop("failure", None)
                job["lastFailure"] = failure
            else:
                job["failure"] = failure
        return job

    @staticmethod
    def _saved(job):
        return (job["status"] == "completed" and job.get("workCode")
                and not job.get("workSavePending") and not job.get("failure"))

    def _download_task(self, job, output_dir, deadline=None):
        try:
            image_url = (job.get("result") or {}).get("imageUrl")
            if not image_url:
                context = _object(self.runtime.json("GET", f"/api/gallery/works/by-code/{segment(job['workCode'])}/context",
                                                   deadline=deadline), "work context", "imageUrl")
                image_url = context["imageUrl"]
            return {**job, "imagePath": self.runtime.download_asset(image_url, output_dir, deadline=deadline)}
        except GalleryError as error:
            return {**job, "failure": error.as_dict()}

    def _list_gallery(self, query, from_date, to_date, limit, cursor, full_prompt, *,
                      favorites=False, tags=None, group=None, model=None, compact=False):
        if full_prompt and compact:
            raise invalid("Cannot combine --full-prompt and --compact")
        _validate_day(from_date)
        _validate_day(to_date)
        fields = "compact" if compact else (None if full_prompt else "summary")
        params = {"pinFirst": "0", "sort": "newest", "limit": limit,
                  "q": query, "from": from_date, "to": to_date, "cursor": cursor,
                  "favorites": "true" if favorites else None,
                  "tag": list(tags) if tags else None,
                  "group": group,
                  "model": model,
                  "fields": fields}
        return self._page(IMAGES, params, max_limit=200)

    def _page(self, path, params, *, max_limit=100):
        limit = params["limit"]
        if type(limit) is not int or not 1 <= limit <= max_limit:
            raise invalid(f"Page limit must be an integer from 1 to {max_limit}")
        query = urlencode({field: value for field, value in params.items() if value is not None}, doseq=True)
        page = _object(self.runtime.json("GET", f"{path}?{query}"), "collection")
        if not isinstance(page.get("items"), list):
            raise GalleryError("network", "Gallery collection did not return a page")
        return page

    def list_works(self, *, query=None, from_date=None, to_date=None, limit=20, cursor=None,
                   full_prompt=False, favorites=False, tags=None, group=None, model=None, compact=False):
        return self._list_gallery(query, from_date, to_date, limit, cursor, full_prompt,
                                  favorites=favorites, tags=tags, group=group, model=model, compact=compact)

    def list_recipes(self, *, query=None, from_date=None, to_date=None, limit=20, cursor=None,
                     full_prompt=False, favorites=False, tags=None, group=None, model=None, compact=False):
        return self._list_gallery(query, from_date, to_date, limit, cursor, full_prompt,
                                  favorites=favorites, tags=tags, group=group, model=model, compact=compact)

    def list_history(self, *, status=None, provider=None, from_date=None, to_date=None,
                     limit=20, cursor=None):
        return self._page(TASKS, {"view": "summary", "status": status, "provider": provider,
                                 "from": from_date, "to": to_date, "limit": limit, "cursor": cursor})

    def find_recipes_legacy(self, query, limit=5):
        if not isinstance(query, str) or not query.strip() or type(limit) is not int or not 1 <= limit <= 50:
            raise invalid("inspire requires a nonempty query and limit 1–50")
        page = self.list_recipes(query=query.strip(), limit=limit, full_prompt=True)
        return [{field: item.get(field, default) for field, default in
                 (("id", None), ("title", ""), ("prompt", ""), ("tags", []))}
                for item in page["items"]]

    def _entry_updates(self, title, tags, source_type, *, use_default=True, label="entry"):
        source = self.default_source_type if use_default and source_type is None else source_type
        if source is not None and source not in ("openai", "gemini-web", "seedream"):
            raise invalid(f"Unknown {label} source type")
        if title is not None:
            _string_units(title, f"{label.capitalize()} title", 200)
        if tags is not None and (not isinstance(tags, (list, tuple)) or
                                 any(not isinstance(tag, str) for tag in tags)):
            raise invalid(f"{label.capitalize()} tags must be a sequence of strings")
        return {field: value for field, value in {"title": title, "tags": tags, "sourceType": source}.items()
                if value is not None}

    def save_recipe_from_work(self, code, title=None, tags=None, source_type=None):
        updates = self._entry_updates(title, tags, source_type, label="recipe")
        work = self.inspect_work(code)
        return self._write_entry("/api/v1/recipes", "recipe save", {"workId": work["id"], **updates})

    def _write_entry(self, route, operation, payload=None, **upload):
        try:
            return _object(self.runtime.json("POST", route, payload, **upload), f"{operation} response", "id")
        except GalleryError as error:
            if error.category in {"network", "timeout"}:
                raise GalleryError("uncertain", f"Could not confirm {operation}: {error}") from error
            raise

    def save_recipe_from_image(self, image_path, prompt, title=None, tags=None, source_type=None):
        updates = self._entry_updates(title, [] if tags is None else tags, source_type, label="recipe")
        return self._upload_entry("/api/v1/recipes", "recipe save", image_path, prompt, updates)

    def import_work(self, image_path, prompt, title=None, tags=None, source_type=None):
        updates = self._entry_updates(title, [] if tags is None else tags, source_type)
        return self._upload_entry("/api/v1/works/import", "gallery import", image_path, prompt, updates)

    def copy_work(self, code, title=None, tags=None, source_type=None):
        updates = self._entry_updates(title, tags, source_type, use_default=False)
        return self._write_entry(f"/api/v1/works/{segment(code)}/copy", "gallery copy", updates)

    def _upload_entry(self, route, operation, image_path, prompt, updates):
        _string_units(prompt, "Prompt", 20000, nonempty=True)
        path = local_image_path(image_path)
        fields = {**updates, "prompt": prompt, "tags": json.dumps(updates["tags"])}
        body, content_type = multipart("image", path, image_bytes(path), fields)
        return self._write_entry(route, operation, body=body, content_type=content_type)

    def cancel_task(self, task_id):
        job = self.runtime.json("POST", f"{TASKS}/{segment(task_id)}/cancel", payload={})
        return self._normalize_task_status(job)

    def cancel_task_by_key(self, key):
        job = self.get_task_status_by_key(key)
        if job.get("deleted"):
            raise GalleryError("invalid_input", "Submission key belongs to a deleted task",
                               code="TASK_DELETED", status=409, taskId=job["id"])
        return self.cancel_task(job["id"])

    def batch_cancel(self, state_path):
        return self.batch.batch_cancel(state_path)

    def batch_status(self, state_path):
        return self.batch.batch_status(state_path)

    def batch_wait(self, state_path, timeout=180, output_dir=None, download=True):
        return self.batch.batch_wait(state_path, timeout, output_dir, download)

    def list_tags(self, *, counts=False):
        path = "/api/v1/tags?counts=true" if counts else "/api/v1/tags"
        return _object(self.runtime.json("GET", path), "tags", "items")

    def update_work_tags(self, code, *, add=None, remove=None):
        payload = {}
        if add:
            payload["add"] = list(add)
        if remove:
            payload["remove"] = list(remove)
        if not payload:
            raise invalid("At least one tag to add or remove is required")
        return _object(self.runtime.json("POST", f"/api/v1/works/{segment(code)}/tags", payload),
                       "work tags", "workCode")

    def update_work_notes(self, code, *, notes=None, title=None):
        payload = {}
        if notes is not None:
            payload["notes"] = notes
        if title is not None:
            payload["title"] = title
        if not payload:
            raise invalid("Provide --notes and/or --title")
        return _object(self.runtime.json("POST", f"/api/v1/works/{segment(code)}/notes", payload),
                       "work notes", "workCode")

    def list_groups(self, *, asset_type=None):
        path = "/api/v1/groups" + (f"?{urlencode({'assetType': asset_type})}" if asset_type else "")
        return _object(self.runtime.json("GET", path), "groups", "items")

    def create_group(self, name, *, asset_type="work", work_codes=None):
        payload = {"name": name, "assetType": asset_type}
        if work_codes:
            payload["workCodes"] = list(work_codes)
        return _object(self.runtime.json("POST", "/api/v1/groups", payload), "group", "id")

    def update_group_items(self, group_ref, *, add=None, remove=None):
        payload = {}
        if add:
            payload["add"] = list(add)
        if remove:
            payload["remove"] = list(remove)
        if not payload:
            raise invalid("At least one work code/ID to add or remove is required")
        return _object(self.runtime.json("POST", f"/api/v1/groups/{segment(group_ref)}/items", payload),
                       "group", "id")


class LegacyAdapter:
    """Compatibility names/shapes; callers supply any preferred default policy."""

    def __init__(self, client):
        self.client = client

    def submit_iteration(self, code, prompt, key):
        return {"id": self.client.iterate(code, key, prompt=prompt)["id"]}

    def find_recipes(self, query, limit=5):
        return self.client.find_recipes_legacy(query, limit)

    def inspect_work(self, code, output_dir=None):
        return self.client.inspect_work(code, output_dir=output_dir, download=output_dir is not None)

    def wait_for_work(self, task_id, timeout=180, output_dir=None):
        return self.client.wait_for_task(task_id, timeout, output_dir, download=output_dir is not None)
