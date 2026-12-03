import { describe, it, expect } from 'vitest';
import { canShowServerDatabasesTab, canShowServerSftpTab } from '../utils/serverTabs';

describe('canShowServerDatabasesTab', () => {
  it('hides when the user cannot read databases', () => {
    expect(
      canShowServerDatabasesTab({
        hasDatabaseRead: false,
        databaseAllocation: 2,
        hostCount: 1,
      }),
    ).toBe(false);
  });

  it('hides when the server has no database allocation', () => {
    expect(
      canShowServerDatabasesTab({
        hasDatabaseRead: true,
        databaseAllocation: 0,
        hostCount: 1,
      }),
    ).toBe(false);
  });

  it('hides when allocation is missing', () => {
    expect(
      canShowServerDatabasesTab({
        hasDatabaseRead: true,
        databaseAllocation: undefined,
        hostCount: 1,
      }),
    ).toBe(false);
  });

  it('hides when the panel has no database hosts', () => {
    expect(
      canShowServerDatabasesTab({
        hasDatabaseRead: true,
        databaseAllocation: 2,
        hostCount: 0,
      }),
    ).toBe(false);
  });

  it('shows when hosts exist and the server has allocation', () => {
    expect(
      canShowServerDatabasesTab({
        hasDatabaseRead: true,
        databaseAllocation: 1,
        hostCount: 1,
      }),
    ).toBe(true);
  });
});

describe('canShowServerSftpTab (#420)', () => {
  it('hides when the user cannot read files', () => {
    expect(canShowServerSftpTab({ hasFileRead: false, sftpEnabled: true })).toBe(false);
  });

  it('hides when the node has SFTP disabled even with file.read', () => {
    expect(canShowServerSftpTab({ hasFileRead: true, sftpEnabled: false })).toBe(false);
  });

  it('shows while the node setting is still unknown so the tab does not flicker', () => {
    expect(canShowServerSftpTab({ hasFileRead: true, sftpEnabled: undefined })).toBe(true);
    expect(canShowServerSftpTab({ hasFileRead: true, sftpEnabled: null })).toBe(true);
  });

  it('shows when the node has SFTP enabled', () => {
    expect(canShowServerSftpTab({ hasFileRead: true, sftpEnabled: true })).toBe(true);
  });
});
