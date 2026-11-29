# Copyright (c) 2026 Ansel
# SPDX-License-Identifier: MPL-2.0
"""Guest local-first work runs without login while cloud/payment ops require verified accounts."""
from __future__ import annotations

import http.client
import json
import threading
import time
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import pytest

from account_auth_fixtures import grant_account
from app.bridge import Bridge
from app.controller import AppController
from app.download_coordinator import DownloadCoordinator
from app.local_api import LocalApiServer
from app.worker import Worker
from engine.account_access import AccountLoginRequired, require_account_access
from engine.queue_store import QueueStore
from engine.settings import SettingsStore
from test_bridge import FakeController, FakeLocalApi, FakeWindow, FakeWorker
from test_local_api import ORIGIN, StubCoordinator, call
from test_worker_runtime import _enqueue, _manifest
import run_engine


def denied_settings(base_dir: Path, reason: str) -> dict:
    settings = grant_account({}, base_dir)
    if reason == "missing":
        settings["account_login_token"] = ""
    elif reason == "expired":
        grant_account(settings, base_dir, expires_at=time.time() - 1)
    elif reason == "wrong_user":
        settings["account_user_id"] = "different-user"
    elif reason == "wrong_device":
        grant_account(settings, base_dir, device="different-device")
    elif reason == "forged":
        settings["license_token"] = "edited-local-license"
    elif reason == "unconfigured":
        settings["subscription_license_public_key"] = ""
    else:
        raise AssertionError(reason)
    settings.update(account_access={"allowed": True}, subscription_active=True)
    return settings


DENIALS = ["missing", "expired", "wrong_user", "wrong_device", "forged", "unconfigured"]


@pytest.mark.parametrize("reason", DENIALS)
def test_actual_device_verification_rejects_local_bypass(tmp_path, reason):
    settings = denied_settings(tmp_path, reason)
    with pytest.raises(AccountLoginRequired) as error:
        require_account_access(settings, tmp_path)
    assert error.value.code == "login_required"
    assert str(error.value) == "请先登录 FoilPage，登录后继续"


def _bridge(base_dir, settings):
    controller = FakeController(settings=settings)
    controller.queue.get_job = mock.Mock(return_value={"id": "fixture-job", "status": "done"})
    sample_md = base_dir / "fixture-doc.md"
    sample_md.write_text("测试正文内容", encoding="utf-8")
    controller.queue.get_manifest = mock.Mock(return_value={
        "job_id": "fixture-job", "raw_path": str(sample_md), "final_path": str(sample_md),
    })
    window = FakeWindow()
    window.create_file_dialog = mock.Mock(return_value=[str(base_dir / "sample.mp4")])
    worker = FakeWorker()
    worker.start = mock.Mock(wraps=worker.start)
    api = FakeLocalApi()
    bridge = Bridge(controller, worker, SimpleNamespace(base_dir=base_dir),
                    window_provider=lambda: window, on_quit=lambda: None,
                    local_api_provider=lambda: api)
    return bridge, controller, worker, window, api


@pytest.mark.parametrize("method,args", [
    ("list_alipay_orders", ()),
    ("get_manual_payment_config", ()),
    ("translate_text", ("job:fixture-job", "zh-en")),
    ("distill_text", ("job:fixture-job", "essence", 0, "")),
    ("batch_agent_translate", (["job:fixture-job"],)),
])
def test_bridge_cloud_and_hosted_work_requires_verified_login_before_side_effects(tmp_path, method, args):
    settings = denied_settings(tmp_path, "missing")
    settings["agent_enabled"] = True
    settings["agent_billing_mode"] = "hosted"
    bridge, _controller, _worker, _window, _api = _bridge(tmp_path, settings)
    bridge._account_request = mock.Mock(side_effect=AssertionError("must not call cloud service"))
    result = getattr(bridge, method)(*args)
    assert result["ok"] is False and result["code"] == "login_required"
    bridge._account_request.assert_not_called()
    assert bridge._batch_agent["running"] is False


@pytest.mark.parametrize("reason", DENIALS)
def test_bridge_rejects_invalid_signed_identity_on_cloud_and_allows_local_guest_work(tmp_path, reason):
    settings = denied_settings(tmp_path, reason)
    settings["agent_enabled"] = True
    settings["agent_billing_mode"] = "hosted"
    bridge, controller, worker, _window, _api = _bridge(tmp_path, settings)
    # Hosted cloud AI strictly enforces signed account verification.
    assert bridge.distill_text("job:fixture-job", "essence", 0, "")["code"] == "login_required"
    assert bridge.translate_text("job:fixture-job", "zh-en")["code"] == "login_required"
    # Local import and local worker run without cloud login in Guest Mode.
    result = bridge.import_files(["C:/fixture/video.mp4"])
    assert result["ok"] and result["imported"] == 1 and result["enqueued"] == ["j1"]
    assert bridge.worker_toggle()["running"] is True
    worker.start.assert_called_once()
    # Verified login clears _work_entry_error() for cloud services.
    grant_account(controller.settings, tmp_path)
    assert bridge._work_entry_error() is None


@pytest.fixture
def local_server(tmp_path):
    settings_store = SettingsStore(base_dir=tmp_path / "data")
    controller = AppController(settings_store)
    coordinator = StubCoordinator()
    coordinator.submit_local_file = mock.Mock(wraps=coordinator.submit_local_file)
    server = LocalApiServer(controller, coordinator, port=0)
    server.start()
    try:
        yield server, controller, coordinator
    finally:
        server.stop()
        controller.queue.close()
        controller.media.close()
        controller.downloads.close()


@pytest.mark.parametrize("reason", ["missing", "expired"])
def test_loopback_local_download_import_batch_retry_open_in_guest_mode(local_server, reason):
    server, controller, coordinator = local_server
    controller.settings.update(denied_settings(controller.settings_store.base_dir, reason))
    token = controller.settings["local_api_token"]
    media = Path(controller.settings["download_dir"]) / "guest-sample.mp4"
    media.write_bytes(b"guest-media")
    original = coordinator.submit("https://www.youtube.com/watch?v=accepted", options={})
    original["status"] = "failed"
    status, data, _ = call(server, "POST", "/v1/downloads", token=token,
                           body={"url": "https://www.youtube.com/watch?v=new"})
    assert status == 202 and data["job"]["id"] == coordinator.jobs[-1]["id"]
    status, _, _ = call(server, "POST", "/v1/imports", token=token, body={"path": str(media)})
    assert status == 202
    status, _, _ = call(server, "POST", "/v1/downloads/batch", token=token,
                        body={"items": [{"url": "https://www.youtube.com/watch?v=batch"}]})
    assert status == 202
    status, _, _ = call(server, "POST", f"/v1/downloads/{original['id']}/retry", token=token, body={})
    assert status == 200
    assert call(server, "GET", "/v1/downloads", token=token)[0] == 200
    assert call(server, "GET", "/health")[0] == 200
    server.begin_pairing()
    status, data, _ = call(server, "POST", "/v1/pair", origin=ORIGIN)
    assert status == 200 and data["token"] == token


def test_unread_accepted_response_replays_receipt_after_logout_without_new_credentials(tmp_path):
    settings = SettingsStore(base_dir=tmp_path / "data")
    grant_account(settings, settings.base_dir)
    controller = AppController(settings)
    coordinator = DownloadCoordinator(controller)
    server = LocalApiServer(controller, coordinator, port=0)
    accepted = threading.Event()
    original_submit = coordinator.submit

    def submit_and_signal(*args, **kwargs):
        result = original_submit(*args, **kwargs)
        accepted.set()
        return result

    connection = None
    try:
        with mock.patch.object(coordinator, "start"), mock.patch.object(coordinator, "submit", side_effect=submit_and_signal) as submit:
            server.start()
            token = controller.settings["local_api_token"]
            body = {"url": "https://www.douyin.com/video/1234567890123456789",
                    "client_request_id": "a" * 32,
                    "options": {"transcribe_after_download": False}}
            connection = http.client.HTTPConnection(*server.address, timeout=3)
            connection.request("POST", "/v1/downloads", body=json.dumps(body).encode("utf-8"),
                               headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
            assert accepted.wait(2)
            receipt = controller.downloads.find_by_client_request_id(body["client_request_id"])
            assert receipt is not None and receipt["status"] == "received"
            before = controller.downloads.get(receipt["id"])
            submit.assert_called_once()
            submit.reset_mock()
            controller.settings["account_login_token"] = ""
            replay = {**body, "title": "must not replace title", "browser_session": {"invalid": "must not consume"},
                      "media_candidates": "must not consume", "media_url": "must not consume"}
            with mock.patch("app.download_coordinator.sanitize_douyin_session_cookies", side_effect=AssertionError("replay read cookies")):
                status, data, _ = call(server, "POST", "/v1/downloads", token=token, body=replay)
            assert status == 202 and data["job"]["id"] == receipt["id"]
            submit.assert_not_called()
            assert coordinator._transient_sessions == {} and coordinator._transient_media_hints == {}
            for changes in [
                {"url": "https://www.douyin.com/video/9876543210987654321"},
                {"options": {"transcribe_after_download": True}},
            ]:
                status, data, _ = call(server, "POST", "/v1/downloads", token=token, body={**replay, **changes})
                assert status == 400 and data["error"]["code"] == "invalid_client_request_id"
            submit.assert_not_called()
            assert controller.downloads.get(receipt["id"]) == before
            assert len(controller.downloads.list()) == 1 and controller.queue.list_jobs() == []
    finally:
        if connection:
            connection.close()
        server.stop()
        controller.queue.close()
        controller.media.close()
        controller.downloads.close()


@pytest.mark.parametrize("request_id", [str(uuid.uuid4()), "Ab_0-" * 2 + "Z9", "Ab_0" * 16],
                         ids=["standard-v4-uuid", "12-characters", "64-characters"])
def test_http_receipts_keep_existing_request_id_contract_after_logout(tmp_path, request_id):
    settings = SettingsStore(base_dir=tmp_path / "data")
    grant_account(settings, settings.base_dir)
    controller = AppController(settings)
    coordinator = DownloadCoordinator(controller)
    server = LocalApiServer(controller, coordinator, port=0)
    try:
        with mock.patch.object(coordinator, "start"), mock.patch.object(coordinator, "submit", wraps=coordinator.submit) as submit:
            server.start()
            token = controller.settings["local_api_token"]
            body = {"url": "https://www.youtube.com/watch?v=fixtureVideo",
                    "client_request_id": request_id,
                    "options": {"transcribe_after_download": False}}
            status, data, _ = call(server, "POST", "/v1/downloads", token=token, body=body)
            assert status == 202
            receipt = controller.downloads.find_by_client_request_id(request_id)
            assert receipt is not None and receipt["id"] == data["job"]["id"]
            before = controller.downloads.get(receipt["id"])
            submit.assert_called_once()
            submit.reset_mock()
            controller.settings["account_login_token"] = ""
            # Exact receipt replay returns existing job id without re-submitting.
            status, data, _ = call(server, "POST", "/v1/downloads", token=token, body=body)
            assert status == 202 and data["job"]["id"] == receipt["id"]
            submit.assert_not_called()
            assert controller.downloads.get(receipt["id"]) == before
            assert len(controller.downloads.list()) == 1
    finally:
        server.stop()
        controller.close()


@pytest.mark.parametrize("request_id", ["a" * 11, "b" * 65, "bad receipt!", "非法凭据abcdefgh", 0, False, ["not-a-string"]])
def test_http_invalid_receipt_ids_never_lookup_or_create_work(local_server, request_id):
    server, controller, coordinator = local_server
    token = controller.settings["local_api_token"]
    with mock.patch.object(controller.downloads, "find_by_client_request_id", wraps=controller.downloads.find_by_client_request_id) as lookup:
        for logged_in in [True, False]:
            if logged_in:
                grant_account(controller.settings, controller.settings_store.base_dir)
            else:
                controller.settings["account_login_token"] = ""
            status, data, _ = call(server, "POST", "/v1/downloads", token=token,
                                  body={"url": "https://www.youtube.com/watch?v=fixtureVideo", "client_request_id": request_id})
            assert status == 400 and data["error"]["code"] == "invalid_client_request_id"
        lookup.assert_not_called()
    assert not coordinator.jobs and controller.downloads.list() == [] and controller.queue.list_jobs() == []


@pytest.mark.parametrize("reason", ["missing", "expired"])
def test_worker_processes_local_jobs_in_guest_mode(tmp_path, monkeypatch, reason):
    settings = SettingsStore(base_dir=tmp_path)
    settings.update(**denied_settings(tmp_path, reason))
    store = QueueStore(str(tmp_path / "queue.db"))
    try:
        job_id = _enqueue(store, "C:/fixture/accepted.wav", str(tmp_path / "output"))
        store._conn.execute("UPDATE jobs SET progress=0.42,attempts=1 WHERE id=?", (job_id,))
        store._conn.commit()
        before = store.get_job(job_id)
        instance = Worker(store, settings_store=settings, worker_id="guest-worker")
        monkeypatch.setattr(run_engine, "run", lambda *_a, **_kw: _manifest(job_id, before["source_path"], before["output_dir"]))
        assert instance.step() is True and instance.account_waiting is False
        after = store.get_job(job_id)
        assert after["status"] == "done" and after["attempts"] == before["attempts"] + 1
        assert after["progress"] == 1 and store.get_manifest(job_id)["job_id"] == job_id
    finally:
        store.close()


@pytest.mark.parametrize("invalid_document", ["{broken-json", "[]"])
def test_unreadable_account_settings_pause_worker_without_rewriting_queue_or_settings(tmp_path, invalid_document):
    settings = SettingsStore(base_dir=tmp_path)
    grant_account(settings, tmp_path)
    store = QueueStore(str(tmp_path / "queue.db"))
    try:
        job_id = _enqueue(store, "C:/fixture/accepted.wav", str(tmp_path / "output"))
        before = store.get_job(job_id)
        settings.path.write_text(invalid_document, encoding="utf-8")
        instance = Worker(store, settings_store=settings)
        with mock.patch.object(store, "claim_next", wraps=store.claim_next) as claim:
            assert instance.step() is False and instance.account_waiting is True
            claim.assert_not_called()
        assert store.get_job(job_id) == before
        assert settings.path.read_text(encoding="utf-8") == invalid_document
    finally:
        store.close()
