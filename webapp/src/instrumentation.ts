/**
 * Next calls register() once when a server starts.
 *
 * It stamps every request with its connection's address (lib/peer-stamp.ts),
 * logs once when the server runs behind a pre-1.15 Kong (deprecated, until
 * 2.0), and starts the internal scheduler when KINBOARD_SCHEDULER=internal
 * (RFC-023 §4.5) and does nothing otherwise. Node runtime only: the
 * scheduler uses timers, child_process and the server's own port.
 *
 * Keep the import INSIDE `if (process.env.NEXT_RUNTIME === "nodejs") { … }`,
 * the shape Next documents. webpack also compiles this file for the edge
 * runtime, with NEXT_RUNTIME replaced by "edge", and drops the import only
 * when it sits in a branch that is dead. An early
 * `if (NEXT_RUNTIME !== "nodejs") return;` before the import is not enough:
 * the import after it is still bundled for edge, which cannot load
 * `node:child_process`, and `next dev --webpack` answers every request 500.
 * e2e/instrumentation-runtime-guard.spec.ts holds this shape.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // Every request gets the address of the socket it came in on, which Next
    // 16 does not hand to routes (lib/client-ip.ts). First, before anything
    // that could return early.
    const { installPeerStamp } = await import("./lib/peer-stamp");
    installPeerStamp();

    // A compose file from before 1.15 (Kong, no POSTGREST_URL) still works
    // until 2.0; such an install is told so once, here (lib/db/legacy-kong.ts).
    const { announceLegacyKong } = await import("./lib/db/legacy-kong");
    announceLegacyKong();

    // Both names, inline: lib/env.ts is not for this file (it loads in edge
    // too). TIEDENWERK_SCHEDULER is the new name, KINBOARD_SCHEDULER the old.
    if (!process.env.TIEDENWERK_SCHEDULER && !process.env.KINBOARD_SCHEDULER) return;
    const { startInternalScheduler } = await import("./lib/schedule/start");
    startInternalScheduler();
  }
}
