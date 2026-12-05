import { createAdminClient } from "@/lib/db/server";
import { filesRoot } from "@/lib/files/store";
import { noteDeletedFamily, removalOverride, removeFamilyFiles, sweepStoredFiles, type FamilyFilesResult, type SweepResult } from "@/lib/files/sweep";

/**
 * The file sweep (lib/files/sweep.ts) wired to this install: FILES_DIR and the
 * database's list of referenced files and of its families
 * (migrations/122_stored_file_references.sql, 123_stored_file_family_ids.sql).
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
  // An operator who has read a refusal's list can let one named night through.
  const now = Date.now();
  const { maxRemovals, note } = removalOverride(process.env.FILES_SWEEP_MAX_REMOVALS, now);
  if (note) console.warn(`[file sweep] ${note}`);
  return sweepStoredFiles({ root, fetchReferences: fetchStoredFileReferences, now, maxRemovals });
}

/**
 * The frequent pass: brings the sweep's list up to date and removes nothing
 * (see sweepStoredFiles). Null when this install keeps no files here.
 */
export async function recordFileCandidates(): Promise<SweepResult | null> {
  const root = filesRoot();
  if (!root) return null;
  return sweepStoredFiles({ root, fetchReferences: fetchStoredFileReferences, remove: false });
}

/**
 * A deleted family's files; null when this install keeps no files here. The
 * family is written down first, so the nightly run retries whatever this
 * leaves (noteDeletedFamily); a failure to write it down is logged and the
 * removal still runs.
 */
export async function removeDeletedFamilyFiles(familyId: string): Promise<FamilyFilesResult | null> {
  const root = filesRoot();
  if (!root) return null;
  try {
    await noteDeletedFamily(root, familyId);
  } catch (err) {
    console.error("[file sweep] could not write down the deleted family for a retry:", err instanceof Error ? err.message : err);
  }
  return removeFamilyFiles({ root, familyId, fetchReferences: fetchStoredFileReferences });
}
