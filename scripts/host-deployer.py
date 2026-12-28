#!/usr/bin/env python3
"""Independent localhost deployment supervisor. Run with --config /absolute/config.json."""
import argparse
import contextlib
import ctypes
import datetime
import fcntl
import hashlib
import hmac
import io
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import signal
import socketserver
import sqlite3
import stat
import subprocess
import tarfile
import threading
import time
import urllib.error
import urllib.request
import urllib.parse
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


MESSAGES = {
    "preparing": "正在准备发布，完成后通知你。", "prepared": "发布准备完成，可以发布了。",
    "draining": "正在等待当前任务和消息交付完成，然后切换版本。", "switching": "正在切换版本。",
    "verifying": "正在验证新版本和已配置的通道。", "published": "发布成功，服务已通过检查。",
    "rolling_back": "正在恢复上一个版本。", "rolled_back": "已恢复上一个版本，服务检查通过。",
    "recovery_failed": "恢复失败，仍处于维护状态，需要人工处理。", "cancelled": "发布已取消。",
    "failed": "发布未完成，请查看失败原因。", "none": "这个会话还没有发布记录。",
}


class DeployError(Exception):
    pass


ACP_INSTANCE = "acp-instance-v1"
SLACK_DM = "slack-dm-v1"
PAIRED_BOTS = "paired-bots-v1"
PAIRED_REVIEW_FILES = {
    "apps/bridge/src/slack-journal.ts", "apps/bridge/src/slack.ts", "apps/bridge/src/bot-accounts.ts",
    "apps/bridge/src/paired-session.ts", "apps/bridge/src/cli.ts", "apps/bridge/src/catalog.ts",
    "packages/core/src/bot-accounts.ts", "packages/core/src/config-schema.ts",
}
BOT_CHANNEL = re.compile(r"bot-(?:feishu|telegram|slack|wecom|dingtalk|discord|weixin)-[a-z][a-z0-9-]{0,30}")


def bot_journals(root):
    for file in root.glob("bot-*.sqlite"):
        if not BOT_CHANNEL.fullmatch(file.stem) or file.is_symlink() or not file.is_file():
            raise DeployError("unrecognized bot journal")
        yield file


def launch_directory(plist, component):
    """Managed releases set a cwd. Initial launchd installs use an absolute CLI."""
    if not isinstance(plist, dict):
        return None
    if "WorkingDirectory" in plist:
        value = plist["WorkingDirectory"]
        return value if isinstance(value, str) and Path(value).is_absolute() else None
    args = plist.get("ProgramArguments")
    if not isinstance(args, list) or len(args) < 2 or not isinstance(args[1], str):
        return None
    if component == "bridge" and args[2:3] != ["start"]:
        return None
    tail = {"bridge": "apps/bridge/dist/cli.js", "runner": "packages/runner-host/dist/cli.js"}[component]
    entry = Path(args[1])
    if not entry.is_absolute() or entry.parts[-4:] != Path(tail).parts or not entry.is_file():
        return None
    root = entry.parents[3]
    if entry.resolve() != root.resolve() / tail or not (root / "package.json").is_file():
        return None
    return str(root)


def runtime_readers(app):
    """Missing, invalid or pre-feature release metadata confers no new capabilities."""
    try:
        metadata = json.loads((Path(app) / "package.json").read_text()) if app else {}
        readers = metadata.get("codebridgeRuntimeFeatures", [])
        if isinstance(readers, list) and all(isinstance(x, str) for x in readers):
            return set(readers)
    except (OSError, ValueError, AttributeError):
        pass
    return set()


def columns(db, table):
    # Only called with fixed schema names. Older releases may not have these tables.
    return {row[1] for row in db.execute(f"PRAGMA table_info({table})")}


@contextlib.contextmanager
def read_state(file):
    if file.is_symlink() or not file.is_file():
        raise DeployError("runtime state is not a regular file")
    with contextlib.closing(sqlite3.connect(file.as_uri()+"?mode=ro", uri=True)) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        yield db


def atomic(path, value, binary=False):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    with open(temporary, "wb") as stream:
        os.chmod(temporary, 0o600)
        stream.write(value if binary else json.dumps(value, ensure_ascii=False, indent=2).encode())
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, path)
    descriptor = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


class Adapter:
    def read_secret(self, service):
        # Never via command(): its stdout is copied into the active build-stage log.
        try:
            result = subprocess.run(["/usr/bin/security", "find-generic-password", "-s", service, "-a", "codebridge", "-w"],
                                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10, check=False)
        except (OSError, subprocess.TimeoutExpired):
            raise DeployError("keychain unavailable")
        value = result.stdout.decode().rstrip("\n")
        if result.returncode or not value:
            raise DeployError("keychain secret unavailable: " + service)
        return value

    def command(self, args, cwd=None, timeout=1200, *, owned_group=False, pass_fds=(), install_log=None):
        try:
            if owned_group:
                # Only stop the subprocess group created for this upgrade. Never
                # touch an unrelated Codex, Bridge or Runner on the same host.
                with subprocess.Popen(args, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                      start_new_session=True, pass_fds=pass_fds) as child:
                    try:
                        stdout, stderr = child.communicate(timeout=timeout)
                    except subprocess.TimeoutExpired:
                        with contextlib.suppress(ProcessLookupError):
                            os.killpg(child.pid, signal.SIGTERM)
                        try:
                            child.communicate(timeout=5)
                        except subprocess.TimeoutExpired:
                            with contextlib.suppress(ProcessLookupError):
                                os.killpg(child.pid, signal.SIGKILL)
                            child.wait()
                        raise
                    result = subprocess.CompletedProcess(args, child.returncode, stdout, stderr)
            else:
                result = subprocess.run(args, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                        timeout=timeout, check=False)
        except (OSError, subprocess.TimeoutExpired):
            raise DeployError("command unavailable or timed out: " + Path(args[0]).name)
        log_path = install_log or getattr(self, "log_path", None)
        if log_path:
            atomic(log_path, result.stdout + b"\n" + result.stderr, True)
        if result.returncode:
            raise DeployError("command failed: " + Path(args[0]).name)
        return result.stdout

    def http(self, url, token, data=None):
        body = None if data is None else json.dumps(data).encode()
        request = urllib.request.Request(url, data=body, headers={
            "Authorization": "Bearer " + token, "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(request, timeout=10) as response:
                raw = response.read()
                return json.loads(raw) if raw else {}
        except Exception as error:
            if isinstance(error, urllib.error.HTTPError):
                error.close()
            endpoint = urllib.parse.urlsplit(url)
            target = (endpoint.hostname or "") + (":" + str(endpoint.port) if endpoint.port else "") + endpoint.path
            reason = "HTTP " + str(error.code) if getattr(error, "code", None) else type(error).__name__
            raise DeployError("HTTP verification or notification failed: " + target + " (" + reason + ")") from None

    def sleep(self, seconds):
        time.sleep(seconds)


class Deployer:
    ACTIVE = {"preparing", "draining", "switching", "verifying", "rolling_back"}

    def __init__(self, config, adapter=None, recover=True):
        self.c = config
        self.a = adapter or Adapter()
        for key in ("token", "sourceRepo", "dataDir", "bridgePlist", "nodePath", "pnpmPath"):
            if not config.get(key):
                raise DeployError("missing config field: " + key)
        if not config.get("ownerOpenId") and config.get("localEnabled") is not True:
            raise DeployError("configure a deployment operator")
        self.root = Path(config.get("rootDir", str(Path(config["dataDir"]).expanduser() / "deployer"))).expanduser().resolve()
        self.source = Path(config["sourceRepo"]).expanduser().resolve()
        self.data = Path(config["dataDir"]).expanduser().resolve()
        if self.root == Path("/") or self.source == self.root or self.root in self.source.parents:
            raise DeployError("unsafe deployment paths")
        self.root.mkdir(parents=True, exist_ok=True)
        os.chmod(self.root, 0o700)
        self.lock_file = open(self.root / "daemon.lock", "a+")
        try:
            fcntl.flock(self.lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            self.lock_file.close()
            raise DeployError("deployer already running")
        self.mutex = threading.RLock()
        self.state_path = self.root / "state.json"
        self.state = json.loads(self.state_path.read_text()) if self.state_path.exists() else {
            "jobs": {}, "messages": {}, "current": None, "notifications": []}
        if recover:
            self.recover()

    def save(self):
        with self.mutex:
            atomic(self.state_path, self.state)

    def change(self, job, state):
        with self.mutex:
            job["state"] = state
            job["updatedAt"] = time.time()
            self.save()

    def command(self, request):
        if request.get("action") == "upgrade-codex":
            raise PermissionError("Codex CLI upgrades require a local administrator")
        owner = self.c.get("ownerOpenId")
        if not owner or request.get("actorId") != owner:
            raise DeployError("only the configured owner may deploy")
        if not all(isinstance(request.get(k), str) and request[k] for k in ("chatId", "messageId")):
            raise DeployError("chatId and messageId are required")
        identity = {key: request[key] for key in ("actorId", "chatId", "messageId")}
        return self.dispatch_command(request, identity)

    def local_command(self, request, peer_uid):
        action = request.get("action")
        if self.c.get("localEnabled") is not True:
            raise DeployError("local deployment is not enabled")
        if action == "status" and peer_uid in (0, os.getuid()):
            with self.mutex:
                release_id = request.get("releaseId")
                if release_id is not None and not isinstance(release_id, str):
                    raise DeployError("invalid release id")
                latest = max((j for j in self.state["jobs"].values() if j.get("operationSource") == "local"),
                             key=lambda j: j["requestedAt"], default=None)
                current = self.state["jobs"].get(self.state["current"])
                job = self.state["jobs"].get(release_id) if release_id else latest or current
                if release_id and job is None:
                    raise DeployError("release not found")
                result = {"state": job["state"] if job else "none",
                        "releaseId": job["id"] if job else None, "commit": job.get("commit") if job else None,
                        "stage": job.get("stage") if job else None, "error": job.get("error") if job else None,
                        "currentReleaseId": self.state["current"], "currentCommit": current.get("commit") if current else None}
                if job and job.get("kind") == "codex-cli":
                    result.update(kind="codex-cli", targetVersion=job["targetVersion"], previousVersion=job.get("previousVersion"))
                return result
        if peer_uid != 0:
            raise PermissionError("local release changes require macOS administrator authorization")
        if action not in ("prepare", "cancel", "rollback", "upgrade-codex"):
            raise DeployError("unknown local deployment action")
        request_id = request.get("requestId")
        if not isinstance(request_id, str) or not re.fullmatch(r"[0-9a-f]{32}", request_id):
            raise DeployError("local request id is required")
        if action == "prepare":
            ref = request.get("ref")
            if not isinstance(ref, str) or not re.fullmatch(r"(?:[0-9a-f]{40}|[0-9a-f]{64})", ref):
                raise DeployError("local publish requires an exact commit hash")
            request = {"action": "prepare", "ref": ref, "publishAfterPrepare": True}
        if action == "upgrade-codex":
            version = request.get("version")
            if not isinstance(version, str) or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
                raise DeployError("Codex CLI upgrade requires an exact stable version")
            request = {"action": action, "version": version}
        if action == "rollback" and request.get("releaseId"):
            raise DeployError("local rollback targets the current release")
        return self.dispatch_command(request, {"actorId": "local:root", "requestId": request_id, "peerUid": peer_uid})

    def dispatch_command(self, request, identity):
        with self.mutex:
            local = "peerUid" in identity
            action = request.get("action")
            if action == "upgrade-codex" and (not local or identity.get("peerUid") != 0):
                raise PermissionError("Codex CLI upgrades require a local administrator")
            if action not in ("prepare", "publish", "status", "cancel", "rollback", "upgrade-codex"):
                raise DeployError("unknown deployment action")
            release_id = request.get("releaseId")
            if release_id is not None and not isinstance(release_id, str):
                raise DeployError("invalid release id")
            key = ":".join((identity["actorId"], identity["requestId" if local else "messageId"], action, release_id or ""))
            if action != "status" and key in self.state["messages"]:
                previous = self.state["messages"][key]
                if action == "upgrade-codex" and self.state["jobs"][previous["releaseId"]]["targetVersion"] != request["version"]:
                    raise DeployError("request already used for a different Codex version")
                return previous

            def belongs(job):
                if local:
                    return job.get("operationSource") == "local"
                return (job.get("operationSource") != "local" and job.get("actorId") == identity["actorId"]
                        and job.get("chatId") == identity["chatId"])

            job = None
            if release_id:
                job = self.state["jobs"].get(release_id)
                if not job or not belongs(job):
                    raise DeployError("release not found in this conversation")
            candidates = [j for j in self.state["jobs"].values() if belongs(j)]
            active = any(j["state"] in self.ACTIVE for j in self.state["jobs"].values())
            launch = None
            if action in ("prepare", "publish", "rollback", "upgrade-codex") and any(
                    j.get("kind") == "codex-cli" and j["state"] == "recovery_failed" for j in self.state["jobs"].values()):
                raise DeployError("repair the Codex CLI upgrade before changing the application release")
            if action in ("prepare", "publish", "upgrade-codex") and any(j["state"] == "recovery_failed" for j in self.state["jobs"].values()):
                raise DeployError("recovery failed; repair the previous release before preparing or publishing")
            if action == "upgrade-codex":
                if active or os.path.lexists(self.root / "maintenance.json"):
                    raise DeployError("another release or maintenance is active")
                current = self.state["jobs"].get(self.state["current"], {})
                if not current.get("app") or not current.get("commit") or current.get("state") != "published":
                    raise DeployError("a known published application release is required")
                self.codex_tools()
                release_id = datetime.datetime.now().strftime("%Y%m%d-%H%M%S-codex-") + uuid.uuid4().hex[:8]
                job = {"id": release_id, **identity, "kind": "codex-cli", "targetVersion": request["version"],
                       "requestedAt": time.time(), "state": "preparing", "commit": current["commit"],
                       "applicationReleaseId": self.state["current"], "applicationCommit": current["commit"],
                       "applicationApp": current["app"]}
                self.state["jobs"][release_id] = job
                launch = self.upgrade_codex
            elif action == "prepare":
                if active:
                    raise DeployError("another release is active")
                release_id = datetime.datetime.now().strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:8]
                job = {"id": release_id, **identity, "requestedAt": time.time(), "state": "preparing",
                       "ref": request.get("ref") or "HEAD", "publishAfterPrepare": bool(request.get("publishAfterPrepare"))}
                self.state["jobs"][release_id] = job
                launch = self.prepare
            elif action == "status":
                job = job or (max(candidates, key=lambda j: j["requestedAt"]) if candidates else None)
            elif action == "cancel":
                job = job or next((j for j in candidates if j["state"] in ("preparing", "prepared", "draining")), None)
                if not job or job["state"] not in ("preparing", "prepared", "draining"):
                    raise DeployError("release cannot be cancelled after switching")
                job["cancelRequested"] = True
                if job["state"] == "prepared":
                    job.update(state="cancelled", updatedAt=time.time())
            else:
                if active:
                    raise DeployError("another release is active")
                if job and job.get("kind") == "codex-cli":
                    raise DeployError("a CLI upgrade is not an application release")
                if action == "publish":
                    applications = [j for j in candidates if j.get("kind") != "codex-cli"]
                    job = job or (max(applications, key=lambda j: j["requestedAt"]) if applications else None)
                    if not job:
                        raise DeployError("请先准备一个发布版本。")
                    if job["state"] != "prepared":
                        raise DeployError("最新发布 " + job["id"] + " 尚不可发布：" + MESSAGES.get(job["state"], job["state"]))
                else:
                    job = job or self.state["jobs"].get(self.state["current"])
                    if not job or job["id"] != self.state["current"] or not job.get("previousPlist"):
                        raise DeployError("only the current release with a known previous version can roll back")
                    self.require_rollback_readers(job)
                if not local:
                    job["messageId"] = identity["messageId"]
                    job["operationSource"] = "feishu"
                job["requestedAt"] = time.time()
                job["manualRollback"] = action == "rollback"
                job["cancelRequested"] = False
                job.update(state="draining", updatedAt=time.time())
                launch = self.publish
            if local:
                job["operationSource"] = "local"
                self.state.setdefault("localAudit", []).append({
                    "at": time.time(), "peerUid": identity["peerUid"], "serviceUid": os.getuid(),
                    "requestId": identity["requestId"],
                    "action": "publish" if action == "prepare" else action,
                    **({"targetVersion": job["targetVersion"]} if job.get("kind") == "codex-cli" else {}),
                    "releaseId": job["id"], "commit": job.get("commit") or job.get("ref"),
                })
            result = {"message": MESSAGES.get(job["state"] if job else "none"),
                      "state": job["state"] if job else "none"}
            if job:
                result["releaseId"] = job["id"]
                if action == "upgrade-codex":
                    result.update(kind="codex-cli", targetVersion=job["targetVersion"], message="已受理本机 Codex 升级，可用 status 查询进度。")
                elif local and action == "prepare":
                    result["message"] = "已受理本机发布，可用 status 查询进度。"
                elif action == "cancel" and job.get("cancelRequested") and job["state"] != "cancelled":
                    result["message"] = "已收到取消请求，将在安全检查点停止，不会切换服务。"
                elif job.get("error") and job["state"] in ("failed", "recovery_failed", "rolled_back"):
                    result["message"] += " 原因：" + job["error"]
            self.state["messages"][key] = result
            self.save()
            if launch:
                threading.Thread(target=launch, args=(job,), daemon=True).start()
            return result

    def secret(self, value):
        """Resolve a keychain: ref written by the installer; plaintext from older installs passes through."""
        if isinstance(value, str) and value.startswith("keychain:"):
            return self.a.read_secret(value[len("keychain:"):])
        if isinstance(value, str) and value.startswith("env:"):
            resolved = os.environ.get(value[len("env:"):])
            if not resolved:
                raise DeployError("secret environment variable is missing")
            return resolved
        return value

    def abort(self, job):
        if job.get("cancelRequested"):
            raise DeployError("release cancelled")

    def git(self, *args):
        return self.a.command([self.c.get("gitPath", "/usr/bin/git"), "-C", str(self.source), *args])

    def prepare(self, job):
        try:
            for key in ("nodePath", "pnpmPath"):
                if not Path(self.c[key]).is_absolute() or not os.access(self.c[key], os.X_OK):
                    raise DeployError("missing executable: " + key)
            self.abort(job)
            if self.git("status", "--porcelain", "--untracked-files=all").strip():
                raise DeployError("source repository contains uncommitted files")
            ref = job["ref"]
            if not isinstance(ref, str) or ref.startswith("-"):
                raise DeployError("invalid ref")
            commit = self.git("rev-parse", "--verify", ref + "^{commit}").decode().strip()
            app = self.root / "releases" / job["id"] / "app"
            app.mkdir(parents=True)
            archive = self.git("archive", "--format=tar", commit)
            with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
                for member in tar.getmembers():
                    destination = (app / member.name).resolve()
                    if app not in destination.parents or member.issym() or member.islnk() or not (member.isfile() or member.isdir()):
                        raise DeployError("unsafe archive entry")
                tar.extractall(app)
            job.update(commit=commit, app=str(app))
            package = json.loads((app / "package.json").read_text())
            if not all(package.get("scripts", {}).get(k) for k in ("build", "test")):
                raise DeployError("release requires build and test scripts")
            if not (app / "pnpm-lock.yaml").is_file():
                raise DeployError("frozen lockfile missing")
            checks = [("install", "--frozen-lockfile"), ("run", "build"), ("run", "test")]
            if package.get("scripts", {}).get("check:codex-network"):
                checks.append(("run", "check:codex-network", "--config", str(self.data / "config.yaml")))
            for args in checks:
                self.abort(job)
                job["stage"] = "install" if args[0] == "install" else args[1]
                log_path = app.parent / (job["stage"] + ".log")
                atomic(log_path, b"", True)
                self.a.log_path = log_path
                self.save()
                try:
                    self.a.command([self.c["pnpmPath"], *args], cwd=str(app))
                finally:
                    self.a.log_path = None
            self.abort(job)
            if not (app / "apps/bridge/dist/cli.js").is_file():
                raise DeployError("Bridge build output missing")
            if package.get("codebridgeCommandProtocol") is not None:
                job["stage"] = "command-protocol"
                job["commandEvidence"] = self.command_evidence(app, package)
            job["hashes"] = self.hashes(app)
            job["build"] = job["test"] = "passed"
            job["preparedAt"] = time.time()
            atomic(app.parent / "manifest.json", job)
            if job["publishAfterPrepare"]:
                # Reserve the existing worker without exposing a publishable gap.
                self.change(job, "draining")
                self.publish(job)
            else:
                self.change(job, "prepared")
                self.notify(job)
        except Exception as error:
            job["error"] = (job.get("stage", "prepare") + ": " + str(error)) if isinstance(error, DeployError) else "prepare failed"
            self.change(job, "cancelled" if job.get("cancelRequested") else "failed")
            self.notify(job)

    def command_evidence(self, app, package):
        protocol = package.get("codebridgeCommandProtocol")
        if protocol not in (1, 2):
            raise DeployError("unsupported command protocol")
        raw = self.a.command([self.c["nodePath"], "scripts/check-command-protocol.mjs",
                              str(self.data / "config.yaml")], cwd=str(app), timeout=120)
        try:
            evidence = json.loads(raw)
            if (not isinstance(evidence, dict) or evidence.get("protocol") != protocol or evidence.get("piSdk") is not True
                    or not isinstance(evidence.get("codexProfiles"), dict)
                    or not isinstance(evidence.get("claudeProfiles", {}), dict)
                    or not all(isinstance(v, str) and re.fullmatch(r"[0-9a-f]{64}", v)
                               for profiles in (evidence["codexProfiles"], evidence.get("claudeProfiles", {})) for v in profiles.values())):
                raise ValueError("invalid evidence")
            return evidence
        except (ValueError, TypeError) as error:
            raise DeployError("invalid command protocol evidence") from error

    def hashes(self, app):
        for directory, dirs, files in os.walk(app, followlinks=False):
            dirs[:] = [name for name in dirs if name != "node_modules"]
            for name in dirs + files:
                path = Path(directory) / name
                if path.is_symlink() and app not in path.resolve().parents:
                    raise DeployError("release contains an external symlink")
        return {str(p.relative_to(app)): hashlib.sha256(p.read_bytes()).hexdigest()
                for p in sorted(app.rglob("*")) if p.is_file() and "node_modules" not in p.relative_to(app).parts}

    def drain(self, job):
        marker = {"releaseId": job["id"], "since": job["requestedAt"]}
        if job.get("kind") == "codex-cli":
            staged = self.root / ("maintenance." + job["id"] + ".json")
            atomic(staged, marker)
            try:
                os.link(staged, self.root / "maintenance.json")
            finally:
                staged.unlink(missing_ok=True)
        else:
            atomic(self.root / "maintenance.json", marker)
        db_path = self.data / "orchestration.sqlite"
        if not db_path.is_file():
            raise DeployError("orchestration database missing")
        # A queued turn cannot drain in maintenance. Verify the next reader can recover
        # it, including paused queues with no run_id. Recheck after draining at switch.
        if job.get("kind") == "codex-cli":
            self.check_codex_readers(job)
        elif job.get("manualRollback"):
            self.require_rollback_readers(job)
        else:
            self.require_runtime_readers(job.get("app"))
        with contextlib.closing(sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True)) as db:
            active_ids = [row[0] for row in db.execute("SELECT id FROM runs WHERE status = ?", ("running",))]
        self.a.sleep(max(3, self.c.get("ackGraceSec", 3)))
        deadline = time.monotonic() + self.c.get("drainTimeoutSec", 300)
        since = datetime.datetime.fromtimestamp(job["requestedAt"] - 120, datetime.timezone.utc).isoformat().replace("+00:00", "Z")
        while True:
            self.abort(job)
            db_path = self.data / "orchestration.sqlite"
            if not db_path.is_file():
                raise DeployError("orchestration database missing")
            with contextlib.closing(sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True)) as db:
                running = db.execute("SELECT count(*) FROM runs WHERE status = ?", ("running",)).fetchone()[0]
                placeholders = ",".join("?" for _ in active_ids) or "NULL"
                # Paired outboxes pause in maintenance. Only actual sends block the
                # drain, and only known journals qualify for this exception.
                journals = list(bot_journals(self.data))
                paired = ["slack", *(file.stem for file in journals)]
                if "channel" not in columns(db, "channel_turn_delivery"):
                    paired = []
                skip_paired = " ".join("AND channel IS NOT ?" for _ in paired)
                pending = db.execute(f"""SELECT count(*) FROM channel_turn_delivery
                    WHERE status != ? {skip_paired}
                      AND (run_id IN (SELECT id FROM runs WHERE status NOT IN (?, ?)) OR status = ?)
                      AND (created_at >= ? OR run_id IN ({placeholders}))""",
                    ("completed", *paired, "queued", "pending", "delivering", since, *active_ids)).fetchone()[0]
            slack = self.data / "slack.sqlite"
            if slack.exists() or slack.is_symlink():
                journals.append(slack)
            for journal in journals:
                with read_state(journal) as db:
                    pending += bool(db.execute("SELECT 1 FROM inbox WHERE state='sending' LIMIT 1").fetchone())
            if running == 0 and pending == 0:
                if not job.get("commandEvidence") and job.get("kind") != "codex-cli":
                    return
                token = self.secret(self.c["runnerToken"])
                runner = self.a.http(self.c.get("runnerUrl", "http://127.0.0.1:19789").rstrip("/") + "/health", token)
                if runner.get("activeCompactions", 0) == 0:
                    return
            if time.monotonic() >= deadline:
                raise DeployError("drain timed out; no services were switched")
            self.a.sleep(1)

    def service(self, kind="bridge"):
        return "gui/" + str(os.getuid()) + "/" + self.c.get(kind + "Label", "com.codebridge." + kind)

    def pid(self, kind="bridge"):
        try:
            output = self.a.command(["/bin/launchctl", "print", self.service(kind)], timeout=15).decode()
            match = re.search(r"\bpid = (\d+)", output)
            return match.group(1) if match and re.search(r"\bstate = running\b", output) else None
        except DeployError:
            return None

    def restart(self, kind="bridge"):
        try:
            self.a.command(["/bin/launchctl", "bootout", self.service(kind)], timeout=30)
        except DeployError:
            pass
        deadline = time.monotonic() + 30
        while True:
            try:
                self.a.command(["/bin/launchctl", "print", self.service(kind)], timeout=10)
            except DeployError:
                break
            if time.monotonic() >= deadline:
                raise DeployError("launchd bootout did not finish")
            self.a.sleep(0.2)
        self.a.command(["/bin/launchctl", "bootstrap", "gui/" + str(os.getuid()), self.c[kind + "Plist"]], timeout=30)

    def check_bot_connections(self, base, token, summary):
        # Require an exact account set. A count alone cannot distinguish two
        # installations or a paused connection that came online unexpectedly.
        try:
            expected = self.runtime_config().get("bots", [])
        except Exception:
            raise DeployError("cannot verify bot configuration") from None
        # A pre-account registry may omit the optional summary only if the
        # independent disk view also shows that no accounts could be missed.
        if summary is None and not expected:
            return
        if not isinstance(summary, dict) or not all(type(summary.get(key)) is int and summary[key] >= 0
                                                    for key in ("total", "enabled", "ready", "attention")):
            raise DeployError("invalid bot readiness response")
        if summary["total"] != len(expected) or summary["enabled"] != sum(b["enabled"] for b in expected):
            raise DeployError("bot configuration mismatch")
        if not expected:
            if summary["ready"] or summary["attention"]:
                raise DeployError("invalid bot counts")
            return
        response = self.a.http(base + "/v1/management/bots", token)
        rows = response.get("accounts") if isinstance(response, dict) else None
        if not isinstance(rows, list) or len(rows) != len(expected):
            raise DeployError("invalid bot account list")
        pending = {b["channel"]: b for b in expected}
        ready = 0
        for item in rows:
            if not isinstance(item, dict) or not isinstance(item.get("channel"), str):
                raise DeployError("invalid bot account")
            account = pending.pop(item["channel"], None)
            if (account is None or item.get("enabled") is not account["enabled"] or
                    item.get("agentId") != account["agentId"] or item.get("connected") is not account["enabled"]):
                raise DeployError("bot account disconnected or mismatched")
            if not account["enabled"]:
                continue
            bound = item.get("bindingStored")
            peer = item.get("paired")
            if (not isinstance(bound, bool) or not isinstance(item.get("installationVerified"), bool)
                    or (not bound and peer is not None) or
                    (bound and (not item["installationVerified"] or not isinstance(peer, dict)
                                or not all(isinstance(peer.get(k), str) and peer[k] for k in ("user", "dm"))))):
                raise DeployError("bot pairing not ready")
            ready += int(bound)
        if pending or summary["ready"] != ready:
            raise DeployError("bot readiness mismatch")

    def health(self, release_id=None, commit=None, *, bootstrap=None):
        base = "http://127.0.0.1:" + str(self.c.get("apiPort", 19790))
        token = self.secret(self.c["runnerToken"])
        result = self.a.http(base + "/deploy/readiness", token)
        initial_slack = None
        if self.c.get("localEnabled") is True:
            if result.get("ok") is not True:
                raise DeployError("Bridge not ready")
            # Verify the release currently selected by launchd, including when the
            # old two-channel build is checked before a switch or after rollback.
            try:
                plist = plistlib.loads(Path(self.c["bridgePlist"]).read_bytes())
                app = launch_directory(plist, "bridge")
            except (OSError, ValueError, KeyError, TypeError, plistlib.InvalidFileException):
                raise DeployError("cannot identify active Bridge for channel readiness") from None
            if not app:
                raise DeployError("cannot identify active Bridge for channel readiness")
            response = self.a.http(base + "/v1/management/connections", token)
            channels = response.get("channels") if isinstance(response, dict) else None
            if not isinstance(channels, list) or not all(
                    isinstance(item, dict) and isinstance(item.get("channel"), str)
                    and isinstance(item.get("configured"), bool) for item in channels):
                raise DeployError("invalid channel readiness response")
            reported = {item["channel"] for item in channels}
            expected = {"feishu", "telegram"}
            # A bootstrap checkout can advance while its old process is running.
            # Observe the live protocol first. Check disk agreement before draining.
            if ("WorkingDirectory" not in plist and not release_id
                    and result.get("releaseId") == result.get("commit") == "bootstrap"):
                initial_slack = "slack" in reported
                if bootstrap is not None:
                    bootstrap["initialBots"] = "bots" in response
                has_slack = initial_slack
            else:
                has_slack = SLACK_DM in runtime_readers(app)
            if has_slack:
                expected.add("slack")
            if len(channels) != len(expected) or reported != expected:
                raise DeployError("invalid channel readiness response")
            if "bots" in response or (initial_slack is None and PAIRED_BOTS in runtime_readers(app)):
                self.check_bot_connections(base, token, response.get("bots"))
            for channel in channels:
                if channel["channel"] == "slack":
                    # Saving credentials and enabling a Socket are distinct actions.
                    if not isinstance(channel.get("enabled"), bool) or not isinstance(channel.get("connected"), bool):
                        raise DeployError("invalid slack readiness response")
                    if not channel["enabled"]:
                        if channel["connected"]:
                            raise DeployError("paused slack is still connected")
                        continue
                    if not channel["configured"] or not channel["connected"]:
                        raise DeployError("slack disconnected")
                    # An unpaired installation may be waiting for its first DM.
                    # An existing pairing must survive with the same verified scope.
                    bound, peer = channel.get("bindingStored"), channel.get("paired")
                    if (not isinstance(bound, bool) or not isinstance(channel.get("installationVerified"), bool)
                            or (not bound and peer is not None)):
                        raise DeployError("invalid slack binding response")
                    if bound and (not channel["installationVerified"] or not isinstance(peer, dict)
                                  or not all(isinstance(peer.get(k), str) and peer[k] for k in ("user", "dm"))):
                        raise DeployError("slack binding not ready")
                    continue
                if channel["configured"] and channel.get("connected") is not True:
                    raise DeployError(channel["channel"] + " disconnected")
        elif result.get("ok") is not True or result.get("feishuConnected") is not True:
            raise DeployError("Bridge not ready or Feishu disconnected")
        if release_id and (result.get("releaseId") != release_id or result.get("commit") != commit):
            raise DeployError("Bridge release identity mismatch")
        self.a.http(base + "/v1/sessions", token)
        runner = self.a.http(self.c.get("runnerUrl", "http://127.0.0.1:19789").rstrip("/") + "/health", token)
        if runner.get("ok") is not True:
            raise DeployError("Runner not ready")
        return initial_slack

    def verify(self, release_id=None, commit=None, *, bootstrap=None):
        deadline = time.monotonic() + self.c.get("readinessTimeoutSec", 90)
        stable_since, previous_pid = None, None
        last_error = "no successful health sample"
        while time.monotonic() < deadline:
            try:
                observed = {}
                initial_slack = self.health(release_id, commit, bootstrap=observed)
                bridge_pid = self.pid()
                runner_pid = self.pid("runner")
                pid = (bridge_pid, runner_pid, initial_slack, observed.get("initialBots"))
                if not bridge_pid or not runner_pid:
                    raise DeployError("Bridge PID missing")
                if pid != previous_pid:
                    stable_since, previous_pid = time.monotonic(), pid
                if time.monotonic() - stable_since >= self.c.get("stabilitySec", 10):
                    if bootstrap is not None:
                        bootstrap.update(observed)
                    return initial_slack
                last_error = "processes did not remain stable for " + str(self.c.get("stabilitySec", 10)) + " seconds"
            except DeployError as error:
                last_error = str(error)
                stable_since, previous_pid = None, None
            self.a.sleep(0.5)
        raise DeployError("release readiness timed out: " + last_error)

    def require_task_features(self, app):
        """New task payloads must never be interpreted as unbounded jobs by an older reader."""
        database = self.data / "agent-tasks.sqlite"
        if not database.is_file():
            return
        try:
            with contextlib.closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as db:
                required = set()
                for (payload,) in db.execute("SELECT data FROM agent_tasks"):
                    task = json.loads(payload)
                    if "pendingReviewAttemptId" in task:
                        required.add("attempt-review-id")
                    followup = task.get("followup")
                    if isinstance(followup, dict):
                        required.add("bounded-followups")
                        if any(target.get("kind") == "bot" for target in followup.get("recipients", [])):
                            required.add("typed-followup-recipients")
        except Exception as error:
            raise DeployError("cannot verify persisted task feature requirements") from error
        if not required:
            return
        package = Path(app) / "package.json" if app else None
        try:
            features = json.loads(package.read_text()).get("codebridgeTaskFeatures", []) if package else []
        except (OSError, ValueError):
            features = []
        missing = required.difference(features)
        if missing:
            raise DeployError("persisted tasks require a compatible task reader: " + ", ".join(sorted(missing)))

    def runtime_config(self):
        """Parse using the active installation's YAML library, not a candidate or a CLI.
        Only non-secret routing fields cross stdout. Never use Adapter.command (build logs).
        """
        file = self.data / "config.yaml"
        if not file.exists() and not file.is_symlink():
            return {}
        if file.is_symlink() or not file.is_file():
            raise DeployError("runtime configuration is not a regular file")
        current = plistlib.loads(Path(self.c["bridgePlist"]).read_bytes())
        directory = launch_directory(current, "bridge")
        if not directory:
            raise DeployError("cannot identify active Bridge for runtime configuration")
        parser = Path(directory) / "packages/core/node_modules/yaml"
        script = """
          const doc = require(process.argv[1]).parse(require('node:fs').readFileSync(process.argv[2], 'utf8')) ?? {};
          if (typeof doc !== 'object' || Array.isArray(doc) ||
              (doc.slack !== undefined && typeof doc.slack?.enabled !== 'boolean' && doc.slack?.enabled !== undefined))
            throw Error('unknown config');
          const bots = (doc.botAccounts === undefined ? [] : doc.botAccounts).map(b=>{
            if (!b || typeof b.id !== 'string' || !/^[a-z][a-z0-9-]{0,30}$/.test(b.id) ||
                typeof b.provider !== 'string' || typeof b.agentId !== 'string' || !b.agentId ||
                b.enabled !== undefined && typeof b.enabled !== 'boolean') throw Error('invalid bot');
            return {channel:'bot-'+b.provider+'-'+b.id, agentId:b.agentId, enabled:b.enabled===true};
          });
          process.stdout.write(JSON.stringify({
            bots, legacy:Object.keys(doc.backends ?? {}), defaultAgent:doc.defaultAgent,
            slack:doc.slack?.enabled === true, slackAgent:doc.slack?.agentId
          }));
        """
        result = subprocess.run([self.c["nodePath"], "-e", script, str(parser), str(file)],
                                cwd=self.root, env={"PATH": "/usr/bin:/bin"},
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=10)
        config = json.loads(result.stdout)
        bots = config.get("bots", [])
        if (len(bots) > 32 or any(not BOT_CHANNEL.fullmatch(b["channel"]) for b in bots)
                or len({b["channel"].split("-", 2)[2] for b in bots}) != len(bots)):
            raise DeployError("invalid bot addresses")
        return config

    def required_runtime_features(self):
        required = set()
        config = self.runtime_config()
        legacy = set(config.get("legacy", []))

        def agent(agent_id):
            if agent_id and agent_id not in legacy and agent_id.startswith("acp-"):
                required.add(ACP_INSTANCE)

        def task_features(task):
            if task.get("acpRevision") is not None:
                required.add(ACP_INSTANCE)
            agent(task.get("agentId"))

        for bot in config.get("bots", []):
            # A pre-feature writer can strip even a paused account on the next save.
            required.add(PAIRED_BOTS)
            agent(bot["agentId"])
        agent(config.get("defaultAgent"))
        if config.get("slack"):
            required.add(SLACK_DM)
            agent(config.get("slackAgent"))
        tasks = self.data / "agent-tasks.sqlite"
        if tasks.exists() or tasks.is_symlink():
            with read_state(tasks) as db:
                for (payload,) in db.execute("SELECT data FROM agent_tasks"):
                    # Monitors store enabled=false even when watchEnabled=true. A
                    # paused or archived definition may also be resumed later.
                    task_features(json.loads(payload))
                if columns(db, "agent_task_attempts"):
                    for (payload,) in db.execute("""SELECT data FROM agent_task_attempts
                        WHERE state IN ('claimed','queued','running','waiting')
                           OR json_extract(data, '$.deliveryState') IN ('pending','unknown')"""):
                        task_features(json.loads(payload)["definition"])

        runs = self.data / "orchestration.sqlite"
        with read_state(runs) as db:
            active = "('queued','pending','running','waiting')"
            if "agent_id" in columns(db, "runs"):
                for (value,) in db.execute(f"SELECT DISTINCT agent_id FROM runs WHERE status IN {active}"):
                    agent(value)
            if columns(db, "session_turns"):
                for (payload,) in db.execute(f"""SELECT t.message_json FROM session_turns t
                    LEFT JOIN runs r ON t.dispatched_run_id=r.id
                    WHERE t.status IN ('queued','pending') OR r.status IN {active}"""):
                    turn = json.loads(payload)
                    if turn.get("acpRevision") is not None:
                        required.add(ACP_INSTANCE)
                    actor = turn.get("actorRef") or {}
                    if actor.get("channel") == "slack":
                        required.add(SLACK_DM)
                    elif BOT_CHANNEL.fullmatch(actor.get("channel") or ""):
                        required.add(PAIRED_BOTS)
                    elif actor.get("channel") not in (None, "web", "feishu", "telegram"):
                        raise DeployError("unknown pending turn source")
            if "channel" in columns(db, "channel_turn_delivery"):
                # A cancelled queue reservation has no run or outbound attempt. Keep
                # the historical row, but do not misclassify it as pending work.
                exclude = ""
                if ({"turn_id", "session_id", "run_id", "surface_message_id"} <= columns(db, "channel_turn_delivery")
                        and {"turn_id", "session_id", "status", "dispatched_run_id"} <= columns(db, "session_turns")):
                    db.create_function("paired_bot", 1, lambda name: int(bool(BOT_CHANNEL.fullmatch(name or ""))))
                    exclude = """ AND NOT ((d.channel IS 'slack' OR paired_bot(d.channel)) AND d.status IS 'pending' AND d.run_id IS NULL
                        AND d.surface_message_id IS NULL AND EXISTS (
                          SELECT 1 FROM session_turns t WHERE t.turn_id=d.turn_id AND t.session_id=d.session_id
                          AND t.status='cancelled' AND t.dispatched_run_id IS NULL))"""
                for (source,) in db.execute("SELECT DISTINCT d.channel FROM channel_turn_delivery d WHERE d.status IS NOT 'completed'" + exclude):
                    if source == "slack":
                        required.add(SLACK_DM)
                    elif BOT_CHANNEL.fullmatch(source or ""):
                        required.add(PAIRED_BOTS)
                    elif source not in ("feishu", "telegram", "web"):
                        raise DeployError("unknown pending delivery source")

        for journal in bot_journals(self.data):
            with read_state(journal) as db:
                if (db.execute("SELECT 1 FROM pairing LIMIT 1").fetchone()
                        or db.execute("SELECT 1 FROM inbox WHERE state NOT IN ('complete','rejected','revoked','cancelled') LIMIT 1").fetchone()
                        or db.execute("SELECT 1 FROM parts WHERE state IN ('unknown','sending') LIMIT 1").fetchone()):
                    required.add(PAIRED_BOTS)
        journal = self.data / "slack.sqlite"
        if journal.exists() or journal.is_symlink():
            with read_state(journal) as db:
                if columns(db, "pairing") and db.execute("SELECT 1 FROM pairing LIMIT 1").fetchone():
                    required.add(SLACK_DM)
                    agent(config.get("slackAgent"))
                if db.execute("SELECT 1 FROM inbox WHERE state NOT IN ('complete','rejected','revoked','cancelled') LIMIT 1").fetchone():
                    required.add(SLACK_DM)
                if columns(db,"parts") and db.execute("SELECT 1 FROM parts WHERE state IN ('unknown','sending') LIMIT 1").fetchone():
                    required.add(SLACK_DM)
        return required

    def require_runtime_readers(self, app, runner=None):
        try:
            required = self.required_runtime_features()
        except Exception:
            raise DeployError("cannot verify pending runtime sources or configuration") from None
        targets = [("Bridge", app)]
        if runner is not None:
            targets.append(("Runner", runner))
        for name, path in targets:
            missing = required.difference(runtime_readers(path))
            if missing:
                raise DeployError(name + " cannot restore pending runtime scope: " + ", ".join(sorted(missing)))

    def initial_program(self, plist, directory):
        # The first install is a mutable checkout. Git excludes the compiled CLI,
        # so the commit alone cannot prove that the original entry is still there.
        git = [self.c.get("gitPath", "/usr/bin/git"), "-C", directory]
        if self.a.command([*git, "status", "--porcelain"]).strip():
            raise DeployError("running source baseline unknown: initial checkout has uncommitted files")
        commit = self.a.command([*git, "rev-parse", "--verify", "HEAD^{commit}"]).decode().strip()
        if not commit:
            raise DeployError("running source baseline unknown")
        entry = Path(plist["ProgramArguments"][1])
        return {"root": str(Path(directory).resolve()), "commit": commit,
                "entry": hashlib.sha256(entry.read_bytes()).hexdigest()}

    def require_rollback_readers(self, job):
        self.check_journal_rollback(job)

        def previous_directory(name, component):
            plist = plistlib.loads(Path(name).read_bytes())
            directory = launch_directory(plist, component)
            if not directory:
                raise DeployError("rollback target unavailable: " + component)
            pinned = job.get("initialPrograms", {}).get(component)
            if "WorkingDirectory" not in plist or pinned:
                if not pinned or "WorkingDirectory" in plist or self.initial_program(plist, directory) != pinned:
                    raise DeployError("rollback target changed: " + component)
            return directory

        app = previous_directory(job["previousPlist"], "bridge")
        self.require_task_features(app)
        runner = job.get("previousRunnerPlist")
        if runner:
            directory = previous_directory(runner, "runner")
        elif self.c.get("runnerPlist"):
            # An unknown current Runner is an old reader, never permission to skip its check.
            directory = launch_directory(plistlib.loads(Path(self.c["runnerPlist"]).read_bytes()), "runner") or ""
        else:
            directory = None
        self.require_runtime_readers(app, directory)

    def check_initial_channels(self, job, plist):
        if "initialSlack" not in job:
            return
        directory = launch_directory(plist, "bridge")
        readers = runtime_readers(directory)
        if (not directory or "WorkingDirectory" in plist or
                (SLACK_DM in readers) != job["initialSlack"] or
                (PAIRED_BOTS in readers) != job.get("initialBots", False)):
            raise DeployError("initial checkout no longer matches the running Bridge; restore it and use a separate release source")


    def review_document(self, commit):
        path = self.root / "reviews" / (commit + ".json")
        parent = path.parent
        if not re.fullmatch(r"[a-zA-Z0-9_-]+", commit) or parent.is_symlink():
            raise DeployError("invalid database review path")
        try:
            meta = path.lstat()
            folder = parent.stat()
            if (not stat.S_ISREG(meta.st_mode) or meta.st_nlink != 1 or meta.st_uid != os.getuid()
                    or meta.st_mode & 0o077 or folder.st_uid != os.getuid() or folder.st_mode & 0o022
                    or meta.st_size > 1024 * 1024):
                raise ValueError("unsafe review")
            data = json.loads(path.read_bytes())
        except (OSError, ValueError):
            raise DeployError("database schema change requires a separately reviewed migration") from None
        if (not isinstance(data, dict) or data.get("commit") != commit
                or not all(isinstance(data.get(k), str) and data[k].strip() for k in
                           ("baseline", "scope", "reviewedAt", "reviewer"))):
            raise DeployError("database schema change requires a separately reviewed migration")
        return path, data

    def check_historic_schema(self, job, review, path, sources, ddl):
        # Only re-attest these two previously published, separately applied
        # schemas. Prior release manifests own the exact private revision pins.
        module = "apps/bridge/src/group-grants.ts"
        temporary = review["scope"] == "applied-temporary-agents-v1"
        field = "appliedTemporaryGrantReview" if temporary else "appliedJournalReview"
        expected = {module, "apps/bridge/src/group-policy-runtime.ts", "apps/bridge/src/cli.ts"}
        if temporary:
            expected.update({"apps/bridge/src/deployment.ts", "apps/bridge/src/session-api.ts",
                             "apps/bridge/src/session-runtime-api.ts", "packages/channel-feishu/src/bridge.ts",
                             "packages/core/src/types.ts", "packages/runner-host/src/server.ts"})
        approved = any(
            old.get("state") in ("published", "rolled_back") and old.get(field) == str(path)
            and old.get("previousCommit") == review["baseline"] and old.get("commit") == job["commit"]
            and all(old.get("hashes", {}).get(k) == v for k, v in review["sourceHashes"].items())
            for old in self.state["jobs"].values())
        if (not approved or set(sources) != expected or review.get("database") != "group-grants.sqlite"
                or self.git("rev-parse", job["commit"] + "^").decode().strip() != review["baseline"]):
            raise DeployError("unrecognized historical database approval")
        table = "temporary_agents" if temporary else "proposal_journal"
        statement = re.search(r"CREATE TABLE IF NOT EXISTS " + table + r"\([^`\";]+\)", sources[module])
        if not statement:
            raise DeployError("historical table definition missing")
        sql = statement.group()
        line = ("+    this.db.exec(`" + sql.splitlines()[0] if temporary else '+    this.db.exec("' + sql + '");')
        if ddl != [(module, line)]:
            raise DeployError("historical table change does not match the receipt")
        database = self.data / "group-grants.sqlite"
        self.check_approval_file(database, 0o077)
        if not temporary:
            self.original_proposals(review)
        with read_state(database) as db:
            objects = db.execute("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").fetchall()
            if (hashlib.sha256(json.dumps(objects).encode()).hexdigest() != review.get("schemaHash")
                    or ("table", table, sql.replace(" IF NOT EXISTS", "")) not in objects
                    or db.execute("SELECT 1 FROM " + table + " LIMIT 1").fetchone()
                    or db.execute("PRAGMA quick_check").fetchone() != ("ok",)):
                raise DeployError("previously applied schema is different or no longer empty")
        job[field] = str(path)

    @staticmethod
    def check_approval_file(file, mask):
        meta = file.lstat()
        if (not stat.S_ISREG(meta.st_mode) or meta.st_nlink != 1 or meta.st_uid != os.getuid()
                or meta.st_mode & mask):
            raise DeployError("unsafe approval file")

    def original_proposals(self, review):
        original = self.data / "group-proposals.json"
        self.check_approval_file(original, 0o022)
        content = original.read_bytes()
        if hashlib.sha256(content).hexdigest() != review.get("legacyHash"):
            raise DeployError("legacy approval state changed")
        return json.loads(content)

    def check_journal_rollback(self, job):
        if not job.get("appliedJournalReview"):
            return
        path, review = self.review_document(job["commit"])
        if (str(path) != job["appliedJournalReview"] or review["scope"] != "applied-proposal-journal-v1"
                or review.get("database") != "group-grants.sqlite"):
            raise DeployError("invalid approval journal review")
        original = self.original_proposals(review)
        database = self.data / "group-grants.sqlite"
        self.check_approval_file(database, 0o077)
        with read_state(database) as db:
            rows = db.execute("SELECT body FROM proposal_journal LIMIT 2").fetchall()
            if len(rows) > 1 or (rows and json.loads(rows[0][0]) != original):
                raise DeployError("approval state changed since migration; reconcile proposals before rollback")

    def review_schema_change(self, job, baseline, changes, ddl):
        failure = "database schema change requires a separately reviewed migration"
        path, review = self.review_document(job["commit"])
        hashes = review.get("sourceHashes")
        ddl_files = {name for name, _ in ddl}
        if (review["baseline"] != baseline or not isinstance(hashes, dict)
                or None in ddl_files or not ddl_files < set(hashes)):
            raise DeployError(failure)
        scope = review["scope"]
        historic = scope in ("applied-proposal-journal-v1", "applied-temporary-agents-v1")
        journal = "apps/bridge/src/slack-journal.ts"
        if scope == "new-paired-journals-v1":
            if (ddl_files != {journal} or set(hashes) != PAIRED_REVIEW_FILES or
                    "database" in review or "databases" in review):
                raise DeployError(failure)
        elif not historic and (scope != "new-database-only" or journal in ddl_files or not set(hashes).issubset(changes)):
            raise DeployError(failure)
        sources = {}
        for name, digest in hashes.items():
            if (not re.fullmatch(r"[A-Za-z0-9_./-]+", name) or name.startswith(("/", "-"))
                    or ".." in Path(name).parts or not isinstance(digest, str)
                    or not re.fullmatch(r"[0-9a-f]{64}", digest)):
                raise DeployError(failure)
            content = self.git("show", job["commit"] + ":" + name)
            if hashlib.sha256(content).hexdigest() != digest:
                raise DeployError(failure)
            sources[name] = content.decode()
        if historic:
            return self.check_historic_schema(job, review, path, sources, ddl)
        # Fresh files only. A removed table or even one non-idempotent operation
        # in a mixed DDL line needs a separate migration.
        added = self.git("diff", "--name-only", "--diff-filter=A", baseline, job["commit"],
                         "--", *sorted(ddl_files)).decode().splitlines()
        if set(added) != ddl_files or not all(
                line.startswith("+") and len(re.findall(r"\bCREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\b", line, re.I))
                == len(re.findall(r"\b(CREATE|ALTER|DROP)\s+TABLE\b", line, re.I)) for _, line in ddl):
            raise DeployError(failure)
        if scope == "new-paired-journals-v1":
            # No path patterns from the receipt. The namespace is defined by
            # trusted controller code and only applies to the five fixed tables.
            created = [table for _, line in ddl for table in re.findall(
                r"\bCREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+(\w+)", line, re.I)]
            if (sorted(created) != ["inbox", "pairing", "parts", "private_reply", "sync_position"]
                    or 'privateDatabase(root,channel+".sqlite")' not in sources[journal]
                    or any(re.fullmatch(r"(?:slack|bot-.*)\.sqlite(?:-wal|-shm|-journal)?", file.name, re.I)
                           for file in self.data.iterdir())):
                raise DeployError(failure)
            job["reviewedDatabaseInitialization"] = {"scope": scope, "receipt": str(path)}
            return

        multiple = "databases" in review
        databases = review.get("databases") if multiple else [review.get("database")]
        if (not isinstance(databases, list) or not databases or (multiple and "database" in review)
                or any(not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9_.-]*\.sqlite", name)
                       or any(os.path.lexists(self.data / (name + suffix))
                              for suffix in ("", "-wal", "-shm", "-journal")) for name in databases)
                or len(set(databases)) != len(databases) or len(ddl_files) != len(databases)):
            raise DeployError(failure)
        declared = []
        for name in sorted(ddl_files):
            files = re.findall(r"""\bprivateDatabase\s*\(\s*\w+(?:\.\w+)*\s*,\s*["']([^"']+)["']\s*\)""", sources[name])
            calls = re.findall(r"\bprivateDatabase\s*\(", sources[name])
            if len(files) != len(calls) or (multiple and len(files) != 1):
                raise DeployError(failure)
            declared.extend(files)
        if declared and sorted(declared) != sorted(databases):
            raise DeployError(failure)
        approved = {"databases": databases} if multiple else {"database": databases[0]}
        job["reviewedDatabaseInitialization"] = {**approved, "receipt": str(path)}

    def compatible(self, job, old):
        self.check_initial_channels(job, old)
        env = old.get("EnvironmentVariables", {})
        baseline = env.get("CODEBRIDGE_RELEASE_COMMIT")
        if not baseline or ("WorkingDirectory" not in old and "ProgramArguments" in old):
            directory = launch_directory(old, "bridge")
            if not directory:
                raise DeployError("running source baseline unknown")
            if "WorkingDirectory" not in old:
                program = self.initial_program(old, directory)
                if baseline and baseline != program["commit"]:
                    raise DeployError("running source baseline unknown: initial checkout has changed")
                job.setdefault("initialPrograms", {})["bridge"] = program
                baseline = program["commit"]
            else:
                baseline = self.a.command([self.c.get("gitPath", "/usr/bin/git"), "-C", directory, "rev-parse", "HEAD"]).decode().strip()
        source_baseline = self.c.get("sourceBaseline")
        if source_baseline is not None:
            if (not isinstance(source_baseline, dict) or set(source_baseline) != {"deployedCommit", "sourceCommit"}
                    or any(not isinstance(value, str) or not re.fullmatch(r"[0-9a-f]{40}", value)
                           for value in source_baseline.values())):
                raise DeployError("invalid source baseline mapping")
            # An operator may attest equivalent source after rebuilding repository history.
            # Keep the running release identity intact; only its comparison baseline changes.
            if baseline == source_baseline["deployedCommit"]:
                baseline = source_baseline["sourceCommit"]
                job["sourceBaseline"] = dict(source_baseline)
        changes = self.git("diff", "--name-only", baseline, job["commit"]).decode().splitlines()
        for name, config_key in (("scripts/host-deployer.py", "installedControllerHash"),
                                 ("scripts/install-host-deployer.mjs", "installerHash")):
            if name not in changes:
                continue
            installed_hash = self.c.get(config_key)
            if name == "scripts/host-deployer.py" and not installed_hash:
                installed_hash = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
            candidate = self.git("show", job["commit"] + ":" + name)
            if not installed_hash or hashlib.sha256(candidate).hexdigest() != installed_hash:
                raise DeployError("此版本修改了独立发布控制器或安装器，请先单独安装控制器；普通业务发布不会更新已安装的控制器。")
        # DDL that only disappears with a deleted file never touches a live database; only surviving files can migrate.
        deleted = self.git("diff", "--name-only", "--diff-filter=D", baseline, job["commit"]).decode().splitlines()
        patch = self.git("diff", "--unified=0", baseline, job["commit"], "--", "*.ts", "*.sql",
                         *(":(exclude)" + name for name in deleted)).decode()
        ddl = []
        current_file = None
        for line in patch.splitlines():
            if line.startswith("+++ b/"):
                current_file = line[6:]
            elif line.startswith(("+", "-")) and not line.startswith(("+++", "---")) and re.search(r"\b(CREATE|ALTER|DROP)\s+TABLE\b", line, re.I):
                ddl.append((current_file, line))
        if ddl:
            self.review_schema_change(job, baseline, changes, ddl)
        self.require_task_features(job.get("app"))
        bridge_only = ("apps/bridge/", "apps/web/", "packages/channel-feishu/", "packages/run-executor/",
                       "packages/session-coordinator/", "packages/work-items/", "docs/", "scripts/")
        job["restartRunner"] = any(not (name.endswith(".md") or name.startswith(bridge_only))
                                   or name.endswith("package.json") for name in changes)
        if self.c.get("runnerPlist"):
            runner = plistlib.loads(Path(self.c["runnerPlist"]).read_bytes())
            args = runner.get("ProgramArguments", [])
            if "WorkingDirectory" not in runner:
                original = launch_directory(runner, "runner")
                if not original:
                    raise DeployError("running Runner baseline unknown")
                job.setdefault("initialPrograms", {})["runner"] = self.initial_program(runner, original)
            directory = Path(runner.get("WorkingDirectory", "/")).resolve()
            releases = self.root / "releases"
            frozen = (directory.name == "app" and directory.parent.parent == releases
                      and len(args) >= 2 and Path(args[1]).resolve() == directory / "packages/runner-host/dist/cli.js")
            if not frozen:
                job["restartRunner"] = True
        if job.get("commandEvidence"):
            job["restartRunner"] = True
        if job["restartRunner"] and not self.c.get("runnerPlist"):
            raise DeployError("Runner restart requires runnerPlist configuration")
        self.require_runtime_readers(job.get("app"), None if job["restartRunner"] or not self.c.get("runnerPlist") else directory)

    def publish(self, job):
        switched = False
        try:
            if not job.get("manualRollback"):
                package_path = Path(job["app"]) / "package.json"
                package = json.loads(package_path.read_text()) if package_path.is_file() else {}
                if package.get("scripts", {}).get("check:codex-network"):
                    self.a.command([self.c["pnpmPath"], "run", "check:codex-network", "--config",
                                    str(self.data / "config.yaml")], cwd=job["app"])
                current = self.state["jobs"].get(self.state["current"], {})
                if current.get("commandEvidence") and package.get("codebridgeCommandProtocol") is None:
                    raise DeployError("candidate removes an installed command protocol")
                if package.get("codebridgeCommandProtocol") is not None:
                    prepared = job.get("commandEvidence")
                    app = Path(job["app"])
                    if self.hashes(app) != job["hashes"]:
                        raise DeployError("prepared release files changed")
                    if not prepared or self.command_evidence(app, package) != prepared:
                        raise DeployError("command protocol evidence missing or changed after preparation")
                    for field in ("codexProfiles", "claudeProfiles"):
                        old_profiles = current.get("commandEvidence", {}).get(field, {})
                        if not set(old_profiles).issubset(prepared.get(field, {})):
                            raise DeployError("candidate loses a verified ACP compaction profile")
            if not job.get("manualRollback"):
                current = self.state["jobs"].get(self.state["current"], {})
                observed = {}
                initial_slack = self.verify(current.get("id"), current.get("commit"), bootstrap=observed)
                if isinstance(initial_slack, bool):
                    job.update(observed, initialSlack=initial_slack)
                    self.check_initial_channels(job, plistlib.loads(Path(self.c["bridgePlist"]).read_bytes()))
            self.drain(job)
            with self.mutex:
                self.abort(job)
                manual_rollback = bool(job.get("manualRollback"))
                if manual_rollback:
                    self.change(job, "rolling_back")
            if manual_rollback:
                self.rollback(job)
                return
            with self.mutex:
                self.abort(job)
                app = Path(job["app"])
                if self.hashes(app) != job["hashes"]:
                    raise DeployError("prepared release files changed")
                plist_path = Path(self.c["bridgePlist"])
                old_bytes = plist_path.read_bytes()
                old = plistlib.loads(old_bytes)
                self.compatible(job, old)
                backup = self.root / "releases" / job["id"] / "previous.plist"
                atomic(backup, old_bytes, True)
                job["previousPlist"] = str(backup)
                job["previousReleaseId"] = self.state["current"]
                job["previousCommit"] = old.get("EnvironmentVariables", {}).get("CODEBRIDGE_RELEASE_COMMIT")
                if job["restartRunner"]:
                    runner_bytes = Path(self.c["runnerPlist"]).read_bytes()
                    runner_old = plistlib.loads(runner_bytes)
                    runner_backup = backup.with_name("previous-runner.plist")
                    atomic(runner_backup, runner_bytes, True)
                    job["previousRunnerPlist"] = str(runner_backup)
                    runner_new = dict(runner_old)
                    runner_args = runner_old.get("ProgramArguments", [])
                    if len(runner_args) < 2 or not (app / "packages/runner-host/dist/cli.js").is_file():
                        raise DeployError("Runner launch arguments or build output missing")
                    runner_new["ProgramArguments"] = [self.c["nodePath"], str(app / "packages/runner-host/dist/cli.js"), *runner_args[2:]]
                    runner_new["WorkingDirectory"] = str(app)
                    runner_new["EnvironmentVariables"] = dict(runner_old.get("EnvironmentVariables", {}), CODEBRIDGE_RELEASE_ID=job["id"], CODEBRIDGE_RELEASE_COMMIT=job["commit"])
                    runner_new["EnvironmentVariables"].pop("CODEBRIDGE_COMMAND_EVIDENCE", None)
                    if job.get("commandEvidence"):
                        runner_new["EnvironmentVariables"]["CODEBRIDGE_COMMAND_EVIDENCE"] = json.dumps(job["commandEvidence"], separators=(",", ":"))
                self.change(job, "switching")
                switched = True
                if job["restartRunner"]:
                    atomic(self.c["runnerPlist"], plistlib.dumps(runner_new), True)
                new = dict(old)
                new["ProgramArguments"] = [self.c["nodePath"], str(app / "apps/bridge/dist/cli.js"), "start", "--data-dir", str(self.data)]
                new["WorkingDirectory"] = str(app)
                new["EnvironmentVariables"] = dict(old.get("EnvironmentVariables", {}), CODEBRIDGE_RELEASE_ID=job["id"], CODEBRIDGE_RELEASE_COMMIT=job["commit"])
                atomic(plist_path, plistlib.dumps(new), True)
            if job.get("restartRunner"):
                self.restart("runner")
            self.restart()
            self.change(job, "verifying")
            self.verify(job["id"], job["commit"])
            if job.get("commandEvidence"):
                token = self.secret(self.c["runnerToken"])
                runner = self.a.http(self.c.get("runnerUrl", "http://127.0.0.1:19789").rstrip("/") + "/health", token)
                if (runner.get("releaseId") != job["id"] or runner.get("commit") != job["commit"]
                        or runner.get("commandProtocol") != job["commandEvidence"]["protocol"]):
                    raise DeployError("Runner command protocol or release identity mismatch")
            self.state["current"] = job["id"]
            self.change(job, "published")
            self.clear_maintenance()
            self.notify(job)
        except Exception as error:
            job["error"] = str(error) if isinstance(error, DeployError) else "publish failed"
            if switched:
                self.rollback(job)
            else:
                self.change(job, "cancelled" if job.get("cancelRequested") else "failed")
                self.clear_maintenance()
                self.notify(job)

    def health_status(self):
        probe_ready = False
        if self.c.get("codexUpgradeProbeHash"):
            try:
                self.codex_tools()
                probe_ready = True
            except (OSError, DeployError):
                # Do not advertise an unavailable optional tool. An installation
                # that previously offered it requires this health flag to pass.
                probe_ready = False
        with self.mutex:
            return {"ok": True, "active": any(j["state"] in self.ACTIVE for j in self.state["jobs"].values()),
                    "pid": os.getpid(), "currentReleaseId": self.state["current"], "codexUpgrade": probe_ready}

    def clear_maintenance(self, job=None):
        marker = self.root / "maintenance.json"
        if job and marker.exists() and json.loads(marker.read_text()).get("releaseId") != job["id"]:
            raise DeployError("maintenance belongs to another operation")
        marker.unlink(missing_ok=True)

    # The operator's login-specific probe is provisioned separately, never
    # loaded from the release being deployed or supplied by a chat request.
    def codex_tools(self):
        probe = self.root / "probe-codex-upgrade.mjs"
        mise = self.c.get("misePath")
        if (not mise or not Path(mise).is_absolute() or not Path(mise).is_file() or not os.access(mise, os.X_OK)
                or not self.c.get("runnerPlist")):
            raise DeployError("this host has no configured mise-managed Codex Runner")
        if (probe.is_symlink() or not probe.is_file() or probe.stat().st_uid != os.getuid()
                or probe.stat().st_mode & 0o022 or probe.stat().st_nlink != 1
                or hashlib.sha256(probe.read_bytes()).hexdigest() != self.c.get("codexUpgradeProbeHash")):
            raise DeployError("install the matching Codex upgrade probe with the controller")
        return mise, probe

    def check_codex_readers(self, job):
        if self.state.get("current") != job["applicationReleaseId"]:
            raise DeployError("application changed during the Codex upgrade")
        runner = plistlib.loads(Path(self.c["runnerPlist"]).read_bytes())
        directory = launch_directory(runner, "runner")
        if not directory:
            raise DeployError("cannot identify the running Runner")
        self.require_task_features(job["applicationApp"])
        self.require_runtime_readers(job["applicationApp"], directory)

    def codex_probe(self, job, cli, version, phase, expected=None):
        _, probe = self.codex_tools()
        job["stage"] = "codex-" + phase
        self.save()
        # Reject malformed output before retaining anything. A probe error
        # can contain local paths and diagnostic output from the provider.
        self.a.log_path = None
        raw = self.a.command(["/usr/bin/env", "MLINK_MEMORY=off", self.c["nodePath"], str(probe), phase,
                              str(self.root / "config.json"), job["applicationApp"], job["probeCwd"],
                              str(cli), version, json.dumps(expected)], timeout=600, owned_group=True)
        result = json.loads(raw)
        if (not isinstance(result, dict) or result.get("ok") is not True or result.get("phase") != phase
                or result.get("version") != version or result.get("text") != "OK" or result.get("tools") != 0
                or result.get("actualRunner") is not (phase == "postflight") or result.get("memory") != "off"
                or not result.get("model") or not result.get("effort") or not isinstance(result.get("files"), dict)
                or not all(re.fullmatch("[0-9a-f]{64}", str(result.get(k))) for k in ("accountHash", "nativeSha256"))):
            raise DeployError("Codex " + phase + " verification failed")
        evidence = {k: result[k] for k in ("ok", "phase", "version", "text", "tools", "actualRunner", "memory",
                                            "model", "effort", "files", "nativeSha256", "accountHash")}
        if phase == "preflight":
            previous = result.get("previous")
            if (not isinstance(previous, dict) or previous.get("version") != job["previousVersion"]
                    or not re.fullmatch("[0-9a-f]{64}", str(previous.get("nativeSha256")))):
                raise DeployError("original CLI missing from Codex verification")
            evidence["previous"] = {k: previous[k] for k in ("version", "nativeSha256")}
        elif not expected or any(evidence[k] != expected.get(k) for k in
                                 ("version", "model", "effort", "files", "accountHash", "nativeSha256")):
            raise DeployError("Codex installation did not match the verified candidate")
        job[phase + "Evidence"] = evidence
        job.setdefault("probeEvidence", []).append(evidence)
        self.save()
        return evidence

    def verify_codex(self, job, cli, version, expected):
        for file, digest in job["invariants"].items():
            if hashlib.sha256(Path(file).read_bytes()).hexdigest() != digest:
                raise DeployError("production configuration or mise selection changed: " + Path(file).name)
        self.verify(job["applicationReleaseId"], job["applicationCommit"])
        if self.pid("bridge") != job["bridgePid"]:
            raise DeployError("Bridge changed during the independent CLI upgrade")
        return self.codex_probe(job, cli, version, "postflight", expected)

    def upgrade_codex(self, job):
        switched = False
        try:
            mise, _ = self.codex_tools()
            self.check_codex_readers(job)
            plist = Path(self.c["runnerPlist"])
            runner_bytes = plist.read_bytes()
            runner = plistlib.loads(runner_bytes)
            cli = Path(runner["EnvironmentVariables"]["CODEX_PATH"])
            installed = json.loads(self.a.command(["/usr/bin/env", "MLINK_MEMORY=off", mise, "ls", "--json", "npm:@openai/codex"]))
            root = cli.parent.parent.resolve()
            roots = {Path(item["install_path"]).resolve() for item in installed if item.get("installed")}
            if not cli.is_absolute() or cli.name != "codex" or cli.parent.name != "bin" or root not in roots or root.parent.name != "npm-openai-codex":
                raise DeployError("actual Runner CODEX_PATH is not a supported mise Codex wrapper")
            latest = root.parent / "latest"
            if not latest.is_symlink() or latest.resolve() not in roots:
                raise DeployError("mise latest link has an unknown target")
            version = self.a.command(["/usr/bin/env", "MLINK_MEMORY=off", str(cli), "--version"]).decode().strip()
            match = re.fullmatch(r"codex-cli (\d+\.\d+\.\d+)", version)
            if not match:
                raise DeployError("could not read the original Codex CLI version")
            if tuple(map(int, job["targetVersion"].split("."))) <= tuple(map(int, match[1].split("."))):
                raise DeployError("target version must be newer than the actual Runner CLI")
            backup = self.root / "backups" / job["id"]
            backup.mkdir(parents=True, mode=0o700)
            work = self.root / "validation" / job["id"]
            candidate = work / "candidate"
            candidate.mkdir(parents=True, mode=0o700)
            (work / "empty").mkdir()
            original_plist = backup / "runner.plist"
            atomic(original_plist, runner_bytes, True)
            selections = [{key: item[key] for key in ("version", "requested_version", "source", "active") if key in item}
                          for item in installed if item.get("active")]
            atomic(backup / "mise-selection.json", selections)
            invariant_files = {str(self.data / "config.yaml"), *(item["source"]["path"] for item in installed if item.get("source", {}).get("type") == "mise.toml")}
            job.update(backupDir=str(backup), probeCwd=str(work / "empty"), workDir=str(work),
                       previousVersion=match[1], previousCodexPath=str(cli), latestPath=str(latest),
                       previousLatestTarget=os.readlink(latest), previousRunnerPlist=str(original_plist),
                       originalRunnerHash=hashlib.sha256(runner_bytes).hexdigest(),
                       invariants={file: hashlib.sha256(Path(file).read_bytes()).hexdigest() for file in invariant_files},
                       bridgePid=self.pid("bridge"), previousRunnerPid=self.pid("runner"))
            self.save()
            self.verify(job["applicationReleaseId"], job["applicationCommit"])
            self.abort(job)
            npm = str(Path(self.c["nodePath"]).with_name("npm"))
            atomic(candidate / "package.json", {"private": True, "dependencies": {
                "@openai/codex": job["targetVersion"],
                "@openai/codex-darwin-" + ("arm64" if os.uname().machine == "arm64" else "x64"):
                    "npm:@openai/codex@" + job["targetVersion"] + "-darwin-" + ("arm64" if os.uname().machine == "arm64" else "x64")}})
            job["stage"] = "codex-candidate-install"
            self.save()
            self.a.command(["/usr/bin/env", "MLINK_MEMORY=off", npm, "install", "--ignore-scripts", "--omit=optional",
                            "--no-audit", "--no-fund", "--prefer-offline", "--registry=https://registry.npmjs.org"],
                           cwd=candidate, timeout=900, owned_group=True, install_log=backup / "candidate-install.log")
            atomic(backup / "candidate-package-lock.json", (candidate / "package-lock.json").read_bytes(), True)
            evidence = self.codex_probe(job, candidate / "node_modules/.bin/codex", job["targetVersion"], "preflight")
            job["restoreEvidence"] = dict(evidence, version=job["previousVersion"], nativeSha256=evidence["previous"]["nativeSha256"])
            self.save()
            self.abort(job)
            self.verify(job["applicationReleaseId"], job["applicationCommit"])
            if (self.root / "maintenance.json").exists():
                raise DeployError("another maintenance is active")
            self.change(job, "draining")
            self.drain(job)
            self.abort(job)
            if plist.read_bytes() != runner_bytes or os.readlink(latest) != job["previousLatestTarget"]:
                raise DeployError("Runner wrapper or mise selection changed before switching")
            if json.loads((self.root / "maintenance.json").read_text()).get("releaseId") != job["id"]:
                raise DeployError("maintenance belongs to another operation")
            self.check_codex_readers(job)
            if self.pid("bridge") != job["bridgePid"] or self.pid("runner") != job["previousRunnerPid"]:
                raise DeployError("application process changed before switching")
            for file, digest in job["invariants"].items():
                if hashlib.sha256(Path(file).read_bytes()).hexdigest() != digest:
                    raise DeployError("configuration changed before switching")
            with self.mutex:
                self.abort(job)
                self.change(job, "switching")
                switched = True
            job["stage"] = "codex-mise-install"
            self.save()
            # Keep the controller lock held by mise if the controller exits during
            # installation. A recovered daemon must wait before restoring latest.
            self.a.command(["/usr/bin/env", "MLINK_MEMORY=off", "MISE_NPM_PACKAGE_MANAGER=npm",
                            "npm_config_ignore_scripts=true", "npm_config_prefer_offline=true",
                            "npm_config_registry=https://registry.npmjs.org", mise,
                            "install", "npm:@openai/codex@" + job["targetVersion"]], timeout=900,
                           owned_group=True, pass_fds=(self.lock_file.fileno(),), install_log=backup / "mise-install.log")
            new_cli = root.parent / job["targetVersion"] / "bin/codex"
            if not new_cli.is_file() or not os.access(new_cli, os.X_OK):
                raise DeployError("mise did not install the exact candidate wrapper")
            if (plist.read_bytes() != runner_bytes or not latest.is_symlink()
                    or new_cli.parent.parent.is_symlink() or latest.resolve() not in roots | {new_cli.parent.parent.resolve()}):
                raise DeployError("Runner or mise changed during installation")
            runner["EnvironmentVariables"]["CODEX_PATH"] = str(new_cli)
            new_bytes = plistlib.dumps(runner)
            job.update(newCodexPath=str(new_cli), newRunnerHash=hashlib.sha256(new_bytes).hexdigest())
            self.save()
            atomic(plist, new_bytes, True)
            self.restart("runner")
            if self.pid("runner") == job["previousRunnerPid"]:
                raise DeployError("Runner PID did not change")
            self.change(job, "verifying")
            self.verify_codex(job, new_cli, job["targetVersion"], evidence)
            with self.mutex:
                self.change(job, "published")
                self.clear_maintenance(job)
        except Exception as error:
            job["error"] = str(error) if isinstance(error, DeployError) else "Codex CLI upgrade failed: " + type(error).__name__
            if switched:
                self.rollback_codex(job)
            else:
                marker = self.root / "maintenance.json"
                try:
                    owned = marker.exists() and json.loads(marker.read_text()).get("releaseId") == job["id"]
                    if owned:
                        self.verify_codex(job, job["previousCodexPath"], job["previousVersion"], job["restoreEvidence"])
                    with self.mutex:
                        self.change(job, "cancelled" if job.get("cancelRequested") else "failed")
                        if owned:
                            self.clear_maintenance(job)
                except Exception as recovery:
                    job["error"] += "; old service verification failed: " + str(recovery)
                    self.change(job, "recovery_failed")
        finally:
            self.a.log_path = None
            if (job["state"] in ("published", "rolled_back", "failed", "cancelled")
                    and job.get("workDir") == str(self.root / "validation" / job["id"])):
                try:
                    check = subprocess.run(["/usr/sbin/lsof", "-t", "+D", job["workDir"]],
                                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15, check=False)
                    if check.returncode == 1 and not check.stdout and not check.stderr:
                        shutil.rmtree(job["workDir"])
                        job["temporaryFilesRemoved"] = True
                    else:
                        job["cleanupPending"] = "temporary probe directory still referenced or could not be checked"
                except (OSError, subprocess.TimeoutExpired) as error:
                    job["cleanupPending"] = type(error).__name__
                self.save()
            self.notify(job)

    def rollback_codex(self, job):
        try:
            self.change(job, "rolling_back")
            self.check_codex_readers(job)
            marker = self.root / "maintenance.json"
            if not marker.is_file() or json.loads(marker.read_text()).get("releaseId") != job["id"]:
                raise DeployError("maintenance ownership cannot be verified")
            backup = Path(job["previousRunnerPlist"])
            if (backup.is_symlink() or not backup.is_file()
                    or hashlib.sha256(backup.read_bytes()).hexdigest() != job["originalRunnerHash"]):
                raise DeployError("Runner backup unavailable or changed")
            latest = Path(job["latestPath"])
            target = latest.parent / job["targetVersion"]
            allowed = {(latest.parent / job["previousLatestTarget"]).resolve(), target.resolve()}
            if target.is_symlink() or not latest.is_symlink() or latest.resolve() not in allowed:
                raise DeployError("mise latest changed outside this upgrade; restore it from the recorded backup")
            plist = Path(self.c["runnerPlist"])
            digest = hashlib.sha256(plist.read_bytes()).hexdigest()
            if digest not in (job["originalRunnerHash"], job.get("newRunnerHash")):
                raise DeployError("Runner launch configuration changed outside this upgrade")
            temporary = latest.with_name("latest." + job["id"] + ".tmp")
            if temporary.is_symlink() and os.readlink(temporary) == job["previousLatestTarget"]:
                temporary.unlink()
            os.symlink(job["previousLatestTarget"], temporary)
            os.replace(temporary, latest)
            atomic(plist, backup.read_bytes(), True)
            self.restart("runner")
            self.verify_codex(job, job["previousCodexPath"], job["previousVersion"], job["restoreEvidence"])
            with self.mutex:
                self.change(job, "rolled_back")
                self.clear_maintenance(job)
        except Exception as error:
            job["error"] = job.get("error", "") + "; CLI recovery failed: " + str(error)
            self.change(job, "recovery_failed")
        self.notify(job)

    def rollback(self, job):
        try:
            self.require_rollback_readers(job)
        except Exception as error:
            marker = self.root / "maintenance.json"
            if not marker.exists():
                atomic(marker, {"releaseId": job["id"], "since": time.time()})
            detail = str(error) if isinstance(error, DeployError) else "cannot verify previous readers"
            job["error"] = "rollback blocked by reader compatibility; maintenance remains enabled: " + detail
            self.change(job, "recovery_failed")
            self.notify(job)
            return
        try:
            self.change(job, "rolling_back")
            atomic(self.c["bridgePlist"], Path(job["previousPlist"]).read_bytes(), True)
            if job.get("previousRunnerPlist"):
                atomic(self.c["runnerPlist"], Path(job["previousRunnerPlist"]).read_bytes(), True)
                self.restart("runner")
            self.restart()
            self.verify(job.get("previousReleaseId"), job.get("previousCommit"))
            self.state["current"] = job.get("previousReleaseId")
            self.change(job, "rolled_back")
            self.clear_maintenance()
        except Exception:
            job["error"] = "rollback health verification failed; maintenance remains enabled"
            self.change(job, "recovery_failed")
        self.notify(job)

    def recover(self):
        for job in self.state["jobs"].values():
            if job.get("kind") == "codex-cli":
                if job["state"] in ("switching", "verifying", "rolling_back"):
                    self.rollback_codex(job)
                elif job["state"] in ("preparing", "draining"):
                    marker = self.root / "maintenance.json"
                    try:
                        if marker.exists() and json.loads(marker.read_text()).get("releaseId") == job["id"]:
                            self.verify_codex(job, job["previousCodexPath"], job["previousVersion"], job["restoreEvidence"])
                            self.clear_maintenance(job)
                        job["error"] = "controller interrupted before CLI switching"
                        self.change(job, "failed")
                    except Exception as error:
                        job["error"] = "CLI recovery failed: " + type(error).__name__
                        self.change(job, "recovery_failed")
                continue
            if job["state"] in ("switching", "verifying", "rolling_back"):
                self.rollback(job)
            elif job["state"] in ("preparing", "draining"):
                self.change(job, "failed")
                job["error"] = "deployer interrupted before switching"
                self.clear_maintenance()
                self.notify(job)

        marker = self.root / "maintenance.json"
        if marker.exists():
            try:
                release_id = json.loads(marker.read_text()).get("releaseId")
                job = self.state["jobs"].get(release_id)
                if job and job["state"] in ("published", "rolled_back", "failed", "cancelled"):
                    if job.get("kind") == "codex-cli":
                        restored = job["state"] != "published"
                        self.verify_codex(job, job["previousCodexPath"] if restored else job["newCodexPath"],
                                          job["previousVersion"] if restored else job["targetVersion"],
                                          job["restoreEvidence"] if restored else job["preflightEvidence"])
                    elif job["state"] in ("failed", "cancelled"):
                        current = self.state["jobs"].get(self.state["current"], {})
                        expected_id, expected_commit = current.get("id"), current.get("commit")
                    else:
                        expected_id = job["id"] if job["state"] == "published" else job.get("previousReleaseId")
                        expected_commit = job.get("commit") if job["state"] == "published" else job.get("previousCommit")
                    if job.get("kind") != "codex-cli":
                        self.verify(expected_id, expected_commit)
                    self.clear_maintenance(job)
            except Exception:
                # Keep maintenance if reconciliation cannot prove the live version healthy.
                pass

        for job in self.state["jobs"].values():
            if job["state"] in ("prepared", "published", "rolled_back", "failed", "cancelled", "recovery_failed"):
                self.notify(job)

    def notify(self, job):
        with self.mutex:
            if job.get("operationSource") == "local" or not job.get("messageId"):
                return
            notification_id = str(uuid.uuid5(uuid.NAMESPACE_URL, job["id"] + ":" + job["state"]))
            if not any(n["id"] == notification_id for n in self.state["notifications"]):
                self.state["notifications"].append({"id": notification_id, "messageId": job["messageId"],
                    "text": "发布 " + job["id"] + "：" + MESSAGES.get(job["state"], job["state"]) + ("；" + job["error"] if job.get("error") else ""), "sent": False})
                self.save()

    def flush_notifications(self):
        feishu = self.c.get("feishu", {})
        if not feishu.get("appId") or not feishu.get("appSecret"):
            return
        domain = feishu.get("domain", "https://open.feishu.cn").rstrip("/")
        if domain not in ("https://open.feishu.cn", "https://open.larksuite.com"):
            return
        for notification in self.state["notifications"][:]:
            if notification["sent"]:
                continue
            try:
                result = self.a.http(domain + "/open-apis/auth/v3/tenant_access_token/internal", "", {
                    "app_id": feishu["appId"], "app_secret": self.secret(feishu["appSecret"])})
                if result.get("code") != 0 or not result.get("tenant_access_token"):
                    continue
                message_id = notification["messageId"]
                if not re.fullmatch(r"[A-Za-z0-9_-]+", message_id):
                    continue
                sent = self.a.http(domain + "/open-apis/im/v1/messages/" + message_id + "/reply", result["tenant_access_token"], {
                    "msg_type": "text", "content": json.dumps({"text": notification["text"]}, ensure_ascii=False), "uuid": notification["id"]})
                if sent.get("code") == 0:
                    with self.mutex:
                        notification["sent"] = True
                        self.save()
            except DeployError:
                pass


def notification_loop(deployer, stop):
    while not stop.is_set():
        try:
            deployer.flush_notifications()
        except Exception:
            # Delivery must never stop health checks or the durable release worker.
            pass
        stop.wait(10)


def local_peer_uid(connection):
    uid, gid = ctypes.c_uint32(), ctypes.c_uint32()
    getpeereid = ctypes.CDLL(None, use_errno=True).getpeereid
    if getpeereid(connection.fileno(), ctypes.byref(uid), ctypes.byref(gid)) != 0:
        raise PermissionError("could not verify local peer identity")
    return uid.value


def create_server(deployer, port=None, local_socket=None):
    class Handler(BaseHTTPRequestHandler):
        def setup(self):
            self.request.settimeout(10)
            super().setup()

        def log_message(self, *args):
            pass

        def reply(self, status, value):
            body = json.dumps(value, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def authorized(self):
            try:
                return hmac.compare_digest(self.headers.get("Authorization", ""), "Bearer " + deployer.secret(deployer.c["token"]))
            except DeployError:
                return False

        def do_GET(self):
            allowed = local_socket is None and self.authorized() and self.path == "/health"
            self.reply(200 if allowed else 403, deployer.health_status() if allowed else {"ok": False})

        def do_POST(self):
            if local_socket is None and not self.authorized():
                self.reply(403, {"message": "unauthorized", "state": "rejected"})
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if self.path != "/command" or length < 1 or length > 16384:
                    raise DeployError("invalid request")
                request = json.loads(self.rfile.read(length))
                if not isinstance(request, dict):
                    raise DeployError("invalid command")
                result = (deployer.command(request) if local_socket is None
                          else deployer.local_command(request, local_peer_uid(self.connection)))
                self.reply(200, result)
            except PermissionError as error:
                self.reply(403, {"message": str(error), "state": "rejected"})
            except Exception as error:
                self.reply(400, {"message": str(error) if isinstance(error, DeployError) else "invalid request", "state": "rejected"})

    if local_socket is None:
        return ThreadingHTTPServer(("127.0.0.1", port), Handler)

    class LocalServer(socketserver.ThreadingUnixStreamServer):
        daemon_threads = True

    local_socket = Path(local_socket)
    if local_socket.parent != deployer.root:
        raise DeployError("local release socket must be in the private deployer directory")
    try:
        existing = local_socket.lstat()
    except FileNotFoundError:
        pass
    else:
        if not stat.S_ISSOCK(existing.st_mode) or existing.st_uid != os.getuid():
            raise DeployError("refusing to replace an unexpected local release socket entry")
        local_socket.unlink()
    server = LocalServer(str(local_socket), Handler)
    try:
        local_socket.chmod(0o600)
        return server
    except OSError:
        server.server_close()
        local_socket.unlink(missing_ok=True)
        raise


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", default=str(Path.home() / ".codebridge/deployer/config.json"))
    args = parser.parse_args()
    deployer = Deployer(json.loads(Path(args.config).read_text()))
    server = create_server(deployer, port=deployer.c["port"])
    stop = threading.Event()
    local_server = None
    socket_path = deployer.root / "local.sock"
    try:
        if deployer.c.get("localEnabled") is True:
            local_server = create_server(deployer, local_socket=socket_path)
            threading.Thread(target=local_server.serve_forever, daemon=True).start()
        threading.Thread(target=notification_loop, args=(deployer, stop), daemon=True).start()
        server.serve_forever()
    finally:
        stop.set()
        server.server_close()
        if local_server is not None:
            local_server.shutdown()
            local_server.server_close()
            socket_path.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
