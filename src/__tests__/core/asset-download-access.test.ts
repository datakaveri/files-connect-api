import { UserRole } from '../../core/types/auth';
import { getAssetDownloadRoles, isLimitedToOwnAssets } from '../../core/utils/asset-download-access';

describe('ASSET_DOWNLOAD_ACCESS', () => {
  it('default keeps the previous roles (provider, admin)', () => {
    expect(getAssetDownloadRoles('default')).toEqual([UserRole.PROVIDER, UserRole.ADMIN]);
  });

  it('owner and public also admit consumers', () => {
    for (const access of ['owner', 'public'] as const) {
      expect(getAssetDownloadRoles(access)).toEqual(
        expect.arrayContaining([UserRole.PROVIDER, UserRole.CONSUMER, UserRole.ADMIN]),
      );
    }
  });

  it('admin admits only admins', () => {
    expect(getAssetDownloadRoles('admin')).toEqual([UserRole.ADMIN]);
  });

  it('limits non-admins to their own assets except in public mode', () => {
    expect(isLimitedToOwnAssets('default', { isAdmin: false })).toBe(true);
    expect(isLimitedToOwnAssets('owner', { isAdmin: false })).toBe(true);
    expect(isLimitedToOwnAssets('public', { isAdmin: false })).toBe(false);
  });

  it('lets admins read any asset', () => {
    for (const access of ['default', 'owner', 'admin', 'public'] as const) {
      expect(isLimitedToOwnAssets(access, { isAdmin: true })).toBe(false);
    }
  });

  it('always limits delegated callers to their own assets', () => {
    for (const access of ['default', 'owner', 'admin', 'public'] as const) {
      expect(isLimitedToOwnAssets(access, { isAdmin: true, isDelegated: true })).toBe(true);
    }
  });
});
