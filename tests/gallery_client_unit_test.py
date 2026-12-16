import contextlib
import errno
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

from gallery_client import BatchRunner, GalleryClient, GalleryError, classify_failure
from gallery_client.runtime import file_lock, timeout_deadline

MODEL = {"provider": "google", "model": "model-a", "available": True,
         "parameterMode": "resolution", "supportedResolutions": ["1K", "2K"],
         "defaultAspectRatio": "1:1", "supportedAspectRatios": ["1:1", "16:9"],
         "maxReferenceImages": 3}


@contextlib.contextmanager
def mock_server(callback, port=0, *, observe_headers=lambda _: None):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def handle_api(self):
            body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            observe_headers(self.headers)
            response = callback(self.command, self.path, body)
            if response is None:
                return  # simulates a dropped response
            status, headers, value = response
            if not isinstance(value, bytes):
                value = json.dumps(value).encode()
                headers = {"Content-Type": "application/json", **headers}
            self.send_response(status)
            headers = {"Content-Length": str(len(value)), **headers}
            for name, data in headers.items():
                self.send_header(name, data)
            self.end_headers()
            self.wfile.write(value)

        do_GET = do_POST = do_PATCH = do_DELETE = handle_api

    with ThreadingHTTPServer(("127.0.0.1", port), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": .01})
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            thread.join()


def reply(value, status=200, **headers):
    return status, headers, value


class GalleryClientTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        state_dir = patch("gallery_client.client.default_state_dir", return_value=self.root / "state")
        state_dir.start()
        self.addCleanup(state_dir.stop)
        self.ref = self.root / "image.png"
        self.ref.write_bytes(b"reference")
        self.posts = []
        self.jobs = {}
        self.uploads = 0
        self.post_replies = []
        self.model = MODEL

    def client(self, url, **kwargs):
        return GalleryClient(url, state_dir=self.root / "state", **kwargs)

    def api(self, method, path, body):
        if path in {"/api/session", "/api/account/summary"}:
            return reply({"user": {"id": "u"}, "workspace": {"id": "w"},
                          "runtimeMode": "personal-local", "plan": {"id": "personal"}})
        if path == "/api/generation/models":
            return reply({"models": [self.model], "defaultModel": MODEL})
        if path.startswith("/api/generation-tasks/by-key/"):
            key = path.rsplit("/", 1)[-1]
            return reply(self.jobs[key]) if key in self.jobs else reply(
                {"code": "TASK_KEY_NOT_FOUND"}, 404)
        if path == "/api/references/upload":
            self.uploads += 1
            return reply({"filenames": [f"uploaded-{self.uploads}.png"]})
        if path == "/api/generation-tasks" and method == "POST":
            data = json.loads(body)
            self.posts.append(data)
            if self.post_replies:
                return self.post_replies.pop(0)
            job = {"id": f"task-{len(self.posts)}", "key": data["key"], "status": "queued",
                   "input": {key: value for key, value in data.items() if key != "key"}}
            self.jobs[data["key"]] = job
            return reply(job, 202)
        if path.startswith("/api/generation-tasks/task-"):
            return reply({"id": path.rsplit("/", 1)[-1], "status": "completed", "workCode": "#NEW",
                          "result": {"imageUrl": "/api/assets/images/work.png"}})
        if path.endswith("/context"):
            return reply({"id": "work", "generationTask": {"id": "old-task", "input": {
                "prompt": "old", "provider": "google", "model": "model-a",
                "aspectRatio": "1:1", "imageSize": "2K", "referenceFilenames": ["old.png"],
                "referenceNotes": ["old note"]}}})
        if path.startswith("/api/assets/"):
            return reply(b"image bytes")
        return reply({"error": "unexpected route"}, 404)

    def test_bearer_header_from_environment_and_cli_override(self):
        headers = []
        with mock_server(self.api, observe_headers=lambda h: headers.append(h.get("Authorization"))) as url:
            env = {**os.environ, "BANANA_GALLERY_URL": url, "BANANA_GALLERY_TOKEN": "environment-token"}
            with patch.dict(os.environ, env):
                self.assertEqual(GalleryClient(state_dir=self.root).ensure_ready().api_base, url)
            command = [sys.executable, str(ROOT / "scripts/banana-gallery.py")]
            result = subprocess.run(command + ["--token", "argument-token", "models"], env=env,
                                    capture_output=True, text=True, timeout=5)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertTrue(json.loads(result.stdout)["models"])
            self.assertEqual(headers, ["Bearer environment-token"] * 2 + ["Bearer argument-token"] * 3)

    def test_bearer_token_is_redacted_from_http_and_parser_errors(self):
        token = "do-not-print-this-token"
        with mock_server(lambda *_: reply({"error": f"Rejected Bearer {token}", "code": token}, 403)) as url:
            env = {**os.environ, "BANANA_GALLERY_URL": url, "BANANA_GALLERY_TOKEN": token}
            command = [sys.executable, str(ROOT / "scripts/banana-gallery.py"), "--token", token]
            for args, code in [(["ensure"], 5), (["ensure", token], 2)]:
                result = subprocess.run(command + args, env=env, capture_output=True, text=True, timeout=5)
                self.assertEqual(result.returncode, code)
                self.assertNotIn(token, result.stdout + result.stderr)
                self.assertIn("error", json.loads(result.stdout))

    def test_file_lock_excludes_another_descriptor_and_releases_on_exception(self):
        path = self.root / "shared.lock"
        with self.assertRaisesRegex(RuntimeError, "release"):
            with file_lock(path, timeout_deadline(1)):
                with self.assertRaises(GalleryError) as failure:
                    with file_lock(path, timeout_deadline(.08)):
                        self.fail("Concurrent descriptor acquired the lock")
                self.assertEqual(failure.exception.category, "timeout")
                raise RuntimeError("release")
        with file_lock(path, timeout_deadline(1)):
            self.assertTrue(path.is_file())

    def test_windows_lock_retries_the_same_byte_on_contention(self):
        crt = Mock(LK_NBLCK=2, LK_UNLCK=0)
        crt.locking.side_effect = [OSError(errno.EACCES, "lock held"), None, None]
        path = self.root / "windows.lock"
        with patch("gallery_client.runtime.IS_WINDOWS", True), \
                patch("gallery_client.runtime.msvcrt", crt, create=True):
            with file_lock(path, timeout_deadline(1)):
                pass
        self.assertEqual(crt.locking.call_count, 3)
        first, second, unlock = crt.locking.call_args_list
        self.assertEqual(first, second)
        self.assertEqual(first.args[1:], (crt.LK_NBLCK, 1))
        self.assertEqual(unlock.args, (first.args[0], crt.LK_UNLCK, 1))

    def test_existing_batch_state_can_use_the_new_loopback_default(self):
        state = self.root / "old-batch.json"
        state.write_text(json.dumps({
            "schemaVersion": 1, "apiBase": "http://localhost:3333", "batchId": "old",
            "items": [{"itemId": "1", "key": "old-1", "phase": "prepared",
                       "spec": {"prompt": "a", "references": []}}],
        }), encoding="utf-8")
        client = self.client("http://127.0.0.1:3333", no_start=True)
        self.assertEqual(client.batch_status(state)["total"], 1)

    def test_windows_loopback_does_not_autostart(self):
        with mock_server(self.api) as url:
            port = int(url.rsplit(":", 1)[1])
        with patch("gallery_client.runtime.IS_WINDOWS", True, create=True), \
                patch("gallery_client.runtime.LOCAL_PORT", port), \
                patch("gallery_client.runtime.subprocess.run") as launch:
            with self.assertRaisesRegex(GalleryError, "npm start"):
                self.client(url).ensure_ready(timeout=5)
            launch.assert_not_called()

    def test_status_can_recover_server_receipt_by_key(self):
        with mock_server(self.api) as url:
            job = self.client(url).generate("recover-key", "hello")
            result = subprocess.run(
                [sys.executable, str(ROOT / "scripts/banana-gallery.py"), "--api-base", url,
                 "status", "--key", "recover-key"], capture_output=True, text=True, timeout=5,
            )
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertEqual(json.loads(result.stdout)["id"], job["id"])

    def test_reference_dedup_ttl_and_iteration(self):
        copy = self.root / "copy.png"
        copy.write_bytes(self.ref.read_bytes())
        with mock_server(self.api) as url:
            client = self.client(url)
            client.generate("one", "prompt", references=[self.ref, copy])
            self.assertEqual(self.posts[-1]["referenceFilenames"], ["uploaded-1.png"] * 2)
            client.iterate("#WORK", "two", append_references=[copy], aspect_ratio="16:9")
            self.assertEqual(self.uploads, 1)
            self.assertEqual(self.posts[-1]["referenceFilenames"], ["old.png", "uploaded-1.png"])
            self.assertEqual(self.posts[-1]["referenceNotes"], ["old note", ""])
            self.assertEqual(self.posts[-1]["aspectRatio"], "16:9")
            self.assertEqual(self.posts[-1]["sourceTaskId"], "old-task")
            with patch("gallery_client.submission.time.time", return_value=time.time() + 29 * 60 + 1):
                client.generate("three", "prompt", references=[copy])
            self.assertEqual(self.uploads, 2)
            for overrides in ({"reference_notes": []}, {"reference_notes": ["🙂" * 251, ""]},
                              {"prompt": "🙂" * 10001}, {"references": [copy], "append_references": [copy]},
                              {"clear_references": True, "append_references": [copy]},
                              {"references": [copy] * 4}):
                if "references" not in overrides:
                    overrides.setdefault("append_references", [copy])
                with self.subTest(overrides=list(overrides)), self.assertRaises(GalleryError):
                    client.iterate("#WORK", "invalid", **overrides)
            self.assertEqual(len(self.posts), 3)

    def test_recovers_lost_post_and_does_not_repost_or_change_key(self):
        def api(method, path, body):
            response = self.api(method, path, body)
            return None if path == "/api/generation-tasks" and method == "POST" else response

        with mock_server(api) as url:
            job = self.client(url).generate("same", "prompt", references=[self.ref])
            self.assertEqual(self.client(url).generate("same", "prompt", references=[self.ref])["id"],
                             job["id"])
            with self.assertRaises(GalleryError) as caught:
                self.client(url).generate("same", "different", references=[self.ref])
            self.assertEqual(caught.exception.code, "TASK_KEY_CONFLICT")
            self.assertEqual(len(self.posts), 1)
            self.assertEqual(self.uploads, 1)

    def test_429_retry_after_queue_backoff_and_explicit_conflict(self):
        self.post_replies = [reply({"code": "RATE_LIMITED"}, 429, **{"Retry-After": "2"}),
                             reply({"code": "QUEUE_FULL"}, 429)]
        with mock_server(self.api) as url, patch("gallery_client.submission.time.sleep") as sleep:
            client = self.client(url)
            client.generate("first", "prompt")
            self.assertEqual(sleep.call_args_list[0].args, (2.0,))
            self.assertGreater(sleep.call_args_list[1].args[0], 0)
            self.assertEqual([post["key"] for post in self.posts], ["first"] * 3)
            self.post_replies = [reply({"code": "TASK_KEY_CONFLICT"}, 409)]
            with self.assertRaises(GalleryError) as caught:
                client.generate("conflict", "prompt")
            self.assertEqual(caught.exception.code, "TASK_KEY_CONFLICT")
            self.assertEqual(len(self.posts), 4)

    def test_injected_defaults_and_partial_model_switch(self):
        quality_model = {**MODEL, "provider": "other", "model": "quality-model",
                         "parameterMode": "quality", "supportedQualities": ["high", "low"],
                         "maxReferenceImages": 0}

        def api(method, path, body):
            if path == "/api/generation/models":
                return reply({"models": [MODEL, quality_model], "defaultModel": MODEL})
            return self.api(method, path, body)

        with mock_server(api) as url:
            client = self.client(url, default_generate_params={
                "provider": "google", "model": "model-a", "imageSize": "1K",
            })
            self.assertEqual(client.generate("defaults", "prompt")["input"]["imageSize"], "1K")
            with self.assertRaisesRegex(GalleryError, "at most 0"):
                client.iterate("#WORK", "too-many", model="quality-model")
            switched = client.iterate("#WORK", "switched", model="quality-model", quality="low",
                                      clear_references=True)["input"]
            self.assertEqual(switched["provider"], "other")
            self.assertEqual(switched["referenceFilenames"], [])
            self.assertEqual(switched["quality"], "low")
            self.assertNotIn("referenceNotes", switched)
            self.assertNotIn("imageSize", switched)

    def test_batch_matrix_resume_status_and_wait(self):
        state = self.root / "batch.json"
        manifest = {"schemaVersion": 1, "matrix": {"prompts": [{"id": "one", "prompt": "one"}, "two"],
                    "referenceGroups": [{"id": "double", "references": [self.ref.name, self.ref.name]}, []]}}
        self.post_replies = [reply({"code": "RATE_LIMITED"}, 429, **{"Retry-After": "1"})]
        with mock_server(self.api) as url:
            runner = BatchRunner(self.client(url))
            first = runner.submit(manifest, state_path=state, base_dir=self.root, timeout=.5)
            self.assertEqual(first["pending"], 4)
            self.assertEqual(first["items"][0]["itemId"], "one:double")
            self.assertTrue(state.is_file())
            resumed = BatchRunner(self.client(url)).resume(state, timeout=5)
            self.assertEqual([item["key"] for item in resumed["items"]],
                             [item["key"] for item in first["items"]])
            self.assertTrue(all(item["taskId"] for item in resumed["items"]))
            self.assertEqual(self.uploads, 1)
            self.assertEqual(runner.batch_status(state)["completed"], 4)
            summary = runner.batch_wait(state, output_dir=self.root / "downloads")
            self.assertEqual(summary["completed"], 4)
            self.assertTrue(all(Path(item["imagePath"]).is_file() for item in summary["items"]))

    def test_batch_status_recovers_after_response_and_lookup_are_lost(self):
        state = self.root / "batch.json"
        lost = True

        def api(method, path, body):
            if path.startswith("/api/generation-tasks/by-key/") and self.posts and lost:
                return None
            response = self.api(method, path, body)
            return None if path == "/api/generation-tasks" and method == "POST" else response

        with mock_server(api) as url:
            runner = BatchRunner(self.client(url))
            result = runner.submit({"schemaVersion": 1, "items": [{"prompt": "one"}]},
                                   state_path=state, timeout=5)
            self.assertEqual(result["items"][0]["failure"]["category"], "uncertain")
            self.assertIsNone(result["items"][0]["taskId"])
            lost = False
            self.assertEqual(runner.batch_status(state)["completed"], 1)
            self.assertEqual(runner.batch_wait(state, download=False)["completed"], 1)
            self.assertEqual(runner.resume(state)["items"][0]["taskId"], "task-1")
            self.assertEqual(len(self.posts), 1)

    def test_batch_resume_reuses_keys_after_a_rejected_token(self):
        state = self.root / "batch.json"
        headers = []
        self.post_replies = [reply({"code": "INVALID_AGENT_TOKEN"}, 401)]
        with mock_server(self.api, observe_headers=lambda h: headers.append(h.get("Authorization"))) as url:
            first = self.client(url, token="old-token").batch.submit(
                {"schemaVersion": 1, "items": [{"prompt": "one"}, {"prompt": "two"}]}, state_path=state)
            self.assertEqual(first["pending"], 2)
            self.assertEqual(first["items"][0]["failure"]["httpStatus"], 401)
            self.assertEqual(len(self.posts), 1)

            # Older CLI versions wrote a terminal phase for the same 401.
            old_state = json.loads(state.read_text())
            self.assertEqual(old_state["items"][0]["phase"], "retry_wait")
            old_state["items"][0]["phase"] = "failed"
            state.write_text(json.dumps(old_state))

            resumed = self.client(url, token="new-token").batch.resume(state)
            keys = [item["key"] for item in first["items"]]
            self.assertEqual([post["key"] for post in self.posts], [keys[0], *keys])
            self.assertTrue(all(item["taskId"] for item in resumed["items"]))
            self.assertEqual(headers[-1], "Bearer new-token")

    def test_batch_resume_recovers_lost_receipt_before_opening_missing_reference(self):
        state = self.root / "batch.json"
        lost = True

        def api(method, path, body):
            if path.startswith("/api/generation-tasks/by-key/") and self.posts and lost:
                return None
            response = self.api(method, path, body)
            return None if path == "/api/generation-tasks" and method == "POST" else response

        with mock_server(api) as url:
            runner = BatchRunner(self.client(url))
            result = runner.submit({"schemaVersion": 1, "items": [{"prompt": "one", "references": [str(self.ref)]}]},
                                   state_path=state, timeout=5)
            self.assertEqual(result["items"][0]["failure"]["category"], "uncertain")
            self.assertIsNone(result["items"][0]["taskId"])
            self.ref.unlink()
            lost = False
            key = result["items"][0]["key"]
            self.jobs[key].update(status="completed", workCode="#NEW")
            self.assertEqual(runner.batch_status(state)["completed"], 1)
            self.assertEqual(runner.batch_wait(state, download=False)["completed"], 1)
            resumed = runner.resume(state)["items"][0]
            self.assertEqual((resumed["taskId"], resumed["status"], resumed["workCode"]),
                             ("task-1", "completed", "#NEW"))
            self.assertIsNone(resumed["failure"])
            self.assertEqual(self.uploads, 1)
            self.assertEqual(len(self.posts), 1)

    def test_wait_does_not_treat_queued_provider_retry_as_terminal(self):
        responses = [
            {"id": "task-1", "status": "queued",
             "failure": {"category": "network", "retryable": True, "uncertain": True}},
            {"id": "task-1", "status": "completed", "workCode": "#DONE"},
        ]
        with mock_server(lambda *_: reply(responses.pop(0))) as url:
            result = self.client(url, poll_interval=.01).wait_for_task("task-1", download=False)
            self.assertEqual(result["workCode"], "#DONE")
            self.assertFalse(responses)

    def test_single_and_batch_wait_for_a_pending_work_with_a_save_error(self):
        for batch in (False, True):
            with self.subTest(batch=batch):
                responses = [
                    {"id": "task-1", "status": "completed", "workSavePending": True,
                     "workSaveError": "temporarily unwritable", "failure": {"category": "storage"}},
                    {"id": "task-1", "status": "completed", "workCode": "#DONE"},
                ]

                def api(method, path, body):
                    if method == "GET" and path.startswith("/api/generation-tasks/task-"):
                        return reply(responses.pop(0))
                    return self.api(method, path, body)

                with mock_server(api) as url:
                    client = self.client(url, poll_interval=.01)
                    if batch:
                        state = self.root / "save-pending-batch.json"
                        client.batch.submit({"schemaVersion": 1, "items": [{"prompt": "one"}]}, state_path=state)
                        summary = client.batch.batch_wait(state, download=False)
                        self.assertEqual(summary["completed"], 1)
                        result = summary["items"][0]
                    else:
                        result = client.wait_for_task("task-1", download=False)
                    self.assertEqual(result["workCode"], "#DONE")
                    self.assertFalse(responses)

    def test_pending_work_reaches_wait_deadline_instead_of_failing_early(self):
        task = {"id": "task-1", "status": "completed", "workSavePending": True,
                "workSaveError": "temporarily unwritable"}
        with mock_server(lambda *_: reply(task)) as url:
            result = self.client(url, poll_interval=.01).wait_for_task(
                "task-1", timeout=.2, download=False)
        self.assertTrue(result["timedOut"])
        self.assertEqual(result["failure"]["category"], "timeout")

    def test_download_validates_and_preserves_existing_file_on_truncation(self):
        def api(method, path, body):
            if path.endswith("broken.png"):
                return reply(b"short", **{"Content-Length": "50"})
            return self.api(method, path, body)

        # Send the custom length as the only length to model a broken connection.
        with mock_server(api) as url:
            client = self.client(url)
            out = self.root / "out"
            for asset in ("/api/assets/images/%2e%2e", "/api/assets/images/x%2fy",
                          "/api/assets/references/x%5cy", url + "/api/assets/images/x"):
                with self.assertRaises(GalleryError):
                    client.download_asset(asset, out)
            result = client.download_asset("/api/assets/images/work.png", out)
            self.assertEqual(Path(result).read_bytes(), b"image bytes")
            self.assertEqual(client.download_asset("/api/assets/images/work.png", out), result)
            previous = out / "broken.png"
            previous.write_bytes(b"previous")
            with self.assertRaises(GalleryError):
                client.download_asset("/api/assets/images/broken.png", out)
            self.assertEqual(previous.read_bytes(), b"previous")
            self.assertEqual({path.resolve() for path in out.iterdir()}, {Path(result), previous.resolve()})

    def test_separate_cli_processes_report_distinct_downloads_without_overwriting(self):
        out = self.root.resolve() / "out"
        out.mkdir()
        (out / "work.png").write_bytes(b"local edits")
        (out / "work-1.png").write_bytes(b"other local edits")
        downloads = threading.Barrier(2, timeout=5)

        def api(method, path, body):
            if path.endswith("/context"):
                return reply({"id": "work", "imageUrl": "/api/assets/images/work.png"})
            if path == "/api/assets/images/work.png":
                downloads.wait()
            return self.api(method, path, body)

        with mock_server(api) as url:
            command = [sys.executable, str(ROOT / "scripts/banana-gallery.py"),
                       "--api-base", url, "--token", "", "--no-start"]
            with subprocess.Popen(command + ["inspect", "#WORK", "--output-dir", str(out)],
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as inspect:
                waited = subprocess.run(command + ["wait", "task-1", "--output-dir", str(out)],
                                        capture_output=True, text=True, timeout=10)
                inspected, error = inspect.communicate(timeout=10)
                self.assertEqual(inspect.returncode, 0, error + inspected)
            self.assertEqual(waited.returncode, 0, waited.stderr + waited.stdout)

        paths = {Path(json.loads(result)["imagePath"]) for result in (inspected, waited.stdout)}
        self.assertEqual(paths, {out / "work-2.png", out / "work-3.png"})
        for path in paths:
            self.assertEqual(path.read_bytes(), b"image bytes")
        self.assertEqual((out / "work.png").read_bytes(), b"local edits")
        self.assertEqual((out / "work-1.png").read_bytes(), b"other local edits")
        self.assertEqual(set(out.iterdir()), paths | {out / "work.png", out / "work-1.png"})

    def test_failure_precedence(self):
        self.assertEqual(classify_failure({"status": "uncertain", "workSaveError": "disk",
                                          "failure": {"category": "blocked"}})["category"], "uncertain")
        self.assertEqual(classify_failure({"workSaveError": "disk",
                                          "failure": {"category": "blocked"}})["category"], "save_failed")
        for incoming, expected in [("blocked", "blocked"), ("network", "network"),
                                   ("storage", "save_failed"), ("rate_limit", "rate_limited"),
                                   ("unavailable", "provider_error"), ("cancelled", "cancelled"),
                                   ("invalid_input", "invalid_input"), ("timeout", "timeout")]:
            with self.subTest(category=incoming):
                self.assertEqual(classify_failure({"status": "failed", "failure": {
                    "category": incoming}})["category"], expected)
        self.assertEqual(classify_failure({"timedOut": True})["category"], "timeout")

    def test_listing_aliases_search_the_same_library_without_type_filters(self):
        calls = []

        def api(method, path, _body):
            calls.append((method, path))
            return reply({"items": [{"id": "item", "prompt": "matching prompt"}]})

        with mock_server(api) as url:
            client = self.client(url)
            self.assertEqual(client.list_works(query="matching")["items"][0]["id"], "item")
            self.assertEqual(client.list_recipes(query="matching")["items"][0]["id"], "item")
            self.assertEqual(client.find_recipes_legacy("matching")[0]["prompt"], "matching prompt")
        for method, path in calls:
            self.assertEqual(method, "GET")
            self.assertIn("q=matching", path)
            self.assertNotIn("assetType", path)

    def test_save_recipe_uses_one_write_request_for_token_and_local_clients(self):
        calls = []

        def api(method, path, body):
            calls.append((method, path))
            if (method, path) == ("POST", "/api/v1/recipes"):
                if body.startswith(b"{"):
                    return reply({"id": "copied-recipe", **json.loads(body)})
                self.assertIn(b'name="image"; filename="upload.png"', body)
                self.assertIn(b'new prompt', body)
                self.assertIn(b'["tag"]', body)
                return reply({"id": "uploaded-recipe", "tags": ["tag"]})
            return self.api(method, path, body)

        with mock_server(api) as url:
            for token in ("", "test-token"):
                with self.subTest(token=token):
                    calls.clear()
                    client = self.client(url, default_source_type="openai", token=token)
                    result = client.save_recipe_from_work("#WORK", title="a")
                    self.assertEqual(result["sourceType"], "openai")
                    self.assertEqual(result["title"], "a")
                    self.assertEqual(result["workId"], "work")
                    self.assertEqual(calls, [("GET", "/api/gallery/works/by-code/%23WORK/context"),
                                             ("POST", "/api/v1/recipes")])
                    calls.clear()
                    self.assertEqual(client.save_recipe_from_image(self.ref, "new prompt", tags=["tag"])["tags"], ["tag"])
                    self.assertEqual(calls, [("POST", "/api/v1/recipes")])

    def test_import_and_copy_submit_one_write_with_distinct_source_defaults(self):
        calls = []

        def api(method, path, body):
            calls.append((method, path))
            if path == "/api/v1/works/import":
                self.assertIn(b'name="image"; filename="upload.png"', body)
                self.assertIn(b'name="prompt"', body)
                self.assertIn(b'new prompt', body)
                self.assertIn(b'name="sourceType"\r\n\r\nopenai', body)
                return reply({"id": "imported"})
            return reply({"id": "copied", **json.loads(body)})

        with mock_server(api) as url:
            client = self.client(url, default_source_type="openai")
            self.assertEqual(client.import_work(self.ref, "new prompt")["id"], "imported")
            self.assertEqual(client.copy_work("#WORK", title="Copy"), {"id": "copied", "title": "Copy"})
            self.assertEqual(client.copy_work("work-id", source_type="seedream")["sourceType"], "seedream")
        self.assertEqual(calls, [
            ("POST", "/api/v1/works/import"),
            ("POST", "/api/v1/works/%23WORK/copy"),
            ("POST", "/api/v1/works/work-id/copy"),
        ])

    def test_failed_recipe_save_does_not_attempt_to_create_or_delete_a_work(self):
        calls = []

        def api(method, path, _body):
            calls.append((method, path))
            return reply({"error": "invalid image"}, 400)

        with mock_server(api) as url, self.assertRaises(GalleryError) as caught:
            self.client(url).save_recipe_from_image(self.ref, "new prompt", title="title")
        self.assertEqual(caught.exception.status, 400)
        self.assertEqual(calls, [("POST", "/api/v1/recipes")])

    def test_probe_blocks_unauthorized_non_gallery_and_redirects(self):
        for code, response in ((401, {"error": "denied"}), (403, {}), (503, {}),
                               (200, {"hello": "world"}), (302, {})):
            with self.subTest(code=code), mock_server(
                lambda *_: reply(response, code, Location="http://127.0.0.1:1")
            ) as url, patch("gallery_client.runtime.subprocess.run") as launch:
                with patch("gallery_client.runtime.LOCAL_PORT", int(url.rsplit(":", 1)[1])):
                    with self.assertRaises(GalleryError) as caught:
                        self.client(url).ensure_ready(timeout=2)
                self.assertEqual(caught.exception.status, code if code != 200 else None)
                launch.assert_not_called()

    def test_proxy_is_disabled_and_custom_or_no_start_endpoints_do_not_launch(self):
        proxy_requests = []
        with mock_server(self.api) as url, mock_server(
            lambda *args: proxy_requests.append(args) or reply({}, 503)
        ) as proxy:
            with patch.dict(os.environ, {"http_proxy": proxy, "no_proxy": ""}):
                self.assertFalse(self.client(url).ensure_ready().started)
            self.assertFalse(proxy_requests)
        # The listener is now closed, giving a real ECONNREFUSED.
        with patch("gallery_client.runtime.subprocess.run") as launch:
            with self.assertRaises(GalleryError):
                self.client(url).ensure_ready(timeout=2)
            with patch("gallery_client.runtime.LOCAL_PORT", int(url.rsplit(":", 1)[1])):
                with self.assertRaises(GalleryError):
                    self.client(url, no_start=True).ensure_ready(timeout=2)
            launch.assert_not_called()

    def test_cli_batch_status_wait_and_single_json_failures(self):
        def run(url, *args):
            result = subprocess.run(
                [sys.executable, str(ROOT / "scripts/banana-gallery.py"),
                 "--api-base", url, "--no-start", *map(str, args)], capture_output=True, text=True,
                env={**os.environ, **dict.fromkeys(
                    ("HOME", "USERPROFILE", "LOCALAPPDATA", "XDG_STATE_HOME", "TMPDIR", "TEMP", "TMP"), str(self.root)
                )}, timeout=5,
            )
            return result.returncode, json.loads(result.stdout)

        with mock_server(self.api) as url:
            state = self.root / "batch.json"
            BatchRunner(self.client(url)).submit(
                {"schemaVersion": 1, "items": [{"prompt": "a"}]}, state_path=state,
            )
            self.assertEqual(run(url, "status", "--batch", state)[1]["completed"], 1)
            self.assertEqual(run(url, "wait", "--batch", state, "--no-download")[0], 0)
            code, result = run(url, "save-recipe", "--image", self.ref)
            self.assertEqual((code, result["error"]["category"]), (2, "invalid_input"))

        for task, code in ({"status": "queued"}, 4), (
            {"status": "failed", "failure": {"category": "blocked"}}, 5
        ), ({"status": "uncertain"}, 6):
            def api(method, path, body):
                if path == "/api/generation-tasks/task-1":
                    return reply({"id": "task-1", **task})
                return self.api(method, path, body)

            with self.subTest(task=task), mock_server(api) as url:
                self.assertEqual(run(url, "wait", "task-1", "--timeout", ".2")[0], code)
        # Winsock can take about two seconds to reject a closed loopback port.
        self.assertEqual(run(url, "ensure", "--timeout", "5")[0], 3)

    @unittest.skipIf(os.name == "nt", "POSIX-only service autostart")
    def test_parallel_start_lock_reprobes_before_running_gallery_sh(self):
        # Use an ephemeral listener while retaining the real production allowlist in other tests.
        fixture = self.root / "fake_server.py"
        fixture.write_text(
            "from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer\n"
            "import json, sys\n"
            "class Handler(BaseHTTPRequestHandler):\n"
            " def log_message(self, *args): pass\n"
            " def do_GET(self):\n"
            "  data=json.dumps({'user': {'id':'u'}, 'workspace': {'id':'w'}, 'runtimeMode':'personal-local', 'plan': {'id':'personal'}}).encode()\n"
            "  self.send_response(200); self.send_header('Content-Length', str(len(data))); self.end_headers(); self.wfile.write(data)\n"
            "ThreadingHTTPServer(('127.0.0.1', int(sys.argv[1])), Handler).serve_forever()\n"
        )
        import socket
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        script = self.root / "gallery.sh"
        script.write_text(f'#!/bin/sh\necho "$1" >> calls\n"{sys.executable}" fake_server.py {port} >/dev/null 2>&1 &\necho $! > pid\n')
        script.chmod(0o700)
        url = f"http://127.0.0.1:{port}"
        from concurrent.futures import ThreadPoolExecutor
        try:
            with patch("gallery_client.runtime.LOCAL_PORT", port), ThreadPoolExecutor(4) as pool:
                clients = [self.client(url, gallery_root=self.root) for _ in range(4)]
                results = list(pool.map(lambda client: client.ensure_ready(timeout=15), clients))
            self.assertEqual((self.root / "calls").read_text().splitlines(), ["start"])
            self.assertEqual(sum(result.started for result in results), 1)
        finally:
            pid_file = self.root / "pid"
            if pid_file.exists():
                import os
                import signal
                with contextlib.suppress(ProcessLookupError):
                    os.kill(int(pid_file.read_text()), signal.SIGTERM)

    def test_cancel_by_id_key_and_batch(self):
        statuses = {"task-1": "queued", "task-2": "running", "task-3": "queued"}
        keys = {"k1": "task-1", "k2": "task-2", "k3": "task-3"}

        def api(method, path, body):
            if method == "GET" and path.startswith("/api/generation-tasks/by-key/"):
                key = path.rsplit("/", 1)[-1]
                tid = keys[key]
                return reply({"id": tid, "key": key, "status": statuses[tid], "input": {"prompt": "p"}})
            if method == "POST" and path.endswith("/cancel"):
                tid = path.split("/")[-2]
                if statuses[tid] == "running":
                    return reply({"error": "任务已经开始，当前模型不支持可靠取消；请等待结果"}, status=409)
                statuses[tid] = "cancelled"
                return reply({"id": tid, "status": "cancelled"})
            return self.api(method, path, body)

        with mock_server(api) as url:
            client = self.client(url)
            cancelled = client.cancel_task("task-1")
            self.assertEqual(cancelled["status"], "cancelled")
            by_key = client.cancel_task_by_key("k1")
            self.assertEqual(by_key["status"], "cancelled")
            with self.assertRaises(GalleryError) as raised:
                client.cancel_task("task-2")
            self.assertEqual(raised.exception.status, 409)

            state_path = self.root / "cancel-batch.json"
            state_path.write_text(json.dumps({
                "schemaVersion": 1,
                "batchId": "batch-cancel-test",
                "apiBase": url,
                "items": [
                    {"itemId": "1", "key": "k2", "taskId": "task-2", "phase": "accepted",
                     "spec": {"prompt": "p2", "references": []}},
                    {"itemId": "2", "key": "k3", "taskId": "task-3", "phase": "accepted",
                     "spec": {"prompt": "p3", "references": []}},
                    {"itemId": "3", "key": "k4", "phase": "prepared",
                     "spec": {"prompt": "p4", "references": []}},
                ],
            }), encoding="utf-8")
            summary = client.batch_cancel(state_path)
            self.assertEqual((summary["total"], summary["cancelled"], summary["skipped"], summary["errors"]),
                             (3, 1, 2, 0))
            self.assertEqual([item["outcome"] for item in summary["items"]],
                             ["skipped", "cancelled", "skipped"])
            self.assertEqual(statuses["task-3"], "cancelled")

            import io
            from gallery_client import cli
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = cli.main(["--api-base", url, "--no-start", "cancel", "--key", "k3"])
            self.assertEqual(code, 0)
            self.assertEqual(json.loads(out.getvalue())["status"], "cancelled")

    def test_phase1_watch_sse_fallback_multi_ids_batch_prompt_file_and_inline_notes(self):
        from gallery_client.submission import expand_manifest
        prompt_file = self.root / "scene-a.txt"
        prompt_file.write_text("Scene A prompt from file\r\n", encoding="utf-8")

        # 1. Batch promptFile + explicit unknown fields error message
        items = expand_manifest(
            {"schemaVersion": 1, "items": [{"id": "a", "promptFile": "scene-a.txt"}]},
            self.root, "batch-pf",
        )
        self.assertEqual(items[0]["spec"]["prompt"], "Scene A prompt from file\n")
        with self.assertRaises(GalleryError) as bad:
            expand_manifest(
                {"schemaVersion": 1, "items": [{"id": "a", "prompt": "hi", "bogusField": 1}]},
                self.root, "batch-bad",
            )
        self.assertIn("bogusField", str(bad.exception))
        self.assertIn("allowed:", str(bad.exception))

        # 2. SSE watch, polling fallback on 404, multi-ID status/wait/inspect, generate --watch & --reference-note
        sse_calls = []
        posted_bodies = []

        def api(method, path, body):
            if method == "GET" and path.startswith("/api/v1/tasks/events"):
                sse_calls.append(path)
                payload = json.dumps({
                    "tasks": [
                        {"id": "task-1", "status": "completed", "workCode": "#W1", "result": {"imageUrl": "/api/assets/images/w1.png"}},
                        {"id": "task-2", "status": "completed", "workCode": "#W2", "result": {"imageUrl": "/api/assets/images/w2.png"}},
                    ],
                    "settled": True,
                })
                raw = f": keepalive\n\nevent: snapshot\ndata: {payload}\n\nevent: done\ndata: {payload}\n\n".encode()
                return (200, {"Content-Type": "text/event-stream"}, raw)
            if method == "POST" and path == "/api/generation-tasks":
                posted_bodies.append(json.loads(body))
                return reply({"id": "task-1", "key": json.loads(body)["key"], "status": "queued"}, 202)
            if method == "GET" and path == "/api/generation-tasks/task-2":
                return reply({"id": "task-2", "status": "completed", "workCode": "#W2", "result": {"imageUrl": "/api/assets/images/w2.png"}})
            if method == "GET" and path == "/api/generation-tasks/by-key/watch-k1":
                if not posted_bodies:
                    return reply({"error": "not found", "code": "TASK_KEY_NOT_FOUND"}, 404)
                return reply({"id": "task-1", "key": "watch-k1", "status": "queued", "input": posted_bodies[-1]})
            if method == "GET" and path.startswith("/api/gallery/works/by-code/") and path.endswith("/context"):
                code = path.split("/")[-2]
                return reply({"id": f"id-{code}", "workCode": code, "prompt": f"p-{code}", "imageUrl": "/api/assets/images/w.png", "references": []})
            return self.api(method, path, body)

        import io
        from gallery_client import cli

        with mock_server(api) as url:
            client = self.client(url)
            watched = client.watch_tasks(["task-1", "task-2"], timeout=10, download=False)
            self.assertEqual((watched["total"], watched["completed"], watched["pending"]), (2, 2, 0))
            self.assertTrue(sse_calls)

            multi_status = client.get_tasks_status(["task-1", "task-2"])
            self.assertEqual(multi_status["completed"], 2)

            multi_inspect = client.inspect_works(["#A1", "#B2"], download=False)
            self.assertEqual(len(multi_inspect["items"]), 2)

            out = io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
                rc = cli.main([
                    "--api-base", url, "--no-start", "generate",
                    "--key", "watch-k1", "--prompt", "hello", "--reference", str(self.ref),
                    "--reference-note", "slot 1 note", "--watch", "--watch-timeout", "10",
                ])
            self.assertEqual(rc, 0)
            self.assertEqual(json.loads(out.getvalue())["workCode"], "#W1")
            self.assertEqual(posted_bodies[-1]["referenceNotes"], ["slot 1 note"])

            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                rc = cli.main(["--api-base", url, "--no-start", "wait", "--key", "watch-k1", "--no-download"])
            self.assertEqual(rc, 0)
            self.assertEqual(json.loads(out.getvalue())["id"], "task-1")

            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                rc = cli.main(["--api-base", url, "--no-start", "inspect", "#A1", "#B2", "--no-download"])
            self.assertEqual(rc, 0)
            self.assertEqual(len(json.loads(out.getvalue())["items"]), 2)

        # 3. Fallback to polling when SSE endpoint returns 404 (older server)
        def old_api(method, path, body):
            if method == "GET" and path.startswith("/api/v1/tasks/events"):
                return reply({"error": "not found"}, 404)
            return self.api(method, path, body)

        with mock_server(old_api) as url:
            done = self.client(url).watch_task("task-1", timeout=5, download=False)
            self.assertEqual(done["status"], "completed")

    def test_phase2_reference_handles_slot_iterate_and_works_filters(self):
        from gallery_client.submission import expand_manifest
        # Manifest preserves work:/ref: handles without mangling into filesystem paths
        manifest_items = expand_manifest(
            {"schemaVersion": 1, "items": [{"id": "mix", "prompt": "p", "references": ["work:#W1", "ref:#W2:3"]}]},
            self.root, "batch-handles",
        )
        self.assertEqual(manifest_items[0]["spec"]["references"], ["work:#W1", "ref:#W2:3"])

        posted = []
        works_queries = []

        def api(method, path, body):
            if method == "POST" and path == "/api/v1/references/from-work":
                req = json.loads(body)
                if req["source"] == "image":
                    return reply({"filename": f"ref_from_{req['workCode'].lstrip('#')}.png"})
                return reply({"filename": f"ref_slot_{req['workCode'].lstrip('#')}_{req['referenceIndex']}.png"})
            if method == "POST" and path == "/api/generation-tasks":
                posted.append(json.loads(body))
                return reply({"id": "task-mix", "key": json.loads(body)["key"], "status": "queued"}, 202)
            if method == "GET" and path.startswith("/api/generation-tasks/by-key/"):
                return reply({"error": "not found", "code": "TASK_KEY_NOT_FOUND"}, 404)
            if method == "GET" and path == "/api/gallery/works/by-code/%23SRC/context":
                return reply({
                    "id": "src-id", "workCode": "#SRC", "prompt": "orig",
                    "imageUrl": "/api/assets/images/src.png",
                    "references": [],
                    "generationTask": {
                        "id": "src-task",
                        "input": {
                            "provider": "google", "model": "model-a", "prompt": "orig",
                            "aspectRatio": "1:1", "imageSize": "2K",
                            "referenceFilenames": ["ref_old1.png", "ref_old2.png", "ref_old3.png"],
                            "referenceNotes": ["face", "outfit", "shoes"],
                        },
                    },
                })
            if method == "GET" and path.startswith("/api/images?"):
                works_queries.append(path)
                return reply({"items": [{"workCode": "#W1", "title": "Fav", "favorited": True, "tags": ["t1"]}], "total": 1, "nextCursor": None})
            return self.api(method, path, body)

        import io
        from gallery_client import cli

        with mock_server(api) as url:
            client = self.client(url)
            # 1. Mixed local + work:/ref: handles preserve exact slot order
            client.generate("mix-01", "hello", references=[str(self.ref), "ref:#SRC:3", "work:#W9"])
            self.assertEqual(posted[-1]["referenceFilenames"], [
                "uploaded-1.png", "ref_slot_SRC_3.png", "ref_from_W9.png",
            ])

            # 2. Slot-level iterate: replace slot 1 with work:#W9, remove slot 2, keep slot 3
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                rc = cli.main([
                    "--api-base", url, "--no-start", "iterate",
                    "--from", "#SRC", "--key", "iter-slot-01",
                    "--replace-reference", "1=work:#W9",
                    "--remove-reference", "2",
                ])
            self.assertEqual(rc, 0)
            self.assertEqual(posted[-1]["referenceFilenames"], ["ref_from_W9.png", "ref_old3.png"])
            self.assertEqual(posted[-1]["referenceNotes"], ["", "shoes"])

            # 3. Works filters + compact digest
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                rc = cli.main([
                    "--api-base", url, "--no-start", "works",
                    "--favorites", "--tag", "t1", "--group", "精选", "--compact", "--limit", "150",
                ])
            self.assertEqual(rc, 0)
            self.assertIn("favorites=true", works_queries[-1])
            self.assertIn("tag=t1", works_queries[-1])
            self.assertIn("fields=compact", works_queries[-1])
            self.assertIn("limit=150", works_queries[-1])

    def test_phase3_contact_sheet_and_v1_org_commands(self):
        seen_paths = []

        def api(method, path, body):
            seen_paths.append((method, path))
            if method == "POST" and path == "/api/v1/works/contact-sheet":
                req = json.loads(body)
                self.assertEqual(req["workCodes"], ["#W1", "#W2"])
                return (200, {"Content-Type": "image/jpeg"}, b"jpeg-sheet-bytes")
            if method == "GET" and path.startswith("/api/gallery/works/by-code/") and path.endswith("/context"):
                code = path.split("/")[-2].replace("%23", "#")
                return reply({"id": f"id-{code}", "workCode": code, "prompt": "p", "imageUrl": "/api/assets/images/work.png", "references": []})
            if method == "GET" and path == "/api/v1/tags?counts=true":
                return reply({"items": [{"tag": "city", "count": 5}]})
            if method == "POST" and path == "/api/v1/works/%23W1/tags":
                req = json.loads(body)
                return reply({"id": "id-1", "workCode": "#W1", "tags": req.get("add", []), "version": 2})
            if method == "POST" and path == "/api/v1/works/%23W1/notes":
                req = json.loads(body)
                return reply({"id": "id-1", "workCode": "#W1", "title": req.get("title", ""), "notes": req.get("notes", ""), "version": 3})
            if method == "POST" and path == "/api/v1/groups":
                req = json.loads(body)
                return reply({"id": "grp-1", "name": req["name"], "assetType": req["assetType"], "imageIds": ["id-1"]}, 201)
            if method == "POST" and path == "/api/v1/groups/grp-1/items":
                return reply({"id": "grp-1", "name": "Set", "assetType": "work", "imageIds": ["id-1", "id-2"]})
            return self.api(method, path, body)

        import io
        from gallery_client import cli

        with mock_server(api) as url:
            out_dir = self.root / "originals"
            sheet_file = self.root / "sheet.jpg"
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                rc = cli.main([
                    "--api-base", url, "--no-start", "inspect", "#W1", "#W2",
                    "--output-dir", str(out_dir), "--contact-sheet", str(sheet_file),
                ])
            self.assertEqual(rc, 0)
            parsed = json.loads(out.getvalue())
            self.assertTrue(parsed["items"][0]["imagePath"].endswith(".png"))
            self.assertEqual(Path(parsed["contactSheetPath"]).read_bytes(), b"jpeg-sheet-bytes")

            for argv, check in [
                (["tags", "--counts"], lambda r: r["items"][0]["tag"] == "city"),
                (["tag-add", "--tag", "city", "--code", "#W1"], lambda r: r["tags"] == ["city"]),
                (["annotate", "#W1", "--title", "T", "--notes", "N"], lambda r: r["notes"] == "N"),
                (["create-group", "--name", "Set", "--code", "#W1"], lambda r: r["id"] == "grp-1"),
                (["group-add", "--group", "grp-1", "--code", "#W2"], lambda r: len(r["imageIds"]) == 2),
            ]:
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    rc = cli.main(["--api-base", url, "--no-start", *argv])
                self.assertEqual(rc, 0, f"failed argv={argv}: {out.getvalue()}")
                self.assertTrue(check(json.loads(out.getvalue())))
