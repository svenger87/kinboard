/**
 * Copy text to the clipboard, also on a plain-HTTP LAN address.
 *
 * `navigator.clipboard` exists only in a secure context (https, or
 * http://localhost on the same machine). On `http://192.168.…`, the way most
 * households run Tiedenwerk, it is undefined, and a bare
 * `navigator.clipboard.writeText(…)` throws before anything else happens: the
 * button does nothing, with no message. Here the old way takes over — a hidden
 * field, selected and copied with `execCommand("copy")`, which browsers still
 * allow from a click on an insecure page.
 *
 * Resolves true only when the text was copied, so a caller can say "copied"
 * truthfully and say something else when it was not. Call it from the click
 * handler itself: the fallback needs the click's user activation.
 */
export async function copyText(text: string): Promise<boolean> {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Refused (no permission, or the page lost focus): try the old way.
    }
  }
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.setAttribute("aria-hidden", "true");
  // On screen but invisible: an element off screen can scroll the page on
  // iOS when it is focused.
  Object.assign(field.style, { position: "fixed", top: "0", left: "0", opacity: "0", pointerEvents: "none" });
  const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  document.body.appendChild(field);
  let copied = false;
  try {
    field.focus();
    field.select();
    field.setSelectionRange(0, text.length);
    copied = document.execCommand("copy");
  } catch {
    copied = false;
  } finally {
    field.remove();
    previous?.focus();
  }
  return copied;
}
