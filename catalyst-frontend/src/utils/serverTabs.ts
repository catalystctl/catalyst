export function canShowServerDatabasesTab({
  hasDatabaseRead,
  databaseAllocation,
  hostCount,
}: {
  hasDatabaseRead: boolean;
  databaseAllocation?: number | null;
  hostCount: number;
}): boolean {
  return hasDatabaseRead && (databaseAllocation ?? 0) > 0 && hostCount > 0;
}

/**
 * SFTP is a per-node feature (issue #420): a node with SFTP disabled can still
 * issue credentials for nothing, so file.read alone must not advertise the tab.
 * `sftpEnabled` is `undefined` while the node setting is still unknown — the
 * tab stays so it does not flicker on every page load — and `false` hides it.
 * A direct link keeps rendering the tab body, which explains that SFTP is
 * disabled on the node. A node that only disables permanent passwords still
 * issues temporary credentials, so that setting is not consulted here.
 */
export function canShowServerSftpTab({
  hasFileRead,
  sftpEnabled,
}: {
  hasFileRead: boolean;
  sftpEnabled?: boolean | null;
}): boolean {
  return hasFileRead && sftpEnabled !== false;
}
