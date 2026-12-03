import { redirect } from "next/navigation";

/**
 * The Note dress settings' old address. The settings moved under
 * Settings → Notes when the Notes plugin unified the two note pages;
 * this address lands there.
 */
export default function NoteSettingsRedirectPage() {
  redirect("/settings/notes");
}
