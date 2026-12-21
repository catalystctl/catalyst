import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { KeyRound, Shield } from 'lucide-react';

import { AccessGrantEditor } from '@/components/admin/rbac/AccessGrantEditor';
import type { AccessGrant } from '@/components/admin/rbac/types';
import { hasSuperuserGrant, protectedPanelPermissions } from '@/components/admin/rbac/levels';
import { rbacPermissionLabel } from '@/components/admin/rbac/permissionLabels';
import {
  expiringProtectedGrantPermissions,
  grantValidationIssues,
  normalizeGrantsForWrite,
  retiredGrantPermissions,
} from '@/components/admin/rbac/grants';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { useNodes } from '@/hooks/useNodes';
import { rbacApi, type RbacRolePayload } from '@/services/api/rbac';
import { serversApi } from '@/services/api/servers';
import type { Role } from '@/types/admin';

export type { RbacRolePayload } from '@/services/api/rbac';

export function RbacRoleDialog({
  open,
  onOpenChange,
  role,
  prefillFrom,
  onSubmit,
  isPending = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  role?: Role | null;
  prefillFrom?: Role | null;
  onSubmit: (payload: RbacRolePayload) => void;
  isPending?: boolean;
}) {
  const { t } = useTranslation('admin-access');
  const source = prefillFrom ?? role;
  const isEdit = Boolean(role && !prefillFrom);
  const [name, setName] = useState(() =>
    prefillFrom ? t('roles.duplicateName', { name: prefillFrom.name }) : (source?.name ?? ''),
  );
  const [description, setDescription] = useState(() => source?.description ?? '');
  const [administratorLevel, setAdministratorLevel] = useState(
    () => source?.administratorLevel ?? false,
  );
  const [grants, setGrants] = useState<AccessGrant[]>(() =>
    (source?.grants ?? []).map((grant) => ({
      scope: grant.scope,
      nodeId: grant.nodeId ?? null,
      serverId: grant.serverId ?? null,
      permissions: [...grant.permissions],
      expiresAt: grant.expiresAt ?? null,
    })),
  );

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

  const superuser = useMemo(() => hasSuperuserGrant(grants), [grants]);
  const protectedPermissions = useMemo(() => protectedPanelPermissions(grants), [grants]);
  const protectedByGrants = protectedPermissions.length > 0;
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
  const hasRedundantGrants = grants.some(
    (grant) =>
      grant.permissions.length > 0 &&
      !(grant.scope === 'panel' && grant.permissions.length === 1 && grant.permissions[0] === '*'),
  );
  // The backend permits an empty role and an Administrator-level marker on its
  // own; neither is a superuser grant. Only malformed grant rows block submit.
  const canSubmit = name.trim().length > 0 && grantIssues.length === 0 && !isPending;

  const toggleSuperuser = (checked: boolean) => {
    setGrants((current) => {
      const withoutWildcard = current
        .map((grant) =>
          grant.scope === 'panel'
            ? {
                ...grant,
                permissions: grant.permissions.filter((permission) => permission !== '*'),
              }
            : grant,
        )
        .filter((grant) => grant.permissions.length > 0);
      if (!checked) return withoutWildcard;
      return [
        { scope: 'panel', nodeId: null, serverId: null, permissions: ['*'], expiresAt: null },
        ...withoutWildcard,
      ];
    });
  };

  const submit = () => {
    if (!canSubmit) return;
    onSubmit({
      name: name.trim(),
      description: description.trim() || null,
      administratorLevel,
      grants: normalizeGrantsForWrite(grants),
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="full">
        <DialogHeader>
          <DialogTitle>
            {isEdit ? t('rbac.dialog.editTitle') : t('rbac.dialog.createTitle')}
          </DialogTitle>
          <DialogDescription>{t('rbac.dialog.description')}</DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-4">
          <div className="grid gap-3 md:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="rbac-role-name">{t('roles.nameLabel')}</Label>
              <Input
                id="rbac-role-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                disabled={isPending}
                maxLength={100}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="rbac-role-description">{t('roles.descriptionLabel')}</Label>
              <Textarea
                id="rbac-role-description"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                disabled={isPending}
                maxLength={500}
                rows={2}
              />
            </div>
          </div>

          <div className="grid gap-3 lg:grid-cols-2">
            <label className="flex cursor-pointer items-start gap-3 rounded-sm border border-warning/30 bg-warning/5 p-3">
              <Checkbox
                checked={superuser}
                onCheckedChange={(checked) => toggleSuperuser(checked === true)}
                disabled={isPending}
                aria-label={t('rbac.dialog.superuser')}
              />
              <span className="space-y-1">
                <span className="flex items-center gap-2 text-mini font-medium text-foreground">
                  <KeyRound className="h-4 w-4 text-warning" aria-hidden="true" />
                  {t('rbac.dialog.superuser')}
                </span>
                <span className="block text-micro text-muted-foreground">
                  {t('rbac.dialog.superuserHint')}
                </span>
              </span>
            </label>
            <label className="flex cursor-pointer items-start gap-3 rounded-sm border border-border p-3">
              <Checkbox
                checked={administratorLevel}
                onCheckedChange={(checked) => setAdministratorLevel(checked === true)}
                disabled={isPending}
                aria-label={t('rbac.dialog.administratorLevel')}
              />
              <span className="space-y-1">
                <span className="flex items-center gap-2 text-mini font-medium text-foreground">
                  <Shield className="h-4 w-4 text-primary" aria-hidden="true" />
                  {t('rbac.dialog.administratorLevel')}
                </span>
                <span className="block text-micro text-muted-foreground">
                  {t('rbac.dialog.administratorLevelHint')}
                </span>
              </span>
            </label>
          </div>

          {!administratorLevel && !protectedByGrants && (
            <p className="rounded-sm border border-border/60 bg-surface-1/30 px-3 py-2 text-micro text-muted-foreground">
              {t('rbac.dialog.protectedPreSelectionHint')}
            </p>
          )}

          {grantIssues.length > 0 && (
            <Alert variant="destructive" data-testid="rbac-invalid-grants-warning">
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

          {(administratorLevel || protectedByGrants) && (
            <Alert variant="warning" data-testid="rbac-protected-warning">
              <AlertTitle>{t('rbac.dialog.protectedTitle')}</AlertTitle>
              <AlertDescription className="space-y-1">
                <p>
                  {administratorLevel
                    ? t('rbac.dialog.protectedAdministratorDescription')
                    : t('rbac.dialog.protectedDescription')}
                </p>
                {protectedByGrants && (
                  <p>
                    {t('rbac.dialog.protectedGrantDescription', {
                      permissions: protectedPermissions
                        .map((permission) => rbacPermissionLabel(t, permission))
                        .join(', '),
                    })}
                  </p>
                )}
              </AlertDescription>
            </Alert>
          )}

          {superuser && hasRedundantGrants && (
            <p
              className="rounded-sm border border-warning/25 bg-warning/5 px-3 py-2 text-micro text-muted-foreground"
              data-testid="rbac-superuser-redundant-note"
            >
              {t('rbac.dialog.superuserRedundantNote')}
            </p>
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
            disabled={isPending || superuser}
          />
        </DialogBody>
        <DialogFooter className="sm:justify-between">
          <span className="text-micro text-muted-foreground">{t('rbac.dialog.footerHint')}</span>
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              disabled={isPending}
              onClick={() => onOpenChange(false)}
            >
              {t('common:actions.cancel')}
            </Button>
            <Button size="sm" disabled={!canSubmit} onClick={submit}>
              {isPending ? t('saving') : isEdit ? t('roles.saveChanges') : t('roles.createTitle')}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default RbacRoleDialog;
