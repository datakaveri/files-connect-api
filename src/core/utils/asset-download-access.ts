import { UserRole } from '../types/auth';

/** Values of the ASSET_DOWNLOAD_ACCESS env flag (see docs/config/file-server.md). */
export type AssetDownloadAccess = 'default' | 'owner' | 'admin' | 'public';

/** Roles allowed to request an asset download URL (POST /assets/download). */
export function getAssetDownloadRoles(access: AssetDownloadAccess): UserRole[] {
  switch (access) {
    case 'admin':
      return [UserRole.ADMIN];
    case 'owner':
    case 'public':
      return [UserRole.PROVIDER, UserRole.CONSUMER, UserRole.ADMIN];
    default:
      return [UserRole.PROVIDER, UserRole.ADMIN];
  }
}

/**
 * Whether a caller may only download assets whose key starts with their own user id.
 * Delegated callers are always limited to their own assets; admins and, with `public`,
 * every caller may read any asset.
 */
export function isLimitedToOwnAssets(
  access: AssetDownloadAccess,
  caller: { isAdmin?: boolean; isDelegated?: boolean },
): boolean {
  if (caller.isDelegated) return true;
  if (caller.isAdmin) return false;
  return access !== 'public';
}
