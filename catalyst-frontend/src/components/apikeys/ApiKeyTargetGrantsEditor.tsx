import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useEffectiveAccess } from '../../hooks/useEffectiveAccess';
import type { AccessGrant, AccessGrantScope } from '../admin/rbac/types';
import {
  NODE_PERMISSION_VALUES,
  SERVER_PERMISSION_VALUES,
} from '../admin/rbac/levels';

type TargetScope = Extract<AccessGrantScope, 'node' | 'node_servers' | 'server'>;

const SCOPES: TargetScope[] = ['node', 'node_servers', 'server'];

/** Target-scoped key ceilings, limited to access the creator currently covers. */
export default function ApiKeyTargetGrantsEditor({
  value,
  onChange,
  disabled = false,
}: {
  value: AccessGrant[];
  onChange: (grants: AccessGrant[]) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation(['profile', 'layout', 'common']);
  const { data: access, check } = useEffectiveAccess();
  const [scope, setScope] = useState<TargetScope>('node');
  const targets = useMemo(() => {
    if (scope === 'server') {
      return (access?.servers ?? []).map((row) => ({ id: row.serverId, label: row.serverName }));
    }
    return (access?.nodes ?? []).map((row) => ({ id: row.nodeId, label: row.nodeName }));
  }, [access, scope]);
  const [targetId, setTargetId] = useState(targets[0]?.id ?? '');
  const [selected, setSelected] = useState<string[]>([]);
  const targetKey = JSON.stringify([scope, targets.map((target) => target.id)]);
  const [previousTargetKey, setPreviousTargetKey] = useState(targetKey);

  // Target-local selections cannot survive a change in the available targets.
  if (previousTargetKey !== targetKey) {
    setPreviousTargetKey(targetKey);
    if (!targets.some((target) => target.id === targetId)) {
      setTargetId(targets[0]?.id ?? '');
    }
    setSelected([]);
  }

  const permissionValues: readonly string[] = scope === 'node' ? NODE_PERMISSION_VALUES : SERVER_PERMISSION_VALUES;
  const availablePermissions = useMemo(() => permissionValues.filter((permission) => {
    if (!targetId) return false;
    return scope === 'server'
      ? check([permission], { target: { serverId: targetId }, scope: 'server' })
      : scope === 'node'
        ? check([permission], { target: { nodeId: targetId }, scope: 'node' })
        : check([permission], { target: { nodeId: targetId }, scope: 'server' });
  }), [check, permissionValues, scope, targetId]);
  const selectedAvailablePermissions = selected.filter((permission) =>
    availablePermissions.some((available) => available === permission),
  );

  const scopeLabel = (value: TargetScope) => {
    if (value === 'node') return t('layout:nav.nodes');
    if (value === 'server') return t('layout:nav.servers');
    return `${t('layout:nav.servers')} · ${t('layout:nav.nodes')}`;
  };

  const targetLabel = (grant: AccessGrant) => {
    if (grant.scope === 'server') {
      return access?.servers.find((row) => row.serverId === grant.serverId)?.serverName ?? grant.serverId ?? '';
    }
    return access?.nodes.find((row) => row.nodeId === grant.nodeId)?.nodeName ?? grant.nodeId ?? '';
  };

  const addGrant = () => {
    if (!targetId || selectedAvailablePermissions.length === 0) return;
    const grant: AccessGrant = {
      scope,
      nodeId: scope === 'server' ? null : targetId,
      serverId: scope === 'server' ? targetId : null,
      permissions: selectedAvailablePermissions,
      expiresAt: null,
    };
    const next = value.filter((existing) => !(
      existing.scope === grant.scope &&
      existing.nodeId === grant.nodeId &&
      existing.serverId === grant.serverId
    ));
    onChange([...next, grant]);
    setSelected([]);
  };

  return (
    <div className="space-y-3 rounded-sm border border-border/50 p-3">
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="block space-y-1">
          <span className="type-overline">{t('profile:apiKeys.form.permissions')}</span>
          <select
            className="h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground"
            value={scope}
            disabled={disabled}
            onChange={(event) => setScope(event.target.value as TargetScope)}
          >
            {SCOPES.map((option) => <option key={option} value={option}>{scopeLabel(option)}</option>)}
          </select>
        </label>
        <label className="block space-y-1">
          <span className="type-overline">{scope === 'server' ? t('layout:nav.servers') : t('layout:nav.nodes')}</span>
          <select
            className="h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground"
            value={targetId}
            disabled={disabled || targets.length === 0}
            onChange={(event) => { setTargetId(event.target.value); setSelected([]); }}
          >
            {targets.map((target) => <option key={target.id} value={target.id}>{target.label}</option>)}
          </select>
        </label>
      </div>

      <div className="grid max-h-48 gap-1.5 overflow-y-auto sm:grid-cols-2">
        {availablePermissions.map((permission) => (
          <label key={permission} className="flex items-center gap-2 text-mini text-muted-foreground">
            <input
              type="checkbox"
              checked={selectedAvailablePermissions.includes(permission)}
              disabled={disabled}
              onChange={(event) => setSelected(event.target.checked
                ? [...selectedAvailablePermissions, permission]
                : selectedAvailablePermissions.filter((value) => value !== permission))}
            />
            <span className="font-mono text-micro">{permission}</span>
          </label>
        ))}
      </div>
      <Button type="button" variant="outline" size="sm" onClick={addGrant} disabled={disabled || !targetId || selectedAvailablePermissions.length === 0}>
        <Plus className="h-3.5 w-3.5" />
        {t('common:actions.add', { defaultValue: 'Add' })}
      </Button>

      {value.length > 0 && (
        <div className="space-y-1.5 border-t border-border/50 pt-2">
          {value.map((grant, index) => (
            <div key={`${grant.scope}:${grant.nodeId ?? grant.serverId}:${index}`} className="flex items-center justify-between gap-2 text-micro">
              <div className="min-w-0">
                <span className="font-medium text-foreground">{scopeLabel(grant.scope as TargetScope)} · {targetLabel(grant)}</span>
                <span className="ml-2 font-mono text-muted-foreground">{grant.permissions.join(', ')}</span>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={t('common:actions.remove')}
                disabled={disabled}
                onClick={() => onChange(value.filter((_, itemIndex) => itemIndex !== index))}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
