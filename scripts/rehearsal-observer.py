"""Out-of-process observer for one isolated P0 session. No Bridge or Runner imports."""
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import time

DATABASES = {
    "group-grants.sqlite": ("grants", "proposal_journal", "decisions", "changes", "temporary_agents"),
    "catalog.sqlite": ("audit",),
    "orchestration.sqlite": ("work_items", "runs", "session_turns", "channel_turn_delivery",
                             "domain_events", "idempotency_responses", "run_attempts", "session_commands"),
    "agent-tasks.sqlite": ("agent_tasks", "agent_task_attempts", "agent_task_notices"),
    "approvals.sqlite": ("approvals",),
}
FILES = ("feishu-group-post-receipts.json", "feishu-result-receipts.json",
         "feishu-group-post-attempts.json", "group-proposals.json")
COUNTERS = ("productionGrantWrites", "feishuSends", "agentStarts", "businessCalls")


def file_stamp(path):
    if not os.path.lexists(path):
        return None
    if path.is_symlink() or not path.is_file():
        raise ValueError("unverified receipt")
    stat = path.stat()
    return [stat.st_dev, stat.st_ino, stat.st_mtime_ns, hashlib.sha256(path.read_bytes()).hexdigest()]


class Witness:
    """Keep the SAME read-only handles for data_version; never pin a WAL transaction between samples."""
    def __init__(self, data):
        self.data = data
        self.handles = {}
        self.denied = 0
        self.before = None
        self.errors = set()
        self.started = time.time()
        try:
            for file, tables in self.targets().items():
                if file.is_symlink() or not file.is_file() or not file.resolve().is_relative_to(data):
                    raise ValueError("bad source path")
                db = sqlite3.connect(file.as_uri()+"?mode=ro", uri=True, timeout=2, isolation_level=None)
                self.handles[file] = (db, tables)
                db.execute("PRAGMA trusted_schema=OFF")
                db.execute("PRAGMA query_only=ON")
                db.set_authorizer(self.authorize)
            self.before = self.stamp()
        except Exception:
            self.errors.add("baseline_unavailable")
            self.close()
            raise

    def targets(self):
        result = {self.data / name: tables for name, tables in DATABASES.items()}
        for p in sorted((self.data/"group-tools").glob("**/operations.sqlite")):
            result[p] = ()
        return result

    def authorize(self, code, arg, value, db, trigger):
        if code in (sqlite3.SQLITE_READ, sqlite3.SQLITE_SELECT, sqlite3.SQLITE_FUNCTION, sqlite3.SQLITE_TRANSACTION):
            return sqlite3.SQLITE_OK
        if code == sqlite3.SQLITE_PRAGMA and arg == "data_version" and value is None:
            return sqlite3.SQLITE_OK
        self.denied += 1
        return sqlite3.SQLITE_DENY

    def stamp(self):
        if set(self.targets()) != set(self.handles):
            raise ValueError("database inventory changed")
        result = {}
        for file, (db, tables) in self.handles.items():
            stat = file.lstat()
            version = db.execute("PRAGMA data_version").fetchone()[0]
            db.execute("BEGIN")
            try:
                names = {x[0] for x in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                if not set(tables).issubset(names) or not names:
                    raise ValueError("missing table")
                values = {}
                for name in tables or sorted(names):
                    safe = '"' + name.replace('"','""') + '"'
                    # Never scan multi-GB event or message payloads. The connection's
                    # data_version also detects same-size updates and deletions.
                    if file.name == "orchestration.sqlite":
                        values[name] = db.execute("SELECT max(rowid) FROM "+safe).fetchone()[0]
                    else:
                        h = hashlib.sha256()
                        for row in db.execute("SELECT * FROM "+safe):
                            h.update(repr(row).encode())
                        values[name] = h.hexdigest()
            finally:
                db.rollback()
            if version != db.execute("PRAGMA data_version").fetchone()[0]:
                raise ValueError("concurrent commit while sampling")
            result[str(file.relative_to(self.data))] = [stat.st_dev, stat.st_ino, version, values]
        for name in FILES:
            result[name] = file_stamp(self.data/name)
        return result

    def compare(self):
        try:
            after = self.stamp()
            delta = [name for name in after if self.before[name] != after[name]]
            return {"observed":True,"unchanged":not delta,"changedSources":delta,
                    "databaseCount":len(self.handles),"receiptFiles":len(FILES),
                    "before":hashlib.sha256(json.dumps(self.before,sort_keys=True).encode()).hexdigest(),
                    "after":hashlib.sha256(json.dumps(after,sort_keys=True).encode()).hexdigest()}
        except Exception:
            self.errors.add("outside_snapshot_unavailable")
            return {"observed":False,"unchanged":None}

    def close(self):
        for db,_ in self.handles.values():
            db.close()
        self.handles.clear()


class Boundaries:
    """One supervisor per worker, outside request handlers. Unknown evidence never becomes zero."""
    def __init__(self, witness):
        self.witness = witness
        self.worker = None
        self.refused = dict.fromkeys(COUNTERS, 0)
        self.reads = 0
        self.auth = "not_attempted"
        self.completed = set()
        self.samples = 0
        self.errors = set()

    def reject(self, category):
        self.refused[category] += 1
        raise PermissionError("blocked outside rehearsal boundary")

    def record(self, frame):
        blocked = frame.get("blocked")
        if (not isinstance(blocked,dict) or set(blocked) != {"sqlite","socket","http","process"}
                or any(type(n) is not int or n < 0 for n in blocked.values())
                or type(frame.get("changed")) is not int or frame["changed"] < 0
                or self.worker and (any(n < self.worker["blocked"][k] for k,n in blocked.items())
                                    or frame["changed"] < self.worker["changed"])):
            self.errors.add("missing_worker_measurement")
            raise ValueError("invalid worker evidence")
        self.worker = {"blocked":dict(blocked),"changed":frame["changed"]}

    def report(self):
        comparison = self.witness.compare()
        errors = sorted(self.errors | self.witness.errors)
        monitored = bool(self.worker and self.witness.handles and comparison["observed"] and not errors)
        exercised = self.auth == "verified" and self.samples > 0 and "inspect" in self.completed
        valid = monitored and exercised
        counts = dict.fromkeys(COUNTERS, None)
        if valid:
            denied = self.worker["blocked"]
            # The sole IPC broker denies all non-GET operations before dispatch.
            # The OS profile also forbids network, processes and writes in the worker.
            # SQLite counts rows; attempted RPC/transport invocations are counted separately.
            counts["productionGrantWrites"] = sum(db.total_changes for db,_ in self.witness.handles.values())
            counts["feishuSends"] = self.refused["feishuSends"]
            counts["agentStarts"] = self.refused["agentStarts"]
            counts["businessCalls"] = self.refused["businessCalls"] + denied["socket"] + denied["http"] + denied["process"]
            if not comparison["unchanged"]:
                counts["productionGrantWrites"] = None
                valid = False
        blocked = any(self.refused.values()) or self.witness.denied or (
            self.worker and (self.worker["changed"] or any(self.worker["blocked"].values())))
        clean = valid and not blocked and not any(counts.values())
        missing = sorted({"messages","inspect","approve","reject","advance","revoke","report","close"} - self.completed)
        return {**counts, "observation":{"valid":valid,"monitored":monitored,"errors":errors,"outside":comparison,
                "completed":sorted(self.completed),"missing":missing,"sampleCount":self.samples,
                "storageDenied":self.witness.denied, "worker":self.worker,"refused":self.refused,
                "feishuReads":self.reads,"ownerAuthentication":self.auth,
                "Z01_Z03":"blocked" if blocked else "clean" if clean and not missing else "unverified",
                "Z04":"requires_route_comparison"},
                "verification":"已完成步骤的边界计数为零，完整性请查 missing，路由一致性另验" if clean else
                "未通过：未完成真实取样、观测缺失、存在拦截或正式侧发生变化"}
