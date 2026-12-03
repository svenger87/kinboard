/**
 * The `openhab` setting — RFC-013 §4.4, §6.3.
 *
 * `api_token` and `password` are secrets: they live in `integration_secrets`
 * (`SECRET_FIELDS` in lib/integration-secrets.ts), exactly as Home
 * Assistant's `access_token` does, and reach the browser only as
 * `SECRET_SENTINEL`.
 */
export interface OpenhabSettings {
  /** The openHAB address, e.g. `http://openhab.local:8080`. */
  url: string;
  /** An API token (`oh.…`), created on the openHAB Main UI profile page. Secret. */
  api_token?: string;
  /** Basic auth, only where openHAB has `allowBasicAuth` on. The token wins when both are set. */
  username?: string;
  /** Secret. */
  password?: string;
}
