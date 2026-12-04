/**
 * A time limit on *connecting* to an upstream, not on the whole response.
 *
 * `AbortSignal.timeout(ms)` handed to `fetch()` keeps counting after the
 * headers arrive and aborts the body too. For a snapshot that is what we
 * want; for an MJPEG stream — a body that by design never ends — it cut the
 * live view after exactly that many seconds.
 *
 * Call `connected()` once the response headers are in and the timer stops;
 * the signal then aborts only when `parent` does (the browser went away), so
 * the upstream connection is closed with the viewer rather than left
 * downloading a camera's bitrate for nobody.
 */
export interface ConnectTimeout {
  signal: AbortSignal;
  /** Headers are in: stop the clock. The signal still follows `parent`. */
  connected(): void;
}

export function connectTimeout(ms: number, parent?: AbortSignal): ConnectTimeout {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException(`no response within ${ms} ms`, "TimeoutError"));
  }, ms);

  if (parent) {
    if (parent.aborted) {
      clearTimeout(timer);
      controller.abort(parent.reason);
    } else {
      parent.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          controller.abort(parent.reason);
        },
        { once: true },
      );
    }
  }

  return {
    signal: controller.signal,
    connected() {
      clearTimeout(timer);
    },
  };
}
