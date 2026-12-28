#!/usr/bin/env python3
import importlib.util
import contextlib
import io
import json
import os
from pathlib import Path
import plistlib
import shutil
import sqlite3
import subprocess
import tarfile
import tempfile
import threading
import urllib.request
import urllib.error
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("host_deployer", Path(__file__).with_name("host-deployer.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


class Fake(m.Adapter):
    def __init__(self):
        self.calls = []
        self.fail = None
        self.loaded = True
        self.bootout_polls = 0
        self.archive = b""
        self.notifications = []

    def command(self, args, cwd=None, timeout=1200):
        self.calls.append(args)
        if self.fail and self.fail in args:
            raise m.DeployError("simulated command failure")
        if "launchctl" in args[0]:
            if "bootout" in args:
                self.loaded = False
                self.bootout_polls = 2
            elif "bootstrap" in args:
                if self.bootout_polls:
                    raise AssertionError("bootstrap raced bootout")
                self.loaded = True
            elif "print" in args:
                if self.bootout_polls:
                    self.bootout_polls -= 1
                    return b"state = stopping"
                if not self.loaded:
                    raise m.DeployError("not found")
                return b"state = running\npid = 123"
        if "rev-parse" in args:
            return b"abc123"
        if "archive" in args:
            return self.archive
        if "run" in args and "build" in args:
            output = Path(cwd) / "apps/bridge/dist/cli.js"
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_text("built")
        return b""

    def sleep(self, seconds):
        pass

    def read_secret(self, service):
        self.calls.append(["read_secret", service])
        return {"codebridge.feishu.appSecret": "kc-feishu", "codebridge.runner.token": "kc-runner"}[service]

    def http(self, url, token, data=None):
        self.notifications.append((url, data))
        if "tenant_access_token" in url:
            return {"code": 0, "tenant_access_token": "secret"}
        return {"code": 0, "ok": True, "feishuConnected": True, "releaseId": "release", "commit": "abc123"}


class Tests(unittest.TestCase):
    def runtime_release(self, *features):
        (self.source / "package.json").write_text(json.dumps({"codebridgeRuntimeFeatures": features}))
        self.job["app"] = str(self.source)
        return self.source

    def add_source_tables(self):
        with contextlib.closing(sqlite3.connect(self.data / "orchestration.sqlite")) as db:
            db.executescript("""
                ALTER TABLE runs ADD COLUMN agent_id TEXT;
                ALTER TABLE channel_turn_delivery ADD COLUMN channel TEXT;
                CREATE TABLE session_turns(status TEXT, dispatched_run_id TEXT, message_json TEXT);
                CREATE TABLE session_runtime(session_id TEXT, queue_state TEXT);
                INSERT INTO session_runtime VALUES('example','paused');
            """)

    def slack_journal(self, state):
        with contextlib.closing(sqlite3.connect(self.data / "slack.sqlite")) as db:
            db.execute("CREATE TABLE IF NOT EXISTS inbox (state TEXT)")
            db.execute("DELETE FROM inbox")
            db.execute("INSERT INTO inbox VALUES (?)", (state,))
            db.commit()

    def test_cancelled_slack_reservation_is_not_a_send_receipt(self):
        self.add_source_tables()
        self.slack_journal("cancelled")
        with contextlib.closing(sqlite3.connect(self.data / "orchestration.sqlite")) as db:
            db.executescript("""
                ALTER TABLE session_turns ADD COLUMN turn_id TEXT;
                ALTER TABLE session_turns ADD COLUMN session_id TEXT;
                ALTER TABLE channel_turn_delivery ADD COLUMN session_id TEXT;
                ALTER TABLE channel_turn_delivery ADD COLUMN turn_id TEXT;
                ALTER TABLE channel_turn_delivery ADD COLUMN surface_message_id TEXT;
                INSERT INTO session_turns VALUES('cancelled',NULL,'{}','a','s');
                INSERT INTO channel_turn_delivery VALUES('pending','2000-01-01',NULL,'slack','s','a',NULL);
            """)
            self.assertEqual(self.d.required_runtime_features(), set())
            db.execute("UPDATE channel_turn_delivery SET session_id='different'")
            db.commit()
            self.assertEqual(self.d.required_runtime_features(), {m.SLACK_DM})

    def test_paused_custom_turn_and_waiting_slack_run_need_both_readers(self):
        self.add_source_tables()
        with contextlib.closing(sqlite3.connect(self.data / "orchestration.sqlite")) as db:
            db.execute("INSERT INTO runs VALUES('waiting','r1','codex')")
            db.execute("INSERT INTO session_turns VALUES('queued',NULL,?)",
                       (json.dumps({"actorRef":{"channel":"web"},"acpRevision":"pinned"}),))
            db.execute("INSERT INTO session_turns VALUES('dispatched','r1',?)",
                       (json.dumps({"actorRef":{"channel":"slack"}}),))
            db.commit()
        self.runtime_release(m.SLACK_DM)
        with self.assertRaisesRegex(m.DeployError, m.ACP_INSTANCE):
            self.d.drain(self.job)
        self.runtime_release(m.ACP_INSTANCE)
        with self.assertRaisesRegex(m.DeployError, m.SLACK_DM):
            self.d.drain(self.job)
        self.runtime_release(m.SLACK_DM, m.ACP_INSTANCE)
        self.d.drain(self.job)

    def test_unattached_pending_runs_protect_new_agent_even_without_a_turn(self):
        self.add_source_tables()
        with contextlib.closing(sqlite3.connect(self.data / "orchestration.sqlite")) as db:
            db.execute("INSERT INTO runs VALUES('pending','r2','acp-local')")
            db.commit()
        with self.assertRaisesRegex(m.DeployError, m.ACP_INSTANCE):
            self.d.require_runtime_readers(self.runtime_release())

    def test_terminal_history_preserved_and_unknown_pending_sources_stop_switch(self):
        self.add_source_tables()
        with contextlib.closing(sqlite3.connect(self.data / "orchestration.sqlite")) as db:
            db.execute("INSERT INTO runs VALUES('succeeded','r3','acp-old')")
            db.execute("INSERT INTO session_turns VALUES('dispatched','r3',?)",
                       (json.dumps({"actorRef":{"channel":"slack"},"acpRevision":"old"}),))
            db.execute("INSERT INTO channel_turn_delivery VALUES('completed','2000-01-01','r3','slack')")
            db.commit()
            self.d.require_runtime_readers(self.runtime_release())
            db.execute("INSERT INTO session_turns VALUES('queued',NULL,?)",
                       (json.dumps({"actorRef":{"channel":"future"},"text":"private-payload"}),))
            db.commit()
            with self.assertRaisesRegex(m.DeployError, "cannot verify") as failure:
                self.d.require_runtime_readers(self.runtime_release(m.SLACK_DM, m.ACP_INSTANCE))
            self.assertNotIn("private-payload", str(failure.exception))

    def test_preflight_active_tasks_and_outstanding_attempts_require_acp_reader(self):
        with contextlib.closing(sqlite3.connect(self.data / "agent-tasks.sqlite")) as db:
            db.executescript("CREATE TABLE agent_tasks(data TEXT); CREATE TABLE agent_task_attempts(state TEXT,data TEXT)")
            db.execute("INSERT INTO agent_tasks VALUES(?)", (json.dumps({"agentId":"acp-test","enabled":True}),))
            db.commit()
            with self.assertRaisesRegex(m.DeployError, m.ACP_INSTANCE):
                self.d.require_runtime_readers(self.runtime_release())
            db.execute("DELETE FROM agent_tasks")
            db.execute("INSERT INTO agent_task_attempts VALUES('succeeded',?)", (json.dumps({
                "definition":{"agentId":"acp-test","acpRevision":"abc"}, "deliveryState":"unknown"}),))
            db.commit()
        with self.assertRaisesRegex(m.DeployError, m.ACP_INSTANCE):
            self.d.require_runtime_readers(self.runtime_release())
        self.d.require_runtime_readers(self.runtime_release(m.ACP_INSTANCE))

    def test_reads_only_yaml_routing_fields_and_preserves_existing_named_profiles(self):
        repo = Path(__file__).resolve().parents[1]
        self.plist.write_bytes(plistlib.dumps({"WorkingDirectory":str(repo)}))
        self.config["nodePath"] = shutil.which("node")
        cfg = self.data / "config.yaml"
        cfg.write_text('defaultAgent: "acp-shared"\nslack: { enabled: true, agentId: codex, botTokenRef: "secret-marker" }\n')
        before = cfg.read_bytes()
        self.assertEqual(self.d.required_runtime_features(), {m.ACP_INSTANCE, m.SLACK_DM})
        self.assertNotIn("secret-marker", json.dumps(self.d.runtime_config()))
        self.assertEqual(self.fake.calls, [])
        self.assertEqual(cfg.read_bytes(), before)
        cfg.write_text("backends:\n  acp-legacy: {type: generic-spawn}\ndefaultAgent: acp-legacy\nslack:\n  enabled: false\n")
        self.assertEqual(self.d.required_runtime_features(), set())
        cfg.write_text("slack: [malformed secret-marker")
        with self.assertRaisesRegex(m.DeployError, "cannot verify") as failure:
            self.d.require_runtime_readers(self.source)
        self.assertNotIn("secret-marker", str(failure.exception))

    def test_paused_and_watch_definitions_keep_their_approved_instance_reader(self):
        with contextlib.closing(sqlite3.connect(self.data / "agent-tasks.sqlite")) as db:
            db.execute("CREATE TABLE agent_tasks(data TEXT)")
            for task in [
                {"agentId":"acp-watch", "enabled":False, "watchEnabled":True, "watch":{"source":"git_head"}},
                {"agentId":"acp-paused", "enabled":False},
                {"agentId":"other", "enabled":False, "acpRevision":"exact"},
                {"agentId":"acp-archived", "enabled":False, "lifecycle":"archived"},
            ]:
                with self.subTest(task=task):
                    db.execute("DELETE FROM agent_tasks")
                    db.execute("INSERT INTO agent_tasks VALUES(?)", (json.dumps(task),))
                    db.commit()
                    with self.assertRaisesRegex(m.DeployError, m.ACP_INSTANCE):
                        self.d.require_runtime_readers(self.runtime_release())
                    self.d.require_runtime_readers(self.runtime_release(m.ACP_INSTANCE))
            db.execute("DELETE FROM agent_tasks")
            db.execute("INSERT INTO agent_tasks VALUES(?)", (json.dumps({
                "agentId":"codex", "enabled":False, "watchEnabled":True, "watch":{"source":"git_head"}}),))
            db.commit()
            self.d.require_runtime_readers(self.runtime_release())

    def test_named_accounts_need_capable_bridge_and_runner_even_when_paused(self):
        repo = Path(__file__).resolve().parents[1]
        self.plist.write_bytes(plistlib.dumps({"WorkingDirectory":str(repo)}))
        self.config["nodePath"] = shutil.which("node")
        config = self.data / "config.yaml"
        config.write_text("botAccounts:\n  - { id: desk, provider: weixin, agentId: acp-local, credentialRef: private-reference }\n")
        self.assertEqual(self.d.required_runtime_features(), {m.PAIRED_BOTS,m.ACP_INSTANCE})
        self.assertNotIn("private-reference", json.dumps(self.d.runtime_config()))
        with self.assertRaisesRegex(m.DeployError, m.PAIRED_BOTS):
            self.d.require_runtime_readers(self.runtime_release(m.ACP_INSTANCE,m.SLACK_DM))
        self.runtime_release(m.ACP_INSTANCE,m.PAIRED_BOTS)
        with self.assertRaisesRegex(m.DeployError, "Runner cannot restore"):
            self.d.require_runtime_readers(self.source, self.root/"prior-runner")
        config.write_text("botAccounts: [{id: desk, provider: weixin, agentId: codex}, {id: desk, provider: slack, agentId: codex}]")
        with self.assertRaisesRegex(m.DeployError, "cannot verify"):
            self.d.require_runtime_readers(self.source)

    def test_named_receipts_do_not_block_drain_except_actual_network_writes(self):
        self.add_source_tables()
        self.config["drainTimeoutSec"] = 0
        journal = self.data / "bot-weixin-desk.sqlite"
        with contextlib.closing(sqlite3.connect(journal)) as db:
            db.executescript("""
                CREATE TABLE inbox (state TEXT);
                CREATE TABLE parts (state TEXT);
                CREATE TABLE pairing (id TEXT);
                INSERT INTO inbox VALUES('unknown');
            """)
        self.assertEqual(self.d.required_runtime_features(), {m.PAIRED_BOTS})
        self.runtime_release(m.SLACK_DM)
        with self.assertRaisesRegex(m.DeployError, m.PAIRED_BOTS):
            self.d.drain(self.job)
        self.runtime_release(m.PAIRED_BOTS)
        with contextlib.closing(sqlite3.connect(self.data / "orchestration.sqlite")) as db:
            db.execute("INSERT INTO channel_turn_delivery VALUES('delivering','2099-01-01',NULL,'bot-weixin-desk')")
            db.commit()
        self.d.drain(self.job)
        with contextlib.closing(sqlite3.connect(journal)) as db:
            db.execute("UPDATE inbox SET state='sending'")
            db.commit()
        with self.assertRaisesRegex(m.DeployError, "drain timed out"):
            self.d.drain(self.job)
        (self.data / "bot-wecom-alias.sqlite").symlink_to(journal)
        with self.assertRaisesRegex(m.DeployError, "cannot verify"):
            self.d.require_runtime_readers(self.source)

    def test_named_channel_health_requires_exact_distinct_verified_bindings(self):
        cfg = {"bots":[{"channel":"bot-weixin-desk","enabled":True,"agentId":"codex"},
                       {"channel":"bot-wecom-work","enabled":False,"agentId":"codex"}]}
        summary = {"total":2,"enabled":1,"ready":1,"attention":0}
        live = dict(cfg["bots"][0],connected=True,bindingStored=True,installationVerified=True,
                    paired={"user":"owner","dm":"dm"})
        paused = dict(cfg["bots"][1],connected=False)
        with patch.object(self.d, "runtime_config", return_value=cfg), patch.object(self.fake, "http") as http:
            with self.assertRaisesRegex(m.DeployError, "invalid bot readiness"):
                self.d.check_bot_connections("http://localhost", "fixture", None)
            http.return_value = {"accounts":[paused,live]}
            self.d.check_bot_connections("http://localhost", "fixture", summary)
            for rows in ([live], [live,live], [live,dict(paused,connected=True)], [paused,dict(live,paired=None)],
                         [paused,dict(live,agentId="another")], [paused,dict(live,installationVerified=False)]):
                http.return_value = {"accounts":rows}
                with self.assertRaises(m.DeployError):
                    self.d.check_bot_connections("http://localhost", "fixture", summary)

    def test_slack_outbox_handoff_requires_compatible_reader_but_live_post_must_drain(self):
        self.add_source_tables()
        self.config["drainTimeoutSec"] = 0
        with contextlib.closing(sqlite3.connect(self.data / "orchestration.sqlite")) as db:
            db.execute("INSERT INTO channel_turn_delivery VALUES('delivering','2099-01-01',NULL,'slack')")
            db.commit()
        self.runtime_release()
        with self.assertRaisesRegex(m.DeployError, m.SLACK_DM):
            self.d.drain(self.job)
        self.runtime_release(m.SLACK_DM)
        for state in ("received","submitted","unknown"):
            self.slack_journal(state)
            self.d.drain(self.job)
        self.slack_journal("sending")
        with self.assertRaisesRegex(m.DeployError, "drain timed out"):
            self.d.drain(self.job)

    def test_rollback_checks_before_maintenance_and_again_at_switch_and_recovery(self):
        self.runtime_release()
        previous = self.root / "previous.plist"
        previous.write_bytes(self.plist.read_bytes())
        self.job.update(state="published", previousPlist=str(previous))
        self.d.state["current"] = self.job["id"]
        before = self.plist.read_bytes()
        self.slack_journal("unknown")
        with self.assertRaisesRegex(m.DeployError, m.SLACK_DM):
            self.d.command({"action":"rollback","actorId":"owner","chatId":"chat","messageId":"rollback_unsafe"})
        self.assertEqual(self.job["state"], "published")
        self.assertFalse((self.d.root / "maintenance.json").exists())
        self.slack_journal("complete")
        self.d.require_rollback_readers(self.job)
        self.slack_journal("received")
        self.job.update(state="switching")
        self.d.recover()
        self.assertEqual(self.job["state"], "recovery_failed")
        self.assertTrue((self.d.root / "maintenance.json").exists())
        self.assertEqual(before, self.plist.read_bytes())
        self.assertFalse(any("bootout" in command for command in self.fake.calls))

    def test_automatic_rollback_checks_the_runner_separately(self):
        self.runtime_release(m.SLACK_DM)
        previous = self.root / "previous.plist"
        previous.write_bytes(self.plist.read_bytes())
        runner = self.root / "previous-runner.plist"
        runner.write_bytes(plistlib.dumps({"WorkingDirectory":str(self.root / "old-runner")}))
        self.job.update(state="verifying",previousPlist=str(previous),previousRunnerPlist=str(runner))
        self.slack_journal("unknown")
        self.d.rollback(self.job)
        self.assertEqual(self.job["state"], "recovery_failed")
        self.assertIn("Runner cannot restore", self.job["error"])
        self.assertTrue((self.d.root / "maintenance.json").exists())
        self.assertFalse(any("bootout" in command for command in self.fake.calls))

    def test_paused_slack_pairing_and_its_agent_survive_until_explicit_revocation(self):
        self.slack_journal("complete")
        config = {"slack": False, "slackAgent": "acp-work", "legacy": []}
        with contextlib.closing(sqlite3.connect(self.data / "slack.sqlite")) as db, \
                patch.object(self.d, "runtime_config", return_value=config):
            db.executescript("CREATE TABLE pairing (slot INTEGER PRIMARY KEY); INSERT INTO pairing VALUES(1);")
            self.assertEqual(self.d.required_runtime_features(), {m.SLACK_DM, m.ACP_INSTANCE})
            with self.assertRaisesRegex(m.DeployError, m.ACP_INSTANCE):
                self.d.require_runtime_readers(self.runtime_release(m.SLACK_DM))
            config["slackAgent"] = "codex"
            self.assertEqual(self.d.required_runtime_features(), {m.SLACK_DM})
            with self.assertRaisesRegex(m.DeployError, m.SLACK_DM):
                self.d.require_runtime_readers(self.runtime_release())
            self.assertEqual(db.execute("SELECT count(*) FROM pairing").fetchone()[0], 1)
            db.execute("DELETE FROM pairing")
            db.commit()
            self.assertEqual(self.d.required_runtime_features(), set())

    def test_followup_payload_requires_a_declared_reader_without_changing_data(self):
        database = self.data / "agent-tasks.sqlite"
        with contextlib.closing(sqlite3.connect(database)) as db:
            db.execute("CREATE TABLE agent_tasks (data TEXT)")
            db.execute("INSERT INTO agent_tasks VALUES (?)", (json.dumps({"followup": {"status": "waiting", "deadlineAt": "2026-12-01T00:00:00Z"}}),))
            db.commit()
        original = database.read_bytes()
        (self.source / "package.json").write_text(json.dumps({"scripts": {}}))
        with self.assertRaisesRegex(m.DeployError, "compatible task reader"):
            self.d.require_task_features(self.source)
        (self.source / "package.json").write_text(json.dumps({"codebridgeTaskFeatures": ["bounded-followups"]}))
        self.d.require_task_features(self.source)
        self.assertEqual(database.read_bytes(), original)

    def test_manual_rollback_to_an_old_reader_is_rejected_before_maintenance(self):
        database = self.data / "agent-tasks.sqlite"
        with contextlib.closing(sqlite3.connect(database)) as db:
            db.execute("CREATE TABLE agent_tasks (data TEXT)")
            db.execute("INSERT INTO agent_tasks VALUES (?)", (json.dumps({"followup": {"status": "completed"}}),))
            db.commit()
        previous = self.root / "previous.plist"
        previous.write_bytes(self.plist.read_bytes())
        self.job.update(state="published", previousPlist=str(previous))
        self.d.state["current"] = self.job["id"]
        with self.assertRaisesRegex(m.DeployError, "compatible task reader"):
            self.d.command({"action": "rollback", "actorId": "owner", "chatId": "chat", "messageId": "rollback_example"})
        self.assertEqual(self.job["state"], "published")
        self.assertFalse((self.d.root / "maintenance.json").exists())

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.source = self.root / "source"
        self.source.mkdir()
        self.data = self.root / "data"
        self.data.mkdir()
        self.plist = self.root / "bridge.plist"
        self.plist.write_bytes(plistlib.dumps({"ProgramArguments": ["/usr/bin/node", "old.js", "start"], "WorkingDirectory": str(self.source)}))
        self.config = {"rootDir": str(self.root / "deploy"), "sourceRepo": str(self.source),
                       "dataDir": str(self.data), "bridgePlist": str(self.plist), "nodePath": "/bin/sh", "pnpmPath": "/bin/sh",
                       "token": "secret", "ownerOpenId": "owner", "runnerToken": "othersecret", "stabilitySec": 0,
                       "feishu": {"appId": "app", "appSecret": "secret"}}
        self.fake = Fake()
        self.d = m.Deployer(self.config, self.fake)
        self.job = {"id": "release", "state": "preparing", "requestedAt": 0, "actorId": "owner", "chatId": "chat",
                    "messageId": "om_original", "ref": "HEAD", "publishAfterPrepare": False}
        self.d.state["jobs"]["release"] = self.job
        with contextlib.closing(sqlite3.connect(self.data / "orchestration.sqlite")) as db:
            db.execute("CREATE TABLE runs (status TEXT, id TEXT)")
            db.execute("CREATE TABLE channel_turn_delivery (status TEXT, created_at TEXT, run_id TEXT)")
        archive = io.BytesIO()
        with tarfile.open(fileobj=archive, mode="w") as tar:
            for name, value in {"package.json": json.dumps({"scripts": {"build": "build", "test": "test", "check:codex-network": "node scripts/check-codex-network.mjs"}}), "pnpm-lock.yaml": "lock"}.items():
                info = tarfile.TarInfo(name)
                raw = value.encode()
                info.size = len(raw)
                tar.addfile(info, io.BytesIO(raw))
        self.fake.archive = archive.getvalue()

    def tearDown(self):
        self.d.lock_file.close()
        self.tmp.cleanup()


    def codex_fixture(self):
        self.config["localEnabled"] = True
        self.config["drainTimeoutSec"] = 0
        self.config["runnerPlist"] = str(self.root / "runner.plist")
        self.job.update(state="published", app=str(self.source), commit="a"*40)
        self.d.state["current"] = self.job["id"]
        tool = self.root / "mise"
        tool.write_text("#!/bin/sh\nexit 1\n")
        tool.chmod(0o700)
        self.config["misePath"] = str(tool)
        probe = self.d.root / "probe-codex-upgrade.mjs"
        probe.write_text("throw Error('do not run a real probe')")
        probe.chmod(0o600)
        self.config["codexUpgradeProbeHash"] = m.hashlib.sha256(probe.read_bytes()).hexdigest()
        folder = self.root / "npm-openai-codex"
        old_cli = folder / "1.0.0" / "bin" / "codex"
        old_cli.parent.mkdir(parents=True)
        old_cli.write_text("old")
        old_cli.chmod(0o700)
        latest = folder / "latest"
        latest.symlink_to("1.0.0")
        runner = {"WorkingDirectory":str(self.source),"EnvironmentVariables":{"CODEX_PATH":str(old_cli)}}
        Path(self.config["runnerPlist"]).write_bytes(plistlib.dumps(runner))
        (self.data/"config.yaml").write_text("{}")
        request = {"action":"upgrade-codex","version":"1.1.0","requestId":"c"*32}
        return request, probe, latest, old_cli

    def test_installer_refuses_missing_or_wrong_privately_pinned_probe_before_any_writes(self):
        _, probe, _, _ = self.codex_fixture()
        root=self.data/"deployer"
        root.mkdir(mode=0o700)
        config=root/"config.json"
        value={"codexUpgradeProbeHash":self.config["codexUpgradeProbeHash"],"misePath":self.config["misePath"]}
        config.write_text(json.dumps(value))
        original=config.read_bytes()
        installer=Path(__file__).with_name("install-host-deployer.mjs")
        for mode in ("missing","changed","symlink"):
            target=root/probe.name
            if mode=="changed":
                target.write_text("not the pinned program")
            if mode=="symlink":
                target.unlink()
                target.symlink_to(probe)
            result=subprocess.run([shutil.which("node"), str(installer),"--data-dir",str(self.data)],
                                  env={"PATH":"/usr/bin:/bin","HOME":str(self.root)},text=True,capture_output=True,timeout=15)
            self.assertNotEqual(result.returncode,0)
            self.assertIn("pinned Codex upgrade probe",result.stderr)
            self.assertNotIn(value["codexUpgradeProbeHash"],result.stderr)
            self.assertEqual(config.read_bytes(),original)
            self.assertFalse((root/"host-deployer.py").exists())

    def test_codex_only_local_root_versioned_and_no_control_plane_confusion(self):
        request, probe, _, _ = self.codex_fixture()
        self.assertTrue(self.d.health_status()["codexUpgrade"])
        with self.assertRaises(PermissionError):
            self.d.command(dict(request,actorId="owner",chatId="chat",messageId="native"))
        with self.assertRaises(PermissionError):
            self.d.local_command(request, 501)
        for value in ("latest","1.1","1.0.1-beta","1.2.3 extra","1.2.3\n",None):
            with self.assertRaises(m.DeployError):
                self.d.local_command(dict(request,version=value),0)
        with patch.object(m.threading,"Thread") as thread:
            accepted=self.d.local_command(request,0)
            self.assertEqual(accepted,self.d.local_command(request,0))
            thread.assert_called_once()
            self.assertEqual(thread.call_args.kwargs["target"], self.d.upgrade_codex)
            status=self.d.local_command({"action":"status","releaseId":accepted["releaseId"]},0)
            self.assertEqual((status["kind"],status["targetVersion"],status["currentReleaseId"]),
                             ("codex-cli","1.1.0","release"))
            self.assertNotIn("probeCwd", status)
            with self.assertRaisesRegex(m.DeployError,"active"):
                self.d.local_command(dict(request,requestId="b"*32),0)
            job=self.d.state["jobs"][accepted["releaseId"]]
            job.update(state="recovery_failed")
            with self.assertRaisesRegex(m.DeployError,"Codex"):
                self.d.local_command({"action":"rollback","requestId":"d"*32},0)
            job.update(state="failed")
            probe.write_text("drift")
            self.assertFalse(self.d.health_status()["codexUpgrade"])
            with self.assertRaisesRegex(m.DeployError, "probe"):
                self.d.local_command(dict(request,requestId="e"*32),0)
            thread.assert_called_once()
        self.assertEqual(self.d.state["notifications"], [])

    def test_codex_upgrade_does_not_change_bridge_release_and_rolls_back_only_its_runner(self):
        request, _, latest, old_cli = self.codex_fixture()
        installed = old_cli.parent.parent
        runner_path = Path(self.config["runnerPlist"])
        initial = runner_path.read_bytes()
        states = {"pid":123,"restart":[],"fail":False,"calls":[]}
        def command(args, **kwargs):
            if "--version" in args: return b"codex-cli 1.0.0\n"
            if "ls" in args:
                return json.dumps([{"install_path":str(installed),"installed":True,"active":True}]).encode()
            if "install" in args:
                self.assertTrue(kwargs.get("owned_group"))
                self.assertIn(kwargs["install_log"].name, {"candidate-install.log","mise-install.log"})
                if any(arg.startswith("npm:@openai/codex@") for arg in args):
                    self.assertIn(self.d.lock_file.fileno(),kwargs["pass_fds"])
                    self.assertIn("npm_config_ignore_scripts=true",args)
                    new_cli=latest.parent/"1.1.0"/"bin"/"codex"
                    new_cli.parent.mkdir(parents=True,exist_ok=True)
                    new_cli.write_text("new")
                    new_cli.chmod(0o700)
                    latest.unlink()
                    latest.symlink_to("1.1.0")
                else:
                    self.assertIn("--ignore-scripts",args)
                    (kwargs["cwd"]/"package-lock.json").write_text("{}")
                return b""
            if any("probe-codex-upgrade.mjs" in part for part in args):
                phase="preflight" if "preflight" in args else "postflight"
                version=args[args.index(phase)+5]
                states["calls"].append((phase,version))
                success=not (phase=="postflight" and version=="1.1.0" and states["fail"])
                return json.dumps({"ok":success,"phase":phase,"version":version,"text":"OK","tools":0,
                     "actualRunner":phase=="postflight","nativeSha256":("a" if version=="1.0.0" else "b")*64,
                     "previous":{"version":"1.0.0","nativeSha256":"a"*64},
                     "model":"model","effort":"medium","accountHash":"c"*64,"files":{},"memory":"off"}).encode()
            raise AssertionError("unexpected process invocation")
        def restart(component):
            self.assertIsNone(getattr(self.fake,"log_path",None), "service inspection must not overwrite an installation log")
            states["restart"].append(component)
            states["pid"]+=1
        with patch.object(m.threading,"Thread"), patch.object(self.fake,"command",side_effect=command), \
                patch.object(self.d,"verify"), patch.object(self.d,"restart",side_effect=restart), \
                patch.object(self.d,"pid",side_effect=lambda kind="bridge":123 if kind=="bridge" else states["pid"]), \
                patch.object(self.d,"runtime_config",return_value={}), patch.object(m.Path,"home",return_value=self.root):
            for fail in (True, False):
                states["fail"]=fail
                states["calls"].clear()
                states["restart"].clear()
                result=self.d.local_command(dict(request,requestId=("d" if fail else "f")*32),0)
                job=self.d.state["jobs"][result["releaseId"]]
                self.d.upgrade_codex(job)
                self.assertEqual(job["state"],"rolled_back" if fail else "published",job.get("error"))
                self.assertEqual(states["restart"],["runner","runner"] if fail else ["runner"])
                self.assertEqual(states["calls"][:2],[("preflight","1.1.0"),("postflight","1.1.0")])
                if fail:
                    self.assertEqual(states["calls"][-1],("postflight","1.0.0"))
                    self.assertEqual(runner_path.read_bytes(),initial)
                self.assertEqual(os.readlink(latest),"1.0.0" if fail else "1.1.0")
                self.assertEqual(self.d.state["current"],"release")
                self.assertFalse((self.d.root/"maintenance.json").exists())
                self.assertEqual(self.d.state["notifications"], [])

    def test_crash_recovery_never_uses_application_rollback_for_codex(self):
        request, _, _, _ = self.codex_fixture()
        with patch.object(m.threading,"Thread"):
            result=self.d.local_command(request,0)
        job=self.d.state["jobs"][result["releaseId"]]
        job["state"]="switching"
        with patch.object(self.d,"rollback") as rollback, patch.object(self.d,"rollback_codex") as cli:
            self.d.recover()
            cli.assert_called_once_with(job)
            rollback.assert_not_called()
        job["state"]="preparing"
        marker=self.d.root/"maintenance.json"
        m.atomic(marker,{"releaseId":"unrelated"})
        self.d.recover()
        self.assertEqual(job["state"],"failed")
        self.assertEqual(json.loads(marker.read_text())["releaseId"],"unrelated")

    def test_prepare_build_and_hashes(self):
        self.d.prepare(self.job)
        self.assertEqual(self.job["state"], "prepared")
        self.assertIn("apps/bridge/dist/cli.js", self.job["hashes"])
        self.assertTrue((Path(self.job["app"]).parent / "manifest.json").exists())

    def test_missing_executable(self):
        self.config["pnpmPath"] = "/does/not/exist"
        self.d.prepare(self.job)
        self.assertEqual(self.job["state"], "failed")
        self.assertEqual(self.fake.calls, [])

    def test_network_check_runs_after_tests_with_the_shared_config(self):
        self.d.prepare(self.job)
        commands = [c for c in self.fake.calls if "run" in c]
        self.assertEqual(commands[-2][2], "test")
        self.assertEqual(commands[-1], ["/bin/sh", "run", "check:codex-network", "--config", str(self.d.data / "config.yaml")])

    def test_network_check_failure_never_drains_or_switches(self):
        self.fake.fail = "check:codex-network"
        self.d.prepare(self.job)
        self.assertEqual(self.job["state"], "failed")
        self.assertIn("check:codex-network", self.job["error"])
        self.assertFalse((self.d.root / "maintenance.json").exists())
        self.assertFalse(any("launchctl" in c[0] for c in self.fake.calls))

    def test_network_check_is_repeated_before_publishing_a_prepared_release(self):
        self.d.prepare(self.job)
        self.assertEqual(self.job["state"], "prepared")
        self.fake.fail = "check:codex-network"
        original = self.plist.read_bytes()
        self.d.publish(self.job)
        self.assertEqual(self.job["state"], "failed")
        self.assertEqual(self.plist.read_bytes(), original)
        self.assertFalse((self.d.root / "maintenance.json").exists())
        self.assertFalse(any("launchctl" in c[0] for c in self.fake.calls))

    def test_build_failure_never_switches(self):
        self.fake.fail = "build"
        self.d.prepare(self.job)
        self.assertEqual(self.job["state"], "failed")
        self.assertFalse(any("launchctl" in c[0] for c in self.fake.calls))

    def test_cancel_prepare(self):
        self.job["cancelRequested"] = True
        self.d.prepare(self.job)
        self.assertEqual(self.job["state"], "cancelled")

    def test_bootout_waits_until_service_disappears(self):
        self.d.restart()
        self.assertEqual(sum("print" in c for c in self.fake.calls), 3)
        self.assertEqual(sum("bootstrap" in c for c in self.fake.calls), 1)

    def test_readiness_timeout(self):
        self.config["readinessTimeoutSec"] = 0
        with self.assertRaisesRegex(m.DeployError, "timed out"):
            self.d.verify("wrong", "wrong")

    def test_rollback_failure_keeps_maintenance(self):
        m.atomic(self.d.root / "maintenance.json", {"releaseId": "release"})
        self.job["previousPlist"] = str(self.root / "missing")
        self.d.rollback(self.job)
        self.assertEqual(self.job["state"], "recovery_failed")
        self.assertTrue((self.d.root / "maintenance.json").exists())

    def test_owner_rejection(self):
        with self.assertRaisesRegex(m.DeployError, "owner"):
            self.d.command({"actorId": "attacker", "action": "status"})

    def test_message_idempotency(self):
        self.job["state"] = "prepared"
        req = {"actorId": "owner", "chatId": "chat", "messageId": "om_cancel", "action": "cancel"}
        first = self.d.command(req)
        self.job["state"] = "published"
        self.assertEqual(first, self.d.command(req))

    def test_notification_delivery_deduplicates(self):
        self.d.notify(self.job)
        self.d.notify(self.job)
        self.d.flush_notifications()
        self.d.flush_notifications()
        self.assertEqual(len(self.d.state["notifications"]), 1)
        self.assertEqual(sum("/reply" in url for url, _ in self.fake.notifications), 1)

    def test_keychain_refs_resolve_without_touching_stage_logs(self):
        self.d.c["feishu"]["appSecret"] = "keychain:codebridge.feishu.appSecret"
        self.d.c["runnerToken"] = "keychain:codebridge.runner.token"
        self.d.notify(self.job)
        self.d.flush_notifications()
        token_request = next(data for url, data in self.fake.notifications if "tenant_access_token" in url)
        self.assertEqual(token_request["app_secret"], "kc-feishu")
        with patch.object(self.fake, "http", wraps=self.fake.http) as http:
            self.d.health()
        self.assertEqual(http.call_args[0][1], "kc-runner")
        self.assertNotIn("security", json.dumps([c for c in self.fake.calls if c[0] != "read_secret"]))

    def test_real_read_secret_handles_helper_failures(self):
        ok = m.subprocess.CompletedProcess([], 0, stdout=b"tok-1\n")
        with patch.object(m.subprocess, "run", return_value=ok) as run:
            self.assertEqual(m.Adapter().read_secret("svc"), "tok-1")
        self.assertEqual(run.call_args[0][0][:2], ["/usr/bin/security", "find-generic-password"])
        self.assertEqual(run.call_args.kwargs["stderr"], m.subprocess.DEVNULL)
        for outcome in (m.subprocess.CompletedProcess([], 44, stdout=b""), m.subprocess.TimeoutExpired("security", 10), OSError("no binary")):
            kwargs = {"side_effect": outcome} if isinstance(outcome, BaseException) else {"return_value": outcome}
            with patch.object(m.subprocess, "run", **kwargs), self.assertRaises(m.DeployError):
                m.Adapter().read_secret("svc")

    def test_recovery_rolls_back_without_reapplying(self):
        self.job["state"] = "switching"
        self.job["previousPlist"] = str(self.plist)
        with patch.object(self.d, "rollback") as rollback:
            self.d.recover()
        rollback.assert_called_once_with(self.job)
        self.assertEqual(self.fake.calls, [])

    def test_stale_deliveries_do_not_block(self):
        self.job["requestedAt"] = 1700000000
        with contextlib.closing(sqlite3.connect(self.data / "orchestration.sqlite")) as db:
            db.execute("INSERT INTO channel_turn_delivery (status, created_at) VALUES (?, ?)", ("pending", "2000-01-01T00:00:00Z"))
            db.commit()
        self.d.drain(self.job)
        self.assertTrue((self.d.root / "maintenance.json").exists())

    def test_exclusive_daemon_lock(self):
        with self.assertRaisesRegex(m.DeployError, "already running"):
            m.Deployer(self.config, self.fake)

    def test_unhealthy_controller_preflight_never_enters_maintenance(self):
        self.d.prepare(self.job)
        with patch.object(self.d, "verify", side_effect=m.DeployError("keychain unavailable")), patch.object(self.d, "drain") as drain:
            self.d.publish(self.job)
        drain.assert_not_called()
        self.assertEqual(self.job["state"], "failed")
        self.assertIn("keychain unavailable", self.job["error"])
        self.assertFalse((self.d.root / "maintenance.json").exists())

    def test_readiness_timeout_preserves_last_failure(self):
        self.config["readinessTimeoutSec"] = 1
        with patch.object(m.time, "monotonic", side_effect=[0, 0, 2]), patch.object(self.d, "health", side_effect=m.DeployError("Runner not ready")):
            with self.assertRaisesRegex(m.DeployError, "release readiness timed out.*Runner not ready"):
                self.d.verify()

    def test_http_error_identifies_endpoint_without_token_or_query(self):
        url = "http://127.0.0.1:19790/deploy/readiness?secret=hidden-query"
        failure = urllib.error.HTTPError(url, 401, "unauthorized", {}, io.BytesIO(b"hidden"))
        with patch.object(urllib.request, "urlopen", side_effect=failure):
            with self.assertRaises(m.DeployError) as caught:
                m.Adapter().http(url, "hidden-token")
        self.assertTrue(failure.closed)
        self.assertIn("127.0.0.1:19790/deploy/readiness", str(caught.exception))
        self.assertIn("401", str(caught.exception))
        self.assertNotIn("hidden", str(caught.exception))

    def test_publish_failure_restores_original_plist(self):
        self.d.prepare(self.job)
        original = self.plist.read_bytes()
        with patch.object(self.d, "verify", side_effect=[None, m.DeployError("timeout"), None]):
            self.d.publish(self.job)
        self.assertEqual(self.job["state"], "rolled_back")
        self.assertEqual(self.plist.read_bytes(), original)
        self.assertFalse((self.d.root / "maintenance.json").exists())

    def test_missing_database_does_not_switch(self):
        self.d.prepare(self.job)
        (self.data / "orchestration.sqlite").unlink()
        original = self.plist.read_bytes()
        self.d.publish(self.job)
        self.assertEqual(self.job["state"], "failed")
        self.assertEqual(self.plist.read_bytes(), original)
        self.assertFalse(any("bootout" in c or "bootstrap" in c for c in self.fake.calls))

    def test_drain_timeout_does_not_switch(self):
        self.d.prepare(self.job)
        with contextlib.closing(sqlite3.connect(self.data / "orchestration.sqlite")) as db:
            db.execute("INSERT INTO runs (status) VALUES (?)", ("running",))
            db.commit()
        self.config["drainTimeoutSec"] = 0
        self.d.publish(self.job)
        self.assertEqual(self.job["state"], "failed")
        self.assertFalse(any("bootout" in c or "bootstrap" in c for c in self.fake.calls))

    def test_health_exposes_busy(self):
        self.assertTrue(self.d.health_status()["active"])
        self.job["state"] = "prepared"
        self.assertFalse(self.d.health_status()["active"])

    def test_failed_recovery_blocks_mutation(self):
        self.job["state"] = "recovery_failed"
        with self.assertRaisesRegex(m.DeployError, "recovery failed"):
            self.d.command({"actorId": "owner", "chatId": "chat", "messageId": "om_new", "action": "prepare"})

    def test_http_auth_and_command_contract(self):
        server = m.create_server(self.d, port=0)
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        base = "http://127.0.0.1:" + str(server.server_address[1])
        try:
            with self.assertRaises(urllib.error.HTTPError) as error:
                urllib.request.urlopen(base + "/health")
            self.assertEqual(error.exception.code, 403)
            error.exception.close()
            request = urllib.request.Request(base + "/health", headers={"Authorization": "Bearer secret"})
            with urllib.request.urlopen(request) as response:
                result = json.load(response)
            self.assertTrue(result["ok"])
            self.assertTrue(result["active"])
            request = urllib.request.Request(base + "/command", data=json.dumps({"action": "status", "actorId": "owner", "chatId": "chat", "messageId": "om_http"}).encode(), headers={"Authorization": "Bearer secret"})
            with urllib.request.urlopen(request) as response:
                result = json.load(response)
            self.assertEqual(result["releaseId"], "release")
        finally:
            server.shutdown()
            server.server_close()
            worker.join()

    def test_controller_auth_accepts_keychain_and_env_references(self):
        server = m.create_server(self.d, port=0)
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        base = "http://127.0.0.1:" + str(server.server_address[1])
        try:
            for reference in ["keychain:fixture.controller", "env:CB_TEST_CONTROLLER"]:
                self.d.c["token"] = reference
                with patch.object(self.fake, "read_secret", return_value="fixture-controller"), patch.dict(os.environ, {"CB_TEST_CONTROLLER": "fixture-controller"}):
                    request = urllib.request.Request(base + "/health", headers={"Authorization": "Bearer fixture-controller"})
                    with urllib.request.urlopen(request) as response:
                        self.assertTrue(json.load(response)["ok"])
            self.d.c["token"] = "keychain:fixture.missing"
            with patch.object(self.fake, "read_secret", side_effect=m.DeployError("missing")):
                with self.assertRaises(urllib.error.HTTPError) as error:
                    urllib.request.urlopen(urllib.request.Request(base + "/health", headers={"Authorization": "Bearer fixture-controller"}))
                self.assertEqual(error.exception.code, 403)
                error.exception.close()
        finally:
            server.shutdown()
            server.server_close()
            worker.join()

    def test_shared_runtime_switch_restores_both_plists(self):
        self.d.prepare(self.job)
        runner_path = self.root / "runner.plist"
        old_runner = self.source / "packages/runner-host/dist/cli.js"
        old_runner.parent.mkdir(parents=True)
        old_runner.write_text("original runner")
        (self.source / "package.json").write_text("{}")
        runner_path.write_bytes(plistlib.dumps({"ProgramArguments": ["/bin/sh", str(old_runner), "--port", "19789"]}))
        self.config["runnerPlist"] = str(runner_path)
        output = Path(self.job["app"]) / "packages/runner-host/dist/cli.js"
        output.parent.mkdir(parents=True)
        output.write_text("runner")
        self.job["hashes"] = self.d.hashes(Path(self.job["app"]))
        bridge_before, runner_before = self.plist.read_bytes(), runner_path.read_bytes()
        original_git = self.d.git
        def git(*args):
            if args[:2] == ("diff", "--name-only"):
                return b"packages/runner-host/src/main.ts"
            return original_git(*args)
        with patch.object(self.d, "git", side_effect=git), patch.object(self.d, "verify", side_effect=[None, m.DeployError("timeout"), None]):
            self.d.publish(self.job)
        self.assertEqual(self.job["state"], "rolled_back")
        self.assertEqual(self.plist.read_bytes(), bridge_before)
        self.assertEqual(runner_path.read_bytes(), runner_before)
        self.assertEqual(sum("bootstrap" in c for c in self.fake.calls), 4)

    def test_old_active_run_delivery_still_blocks_after_run_finishes(self):
        self.job["requestedAt"] = 1700000000
        with contextlib.closing(sqlite3.connect(self.data / "orchestration.sqlite")) as db:
            db.execute("INSERT INTO runs VALUES (?, ?)", ("running", "old-active"))
            db.execute("INSERT INTO channel_turn_delivery VALUES (?, ?, ?)", ("pending", "2000-01-01T00:00:00Z", "old-active"))
            db.commit()
        def finish_run(seconds):
            with contextlib.closing(sqlite3.connect(self.data / "orchestration.sqlite")) as db:
                db.execute("UPDATE runs SET status = ?", ("completed",))
                db.commit()
        self.config["drainTimeoutSec"] = 0
        with patch.object(self.fake, "sleep", side_effect=finish_run):
            with self.assertRaisesRegex(m.DeployError, "drain timed out"):
                self.d.drain(self.job)

    def test_recover_published_marker_checks_health_before_clear(self):
        self.job.update(state="published", commit="abc123")
        m.atomic(self.d.root / "maintenance.json", {"releaseId": "release"})
        with patch.object(self.d, "verify") as verify:
            self.d.recover()
        verify.assert_called_once_with("release", "abc123")
        self.assertFalse((self.d.root / "maintenance.json").exists())

    def test_recover_terminal_marker_preserved_if_unhealthy(self):
        self.job.update(state="rolled_back", previousReleaseId="old", previousCommit="oldcommit")
        m.atomic(self.d.root / "maintenance.json", {"releaseId": "release"})
        with patch.object(self.d, "verify", side_effect=m.DeployError("unhealthy")):
            self.d.recover()
        self.assertTrue((self.d.root / "maintenance.json").exists())

    def test_recent_queued_intake_without_run_does_not_block(self):
        self.job["requestedAt"] = 1700000000
        with contextlib.closing(sqlite3.connect(self.data / "orchestration.sqlite")) as db:
            db.execute("INSERT INTO channel_turn_delivery VALUES (?, ?, ?)", ("pending", "2023-11-15T00:00:00Z", None))
            db.execute("INSERT INTO runs VALUES (?, ?)", ("queued", "queued-run"))
            db.execute("INSERT INTO channel_turn_delivery VALUES (?, ?, ?)", ("pending", "2023-11-15T00:00:00Z", "queued-run"))
            db.commit()
        self.config["drainTimeoutSec"] = 0
        self.d.drain(self.job)

    def test_automatic_prepare_never_exposes_prepared_state(self):
        self.job["publishAfterPrepare"] = True
        observed = []
        original_change = self.d.change
        def change(job, state):
            observed.append(state)
            original_change(job, state)
            if state == "draining":
                with self.assertRaisesRegex(m.DeployError, "another release"):
                    self.d.command({"action": "publish", "actorId": "owner", "chatId": "chat", "messageId": "om_race"})
        with patch.object(self.d, "change", side_effect=change), patch.object(self.d, "publish") as publish:
            self.d.prepare(self.job)
        self.assertNotIn("prepared", observed)
        self.assertEqual(observed, ["draining"])
        publish.assert_called_once_with(self.job)

    def test_manual_rollback_does_not_hold_command_mutex(self):
        self.job["manualRollback"] = True
        observed = []
        def rollback(job):
            def inspect_health():
                observed.append(self.d.health_status()["active"])
            worker = threading.Thread(target=inspect_health, daemon=True)
            worker.start()
            worker.join(timeout=1)
            self.assertFalse(worker.is_alive(), "rollback held command mutex")
        with patch.object(self.d, "drain"), patch.object(self.d, "rollback", side_effect=rollback):
            self.d.publish(self.job)
        self.assertEqual(observed, [True])

    def test_failed_and_cancelled_marker_recovery_checks_current(self):
        for state in ("failed", "cancelled"):
            self.job["state"] = state
            m.atomic(self.d.root / "maintenance.json", {"releaseId": "release"})
            with patch.object(self.d, "verify") as verify:
                self.d.recover()
            verify.assert_called_once_with(None, None)
            self.assertFalse((self.d.root / "maintenance.json").exists())

    def test_terminal_notification_recovery_is_idempotent_without_marker(self):
        self.job["state"] = "published"
        self.d.recover()
        self.d.recover()
        self.assertEqual(len(self.d.state["notifications"]), 1)

    def test_health_responds_while_notification_network_blocks(self):
        server = m.create_server(self.d, port=0)
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        entered, unblock, stop = threading.Event(), threading.Event(), threading.Event()
        self.d.notify(self.job)
        original_http = self.fake.http
        def blocked_http(*args, **kwargs):
            entered.set()
            unblock.wait(timeout=3)
            return original_http(*args, **kwargs)
        notifier = threading.Thread(target=m.notification_loop, args=(self.d, stop), daemon=True)
        try:
            with patch.object(self.fake, "http", side_effect=blocked_http):
                notifier.start()
                self.assertTrue(entered.wait(timeout=1))
                url = "http://127.0.0.1:" + str(server.server_address[1]) + "/health"
                request = urllib.request.Request(url, headers={"Authorization": "Bearer secret"})
                with urllib.request.urlopen(request, timeout=1) as response:
                    self.assertTrue(json.load(response)["ok"])
                unblock.set()
                stop.set()
                notifier.join(timeout=2)
        finally:
            unblock.set()
            stop.set()
            server.shutdown()
            server.server_close()
            worker.join()

    def check_channels(self, *channels):
        self.config["localEnabled"] = True
        original = self.fake.http

        def http(url, token, data=None):
            if url.endswith("/v1/management/connections"):
                return {"channels": list(channels)}
            return original(url, token, data)

        with patch.object(self.fake, "http", side_effect=http):
            self.d.health("release", "abc123")

    def test_channel_readiness_tracks_the_running_version_even_on_rollback(self):
        feishu = {"channel": "feishu", "configured": True, "connected": True}
        telegram = {"channel": "telegram", "configured": False, "connected": False}
        slack = {"channel": "slack", "configured": False, "enabled": False, "connected": False,
                 "bindingStored": False, "installationVerified": False}
        self.runtime_release()
        self.check_channels(feishu, telegram)
        with self.assertRaises(m.DeployError):
            self.check_channels(feishu, telegram, slack)
        self.runtime_release(m.SLACK_DM)
        self.check_channels(feishu, telegram, slack)
        self.check_channels(dict(slack, configured=True), telegram, feishu)
        self.check_channels(feishu, telegram, dict(slack, configured=True, enabled=True,
                                                   connected=True, installationVerified=True))
        self.check_channels(feishu, telegram, dict(slack, configured=True, enabled=True, connected=True))
        self.check_channels(feishu, telegram, dict(slack, configured=True, enabled=True,
                                                   connected=True, installationVerified=True,
                                                   bindingStored=True, paired={"user": "fixture", "dm": "example"}))
        self.runtime_release()
        self.check_channels(feishu, telegram)

    def test_mutable_bootstrap_separates_live_health_from_a_changed_disk_baseline(self):
        self.config["localEnabled"] = True
        self.runtime_release(m.SLACK_DM)
        entry = self.source / "apps/bridge/dist/cli.js"
        entry.parent.mkdir(parents=True)
        entry.write_text("fixture")
        old = {"ProgramArguments": ["/usr/bin/node", str(entry), "start"]}
        self.plist.write_bytes(plistlib.dumps(old))
        live = [{"channel": name, "configured": False, "connected": False} for name in ("feishu", "telegram")]
        def http(url, token, data=None):
            if url.endswith("/deploy/readiness"):
                return {"ok": True, "releaseId": "bootstrap", "commit": "bootstrap"}
            return {"channels": live} if url.endswith("/connections") else {"ok": True}
        with patch.object(self.fake, "http", side_effect=http), patch.object(self.d, "drain") as drain:
            # The process still speaks the old contract even though HEAD was updated.
            self.d.health()
            self.d.publish(self.job)
            drain.assert_not_called()
            self.assertEqual(self.job["state"], "failed")
            self.assertIn("initial checkout", self.job["error"])
            self.assertFalse((self.d.root / "maintenance.json").exists())
            self.assertFalse(any("bootout" in command for command in self.fake.calls))
            # The current launch contract is checked again before replacing plists.
            live.append({"channel":"slack", "configured":False, "enabled":False, "connected":False})
            observed = self.d.verify()
            self.assertIs(observed, True)
            self.runtime_release()
            with self.assertRaisesRegex(m.DeployError, "initial checkout"):
                self.d.compatible(dict(self.job, initialSlack=observed, commit="candidate"), old)

    def test_mutable_bootstrap_checks_the_live_paired_accounts_reader_independently(self):
        self.config["localEnabled"] = True
        self.runtime_release(m.SLACK_DM, m.PAIRED_BOTS)
        entry = self.source / "apps/bridge/dist/cli.js"
        entry.parent.mkdir(parents=True)
        entry.write_text("fixture")
        old = {"ProgramArguments": ["/usr/bin/node", str(entry), "start"]}
        self.plist.write_bytes(plistlib.dumps(old))
        response = {"channels":[{"channel":x,"configured":False,"enabled":False,"connected":False}
                                for x in ("feishu","telegram","slack")]}

        def http(url, token, data=None):
            if url.endswith("/deploy/readiness"):
                return {"ok":True,"releaseId":"bootstrap","commit":"bootstrap"}
            return response if url.endswith("/connections") else {"ok":True}

        with patch.object(self.fake, "http", side_effect=http), patch.object(self.d, "drain") as drain:
            self.d.publish(self.job)
            drain.assert_not_called()
            self.assertEqual(self.job["state"], "failed")
            self.assertIs(self.job["initialSlack"], True)
            self.assertIs(self.job["initialBots"], False)
            self.assertIn("initial checkout", self.job["error"])
            response["bots"] = {"total":0,"enabled":0,"ready":0,"attention":0}
            observed = {}
            self.assertIs(self.d.verify(bootstrap=observed), True)
            self.assertEqual(observed, {"initialBots":True})
            self.d.check_initial_channels(dict(observed, initialSlack=True), old)
            self.runtime_release(m.SLACK_DM)
            with self.assertRaisesRegex(m.DeployError, "initial checkout"):
                self.d.check_initial_channels(dict(observed, initialSlack=True), old)

    def test_health_accepts_the_compiled_bridge_directory_with_slack_off(self):
        # The producer and consumer used to pass separate tests with incompatible
        # channel counts. Exercise the actual registry and release feature list.
        repo = Path(__file__).resolve().parents[1]
        self.plist.write_bytes(plistlib.dumps({"WorkingDirectory": str(repo)}))
        script = """
          import {defaultConfig} from '@codebridge/core';
          import {Hono} from 'hono';
          import {ChannelConnections} from './dist/channel-connections.js';
          import {ConnectionDirectory, SlackControl} from './dist/connection-directory.js';
          import {SlackService} from './dist/slack.js';
          const dataDir = process.argv[1], config = defaultConfig();
          const store = {get: () => config, secretSources: () => ({})};
          const channels = new ConnectionDirectory(new ChannelConnections({store}));
          const service = new SlackService({dataDir, config: () => undefined, ingress: {},
            isMaintenance: () => false, fetch: () => { throw Error('unexpected network access'); }});
          channels.register('slack', new SlackControl({dataDir, store, service, agents: () => []}));
          const app = new Hono();
          channels.mount(app, () => 'fixture', () => ({}));
          const response = await app.request('/v1/management/connections');
          if (!response.ok) throw Error('cannot read channel registry');
          process.stdout.write(await response.text());
          await service.close();
        """
        result = subprocess.run([shutil.which("node"), "--input-type=module", "-e", script, str(self.data)],
                                cwd=repo / "apps/bridge", capture_output=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        self.check_channels(*json.loads(result.stdout)["channels"])
        self.assertFalse((self.data / "slack.sqlite").exists())

    def test_first_install_uses_the_launchd_entrypoint_when_no_working_directory_is_set(self):
        # scripts/start.sh writes absolute CLI arguments for both components.
        repo = Path(__file__).resolve().parents[1]
        self.config["nodePath"] = node = shutil.which("node")
        bridge = {"ProgramArguments": [node, str(repo / "apps/bridge/dist/cli.js"), "start"]}
        runner = {"ProgramArguments": [node, str(repo / "packages/runner-host/dist/cli.js")]}
        self.plist.write_bytes(plistlib.dumps(bridge))
        runner_path = self.root / "runner.plist"
        runner_path.write_bytes(plistlib.dumps(runner))
        self.config["runnerPlist"] = str(runner_path)
        (self.data / "config.yaml").write_text("slack: { enabled: true, agentId: codex }\n")
        self.check_channels(
            {"channel": "feishu", "configured": False, "connected": False},
            {"channel": "telegram", "configured": False, "connected": False},
            {"channel": "slack", "configured": True, "connected": True, "enabled": True,
             "bindingStored": False, "installationVerified": True},
        )
        self.assertEqual(self.d.required_runtime_features(), {m.SLACK_DM})
        self.job.update(app=str(repo), commit="abc123", previousPlist=str(self.plist))
        self.d.compatible(self.job, bridge)
        self.assertTrue(self.job["restartRunner"])
        self.d.require_rollback_readers(self.job)
        self.assertEqual(plistlib.loads(self.plist.read_bytes()), bridge)
        with patch.object(self.fake, "command", return_value=b" M local.ts\n"):
            with self.assertRaisesRegex(m.DeployError, "initial checkout has uncommitted files"):
                self.d.compatible(self.job, bridge)

    def test_unidentified_program_is_not_treated_as_the_release_source(self):
        real = Path(__file__).resolve().parents[1] / "apps/bridge/dist/cli.js"
        self.runtime_release()
        substituted = self.source / "apps/bridge/dist/cli.js"
        substituted.parent.mkdir(parents=True)
        substituted.symlink_to(real)
        for args in ([], ["node", "apps/bridge/dist/cli.js", "start"],
                     ["node", str(self.source / "other/cli.js"), "start"],
                     ["node", str(self.root / "missing/apps/bridge/dist/cli.js"), "start"],
                     ["node", str(substituted), "start"], ["node", str(real), "init"],
                     ["node", str(Path(__file__).resolve().parents[1] / "packages/runner-host/dist/cli.js")]):
            with self.subTest(args=args):
                bridge = {"ProgramArguments": args}
                self.plist.write_bytes(plistlib.dumps(bridge))
                with self.assertRaisesRegex(m.DeployError, "cannot identify"):
                    self.check_channels()
                with self.assertRaisesRegex(m.DeployError, "baseline unknown"):
                    self.d.compatible(self.job, bridge)

    def test_initial_rollback_rechecks_both_original_programs_before_any_switch(self):
        (self.source / "package.json").write_text("{}")
        bridge = self.source / "apps/bridge/dist/cli.js"
        runner = self.source / "packages/runner-host/dist/cli.js"
        for file in (bridge, runner):
            file.parent.mkdir(parents=True)
            file.write_text("original")
        old = {"ProgramArguments": ["/usr/bin/node", str(bridge), "start"]}
        previous = self.root / "previous.plist"
        previous.write_bytes(plistlib.dumps(old))
        previous_runner = self.root / "previous-runner.plist"
        previous_runner.write_bytes(plistlib.dumps({"ProgramArguments": ["/Applications/Runner Helper", str(runner)]}))
        self.config["runnerPlist"] = str(previous_runner)
        self.job.update(commit="candidate", app=str(self.source), previousPlist=str(previous),
                        previousRunnerPlist=str(previous_runner))
        self.d.compatible(self.job, old)
        self.d.require_rollback_readers(self.job)
        self.job["state"] = "published"
        self.d.state["current"] = self.job["id"]
        saved = self.plist.read_bytes()
        for file in (bridge, runner):
            for reason in ("missing", "replaced"):
                with self.subTest(program=file.name, reason=reason):
                    if reason == "missing":
                        file.unlink()
                    else:
                        file.write_text("different")
                    with patch.object(threading.Thread, "start"), self.assertRaisesRegex(m.DeployError, "rollback"):
                        self.d.command({"action":"rollback", "actorId":"owner", "chatId":"chat", "messageId":"restore"})
                    file.write_text("original")
                    self.assertEqual(self.plist.read_bytes(), saved)
                    self.assertFalse((self.d.root / "maintenance.json").exists())
        original = self.fake.command
        def moved(args, **kwargs):
            return b"othercommit" if "rev-parse" in args else original(args, **kwargs)
        with patch.object(self.fake, "command", side_effect=moved):
            self.d.rollback(self.job)
        self.assertEqual(self.job["state"], "recovery_failed")
        self.assertEqual(self.plist.read_bytes(), saved)
        self.assertTrue((self.d.root / "maintenance.json").exists())
        self.assertFalse(any("bootout" in args for args in self.fake.calls))

    def test_channel_readiness_rejects_missing_duplicate_and_unhealthy_connections(self):
        self.runtime_release(m.SLACK_DM)
        feishu = {"channel": "feishu", "configured": True, "connected": True}
        telegram = {"channel": "telegram", "configured": True, "connected": True}
        slack = {"channel": "slack", "configured": True, "enabled": True, "connected": True,
                 "bindingStored": False, "installationVerified": True}
        invalid = [
            [feishu, telegram], [feishu, slack], [feishu, slack, slack],
            [feishu, telegram, slack, slack], [feishu, telegram, slack, {"channel": "unknown"}],
            [feishu, telegram, None], [feishu, telegram, dict(slack, channel=[])],
            [dict(feishu, connected=False), telegram, slack],
            [feishu, dict(telegram, connected=False), slack],
        ]
        for patch in ({"enabled": 0}, {"configured": False}, {"connected": False},
                      {"connected": 1}, {"enabled": False}, {"bindingStored": True},
                      {"paired": {}}, {"bindingStored": True, "paired": {}},
                      {"bindingStored": True, "paired": {"user": "fixture", "dm": "example"}, "installationVerified": False}):
            invalid.append([feishu, telegram, dict(slack, **patch)])
        for i, sample in enumerate(invalid):
            with self.subTest(index=i), self.assertRaises(m.DeployError):
                self.check_channels(*sample)

    def test_runner_health_false_is_not_ready(self):
        original = self.fake.http
        def http(url, token, data=None):
            return {"ok": False} if url.endswith("/health") else original(url, token, data)
        with patch.object(self.fake, "http", side_effect=http):
            with self.assertRaisesRegex(m.DeployError, "Runner not ready"):
                self.d.health()

    def test_pid_requires_running_launchd_state(self):
        with patch.object(self.fake, "command", return_value=b"state = stopping\npid = 123"):
            self.assertIsNone(self.d.pid())

    def test_latest_failed_prepare_blocks_older_prepared_fallback(self):
        self.job["state"] = "prepared"
        newer = dict(self.job, id="newer", state="failed", requestedAt=1)
        self.d.state["jobs"]["newer"] = newer
        request = {"action": "publish", "actorId": "owner", "chatId": "chat", "messageId": "om_latest"}
        with patch.object(threading.Thread, "start") as start:
            with self.assertRaisesRegex(m.DeployError, "最新发布 newer"):
                self.d.command(request)
        start.assert_not_called()
        self.assertEqual(self.job["state"], "prepared")
        with patch.object(threading.Thread, "start") as start:
            result = self.d.command(dict(request, releaseId="release"))
        self.assertEqual(result["releaseId"], "release")
        start.assert_called_once()

    def test_controller_changes_require_separate_install(self):
        self.job["commit"] = "newcommit"
        for name in ("scripts/host-deployer.py", "scripts/install-host-deployer.mjs"):
            with patch.object(self.d, "git", return_value=name.encode()):
                with self.assertRaisesRegex(m.DeployError, "请先单独安装控制器"):
                    self.d.compatible(self.job, {"EnvironmentVariables": {"CODEBRIDGE_RELEASE_COMMIT": "oldcommit"}})

    def test_source_baseline_mapping_only_applies_to_its_deployed_commit(self):
        deployed, source = "d" * 40, "e" * 40
        self.config["sourceBaseline"] = {"deployedCommit": deployed, "sourceCommit": source}
        job = {"commit": "newcommit"}
        self.d.compatible(job, {"EnvironmentVariables": {"CODEBRIDGE_RELEASE_COMMIT": deployed}})
        diffs = [args for args in self.fake.calls if "diff" in args]
        self.assertEqual(diffs[0][-2:], [source, "newcommit"])
        self.assertEqual(job["sourceBaseline"], self.config["sourceBaseline"])
        self.fake.calls.clear()
        job = {"commit": "newcommit"}
        self.d.compatible(job, {"EnvironmentVariables": {"CODEBRIDGE_RELEASE_COMMIT": "f" * 40}})
        diffs = [args for args in self.fake.calls if "diff" in args]
        self.assertEqual(diffs[0][-2:], ["f" * 40, "newcommit"])
        self.assertNotIn("sourceBaseline", job)

    def test_invalid_source_baseline_mapping_fails_before_diff(self):
        for mapping in ({}, "invalid", {"deployedCommit": "d" * 40, "sourceCommit": "origin/main"},
                        {"deployedCommit": "g" * 40, "sourceCommit": "e" * 40}):
            with self.subTest(mapping=mapping):
                self.config["sourceBaseline"] = mapping
                self.fake.calls.clear()
                with self.assertRaisesRegex(m.DeployError, "invalid source baseline"):
                    self.d.compatible({"commit": "newcommit"}, {"EnvironmentVariables": {"CODEBRIDGE_RELEASE_COMMIT": "d" * 40}})
                self.assertEqual(self.fake.calls, [])

    def test_source_baseline_mapping_does_not_bypass_schema_review(self):
        self.config["sourceBaseline"] = {"deployedCommit": "d" * 40, "sourceCommit": "e" * 40}
        original = self.d.git

        def git(*args):
            if "--name-only" in args:
                return b"apps/bridge/src/store.ts" if "--diff-filter=D" not in args else b""
            if "--unified=0" in args:
                return b"+++ b/apps/bridge/src/store.ts\n+ALTER TABLE runs ADD COLUMN unsafe TEXT\n"
            return original(*args)

        with patch.object(self.d, "git", side_effect=git):
            with self.assertRaisesRegex(m.DeployError, "separately reviewed migration"):
                self.d.compatible({"commit": "newcommit"}, {"EnvironmentVariables": {"CODEBRIDGE_RELEASE_COMMIT": "d" * 40}})


    def reviewed_change(self, sources, review, ddl, *, history=None):
        runner = self.root / "runner.plist"
        runner.write_bytes(plistlib.dumps({"WorkingDirectory":str(self.source),
                                         "ProgramArguments":["/usr/bin/node","runner.js"]}))
        self.config["runnerPlist"] = str(runner)
        commit, baseline = "b"*40, "a"*40
        review_dir = self.d.root/"reviews"
        review_dir.mkdir(mode=0o700,exist_ok=True)
        file = review_dir / (commit+".json")
        hashes = {name:m.hashlib.sha256(text.encode()).hexdigest() for name,text in sources.items()}
        receipt = dict(baseline=baseline,commit=commit,sourceHashes=hashes,reviewer="maintainer",
                       reviewedAt="2026-11-01T00:00:00Z",**review)
        m.atomic(file,receipt)
        if history:
            self.d.state["jobs"]["prior"] = {"state":"published","commit":commit,
                "previousCommit":baseline,"hashes":dict(hashes),history:str(file)}

        def git(*args):
            if args[:2]==("diff","--name-only"):
                if "--diff-filter=D" in args: return b""
                if "--diff-filter=A" in args:
                    return "\n".join(sorted({name for name,_ in ddl})).encode()
                return "\n".join(sources).encode()
            if args[:2]==("diff","--unified=0"):
                return "".join("+++ b/"+name+"\n"+change+"\n" for name,change in ddl).encode()
            if args[0]=="show": return sources[args[1].split(":",1)[1]].encode()
            if args[0]=="rev-parse" and args[1]==commit+"^": return baseline.encode()
            raise AssertionError(args[0])
        def check():
            job=dict(self.job,commit=commit)
            with patch.object(self.d,"git",side_effect=git):
                self.d.compatible(job, {"EnvironmentVariables":{"CODEBRIDGE_RELEASE_COMMIT":baseline}})
            return job
        return check,file,receipt

    def test_reviewed_multi_database_mapping_and_sqlite_sidecars(self):
        sources={"apps/bridge/src/first.ts":'privateDatabase(root,"one.sqlite")',
                 "apps/bridge/src/second.ts":'privateDatabase(this.options.dataDir,"two.sqlite")',
                 "apps/bridge/src/cli.ts":"caller"}
        ddl=[(module,"+ CREATE TABLE IF NOT EXISTS sample(id)") for module in list(sources)[:2]]
        check,file,receipt=self.reviewed_change(sources,{"scope":"new-database-only","databases":["two.sqlite","one.sqlite"]},ddl)
        self.assertEqual(check()["reviewedDatabaseInitialization"]["databases"],["two.sqlite","one.sqlite"])
        for patch_data in ({"databases":["one.sqlite","wrong.sqlite"]},{"databases":["one.sqlite","one.sqlite"]},
                           {"database":"one.sqlite"},{"databases":["../one.sqlite","two.sqlite"]}):
            m.atomic(file,{**receipt,**patch_data})
            with self.assertRaises(m.DeployError): check()
        m.atomic(file,receipt)
        sidecar=self.data/"two.sqlite-shm"
        sidecar.symlink_to(self.root/"missing")
        with self.assertRaises(m.DeployError): check()
        self.assertTrue(sidecar.is_symlink())

    def test_fresh_paired_journals_cover_all_dynamic_targets_and_cannot_use_a_single_dummy_name(self):
        files=["apps/bridge/src/"+name+".ts" for name in
               ("slack-journal","slack","bot-accounts","paired-session","cli","catalog")]
        files+=["packages/core/src/bot-accounts.ts","packages/core/src/config-schema.ts"]
        repo=Path(__file__).resolve().parents[1]
        sources={file:(repo/file).read_text() for file in files}
        journal=files[0]
        ddl=[(journal,"+"+line) for line in sources[journal].splitlines() if "CREATE TABLE" in line]
        check,file,receipt=self.reviewed_change(sources,{"scope":"new-paired-journals-v1"},ddl)
        self.assertEqual(check()["reviewedDatabaseInitialization"]["scope"],"new-paired-journals-v1")
        self.assertFalse((self.data/"slack.sqlite").exists())
        for name in ["Slack.sqlite","BOT-weixin-A.sqlite-wal","slack.sqlite","bot-weixin-primary.sqlite",
                     "bot-telegram-lab-2.sqlite-shm","slack.sqlite-wal",
                     "bot-discord-work.sqlite-journal","bot-wecom-work.sqlite-wal"]:
            target=self.data/name
            target.write_bytes(b"untouched")
            with self.assertRaisesRegex(m.DeployError,"schema change"): check()
            self.assertEqual(target.read_bytes(),b"untouched")
            target.unlink()
        for change in ({"database":"demo.sqlite","scope":"new-database-only"},{"database":"slack.sqlite"},
                       {"sourceHashes":{k:v for k,v in receipt["sourceHashes"].items() if k!=files[-1]}},
                       {"sourceHashes":{**receipt["sourceHashes"],files[-1]:"0"*64}}):
            m.atomic(file,{**receipt,**change})
            with self.assertRaises(m.DeployError): check()
        m.atomic(file,receipt)
        ddl.append((journal,"+ CREATE TABLE IF NOT EXISTS unrelated(id)"))
        with self.assertRaises(m.DeployError): check()
        ddl.pop()
        alias=file.with_suffix(".saved")
        file.rename(alias)
        file.symlink_to(alias)
        with self.assertRaises(m.DeployError): check()

    def historic_review(self,table):
        grant=table=="temporary_agents"
        module="apps/bridge/src/group-grants.ts"
        files={module,"apps/bridge/src/group-policy-runtime.ts","apps/bridge/src/cli.ts"}
        if grant:
            files.update(["apps/bridge/src/deployment.ts","apps/bridge/src/session-api.ts",
                          "apps/bridge/src/session-runtime-api.ts","packages/channel-feishu/src/bridge.ts",
                          "packages/core/src/types.ts","packages/runner-host/src/server.ts"])
        sql=("CREATE TABLE IF NOT EXISTS temporary_agents(\n"
             "      appId TEXT NOT NULL, chatId TEXT NOT NULL, userId TEXT NOT NULL, grantedBy TEXT NOT NULL,\n"
             "      expiresAt INTEGER NOT NULL, revokedAt INTEGER, grantId TEXT NOT NULL, senderName TEXT NOT NULL,\n"
             "      PRIMARY KEY(appId,chatId,userId))") if grant else \
             "CREATE TABLE IF NOT EXISTS proposal_journal(app TEXT PRIMARY KEY, body TEXT NOT NULL)"
        dbfile=self.data/"group-grants.sqlite"
        with contextlib.closing(sqlite3.connect(dbfile)) as db:
            db.execute(sql)
            schema=db.execute("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").fetchall()
        dbfile.chmod(0o600)
        history="appliedTemporaryGrantReview" if grant else "appliedJournalReview"
        meta={"scope":"applied-temporary-agents-v1" if grant else "applied-proposal-journal-v1",
              "database":dbfile.name,"schemaHash":m.hashlib.sha256(json.dumps(schema).encode()).hexdigest()}
        if not grant:
            original=self.data/"group-proposals.json"
            m.atomic(original,{"case":"pending"})
            meta.update(legacyHash=m.hashlib.sha256(original.read_bytes()).hexdigest())
        source="    this.db.exec("+('`'+sql+'`' if grant else '"'+sql+'"')+");"
        sources={file:source if file==module else file for file in files}
        return self.reviewed_change(sources,meta,[(module,"+"+source.splitlines()[0])],history=history)

    def test_restored_applied_temporary_review_requires_historical_commit_files_and_empty_table(self):
        check,file,receipt=self.historic_review("temporary_agents")
        self.assertEqual(check()["appliedTemporaryGrantReview"],str(file))
        previous=self.d.state["jobs"].pop("prior")
        with self.assertRaises(m.DeployError): check()
        self.d.state["jobs"]["prior"]=previous
        previous["hashes"]["apps/bridge/src/cli.ts"]="a"*64
        with self.assertRaises(m.DeployError): check()
        previous["hashes"]=receipt["sourceHashes"]
        with contextlib.closing(sqlite3.connect(self.data/"group-grants.sqlite")) as db:
            db.execute("INSERT INTO temporary_agents VALUES('a','c','u','owner',1,NULL,'id','test')")
            db.commit()
        with self.assertRaises(m.DeployError): check()

    def test_journal_review_requires_empty_table_and_changed_decisions_prevent_rollback(self):
        check,file,receipt=self.historic_review("proposal_journal")
        job=check()
        self.assertEqual(job["appliedJournalReview"],str(file))
        job["previousPlist"]=str(self.plist)
        self.d.require_rollback_readers(job)
        with contextlib.closing(sqlite3.connect(self.data/"group-grants.sqlite")) as db:
            db.execute("INSERT INTO proposal_journal VALUES('a',?)",(json.dumps({"case":"pending"}),))
            db.commit()
            with self.assertRaises(m.DeployError): check()
            self.d.require_rollback_readers(job)
            db.execute("UPDATE proposal_journal SET body='{}'")
            db.commit()
        with self.assertRaisesRegex(m.DeployError,"approval state"): self.d.require_rollback_readers(job)
        self.d.rollback(job)
        self.assertEqual(job["state"],"recovery_failed")
        self.assertTrue((self.d.root/"maintenance.json").exists())
        self.assertFalse(any("bootout" in call for call in self.fake.calls))

    def test_only_reviewed_fresh_database_initialization_can_pass_schema_gate(self):
        store = "apps/bridge/src/new-store.ts"
        caller = "apps/bridge/src/cli.ts"
        sources = {store: b"reviewed create-only store", caller: b"reviewed distinct database path"}
        patch_text = ("+++ b/" + store + "\n+ CREATE TABLE IF NOT EXISTS task_rows(id TEXT)\n").encode()
        receipt = {"scope": "new-database-only", "baseline": "oldcommit", "commit": "newcommit",
                   "database": "agent-tasks.sqlite", "reviewer": "local-maintainer", "reviewedAt": "2026-10-16T00:00:00Z",
                   "sourceHashes": {name: m.hashlib.sha256(value).hexdigest() for name, value in sources.items()}}
        review_path = self.d.root / "reviews" / "newcommit.json"
        cases = ("valid", "missing", "baseline", "commit", "hash", "unreviewed", "existing-source",
                 "existing-database", "symlink-database", "traversal", "permissions", "alter", "removed-ddl", "invalid-json")
        for case in cases:
            with self.subTest(case=case):
                current = json.loads(json.dumps(receipt))
                if case in ("baseline", "commit"): current[case] = "different"
                if case == "hash": current["sourceHashes"][store] = "0" * 64
                if case == "unreviewed": del current["sourceHashes"][store]
                if case == "traversal": current["database"] = "../sessions.sqlite"
                m.atomic(review_path, current)
                if case == "missing": review_path.unlink()
                if case == "permissions": review_path.chmod(0o644)
                if case == "invalid-json": review_path.write_text("{")
                database = self.data / receipt["database"]
                if case == "existing-database": database.write_bytes(b"must remain unchanged")
                if case == "symlink-database": database.symlink_to(self.data / "not-created.sqlite")
                def git(*args):
                    if args[:2] == ("diff", "--name-only"):
                        if "--diff-filter=D" in args: return b""
                        if "--diff-filter=A" in args: return b"" if case == "existing-source" else store.encode()
                        return (store + "\n" + caller).encode()
                    if args[:2] == ("diff", "--unified=0"):
                        if case == "alter": return ("+++ b/" + store + "\n+ ALTER TABLE task_rows ADD COLUMN x TEXT\n").encode()
                        if case == "removed-ddl": return patch_text.replace(b"+ CREATE", b"- CREATE")
                        return patch_text
                    if args[0] == "show": return sources[args[1].split(":", 1)[1]]
                    return b""
                job = dict(self.job, commit="newcommit")
                with patch.object(self.d, "git", side_effect=git):
                    if case == "valid":
                        self.d.compatible(job, {"EnvironmentVariables": {"CODEBRIDGE_RELEASE_COMMIT": "oldcommit"}})
                        self.assertEqual(job["reviewedDatabaseInitialization"]["database"], receipt["database"])
                    else:
                        with self.assertRaisesRegex(m.DeployError, "schema change"):
                            self.d.compatible(job, {"EnvironmentVariables": {"CODEBRIDGE_RELEASE_COMMIT": "oldcommit"}})
                        self.assertNotIn("reviewedDatabaseInitialization", job)
                if case == "existing-database": self.assertEqual(database.read_bytes(), b"must remain unchanged")
                if database.exists() or database.is_symlink(): database.unlink()

    def test_schema_ddl_in_modified_file_blocks_publish(self):
        self.job["commit"] = "newcommit"
        def git(*args):
            if args[:2] == ("diff", "--name-only"):
                return b"" if "--diff-filter=D" in args else b"apps/bridge/src/store.ts"
            if args[:2] == ("diff", "--unified=0"):
                return b"--- a/apps/bridge/src/store.ts\n+++ b/apps/bridge/src/store.ts\n@@ -1 +1 @@\n+  ALTER TABLE runs ADD COLUMN extra TEXT\n"
            return b""
        with patch.object(self.d, "git", side_effect=git):
            with self.assertRaisesRegex(m.DeployError, "schema change"):
                self.d.compatible(self.job, {"EnvironmentVariables": {"CODEBRIDGE_RELEASE_COMMIT": "oldcommit"}})

    def test_schema_ddl_only_in_deleted_files_is_not_a_migration(self):
        self.job["commit"] = "newcommit"
        def git(*args):
            if args[:2] == ("diff", "--name-only"):
                return b"apps/bridge/src/old-store.ts" if "--diff-filter=D" in args else b"apps/bridge/src/old-store.ts\napps/bridge/src/cli.ts"
            if args[:2] == ("diff", "--unified=0"):
                self.assertIn(":(exclude)apps/bridge/src/old-store.ts", args)
                return b"--- a/apps/bridge/src/cli.ts\n+++ b/apps/bridge/src/cli.ts\n@@ -1 +1 @@\n-import { OldStore } from \"./old-store.js\";\n"
            return b""
        with patch.object(self.d, "git", side_effect=git):
            self.d.compatible(self.job, {"EnvironmentVariables": {"CODEBRIDGE_RELEASE_COMMIT": "oldcommit"}})
        self.assertFalse(self.job["restartRunner"])

    def test_matching_separately_installed_controller_changes_allowed(self):
        self.job["commit"] = "newcommit"
        payload = b"installed bytes"
        self.config["installedControllerHash"] = m.hashlib.sha256(payload).hexdigest()
        self.config["installerHash"] = m.hashlib.sha256(payload).hexdigest()
        def git(*args):
            if args[:2] == ("diff", "--name-only"):
                return b"scripts/host-deployer.py\nscripts/install-host-deployer.mjs"
            return payload if args[0] == "show" else b""
        with patch.object(self.d, "git", side_effect=git):
            self.d.compatible(self.job, {"EnvironmentVariables": {"CODEBRIDGE_RELEASE_COMMIT": "oldcommit"}})

    def test_mutable_runner_is_frozen_even_without_code_diff(self):
        self.job["commit"] = "abc123"
        runner = self.root / "runner.plist"
        self.config["runnerPlist"] = str(runner)
        runner.write_bytes(plistlib.dumps({"WorkingDirectory": str(self.source), "ProgramArguments": ["/bin/sh", str(self.source / "packages/runner-host/dist/cli.js")]}))
        old = {"EnvironmentVariables": {"CODEBRIDGE_RELEASE_COMMIT": "abc123"}}
        self.d.compatible(self.job, old)
        self.assertTrue(self.job["restartRunner"])
        frozen = self.d.root / "releases" / "older" / "app"
        runner.write_bytes(plistlib.dumps({"WorkingDirectory": str(frozen), "ProgramArguments": ["/bin/sh", str(frozen / "packages/runner-host/dist/cli.js")]}))
        self.d.compatible(self.job, old)
        self.assertFalse(self.job["restartRunner"])


if __name__ == "__main__":
    unittest.main()
