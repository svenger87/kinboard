import { createAdminClient } from "@/lib/db/server";
import { filesRoot } from "@/lib/files/store";
import { removeFamilyFiles, sweepStoredFiles, type FamilyFilesResult, type SweepResult } from "@/lib/files/sweep";

/**
 * The file sweep (lib/files/sweep.ts) wired to this install: FILES_DIR and the
 * database's list of referenced files (migrations/122_stored_file_references.sql).
 */

async function fetchStoredFileReferences(): Promise<unknown> {
  const { data, error } = await createAdminClient().rpc("stored_file_references");
  if (error) throw new Error(`stored_file_references: ${error.message}`);
  return data;
}

/** The nightly sweep; null when this install keeps no files here. */
export async function sweepFilesNow(): Promise<SweepResult | null> {
  const root = filesRoot();
  if (!root) return null;
  // An operator who has read a refusal's list can let one larger run through.
  const raw = process.env.FILES_SWEEP_MAX_REMOVALS?.trim();
  const maxRemovals = raw && /^\d+$/.test(raw) ? Number(raw) : undefined;
  return sweepStoredFiles({ root, fetchReferences: fetchStoredFileReferences, maxRemovals });
}

/** A deleted family's files; null when this install keeps no files here. */
export async function removeDeletedFamilyFiles(familyId: string): Promise<FamilyFilesResult | null> {
  const root = filesRoot();
  if (!root) return null;
  return removeFamilyFiles({ root, familyId, fetchReferences: fetchStoredFileReferences });
}
