"""Check that every updater signature in a bundle verifies against the app's key.

Usage: python3 desktop/dev/verify-update-signature.py TAURI_CONF BUNDLE_DIR

The installed apps trust only the public key in tauri.conf.json. A package
signed with any other key (a wrong or rotated secret) would be published
fine and then refused by every app, so the release pipeline checks first.
Tauri's keys and signatures are minisign's, base64-encoded once more:
  public key  "Ed" | key id (8) | Ed25519 key (32)
  signature   "ED" | key id (8) | sig (64) over BLAKE2b-512(file)
              (or "Ed": over the file itself), then a global signature
              over sig + the trusted comment.
Needs the `cryptography` package.
"""

import base64
import hashlib
import json
from pathlib import Path
import sys

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey


def lines(b64: str) -> list[str]:
    return base64.b64decode(b64.strip(), validate=True).decode("utf-8").splitlines()


def public_key(conf: Path) -> tuple[bytes, Ed25519PublicKey]:
    pubkey = json.loads(conf.read_text())["plugins"]["updater"]["pubkey"]
    raw = base64.b64decode(lines(pubkey)[1])
    if len(raw) != 42 or raw[:2] != b"Ed":
        raise ValueError("tauri.conf.json: not a minisign Ed25519 public key")
    return raw[2:10], Ed25519PublicKey.from_public_bytes(raw[10:])


def verify(artifact: Path, key_id: bytes, key: Ed25519PublicKey) -> None:
    text = lines(Path(f"{artifact}.sig").read_text())
    if len(text) != 4 or not text[2].startswith("trusted comment: "):
        raise ValueError(f"{artifact.name}: not a minisign signature")
    raw = base64.b64decode(text[1])
    if len(raw) != 74:
        raise ValueError(f"{artifact.name}: signature has the wrong length")
    algorithm, sig_key_id, sig = raw[:2], raw[2:10], raw[10:]
    if sig_key_id != key_id:
        raise ValueError(f"{artifact.name}: signed with key {sig_key_id.hex()}, the app trusts {key_id.hex()}")
    data = artifact.read_bytes()
    if algorithm == b"ED":
        data = hashlib.blake2b(data, digest_size=64).digest()
    elif algorithm != b"Ed":
        raise ValueError(f"{artifact.name}: unknown signature algorithm")
    trusted = text[2].removeprefix("trusted comment: ").encode("utf-8")
    try:
        key.verify(sig, data)
        key.verify(base64.b64decode(text[3]), sig + trusted)
    except InvalidSignature as error:
        raise ValueError(f"{artifact.name}: signature does not verify") from error


def main(conf: Path, bundle: Path) -> int:
    key_id, key = public_key(conf)
    checked = 0
    for sig in sorted(bundle.rglob("*.sig")):
        artifact = sig.with_suffix("")
        verify(artifact, key_id, key)
        print(f"ok  {artifact.name}")
        checked += 1
    if not checked:
        raise ValueError("no signatures found")
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    try:
        sys.exit(main(Path(sys.argv[1]), Path(sys.argv[2])))
    except (ValueError, KeyError, OSError) as error:
        raise SystemExit(f"FAIL: {error}") from error
