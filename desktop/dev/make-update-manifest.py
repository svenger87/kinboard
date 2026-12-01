"""Make Tauri's signed static update manifest from private build artifacts.

Usage: python3 desktop/dev/make-update-manifest.py VERSION RELEASE_ASSET_BASE BUNDLE_DIR
RELEASE_ASSET_BASE is the HTTPS URL ending in a slash before the asset names.
The output is JSON on stdout; redirect it to latest.json for a release.
"""

import base64
import json
from pathlib import Path
import re
import sys
from urllib.parse import quote, urlparse


FORMATS = {
    "deb": ("linux-x86_64-deb", ".deb"),
    "rpm": ("linux-x86_64-rpm", ".rpm"),
    "appimage": ("linux-x86_64-appimage", ".AppImage"),
    "nsis": ("windows-x86_64-nsis", "-setup.exe"),
    "msi": ("windows-x86_64-msi", ".msi"),
    # One universal macOS build serves both architectures. Tauri names its
    # update archive after the app alone, so the version is checked in the
    # signature's trusted comment only.
    "macos": (("darwin-aarch64", "darwin-x86_64"), ".app.tar.gz"),
}


def manifest(version: str, base_url: str, bundle_dir: Path) -> dict:
    if not re.fullmatch(r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?", version):
        raise ValueError("version must be SemVer")
    parsed = urlparse(base_url)
    if parsed.scheme != "https" or not parsed.netloc or not base_url.endswith("/"):
        raise ValueError("release asset base must be an HTTPS URL ending in /")

    platforms = {}
    for folder, (target, suffix) in FORMATS.items():
        directory = bundle_dir / folder
        if not directory.is_dir():
            continue
        artifacts = [
            p for p in directory.iterdir()
            if p.is_file() and p.name.endswith(suffix)
            and (folder == "macos" or f"_{version}_" in p.name)
        ]
        if len(artifacts) != 1:
            raise ValueError(f"expected exactly one {folder} artifact, found {len(artifacts)}")
        artifact = artifacts[0]
        signature_path = Path(f"{artifact}.sig")
        if not signature_path.is_file():
            raise ValueError(f"missing signature for {artifact.name}")
        signature = signature_path.read_text().strip()
        if not signature:
            raise ValueError(f"empty signature for {artifact.name}")
        try:
            signed_text = base64.b64decode(signature, validate=True).decode("utf-8")
        except (ValueError, UnicodeDecodeError) as error:
            raise ValueError(f"invalid signature encoding for {artifact.name}") from error
        if f"\tfile:{artifact.name}\tversion:{version}\n" not in signed_text:
            raise ValueError(f"signature version or filename does not match {artifact.name}")
        for key in (target if isinstance(target, tuple) else (target,)):
            platforms[key] = {
                "url": base_url + quote(artifact.name),
                "signature": signature,
            }
    if not platforms:
        raise ValueError("no signed updater artifacts found")
    return {"version": version, "platforms": platforms}


if __name__ == "__main__":
    if len(sys.argv) != 4:
        raise SystemExit(__doc__)
    try:
        print(json.dumps(manifest(sys.argv[1], sys.argv[2], Path(sys.argv[3])), indent=2))
    except ValueError as error:
        raise SystemExit(str(error)) from error
