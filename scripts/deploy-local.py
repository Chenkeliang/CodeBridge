#!/usr/bin/env python3
"""Submit or inspect a release through the local macOS deployment socket."""

import argparse
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import uuid


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, default=Path.home() / ".codebridge")
    commands = parser.add_subparsers(dest="action", required=True)
    publish = commands.add_parser("publish", help="build, verify, and deploy an exact commit")
    publish.add_argument("--ref", required=True, help="full Git commit hash")
    commands.add_parser("prepare", help="prepare only, without switching").add_argument("--ref", required=True)
    commands.add_parser("activate", help="publish one prepared local release").add_argument("release_id")
    upgrade = commands.add_parser("upgrade-codex", help="upgrade only the Runner's managed Codex CLI")
    upgrade.add_argument("--version", required=True, help="exact stable Codex CLI version")
    for action in ("status", "cancel"):
        commands.add_parser(action).add_argument("release_id", nargs="?")
    commands.add_parser("rollback", help="restore the previous deployment")
    args = parser.parse_args()

    request = {"action": {"publish":"prepare","prepare":"prepare-only"}.get(args.action, args.action)}
    if args.action in ("publish","prepare"):
        if not re.fullmatch(r"(?:[0-9a-f]{40}|[0-9a-f]{64})", args.ref):
            parser.error("--ref must be the full Git commit hash")
        request["ref"] = args.ref
    if args.action == "upgrade-codex":
        if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", args.version):
            parser.error("upgrade-codex requires an exact stable version")
        request["version"] = args.version
    if getattr(args, "release_id", None):
        request["releaseId"] = args.release_id
    mutation = args.action != "status"
    if mutation:
        request["requestId"] = uuid.uuid4().hex

    root = args.data_dir.expanduser().resolve() / "deployer"
    socket_path = root / "local.sock"
    try:
        directory = root.lstat()
        endpoint = socket_path.lstat()
    except OSError:
        parser.exit(1, "Local release controller is unavailable. Install or start it on the host.\n")
    if (not stat.S_ISDIR(directory.st_mode) or directory.st_uid != os.getuid()
            or stat.S_IMODE(directory.st_mode) != 0o700 or not stat.S_ISSOCK(endpoint.st_mode)
            or endpoint.st_uid != os.getuid() or stat.S_IMODE(endpoint.st_mode) != 0o600):
        parser.exit(1, "Local release socket or its directory has an unexpected owner or permissions.\n")

    curl = ["/usr/bin/curl", "--disable", "--silent", "--show-error", "--max-time", "10",
            "--noproxy", "*", "--unix-socket", str(socket_path), "--header", "Content-Type: application/json",
            "--data-binary", "@-", "--write-out", "\n%{http_code}", "http://localhost/command"]
    try:
        result = subprocess.run((["/usr/bin/sudo", "-k", "--"] if mutation else []) + curl,
                                input=json.dumps(request), text=True, stdout=subprocess.PIPE, check=False)
    except OSError as error:
        parser.exit(1, f"Could not contact the local release controller: {error}\n")
    if result.returncode != 0:
        parser.exit(1, "Could not contact the local release controller. Check status before retrying a change.\n")
    body, _, status = result.stdout.rpartition("\n")
    try:
        response = json.loads(body)
    except ValueError:
        parser.exit(1, "Local release controller returned an invalid response.\n")
    print(json.dumps(response, ensure_ascii=False, indent=2))
    return 0 if status == "200" else 1


if __name__ == "__main__":
    raise SystemExit(main())
