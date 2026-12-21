import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil, X } from 'lucide-react';

import { AccessGrantEditor } from './AccessGrantEditor';
import { EffectiveAccessCard } from './EffectiveAccessCard';
import type { AccessGrant } from './types';
import {
  cloneAccessGrant,
  expiringProtectedGrantPermissions,
  grantValidationIssues,
  normalizeGrantsForWrite,
  retiredGrantPermissions,
} from './grants';
import { buildEffectiveAccessRows, knownProtectedFromAccess } from './effectiveAccess';
import { protectedPanelPermissions } from './levels';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { useNodes } from '@/hooks/useNodes';
import { useMyPermissions } from '@/hooks/useApiKeys';
import { rbacApi } from '@/services/api/rbac';
import { serversApi } from '@/services/api/servers';
import { notifyError, notifySuccess } from '@/utils/notify';

export interface UserAccessPanelProps {
  userId: string;
  open: boolean;
  /** Supplied by the parent so self-edit rules do not depend on a global store. */
  currentUserId?: string | null;
  /** True only when the parent can prove protection from loaded role rows. */
  assignedRolesProtected?: boolean;
  onProtectedChange?: (knownProtected: boolean) => void;
}

export function UserAccessPanel({
  userId,
  open,
  currentUserId = null,
  assignedRolesProtected = false,
  onProtectedChange,
}: UserAccessPanelProps) {
  const { t } = useTranslation('admin-access');
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  // Callers key this panel by userId, so a draft never carries over to another user.
  const [grants, setGrants] = useState<AccessGrant[]>([]);
  const { data: nodes = [] } = useNodes();
  const { data: servers = [] } = useQuery({
    queryKey: ['rbac-server-targets'],
    queryFn: () => serversApi.list({ limit: 500 }),
    enabled: open,
    staleTime: 60_000,
  });
  const { data: catalog } = useQuery({
    queryKey: ['rbac-catalog'],
    queryFn: rbacApi.getCatalog,
    enabled: open,
    staleTime: 10 * 60_000,
  });
  const { data: permissions = [], isLoading: permissionsLoading } = useMyPermissions();
  const accessQuery = useQuery({
    queryKey: ['rbac-effective-access', userId],
    queryFn: () => rbacApi.getEffectiveAccess(userId),
    enabled: open,
    retry: false,
  });
  const directQuery = useQuery({
    queryKey: ['rbac-direct-access', userId],
    queryFn: () => rbacApi.getDirectAccess(userId),
    enabled: open,
    retry: false,
  });
  const access = accessQuery.data;
  const direct = directQuery.data;

  const rows = useMemo(() => buildEffectiveAccessRows(access, t, catalog), [access, catalog, t]);
  const knownProtected = knownProtectedFromAccess(
    access,
    direct?.grants ?? [],
    assignedRolesProtected,
  );
  useEffect(() => {
    onProtectedChange?.(knownProtected);
  }, [knownProtected, onProtectedChange]);

  const isSuperuser = permissions.includes('*');
  const hasSetRoles = permissions.includes('user.set_roles');
  const isSelf = currentUserId !== null && currentUserId === userId;
  const waitingForProtection =
    permissionsLoading || directQuery.isLoading || (!isSuperuser && accessQuery.isLoading);
  const queryUnavailable = directQuery.isError || (!isSuperuser && accessQuery.isError);

  let readOnlyReason: string | null = null;
  if (open && waitingForProtection) {
    readOnlyReason = t('rbac.direct.readOnlyLoading');
  } else if (open && queryUnavailable) {
    readOnlyReason = t('rbac.direct.readOnlyUnavailable');
  } else if (open && !isSuperuser && !hasSetRoles) {
    readOnlyReason = t('rbac.direct.readOnlyPermission');
  } else if (open && !isSuperuser && isSelf) {
    readOnlyReason = t('rbac.direct.readOnlySelf');
  } else if (open && !isSuperuser && knownProtected) {
    readOnlyReason = t('rbac.direct.readOnlyProtected');
  } else if (open && direct === undefined) {
    readOnlyReason = t('rbac.direct.readOnlyUnavailable');
  } else if (open && !isSuperuser && access === undefined) {
    readOnlyReason = t('rbac.direct.readOnlyUnavailable');
  }
  const canEdit = open && readOnlyReason === null && direct !== undefined;

  const draftProtectedPermissions = useMemo(() => protectedPanelPermissions(grants), [grants]);
  const draftNeedsSuperuser = !isSuperuser && draftProtectedPermissions.length > 0;
  const grantIssues = useMemo(() => grantValidationIssues(grants), [grants]);
  const retiredPermissions = useMemo(() => retiredGrantPermissions(grants), [grants]);
  const expiringProtectedPermissions = useMemo(
    () => expiringProtectedGrantPermissions(grants),
    [grants],
  );
  const hasInvalidTarget = grantIssues.some((issue) => issue.kind === 'invalid-target');
  const hasDuplicateTargetExpiry = grantIssues.some(
    (issue) => issue.kind === 'duplicate-target-expiry',
  );
  const saveBlocked = draftNeedsSuperuser || grantIssues.length > 0;

  const mutation = useMutation({
    mutationFn: () => rbacApi.updateDirectAccess(userId, normalizeGrantsForWrite(grants)),
    onSuccess: async () => {
      notifySuccess(t('rbac.direct.updated'));
      setEditing(false);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['rbac-direct-access', userId] }),
        queryClient.invalidateQueries({ queryKey: ['rbac-effective-access', userId] }),
        queryClient.invalidateQueries({ queryKey: ['my-permissions'] }),
      ]);
    },
    onError: (error: unknown) => notifyError(error),
  });

  const startEditing = () => {
    if (!canEdit || !direct) return;
    setGrants(direct.grants.map(cloneAccessGrant));
    setEditing(true);
  };

  const migratedFrom = direct?.migratedFrom ?? access?.migratedFrom ?? [];

  return (
    <div className="space-y-3" data-testid="user-access-panel">
      {access?.inventoryLimited && (
        <Alert>
          <AlertTitle>{t('rbac.effective.inventoryLimitedTitle')}</AlertTitle>
          <AlertDescription>{t('rbac.effective.inventoryLimitedDescription')}</AlertDescription>
        </Alert>
      )}
      {access?.superuser && (
        <Alert variant="warning" data-testid="effective-superuser-note">
          <AlertTitle>{t('rbac.effective.superuserTitle')}</AlertTitle>
          <AlertDescription>{t('rbac.effective.superuserDescription')}</AlertDescription>
        </Alert>
      )}
      <EffectiveAccessCard
        key={userId}
        panel={rows.panel}
        nodes={rows.nodes}
        servers={rows.servers}
        loading={open && accessQuery.isPending && !accessQuery.isError}
        unavailable={
          open && (accessQuery.isError || (!accessQuery.isPending && access === undefined))
        }
      />

      <section
        className="space-y-3 rounded-sm border border-border/60 p-3"
        data-testid="direct-access-section"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-mini font-semibold text-foreground">{t('rbac.direct.title')}</h3>
            <p className="text-micro text-muted-foreground">{t('rbac.direct.description')}</p>
          </div>
          {canEdit && !editing && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={startEditing}
              className="gap-1.5"
              data-testid="edit-direct-access"
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
              {t('rbac.direct.edit')}
            </Button>
          )}
          {editing && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setEditing(false)}
              disabled={mutation.isPending}
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
              {t('common:actions.cancel')}
            </Button>
          )}
        </div>

        <p className="text-micro text-muted-foreground">{t('rbac.direct.additiveScopesNote')}</p>
        <p className="text-micro text-muted-foreground">{t('rbac.direct.coverageNote')}</p>
        {!isSuperuser && (
          <p className="text-micro text-muted-foreground" data-testid="protection-unknown-note">
            {t('rbac.direct.protectionUnknownNote')}
          </p>
        )}

        {knownProtected && (
          <Alert variant="warning" data-testid="protected-account-warning">
            <AlertTitle>{t('rbac.direct.protectedAccountTitle')}</AlertTitle>
            <AlertDescription>
              {isSuperuser
                ? t('rbac.direct.protectedAccountSuperuserDescription')
                : t('rbac.direct.protectedAccountDescription')}
            </AlertDescription>
          </Alert>
        )}

        {!canEdit && !editing && readOnlyReason && (
          <p
            className="rounded-sm border border-border/50 bg-surface-1/40 px-2.5 py-2 text-micro text-muted-foreground"
            data-testid="direct-readonly-reason"
          >
            {readOnlyReason}
          </p>
        )}

        {migratedFrom.length > 0 && !editing && (
          <p className="rounded-sm border border-border/50 bg-surface-1/40 px-2.5 py-2 text-micro text-muted-foreground">
            {t('rbac.direct.migratedFrom', { roles: migratedFrom.join(' + ') })}
          </p>
        )}

        {editing ? (
          <>
            <p className="text-micro text-muted-foreground">
              {t('rbac.direct.protectedGrantHint')}
            </p>
            {draftNeedsSuperuser && (
              <Alert variant="warning" data-testid="direct-protected-grant-warning">
                <AlertTitle>{t('rbac.direct.protectedGrantTitle')}</AlertTitle>
                <AlertDescription>
                  {t('rbac.direct.protectedGrantDescription', {
                    permissions: draftProtectedPermissions.join(', '),
                  })}
                </AlertDescription>
              </Alert>
            )}
            {grantIssues.length > 0 && (
              <Alert variant="destructive" data-testid="direct-invalid-grants-warning">
                <AlertTitle>{t('rbac.dialog.invalidGrantsTitle')}</AlertTitle>
                <AlertDescription className="space-y-1">
                  {retiredPermissions.length > 0 && (
                    <p>
                      {t('rbac.dialog.retiredGrantsDescription', {
                        permissions: retiredPermissions.join(', '),
                      })}
                    </p>
                  )}
                  {expiringProtectedPermissions.length > 0 && (
                    <p>
                      {t('rbac.dialog.protectedExpiryDescription', {
                        permissions: expiringProtectedPermissions.join(', '),
                      })}
                    </p>
                  )}
                  {hasInvalidTarget && <p>{t('rbac.dialog.invalidTargetDescription')}</p>}
                  {hasDuplicateTargetExpiry && (
                    <p>{t('rbac.dialog.duplicateTargetExpiryDescription')}</p>
                  )}
                </AlertDescription>
              </Alert>
            )}
            <AccessGrantEditor
              value={grants}
              onChange={setGrants}
              nodes={nodes}
              servers={servers}
              panelPermissions={catalog?.panelPermissions}
              nodePermissions={catalog?.nodePermissions}
              serverPermissions={catalog?.serverPermissions}
              levelCatalog={catalog}
              disabled={mutation.isPending}
            />
            {saveBlocked && (
              <p className="text-micro text-destructive" data-testid="direct-save-blocked-reason">
                {draftNeedsSuperuser
                  ? t('rbac.direct.saveRequiresSuperuser')
                  : t('rbac.direct.saveInvalidGrants')}
              </p>
            )}
            <div className="flex justify-end">
              <Button
                type="button"
                size="sm"
                disabled={mutation.isPending || saveBlocked}
                onClick={() => mutation.mutate()}
                data-testid="save-direct-access"
              >
                {mutation.isPending ? t('saving') : t('rbac.direct.save')}
              </Button>
            </div>
          </>
        ) : (
          <p className="text-micro text-muted-foreground">
            {t('rbac.direct.grantCount', { count: direct?.grants.length ?? 0 })}
          </p>
        )}
      </section>
    </div>
  );
}

export default UserAccessPanel;
