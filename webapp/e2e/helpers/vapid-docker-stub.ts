import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * setup.sh makes the push (VAPID) keys with `docker run <image> node -e …`
 * (RFC-023 PR 9). Specs that run setup.sh put this `docker` on PATH so no
 * image is pulled: `docker info` succeeds and `docker run` prints a fixed,
 * real P-256 pair (a test key, used nowhere else). Every call is appended to
 * `<bin>/docker.calls`, one line each, so a spec can see what was run.
 */
export const STUB_VAPID_PUBLIC = "BLqFh4BS2vxVyHd6gP44PEYqtuQrjzTgNvl2eOMI1LDtkNa-YYlgTZco4PvgVSsEpOw2sN_jmYmUu5ivCQd2-Jg";
export const STUB_VAPID_PRIVATE = "YsPqMUPfPhT15oGWAZQhNpoIkLLSygxb3OInaZI_Mn8";

export function writeVapidDockerStub(bin: string, mode: "ok" | "no-daemon" | "run-fails" | "garbage" = "ok"): void {
  const run =
    mode === "ok"
      ? `printf '%s\\n%s\\n' '${STUB_VAPID_PUBLIC}' '${STUB_VAPID_PRIVATE}'; exit 0`
      : mode === "garbage"
        ? "echo 'not a key'; exit 0"
        : "echo 'Unable to find image' >&2; exit 125";
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh
echo "$*" >> "${join(bin, "docker.calls")}"
case "$1" in
  info) ${mode === "no-daemon" ? "echo 'Cannot connect to the Docker daemon' >&2; exit 1" : "exit 0"} ;;
  run) ${run} ;;
esac
exit 0
`,
  );
  chmodSync(join(bin, "docker"), 0o755);
}
