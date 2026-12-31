#!/usr/bin/env python3
"""Independent localhost deployment supervisor. Run with --config /absolute/config.json."""
import argparse
import contextlib
import copy
import ctypes
import datetime
import fcntl
import hashlib
import hmac
import http.client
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
import tempfile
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


class BridgeUnavailable(DeployError):
    """No usable transport to the candidate, distinct from a negative or mismatched acknowledgement."""


@contextlib.contextmanager
def measure(job, name):
    start = time.monotonic()
    try:
        yield
    finally:
        elapsed = round((time.monotonic() - start) * 1000)
        stages = job.setdefault("timingsMs", {})
        stages[name] = stages.get(name, 0) + elapsed


ACP_INSTANCE = "acp-instance-v1"
SLACK_DM = "slack-dm-v1"
PAIRED_BOTS = "paired-bots-v1"
WEB_ASSET = re.compile(r"assets/[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8,}\.[a-zA-Z0-9]+")
WEB_DIST = "apps/web/dist/"
GROUP_AGENT = "group-agent-v1"
GROUP_REVIEW = "group-review-v1"
SCOPED_GRANTS = "empty-temporary-agents-v2"
GRANT_MODULE = "apps/bridge/src/group-grants.ts"
GRANT_FIXTURE = "apps/bridge/src/catalog.test.ts"
GRANT_REVIEW_FILES = {
    GRANT_MODULE, GRANT_FIXTURE, "apps/bridge/src/group-policy-runtime.ts", "apps/bridge/src/cli.ts",
    "apps/bridge/src/session-api.ts", "apps/bridge/src/session-runtime-api.ts",
    "apps/bridge/src/management-api.ts", "apps/bridge/src/outbound-api.ts",
    "packages/channel-feishu/src/bridge.ts", "packages/channel-feishu/src/decision-card.ts",
    "packages/core/src/types.ts", "packages/runner-host/src/server.ts",
}
# Only these controller-owned definitions can be executed. Neither the receipt nor
# the candidate supplies SQL. The original spacing also preserves the schema hash.
GRANTS_V1 = """CREATE TABLE temporary_agents(
      appId TEXT NOT NULL, chatId TEXT NOT NULL, userId TEXT NOT NULL, grantedBy TEXT NOT NULL,
      expiresAt INTEGER NOT NULL, revokedAt INTEGER, grantId TEXT NOT NULL, senderName TEXT NOT NULL,
      PRIMARY KEY(appId,chatId,userId))"""
GRANTS_V2 = """CREATE TABLE temporary_agents(
        appId TEXT NOT NULL, chatId TEXT NOT NULL, userId TEXT NOT NULL, grantedBy TEXT NOT NULL,
        expiresAt INTEGER CHECK(expiresAt IS NULL OR (typeof(expiresAt)='integer' AND expiresAt BETWEEN 1 AND 9007199254740991)),
        revokedAt INTEGER, grantId TEXT NOT NULL, senderName TEXT NOT NULL,
        scope TEXT NOT NULL, topicId TEXT NOT NULL,
        CHECK((scope='chat' AND topicId='') OR (scope='topic' AND length(trim(topicId))>0)),
        PRIMARY KEY(appId,chatId,userId,scope,topicId))"""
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
    def web_file(self, port, name):
        # Only public, local static files. No auth headers, cfg requests, or redirects.
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=8)
        try:
            connection.request("GET", "/workbench/" + name, headers={"Cache-Control": "no-cache"})
            response = connection.getresponse()
            if response.status != 200:
                raise DeployError("Web asset probe failed")
            return (response.getheader("x-codebridge-runtime"), response.getheader("x-codebridge-web"),
                    hashlib.sha256(response.read()).hexdigest())
        except (OSError, http.client.HTTPException):
            raise DeployError("Web asset unavailable") from None
        finally:
            connection.close()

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
            unreachable = (error.code >= 500 if isinstance(error, urllib.error.HTTPError)
                           else isinstance(error, (OSError, http.client.HTTPException)))
            failure = BridgeUnavailable if endpoint.path == "/deploy/readiness" and unreachable else DeployError
            raise failure("HTTP verification or notification failed: " + target + " (" + reason + ")") from None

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
        self._web_reserve = self._backend_reserve = None
        self._closing = False
        self.state_path = self.root / "state.json"
        self.state = json.loads(self.state_path.read_text()) if self.state_path.exists() else {
            "jobs": {}, "messages": {}, "current": None, "notifications": []}
        if recover:
            self.recover()
            for name in list(self.state.get("webReserves", {})):
                self.retire_web_reserve(self.root / name)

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
                selected = self.selected_id()
                current = self.state["jobs"].get(selected)
                bridge = self.state["jobs"].get(self.state["current"], {})
                job = self.state["jobs"].get(release_id) if release_id else latest or current
                if release_id and job is None:
                    raise DeployError("release not found")
                result = {"state": job["state"] if job else "none",
                        "releaseId": job["id"] if job else None, "commit": job.get("commit") if job else None,
                        "stage": job.get("stage") if job else None, "error": job.get("error") if job else None,
                        "currentReleaseId": selected, "currentCommit": current.get("commit") if current else None,
                        "bridgeReleaseId": self.state["current"], "webReleaseId": selected,
                        "runnerReleaseId": bridge.get("runnerReleaseId"),
                        "runnerCommit": bridge.get("runnerCommit")}
                if job and job.get("kind") == "codex-cli":
                    result.update(kind="codex-cli", targetVersion=job["targetVersion"], previousVersion=job.get("previousVersion"))
                if job:
                    result.update(self.release_metrics(job))
                return result
        if peer_uid != 0:
            raise PermissionError("local release changes require macOS administrator authorization")
        if action not in ("prepare", "prepare-only", "activate", "cancel", "rollback", "upgrade-codex"):
            raise DeployError("unknown local deployment action")
        request_id = request.get("requestId")
        if not isinstance(request_id, str) or not re.fullmatch(r"[0-9a-f]{32}", request_id):
            raise DeployError("local request id is required")
        if action == "activate":
            if not isinstance(request.get("releaseId"), str) or not request["releaseId"]:
                raise DeployError("prepared release id required")
            request = {"action":"publish", "releaseId":request["releaseId"]}
        if action in ("prepare", "prepare-only"):
            ref = request.get("ref")
            if not isinstance(ref, str) or not re.fullmatch(r"(?:[0-9a-f]{40}|[0-9a-f]{64})", ref):
                raise DeployError("local publish requires an exact commit hash")
            request = {"action": "prepare", "ref": ref, "publishAfterPrepare": action == "prepare"}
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
                    job = job or self.state["jobs"].get(self.selected_id())
                    if (not job or job["id"] != self.selected_id()
                            or not (job.get("previousPlist") or (job.get("lane") == "web" and job.get("previousWebId")))):
                        raise DeployError("only the current release with a known previous version can roll back")
                    if job.get("lane") != "web":
                        self.require_rollback_readers(job)
                if not local:
                    job["messageId"] = identity["messageId"]
                    job["operationSource"] = "feishu"
                job.setdefault("acceptedAt", job["requestedAt"])
                job["requestedAt"] = time.time()
                if action == "publish":
                    job["activationAt"] = job["requestedAt"]
                if action == "rollback":
                    job["publishedMetrics"] = {k: job[k] for k in
                        ("acceptedAt", "preparedAt", "activationAt", "servingAt", "readyAt", "timingsMs") if k in job}
                    job.pop("activationAt", None)
                    job["rollbackAcceptedAt"] = job["requestedAt"]
                    job["timingsMs"] = {}
                    job.pop("servingAt", None)
                    job.pop("readyAt", None)
                job["manualRollback"] = action == "rollback"
                job["cancelRequested"] = False
                web_rollback = job["manualRollback"] and job.get("lane") == "web"
                job.update(state="rolling_back" if web_rollback else "draining", updatedAt=time.time())
                launch = self.publish
            if local:
                job["operationSource"] = "local"
                self.state.setdefault("localAudit", []).append({
                    "at": time.time(), "peerUid": identity["peerUid"], "serviceUid": os.getuid(),
                    "requestId": identity["requestId"],
                    "action": "publish" if action == "prepare" and request.get("publishAfterPrepare") else action,
                    **({"targetVersion": job["targetVersion"]} if job.get("kind") == "codex-cli" else {}),
                    "releaseId": job["id"], "commit": job.get("commit") or job.get("ref"),
                })
            result = {"message": MESSAGES.get(job["state"] if job else "none"),
                      "state": job["state"] if job else "none"}
            if job:
                result["releaseId"] = job["id"]
                if job.get("lane") == "web" and job["state"] == "draining":
                    result["message"] = "正在核对工作台资源，服务保持在线。"
                if action == "status":
                    result.update(self.release_metrics(job))
                    if job.get("observing") and job.get("servingAt") and job["state"] == "verifying":
                        result["message"] = "新版本已恢复接单，正在观察服务稳定性。"
                if action == "upgrade-codex":
                    result.update(kind="codex-cli", targetVersion=job["targetVersion"], message="已受理本机 Codex 升级，可用 status 查询进度。")
                elif local and action == "prepare" and request.get("publishAfterPrepare"):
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

    def selected_id(self):
        return self.state.get("webCurrent") or self.state["current"]

    def web_only_diff(self, baseline, commit):
        paths = self.git("diff", "--no-renames", "--name-only", "-z", baseline, commit, "--").decode().split("\0")
        # A deletion or rename out of the allowed tree must also be considered.
        return bool(paths[0]) and all(path == "apps/web/index.html" or
                                     path.startswith(("apps/web/src/", "apps/web/public/"))
                                     for path in paths if path)

    def plan_web(self, job, package):
        if package.get("codebridgeWebProtocol") != 1:
            return
        job["webProtocol"] = 1
        runtime = self.state["jobs"].get(self.state["current"], {})
        current = self.state["jobs"].get(self.selected_id(), {})
        if (runtime.get("state") != "published" or runtime.get("webProtocol") != 1
                or current.get("state") != "published"
                or not self.web_only_diff(current["commit"], job["commit"])):
            return
        # A custom directory, disabled Web or old host has no managed Web receipt.
        if not self.probe_web(current, runtime["id"], optional=True):
            return
        job.update(lane="web", runtimeId=runtime["id"], previousWebId=current["id"],
                   previousCommit=current["commit"], restartRunner=False)

    def probe_web(self, selected, runtime_id, *, optional=False):
        port = self.c.get("apiPort", 19790)
        files = selected["hashes"]
        try:
            runtime, served, digest = self.a.web_file(port, "")
        except DeployError:
            if optional and not self.state.get("webCurrent"):
                return False
            raise
        if optional and runtime is None and not self.state.get("webCurrent"):
            return False
        if (runtime != runtime_id or served != selected["id"]
                or digest != files.get(WEB_DIST + "index.html")):
            raise DeployError("Web release identity or entry mismatch")
        # Verify both entry points and an on-demand chunk through the live static route.
        assets = [f[len(WEB_DIST):] for f in sorted(files) if f.startswith(WEB_DIST)
                  and WEB_ASSET.fullmatch(f[len(WEB_DIST):])]
        entries = [s for s in assets if s.startswith("assets/index-") and s.endswith((".js", ".css"))]
        if not any(s.endswith(".js") for s in entries):
            raise DeployError("Web entry bundle missing")
        lazy = next((s for s in assets if s.endswith(".js") and s not in entries), None)
        for name in entries + ([lazy] if lazy else []):
            if self.a.web_file(port, name) != (runtime_id, served, files[WEB_DIST + name]):
                raise DeployError("Web asset mismatch")
        return True

    def retain_web(self, selected):
        app = self.root / "releases" / selected["id"] / "app"
        if str(app) != selected["app"] or app.resolve() != app:
            raise DeployError("invalid Web release path")
        directory = self.root / "web" / "assets"
        if directory.resolve() != directory:
            raise DeployError("invalid Web asset directory")
        dist = app / WEB_DIST
        expected_files = {file for file in selected["hashes"] if file.startswith(WEB_DIST)}
        if (not dist.is_dir() or dist.resolve() != dist or WEB_DIST + "index.html" not in expected_files
                or {f.relative_to(app).as_posix() for f in dist.rglob("*") if f.is_symlink() or f.is_file()} != expected_files):
            raise DeployError("Web inventory changed")
        for file, expected in selected["hashes"].items():
            if not file.startswith(WEB_DIST):
                continue
            path = app / file
            if path.resolve() != path or not path.is_file():
                raise DeployError("invalid Web artifact")
            data = path.read_bytes()
            if hashlib.sha256(data).hexdigest() != expected:
                raise DeployError("Web artifact changed")
            name = file[len(WEB_DIST):]
            if not WEB_ASSET.fullmatch(name):
                continue
            retained = directory / Path(name).name
            if os.path.lexists(retained):
                if retained.is_symlink() or not retained.is_file() or retained.read_bytes() != data:
                    raise DeployError("Web asset name collision")
            else:
                atomic(retained, data, True)

    def select_web(self, job, target):
        runtime = job["runtimeId"]
        if (runtime != self.state["current"] or self.selected_id() not in (job["id"], job["previousWebId"])
                or (target["id"] != runtime and target.get("runtimeId") != runtime)):
            raise DeployError("Web baseline changed")
        marker = self.root / "web" / (runtime + ".json")
        if marker.resolve() != marker:
            raise DeployError("invalid Web selection file")
        atomic(marker, {"runtimeId": runtime, "id": target["id"]})
        self.probe_web(target, runtime)
        if target["id"] == job["id"]:
            previous = self.state["jobs"][job["previousWebId"]]
            old_chunk = next((f for f in previous["hashes"] if f.startswith(WEB_DIST)
                              and f.endswith(".js") and f not in target["hashes"]
                              and WEB_ASSET.fullmatch(f[len(WEB_DIST):])), None)
            if old_chunk and self.a.web_file(self.c.get("apiPort", 19790), old_chunk[len(WEB_DIST):]) != (
                    runtime, target["id"], previous["hashes"][old_chunk]):
                raise DeployError("Previous Web asset unavailable")
        self.state["webCurrent"] = target["id"] if target["id"] != runtime else None

    def rollback_web(self, job):
        try:
            self.change(job, "rolling_back")
            previous = self.state["jobs"][job["previousWebId"]]
            self.retain_web(previous)
            self.select_web(job, previous)
            self.finish_release(job, "rolled_back", maintenance=False)
        except Exception:
            job["error"] = "Web restore failed; verify the selected Web entry"
            self.change(job, "recovery_failed")
        self.notify(job)

    def publish_web(self, job):
        switched = False
        try:
            if job.get("manualRollback"):
                return self.rollback_web(job)
            if (self.state["current"] != job["runtimeId"] or self.selected_id() != job["previousWebId"]
                    or os.path.lexists(self.root / "maintenance.json")
                    or not self.web_only_diff(job["previousCommit"], job["commit"])):
                raise DeployError("Web baseline changed; prepare again")
            previous = self.state["jobs"][job["previousWebId"]]
            with measure(job, "checkArtifacts"):
                self.probe_web(previous, job["runtimeId"])
                self.retain_web(previous)
                if self.hashes(Path(job["app"])) != job["hashes"]:
                    raise DeployError("prepared Web files changed")
            with self.mutex:
                self.abort(job)
                self.change(job, "switching")
                switched = True
            with measure(job, "switchAndProbeWeb"):
                self.retain_web(job)
                self.select_web(job, job)
            self.finish_release(job, "published", maintenance=False)
            self.notify(job)
        except Exception as error:
            job["error"] = str(error) if isinstance(error, DeployError) else "Web publish failed"
            if switched:
                self.rollback_web(job)
            else:
                self.change(job, "cancelled" if job.get("cancelRequested") else "failed")
                self.notify(job)

    @staticmethod
    def release_metrics(job):
        return {key: job[key] for key in ("acceptedAt", "preparedAt", "servingAt", "readyAt", "timingsMs", "buildCache", "lane",
                                          "testCoverage", "testCache", "dependencyCache", "nextWebCache", "observing",
                                          "publishedMetrics", "rollbackAcceptedAt", "activationAt", "validationReuse", "webBundleFrom", "nextBackendCache")
                if key in job}

    def finish_release(self, job, state, *, maintenance=True):
        # Persist the selected version before lifting maintenance, including on crash recovery.
        job.pop("observing", None)
        job["stage"] = state
        self.change(job, state)
        if maintenance:
            self.clear_maintenance(job)
        job["readyAt"] = time.time()
        if state == "published":
            job.setdefault("servingAt", job["readyAt"])
            job.setdefault("timingsMs", {}).setdefault("toServing", round(
                (job["servingAt"] - job.get("acceptedAt", job["requestedAt"])) * 1000))
            job["timingsMs"]["activationToServing"] = round((job["servingAt"] - job.get("activationAt", job.get("acceptedAt", job["requestedAt"]))) * 1000)
        start = job["requestedAt"] if job.get("manualRollback") else job.get("acceptedAt", job["requestedAt"])
        job.setdefault("timingsMs", {})["total"] = round((job["readyAt"] - start) * 1000)
        job["timingsMs"]["publish"] = round((job["readyAt"] - job.get("publishStartedAt", job["requestedAt"])) * 1000)
        self.save()

    def seed_build(self, job, app, package):
        """Reuse only compiled files from a verified, compatible release, never its live dependencies."""
        if package.get("scripts", {}).get("build") != "node scripts/build-workspace.mjs":
            return
        job["buildCache"] = "cold"
        # TypeScript rechecks the source contents. Protect the emitting graph, toolchain
        # and file inventory. Browser sources have no emitted TS artifacts; Vite always builds.
        key = hashlib.sha256()
        for field in ("nodePath", "pnpmPath"):
            binary = Path(self.c[field]).resolve()
            st = binary.stat()
            key.update(str((binary, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns)).encode())
        bundle = key.copy()
        for file in sorted(app.rglob("*")):
            if not file.is_file():
                continue
            name = file.relative_to(app).as_posix()
            if not name.startswith("apps/bridge/src/"):
                bundle.update(name.encode() + b"\0" + hashlib.sha256(file.read_bytes()).digest())
            if (name.startswith(("docs/", "apps/web/src/", "apps/web/public/"))
                    or name.endswith(".md") or name == "apps/web/index.html"):
                continue
            key.update(name.encode() + b"\0")
            if not re.fullmatch(r"(?:packages/[\w-]+|apps/bridge)/src/.+\.ts", name):
                key.update(hashlib.sha256(file.read_bytes()).digest())
        job["buildKey"] = key.hexdigest()
        job["bundleKey"] = bundle.hexdigest()
        baseline = self.selected_id() if job.get("lane") == "web" else self.state["current"]
        previous = self.state["jobs"].get(baseline)
        if (not previous or previous.get("state") != "published"
                or previous.get("buildKey") != job["buildKey"]):
            return
        old = self.root / "releases" / previous["id"] / "app"
        if str(old) != previous.get("app") or old.resolve() != old:
            return
        hashes = previous.get("hashes", {})
        compiled = {}
        for name, expected in hashes.items():
            if job.get("lane") == "web" and not name.startswith(("packages/core/", "apps/web/")):
                continue
            if name != "apps/web/tsconfig.tsbuildinfo" and not re.fullmatch(
                    r"(?:packages/[\w-]+|apps/bridge)/(?:dist/.+|tsconfig\.tsbuildinfo)", name):
                continue
            path = old / name
            if (".." in path.parts or path.resolve() != path or not path.is_file()
                    or os.path.lexists(app / name)):
                return
            data = path.read_bytes()
            if hashlib.sha256(data).hexdigest() != expected:
                return
            compiled[name] = data
        if not compiled or not any(name.endswith(".tsbuildinfo") for name in compiled):
            return
        for name, data in compiled.items():
            dest = app / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            with dest.open("xb") as f:
                f.write(data)
            if name.endswith(".tsbuildinfo"):
                # Commit times may go backwards. Always let TypeScript check source versions.
                os.utime(dest, (1, 1))
        job["buildCache"] = "verified"

    WEB_MODULES = ("node_modules", "apps/web/node_modules", "packages/core/node_modules")
    FROZEN_INSTALL = ("install", "--frozen-lockfile", "--prefer-offline", "--package-import-method=clone-or-copy")
    WEB_INSTALL = FROZEN_INSTALL + ("--filter", ".", "--filter", "@codebridge/web...")

    @staticmethod
    def dependency_stamp(base, *, validate_links=True):
        # This is a one-use, daemon-private install, never a running release or
        # a candidate's working tree. No application code runs in the reserve.
        # Detect replacement, writes (including restored mtimes) and new links.
        stamp = hashlib.sha256()
        def visit(directory, prefix=""):
            with os.scandir(directory) as stream:
                for entry in sorted(stream, key=lambda item: item.name):
                    meta = entry.stat(follow_symlinks=False)
                    if meta.st_uid != os.getuid():
                        raise DeployError("foreign dependency")
                    name = prefix + entry.name
                    stamp.update(str((name, meta.st_mode, meta.st_dev, meta.st_ino,
                                      meta.st_nlink, meta.st_size, meta.st_ctime_ns, meta.st_mtime_ns)).encode())
                    if stat.S_ISLNK(meta.st_mode):
                        link = os.readlink(entry.path)
                        if os.path.isabs(link) or (validate_links and base not in Path(entry.path).resolve().parents):
                            raise DeployError("external dependency link")
                        stamp.update(os.fsencode(link))
                    elif stat.S_ISDIR(meta.st_mode):
                        visit(entry.path, name + "/")
                    elif not stat.S_ISREG(meta.st_mode) or meta.st_nlink != 1:
                        raise DeployError("shared dependency file")
        visit(base)
        return stamp.digest()

    def retire_web_reserve(self, base):
        # A name alone is not ownership evidence. Never glob user directories
        # or follow a link, including after an unclean controller shutdown.
        if base.parent != self.root or not re.fullmatch(r"web-reserve-[a-z0-9_]{8,32}", base.name):
            return False
        with self.mutex:
            identity = self.state.get("webReserves", {}).get(base.name)
        if not identity:
            return False
        try:
            if os.path.lexists(base):
                meta = base.lstat()
                if (not stat.S_ISDIR(meta.st_mode) or meta.st_uid != os.getuid()
                        or meta.st_mode & 0o077 or identity != [meta.st_dev, meta.st_ino]):
                    return False
                shutil.rmtree(base)
            with self.mutex:
                self.state["webReserves"].pop(base.name, None)
                self.save()
            return True
        except OSError:
            return False  # Keep a failed cleanup registered for the next start.

    def close_web_reserve(self):
        with self.mutex:
            self._closing = True
            reserves = (self._web_reserve, self._backend_reserve)
            self._web_reserve = self._backend_reserve = None
        for reserve in reserves:
            if reserve:
                self.retire_web_reserve(reserve[0])

    def take_web_reserve(self, job, app, *, backend=False):
        job["dependencyCache"] = "cold"
        with self.mutex:
            if backend:
                reserve, self._backend_reserve = self._backend_reserve, None
            else:
                reserve, self._web_reserve = self._web_reserve, None
        if not reserve:
            return
        base, issuer, key, stamp = reserve
        try:
            if issuer != (self.state["current"] if backend else job["previousWebId"]) or key != job["buildKey"]:
                return
            try:
                modules = self.WEB_MODULES
                if backend:
                    modules = ["node_modules", *(str(p.relative_to(base)) for directory in ("apps", "packages")
                                               for p in (base / directory).glob("*/node_modules"))]
                if (base.resolve() != base or self.dependency_stamp(base, validate_links=False) != stamp
                        or any(not (base / rel).is_dir() or os.path.lexists(app / rel) for rel in modules)):
                    job["dependencyCache"] = "invalidated"
                    return
            except (DeployError, OSError, RuntimeError):
                job["dependencyCache"] = "invalidated"
                return
            # Move, never link. The candidate must still pass a frozen pnpm
            # install to regenerate command wrappers for its own absolute path.
            for rel in modules:
                os.rename(base / rel, app / rel)
            job["dependencyCache"] = "private"
        finally:
            if not self.retire_web_reserve(base):
                job["dependencyCleanup"] = "deferred"

    def reserve_next_web_install(self, job, *, backend=False):
        if job.get("state") != "published" or not job.get("webInstall") or not job.get("buildKey"):
            return
        start = time.monotonic()
        slot = old = None
        outcome = "unmanaged"
        try:
            app = Path(job["app"])
            if not backend and job.get("lane") != "web" and not self.probe_web(job, job["id"], optional=True):
                return
            slot = base = Path(tempfile.mkdtemp(prefix="web-reserve-", dir=self.root))
            meta = base.lstat()
            with self.mutex:
                self.state.setdefault("webReserves", {})[base.name] = [meta.st_dev, meta.st_ino]
                self.save()
            for name, digest in job["hashes"].items():
                if not re.fullmatch(r"(?:(?:apps|packages)/[\w-]+/)?package\.json|pnpm-(?:lock|workspace)\.yaml", name):
                    continue
                raw = (app / name).read_bytes()
                if hashlib.sha256(raw).hexdigest() != digest:
                    raise DeployError("changed workspace manifest")
                target = base / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(raw)
            # No missing packages may be fetched and no repository hooks or
            # lifecycle commands may run while preparing a future candidate.
            adapter = copy.copy(self.a)
            adapter.log_path = None
            install = self.FROZEN_INSTALL if backend else self.WEB_INSTALL
            adapter.command([self.c["pnpmPath"], *install, "--offline", "--ignore-scripts",
                             "--ignore-pnpmfile"], cwd=str(base))
            if not all((base / rel).is_dir() for rel in self.WEB_MODULES):
                raise DeployError("incomplete Web dependencies")
            stamp = self.dependency_stamp(base)
            with self.mutex:
                if (not self._closing and self.selected_id() == job["id"] and job["state"] == "published"
                        and not any(j["state"] in self.ACTIVE for j in self.state["jobs"].values())):
                    new = (slot, job["id"], job["buildKey"], stamp)
                    if backend:
                        old, self._backend_reserve = self._backend_reserve, new
                    else:
                        old, self._web_reserve = self._web_reserve, new
                    slot = None
                    outcome = "ready"
                else:
                    outcome = "superseded"
        except Exception as error:
            # Warming a future release is optional. Its failure cannot enter
            # this release's rollback path or invalidate a published version.
            outcome = "unavailable:" + type(error).__name__
        finally:
            for unused in (slot, old[0] if old else None):
                if unused and not self.retire_web_reserve(unused):
                    outcome = "cleanup_failed"
            with self.mutex:
                if job["state"] == "published" and not job.get("manualRollback"):
                    label = "nextBackend" if backend else "nextWeb"
                    job[label + "Cache"] = outcome
                    job.setdefault("timingsMs", {})[label + "Install"] = round((time.monotonic() - start) * 1000)
                    try:
                        self.save()
                    except OSError:
                        job[label + "Cache"] = "metrics_unsaved"

    def seed_web_bundle(self, job, app):
        previous = self.state["jobs"].get(self.selected_id(), {})
        if (job.get("buildCache") != "verified" or not job.get("bundleKey")
                or previous.get("bundleKey") != job["bundleKey"]
                or previous.get("state") != "published" or previous.get("test") != "passed"):
            return False
        origin = self.root / "releases" / previous["id"] / "app"
        if origin.resolve() != origin or str(origin) != previous.get("app") or os.path.lexists(app / WEB_DIST):
            return False
        expected = {k:v for k,v in previous["hashes"].items() if k.startswith(WEB_DIST)}
        if WEB_DIST + "index.html" not in expected:
            return False
        data = {}
        for name, digest in expected.items():
            path = origin / name
            if ".." in path.parts or path.resolve() != path or not path.is_file():
                return False
            data[name] = path.read_bytes()
            if hashlib.sha256(data[name]).hexdigest() != digest:
                return False
        for name, content in data.items():
            target = app / name
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open("xb") as stream:
                stream.write(content)
        job["webBundleFrom"] = previous["id"]
        return True

    def previous_web_tests(self, job):
        """Trust only the last published Web suite from the same validated toolchain."""
        prior = self.state["jobs"].get(job.get("previousWebId"), {})
        if (job.get("buildCache") != "verified" or prior.get("buildKey") != job.get("buildKey")
                or prior.get("state") != "published" or prior.get("test") != "passed"
                or not prior.get("webReceiptHash") or prior.get("id") != self.selected_id()):
            return {}
        receipt = self.root / "releases" / prior["id"] / "web-verified.json"
        try:
            if receipt.resolve() != receipt or not receipt.is_file() or receipt.stat().st_size > 1_000_000:
                return {}
            content = receipt.read_bytes()
            if hashlib.sha256(content).hexdigest() != prior["webReceiptHash"]:
                return {}
            data = json.loads(content)
            if isinstance(data, dict) and isinstance(data.get("fingerprints"), dict):
                return {"suite": data.get("suite"), "fingerprints": data["fingerprints"]}
        except (ValueError, OSError, RuntimeError):
            return {}
        return {}

    def check_web_tests(self, job, app, previous):
        file = app.parent / "web-verified.json"
        if not file.is_file() or file.resolve() != file or file.stat().st_size > 1_000_000:
            raise DeployError("Web test receipt missing")
        raw = file.read_bytes()
        data = json.loads(raw)
        tests = {p.relative_to(app).as_posix() for p in (app / "apps/web/src").rglob("*.test.*")
                 if p.is_file() and p.suffix in (".ts", ".tsx")}
        inputs, ran = data.get("fingerprints"), data.get("selected")
        if (not isinstance(inputs, dict) or not isinstance(ran, list) or not ran or set(inputs) != tests
                or not set(ran).issubset(tests) or len(set(ran)) != len(ran)
                or not re.fullmatch("[0-9a-f]{64}", data.get("suite", ""))
                or type(data.get("assertions")) is not int or data["assertions"] < len(ran)
                or type(data.get("elapsedMs")) is not int or data["elapsedMs"] < 0):
            raise DeployError("invalid Web test receipt")
        for name in tests.difference(ran):
            key = inputs[name]
            if (not isinstance(key, str) or not re.fullmatch("[0-9a-f]{64}", key)
                    or previous.get("suite") != data["suite"] or previous["fingerprints"].get(name) != key):
                raise DeployError("unverified Web test reuse")
        job["webReceiptHash"] = hashlib.sha256(raw).hexdigest()
        job["testCoverage"] = dict(totalFiles=len(tests), executedFiles=len(ran), reusedFiles=len(tests)-len(ran),
                                   executedAssertions=data["assertions"])
        job["testCache"] = "verified" if len(ran) < len(tests) else "cold"
        job["timingsMs"]["test"] = data["elapsedMs"]  # Nested in build, never add these two durations.

    def bridge_checks(self, job, app, files):
        prior = self.state["jobs"].get(self.state["current"], {})
        if (not job.get("webBundleFrom") or prior.get("state") != "published"
                or prior.get("test") != "passed" or prior.get("backendSuite") != job["backendSuite"]
                or not prior.get("completeSuite")):
            return []
        changed = [f for f in files if prior["hashes"].get(f) != files[f]]
        if not changed or any(not f.startswith("apps/bridge/src/") or f.endswith(".test.ts") for f in changed):
            return []
        plan = app.parent / "bridge-input.json"
        atomic(plan, dict(changes=changed, files=list(files)))
        try:
            chosen = json.loads(self.a.command([self.c["nodePath"], "scripts/bridge-release-checks.mjs",
                                                str(plan)], cwd=str(app), timeout=30))
            if isinstance(chosen, list) and chosen and all(name in files and name.endswith(".test.ts") for name in chosen):
                return chosen
        except (DeployError, ValueError, TypeError):
            job["testCache"] = "plan_unavailable"
        return []

    def verification_inputs(self):
        # An immediate prepare+publish can share the checks in this call only.
        # A later publish always revalidates the network receipt and live profiles.
        result = []
        for name in ("config.yaml", "codex-network-acceptance.json"):
            file = self.data / name
            if file.is_symlink():
                raise DeployError("unexpected verification input link")
            result.append(hashlib.sha256(file.read_bytes()).digest() if file.exists() else None)
        return tuple(result)

    def validation_key(self, job):
        if not job.get("backendSuite") or not (self.data / "config.yaml").is_file():
            return None
        try:
            inputs = self.verification_inputs()
            binaries = [self.c["nodePath"], self.c["pnpmPath"]]
            if self.c.get("runnerPlist"):
                binaries.append(self.c["runnerPlist"])
            for command, *args in self.runtime_config()["binaries"]:
                # Package launchers and relative paths can resolve a different
                # program between prepare and publish. Always probe them again.
                if not command or Path(command).name in ("npx", "pnpm", "npm", "bunx"):
                    return None
                binaries.extend([command, *args])
            h = hashlib.sha256(json.dumps([job["id"], job["commit"], job["buildKey"],
                                           self.state.get("current")], sort_keys=True).encode())
            for value in inputs:
                h.update(value or b"missing")
            for name in binaries:
                path = Path(name)
                if not path.is_absolute() or not path.is_file():
                    return None
                h.update(os.fsencode(path.resolve()) + b"\\0")
                h.update(hashlib.sha256(path.read_bytes()).digest())
            return h.hexdigest() if self.verification_inputs() == inputs else None
        except (OSError, KeyError, ValueError, TypeError, DeployError, subprocess.SubprocessError):
            return None

    @staticmethod
    def receipt_key(job):
        return hashlib.sha256(json.dumps([job["hashes"], job.get("commandEvidence")], sort_keys=True).encode()).hexdigest()

    def prepare(self, job):
        try:
            job.setdefault("acceptedAt", job["requestedAt"])
            job["lane"] = "full"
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
            with measure(job, "archive"):
                archive = self.git("archive", "--format=tar", commit)
            with measure(job, "extract"), tarfile.open(fileobj=io.BytesIO(archive)) as tar:
                for member in tar.getmembers():
                    destination = (app / member.name).resolve()
                    if app not in destination.parents or member.issym() or member.islnk() or not (member.isfile() or member.isdir()):
                        raise DeployError("unsafe archive entry")
                tar.extractall(app)
            job.update(commit=commit, app=str(app))
            package = json.loads((app / "package.json").read_text())
            if package.get("codebridgeMaintenanceAck") == 1:
                job["maintenanceProtocol"] = 1
            if package.get("codebridgeRunnerReceipt") == 1:
                job["runnerProtocol"] = 1
            if not all(package.get("scripts", {}).get(k) for k in ("build", "test")):
                raise DeployError("release requires build and test scripts")
            if not (app / "pnpm-lock.yaml").is_file():
                raise DeployError("frozen lockfile missing")
            self.plan_web(job, package)
            sources = (self.hashes(app) if job["lane"] != "web" and package.get("codebridgeReleaseChecks") == 1 else {})
            with measure(job, "cache"):
                self.seed_build(job, app, package)
            scripts = package["scripts"]
            web = job["lane"] == "web"
            fast = (package.get("codebridgeWebChecks") == 1 and scripts["build"] == "node scripts/build-workspace.mjs"
                    and scripts["test"] == "vitest run" and not any(scripts.get(k) for k in ("pretest", "posttest", "prebuild", "postbuild")))
            install = self.FROZEN_INSTALL if fast else ("install", "--frozen-lockfile")
            if (fast and job.get("webProtocol") == 1 and package.get("packageManager") == "pnpm@10.34.1"
                    and not any(os.path.lexists(app / name) for name in (".npmrc", ".pnpmfile.cjs", "patches"))):
                job["webInstall"] = True
            previous_tests = {}
            if web and fast:
                if job.get("webInstall"):
                    with measure(job, "dependencyCheck"):
                        self.take_web_reserve(job, app)
                previous_tests = self.previous_web_tests(job)
                atomic(app.parent / "web-input.json", previous_tests)
                checks = [self.WEB_INSTALL,
                          ("run", "build", "--web", "--verify-web", str(app.parent))]
            elif web:
                checks = [install, ("run", "build", "--web"), ("run", "test", "apps/web/src")]
            else:
                if job.get("webInstall") and package.get("codebridgeReleaseChecks") == 1:
                    job["backendInstall"] = True
                    with measure(job, "dependencyCheck"):
                        self.take_web_reserve(job, app, backend=True)
                test = ("run", "test", "--pool=threads", "--minWorkers=1", "--maxWorkers=4") if fast else ("run", "test")
                build = ("run", "build")
                if fast and package.get("codebridgeReleaseChecks") == 1 and self.seed_web_bundle(job, app):
                    build += ("--verified-web",)
                if fast and sources:
                    inventory = sorted(f for f in sources if re.fullmatch(r"(?:apps|packages|scripts)/.+\.test\.tsx?", f))
                    env = {k:os.environ.get(k) for k in ("LANG","TZ","LC_ALL","NODE_ENV","NODE_OPTIONS","CI")}
                    job["backendSuite"] = hashlib.sha256(json.dumps([job["buildKey"], inventory, env]).encode()).hexdigest()
                checks = [install, build, test]
                if scripts.get("check:codex-network"):
                    checks.append(("run", "check:codex-network", "--config", str(self.data / "config.yaml")))
            immediate = fast and not web and job["publishAfterPrepare"]
            checked = ticket = None
            for args in checks:
                self.abort(job)
                job["stage"] = "install" if args[0] == "install" else args[1]
                if job["stage"] == "test" and job.get("backendSuite"):
                    selected = self.bridge_checks(job, app, sources)
                    args += (*selected, "--reporter=default", "--reporter=json",
                             "--outputFile.json=" + str(app.parent / "bridge-results.json"))
                log_path = app.parent / (job["stage"] + ".log")
                atomic(log_path, b"", True)
                if not immediate and job["stage"] == "check:codex-network":
                    ticket = self.validation_key(job)
                if immediate and job["stage"] == "check:codex-network":
                    checked = self.verification_inputs()
                self.a.log_path = log_path
                self.save()
                try:
                    with measure(job, job["stage"]):
                        self.a.command([self.c["pnpmPath"], *args], cwd=str(app))
                finally:
                    self.a.log_path = None
            self.abort(job)
            if job.get("backendSuite"):
                report = json.loads((app.parent / "bridge-results.json").read_bytes())
                passed = {str(Path(row["name"]).relative_to(app)) for row in report["testResults"]
                          if row["status"] == "passed" and row["assertionResults"]
                          and all(a["status"] == "passed" for a in row["assertionResults"])}
                if not report["success"] or not inventory or passed != set(selected or inventory):
                    raise DeployError("incomplete backend test coverage")
                job["completeSuite"] = not selected
                job["testCoverage"] = dict(totalFiles=len(inventory), executedFiles=len(passed),
                                           reusedFiles=len(inventory)-len(passed), executedAssertions=report["numPassedTests"])
                job["testCache"] = "verified" if selected else "cold"
            if web and fast:
                self.check_web_tests(job, app, previous_tests)
            if web and not (app / WEB_DIST / "index.html").is_file():
                raise DeployError("Web build output missing")
            if not web and not (app / "apps/bridge/dist/cli.js").is_file():
                raise DeployError("Bridge build output missing")
            if not web and package.get("codebridgeCommandProtocol") is not None:
                job["stage"] = "command-protocol"
                if immediate and checked is None:
                    checked = self.verification_inputs()
                with measure(job, "protocol"):
                    job["commandEvidence"] = self.command_evidence(app, package)
            with measure(job, "seal"):
                job["hashes"] = self.hashes(app)
                if any(job["hashes"].get(name) != digest for name, digest in sources.items()):
                    raise DeployError("candidate source changed during preparation")
                if job.get("webBundleFrom"):
                    donor = self.state["jobs"][job["webBundleFrom"]]["hashes"]
                    if ({k:v for k,v in job["hashes"].items() if k.startswith(WEB_DIST)}
                            != {k:v for k,v in donor.items() if k.startswith(WEB_DIST)}):
                        raise DeployError("reused Web bundle changed")
            if ticket and self.validation_key(job) == ticket:
                job["validationReceipt"] = [ticket, self.receipt_key(job)]
            job["build"] = job["test"] = "passed"
            job["preparedAt"] = time.time()
            job["timingsMs"]["prepare"] = round((job["preparedAt"] - job["acceptedAt"]) * 1000)
            atomic(app.parent / "manifest.json", job)
            if job["publishAfterPrepare"]:
                # Reserve the existing worker without exposing a publishable gap.
                self.change(job, "draining")
                if checked is None:
                    self.publish(job)
                else:
                    self.publish(job, checked=checked)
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
        result = {}
        for directory, dirs, files in os.walk(app, followlinks=False):
            dirs[:] = [name for name in dirs if name != "node_modules"]
            for name in dirs + files:
                path = Path(directory) / name
                if path.is_symlink() and app not in path.resolve().parents:
                    raise DeployError("release contains an external symlink")
            for name in files:
                path = Path(directory) / name
                if path.is_file():
                    result[str(path.relative_to(app))] = hashlib.sha256(path.read_bytes()).hexdigest()
        return result

    def bridge_acknowledged(self, runtime, marker):
        url = "http://127.0.0.1:" + str(self.c.get("apiPort", 19790)) + "/deploy/readiness"
        result = self.a.http(url, self.secret(self.c["runnerToken"]))
        ack = result.get("maintenanceAck")
        if (result.get("ok") is not True or result.get("maintenance") is not True
                or result.get("releaseId") != runtime["id"] or result.get("commit") != runtime["commit"]
                or not isinstance(ack, dict) or ack.get("releaseId") != marker["releaseId"]
                or ack.get("nonce") != marker["nonce"] or not isinstance(ack.get("ready"), bool)):
            raise DeployError("Bridge did not acknowledge this maintenance window")
        return ack["ready"]

    def drain(self, job):
        runtime = self.state["jobs"].get(self.state["current"], {})
        acknowledged = runtime.get("maintenanceProtocol") == 1 and job.get("kind") != "codex-cli"
        marker = {"releaseId": job["id"], "since": job["requestedAt"]}
        if acknowledged:
            marker["nonce"] = uuid.uuid4().hex
            if job.get("observing"):
                marker["recovering"] = True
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
        if not acknowledged:
            self.a.sleep(max(3, self.c.get("ackGraceSec", 3)))
        deadline = time.monotonic() + self.c.get("drainTimeoutSec", 300)
        since = datetime.datetime.fromtimestamp(job["requestedAt"] - 120, datetime.timezone.utc).isoformat().replace("+00:00", "Z")
        unavailable_since = None
        while True:
            self.abort(job)
            ready = not acknowledged
            if acknowledged:
                try:
                    ready = self.bridge_acknowledged(runtime, marker)
                    unavailable_since = None
                except BridgeUnavailable:
                    if not job.get("observing"):
                        raise
                    # A crashed candidate cannot acknowledge its own rollback.
                    # Recheck throughout a legacy grace window and still require
                    # empty durable queues and a positive, idle Runner receipt.
                    if unavailable_since is None:
                        unavailable_since = time.monotonic()
                    ready = time.monotonic() - unavailable_since >= max(3, self.c.get("ackGraceSec", 3))
            # Read durable work *after* sealing ingress. A callback can have
            # handed its Run to SQLite just before the Bridge answered.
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
            if running == 0 and pending == 0 and ready:
                if not acknowledged and not job.get("commandEvidence") and job.get("kind") != "codex-cli":
                    return
                runner = self.runner_health()
                if acknowledged:
                    for key in ("activeCompactions", "activeRunRequests"):
                        if type(runner.get(key)) is not int or runner[key] < 0:
                            raise DeployError("Runner activity receipt missing")
                if (runner.get("ok") is True and runner.get("activeCompactions", 0) == 0
                        and runner.get("activeRunRequests", 0) == 0):
                    if acknowledged and json.loads((self.root / "maintenance.json").read_bytes()) != marker:
                        raise DeployError("maintenance window changed while draining")
                    return
            if time.monotonic() >= deadline:
                raise DeployError("drain timed out; no services were switched")
            self.a.sleep(0.2 if acknowledged and not running and not pending else 1)

    def service(self, kind="bridge"):
        return "gui/" + str(os.getuid()) + "/" + self.c.get(kind + "Label", "com.codebridge." + kind)

    def pid(self, kind="bridge"):
        try:
            output = self.a.command(["/bin/launchctl", "print", self.service(kind)], timeout=15).decode()
            match = re.search(r"\bpid = (\d+)", output)
            return match.group(1) if match and re.search(r"\bstate = running\b", output) else None
        except DeployError:
            return None

    def stop_service(self, kind):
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

    def bootstrap(self, kind):
        self.a.command(["/bin/launchctl", "bootstrap", "gui/" + str(os.getuid()), self.c[kind + "Plist"]], timeout=30)

    def restart(self, kind="bridge"):
        self.stop_service(kind)
        self.bootstrap(kind)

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

    def observe_serving_release(self, job):
        # First persist rollback intent. A crash after unlinking the marker must
        # drain the newly admitted work before attempting a rollback.
        file = self.root / "maintenance.json"
        marker = json.loads(file.read_bytes())
        if (marker.get("releaseId") != job["id"] or not marker.get("nonce")
                or not self.bridge_acknowledged(job, marker)):
            raise DeployError("candidate maintenance acknowledgement pending")
        self.verify_runner(job)
        with self.mutex:
            job.update(observing=True, stage="observing")
            self.state["current"] = job["id"]
            self.state["webCurrent"] = None
            self.save()
            self.clear_maintenance(job)
            job["servingAt"] = time.time()
            start = job.get("acceptedAt", job["requestedAt"])
            job.setdefault("timingsMs", {})["toServing"] = round((job["servingAt"] - start) * 1000)
            self.save()

    def verify(self, release_id=None, commit=None, *, bootstrap=None, snapshot=False, candidate=None):
        duration = 0 if snapshot else self.c.get("stabilitySec", 10)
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
                    if candidate and candidate.get("observing"):
                        raise DeployError("release processes changed during observation")
                    stable_since, previous_pid = time.monotonic(), pid
                elapsed = time.monotonic() - stable_since
                if candidate and duration > 2 and not candidate.get("observing") and elapsed >= 2:
                    self.observe_serving_release(candidate)
                    stable_since = time.monotonic()
                    deadline = max(deadline, stable_since + duration + 2)
                elif elapsed >= duration:
                    if bootstrap is not None:
                        bootstrap.update(observed)
                    return initial_slack
                last_error = "processes did not remain stable for " + str(duration) + " seconds"
            except DeployError as error:
                if candidate and candidate.get("observing"):
                    raise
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
            self._config_cache = None
            return {}
        if file.is_symlink() or not file.is_file():
            raise DeployError("runtime configuration is not a regular file")
        current = plistlib.loads(Path(self.c["bridgePlist"]).read_bytes())
        directory = launch_directory(current, "bridge")
        if not directory:
            raise DeployError("cannot identify active Bridge for runtime configuration")
        parser = Path(directory) / "packages/core/node_modules/yaml"
        # Parse exactly the bytes fingerprinted here. The installed YAML module
        # can change across releases even when config.yaml has not changed.
        source = file.read_bytes()
        key = (directory, parser.resolve(strict=True), hashlib.sha256((parser / "package.json").read_bytes()).digest(),
               hashlib.sha256(source).digest())
        cache = getattr(self, "_config_cache", None)
        if cache and cache[0] == key:
            return cache[1]
        self._config_cache = None
        script = """
          const doc = require(process.argv[1]).parse(require('node:fs').readFileSync(0, 'utf8')) ?? {};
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
            binaries:Object.values(doc.backends ?? {}).filter(b=>['claude-code','codex'].includes(b?.type))
              .map(b=>[b.acpCommand ?? null, ...(b.acpArgs ?? []).filter(x=>/[.][cm]?js$/.test(x))]),
            bots, legacy:Object.keys(doc.backends ?? {}), defaultAgent:doc.defaultAgent,
            slack:doc.slack?.enabled === true, slackAgent:doc.slack?.agentId
          }));
        """
        result = subprocess.run([self.c["nodePath"], "-e", script, str(parser)], input=source,
                                cwd=self.root, env={"PATH": "/usr/bin:/bin"},
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=10)
        config = json.loads(result.stdout)
        bots = config.get("bots", [])
        if (len(bots) > 32 or any(not BOT_CHANNEL.fullmatch(b["channel"]) for b in bots)
                or len({b["channel"].split("-", 2)[2] for b in bots}) != len(bots)):
            raise DeployError("invalid bot addresses")
        self._config_cache = (key, config)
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

        # Older readers would add group defaults back to restricted members.
        groups = self.data / "group-grants.sqlite"
        if groups.exists() or groups.is_symlink():
            with read_state(groups) as db:
                if columns(db, "grants"):
                    for (payload,) in db.execute("SELECT body FROM grants"):
                        policy = json.loads(payload)
                        if policy.get("agents"):
                            required.add(GROUP_AGENT)
                        if (any(key in policy for key in ("accessRequestDelivery", "requestableReads", "ownerWriteRequests", "readLeases"))
                                or any("expiresAt" in entry for grants in policy.get("userAllows", {}).values() for entry in grants)):
                            required.add(GROUP_REVIEW)
                if columns(db, "proposal_journal"):
                    for (payload,) in db.execute("SELECT body FROM proposal_journal"):
                        # Historical journals also contain bare state strings.
                        if any(isinstance(row, dict) and (row.get("accessReview") or (row.get("processing") or {}).get("direct"))
                               and row.get("state") in ("pending", "executing", "unknown", "verify_pending")
                               for row in json.loads(payload).values()):
                            required.add(GROUP_REVIEW)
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
        if "scopedGrants" in job:
            self.switch_scoped_grants(job, rollback=True, check_only=True)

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

    @staticmethod
    def scan_session_data(db, expected_hash):
        objects = db.execute("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").fetchall()
        expected = {("trigger", "cb_" + name) for name in
                    ("events_insert", "events_update", "runs_insert", "runs_update", "runs_delete")}
        expected.update({("index", "runs_missing_flow"), ("index", "session_turns_missing_kind"),
                         ("index", "session_block_flows")})
        if (db.execute("PRAGMA user_version").fetchone() != (1,)
                or not expected.issubset({row[:2] for row in objects})
                or hashlib.sha256(json.dumps(objects).encode()).hexdigest() != expected_hash
                or db.execute("PRAGMA quick_check").fetchone() != ("ok",)
                # Some SQLite versions skip CHECK constraints on a read-only connection.
                # Validate the repaired invariants on this one upgrade, never on each boot.
                or db.execute("""SELECT 1 FROM runs WHERE execution_kind IS NULL OR execution_kind NOT IN ('agent','flow')
                    OR (workflow_revision IS NOT NULL AND execution_kind IS NOT 'flow') LIMIT 1""").fetchone()
                or db.execute("""SELECT 1 FROM domain_events e LEFT JOIN runs r ON r.id=e.run_id
                    WHERE e.execution_kind IS NOT r.execution_kind LIMIT 1""").fetchone()
                or db.execute("""SELECT 1 FROM session_turns
                    WHERE json_extract(message_json,'$.executionKind') IS NULL LIMIT 1""").fetchone()):
            raise DeployError("session repair does not match reviewed schema")

    def session_preflight(self, job, stack):
        path = self.root / "reviews" / (job["commit"] + ".json")
        if not os.path.lexists(path):
            return None
        _, review = self.review_document(job["commit"])
        if review["scope"] != "applied-session-repair-v1":
            return None
        file = self.data / "orchestration.sqlite"
        identity = file.lstat()
        db = stack.enter_context(read_state(file))
        db.rollback()
        guard = dict(db=db, file=file, identity=identity, schema=review["schemaHash"])
        self.refresh_session_scan(guard)
        return guard

    def refresh_session_scan(self, guard, *, final=False):
        # data_version is local to one connection. Never compare two handles
        # or retain a read transaction during drain (it would pin a WAL snapshot).
        db = guard["db"]
        if not os.path.samestat(guard["identity"], guard["file"].lstat()):
            raise DeployError("session database replaced during verification")
        version = db.execute("PRAGMA data_version").fetchone()
        if guard.get("version") == version:
            if final:
                schema = db.execute("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").fetchall()
                if (hashlib.sha256(json.dumps(schema).encode()).hexdigest() != guard["schema"]
                        or db.execute("PRAGMA data_version").fetchone() != version):
                    raise DeployError("session schema changed at switch")
            return
        if final:
            raise DeployError("session data changed at switch; revalidate before retrying")
        db.execute("BEGIN")
        try:
            self.scan_session_data(db, guard["schema"])
        finally:
            db.rollback()
        # A concurrent commit invalidates this scan. After drain the caller
        # either gets a stable pass or aborts the switch.
        guard["version"] = version

    @staticmethod
    def grant_state(db, schema_hash):
        objects = db.execute("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").fetchall()
        tables = {name: sql for kind, name, sql in objects if kind == "table"}
        sql = tables.get("temporary_agents")
        if (sql not in (GRANTS_V1, GRANTS_V2) or "scoped_agents" in tables
                or not {"grants", "changes", "proposal_journal", "decisions"} <= tables.keys()
                or db.execute("""SELECT 1 FROM sqlite_master WHERE tbl_name='temporary_agents'
                                 AND type IN ('trigger','index') AND sql IS NOT NULL""").fetchone()):
            raise DeployError("unexpected group authorization schema")
        # The empty-table rebuild may change only its definition, never another object.
        normalized = [(kind, name, GRANTS_V1 if name == "temporary_agents" else statement)
                      for kind, name, statement in objects]
        if (hashlib.sha256(json.dumps(normalized).encode()).hexdigest() != schema_hash
                or db.execute("PRAGMA quick_check").fetchall() != [("ok",)]
                or db.execute("PRAGMA foreign_key_check").fetchone()
                or db.execute("SELECT 1 FROM temporary_agents LIMIT 1").fetchone()):
            raise DeployError("group schema changed, damaged or temporary grants not empty")
        proposals = []
        for app, body in db.execute("SELECT app,body FROM proposal_journal ORDER BY app"):
            rows = json.loads(body)
            if not isinstance(rows, dict):
                raise DeployError("invalid group approval journal")
            for key, row in sorted(rows.items()):
                if isinstance(row, dict) and "temporary" in row:
                    if row.get("state") not in ("verified", "failed"):
                        raise DeployError("unresolved temporary grant request")
                    proposals.append((app, key, row))
        decisions = db.execute("""SELECT app,chat,proposal,actor,decision,at FROM decisions
            WHERE decision GLOB 'temporary_*' OR decision GLOB 'trusted_*' ORDER BY app,chat,proposal""").fetchall()
        return sql, hashlib.sha256(json.dumps([proposals, decisions], sort_keys=True).encode()).hexdigest()

    def review_scoped_grants(self, job, review, sources, ddl):
        fixture = '+  db.exec("' + GRANTS_V1.replace("\n      ", "").replace(", ", ",") + '");'
        expected = [(GRANT_FIXTURE, fixture),
                    (GRANT_MODULE, "-    this.db.exec(`CREATE TABLE IF NOT EXISTS temporary_agents("),
                    (GRANT_MODULE, "+      this.db.exec(`CREATE TABLE scoped_agents("),
                    (GRANT_MODULE, '+        this.db.exec("DROP TABLE temporary_agents");'),
                    (GRANT_MODULE, '+      this.db.exec("ALTER TABLE scoped_agents RENAME TO temporary_agents");')]
        candidate = GRANTS_V2.replace("temporary_agents", "scoped_agents", 1)
        if sorted(ddl) != sorted(expected) or "this.db.exec(`" + candidate + "`)" not in sources[GRANT_MODULE]:
            raise DeployError("unexpected scoped grant migration")
        file = self.data / "group-grants.sqlite"
        self.check_approval_file(file, 0o077)
        with read_state(file) as db:
            version, decisions = self.grant_state(db, review.get("schemaHash"))
            if version != GRANTS_V1:
                raise DeployError("expected original temporary grant table")
        job["scopedGrants"] = {"schema": review["schemaHash"], "decisions": decisions}

    def grant_backup(self, job):
        return self.root / "backups" / job["id"] / "group-grants.sqlite"

    def backup_scoped_grants(self, job):
        proof = job["scopedGrants"]
        file = self.data / "group-grants.sqlite"
        backup = self.grant_backup(job)
        if backup.parent.parent.is_symlink():
            raise DeployError("unsafe grant backup directory")
        backup.parent.mkdir(parents=True, mode=0o700, exist_ok=False)
        self.check_approval_file(file, 0o077)
        # Apple SQLite can leave a stale -shm after converting the copy to DELETE.
        # Seal only the standalone copy after the last SQLite handle closes.
        with tempfile.TemporaryDirectory(dir=backup.parent) as stage:
            snapshot = Path(stage) / backup.name
            os.close(os.open(snapshot, os.O_WRONLY | os.O_EXCL | os.O_CREAT, 0o600))
            with read_state(file) as db, contextlib.closing(sqlite3.connect(snapshot)) as copy_db:
                identity = file.stat()
                proof["databaseId"] = [identity.st_dev, identity.st_ino]
                if self.grant_state(db, proof["schema"]) != (GRANTS_V1, proof["decisions"]):
                    raise DeployError("temporary grants changed before backup")
                db.backup(copy_db)
                if copy_db.execute("PRAGMA journal_mode=DELETE").fetchone() != ("delete",):
                    raise DeployError("cannot seal group grant backup")
            os.link(snapshot, backup)
        with backup.open("rb") as stream:
            os.fsync(stream.fileno())
            proof["backupHash"] = hashlib.sha256(stream.read()).hexdigest()
        for directory in (backup.parent, backup.parent.parent):
            fd = os.open(directory, os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        with read_state(backup) as db, contextlib.closing(sqlite3.connect(":memory:")) as restored:
            db.backup(restored)
            if self.grant_state(restored, proof["schema"]) != (GRANTS_V1, proof["decisions"]):
                raise DeployError("group grant backup could not be restored")

    def switch_scoped_grants(self, job, *, rollback=False, check_only=False):
        proof = job["scopedGrants"]
        backup = self.grant_backup(job)
        self.check_approval_file(backup, 0o077)
        if (backup.parent.is_symlink() or backup.parent.parent.is_symlink()
                or any(os.path.lexists(str(backup) + suffix) for suffix in ("-wal", "-shm", "-journal"))
                or hashlib.sha256(backup.read_bytes()).hexdigest() != proof["backupHash"]):
            raise DeployError("group grant backup changed")
        file = self.data / "group-grants.sqlite"
        self.check_approval_file(file, 0o077)
        mode = "ro" if check_only else "rw"
        with contextlib.closing(sqlite3.connect(file.as_uri() + "?mode=" + mode, uri=True)) as db, db:
            db.execute("PRAGMA trusted_schema=OFF")
            db.execute("BEGIN" if check_only else "BEGIN IMMEDIATE")
            identity = file.stat()
            if [identity.st_dev, identity.st_ino] != proof["databaseId"]:
                raise DeployError("group grant database replaced after backup")
            current, decisions = self.grant_state(db, proof["schema"])
            if decisions != proof["decisions"]:
                raise DeployError("grant decisions changed; reconcile before rollback")
            target = GRANTS_V1 if rollback else GRANTS_V2
            if check_only or (rollback and current == target):
                return
            if current == target:
                raise DeployError("unexpected grant migration state")
            # Never overwrite the rest of the live database from the snapshot.
            db.execute("DROP TABLE temporary_agents")
            db.execute(target)
            if self.grant_state(db, proof["schema"]) != (target, decisions):
                raise DeployError("grant migration verification failed")

    def review_schema_change(self, job, baseline, changes, ddl, guard=None):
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
        if scope == "applied-session-repair-v1":
            schema = "packages/work-items/src/session-schema.ts"
            if (ddl_files != {schema} or set(hashes) != {schema, "packages/work-items/src/index.ts",
                                                          "apps/bridge/src/session-runtime-migration.ts"}
                    or review.get("database") != "orchestration.sqlite"
                    or any(re.search(r"\b(?:TABLE|DROP|ALTER)\b", line, re.I) or not re.match(r"^\+\s*(CREATE (?:INDEX|TRIGGER) IF NOT EXISTS |"
                                        r'if \(!version\) database.exec\("PRAGMA user_version = 1"\);$)', line)
                           for _, line in ddl)):
                raise DeployError(failure)
        elif scope == SCOPED_GRANTS:
            if (review.get("database") != "group-grants.sqlite" or "databases" in review
                    or set(hashes) != GRANT_REVIEW_FILES or not set(hashes).issubset(changes)
                    or not re.fullmatch(r"[0-9a-f]{40}", job["commit"])
                    or self.git("rev-parse", job["commit"] + "^").decode().strip() != baseline):
                raise DeployError(failure)
        elif scope == "new-paired-journals-v1":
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
        if scope == "applied-session-repair-v1":
            if guard is None:
                with read_state(self.data / "orchestration.sqlite") as db:
                    self.scan_session_data(db, review.get("schemaHash"))
            else:
                if guard["schema"] != review.get("schemaHash"):
                    raise DeployError("session approval changed")
                self.refresh_session_scan(guard, final=True)
            job["appliedSessionRepairReview"] = str(path)
            return
        if scope == SCOPED_GRANTS:
            return self.review_scoped_grants(job, review, sources, ddl)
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

    def runner_health(self):
        url = self.c.get("runnerUrl", "http://127.0.0.1:19789").rstrip("/")
        return self.a.http(url + "/health", self.secret(self.c["runnerToken"]))

    def verify_runner(self, job):
        if not job.get("commandEvidence"):
            return
        runner = self.runner_health()
        if (runner.get("ok") is not True
                or runner.get("releaseId") != job.get("runnerReleaseId", job["id"])
                or runner.get("commit") != job.get("runnerCommit", job["commit"])
                or runner.get("commandProtocol") != job["commandEvidence"]["protocol"]
                or (job.get("runnerEvidenceDigest") and
                    runner.get("commandEvidenceDigest") != job["runnerEvidenceDigest"])):
            raise DeployError("Runner command protocol or release identity mismatch")

    def runner_launch_hash(self, runner):
        binary = Path(self.c["nodePath"]).resolve()
        info = binary.stat()
        identity = (binary, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
        return hashlib.sha256(plistlib.dumps(runner) + str(identity).encode()).hexdigest()

    def can_retain_runner(self, job, runner, directory):
        # Compare to the running Runner, which can predate several Bridge releases.
        env = runner.get("EnvironmentVariables", {})
        release = env.get("CODEBRIDGE_RELEASE_ID")
        commit = env.get("CODEBRIDGE_RELEASE_COMMIT")
        proof = env.get("CODEBRIDGE_COMMAND_EVIDENCE")
        current = self.state["jobs"].get(self.state["current"], {})
        installed = self.state["jobs"].get(release, {})
        if (not release or not commit or not isinstance(proof, str)
                or release != current.get("runnerReleaseId") or commit != current.get("runnerCommit")
                or installed.get("state") != "published" or installed.get("commit") != commit
                or installed.get("app") != str(directory) or directory != self.root / "releases" / release / "app"
                or installed.get("commandEvidence") != job["commandEvidence"]
                or installed.get("runnerConfigHash") != job["runnerConfigHash"]
                or runner["ProgramArguments"][0] != self.c["nodePath"]
                or installed.get("runnerLaunchHash") != self.runner_launch_hash(runner)
                or hashlib.sha256(proof.encode()).hexdigest() != job["runnerEvidenceDigest"]):
            return False
        try:
            paths = self.git("diff", "--no-renames", "--name-only", "-z", commit, job["commit"], "--").decode()
        except (DeployError, UnicodeDecodeError):
            # A previous Runner commit may be absent after a reviewed source history rebuild.
            # The primary Bridge diff and schema review are mandatory and already ran above.
            return False
        allowed = ("apps/bridge/src/", "apps/web/src/", "apps/web/public/", "docs/")
        if any(name and not (name.startswith(allowed) or name in (
                "apps/web/index.html", "CHANGELOG.md", "README.md", "README.zh-CN.md"))
               for name in paths.split("\0")):
            return False
        def assets(release_job):
            return {file: digest for file, digest in release_job.get("hashes", {}).items()
                    if file.startswith("packages/") and "/dist/" in file and file.endswith((".js", ".json"))}
        old = assets(installed)
        if "packages/runner-host/dist/cli.js" not in old or old != assets(job):
            return False
        for name, digest in old.items():
            path = directory / name
            if path.resolve() != path or not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != digest:
                return False
        live = self.runner_health()
        return (live.get("ok") is True and live.get("releaseId") == release and live.get("commit") == commit
                and live.get("commandProtocol") == job["commandEvidence"]["protocol"]
                and live.get("commandEvidenceDigest") == job["runnerEvidenceDigest"])

    def compatible(self, job, old, guard=None):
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
            elif line.startswith(("+", "-")) and not line.startswith(("+++", "---")):
                if (re.search(r"\b(CREATE|ALTER|DROP)\s+TABLE\b", line, re.I)
                        or (current_file == "packages/work-items/src/session-schema.ts"
                            and re.search(r"\b(?:(?:CREATE|DROP)\s+(?:UNIQUE\s+)?(?:INDEX|TRIGGER)\b|"
                                          r"PRAGMA\s+user_version\s*=)", line, re.I))):
                    ddl.append((current_file, line))
        if ddl:
            self.review_schema_change(job, baseline, changes, ddl, guard)
        self.require_task_features(job.get("app"))
        bridge_only = ("apps/bridge/", "apps/web/", "packages/channel-feishu/", "packages/run-executor/",
                       "packages/session-coordinator/", "packages/work-items/", "docs/", "scripts/")
        job["restartRunner"] = any(not (name.endswith(".md") or name.startswith(bridge_only))
                                   or name.endswith("package.json") for name in changes)
        frozen = False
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
            raw = json.dumps(job["commandEvidence"], separators=(",", ":"))
            cfg = self.data / "config.yaml"
            job["runnerConfigHash"] = hashlib.sha256(cfg.read_bytes()).hexdigest() if cfg.is_file() else "absent"
            if job.get("runnerProtocol") == 1:
                job["runnerEvidenceDigest"] = hashlib.sha256(raw.encode()).hexdigest()
            job["restartRunner"] = not (frozen and job.get("runnerEvidenceDigest")
                                         and self.can_retain_runner(job, runner, directory))
            if not job["restartRunner"]:
                job["lane"] = "bridge"
        if job["restartRunner"] and job.get("id"):
            job.update(runnerReleaseId=job["id"], runnerCommit=job["commit"])
        elif frozen:
            env = runner.get("EnvironmentVariables", {})
            job.update(runnerReleaseId=env.get("CODEBRIDGE_RELEASE_ID"), runnerCommit=env.get("CODEBRIDGE_RELEASE_COMMIT"))
        if job["restartRunner"] and not self.c.get("runnerPlist"):
            raise DeployError("Runner restart requires runnerPlist configuration")
        self.require_runtime_readers(job.get("app"), None if job["restartRunner"] or not self.c.get("runnerPlist") else directory)

    def publish(self, job, *, checked=None):
        job["publishStartedAt"] = time.time()
        if job.get("lane") == "web":
            self.publish_web(job)
            self.reserve_next_web_install(job)
            return
        stack = contextlib.ExitStack()
        guard = None
        switched = False
        try:
            if not job.get("manualRollback"):
                package_path = Path(job["app"]) / "package.json"
                package = json.loads(package_path.read_text()) if package_path.is_file() else {}
                app = Path(job["app"])
                current = self.state["jobs"].get(self.state["current"], {})
                if current.get("commandEvidence") and package.get("codebridgeCommandProtocol") is None:
                    raise DeployError("candidate removes an installed command protocol")
                cached = job.get("validationReceipt")
                age = time.time() - job.get("preparedAt", 0)
                if checked is None and cached and 0 <= age < 120:
                    key = self.validation_key(job)
                    if key and cached == [key, self.receipt_key(job)]:
                        checked = self.verification_inputs()
                        job["validationReuse"] = True
                if checked is not None and self.verification_inputs() != checked:
                    raise DeployError("verification inputs changed during preparation")
                if checked is None and (package.get("codebridgeCommandProtocol") is not None
                                        or package.get("scripts", {}).get("check:codex-network")):
                    with measure(job, "recheckArtifacts"):
                        if self.hashes(app) != job["hashes"]:
                            raise DeployError("prepared release files changed")
                if checked is None and package.get("scripts", {}).get("check:codex-network"):
                    with measure(job, "recheckNetwork"):
                        self.a.command([self.c["pnpmPath"], "run", "check:codex-network", "--config",
                                        str(self.data / "config.yaml")], cwd=job["app"])
                if package.get("codebridgeCommandProtocol") is not None:
                    prepared = job.get("commandEvidence")
                    with measure(job, "recheckProtocol"):
                        if not prepared or (checked is None and self.command_evidence(app, package) != prepared):
                            raise DeployError("command protocol evidence missing or changed after preparation")
                    for field in ("codexProfiles", "claudeProfiles"):
                        old_profiles = current.get("commandEvidence", {}).get(field, {})
                        if not set(old_profiles).issubset(prepared.get(field, {})):
                            raise DeployError("candidate loses a verified ACP compaction profile")
            if not job.get("manualRollback"):
                current = self.state["jobs"].get(self.state["current"], {})
                observed = {}
                with measure(job, "verifyPrevious"):
                    fast_ack = current.get("maintenanceProtocol") == 1 and job.get("maintenanceProtocol") == 1
                    initial_slack = self.verify(current.get("id"), current.get("commit"), bootstrap=observed,
                                                snapshot=fast_ack)
                if isinstance(initial_slack, bool):
                    job.update(observed, initialSlack=initial_slack)
                    self.check_initial_channels(job, plistlib.loads(Path(self.c["bridgePlist"]).read_bytes()))
                with measure(job, "preflightDatabase"):
                    guard = self.session_preflight(job, stack)
            with measure(job, "drain"):
                self.drain(job)
            if guard:
                with measure(job, "recheckDatabase"):
                    self.refresh_session_scan(guard)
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
                with measure(job, "checkArtifacts"):
                    if self.hashes(app) != job["hashes"]:
                        raise DeployError("prepared release files changed")
                    if checked is not None and self.verification_inputs() != checked:
                        raise DeployError("verification inputs changed while draining")
                    if job.get("validationReuse") and (not 0 <= time.time() - job["preparedAt"] < 120
                            or self.validation_key(job) != cached[0]):
                        raise DeployError("prepared validation expired or changed while draining")
                plist_path = Path(self.c["bridgePlist"])
                old_bytes = plist_path.read_bytes()
                old = plistlib.loads(old_bytes)
                with measure(job, "compatibility"):
                    if guard:
                        self.compatible(job, old, guard)
                    else:
                        self.compatible(job, old)
                backup = self.root / "releases" / job["id"] / "previous.plist"
                atomic(backup, old_bytes, True)
                job["previousPlist"] = str(backup)
                job["previousReleaseId"] = self.state["current"]
                job["previousWebId"] = self.state.get("webCurrent")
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
                    job["runnerLaunchHash"] = self.runner_launch_hash(runner_new)
                if "scopedGrants" in job:
                    self.backup_scoped_grants(job)
                self.change(job, "switching")
                switched = True
                if "scopedGrants" in job:
                    self.stop_service("bridge")
                    self.switch_scoped_grants(job)
                if job["restartRunner"]:
                    atomic(self.c["runnerPlist"], plistlib.dumps(runner_new), True)
                new = dict(old)
                new["ProgramArguments"] = [self.c["nodePath"], str(app / "apps/bridge/dist/cli.js"), "start", "--data-dir", str(self.data)]
                new["WorkingDirectory"] = str(app)
                new["EnvironmentVariables"] = dict(old.get("EnvironmentVariables", {}), CODEBRIDGE_RELEASE_ID=job["id"], CODEBRIDGE_RELEASE_COMMIT=job["commit"])
                if job.get("webProtocol") == 1:
                    new["EnvironmentVariables"]["CODEBRIDGE_WEB_ROOT"] = str(self.root)
                else:
                    new["EnvironmentVariables"].pop("CODEBRIDGE_WEB_ROOT", None)
                atomic(plist_path, plistlib.dumps(new), True)
            if job.get("restartRunner"):
                with measure(job, "restartRunner"):
                    self.restart("runner")
            with measure(job, "restartBridge"):
                if "scopedGrants" in job:
                    self.bootstrap("bridge")
                else:
                    self.restart()
            self.change(job, "verifying")
            with measure(job, "verifyCandidate"):
                self.verify(job["id"], job["commit"], candidate=job if fast_ack else None)
            self.verify_runner(job)
            with self.mutex:
                self.state["current"] = job["id"]
                self.state["webCurrent"] = None
                self.finish_release(job, "published", maintenance=not job.get("observing"))
            self.notify(job)
        except Exception as error:
            job["error"] = str(error) if isinstance(error, DeployError) else "publish failed"
            if switched:
                self.rollback(job)
            else:
                self.change(job, "cancelled" if job.get("cancelRequested") else "failed")
                self.clear_maintenance()
                self.notify(job)
        finally:
            stack.close()
        self.reserve_next_web_install(job)
        if job.get("backendInstall"):
            self.reserve_next_web_install(job, backend=True)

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
                    "pid": os.getpid(), "currentReleaseId": self.selected_id(), "codexUpgrade": probe_ready}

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
        if job.get("lane") == "web":
            return self.rollback_web(job)
        try:
            if job.get("observing"):
                marker = self.root / "maintenance.json"
                if os.path.lexists(marker) and (marker.is_symlink() or json.loads(marker.read_bytes()).get("releaseId") != job["id"]):
                    raise DeployError("maintenance belongs to another operation")
                with measure(job, "rollbackDrain"):
                    self.drain(job)
                job.pop("observing")
            self.require_rollback_readers(job)
        except Exception as error:
            marker = self.root / "maintenance.json"
            if not marker.exists():
                atomic(marker, {"releaseId": job["id"], "since": time.time()})
            detail = str(error) if isinstance(error, DeployError) else "cannot verify previous readers"
            reason = "pending work" if job.get("observing") else "reader compatibility"
            job["error"] = "rollback blocked by " + reason + "; maintenance remains enabled: " + detail
            self.change(job, "recovery_failed")
            self.notify(job)
            return
        try:
            self.change(job, "rolling_back")
            if "scopedGrants" in job:
                self.stop_service("bridge")
                self.switch_scoped_grants(job, rollback=True)
            atomic(self.c["bridgePlist"], Path(job["previousPlist"]).read_bytes(), True)
            if job.get("previousRunnerPlist"):
                atomic(self.c["runnerPlist"], Path(job["previousRunnerPlist"]).read_bytes(), True)
                self.restart("runner")
            if "scopedGrants" in job:
                self.bootstrap("bridge")
            else:
                self.restart()
            self.verify(job.get("previousReleaseId"), job.get("previousCommit"))
            self.verify_runner(self.state["jobs"].get(job.get("previousReleaseId"), {}))
            if job.get("previousWebId"):
                self.probe_web(self.state["jobs"][job["previousWebId"]], job["previousReleaseId"])
            self.state["current"] = job.get("previousReleaseId")
            self.state["webCurrent"] = job.get("previousWebId")
            self.finish_release(job, "rolled_back")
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
            elif (job["state"] == "draining" and job.get("manualRollback")
                  and job["id"] == self.selected_id()):
                if job.get("lane") == "web":
                    self.rollback_web(job)
                else:
                    # No plist changed yet. Preserve the serving version and let
                    # the reconciliation below verify any outstanding marker.
                    job["manualRollback"] = False
                    job.update(job.pop("publishedMetrics", {}))
                    job.pop("rollbackAcceptedAt", None)
                    job["error"] = "rollback interrupted before switching"
                    self.change(job, "published")
            elif job["state"] in ("preparing", "draining"):
                self.change(job, "failed")
                job["error"] = "deployer interrupted before switching"
                if job.get("lane") != "web":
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
                        self.verify_runner(self.state["jobs"].get(expected_id, {}))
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
        deployer.close_web_reserve()
        if local_server is not None:
            local_server.shutdown()
            local_server.server_close()
            socket_path.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
