/**
 * Reading a fetched document as text: capped, and in the charset it says it
 * is in.
 *
 * Feeds and articles were read with `response.text()` or a bare
 * `new TextDecoder()`, which is always UTF-8. A feed served as ISO-8859-1 —
 * plenty of older German publishers still are — showed every umlaut as a
 * replacement character. The charset comes from the Content-Type header
 * first, then from the document itself (an XML declaration, or an HTML
 * `<meta charset>`), else UTF-8; a byte-order mark beats both, as it does in
 * a browser. TextDecoder knows the labels, including that ISO-8859-1 means
 * windows-1252 on the web.
 */

/**
 * Read a response body up to `maxBytes`, then stop and keep what we have.
 *
 * Deliberately not `response.text()` with a length check afterwards: that
 * buffers the whole document before deciding, so an enormous feed is
 * already in memory by the time it's rejected. Reading the stream bounds
 * the memory as well as the outcome. The last chunk can take it a little
 * past `maxBytes`; `truncated` says whether the server had more.
 */
export async function readCappedBytes(
  response: Response,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!response.body) return { bytes: new Uint8Array(await response.arrayBuffer()), truncated: false };

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
      if (total >= maxBytes) {
        truncated = true;
        break;
      }
    }
  } finally {
    // Releasing the lock lets the connection be reused; cancelling tells
    // the server to stop sending the remaining megabytes we don't want.
    void reader.cancel().catch(() => {});
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, truncated };
}

function supported(label: string | null | undefined): string | null {
  if (!label) return null;
  try {
    return new TextDecoder(label.trim().toLowerCase()).encoding;
  } catch {
    return null;
  }
}

/** The charset a Content-Type header names, if it names one TextDecoder knows. */
export function charsetFromContentType(contentType: string | null | undefined): string | null {
  const m = /;\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType ?? "");
  return supported(m?.[1]);
}

/**
 * The charset the document declares in its first bytes: an XML declaration's
 * `encoding`, or an HTML `<meta charset>` / `<meta http-equiv="Content-Type">`.
 * Read as Latin-1, which maps every byte to one character, so the ASCII of
 * the declaration reads the same whatever the document's real encoding is.
 */
export function declaredCharset(bytes: Uint8Array): string | null {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 2048));
  const xml = /^\s*<\?xml[^>]*?\bencoding\s*=\s*["']([^"']+)["']/i.exec(head);
  const meta = xml ? null : /<meta[^>]+charset\s*=\s*["']?([^"'\s/>;]+)/i.exec(head);
  const charset = supported(xml?.[1] ?? meta?.[1]);
  // A UTF-16 declaration that could be read as ASCII is wrong about itself;
  // browsers take it as UTF-8 for the same reason.
  return charset?.startsWith("utf-16") ? "utf-8" : charset;
}

function bomCharset(bytes: Uint8Array): string | null {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf-8";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  return null;
}

/** Decode a document body by its byte-order mark, header, declaration, else UTF-8. */
export function decodeBody(bytes: Uint8Array, contentType: string | null | undefined): string {
  const charset = bomCharset(bytes) ?? charsetFromContentType(contentType) ?? declaredCharset(bytes) ?? "utf-8";
  return new TextDecoder(charset).decode(bytes);
}

/** `readCappedBytes` then `decodeBody`, for a response whose truncation does not matter. */
export async function readCappedText(response: Response, maxBytes: number): Promise<string> {
  const { bytes } = await readCappedBytes(response, maxBytes);
  return decodeBody(bytes, response.headers.get("content-type"));
}
