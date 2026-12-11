#!/usr/bin/env python3
"""Check the rendered Compose TLS inputs before any service is stopped."""

from __future__ import annotations

import json
import os
from pathlib import Path
import stat
import subprocess
import sys


MOUNTS = {
    "emqx": ("/run/tds-emqx-tls", 8883),
    "logstash": ("/run/tds-syslog-tls", 9081),
}
CONTAINER_UID = 1000
CONTAINER_GID = 1000


def permission(mode: os.stat_result, flag: int) -> bool:
    if mode.st_uid == CONTAINER_UID:
        return bool(mode.st_mode & (flag << 6))
    if mode.st_gid == CONTAINER_GID:
        return bool(mode.st_mode & (flag << 3))
    return bool(mode.st_mode & flag)


def openssl(*args: str) -> bytes:
    process = subprocess.run(
        ("openssl", *args),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        check=False,
        timeout=10,
    )
    if process.returncode != 0:
        raise ValueError("OpenSSL validation failed")
    return process.stdout


def validate_service(name: str, service: dict, installed: Path) -> None:
    destination, tls_port = MOUNTS[name]
    if not any(mapping.get("target") == tls_port for mapping in service.get("ports", [])):
        return
    mounts = [m for m in service.get("volumes", []) if m.get("target") == destination]
    if len(mounts) != 1 or mounts[0].get("type") != "bind" or not mounts[0].get("read_only"):
        raise ValueError(f"{name} must use a read-only external TLS directory")

    directory = Path(mounts[0]["source"])
    resolved = directory.resolve()
    if not directory.is_absolute() or resolved.is_relative_to(installed):
        raise ValueError(f"{name} TLS directory must be outside the release tree")
    if not directory.is_dir() or not permission(directory.stat(), 1):
        raise ValueError(f"{name} TLS directory is missing or inaccessible to container UID {CONTAINER_UID}: {directory}")
    cert, key = directory / "server.crt", directory / "server.key"
    for path in (cert, key):
        if not path.is_file() or not permission(path.stat(), 4):
            raise ValueError(f"{name} needs a readable TLS file for UID {CONTAINER_UID}: {path}")
    if key.stat().st_mode & (stat.S_IROTH | stat.S_IWOTH):
        raise ValueError(f"{name} server key must not be accessible to other users: {key}")
    try:
        openssl("x509", "-in", str(cert), "-checkend", "0", "-noout")
        if openssl("x509", "-in", str(cert), "-pubkey", "-noout") != openssl(
            "pkey", "-in", str(key), "-passin", "pass:", "-pubout"
        ):
            raise ValueError("server certificate and key do not match")
        if name == "logstash":
            openssl("pkcs8", "-in", str(key), "-inform", "PEM", "-nocrypt", "-out", os.devnull)
    except (ValueError, subprocess.TimeoutExpired) as exc:
        raise ValueError(f"{name} TLS material is invalid: {exc}") from None


def main() -> int:
    try:
        services = json.load(sys.stdin)["services"]
        for name in MOUNTS:
            validate_service(name, services[name], Path(sys.argv[1]).resolve())
    except (OSError, KeyError, ValueError) as exc:
        print(f"[ERR] Ingestion TLS preflight: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

