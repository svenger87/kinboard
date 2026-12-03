import { redirect } from "next/navigation";

/**
 * The handwritten note's old home. The Notes plugin unified the two:
 * drawing a note is a mode of the Notes page now, so this address
 * lands there — a bookmark or a tile pointing here keeps working.
 */
export default function NoteRedirectPage() {
  redirect("/notes");
}
