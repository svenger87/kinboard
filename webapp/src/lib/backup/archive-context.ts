/**
 * The files a backup archive brought, handed from /api/import/archive to the
 * restore in /api/import.
 *
 * The archive route reads and checks the archive, stages its files on disk
 * and then calls the import route's handler in process with the archive's
 * JSON document. Which files came with it travels beside that request, keyed
 * by the request object itself: nothing a client sends can name or forge an
 * entry here, so a restore over HTTP never sees staged files that are not
 * its own.
 */

export interface ArchiveFiles {
  /** The staged copy of `<bucket>/<key>` from the archive, verified against its manifest. */
  get(bucket: string, key: string): string | undefined;
}

const contexts = new WeakMap<Request, ArchiveFiles>();

export function withArchiveFiles(request: Request, files: ArchiveFiles): Request {
  contexts.set(request, files);
  return request;
}

export function archiveFilesFor(request: Request): ArchiveFiles | undefined {
  return contexts.get(request);
}
