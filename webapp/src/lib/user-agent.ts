/**
 * How Tiedenwerk introduces itself to the services it calls: Open Food Facts,
 * Photon, OpenHolidays, Wikimedia, news feeds, calendar feeds, GitHub. Their
 * usage policies ask for the application's name, its version and a way to
 * reach whoever runs it, so every caller builds its header here and they all
 * say the same thing.
 */

export const USER_AGENT_PRODUCT = "Tiedenwerk";
export const USER_AGENT_CONTACT = "https://tiedenwerk.com";

/**
 * The build's version, inlined from package.json by next.config.mjs. Code
 * outside a Next build (the specs) sees "dev".
 */
export const BUILD_VERSION = process.env.NEXT_PUBLIC_APP_VERSION ?? "dev";

/** `Tiedenwerk/1.17.0 (+https://tiedenwerk.com)`, or with a purpose: `Tiedenwerk/1.17.0 ICS sync (+…)`. */
export function appUserAgent(purpose?: string, version: string = BUILD_VERSION): string {
  return `${USER_AGENT_PRODUCT}/${version}${purpose ? ` ${purpose}` : ""} (+${USER_AGENT_CONTACT})`;
}

/**
 * For web pages and feeds rather than APIs: many sites serve a client without
 * a Mozilla token a bot wall or a stripped page, so the app's name and version
 * go inside a browser-compatible shell.
 *
 * Without the contact link. Some CDNs' bot filters hold a request whose
 * User-Agent carries a link they don't recognise open until it times out:
 * CBC's feeds behind Akamai answered in 0.1 s without it and never with it
 * (#661). The services whose usage policies ask for a way to reach us are
 * APIs, and they get appUserAgent, which keeps it.
 */
export function browserCompatibleUserAgent(purpose: string, version: string = BUILD_VERSION): string {
  return `Mozilla/5.0 (compatible; ${USER_AGENT_PRODUCT}/${version} ${purpose}) AppleWebKit/537.36`;
}
