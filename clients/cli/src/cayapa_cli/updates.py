"""Discover private CLI releases through the user's authenticated GitHub CLI."""

import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import sysconfig
import tempfile

from . import __version__
from .jsonio import ClientError

REPO = "Clueless-Creations/cayapa"
VERSION = re.compile(r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:(a|b|rc)(0|[1-9]\d*))?", re.ASCII)


def order(version):
    match = VERSION.fullmatch(version)
    if not match:
        raise ClientError("update_version", "Unsupported CLI version.")
    major, minor, patch, stage, number = match.groups()
    return (int(major), int(minor), int(patch), {"a": 0, "b": 1, "rc": 2, None: 3}[stage], int(number or 0))


def github(*args):
    try:
        return subprocess.run(
            ["gh", "api", "--hostname", "github.com", *args], check=True,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30,
        ).stdout
    except (OSError, subprocess.SubprocessError):
        raise ClientError("update_source", "Check that gh is installed and authenticated with read access to the Cayapa repository.") from None


def candidate(pages, installed):
    current = order(installed)
    releases = []
    for page in pages:
        for release in page:
            tag = release["tag_name"]
            if release["draft"] or not tag.startswith("cli-v") or not VERSION.fullmatch(tag[5:]):
                continue
            key = order(tag[5:])
            if current[3] == 3 and (release["prerelease"] or key[3] != 3):
                continue
            if key > current:
                releases.append((key, release))
    return max(releases, key=lambda item: item[0])[1] if releases else None


def check(installed, apply=False):
    pages = json.loads(github("--paginate", "--slurp", f"repos/{REPO}/releases?per_page=100"))
    release = candidate(pages, installed)
    result = {"installed": installed, "status": "current"}
    if release is None:
        return result
    version = release["tag_name"][5:]
    name = f"cayapa_cli-{version}-py3-none-any.whl"
    matches = [a for a in release["assets"] if a["name"] == name and a["state"] == "uploaded"]
    if len(matches) != 1 or not re.fullmatch(r"sha256:[0-9a-f]{64}", matches[0].get("digest") or ""):
        raise ClientError("update_asset", "The release needs a matching CLI wheel with a GitHub SHA-256 digest.")
    asset = matches[0]
    result.update(status="available", latest=version, release=f"https://github.com/{REPO}/releases/tag/cli-v{version}")
    if apply:
        data = github("-H", "Accept: application/octet-stream", f"repos/{REPO}/releases/assets/{int(asset['id'])}")
        if len(data) != asset["size"] or "sha256:" + hashlib.sha256(data).hexdigest() != asset["digest"]:
            raise ClientError("update_integrity", "The downloaded CLI wheel failed verification.")
        with tempfile.TemporaryDirectory() as directory:
            wheel = Path(directory, name)
            wheel.write_bytes(data)
            process = subprocess.run([sys.executable, "-m", "pip", "--isolated", "--disable-pip-version-check",
                                      "install", "--no-index", "--no-deps", "--upgrade", str(wheel)],
                                     stdout=sys.stderr, stderr=sys.stderr)
            if process.returncode:
                raise ClientError("update_install", "pip could not install the verified CLI wheel in this environment.")
        result.update(status="updated", installed=version)
    return result


def run(apply):
    if not apply:
        return check(__version__)
    from importlib.metadata import version
    from fcntl import flock, LOCK_EX

    state = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state") / "cayapa"
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    key = hashlib.sha256(sysconfig.get_path("purelib").encode()).hexdigest()
    with (state / f"update-{key}.lock").open("a") as lock:
        flock(lock, LOCK_EX)
        return check(version("cayapa-cli"), apply=True)
