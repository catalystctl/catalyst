import { useMemo, useRef, useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/i18n/format';
import { Link, useParams } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import { qk } from '../../lib/queryKeys';
import { buildDeployCommand } from '../../lib/deploy-command';
import { stripVersionPrefix } from '../../lib/version';
import {
  Server,
  ArrowLeft,
  Key,
  Terminal,
  Settings,
  Trash2,
  ExternalLink,
  Copy,
  AlertTriangle,
  Shield,
  Download,
} from 'lucide-react';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { useNode, useNodeStats } from '../../hooks/useNodes';
import NodeUpdateModal from '../../components/nodes/NodeUpdateModal';
import LocationsManagerModal from '../../components/nodes/LocationsManagerModal';
import NodeDeleteDialog from '../../components/nodes/NodeDeleteDialog';
import NodeAssignmentsList from '../../components/nodes/NodeAssignmentsList';
import NodeAssignmentModal from '../../components/nodes/NodeAssignmentModal';
import { nodesApi } from '../../services/api/nodes';
import { useEffectiveAccess } from '../../hooks/useEffectiveAccess';
import { notifyError, notifySuccess } from '../../utils/notify';
import ServerImportModal from '../../components/nodes/ServerImportModal';
import { reportSystemError } from '../../services/api/systemErrors';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogBody,
  DialogFooter,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';

import AgentControlPanel from '../../components/nodes/AgentControlPanel';
import TabErrorState from '../../components/servers/tabs/TabErrorState';
import TabEmptyState from '../../components/servers/tabs/TabEmptyState';
import WorkspaceHeader from '../../components/layout/WorkspaceHeader';
import LastUpdated from '../../components/shared/LastUpdated';

function ModalShell({
  open,
  onClose,
  title,
  description,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description: string;
  children: React.ReactNode;
  variant?: 'default' | 'danger';
}) {
  const { t } = useTranslation('nodes');
  return (
    <Dialog
      open={open}
      onOpenChange={(isOpen) => {
        if (!isOpen) onClose();
      }}
    >
      <DialogContent size="lg">
        <DialogHeader
         
         
        >
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-3">{children}</DialogBody>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t('common:actions.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function NodeDetailsPage() {
  const { t } = useTranslation('nodes');
  const { nodeId } = useParams();
  const queryClient = useQueryClient();
  const { data: node, isLoading, isError, refetch } = useNode(nodeId);
  const { data: stats } = useNodeStats(nodeId);
  const { check: hasAccess } = useEffectiveAccess();
  const target = { nodeId };
  const canReadNode = hasAccess(['node.read', 'admin.read'], { target });
  const canAgentControl = hasAccess(['node.agent_control', 'admin.write'], { target });
  const canUpdateNode = hasAccess(['node.update', 'admin.write'], { target });
  const canDeleteNode = hasAccess(['node.delete', 'admin.write'], { target });
  const canCreateOnNode = hasAccess(['server.create'], { includeTargets: false }) ||
    hasAccess(['node.create_servers', 'admin.write'], { target });
  const canGrantNodeAccess = hasAccess(['node.grant_access', 'node.assign', 'admin.write'], {
    includeTargets: false,
  });
  const hasNodeGrant = hasAccess([
    'node.read', 'node.view_stats', 'node.update', 'node.delete',
    'node.agent_control', 'node.manage_allocation', 'node.create_servers',
    'admin.read', 'admin.write',
  ], { target });
  const canAssignNodes = canGrantNodeAccess && hasNodeGrant;
  const canReadLocations = hasAccess(['location.read', 'admin.read', 'admin.write'], { includeTargets: false });
  const canCreateLocation = hasAccess(['location.create', 'admin.write'], { includeTargets: false });
  const canUpdateLocation = hasAccess(['location.update', 'admin.write'], { includeTargets: false });
  const canDeleteLocation = hasAccess(['location.delete', 'admin.write'], { includeTargets: false });
  const canManageLocations = canReadLocations || canCreateLocation || canUpdateLocation || canDeleteLocation;

  const [deployInfo, setDeployInfo] = useState<{
    deployUrl: string;
    deploymentToken: string;
    apiKey: string;
    expiresAt: string;
  } | null>(null);
  const [generatedApiKey, setGeneratedApiKey] = useState<string | null>(null);
  const [showAssignmentModal, setShowAssignmentModal] = useState(false);
  const [showUpdateModal, setShowUpdateModal] = useState(false);
  const [showLocationsModal, setShowLocationsModal] = useState(false);
  const [pendingCreatedLocationId, setPendingCreatedLocationId] = useState<string | null>(null);

  // Re-open the update modal after creating a location from within it
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      const createdId = detail?.createdId as string | undefined;
      if (createdId) setPendingCreatedLocationId(createdId);
      setShowUpdateModal(true);
    };
    window.addEventListener('catalyst:return-to-node-update', handler);
    return () => window.removeEventListener('catalyst:return-to-node-update', handler);
  }, []);

  useEffect(() => {
    const handler = () => setShowLocationsModal(true);
    window.addEventListener('catalyst:open-locations-modal', handler);
    return () => window.removeEventListener('catalyst:open-locations-modal', handler);
  }, []);

  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [showImportModal, setShowImportModal] = useState(false);

  // Check if API key exists for this node
  const { data: apiKeyStatus } = useQuery({
    queryKey: qk.nodeApiKey(nodeId!),
    queryFn: () => nodesApi.checkApiKey(nodeId!),
    enabled: Boolean(nodeId && canReadNode),
    staleTime: 30_000,
    placeholderData: (prev) => prev,
  });

  const deployMutation = useMutation({
    mutationFn: async () => {
      if (!node?.id) {
        reportSystemError({
          level: 'error',
          component: 'NodeDetailsPage',
          message: 'Missing node id',
          metadata: { context: 'deploy mutation' },
        });
        throw new Error('Missing node id');
      }
      return nodesApi.deploymentToken(node.id);
    },
    onSuccess: (info) => {
      setDeployInfo(info ?? null);
      notifySuccess(t('deploy.regenerated'));
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: qk.nodeApiKey(nodeId!) });
    },
    onError: (error: unknown) => {
      notifyError(error, 'nodes:deploy.regenerateError');
    },
  });

  const apiKeyMutation = useMutation({
    mutationFn: async () => {
      if (!node?.id) {
        reportSystemError({
          level: 'error',
          component: 'NodeDetailsPage',
          message: 'Missing node id',
          metadata: { context: 'api key mutation' },
        });
        throw new Error('Missing node id');
      }
      const regenerate = apiKeyStatus?.exists === true;
      return nodesApi.generateApiKey(node.id, regenerate);
    },
    onSuccess: (info) => {
      setGeneratedApiKey(info?.apiKey ?? null);
      notifySuccess(info?.regenerated ? t('apiKey.regenerated') : t('apiKey.generated'));
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: qk.nodeApiKey(nodeId!) });
    },
    onError: (error: unknown) => {
      notifyError(error, 'nodes:apiKey.generateError');
    },
  });

  const { data: unregisteredContainers = [] } = useQuery({
    queryKey: qk.unregisteredContainers(nodeId!),
    queryFn: () => nodesApi.getUnregisteredContainers(nodeId!),
    enabled: Boolean(nodeId && canReadNode),
    staleTime: 60_000,
    // P0-G: discovered_servers_updated SSE invalidates this; poll as defense
    // in depth for tabs that never receive the admin stream.
    refetchInterval: 300_000,
    refetchIntervalInBackground: false,
  });

  const serverList = useMemo(() => node?.servers ?? [], [node]);
  const serverListRef = useRef<HTMLDivElement>(null);
  const discoveredListRef = useRef<HTMLDivElement>(null);
  const serverListVirtualizer = useVirtualizer({
    count: serverList.length,
    getScrollElement: () => serverListRef.current,
    estimateSize: () => 48,
    overscan: 8,
    getItemKey: (index) => serverList[index]?.id ?? index,
  });
  const discoveredVirtualizer = useVirtualizer({
    count: unregisteredContainers.length,
    getScrollElement: () => discoveredListRef.current,
    estimateSize: () => 42,
    overscan: 8,
    getItemKey: (index) => unregisteredContainers[index]?.containerId ?? index,
  });

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-20">
        <div className="text-sm text-muted-foreground">{t('details.loading')}</div>
      </div>
    );
  }

  // `!node` stays its own guard so TypeScript keeps narrowing `node` below.
  // A failed background refetch keeps `node` cached while isError is true
  // (P0.4), so the page renders and the failure shows as a banner instead.
  if (!node) {
    return (
      <div className="flex items-center justify-center py-20">
        <TabErrorState message={t('details.loadError')} onRetry={() => refetch()} />
      </div>
    );
  }

  const serverCount = stats?.servers.total ?? node._count?.servers ?? serverList.length;

  return (
    <div className="space-y-5">
      {/* Cached node stays on screen when a background refetch fails. */}
      {isError && <TabErrorState message={t('details.loadError')} onRetry={() => refetch()} />}

      {/* ── Breadcrumb ── */}
      <Link
        to="/admin/nodes"
        className="inline-flex items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
      >
        <ArrowLeft className="h-3 w-3" />
        {t('details.backToNodes')}
      </Link>

      <WorkspaceHeader
        icon={Server}
        variant={node.isOnline ? 'success' : 'default'}
        title={node.name}
        titleAddon={
          <>
            <Badge
              variant={node.isOnline ? 'success' : 'secondary'}
              className="shrink-0 gap-1 text-micro"
            >
              {node.isOnline ? t('common:status.online') : t('common:status.offline')}
            </Badge>
            {node.agentVersion && stats?.agentUpdateAvailable && (
              <Badge variant="warning" className="shrink-0 gap-1 font-mono text-micro">
                {/* `latestAgentVersion` is a GitHub tag ("v1.93.7") while the
                    agent reports a bare version; the key renders both `v`
                    prefixes itself, so hand it the stripped values or the
                    tag renders as `vv1.93.7`. */}
                <AlertTriangle className="h-2.5 w-2.5" />
                {t('details.agentUpdate', {
                  current: stripVersionPrefix(node.agentVersion),
                  latest: stripVersionPrefix(stats.latestAgentVersion),
                })}
              </Badge>
            )}
          </>
        }
        description={[
          node.hostname,
          node.publicAddress,
          node.location?.name,
          node.lastSeenAt
            ? t('details.seen', { time: formatDateTime(node.lastSeenAt) })
            : t('details.neverSeen'),
          node.agentVersion && !stats?.agentUpdateAvailable
            ? t('details.agentVersion', { version: stripVersionPrefix(node.agentVersion) })
            : null,
        ]
          .filter(Boolean)
          .join(' · ')}
        actions={
          canReadNode || canAgentControl || canUpdateNode || canDeleteNode ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {canAgentControl && (
                <>
                  <Button
                    variant={apiKeyStatus?.exists ? 'outline' : 'default'}
                    size="sm"
                    onClick={() => apiKeyMutation.mutate()}
                    disabled={apiKeyMutation.isPending}
                    className="gap-1.5"
                  >
                    <Key className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">
                      {apiKeyMutation.isPending
                        ? t('details.generating')
                        : apiKeyStatus?.exists
                          ? t('apiKey.regenerate')
                          : t('apiKey.generate')}
                    </span>
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => deployMutation.mutate()}
                    disabled={deployMutation.isPending}
                    className="gap-1.5"
                  >
                    <Terminal className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">
                      {deployMutation.isPending ? t('details.generating') : t('details.deploy')}
                    </span>
                  </Button>
                </>
              )}
              {canReadNode && (
                <Button asChild size="sm" variant="outline">
                  <Link to={`/admin/nodes/${node.id}/allocations`} className="gap-1.5">
                    <Shield className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">{t('details.allocations')}</span>
                  </Link>
                </Button>
              )}
              {canUpdateNode && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setShowUpdateModal(true)}
                  className="gap-1.5"
                  aria-label={t('common:actions.edit')}
                >
                  <Settings className="h-3.5 w-3.5" />
                </Button>
              )}
              {canDeleteNode && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setShowDeleteModal(true)}
                  className="gap-1.5 text-destructive hover:border-destructive/30 hover:bg-destructive/5 hover:text-destructive"
                  aria-label={t('common:actions.delete')}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
          ) : null
        }
      />

      {/* ══════════════════════════════════════════════════════════════════
          AGENT CONTROL PANEL
          The main content area — status, logs, update, config, actions.
          Also contains live resource bars and capacity info
          (previously duplicated in the hero + separate cards).
      ══════════════════════════════════════════════════════════════════ */}
      <AgentControlPanel node={node} stats={stats ?? null} canControl={canAgentControl} />

      {/* ══════════════════════════════════════════════════════════════════
          SERVERS ON NODE
          Compact server list with count badge.
      ══════════════════════════════════════════════════════════════════ */}
      <div className="deck-panel overflow-hidden px-3 py-2.5">
        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Server className="h-3.5 w-3.5 text-primary" />
            <h3 className="type-overline">{t('servers.title')}</h3>
          </div>
          <div className="flex items-center gap-2">
            <Badge variant="outline" className="text-micro tabular-nums">
              {serverCount}
            </Badge>
            <Link
              to="/servers"
              className="text-micro font-medium text-primary hover:text-primary/80"
            >
              {t('servers.viewAll')}
            </Link>
          </div>
        </div>

        {serverList.length > 0 ? (
          <div ref={serverListRef} className="max-h-[28rem] overflow-y-auto">
            <div className="relative" style={{ height: serverListVirtualizer.getTotalSize() }}>
              {serverListVirtualizer.getVirtualItems().map((virtualRow) => {
                const server = serverList[virtualRow.index];
                if (!server) return null;
                return (
                  <div
                    ref={serverListVirtualizer.measureElement}
                    data-index={virtualRow.index}
                    key={server.id}
                    style={{ transform: `translateY(${virtualRow.start}px)` }}
                    className="absolute left-0 right-0 group flex items-center justify-between border-b border-border/20 py-2 last:border-0"
                  >
                    <div className="min-w-0 flex-1">
                      <Link
                        to={`/servers/${server.id}`}
                        className="truncate text-sm font-medium text-foreground transition-colors hover:text-primary"
                      >
                        {server.name}
                      </Link>
                      <div className="text-mini text-muted-foreground/50">{server.status}</div>
                    </div>
                    <Link
                      to={`/servers/${server.id}`}
                      className="ml-3 flex shrink-0 items-center gap-1 h-6 rounded-sm border border-border/40 px-2 text-micro text-muted-foreground opacity-100 transition-colors hover:border-primary/50 hover:text-primary focus-visible:opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100"
                    >
                      {t('servers.open')}
                      <ExternalLink className="h-3 w-3" />
                    </Link>
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <TabEmptyState title={t('servers.empty')} />
        )}
      </div>

      {/* ══════════════════════════════════════════════════════════════════
          DISCOVERED SERVERS
      ══════════════════════════════════════════════════════════════════ */}
      {canReadNode && unregisteredContainers.length > 0 && (
        <div className="deck-panel overflow-hidden border-warning/30 px-3 py-2.5">
          <div className="mb-3 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Download className="h-3.5 w-3.5 text-warning" />
              <h3 className="type-overline">{t('discovered.title')}</h3>
            </div>
            <div className="flex items-center gap-2">
              <LastUpdated queryKey={qk.unregisteredContainers(nodeId!)} />
              {canCreateOnNode && (
                <Button size="sm" onClick={() => setShowImportModal(true)} className="gap-1.5">
                  <Download className="h-3.5 w-3.5" />
                  {t('import.button')}
                </Button>
              )}
            </div>
          </div>
          <div className="text-mini text-muted-foreground/50">
            {t('discovered.count', { total: unregisteredContainers.length })}
          </div>
          <div ref={discoveredListRef} className="mt-2 max-h-[28rem] overflow-y-auto">
            <div className="relative" style={{ height: discoveredVirtualizer.getTotalSize() }}>
              {discoveredVirtualizer.getVirtualItems().map((virtualRow) => {
                const c = unregisteredContainers[virtualRow.index] as any;
                if (!c) return null;
                return (
                  <div
                    ref={discoveredVirtualizer.measureElement}
                    data-index={virtualRow.index}
                    key={c.containerId}
                    style={{ transform: `translateY(${virtualRow.start}px)` }}
                    className="absolute left-0 right-0 flex items-center justify-between border-b border-border/20 py-1.5 last:border-0"
                  >
                    <div className="min-w-0 flex-1 overflow-hidden">
                      <div className="font-mono text-mini font-medium text-foreground">
                        {c.containerId}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-micro text-muted-foreground/50">
                        <span>{c.image || t('import.unknownImage')}</span>
                        <Badge
                          variant={c.status?.includes('Up') ? 'success' : 'secondary'}
                          className="text-micro"
                        >
                          {c.status?.includes('Up')
                            ? t('common:status.running')
                            : t('common:status.stopped')}
                        </Badge>
                        {c.networkMode && (
                          <Badge
                            variant={c.networkMode === 'host' ? 'warning' : 'outline'}
                            className="text-micro"
                          >
                            {c.networkMode === 'host' ? t('import.host') : t('import.bridge')}
                          </Badge>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════════
          NODE ASSIGNMENTS
      ══════════════════════════════════════════════════════════════════ */}
      {canReadNode || canAssignNodes ? (
        <div className="space-y-3">
          <NodeAssignmentsList nodeId={nodeId!} canManage={canAssignNodes} />
          {canAssignNodes && (
            <div className="flex justify-center">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setShowAssignmentModal(true)}
                className="gap-1.5 border-dashed border-border/40"
              >
                <Shield className="h-3.5 w-3.5" />
                {t('assign.cta')}
              </Button>
            </div>
          )}
        </div>
      ) : null}

      {/* ══════════════════════════════════════════════════════════════════
          MODALS
      ══════════════════════════════════════════════════════════════════ */}

      {/* Deploy Script Modal */}
      <ModalShell
        open={!!deployInfo}
        onClose={() => setDeployInfo(null)}
        title={t('deploy.title')}
        description={t('deploy.description')}
      >
        <div className="min-w-0 max-w-full overflow-x-auto rounded-md border border-border/40 bg-surface-2 px-3 py-2 font-mono text-xs text-foreground">
          <code className="block max-w-full break-all whitespace-pre-wrap">
            {deployInfo ? buildDeployCommand(deployInfo.deployUrl, deployInfo.apiKey) : ''}
          </code>
        </div>
        <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
          <span className="min-w-0">
            {t('deploy.tokenExpires', {
              time: deployInfo ? formatDateTime(deployInfo.expiresAt) : '',
            })}
          </span>
          <Button
            variant="outline"
            size="sm"
            className="shrink-0 gap-1.5"
            onClick={() => {
              if (!deployInfo) return;
              navigator.clipboard.writeText(
                buildDeployCommand(deployInfo.deployUrl, deployInfo.apiKey),
              );
              notifySuccess(t('deploy.copied'));
            }}
          >
            <Copy className="h-3 w-3" />
            {t('common:actions.copy')}
          </Button>
        </div>
      </ModalShell>

      {/* API Key Modal */}
      <ModalShell
        open={!!generatedApiKey}
        onClose={() => setGeneratedApiKey(null)}
        title={t('apiKey.title')}
        description={t('apiKey.description')}
      >
        {apiKeyStatus?.exists && (
          <div className="flex items-center gap-2 rounded-md border border-warning/30 bg-warning/5 px-4 py-3 text-xs text-warning">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>{t('apiKey.revoked')}</span>
          </div>
        )}
        <div className="min-w-0 max-w-full overflow-x-auto rounded-md border border-border/40 bg-surface-2 px-3 py-2 font-mono text-xs text-foreground">
          <code className="block max-w-full break-all whitespace-pre-wrap">
            api_key = &quot;{generatedApiKey}&quot;
          </code>
        </div>
        <div className="flex items-center gap-2 rounded-md border border-warning/30 bg-warning/5 px-4 py-3 text-xs text-warning">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <strong>{t('apiKey.important')}</strong> {t('apiKey.saveNow')}
        </div>
        <div className="flex justify-end">
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              if (generatedApiKey) {
                navigator.clipboard.writeText(generatedApiKey);
                notifySuccess(t('apiKey.copied'));
              }
            }}
            className="gap-1.5"
          >
            <Copy className="h-3 w-3" />
            {t('common:actions.copy')}
          </Button>
        </div>
      </ModalShell>

      {/* Controlled Locations, Update & Delete Modals */}
      <LocationsManagerModal
        open={canManageLocations && showLocationsModal}
        onOpenChange={setShowLocationsModal}
        canRead={canReadLocations}
        canCreate={canCreateLocation}
        canUpdate={canUpdateLocation}
        canDelete={canDeleteLocation}
      />
      {canUpdateNode && showUpdateModal && node && (
        <NodeUpdateModal
          node={node}
          open
          onOpenChange={(open) => {
            if (!open) {
              setShowUpdateModal(false);
              setPendingCreatedLocationId(null);
            }
          }}
          createdLocationId={pendingCreatedLocationId}
        />
      )}
      {canDeleteNode && showDeleteModal && (
        <NodeDeleteDialog
          nodeId={node.id}
          nodeName={node.name}
          open
          onOpenChange={(open) => {
            if (!open) setShowDeleteModal(false);
          }}
        />
      )}

      {/* Assignment Modal */}
      <NodeAssignmentModal
        nodeId={nodeId!}
        open={canAssignNodes && showAssignmentModal}
        onClose={() => setShowAssignmentModal(false)}
      />

      {/* Server Import Modal */}
      <ServerImportModal
        open={canCreateOnNode && showImportModal}
        onClose={() => setShowImportModal(false)}
        nodeId={nodeId!}
        containers={unregisteredContainers}
      />
    </div>
  );
}

export default NodeDetailsPage;
