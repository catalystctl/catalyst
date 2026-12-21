import { useCallback, useEffect, useMemo, useState, Suspense } from 'react';
import { useServerDatabaseMutations } from '../../hooks/useServerDatabaseMutations';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router';
import { Terminal, AlertTriangle, Copy, Plug } from 'lucide-react';
import { useServer } from '../../hooks/useServer';
import { useSeedOnIdentity } from '../../hooks/useSeedOnIdentity';
import { useServerMetrics } from '../../hooks/useServerMetrics';
import { useServerMetricsHistory, type MetricsTimeRange } from '../../hooks/useServerMetricsHistory';
import { useTasks, normalizeTasks } from '../../hooks/useTasks';
import { useServerDatabases, useAvailableDatabaseHosts } from '../../hooks/useServerDatabases';
import { useAuthStore } from '../../stores/authStore';
import { useEffectiveAccess } from '../../hooks/useEffectiveAccess';
import { useServerPermissionOptions } from '../../lib/serverPermissions';
import { useConsole } from '../../hooks/useConsole';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { qk } from '../../lib/queryKeys';
import {
 optimisticListUpdate,
 optimisticQueryUpdate,
 optimisticServerUpdate,
 restoreQuerySnapshot,
} from '../../lib/queryUtils';
import { serversApi } from '../../services/api/servers';
import { nodesApi } from '../../services/api/nodes';
import { tasksApi } from '../../services/api/tasks';
import { notifyError, notifySuccess } from '../../utils/notify';
import { getLocalizedErrorMessage } from '../../i18n/api-errors';
import { canShowServerDatabasesTab, canShowServerSftpTab } from '../../utils/serverTabs';
import { reportSystemError } from '../../services/api/systemErrors';
import type { ServerAllocation, ServerInvite, ServerPermissionsResponse } from '../../types/server';
import type { ServerDatabase } from '../../types/database';
import ServerControls from '../../components/servers/ServerControls';
import ServerStatusBadge from '../../components/servers/ServerStatusBadge';
import ServerHeaderStats from '../../components/servers/ServerHeaderStats';
import ServerTabBar, { type ServerNavTab } from '../../components/servers/ServerTabBar';
import WorkspaceHeader from '../../components/layout/WorkspaceHeader';
import ErrorBoundary from '../../components/shared/ErrorBoundary';
import { usePluginTabs } from '../../plugins/hooks';
import { matchesTemplateFilter } from '../../plugins/templateFilter';
import PluginErrorBoundary from '../../plugins/PluginErrorBoundary';
import { hasAnyPermission } from '../../components/auth/ProtectedRoute';
import { restoreServerTab, writeLastServerTab } from '../../components/servers/serverTabPreference';
import InviteLinkModal from '../../components/servers/InviteLinkModal';
import ServerTabCard from '../../components/servers/tabs/ServerTabCard';
import TabErrorState from '../../components/servers/tabs/TabErrorState';
import { SERVER_NAME_PATTERN, MAX_SERVER_NAME_LENGTH } from '../../lib/serverLimits';
import { ServerOverviewTab, ServerConsoleTab, ServerSftpTab, ServerTasksTab, ServerDatabasesTab, ServerMetricsTab, ServerSettingsTab, ServerAdminTab, ServerUsersTab, ServerConfigurationTab, ServerModManagerTab, ServerPluginManagerTab, ServerActivityLogTab, AlertsPage, FileManager, BackupSection, TabSkeleton } from '../../components/servers/serverDetailsConfig.js';
import { TAB_KEYS, tabIcons } from '../../components/servers/serverDetailsTabs.js';
import type { TabKey } from '../../components/servers/serverDetailsTabs.js';


















































function ServerDetailsPage() {
 const { t } = useTranslation('servers');
 const { serverId, tab } = useParams();
 const navigate = useNavigate();
 const queryClient = useQueryClient();
 const { data: server, isLoading, isError, refetch } = useServer(serverId);
 // F10: live gauges + the metrics tab's "live usage" label are driven by the
 // metrics stream's own status, never by the console socket.
 const { metrics: liveMetrics, status: metricsStreamStatus } = useServerMetrics(
   serverId,
   server?.allocatedMemoryMb,
 );
 const metricsStreamConnected = metricsStreamStatus === 'connected';
 const user = useAuthStore((s) => s.user);
 const { check: checkEffectiveAccess } = useEffectiveAccess();
 const serverPluginTabs = usePluginTabs('server');
 const rawUserPermissions = user?.permissions;
 const userPermissions = useMemo(() => rawUserPermissions ?? [], [rawUserPermissions]);

 // ── Metrics ──
 const [metricsTimeRange, setMetricsTimeRange] = useState<MetricsTimeRange>({
 hours: 1,
 limit: 60,
 label: t('timeRange.presets.hour1'),
 });
 const { data: metricsHistory } = useServerMetricsHistory(
 serverId,
 metricsTimeRange,
 );

 // ── Console ──
 const consoleScrollback = 2000;
 const {
 entries,
 send,
 isConnected,
 streamStatus,
 isLoading: consoleLoading,
 isError: consoleError,
 refetch: refetchConsole,
 clear: clearConsole,
 } = useConsole(serverId, {
 initialLines: consoleScrollback,
 maxEntries: consoleScrollback,
 });
 // Initial logs load is owned by useConsole/useQuery — do NOT refetch on every
 // render via an effect on refetchConsole (unstable deps caused /logs spam).

 // ── Auth / permissions ──
 // The detail response is computed from the same target-aware principal as the
 // backend action guards. Flat panel/admin permissions must never unlock a
 // control on this particular server.
 const serverPerms = useMemo(
 () => new Set(server?.effectivePermissions ?? []),
 [server?.effectivePermissions],
 );
 const hasServerPerm = useCallback(
 (perm: string) => serverPerms.has(perm),
 [serverPerms],
 );

 // ── Tab labels ──
 const tabLabels = useMemo<Record<TabKey, string>>(
 () => ({
 overview: t('tabs.overview'),
 console: t('tabs.console'),
 files: t('tabs.files'),
 sftp: t('tabs.sftp'),
 backups: t('tabs.backups'),
 tasks: t('tabs.tasks'),
 databases: t('tabs.databases'),
 metrics: t('tabs.metrics'),
 alerts: t('tabs.alerts'),
 activity: t('tabs.activity'),
 modManager: t('tabs.modManager'),
 pluginManager: t('tabs.pluginManager'),
 configuration: t('tabs.configuration'),
 users: t('tabs.users'),
 settings: t('tabs.settings'),
 admin: t('tabs.admin'),
 }),
 [t],
 );

 // ── Derived state ──
 const isSuspended = server?.status === 'suspended';
 const isPluginTab = Boolean(tab?.startsWith('plugin:'));


 const activePluginTabId = isPluginTab ? tab!.slice('plugin:'.length) : null;
 const activeTab = useMemo(() => {
 const key = tab ?? 'console';
 if ((TAB_KEYS as readonly string[]).includes(key)) return key as TabKey;
 // Plugin tabs use raw `tab` param; keep a built-in default for header logic only
 return 'console';
 }, [tab]);

 // canSend: allow commands when SSE is connected (or reconnecting) AND server is running
 const canSend =
 (isConnected || streamStatus === 'reconnecting') &&
 Boolean(serverId) &&
 server?.status === 'running' &&
 !isSuspended &&
 hasServerPerm('console.write');

 const serverGameVersion =
 server?.environment?.MC_VERSION ||
 server?.environment?.MINECRAFT_VERSION ||
 server?.environment?.GAME_VERSION ||
 server?.environment?.SERVER_VERSION ||
 server?.environment?.VERSION;

 // ── Tasks ──
 const canReadTasks = hasServerPerm('server.read');
 const canManageTasks = hasServerPerm('server.schedule');
 const { data: tasksData, isLoading: tasksLoading } = useTasks(serverId, canReadTasks);
 const tasks = normalizeTasks(tasksData);

 // ── Databases ──
 const canReadDatabases = hasServerPerm('database.read');
 const canCreateDatabases = hasServerPerm('database.create');
 const canRotateDatabases = hasServerPerm('database.rotate');
 const canDeleteDatabases = hasServerPerm('database.delete');
 const {
 data: databases = [],
 isLoading: databasesLoading,
 isError: databasesError,
 } = useServerDatabases(serverId, canReadDatabases);
 const { data: databaseHosts = [], isFetched: databaseHostsFetched } = useAvailableDatabaseHosts(canReadDatabases);
 const databaseAllocation = server?.databaseAllocation ?? 0;

 // ── Permissions / Users ──
 const { data: permissionsData } = useQuery<ServerPermissionsResponse>({
 queryKey: qk.serverPermissions(serverId ?? ''),
 queryFn: () => serversApi.permissions(serverId ?? ''),
 enabled: Boolean(serverId && server) && hasServerPerm('server.read'),
 staleTime: 5 * 60 * 1000,
 });
 const { data: invites = [] } = useQuery<ServerInvite[]>({
 queryKey: qk.serverInvites(serverId ?? ''),
 queryFn: () => serversApi.listInvites(serverId ?? ''),
 enabled: Boolean(serverId && server) && hasServerPerm('server.read'),
 staleTime: 10 * 60 * 1000,
 });

 // ── Allocations (admin) ──
 // Always coerce to arrays — `?? []` only covers undefined, not object cache shapes.
 const allocationsQuery = useQuery({
 queryKey: qk.serverAllocations(serverId ?? ''),
 queryFn: () => serversApi.allocations(serverId ?? ''),
 enabled: Boolean(serverId && server) && hasServerPerm('server.read'),
 staleTime: 30_000,
 select: (data) => (Array.isArray(data) ? data : []),
 });
 const allocations = Array.isArray(allocationsQuery.data) ? allocationsQuery.data : [];
 const allocationsError = allocationsQuery.error
 ? getLocalizedErrorMessage(allocationsQuery.error)
 : null;

 // Free node allocations for the server's node (dropdown options)
 const nodeIdForAllocations = server?.nodeId;
 const canReadNodeAllocations = Boolean(nodeIdForAllocations) && checkEffectiveAccess(['node.read'], {
 target: { nodeId: nodeIdForAllocations },
 scope: 'node',
 });
 const nodeAllocationsQuery = useQuery({
 queryKey: qk.adminNodeAllocations(nodeIdForAllocations ?? ''),
 queryFn: () => nodesApi.allocations(nodeIdForAllocations ?? ''),
 enabled: canReadNodeAllocations && hasServerPerm('server.network'),
 staleTime: 30_000,
 select: (data) => (Array.isArray(data) ? data : []),
 });
 const availableNodeAllocations = (
 Array.isArray(nodeAllocationsQuery.data) ? nodeAllocationsQuery.data : []
 ).filter((allocation) => !allocation.serverId);
 const availableNodeAllocationsError = nodeAllocationsQuery.error
 ? getLocalizedErrorMessage(nodeAllocationsQuery.error)
 : null;

 // ── State: Settings ──
 const [serverName, setServerName] = useState('');

 // ── State: Admin ──
 const [suspendReason, setSuspendReason] = useState('');
 const [newContainerPort, setNewContainerPort] = useState('');
 const [selectedAllocationId, setSelectedAllocationId] = useState('');
 const [restartPolicy, setRestartPolicy] = useState<
 'always' | 'on-failure' | 'never'
 >('on-failure');
 const [maxCrashCount, setMaxCrashCount] = useState('5');

 // ── State: Configuration ──
 const [startupCommand, setStartupCommand] = useState('');

 // ── State: Users ──
 const [inviteEmail, setInviteEmail] = useState('');
 const [invitePreset, setInvitePreset] = useState<
 'readOnly' | 'power' | 'full' | 'custom'
 >('readOnly');
 const [invitePermissions, setInvitePermissions] = useState<string[]>([]);
 const [accessPermissions, setAccessPermissions] = useState<
 Record<string, string[]>
 >({});
 // Copy/paste invite link modal (shown when SMTP is not configured or the
 // link was regenerated). The modal owns its own copy-to-clipboard state.
 const [inviteLinkModal, setInviteLinkModal] = useState<{
 email: string;
 url: string;
 inviteId: string;
 } | null>(null);

 // ── State: Databases ──
 const [databaseHostId, setDatabaseHostId] = useState('');
 const [databaseName, setDatabaseName] = useState('');
 // One-time credentials from the latest create/rotate response. The list
 // endpoint never returns passwords, so hold them here for the reveal dialog.
 const [revealedDatabaseCredentials, setRevealedDatabaseCredentials] =
 useState<ServerDatabase | null>(null);

  // Seed once per server: live metrics replace the cached `server` object
  // every 400 ms, which used to reset unsaved settings (issue #320).
  useSeedOnIdentity(server?.id, () => {
    if (!server) return;
    setServerName(server.name ?? '');
    setRestartPolicy(server.restartPolicy ?? 'on-failure');
    setMaxCrashCount(
      server.maxCrashCount !== undefined && server.maxCrashCount !== null
        ? String(server.maxCrashCount)
        : '5',
    );
    setStartupCommand(server.startupCommand ?? server.template?.startup ?? '');
  });

 const [prevPermissionsData, setPrevPermissionsData] = useState(permissionsData?.data);
 if (permissionsData?.data !== prevPermissionsData) {
 setPrevPermissionsData(permissionsData?.data);
 if (permissionsData?.data) {
 const nextPermissions: Record<string, string[]> = {};
 permissionsData.data.forEach((entry) => {
 nextPermissions[entry.userId] = entry.permissions;
 });
 setAccessPermissions(nextPermissions);
 }
 }

 const [prevPresets, setPrevPresets] = useState(permissionsData?.presets);
 const [prevInvitePreset, setPrevInvitePreset] = useState(invitePreset);
 if (permissionsData?.presets !== prevPresets || invitePreset !== prevInvitePreset) {
 setPrevPresets(permissionsData?.presets);
 setPrevInvitePreset(invitePreset);
 if (permissionsData?.presets && invitePreset !== 'custom') {
 setInvitePermissions(permissionsData.presets[invitePreset]);
 }
 }

 // ── Permission options ──
 // Shared server-permission list (backend ALL_SERVER_PERMISSIONS, served via
 // GET /api/permissions/server) so the subuser checklist and the role wizard
 // always show the same, current set.
 const { data: sharedPermissionOptions = [] } = useServerPermissionOptions();
 const permissionOptions = useMemo(() => {
 const all = new Set<string>(sharedPermissionOptions);
 permissionsData?.data?.forEach((entry) =>
 entry.permissions.forEach((perm) => all.add(perm)),
 );
 if (permissionsData?.presets) {
 Object.values(permissionsData.presets).forEach((list) =>
 list.forEach((perm) => all.add(perm)),
 );
 }
 return Array.from(all).sort();
 }, [sharedPermissionOptions, permissionsData]);

 // ── Mutations ──
 const pauseMutation = useMutation({
 mutationFn: (task: { id: string; enabled: boolean }) => {
 if (!server?.id) {
 reportSystemError({ level: 'error', component: 'ServerDetailsPage', message: 'Server not loaded', metadata: { context: 'pauseMutation' } });
 throw new Error('Server not loaded');
 }
 return tasksApi.update(server.id, task.id, { enabled: !task.enabled });
 },
 onMutate: async (task) => {
 if (!server?.id) return undefined;
 return optimisticQueryUpdate<unknown>(queryClient, qk.tasks(server.id), (cached) =>
 normalizeTasks(cached).map((existing) =>
 existing.id === task.id ? { ...existing, enabled: !task.enabled } : existing,
 ),
 );
 },
 onSuccess: () => notifySuccess(t('details.taskUpdated')),
 onSettled: () => {
 if (server?.id)
 queryClient.invalidateQueries({ queryKey: qk.tasks(server.id) });
 },
 onError: (error: unknown, _task, snapshot) => {
 restoreQuerySnapshot(queryClient, snapshot);
 notifyError(error);
 },
 });

 const deleteTaskMutation = useMutation({
 mutationFn: (taskId: string) => {
 if (!server?.id) {
 reportSystemError({ level: 'error', component: 'ServerDetailsPage', message: 'Server not loaded', metadata: { context: 'deleteTaskMutation' } });
 throw new Error('Server not loaded');
 }
 return tasksApi.remove(server.id, taskId);
 },
 onMutate: async (taskId) => {
 if (!server?.id) return undefined;
 return optimisticQueryUpdate<unknown>(queryClient, qk.tasks(server.id), (cached) =>
 normalizeTasks(cached).filter((existing) => existing.id !== taskId),
 );
 },
 onSuccess: () => notifySuccess(t('details.taskDeleted')),
 onSettled: () => {
 if (server?.id)
 queryClient.invalidateQueries({ queryKey: qk.tasks(server.id) });
 },
 onError: (error: unknown, _taskId, snapshot) => {
 restoreQuerySnapshot(queryClient, snapshot);
 notifyError(error);
 },
 });

 const { create: createDatabaseMutation, rotate: rotateDatabaseMutation, remove: deleteDatabaseMutation } =
 useServerDatabaseMutations(server?.id, {
 hostId: databaseHostId,
 name: databaseName,
 onCreated: () => setDatabaseName(''),
 onCredentials: setRevealedDatabaseCredentials,
 });

 const suspendMutation = useMutation({
 mutationFn: (reason?: string) => {
 if (!server?.id) {
 reportSystemError({ level: 'error', component: 'ServerDetailsPage', message: 'Server not loaded', metadata: { context: 'suspendMutation' } });
 throw new Error('Server not loaded');
 }
 return serversApi.suspend(server.id, reason);
 },
 onMutate: async (reason?: string) => {
 if (!server?.id) return undefined;
 return optimisticServerUpdate(
 queryClient,
 server.id,
 { status: 'suspended', suspendedAt: new Date().toISOString(), suspensionReason: reason ?? null },
 { lists: true },
 );
 },
 onSuccess: () => {
 notifySuccess(t('details.serverSuspended'));
 setSuspendReason('');
 },
 onSettled: () => {
 if (server?.id) queryClient.invalidateQueries({ queryKey: qk.server(server.id) });
 queryClient.invalidateQueries({ queryKey: qk.servers() });
 },
 onError: (error: unknown, _reason, snapshot) => {
 restoreQuerySnapshot(queryClient, snapshot);
 notifyError(error);
 },
 });

 const unsuspendMutation = useMutation({
 mutationFn: () => {
 if (!server?.id) {
 reportSystemError({ level: 'error', component: 'ServerDetailsPage', message: 'Server not loaded', metadata: { context: 'unsuspendMutation' } });
 throw new Error('Server not loaded');
 }
 return serversApi.unsuspend(server.id);
 },
 onMutate: async () => {
 if (!server?.id) return undefined;
 return optimisticServerUpdate(
 queryClient,
 server.id,
 { status: 'stopped', suspendedAt: null, suspendedByUserId: null, suspensionReason: null },
 { lists: true },
 );
 },
 onSuccess: () => notifySuccess(t('details.serverUnsuspended')),
 onSettled: () => {
 if (server?.id) queryClient.invalidateQueries({ queryKey: qk.server(server.id) });
 queryClient.invalidateQueries({ queryKey: qk.servers() });
 },
 onError: (error: unknown, _vars, snapshot) => {
 restoreQuerySnapshot(queryClient, snapshot);
 notifyError(error);
 },
 });

 const archiveMutation = useMutation({
 mutationFn: () => {
 if (!server?.id) {
 reportSystemError({ level: 'error', component: 'ServerDetailsPage', message: 'Server not loaded', metadata: { context: 'archiveMutation' } });
 throw new Error('Server not loaded');
 }
 return serversApi.archive(server.id);
 },
 onMutate: async () => {
 if (!server?.id) return undefined;
 return optimisticServerUpdate(queryClient, server.id, { status: 'archived' }, { lists: true });
 },
 onSuccess: () => notifySuccess(t('details.serverArchived')),
 onSettled: () => {
 if (server?.id) queryClient.invalidateQueries({ queryKey: qk.server(server.id) });
 queryClient.invalidateQueries({ queryKey: qk.servers() });
 },
 onError: (error: unknown, _vars, snapshot) => {
 restoreQuerySnapshot(queryClient, snapshot);
 notifyError(error);
 },
 });

 const restoreMutation = useMutation({
 mutationFn: () => {
 if (!server?.id) {
 reportSystemError({ level: 'error', component: 'ServerDetailsPage', message: 'Server not loaded', metadata: { context: 'restoreMutation' } });
 throw new Error('Server not loaded');
 }
 return serversApi.restore(server.id);
 },
 onMutate: async () => {
 if (!server?.id) return undefined;
 return optimisticServerUpdate(queryClient, server.id, { status: 'stopped' }, { lists: true });
 },
 onSuccess: () => notifySuccess(t('details.serverRestored')),
 onSettled: () => {
 if (server?.id) queryClient.invalidateQueries({ queryKey: qk.server(server.id) });
 queryClient.invalidateQueries({ queryKey: qk.servers() });
 },
 onError: (error: unknown, _vars, snapshot) => {
 restoreQuerySnapshot(queryClient, snapshot);
 notifyError(error);
 },
 });

 const addAllocationMutation = useMutation({
 mutationFn: async () => {
 if (!serverId) {
 reportSystemError({ level: 'error', component: 'ServerDetailsPage', message: 'Missing server id', metadata: { context: 'addAllocationMutation' } });
 throw new Error('Missing server id');
 }
 if (!selectedAllocationId) {
 reportSystemError({ level: 'error', component: 'ServerDetailsPage', message: 'No allocation selected', metadata: { context: 'addAllocationMutation' } });
 throw new Error('Select a node allocation');
 }
 const selected = availableNodeAllocations.find((a) => a.id === selectedAllocationId);
 const containerPort = Number(newContainerPort || selected?.port);
 if (!Number.isFinite(containerPort) || containerPort <= 0 || containerPort > 65535) {
 reportSystemError({ level: 'error', component: 'ServerDetailsPage', message: 'Invalid container port', metadata: { context: 'addAllocationMutation' } });
 throw new Error('Invalid container port');
 }
 return serversApi.addAllocation(serverId, {
 allocationId: selectedAllocationId,
 containerPort,
 });
 },
 onSuccess: () => {
 setNewContainerPort('');
 setSelectedAllocationId('');
 notifySuccess(t('details.allocationAdded'));
 },
 onSettled: () => {
 if (serverId) {
 queryClient.invalidateQueries({ queryKey: qk.serverAllocations(serverId) });
 queryClient.invalidateQueries({ queryKey: qk.server(serverId) });
 }
 if (nodeIdForAllocations) {
 queryClient.invalidateQueries({ queryKey: qk.adminNodeAllocations(nodeIdForAllocations) });
 }
 },
 onError: (error: unknown) =>
 notifyError(error),
 });

 const removeAllocationMutation = useMutation({
 mutationFn: async (containerPort: number) => {
 if (!serverId) {
 reportSystemError({ level: 'error', component: 'ServerDetailsPage', message: 'Missing server id', metadata: { context: 'removeAllocationMutation' } });
 throw new Error('Missing server id');
 }
 return serversApi.removeAllocation(serverId, containerPort);
 },
 onMutate: async (containerPort: number) => {
 if (!serverId) return undefined;
 return optimisticListUpdate<ServerAllocation>(
 queryClient,
 qk.serverAllocations(serverId),
 (list) => list.filter((allocation) => allocation.containerPort !== containerPort),
 );
 },
 onSuccess: () => notifySuccess(t('details.allocationRemoved')),
 onSettled: () => {
 if (serverId) {
 queryClient.invalidateQueries({ queryKey: qk.serverAllocations(serverId) });
 queryClient.invalidateQueries({ queryKey: qk.server(serverId) });
 }
 if (nodeIdForAllocations) {
 queryClient.invalidateQueries({ queryKey: qk.adminNodeAllocations(nodeIdForAllocations) });
 }
 },
 onError: (error: unknown, _containerPort, snapshot) => {
 restoreQuerySnapshot(queryClient, snapshot);
 notifyError(error);
 },
 });

 const setPrimaryMutation = useMutation({
 mutationFn: async (containerPort: number) => {
 if (!serverId) {
 reportSystemError({ level: 'error', component: 'ServerDetailsPage', message: 'Missing server id', metadata: { context: 'setPrimaryMutation' } });
 throw new Error('Missing server id');
 }
 return serversApi.setPrimaryAllocation(serverId, containerPort);
 },
 onMutate: async (containerPort: number) => {
 if (!serverId) return undefined;
 return optimisticListUpdate<ServerAllocation>(
 queryClient,
 qk.serverAllocations(serverId),
 (list) =>
 list.map((allocation) => ({
 ...allocation,
 isPrimary: allocation.containerPort === containerPort,
 })),
 );
 },
 onSuccess: () => notifySuccess(t('details.primaryAllocationUpdated')),
 onSettled: () => {
 if (serverId) {
 queryClient.invalidateQueries({ queryKey: qk.serverAllocations(serverId) });
 queryClient.invalidateQueries({ queryKey: qk.server(serverId) });
 }
 },
 onError: (error: unknown, _containerPort, snapshot) => {
 restoreQuerySnapshot(queryClient, snapshot);
 notifyError(error);
 },
 });

 const restartPolicyMutation = useMutation({
 mutationFn: async () => {
 if (!serverId) {
 reportSystemError({ level: 'error', component: 'ServerDetailsPage', message: 'Missing server id', metadata: { context: 'restartPolicyMutation' } });
 throw new Error('Missing server id');
 }
 const parsedMax =
 maxCrashCount.trim() === '' ? undefined : Number(maxCrashCount);
 const minCrashCount = restartPolicy === 'always' ? 1 : 0;
 if (
 parsedMax !== undefined &&
 (!Number.isFinite(parsedMax) ||
 parsedMax < minCrashCount ||
 parsedMax > 100)
 ) {
 reportSystemError({ level: 'error', component: 'ServerDetailsPage', message: `Max crash count must be between ${minCrashCount} and 100`, metadata: { context: 'restartPolicyMutation' } });
 throw new Error(
 `Max crash count must be between ${minCrashCount} and 100`,
 );
 }
 return serversApi.updateRestartPolicy(serverId, {
 restartPolicy,
 maxCrashCount: parsedMax,
 });
 },
 onMutate: async () => {
 if (!serverId) return undefined;
 const parsedMax = maxCrashCount.trim() === '' ? undefined : Number(maxCrashCount);
 const minCrashCount = restartPolicy === 'always' ? 1 : 0;
 if (
 parsedMax !== undefined &&
 (!Number.isFinite(parsedMax) || parsedMax < minCrashCount || parsedMax > 100)
 ) {
 return undefined;
 }
 return optimisticServerUpdate(queryClient, serverId, {
 restartPolicy,
 ...(parsedMax !== undefined ? { maxCrashCount: parsedMax } : {}),
 });
 },
 onSuccess: () => notifySuccess(t('details.restartPolicyUpdated')),
 onSettled: () => {
 if (serverId) queryClient.invalidateQueries({ queryKey: qk.server(serverId) });
 queryClient.invalidateQueries({ queryKey: qk.servers() });
 },
 onError: (error: unknown, _vars, snapshot) => {
 restoreQuerySnapshot(queryClient, snapshot);
 notifyError(error);
 },
 });

 const resetCrashCountMutation = useMutation({
 mutationFn: async () => {
 if (!serverId) {
 reportSystemError({ level: 'error', component: 'ServerDetailsPage', message: 'Missing server id', metadata: { context: 'resetCrashCountMutation' } });
 throw new Error('Missing server id');
 }
 return serversApi.resetCrashCount(serverId);
 },
 onMutate: async () => {
 if (!serverId) return undefined;
 return optimisticServerUpdate(queryClient, serverId, { crashCount: 0, lastCrashAt: null });
 },
 onSuccess: () => notifySuccess(t('details.crashCountReset')),
 onSettled: () => {
 if (serverId) queryClient.invalidateQueries({ queryKey: qk.server(serverId) });
 queryClient.invalidateQueries({ queryKey: qk.servers() });
 },
 onError: (error: unknown, _vars, snapshot) => {
 restoreQuerySnapshot(queryClient, snapshot);
 notifyError(error);
 },
 });

 const renameServerMutation = useMutation({
 mutationFn: () => {
 if (!serverId) {
 reportSystemError({ level: 'error', component: 'ServerDetailsPage', message: 'Missing server id', metadata: { context: 'renameServerMutation' } });
 throw new Error('Missing server id');
 }
 const nextName = serverName.trim();
 if (!nextName) {
 reportSystemError({ level: 'error', component: 'ServerDetailsPage', message: 'Server name is required', metadata: { context: 'renameServerMutation' } });
 throw new Error('Server name is required');
 }
 // The backend's serverNameSchema is the authority; without this check a name
 // with e.g. "#" or ":" was sent anyway and came back as an opaque
 // "Invalid request body". Migrated Pterodactyl servers can already hold such
 // names, so renaming one is reachable. Throwing the specific message keeps a
 // single toast (onError) instead of a generic one.
 if (!SERVER_NAME_PATTERN.test(nextName) || nextName.length > MAX_SERVER_NAME_LENGTH) {
 throw new Error(t('createServer.validation.invalidName'));
 }
 return serversApi.update(serverId, { name: nextName });
 },
 onMutate: async () => {
 if (!serverId) return undefined;
 const nextName = serverName.trim();
 if (!nextName || !SERVER_NAME_PATTERN.test(nextName) || nextName.length > MAX_SERVER_NAME_LENGTH) {
 return undefined;
 }
 return optimisticServerUpdate(queryClient, serverId, { name: nextName }, { lists: true });
 },
 onSuccess: () => notifySuccess(t('details.serverNameUpdated')),
 onSettled: () => {
 if (serverId) queryClient.invalidateQueries({ queryKey: qk.server(serverId) });
 queryClient.invalidateQueries({ queryKey: qk.servers() });
 },
 onError: (error: unknown, _vars, snapshot) => {
 restoreQuerySnapshot(queryClient, snapshot);
 notifyError(error);
 },
 });

 const startupCommandMutation = useMutation({
 mutationFn: () => {
 if (!serverId) {
 reportSystemError({ level: 'error', component: 'ServerDetailsPage', message: 'Missing server id', metadata: { context: 'startupCommandMutation' } });
 throw new Error('Missing server id');
 }
 const trimmed = startupCommand.trim();
 const templateDefault = server?.template?.startup ?? '';
 return serversApi.update(serverId, {
 startupCommand: trimmed === templateDefault ? null : trimmed || null,
 });
 },
 onMutate: async () => {
 if (!serverId) return undefined;
 const trimmed = startupCommand.trim();
 const templateDefault = server?.template?.startup ?? '';
 const nextStartupCommand = trimmed === templateDefault ? null : trimmed || null;
 return optimisticServerUpdate(queryClient, serverId, { startupCommand: nextStartupCommand });
 },
 onSuccess: () => notifySuccess(t('details.startupCommandUpdated')),
 onSettled: () => {
 if (serverId) queryClient.invalidateQueries({ queryKey: qk.server(serverId) });
 },
 onError: (error: unknown, _vars, snapshot) => {
 restoreQuerySnapshot(queryClient, snapshot);
 notifyError(error);
 },
 });

 const createInviteMutation = useMutation({
 mutationFn: () => {
 if (!serverId) {
 reportSystemError({ level: 'error', component: 'ServerDetailsPage', message: 'Missing server id', metadata: { context: 'createInviteMutation' } });
 throw new Error('Missing server id');
 }
 return serversApi.createInvite(serverId, {
 email: inviteEmail.trim(),
 permissions:
 invitePreset === 'custom'
 ? invitePermissions
 : (permissionsData?.presets[invitePreset] ?? []),
 });
 },
 onSuccess: (result) => {
 setInviteEmail('');
 if (result.mailSent) {
 notifySuccess(t('details.inviteSent'));
 } else {
 // SMTP not configured (or delivery failed) — surface the link so the
 // user can share it directly.
 setInviteLinkModal({ email: result.invite.email, url: result.inviteUrl, inviteId: result.invite.id });
 }
 },
 onSettled: () => {
 if (serverId)
 queryClient.invalidateQueries({
 queryKey: qk.serverInvites(serverId),
 });
 },
 onError: (error: unknown) =>
 notifyError(error),
 });

 const regenerateInviteMutation = useMutation({
 mutationFn: (inviteId: string) => {
 if (!serverId) {
 reportSystemError({ level: 'error', component: 'ServerDetailsPage', message: 'Missing server id', metadata: { context: 'regenerateInviteMutation' } });
 throw new Error('Missing server id');
 }
 return serversApi.regenerateInvite(serverId, inviteId);
 },
 onSuccess: (result) => {
 setInviteLinkModal({ email: result.invite.email, url: result.inviteUrl, inviteId: result.invite.id });
 if (result.mailSent) {
 notifySuccess(t('details.inviteRegeneratedResent'));
 } else {
 notifySuccess(t('details.inviteRegeneratedCopyBelow'));
 }
 },
 onSettled: () => {
 if (serverId)
 queryClient.invalidateQueries({
 queryKey: qk.serverInvites(serverId),
 });
 },
 onError: (error: unknown) =>
 notifyError(error),
 });

 const cancelInviteMutation = useMutation({
 mutationFn: (inviteId: string) => {
 if (!serverId) {
 reportSystemError({ level: 'error', component: 'ServerDetailsPage', message: 'Missing server id', metadata: { context: 'cancelInviteMutation' } });
 throw new Error('Missing server id');
 }
 return serversApi.cancelInvite(serverId, inviteId);
 },
 onMutate: async (inviteId: string) => {
 if (!serverId) return undefined;
 return optimisticListUpdate<ServerInvite>(
 queryClient,
 qk.serverInvites(serverId),
 (list) => list.filter((invite) => invite.id !== inviteId),
 );
 },
 onSuccess: () => notifySuccess(t('details.inviteCancelled')),
 onSettled: () => {
 if (serverId)
 queryClient.invalidateQueries({
 queryKey: qk.serverInvites(serverId),
 });
 },
 onError: (error: unknown, _inviteId, snapshot) => {
 restoreQuerySnapshot(queryClient, snapshot);
 notifyError(error);
 },
 });

 const saveAccessMutation = useMutation({
 mutationFn: (entry: { userId: string }) => {
 if (!serverId) {
 reportSystemError({ level: 'error', component: 'ServerDetailsPage', message: 'Missing server id', metadata: { context: 'saveAccessMutation' } });
 throw new Error('Missing server id');
 }
 const permissions = accessPermissions[entry.userId] ?? [];
 return serversApi.upsertAccess(serverId, {
 targetUserId: entry.userId,
 permissions,
 });
 },
 onMutate: async (entry: { userId: string }) => {
 if (!serverId) return undefined;
 const nextPermissions = accessPermissions[entry.userId] ?? [];
 return optimisticQueryUpdate<ServerPermissionsResponse>(
 queryClient,
 qk.serverPermissions(serverId),
 (cached) => {
 if (!cached || !Array.isArray(cached.data)) return cached;
 return {
 ...cached,
 data: cached.data.map((access) =>
 access.userId === entry.userId
 ? { ...access, permissions: [...nextPermissions] }
 : access,
 ),
 };
 },
 );
 },
 onSuccess: () => notifySuccess(t('details.permissionsUpdated')),
 onSettled: () => {
 if (serverId)
 queryClient.invalidateQueries({
 queryKey: qk.serverPermissions(serverId),
 });
 },
 onError: (error: unknown, _entry, snapshot) => {
 restoreQuerySnapshot(queryClient, snapshot);
 notifyError(error);
 },
 });

 const removeAccessMutation = useMutation({
 mutationFn: (targetUserId: string) => {
 if (!serverId) {
 reportSystemError({ level: 'error', component: 'ServerDetailsPage', message: 'Missing server id', metadata: { context: 'removeAccessMutation' } });
 throw new Error('Missing server id');
 }
 return serversApi.removeAccess(serverId, targetUserId);
 },
 onMutate: async (targetUserId: string) => {
 if (!serverId) return undefined;
 return optimisticQueryUpdate<ServerPermissionsResponse>(
 queryClient,
 qk.serverPermissions(serverId),
 (cached) => {
 if (!cached || !Array.isArray(cached.data)) return cached;
 return {
 ...cached,
 data: cached.data.filter((access) => access.userId !== targetUserId),
 };
 },
 );
 },
 onSuccess: () => notifySuccess(t('details.accessRemoved')),
 onSettled: () => {
 if (serverId)
 queryClient.invalidateQueries({
 queryKey: qk.serverPermissions(serverId),
 });
 },
 onError: (error: unknown, _targetUserId, snapshot) => {
 restoreQuerySnapshot(queryClient, snapshot);
 notifyError(error);
 },
 });

 const handleResetStartupCommand = () => {
 if (!serverId || !server) return;
 setStartupCommand(server.template?.startup ?? '');
 serversApi
 .update(serverId, { startupCommand: null })
 .then(() => {
 notifySuccess(t('details.resetToTemplateDefault'));
 queryClient.invalidateQueries({ queryKey: qk.server(serverId) });
 })
 .catch((error) => notifyError(error));
 };

 // ── Tab visibility filter (BEFORE early returns so hook count is always the same) ──
 const modManagerConfig = server?.template?.features?.modManager;
 const pluginManagerConfig = server?.template?.features?.pluginManager;
 // #420: SFTP is a node-level switch. The server payload carries
 // node.sftpEnabled where the backend includes it; otherwise the SFTP
 // connection-info endpoint (the same cache key the SFTP tab reads) is the
 // only source of `enabled`. It reuses a cached temporary token until it
 // expires rather than minting one per call.
 const sftpNodeEnabled = server?.node?.sftpEnabled;
 const { data: sftpInfo } = useQuery({
 queryKey: qk.sftpConnectionInfo(serverId ?? ''),
 queryFn: () => serversApi.getSftpConnectionInfo(serverId ?? ''),
 enabled: Boolean(serverId) && hasServerPerm('file.read') && sftpNodeEnabled === undefined,
 staleTime: 30_000,
 });
 const sftpEnabled = sftpNodeEnabled ?? sftpInfo?.enabled;
 const templateOverview = server?.template?.overview ?? null;
 const hasTemplateOverview = Boolean(templateOverview && templateOverview.trim());
 const visibleTabs = useMemo(() => {
 return TAB_KEYS.filter((key) => {
 // The template's operator guide only exists when it has content (#450).
 if (key === 'overview') return hasTemplateOverview;
 if (key === 'admin')
 return [
 'server.startup',
 'server.update',
 'server.resources',
 'server.network',
 'server.storage',
 'server.rebuild',
 'server.reinstall',
 'server.kill',
 'server.transfer',
 'server.migrate',
 'server.suspend',
 'server.archive',
 'server.delete',
 'backup.create',
 ].some(hasServerPerm);
 if (key === 'console') return hasServerPerm('console.read');
 if (key === 'files') return hasServerPerm('file.read');
 if (key === 'backups') return hasServerPerm('backup.read');
 if (key === 'databases')
 return canShowServerDatabasesTab({
 hasDatabaseRead: canReadDatabases,
 databaseAllocation,
 hostCount: databaseHosts.length,
 });
 // Task lists are readable with server.read; only schedule holders get the
 // create/run/pause/delete controls.
 if (key === 'tasks') return canReadTasks || canManageTasks;
 if (key === 'sftp')
 return canShowServerSftpTab({ hasFileRead: hasServerPerm('file.read'), sftpEnabled });
 if (key === 'metrics') return hasServerPerm('server.read');
 if (key === 'alerts') return hasServerPerm('alert.read');
 if (key === 'users') return hasServerPerm('server.read');
 if (key === 'settings')
 return (
 hasServerPerm('server.update') ||
 hasServerPerm('server.install') ||
 hasServerPerm('server.reinstall') ||
 hasServerPerm('server.clone')
 );
 if (key === 'configuration')
 return (
 hasServerPerm('server.read') ||
 hasServerPerm('server.startup') ||
 hasServerPerm('file.read') ||
 hasServerPerm('file.write')
 );
 if (key === 'modManager') return Boolean(modManagerConfig) && hasServerPerm('mods.manage');
 if (key === 'pluginManager') return Boolean(pluginManagerConfig) && hasServerPerm('plugins.manage');
 if (key === 'activity') return hasServerPerm('server.read');
 return true;
 }).map((key) => [key, tabLabels[key]] as const);
 }, [
 hasServerPerm,
 canReadDatabases,
 canReadTasks,
 canManageTasks,
 modManagerConfig,
 pluginManagerConfig,
 databaseAllocation,
 databaseHosts.length,
 hasTemplateOverview,
 tabLabels,
 sftpEnabled,
 ]);

 // Tabs that can actually be shown for this server. A remembered or linked
 // `overview` must not survive a template that has no guide (#450): the URL is
 // corrected once the server (and its template) has loaded.
 const availableTabKeys = useMemo(() => {
 if (!server) return null;
 return visibleTabs.map(([key]) => key);
 }, [server, visibleTabs]);

 // Returning to a server always landed on Console, so operators who work in
 // Files/Backups/Tasks re-clicked their tab on every visit. The last built-in
 // tab is remembered per server and restored only when the URL names no tab —
 // an explicit link always wins (audit D7).
 useEffect(() => {
 if (!serverId || isPluginTab || !availableTabKeys) return;
 if (tab && availableTabKeys.includes(tab as TabKey)) {
 writeLastServerTab(serverId, tab, TAB_KEYS);
 return;
 }
 if (tab && !availableTabKeys.includes(tab as TabKey)) {
 // The template lost its guide (or the tab is not available to this user).
 navigate(`/servers/${serverId}/console`, { replace: true });
 return;
 }
 const remembered = restoreServerTab(serverId, tab, availableTabKeys);
 if (remembered) navigate(`/servers/${serverId}/${remembered}`, { replace: true });
 }, [serverId, tab, isPluginTab, navigate, availableTabKeys]);

 // Plugin slot components declare their own `requiredPermissions`; evaluate
 // them the same way as plugin tabs on this page — global grant, or a
 // server-scoped one (owner, subuser row, scoped role).
 const pluginSlotHasPermission = useCallback(
   (required: string[]) => {
     if (hasAnyPermission(userPermissions, required)) return true;
     return required.some((p) => hasServerPerm(p));
   },
   [userPermissions, hasServerPerm],
 );

 const filteredServerPluginTabs = useMemo(() => {
 return serverPluginTabs.filter((t) => {
 // Template-scoped tabs (e.g. CS 1.6 Admin) only show for matching game servers.
 if (!matchesTemplateFilter(t.templateFilter, server)) return false;
 if (!t.requiredPermissions || t.requiredPermissions.length === 0) return true;
 // Server-scoped tabs: allow if global perms match OR any required perm is on the server
 if (hasAnyPermission(userPermissions, t.requiredPermissions)) return true;
 return t.requiredPermissions.some((p) => hasServerPerm(p));
 });
 }, [serverPluginTabs, userPermissions, hasServerPerm, server]);

  const navTabs = useMemo<ServerNavTab[]>(() => {
    const id = server?.id;
    const built: ServerNavTab[] = visibleTabs.map(([key, label]) => ({
      key,
      label,
      icon: tabIcons[key],
      active: !isPluginTab && activeTab === key,
      onSelect: () => {
        if (id) navigate(`/servers/${id}/${key}`);
      },
    }));
    for (const ptab of filteredServerPluginTabs) {
      const pluginTabKey = `plugin:${ptab.id}`;
      built.push({
        key: pluginTabKey,
        label: ptab.label,
        icon: Plug,
        active: tab === pluginTabKey,
        onSelect: () => {
          if (id) navigate(`/servers/${id}/${pluginTabKey}`);
        },
      });
    }
    return built;
  }, [
    visibleTabs,
    filteredServerPluginTabs,
    isPluginTab,
    activeTab,
    tab,
    server?.id,
    navigate,
  ]);

 useEffect(() => {
 if (!server?.id || isPluginTab || activeTab !== 'databases') return;
 // A zero allocation is not an RBAC gate: keep the tab so its own
 // "allocation disabled" empty state explains why it is unusable rather than
 // bouncing the user back to Console.
 if (!hasServerPerm('database.read')) {
 navigate(`/servers/${server.id}/console`, { replace: true });
 return;
 }
 if (!databaseHostsFetched) return;
 if (databaseAllocation > 0 && databaseHosts.length === 0) {
 navigate(`/servers/${server.id}/console`, { replace: true });
 }
 }, [
 server?.id,
 isPluginTab,
 activeTab,
 hasServerPerm,
 databaseAllocation,
 databaseHosts.length,
 databaseHostsFetched,
 navigate,
 ]);

  // Only blank the page when there is nothing to show. A failed background
  // refetch keeps `server` cached (P0.4 sets isError with data), and replacing
  // every tab with an error panel would discard perfectly good content.
  if (isError && !server) {
    return (
      <div className="flex items-center justify-center p-8">
        <TabErrorState
          message={t('errors.unableToLoadServerDetails')}
          onRetry={() => {
            void refetch();
          }}
        />
      </div>
    );
  }



 // ── Derived values (nullable while server is loading) ──
 const nodeIp =
 server?.connection?.host ??
 server?.primaryIp ??
 server?.node?.publicAddress ??
 server?.node?.hostname ??
 'n/a';
 const nodePort = server?.primaryPort ?? 'n/a';
 const diskLimitMb = server?.allocatedDiskMb ?? 0;
 const isServerRunning = server?.status === 'running';
 // The agent stops sending resource_stats when the container is gone, but the
 // last running sample stays cached (backend + hook state). An offline server
 // must read zero CPU/memory/network — never stale usage. Disk persists.
 const displayMetrics = !isServerRunning && liveMetrics
   ? {
       ...liveMetrics,
       cpuPercent: 0,
       memoryPercent: 0,
       memoryUsageMb: 0,
       networkRxBytes: 0,
       networkTxBytes: 0,
       diskIoMb: 0,
     }
   : liveMetrics;
 const liveDiskUsageMb = displayMetrics?.diskUsageMb;
 const liveDiskTotalMb = displayMetrics?.diskTotalMb;

  const templateLabel = server?.template?.name;

  // Console pins its own scroll region. Files fills the tab area as a column so
  // only the inner list scrolls; the wrapper keeps overflow-y-auto as a
  // fallback for viewports too short for the file list's minimum height.
  //
  // `data-page-scroll` marks this as the server page's own scroll region: the
  // tab area is width-capped inside the shell's column, so a wheel over the
  // blank space beside it has no scroller under the pointer and the shell
  // relays the event here (issue #399).
  const tabScrollClass =
    !isPluginTab && activeTab === 'console'
      ? 'flex min-h-0 flex-1 flex-col overflow-hidden'
      : !isPluginTab && activeTab === 'files'
        ? 'flex min-h-0 flex-1 flex-col overflow-y-auto'
        : 'min-h-0 flex-1 overflow-y-auto';
  const shortViewportTabClass = '[@media(max-height:600px)]:min-h-[20rem] [@media(max-height:600px)]:shrink-0';

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-hidden [@media(max-height:600px)]:overflow-y-auto">
      {/* Cached server stays on screen when a background refetch fails. */}
      {isError && (
        <TabErrorState
          message={t('errors.unableToLoadServerDetails')}
          onRetry={() => {
            void refetch();
          }}
        />
      )}
      <WorkspaceHeader
        className="shrink-0"
        icon={Terminal}
        variant={isSuspended ? 'danger' : server?.status === 'running' ? 'success' : 'default'}
        title={
          isLoading ? (
            <div className="h-5 w-40 animate-pulse rounded-md bg-muted" />
          ) : (
            server?.name ?? t('details.untitledServer')
          )
        }
        titleAddon={
          server ? (
            <ServerStatusBadge
              status={server.status}
              operationStage={server.operationStage}
              operationProgress={server.operationProgress}
            />
          ) : null
        }
        description={
          server
            ? [templateLabel, serverGameVersion].filter(Boolean).join(' · ') || '—'
            : undefined
        }
        extra={
          server ? (
            <button
              type="button"
              className="type-meta mt-0.5 inline-flex min-h-7 items-center gap-1 font-mono hover:text-foreground"
              onClick={() => {
                void navigator.clipboard.writeText(`${nodeIp}:${nodePort}`).then(
                  () => notifySuccess(t('details.copiedAddress')),
                  () => notifyError(t('details.copyFailed')),
                );
              }}
            >
              {nodeIp}:{nodePort}
              <Copy className="h-3 w-3" />
            </button>
          ) : null
        }
        stats={
          <ServerHeaderStats
            metrics={displayMetrics}
            allocatedMemoryMb={server?.allocatedMemoryMb}
            allocatedDiskMb={diskLimitMb}
            allocatedCpuCores={server?.allocatedCpuCores}
            backupAllocationMb={server?.backupAllocationMb}
            serverId={server?.id}
            serverStatus={server?.status}
            hasPermission={pluginSlotHasPermission}
            live={metricsStreamConnected}
            metricsStatus={metricsStreamStatus}
          />
        }
        actions={
          server ? (
            <ServerControls
              serverId={server.id}
              status={server.status}
              permissions={server.effectivePermissions}
            />
          ) : null
        }
        banners={
          <>
            {isSuspended && (
              <div className="mx-3 mb-2 flex min-h-7 h-auto flex-wrap items-center gap-2 rounded-sm border border-danger/30 bg-danger/10 px-2.5 py-1 text-mini text-danger">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span className="font-semibold">{t('common:status.suspended')}</span>
                {server?.suspensionReason && (
                  <span className="min-w-0 break-words text-danger/80">— {server.suspensionReason}</span>
                )}
              </div>
            )}
            {server?.status === 'cloning' && (
              <div className="mx-3 mb-2 flex min-h-7 h-auto flex-wrap items-center gap-2 rounded-sm border border-info/30 bg-info/10 px-2.5 py-1 text-mini text-info">
                <Copy className="h-3.5 w-3.5 shrink-0 animate-pulse" />
                <span className="font-semibold">{t('common:status.cloning')}</span>
                <span className="min-w-0 break-words text-info/80">{t('details.cloningNotice')}</span>
              </div>
            )}
          </>
        }
        toolbar={
          isLoading && navTabs.length === 0 ? (
            <div className="flex items-center gap-0.5 border-t border-border/40 px-1.5 py-1">
              {Array.from({ length: 6 }).map((_, index) => (
                <div key={index} className="h-7 w-16 shrink-0 animate-pulse rounded-md bg-surface-3/60" />
              ))}
            </div>
          ) : (
            <ServerTabBar tabs={navTabs} serverId={serverId} />
          )
        }
      />



      <ErrorBoundary
        resetKey={tab ?? activeTab}
        fallback={
          <div className="flex min-h-[12rem] flex-col items-center justify-center gap-3 rounded-sm border border-border/50 bg-background/25 px-4 py-10 text-center">
            <p className="text-sm font-medium text-foreground">{t('details.tabErrorTitle')}</p>
            <p className="type-meta max-w-md">
              {t('details.tabErrorDescription')}
            </p>
          </div>
        }
      >
        <div className={`${tabScrollClass} ${shortViewportTabClass}`} data-page-scroll>


          <Suspense fallback={<TabSkeleton />}>
            {!isPluginTab && activeTab === 'overview' && hasTemplateOverview && (
              <ServerOverviewTab
                overview={templateOverview}
                templateName={server?.template?.name}
              />
            )}

            {!isPluginTab && activeTab === 'console' && (
              <ServerConsoleTab
                liveMetrics={displayMetrics}
                liveDiskUsageMb={liveDiskUsageMb}
                liveDiskTotalMb={liveDiskTotalMb ?? diskLimitMb}
                allocatedMemoryMb={server?.allocatedMemoryMb}
                allocatedDiskMb={server?.allocatedDiskMb}
                isConnected={isConnected}
                streamStatus={streamStatus}
                canSend={!!canSend}
                entries={entries}
                send={send}
                clearConsole={clearConsole}
                isLoading={consoleLoading}
                isError={consoleError}
                refetch={refetchConsole}
              />
            )}


 {!isPluginTab && activeTab === 'files' && server && (
 <ServerTabCard className="flex min-h-fit shrink-0 grow flex-col">
 <FileManager
 serverId={server.id}
 isSuspended={isSuspended}
 canWrite={hasServerPerm('file.write')}
 />
 </ServerTabCard>
 )}

 {!isPluginTab && activeTab === 'sftp' && server && (
 <ServerSftpTab
 serverId={server.id}
 ownerId={server.ownerId ?? ''}
 currentUserId={user?.id}
 />
 )}

 {!isPluginTab && activeTab === 'backups' && server && (
 <ServerTabCard>
 <BackupSection
 serverId={server.id}
 serverStatus={server.status}
 isSuspended={isSuspended}
 />
 </ServerTabCard>
 )}

 {!isPluginTab && activeTab === 'tasks' && server && (
 <ServerTasksTab
 serverId={server.id}
 isSuspended={isSuspended}
 canManage={canManageTasks}
 tasks={tasks}
 tasksLoading={tasksLoading}
 onPause={(task) => pauseMutation.mutate(task)}
 pausePending={pauseMutation.isPending}
 onDelete={(taskId) => deleteTaskMutation.mutate(taskId)}
 deletePending={deleteTaskMutation.isPending}
 />
 )}

 {!isPluginTab && activeTab === 'databases' && server && (
 <ServerDatabasesTab
 serverId={server.id}
 isSuspended={isSuspended}
 databases={databases}
 databasesLoading={databasesLoading}
 databasesError={databasesError}
 databaseHosts={databaseHosts}
 databaseAllocation={databaseAllocation}
 canCreateDatabases={canCreateDatabases}
 canRotateDatabases={canRotateDatabases}
 canDeleteDatabases={canDeleteDatabases}
 databaseHostId={databaseHostId}
 onDatabaseHostIdChange={setDatabaseHostId}
 databaseName={databaseName}
 onDatabaseNameChange={setDatabaseName}
 createPending={createDatabaseMutation.isPending}
 onCreate={() => createDatabaseMutation.mutate()}
 rotatePending={rotateDatabaseMutation.isPending}
 onRotate={(id) => rotateDatabaseMutation.mutate(id)}
 deletePending={deleteDatabaseMutation.isPending}
 onDelete={(id) => deleteDatabaseMutation.mutate(id)}
 revealedCredentials={revealedDatabaseCredentials}
 onDismissRevealedCredentials={() => setRevealedDatabaseCredentials(null)}
 />
 )}

 {!isPluginTab && activeTab === 'metrics' && server && (
 <ServerMetricsTab
 serverId={server.id}
 serverCpuPercent={isServerRunning ? (server.cpuPercent ?? 0) : 0}
 serverMemoryPercent={isServerRunning ? (server.memoryPercent ?? 0) : 0}
 allocatedMemoryMb={server.allocatedMemoryMb ?? 0}
 allocatedDiskMb={diskLimitMb}
 allocatedCpuCores={server.allocatedCpuCores}
 liveMetrics={displayMetrics}
 isMetricsConnected={metricsStreamConnected}
 serverStatus={server.status}
 metricsHistory={metricsHistory}
 metricsTimeRange={metricsTimeRange}
 onMetricsTimeRangeChange={setMetricsTimeRange}
 />
 )}

 {!isPluginTab && activeTab === 'alerts' && server && (
 <div className="space-y-4">
 <AlertsPage serverId={server.id} />
 </div>
 )}

 {!isPluginTab && activeTab === 'activity' && server && (
 <ServerActivityLogTab serverId={server.id} />
 )}

 {!isPluginTab && activeTab === 'modManager' && (
 <ServerModManagerTab
 serverId={serverId}
 serverGameVersion={serverGameVersion}
 modManagerConfig={modManagerConfig}
 />
 )}

 {!isPluginTab && activeTab === 'pluginManager' && (
 <ServerPluginManagerTab
 serverId={serverId}
 serverGameVersion={serverGameVersion}
 pluginManagerConfig={pluginManagerConfig}
 />
 )}

 {!isPluginTab && activeTab === 'users' && server && (
 <ServerUsersTab
 ownerId={server.ownerId ?? ''}
 canManage={hasServerPerm('server.share')}
 grantablePermissions={server.effectivePermissions ?? []}
 presets={permissionsData?.presets}
 inviteEmail={inviteEmail}
 onInviteEmailChange={setInviteEmail}
 invitePreset={invitePreset}
 onInvitePresetChange={setInvitePreset}
 invitePermissions={invitePermissions}
 onInvitePermissionsChange={setInvitePermissions}
 permissionOptions={permissionOptions}
 createInvitePending={createInviteMutation.isPending}
 onCreateInvite={() => createInviteMutation.mutate()}
 permissionsData={permissionsData?.data}
 accessPermissions={accessPermissions}
 onAccessPermissionsChange={setAccessPermissions}
 saveAccessPending={saveAccessMutation.isPending}
 onSaveAccess={(entry) => saveAccessMutation.mutate(entry)}
 removeAccessPending={removeAccessMutation.isPending}
 onRemoveAccess={(userId) =>
 removeAccessMutation.mutate(userId)
 }
 invites={invites}
 cancelInvitePending={cancelInviteMutation.isPending}
 onCancelInvite={(inviteId) =>
 cancelInviteMutation.mutate(inviteId)
 }
 regenerateInvitePending={regenerateInviteMutation.isPending}
 onRegenerateInvite={(inviteId) =>
 regenerateInviteMutation.mutate(inviteId)
 }
 onCopyInviteLink={(invite) =>
 setInviteLinkModal({
 email: invite.email,
 url: `${window.location.origin}/invites/${invite.token}`,
 inviteId: invite.id,
 })
 }
 />
 )}

 {!isPluginTab && activeTab === 'configuration' && server && (
 <ServerConfigurationTab
 serverId={serverId}
 isSuspended={isSuspended}
 canEdit={hasServerPerm('server.startup')}
 canReadFiles={hasServerPerm('file.read')}
 canWriteFiles={hasServerPerm('file.write')}
 server={server}
 startupCommand={startupCommand}
 onStartupCommandChange={setStartupCommand}
 startupCommandPending={startupCommandMutation.isPending}
 onSaveStartupCommand={() => startupCommandMutation.mutate()}
 onResetStartupCommand={handleResetStartupCommand}
 />
 )}

 {!isPluginTab && activeTab === 'admin' && server && (
 <ServerAdminTab
 serverId={server.id}
 serverName={server.name}
 server={server}
 isSuspended={isSuspended}
 permissions={server.effectivePermissions ?? []}
 suspendReason={suspendReason}
 onSuspendReasonChange={setSuspendReason}
 suspendPending={suspendMutation.isPending}
 onSuspend={(reason) => suspendMutation.mutate(reason)}
 unsuspendPending={unsuspendMutation.isPending}
 onUnsuspend={() => unsuspendMutation.mutate()}
 archivePending={archiveMutation.isPending}
 onArchive={() => archiveMutation.mutate()}
 restorePending={restoreMutation.isPending}
 onRestore={() => restoreMutation.mutate()}
 allocations={allocations}
 allocationsError={allocationsError}
 availableNodeAllocations={availableNodeAllocations}
 availableNodeAllocationsError={availableNodeAllocationsError}
 selectedAllocationId={selectedAllocationId}
 onSelectedAllocationIdChange={setSelectedAllocationId}
 newContainerPort={newContainerPort}
 onNewContainerPortChange={setNewContainerPort}
 addAllocationPending={addAllocationMutation.isPending}
 onAddAllocation={() => addAllocationMutation.mutate()}
 removeAllocationPending={removeAllocationMutation.isPending}
 onRemoveAllocation={(port) =>
 removeAllocationMutation.mutate(port)
 }
 setPrimaryPending={setPrimaryMutation.isPending}
 onSetPrimary={(port) => setPrimaryMutation.mutate(port)}
 restartPolicy={restartPolicy}
 onRestartPolicyChange={setRestartPolicy}
 maxCrashCount={maxCrashCount}
 onMaxCrashCountChange={setMaxCrashCount}
 crashCount={server.crashCount ?? 0}
 maxCrashCountValue={server.maxCrashCount ?? 0}
 lastCrashAt={server.lastCrashAt}
 lastExitCode={server.lastExitCode}
 restartPolicyPending={restartPolicyMutation.isPending}
 onSaveRestartPolicy={() => restartPolicyMutation.mutate()}
 resetCrashCountPending={resetCrashCountMutation.isPending}
 onResetCrashCount={() => resetCrashCountMutation.mutate()}
 />
 )}

 {!isPluginTab && activeTab === 'settings' && server && (
 <ServerSettingsTab
 serverId={server.id}
 serverName={serverName}
 onServerNameChange={setServerName}
 renamePending={renameServerMutation.isPending}
 onRename={() => renameServerMutation.mutate()}
 isSuspended={isSuspended}
 serverStatus={server.status}
 server={server}
 permissions={server.effectivePermissions}
 />
 )}
 {isPluginTab && server && activePluginTabId && (() => {
 const ptab = filteredServerPluginTabs.find((t) => t.id === activePluginTabId);
 if (!ptab) {
 return (
 <div className="rounded-sm border border-border/50 bg-background/25 p-12 text-center">
 <h2 className="mb-2 text-xl font-semibold text-foreground">{t('details.pluginTabNotFoundTitle')}</h2>
 <p className="text-muted-foreground">
 {t('details.pluginTabNotFoundDescription')}
 </p>
 </div>
 );
 }
 const TabComponent = ptab.component;
 const pluginName = ptab.id.replace(/-(admin|server)$/, '');
 return (
 <PluginErrorBoundary pluginName={pluginName}>
 <TabComponent serverId={server.id} />
 </PluginErrorBoundary>
 );
 })()}
 </Suspense>
 </div>
 </ErrorBoundary>

 {inviteLinkModal && (
 <InviteLinkModal
 email={inviteLinkModal.email}
 url={inviteLinkModal.url}
 onClose={() => setInviteLinkModal(null)}
 onRegenerate={() => regenerateInviteMutation.mutate(inviteLinkModal.inviteId)}
 regeneratePending={regenerateInviteMutation.isPending}
 />
 )}
 </div>
 );
}

export default ServerDetailsPage;
