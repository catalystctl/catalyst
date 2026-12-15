import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogBody,
  DialogFooter,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { qk } from '@/lib/queryKeys';
import { FormSection } from '@/components/ui/form-section';
import { serversApi } from '../../services/api/servers';
import { useTemplate, useTemplates } from '../../hooks/useTemplates';
import { useNodes, useAccessibleNodes } from '../../hooks/useNodes';
import { notifyError, notifySuccess } from '../../utils/notify';
import { getLocalizedErrorMessage, getLocalizedFieldErrors } from '../../i18n/api-errors';
import { nodesApi } from '../../services/api/nodes';
import { useAuthStore } from '../../stores/authStore';
import { adminApi } from '../../services/api/admin';
import { useQuery } from '@tanstack/react-query';
import type { AdminUser } from '../../types/admin';
import Combobox from '@/components/ui/combobox';
import { cn } from '@/lib/utils';
import {
  MIN_MEMORY_MB,
  MAX_MEMORY_MB,
  MIN_CPU_CORES,
  MAX_CPU_CORES,
  MIN_DISK_MB,
  MAX_DISK_MB,
  MAX_DATABASE_ALLOCATION,
  MAX_BACKUP_ALLOCATION_MB,
  SERVER_NAME_PATTERN,
} from '../../lib/serverLimits';
import { BracketLabel } from '@/components/deck/primitives';
import CpuAffinityField from './CpuAffinityField';
import CreateAllocationInline from './CreateAllocationInline';
import { countCpus, normalizeCpuAffinity } from '../../lib/cpuAffinity';

/** Deck field chrome — 4px radius, 32px control height, mini type ramp. */
const fieldClass =
  'h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2.5 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40';
const monoFieldClass = `${fieldClass} font-mono tabular-nums`;
const textareaClass =
  'w-full resize-none rounded-sm border border-border/60 bg-background/40 px-2.5 py-2 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40';

class InstallStartError extends Error {
  constructor(readonly serverId: string, readonly reason: unknown) {
    super('Installation did not start');
  }
}

/**
 * The server creator.
 *
 * One screen, five decisions — identity, placement, resources, network,
 * startup — each in its own numbered section, with a live summary aside that
 * mirrors the exact payload about to be sent. The location is never guessed:
 * it always comes from the selected node, and a node without one blocks submit.
 */
function CreateServerModal({ openOnIntent = false, onIntentHandled }: { openOnIntent?: boolean; onIntentHandled?: () => void }) {
  const { t } = useTranslation('servers');
  const user = useAuthStore((s) => s.user);
  const { data: accessibleNodesData } = useAccessibleNodes();
  const accessibleNodes = accessibleNodesData?.nodes || [];
  const hasNodeWildcard = accessibleNodesData?.hasWildcard || false;

  const canCreateServer =
    user?.permissions?.includes('*') ||
    user?.permissions?.includes('admin.write') ||
    user?.permissions?.includes('server.create') ||
    hasNodeWildcard ||
    accessibleNodes.length > 0;

  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!openOnIntent) return;
    setOpen(true);
    onIntentHandled?.();
  }, [openOnIntent, onIntentHandled]);
  const [createdServerId, setCreatedServerId] = useState<string | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [ownerId, setOwnerId] = useState('');
  const [templateId, setTemplateId] = useState('');
  const [nodeId, setNodeId] = useState('');
  const [description, setDescription] = useState('');
  const [memory, setMemory] = useState('1024');
  const [cpu, setCpu] = useState('1');
  const [disk, setDisk] = useState('10240');
  const [backupAllocationMb, setBackupAllocationMb] = useState('');
  const [databaseAllocation, setDatabaseAllocation] = useState('');
  const [allocatedSwapMb, setAllocatedSwapMb] = useState('');
  const [cpuAffinity, setCpuAffinity] = useState('');
  const [port, setPort] = useState('25565');
  const [additionalBindings, setAdditionalBindings] = useState<
    Array<{ allocationId: string; containerPort: string }>
  >([]);
  const [environment, setEnvironment] = useState<Record<string, string>>({});
  const [imageVariant, setImageVariant] = useState('');
  const [networkMode, setNetworkMode] = useState('host');
  const [macvlanInterface, setMacvlanInterface] = useState('');
  const [primaryIp, setPrimaryIp] = useState('');
  const [allocationId, setAllocationId] = useState('');
  const [availableAllocations, setAvailableAllocations] = useState<
    Array<{ id: string; ip: string; port: number; alias?: string | null }>
  >([]);
  const [allocLoadError, setAllocLoadError] = useState<string | null>(null);
  const [allocRefreshKey, setAllocRefreshKey] = useState(0);
  const [nodeAllocations, setNodeAllocations] = useState<
    Array<{ id: string; ip: string; port: number; serverId?: string | null }>
  >([]);
  const [nodeIpPools, setNodeIpPools] = useState<
    Array<{ id: string; networkName: string; cidr: string; availableCount: number }>
  >([]);
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const { data: templates = [] } = useTemplates();
  const { data: nodes = [] } = useNodes();
  const canSelectOwner = Boolean(user?.permissions?.some((permission) =>
    permission === '*' || permission === 'admin.write' || permission === 'user.create'));
  const { data: ownerOptions = [], isLoading: ownersLoading, error: ownersError } = useQuery({
    queryKey: ['server-create-owners'],
    queryFn: async () => {
      const users: AdminUser[] = [];
      let page = 1;
      let hasMorePages = true;
      // Paged fetch: the body always sets hasMorePages before the next test, so a
      // while loop (rather than do/while) states that without an unused initial read.
      while (hasMorePages) {
        const result = await adminApi.listUsers({ page, limit: 100 });
        users.push(...result.users);
        hasMorePages = page < result.pagination.totalPages;
        page++;
      }
      return users;
    },
    enabled: open && canSelectOwner,
    staleTime: 60_000,
  });
  const [availableIps, setAvailableIps] = useState<string[]>([]);
  const [ipLoadError, setIpLoadError] = useState<string | null>(null);

  const isAdmin = user?.permissions?.includes('*') || user?.permissions?.includes('admin.write');
  const canManageAllocations = isAdmin || Boolean(user?.permissions?.includes('node.manage_allocation') &&
    (hasNodeWildcard || accessibleNodes.some((node) => node.id === nodeId)));
  const availableNodes: Array<{ id: string; name: string; locationId?: string }> =
    isAdmin || hasNodeWildcard ? nodes : accessibleNodes;

  const selectedTemplate = useMemo(
    () => templates.find((t) => t.id === templateId),
    [templates, templateId],
  );

  // …so the form reads the variables from the detail endpoint for the chosen template.
  const { data: selectedTemplateDetail } = useTemplate(templateId || undefined);

  // Auto-populate primary port from selected allocation in host mode
  const [prevAllocationId, setPrevAllocationId] = useState(allocationId);
  if (allocationId !== prevAllocationId) {
    setPrevAllocationId(allocationId);
    if (networkMode === 'host' && allocationId) {
      const allocation = availableAllocations.find((a) => a.id === allocationId);
      if (allocation) {
        setPort(String(allocation.port));
      }
    }
  }

  // Clear additional bindings when switching away from host mode
  const [prevNetworkMode, setPrevNetworkMode] = useState(networkMode);
  if (networkMode !== prevNetworkMode) {
    setPrevNetworkMode(networkMode);
    if (networkMode !== 'host') {
      setAdditionalBindings([]);
    }
  }

  // Set default port from template when template is selected
  const [prevSelectedTemplate, setPrevSelectedTemplate] = useState(selectedTemplate);
  const [prevTemplateId, setPrevTemplateId] = useState(templateId);
  // #418: react to the template *id* changing, not the object. A query refetch
  // or an SSE invalidation hands the form a fresh copy of the same template,
  // and the object-identity check read that as a new selection: the memory and
  // disk the operator had just typed reverted to the template defaults. The
  // object check only remains for a template chosen before its list loaded.
  if (templateId !== prevTemplateId || (!prevSelectedTemplate && selectedTemplate)) {
    setPrevSelectedTemplate(selectedTemplate);
    setPrevTemplateId(templateId);
    if (selectedTemplate?.supportedPorts && selectedTemplate.supportedPorts.length > 0) {
      if (networkMode !== 'host' || !allocationId) {
        setPort(String(selectedTemplate.supportedPorts[0]));
      }
    }
    // Template default disk wins; the old features.recommendedDiskMb hint is
    // kept as a fallback for templates imported before the column existed.
    const recommendedDisk =
      selectedTemplate?.allocatedDiskMb ??
      Number(selectedTemplate?.features?.recommendedDiskMb);
    if (Number.isFinite(recommendedDisk) && recommendedDisk > 0) {
      setDisk(String(recommendedDisk));
    }
    if (selectedTemplate?.allocatedMemoryMb) {
      setMemory(String(selectedTemplate.allocatedMemoryMb));
    }
  }

  const templateVariables = useMemo(() => {
    const variables = selectedTemplateDetail?.variables;
    if (!variables) return [];
    return variables.filter((v) => v.name !== 'SERVER_DIR');
  }, [selectedTemplateDetail]);

  // Prefill the environment once the chosen template's definitions arrive.
  // Keyed by template id so a later refetch cannot overwrite what the user has
  // typed, and so switching templates re-prefills.
  const prefilledTemplateRef = useRef<string | null>(null);
  useEffect(() => {
    const detail = selectedTemplateDetail;
    if (!detail || prefilledTemplateRef.current === detail.id) return;
    prefilledTemplateRef.current = detail.id;
    const defaultEnv: Record<string, string> = {};
    (detail.variables ?? [])
      .filter((v) => v.name !== 'SERVER_DIR')
      .forEach((v) => {
        defaultEnv[v.name] = v.default;
      });
    setEnvironment(defaultEnv);
  }, [selectedTemplateDetail]);

  const selectedNode = useMemo(
    () => availableNodes.find((node) => node.id === nodeId),
    [availableNodes, nodeId],
  );
  // The pin is written in the node's own CPU numbering, so the picker may only
  // offer what that agent reported. A node that has not reported a set (old
  // agent, offline) leaves it unknown and the form asks for a CPU list instead.
  const selectedNodeCpuSet = useMemo(() => {
    const match = [...nodes, ...accessibleNodes].find((node) => node.id === nodeId);
    return match?.hostCpuSet ?? null;
  }, [nodes, accessibleNodes, nodeId]);
  // Canonical form of the pin: the payload never carries a non-canonical list,
  // and an unparseable one blocks submit with a reason the form can show.
  const affinity = normalizeCpuAffinity(cpuAffinity);
  const affinityCpus = affinity.ok ? countCpus(affinity.mask) : 0;
  // The location always belongs to the selected node: no node selected means no
  // location, and a node without one blocks submit instead of guessing.
  const locationId = selectedNode?.locationId || '';

  // Load macvlan interfaces (IP pools) for the selected node
  const [prevMacvlanDeps, setPrevMacvlanDeps] = useState({ nodeId, networkMode });
  if (prevMacvlanDeps.nodeId !== nodeId || prevMacvlanDeps.networkMode !== networkMode) {
    setPrevMacvlanDeps({ nodeId, networkMode });
    setMacvlanInterface('');
    setNodeIpPools([]);
  }

  useEffect(() => {
    if (!nodeId || networkMode !== 'macvlan') return;
    let active = true;
    nodesApi
      .ipPools(nodeId)
      .then((pools) => {
        if (!active) return;
        setNodeIpPools(pools);
        if (pools.length === 1) setMacvlanInterface(pools[0].networkName);
      })
      .catch(() => {
        if (!active) return;
        setNodeIpPools([]);
      });
    return () => {
      active = false;
    };
  }, [nodeId, networkMode]);

  // Load available IPs when macvlan interface is selected
  const [prevIpDeps, setPrevIpDeps] = useState({ nodeId, networkMode, macvlanInterface });
  if (
    prevIpDeps.nodeId !== nodeId ||
    prevIpDeps.networkMode !== networkMode ||
    prevIpDeps.macvlanInterface !== macvlanInterface
  ) {
    setPrevIpDeps({ nodeId, networkMode, macvlanInterface });
    setPrimaryIp('');
    if (!nodeId || networkMode !== 'macvlan' || !macvlanInterface) {
      setAvailableIps([]);
      setIpLoadError(null);
    } else {
      setIpLoadError(null);
    }
  }

  useEffect(() => {
    if (!nodeId || networkMode !== 'macvlan' || !macvlanInterface) {
      return;
    }

    let active = true;
    nodesApi
      .availableIps(nodeId, macvlanInterface, 200)
      .then((ips) => {
        if (!active) return;
        setAvailableIps(ips);
      })
      .catch((error: unknown) => {
        if (!active) return;
        setAvailableIps([]);
        setIpLoadError(getLocalizedErrorMessage(error));
      });

    return () => {
      active = false;
    };
  }, [nodeId, networkMode, macvlanInterface]);

  // Load allocations for host (port mapping) mode
  const [prevAllocDeps, setPrevAllocDeps] = useState({ nodeId, networkMode, allocRefreshKey });
  if (
    prevAllocDeps.nodeId !== nodeId ||
    prevAllocDeps.networkMode !== networkMode ||
    prevAllocDeps.allocRefreshKey !== allocRefreshKey
  ) {
    setPrevAllocDeps({ nodeId, networkMode, allocRefreshKey });
    setAllocationId('');
    if (!nodeId || networkMode !== 'host') {
      setAvailableAllocations([]);
      setAllocLoadError(null);
    } else {
      setAllocLoadError(null);
    }
  }

  useEffect(() => {
    if (!nodeId || networkMode !== 'host') {
      return;
    }
    let active = true;
    nodesApi
      .allocations(nodeId)
      .then((allocations) => {
        if (!active) return;
        // Every allocation on the node (not only the free ones): the inline
        // allocation creator suggests the next free port from this pool.
        setNodeAllocations(
          allocations.map((allocation) => ({
            id: allocation.id,
            ip: allocation.ip,
            port: allocation.port,
            serverId: allocation.serverId ?? null,
          })),
        );
        setAvailableAllocations(
          allocations
            .filter((allocation) => !allocation.serverId)
            .map((allocation) => ({
              id: allocation.id,
              ip: allocation.ip,
              port: allocation.port,
              alias: allocation.alias,
            })),
        );
      })
      .catch((error: unknown) => {
        if (!active) return;
        setAvailableAllocations([]);
        setAllocLoadError(getLocalizedErrorMessage(error));
      });
    return () => {
      active = false;
    };
  }, [nodeId, networkMode, allocRefreshKey]);

  // Auto-select an allocation the operator just created inline: the list
  // refreshed under them, so picking it by hand would be the second click the
  // inline creator exists to remove.
  const [pendingAllocation, setPendingAllocation] = useState<{ ip: string; port: number } | null>(null);
  useEffect(() => {
    if (!pendingAllocation || availableAllocations.length === 0) return;
    const match = availableAllocations.find(
      (allocation) => allocation.port === pendingAllocation.port,
    );
    if (!match) return;
    setAllocationId(match.id);
    setPendingAllocation(null);
  }, [pendingAllocation, availableAllocations]);

  // Refresh the pool after an inline create; the effect above then selects the
  // new entry once the list arrives.
  const handleAllocationCreated = (created: { ip: string; port: number }) => {
    setPendingAllocation(created);
    setAllocRefreshKey((key) => key + 1);
  };

  // Auto-refresh allocations when user returns from another tab
  useEffect(() => {
    if (!nodeId || networkMode !== 'host') return;
    const onFocus = () => setAllocRefreshKey((k) => k + 1);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [nodeId, networkMode]);

  const mutation = useMutation({
    mutationFn: async () => {
      if (createdServerId) {
        try {
          await serversApi.install(createdServerId);
          return createdServerId;
        } catch (error) {
          throw new InstallStartError(createdServerId, error);
        }
      }
      const normalizedBindings = additionalBindings.reduce<Record<number, number>>(
        (acc, binding) => {
          const allocation = availableAllocations.find((a) => a.id === binding.allocationId);
          if (!allocation) return acc;
          const containerPort = Number(binding.containerPort);
          const hostPort = allocation.port;
          if (
            Number.isFinite(containerPort) &&
            Number.isFinite(hostPort) &&
            containerPort > 0 &&
            containerPort <= 65535 &&
            hostPort > 0 &&
            hostPort <= 65535
          ) {
            acc[containerPort] = hostPort;
          }
          return acc;
        },
        {},
      );

      const payload: Parameters<typeof serversApi.create>[0] = {
        name,
        description: description.trim() || undefined,
        ownerId: ownerId || undefined,
        templateId,
        nodeId,
        locationId,
        allocatedMemoryMb: Number(memory),
        allocatedCpuCores: Number(cpu),
        allocatedDiskMb: Number(disk),
        allocatedSwapMb: parsedSwap,
        backupAllocationMb:
          backupAllocationMb.trim() === '' ? undefined : Number(backupAllocationMb),
        databaseAllocation:
          databaseAllocation.trim() === '' ? undefined : Number(databaseAllocation),
        primaryPort: Number(port),
        portBindings: Object.keys(normalizedBindings).length ? normalizedBindings : undefined,
        networkMode: networkMode as
          | 'bridge'
          | 'macvlan'
          | 'host'
          | 'mc-lan-static'
          | 'mc-lan-dynamic',
        environment: Object.fromEntries(
          Object.entries({
            ...environment,
            ...(imageVariant ? { IMAGE_VARIANT: imageVariant } : {}),
          }).filter(([, v]) => v !== ''),
        ),
      };
      if (networkMode === 'macvlan') {
        payload.primaryIp = primaryIp.trim() || null;
      }
      if (networkMode === 'host' && allocationId) {
        payload.allocationId = allocationId;
      }
      // Omitted entirely when nothing is pinned: the API reads `null` and an
      // absent key the same way, and absent keeps the payload minimal.
      if (affinity.ok && affinity.mask) {
        payload.cpuAffinity = affinity.mask;
      }

      const server = await serversApi.create(payload);
      if (!server?.id) throw new Error('Server creation did not return an ID');
      setCreatedServerId(server.id);
      try {
        await serversApi.install(server.id);
      } catch (error) {
        throw new InstallStartError(server.id, error);
      }
      return server.id;
    },
    onSuccess: (serverId) => {
      notifySuccess(t('createServer.created'));
      setCreatedServerId(null);
      setInstallError(null);
      setOpen(false);
      setName('');
      setOwnerId('');
      setDescription('');
      setTemplateId('');
      setNodeId('');
      setEnvironment({});
      setImageVariant('');
      setNetworkMode('host');
      setMacvlanInterface('');
      setPrimaryIp('');
      setAdditionalBindings([]);
      setAllocatedSwapMb('');
      setCpuAffinity('');
      setBackupAllocationMb('');
      setDatabaseAllocation('');
      navigate(`/servers/${serverId}/console`);
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: qk.servers() });
      queryClient.invalidateQueries({ queryKey: qk.adminServers() });
      // The new server consumed a node allocation and memory/CPU headroom:
      // node allocation pages have no poll, so a stale pool count outlives the
      // request that changed it (audit C6).
      queryClient.invalidateQueries({ queryKey: qk.dashboardStats() });
      queryClient.invalidateQueries({ queryKey: qk.adminStats() });
      if (nodeId) {
        queryClient.invalidateQueries({ queryKey: qk.adminNodeAllocations(nodeId) });
      }
    },
    onError: (error: unknown) => {
      if (error instanceof InstallStartError) {
        setCreatedServerId(error.serverId);
        setInstallError(getLocalizedErrorMessage(error.reason));
        return;
      }
      console.error('Server creation error:', (error as { response?: { data?: unknown } } | null | undefined)?.response?.data || error);
      // Field-level details are translated through their validation rule codes;
      // otherwise the error's own code drives the message.
      const fieldErrors = getLocalizedFieldErrors(error);
      notifyError(fieldErrors[0]?.message ?? getLocalizedErrorMessage(error));
    },
  });

  const parsedMemory = Number(memory);
  const parsedCpu = Number(cpu);
  const parsedDisk = Number(disk);
  const parsedPort = Number(port);
  const parsedSwap = allocatedSwapMb.trim() === '' ? undefined : Number(allocatedSwapMb);
  // The API rejects a pin smaller than the allocation (CPU_AFFINITY_BELOW_ALLOCATION),
  // so the form blocks it and names the fix instead of letting the save fail.
  const affinityBelowCores =
    affinity.ok &&
    affinity.mask !== null &&
    Number.isFinite(parsedCpu) &&
    affinityCpus < parsedCpu;
  const affinityValid = affinity.ok && !affinityBelowCores;
  const detailsValid =
    Boolean(name.trim()) &&
    SERVER_NAME_PATTERN.test(name) &&
    Boolean(templateId) &&
    Boolean(nodeId);
  const resourcesValid =
    Number.isFinite(parsedMemory) &&
    parsedMemory >= MIN_MEMORY_MB &&
    Number.isFinite(parsedCpu) &&
    parsedCpu >= 1 &&
    Number.isFinite(parsedDisk) &&
    parsedDisk >= 1024 &&
    (parsedSwap === undefined || (Number.isFinite(parsedSwap) && parsedSwap >= 0)) &&
    (backupAllocationMb.trim() === '' || (Number.isFinite(Number(backupAllocationMb)) && Number(backupAllocationMb) >= 0)) &&
    (databaseAllocation.trim() === '' || (Number.isFinite(Number(databaseAllocation)) && Number(databaseAllocation) >= 0));
  const buildValid = Number.isFinite(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 &&
    (networkMode !== 'macvlan' || Boolean(macvlanInterface));
  const startupValid = !templateVariables.some((variable) => {
    if (!variable.required) return false;
    const value = environment[variable.name];
    return value === undefined || value === null || String(value).trim() === '';
  });
  // A node without a location can never be placed — block submit and say so.
  const locationMissing = Boolean(nodeId) && !locationId;
  const unmetSteps = [
    !name.trim() ? t('createServer.validation.required', { field: t('createServer.fields.name') }) :
      !SERVER_NAME_PATTERN.test(name) ? t('createServer.validation.invalidName') : null,
    !templateId ? t('createServer.validation.required', { field: t('createServer.fields.template') }) : null,
    !nodeId ? t('createServer.validation.required', { field: t('createServer.fields.node') }) : null,
    locationMissing ? t('createServer.validation.required', { field: 'locationId' }) : null,
    !Number.isFinite(parsedMemory) || parsedMemory < 256 ? t('createServer.validation.minimum', { field: t('fields.memoryMb'), min: 256 }) : null,
    !Number.isFinite(parsedCpu) || parsedCpu < 1 ? t('createServer.validation.minimum', { field: t('fields.cpuCores'), min: 1 }) : null,
    !Number.isFinite(parsedDisk) || parsedDisk < 1024 ? t('createServer.validation.minimum', { field: t('fields.diskMb'), min: 1024 }) : null,
    parsedSwap !== undefined && (!Number.isFinite(parsedSwap) || parsedSwap < 0) ? t('createServer.validation.minimum', { field: t('fields.swapMb'), min: 0 }) : null,
    backupAllocationMb.trim() !== '' && (!Number.isFinite(Number(backupAllocationMb)) || Number(backupAllocationMb) < 0) ? t('createServer.validation.minimum', { field: t('fields.backupMb'), min: 0 }) : null,
    databaseAllocation.trim() !== '' && (!Number.isFinite(Number(databaseAllocation)) || Number(databaseAllocation) < 0) ? t('createServer.validation.minimum', { field: t('fields.databaseAllocation'), min: 0 }) : null,
    !Number.isFinite(parsedPort) || parsedPort < 1 || parsedPort > 65535 ? t('createServer.validation.portRange') : null,
    networkMode === 'macvlan' && !macvlanInterface ? t('createServer.validation.required', { field: t('createServer.network.interface') }) : null,
    !affinity.ok ? t('cpuAffinity.invalid') : null,
    affinityBelowCores ? t('cpuAffinity.belowAllocation', { cores: parsedCpu }) : null,
    ...templateVariables.filter((variable) => variable.required && !String(environment[variable.name] ?? '').trim())
      .map((variable) => t('createServer.validation.required', { field: variable.name })),
  ].filter((reason): reason is string => Boolean(reason));
  const disableSubmit =
    mutation.isPending ||
    (!createdServerId && (
      !detailsValid ||
      !resourcesValid ||
      !buildValid ||
      !startupValid ||
      !affinityValid ||
      locationMissing));

  if (!canCreateServer) {
    return null;
  }

  const installFailed = Boolean(createdServerId && installError);
  const selectedAllocation = availableAllocations.find((a) => a.id === allocationId);
  const requiredVariables = templateVariables.filter((variable) => variable.required);
  const requiredVariablesDone = requiredVariables.filter((variable) => String(environment[variable.name] ?? '').trim() !== '').length;
  const networkModeLabel = networkMode === 'macvlan' ? t('networkModes.macvlan') : t('networkModes.host');

  return (
    <>
      <Button
        size="sm"
        className="h-8 rounded-sm px-3 text-mini shadow-none"
        onClick={() => setOpen(true)}
      >
        <Plus className="h-3.5 w-3.5" />
        {t('createServer.newServer')}
      </Button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size="full" className="sm:h-[min(90dvh,54rem)]">
          <DialogHeader>
            <DialogTitle>{t('createServer.title')}</DialogTitle>
            <DialogDescription>{t('createServer.description')}</DialogDescription>
          </DialogHeader>

          <DialogBody className="min-h-0 p-0">
            {installFailed ? (
              <div className="p-4">
                <div role="alert" className="space-y-3 rounded-sm border border-warning/40 bg-warning/5 p-3 text-mini">
                  <p>{t('createServer.installFailed', { error: installError })}</p>
                  <Button variant="outline" size="sm" onClick={() => { setOpen(false); navigate(`/servers/${createdServerId}/console`); }}>
                    {t('createServer.openCreatedServer')}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="grid min-h-0 grid-cols-1 lg:h-full lg:grid-cols-[minmax(0,1fr)_20rem]">
                {/* ── Editor ── */}
                <div className="min-w-0 space-y-3 overflow-y-auto p-4 lg:pr-5">
                  {/* 1 — Identity */}
                  <FormSection index={1} title={t('createServer.steps.details')}>
                    <div className="space-y-3">
                      <div className="grid gap-3 md:grid-cols-2">
                        <label className="block space-y-1.5">
                          <span className="type-overline">{t('createServer.fields.name')}</span>
                          <input className={fieldClass} value={name} onChange={(e) => setName(e.target.value)} placeholder="my-awesome-server"/>
                        </label>
                        <label className="block space-y-1.5">
                          <span className="type-overline">{t('createServer.fields.description')} <span className="text-micro font-normal text-muted-foreground">{t('createServer.fields.optional')}</span></span>
                          <textarea rows={3} className={textareaClass} value={description} onChange={(e) => setDescription(e.target.value)} placeholder={t('createServer.fields.descriptionPlaceholder')}/>
                        </label>
                      </div>
                      {canSelectOwner && (
                        <div className="space-y-1.5">
                          <span className="type-overline">{t('createServer.fields.owner')} <span className="text-micro font-normal text-muted-foreground">{t('createServer.fields.optional')}</span></span>
                          <Combobox
                            value={ownerId}
                            onChange={setOwnerId}
                            options={ownerOptions.map((u) => ({ value: u.id, label: `${u.username} (${u.email})`, keywords: [u.username, u.email, u.id] }))}
                            placeholder={t('createServer.fields.ownerPlaceholder')}
                            searchPlaceholder={t('createServer.fields.ownerSearchPlaceholder')}
                            className={fieldClass}
                          />
                          <p className="text-micro text-muted-foreground">{t('createServer.fields.ownerHint')}</p>
                          {ownersLoading && <p className="text-micro text-muted-foreground">{t('createServer.fields.ownerLoading')}</p>}
                          {ownersError && <p role="alert" className="text-micro text-destructive">{t('createServer.fields.ownerLoadError')}</p>}
                        </div>
                      )}
                      <div className="grid gap-3 md:grid-cols-2">
                        <label className="block space-y-1.5">
                          <span className="type-overline">{t('createServer.fields.template')}</span>
                          <Combobox value={templateId} onChange={(newTemplateId) => { setTemplateId(newTemplateId); setImageVariant(''); setEnvironment({}); }} options={templates.map((t) => ({ value: t.id, label: t.name, keywords: [t.name, t.description || ''].filter(Boolean) }))} placeholder={t('createServer.fields.templatePlaceholder')} searchPlaceholder={t('createServer.fields.templateSearchPlaceholder')} className={fieldClass}/>
                        </label>
                        {selectedTemplate?.images?.length ? (
                          <label className="block space-y-1.5">
                            <span className="type-overline">{t('createServer.fields.imageVariant')}</span>
                            <select className={fieldClass} value={imageVariant} onChange={(e) => setImageVariant(e.target.value)}>
                              <option value="">{t('createServer.fields.useDefaultImage')}</option>
                              {selectedTemplate.images.map((option) => (<option key={option.name} value={option.name}>{option.label ?? option.name}</option>))}
                            </select>
                          </label>
                        ) : null}
                      </div>
                    </div>
                  </FormSection>

                  {/* 2 — Placement */}
                  <FormSection index={2} title={t('createServer.fields.node')}>
                    <div className="space-y-3">
                      <label className="block space-y-1.5">
                        <span className="type-overline">{t('createServer.fields.node')}</span>
                        <Combobox value={nodeId} onChange={(newNodeId) => setNodeId(newNodeId)} options={availableNodes.map((n) => ({ value: n.id, label: n.name, keywords: [n.name] }))} placeholder={t('createServer.fields.nodePlaceholder')} searchPlaceholder={t('createServer.fields.nodeSearchPlaceholder')} className={fieldClass}/>
                      </label>
                    </div>
                  </FormSection>

                  {/* 3 — Resources */}
                  <FormSection index={3} title={t('createServer.resources.title')}>
                    <div className="grid gap-3 sm:grid-cols-3">
                      <label className="block space-y-1.5">
                        <span className="type-overline">{t('fields.memoryMb')}</span>
                        <input className={monoFieldClass} value={memory} onChange={(e) => setMemory(e.target.value)} type="number" min={MIN_MEMORY_MB} max={MAX_MEMORY_MB}/>
                      </label>
                      <label className="block space-y-1.5">
                        <span className="type-overline">{t('fields.cpuCores')}</span>
                        <input className={monoFieldClass} value={cpu} onChange={(e) => setCpu(e.target.value)} type="number" min={MIN_CPU_CORES} max={MAX_CPU_CORES} step={1}/>
                      </label>
                      <label className="block space-y-1.5">
                        <span className="type-overline">{t('fields.diskMb')}</span>
                        <input className={monoFieldClass} value={disk} onChange={(e) => setDisk(e.target.value)} type="number" min={MIN_DISK_MB} max={MAX_DISK_MB} step={1024}/>
                      </label>
                      <label className="block space-y-1.5">
                        <span className="type-overline">{t('fields.swapMb')}</span>
                        <input className={monoFieldClass} value={allocatedSwapMb} onChange={(e) => setAllocatedSwapMb(e.target.value)} type="number" min={0} step={128}/>
                        <p className="type-meta">{t('fields.leaveBlankDefaults')}</p>
                      </label>
                      <label className="block space-y-1.5">
                        <span className="type-overline">{t('fields.backupMb')}</span>
                        <input className={monoFieldClass} value={backupAllocationMb} onChange={(e) => setBackupAllocationMb(e.target.value)} type="number" min={0} max={MAX_BACKUP_ALLOCATION_MB} step={128}/>
                        <p className="type-meta">{t('fields.leaveBlankDefaults')}</p>
                      </label>
                      <label className="block space-y-1.5">
                        <span className="type-overline">{t('fields.databaseAllocation')}</span>
                        <input className={monoFieldClass} value={databaseAllocation} onChange={(e) => setDatabaseAllocation(e.target.value)} type="number" min={0} max={MAX_DATABASE_ALLOCATION} step={1}/>
                        <p className="type-meta">{t('fields.leaveBlankDefaults')}</p>
                      </label>
                    </div>
                    <div className="mt-3 border-t border-border/50 pt-3">
                      <CpuAffinityField
                        hostCpuSet={selectedNodeCpuSet}
                        value={cpuAffinity}
                        onChange={setCpuAffinity}
                        allocatedCpuCores={parsedCpu}
                      />
                    </div>
                  </FormSection>

                  {/* 4 — Network */}
                  <FormSection index={4} title={t('createServer.steps.network')}>
                    <div className="space-y-3">
                      <label className="block space-y-1.5">
                        <span className="type-overline">{t('fields.networkMode')}</span>
                        <select className={fieldClass} value={networkMode} onChange={(e) => setNetworkMode(e.target.value)}>
                          <option value="host">{t('networkModes.host')}</option>
                          <option value="macvlan">{t('networkModes.macvlan')}</option>
                        </select>
                      </label>
                      <div className="border-t border-border/50 pt-3">
                        <label className="block space-y-1.5">
                          <span className="type-overline">{t('createServer.network.primaryPort')}</span>
                          <input className={cn(monoFieldClass, 'disabled:opacity-50')} value={port} onChange={(e) => setPort(e.target.value)} type="number" min={1024} max={65535} readOnly={networkMode === 'host'} disabled={networkMode === 'host'}/>
                          <p className="type-meta">{networkMode === 'host' ? t('createServer.network.primaryPortFromAllocation') : t('createServer.network.primaryPortHint')}</p>
                        </label>
                      </div>

                      {networkMode === 'macvlan' ? (
                        <div className="space-y-3 border-t border-border/50 pt-3">
                          <BracketLabel>{t('createServer.network.macvlanTitle')}</BracketLabel>
                          <label className="block space-y-1.5">
                            <span className="type-overline">{t('createServer.network.interface')}</span>
                            <select className={fieldClass} value={macvlanInterface} onChange={(e) => setMacvlanInterface(e.target.value)}>
                              <option value="">{t('createServer.network.selectInterface')}</option>
                              {nodeIpPools.map((pool) => (<option key={pool.id} value={pool.networkName}>{t('createServer.network.interfaceOption', { network: pool.networkName, cidr: pool.cidr, count: pool.availableCount })}</option>))}
                            </select>
                          </label>
                          {nodeIpPools.length === 0 && nodeId ? (<p className="type-meta">{t('createServer.network.noInterfaces')}</p>) : null}
                          {macvlanInterface ? (
                            <label className="block space-y-1.5 border-t border-border/50 pt-3">
                              <span className="type-overline">{t('createServer.network.ipAllocation')}</span>
                              <select className={cn(fieldClass, 'font-mono')} value={primaryIp} onChange={(e) => setPrimaryIp(e.target.value)}>
                                <option value="">{t('fields.autoAssign')}</option>
                                {availableIps.map((ip) => (<option key={ip} value={ip}>{ip}</option>))}
                              </select>
                              {ipLoadError ? (<p className="text-micro text-warning">{ipLoadError}</p>) : null}
                              {!ipLoadError && availableIps.length === 0 ? (<p className="type-meta">{t('fields.noIps')}</p>) : null}
                            </label>
                          ) : null}
                        </div>
                      ) : null}

                      {networkMode === 'host' ? (
                        <div className="space-y-3">
                          <div className="space-y-3 border-t border-border/50 pt-3">
                            <div>
                              <BracketLabel>{t('createServer.network.primaryAllocation')}</BracketLabel>
                              <p className="type-meta mt-1">{t('createServer.network.primaryAllocationHint')}</p>
                            </div>
                            <label className="block space-y-1.5 border-t border-border/50 pt-3">
                              <span className="type-overline">{t('createServer.network.allocation')}</span>
                              <div className="flex flex-col gap-2 sm:flex-row">
                                <select className={cn(fieldClass, 'font-mono sm:flex-1')} value={allocationId} onChange={(event) => setAllocationId(event.target.value)}>
                                  <option value="">{t('fields.selectAllocation')}</option>
                                  {availableAllocations.map((allocation) => (<option key={allocation.id} value={allocation.id}>{allocation.ip}:{allocation.port}{allocation.alias ? ` (${allocation.alias})` : ''}</option>))}
                                </select>
                                {/* Inline create: the old link opened the node's
                                    allocation page in a NEW TAB, stranding the
                                    half-filled form (audit A1/D-dead-end). */}
                                {canManageAllocations && nodeId && (
                                  <CreateAllocationInline
                                    nodeId={nodeId}
                                    allocations={nodeAllocations}
                                    onCreated={handleAllocationCreated}
                                  />
                                )}
                              </div>
                            </label>
                            {allocLoadError ? (<p className="text-micro text-warning">{allocLoadError}</p>) : null}
                            {!allocLoadError && availableAllocations.length === 0 ? (
                              <p className="type-meta">
                                {t('fields.noAllocations')}
                                {canManageAllocations && nodeId ? <> <CreateAllocationInline
                                  nodeId={nodeId}
                                  allocations={nodeAllocations}
                                  variant="link"
                                  onCreated={handleAllocationCreated}
                                /></> : null}
                              </p>
                            ) : null}
                          </div>

                          <div className="space-y-3 border-t border-border/50 pt-3">
                            <div>
                              <BracketLabel>{t('createServer.network.additionalBindings')}</BracketLabel>
                              <p className="type-meta mt-1">{t('createServer.network.additionalBindingsHint')}</p>
                            </div>
                            <div className="space-y-2 border-t border-border/50 pt-3">
                              {additionalBindings.map((binding, index) => (
                                <div key={`${binding.allocationId}-${index}`} className="flex flex-col gap-2 sm:flex-row">
                                  <select className={cn(fieldClass, 'font-mono sm:flex-1')} value={binding.allocationId} onChange={(event) => { const next = [...additionalBindings]; const allocation = availableAllocations.find((a) => a.id === event.target.value); next[index] = { allocationId: event.target.value, containerPort: allocation ? String(allocation.port) : binding.containerPort }; setAdditionalBindings(next); }}>
                                    <option value="">{t('fields.selectAllocation')}</option>
                                    {availableAllocations.filter((a) => a.id !== allocationId && !additionalBindings.some((b, i) => i !== index && b.allocationId === a.id)).map((allocation) => (<option key={allocation.id} value={allocation.id}>{allocation.ip}:{allocation.port}{allocation.alias ? ` (${allocation.alias})` : ''}</option>))}
                                  </select>
                                  <div className="flex gap-2">
                                    <input className={cn(monoFieldClass, 'sm:w-24')} type="number" min={1} max={65535} value={binding.containerPort} onChange={(event) => { const next = [...additionalBindings]; next[index] = { ...next[index], containerPort: event.target.value }; setAdditionalBindings(next); }} placeholder={t('createServer.network.portPlaceholder')}/>
                                    <button type="button" className="h-8 shrink-0 rounded-sm border border-danger/30 px-2.5 text-mini font-medium text-danger transition-colors hover:border-danger/50 hover:bg-danger/10" onClick={() => { setAdditionalBindings(additionalBindings.filter((_, i) => i !== index)); }}>{t('common:actions.remove')}</button>
                                  </div>
                                </div>
                              ))}
                              <button type="button" className="h-8 rounded-sm border border-dashed border-border/60 px-3 text-mini font-medium text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground" onClick={() => setAdditionalBindings([...additionalBindings, { allocationId: '', containerPort: '' }])}>
                                {t('createServer.network.addBinding')}
                              </button>
                            </div>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  </FormSection>

                  {/* 5 — Startup */}
                  <FormSection index={5} title={t('createServer.steps.startup')}>
                    {templateVariables.length > 0 ? (
                      <div className="space-y-3">
                        <BracketLabel>{t('createServer.startup.environmentVariables')}</BracketLabel>
                        {templateVariables.map((variable) => (
                          <label key={variable.name} className="block space-y-1.5">
                            <span className="font-mono text-micro text-muted-foreground">{variable.name}{variable.required ? <span className="ml-1 text-danger">*</span> : null}</span>
                            {variable.description ? (<p className="type-meta">{variable.description}</p>) : null}
                            {variable.input === 'checkbox' ? (
                              <input type="checkbox" className="h-4 w-4 rounded-sm border-border/60 bg-background/40 text-primary focus:ring-1 focus:ring-primary/40 focus:ring-offset-0" checked={environment[variable.name] === 'true' || environment[variable.name] === '1'} onChange={(e) => { const numeric = variable.default === '1' || variable.default === '0'; const trueValue = variable.trueValue ?? (numeric ? '1' : 'true'); const falseValue = variable.falseValue ?? (numeric ? '0' : 'false'); setEnvironment((prev) => ({ ...prev, [variable.name]: e.target.checked ? trueValue : falseValue })); }}/>
                            ) : (
                              <input className={variable.input === 'number' ? monoFieldClass : fieldClass} type={variable.input === 'number' ? 'number' : 'text'} value={environment[variable.name] || ''} onChange={(e) => setEnvironment((prev) => ({ ...prev, [variable.name]: e.target.value }))} placeholder={variable.default}/>
                            )}
                          </label>
                        ))}
                      </div>
                    ) : (
                      <div className="rounded-sm border border-border/50 bg-surface-1/40 px-3 py-2.5 text-mini text-muted-foreground">{t('createServer.startup.noVariables')}</div>
                    )}
                  </FormSection>
                </div>

                {/* ── Live summary — mirrors the payload about to be sent ── */}
                <aside className="min-w-0 space-y-3 overflow-y-auto border-t border-border/70 bg-surface-1/40 p-4 lg:border-l lg:border-t-0">
                  <div className="overflow-hidden rounded-sm border border-border bg-card">
                    <div className="border-b border-border/70 px-3 py-2.5">
                      <p className="truncate text-data font-semibold text-foreground">
                        {name.trim() || t('details.untitledServer')}
                      </p>
                      <p className="mt-1 line-clamp-2 text-micro text-muted-foreground">
                        {description.trim() || t('createServer.fields.descriptionPlaceholder')}
                      </p>
                    </div>

                    <div className="space-y-1 border-b border-border/70 px-3 py-2.5">
                      <SummaryRow label={t('createServer.fields.template')} value={selectedTemplate?.name ?? '—'} />
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="shrink-0 text-micro text-muted-foreground">{t('createServer.fields.node')}</span>
                        <span className="min-w-0 truncate text-right text-mini text-foreground">
                          {selectedNode ? selectedNode.name : '—'}
                        </span>
                      </div>
                    </div>

                    <div className="border-b border-border/70 px-3 py-2.5">
                      <p className="type-overline text-muted-foreground">{t('createServer.resources.title')}</p>
                      <div className="mt-1.5 space-y-1">
                        <SummaryRow label={t('fields.memoryMb')} value={memory} mono />
                        <SummaryRow label={t('fields.cpuCores')} value={cpu} mono />
                        <SummaryRow label={t('fields.diskMb')} value={disk} mono />
                        <SummaryRow label={t('fields.swapMb')} value={allocatedSwapMb.trim() === '' ? '—' : allocatedSwapMb} mono />
                        <SummaryRow label={t('fields.backupMb')} value={backupAllocationMb.trim() === '' ? '—' : backupAllocationMb} mono />
                        <SummaryRow label={t('fields.databaseAllocation')} value={databaseAllocation.trim() === '' ? '—' : databaseAllocation} mono />
                        <SummaryRow
                          label={t('cpuAffinity.title')}
                          value={affinity.ok ? affinity.mask ?? t('cpuAffinity.allCpus') : '—'}
                          mono
                        />
                      </div>
                    </div>

                    <div className="border-b border-border/70 px-3 py-2.5">
                      <p className="type-overline text-muted-foreground">{t('createServer.steps.network')}</p>
                      <div className="mt-1.5 space-y-1">
                        <SummaryRow label={t('fields.networkMode')} value={networkModeLabel} />
                        <SummaryRow label={t('createServer.network.primaryPort')} value={port} mono />
                        {networkMode === 'host' ? (
                          <SummaryRow label={t('createServer.network.allocation')} value={selectedAllocation ? `${selectedAllocation.ip}:${selectedAllocation.port}` : t('fields.selectAllocation')} mono />
                        ) : null}
                        {networkMode === 'macvlan' && macvlanInterface ? (
                          <SummaryRow label={t('createServer.network.interface')} value={macvlanInterface} mono />
                        ) : null}
                        {networkMode === 'macvlan' && macvlanInterface ? (
                          <SummaryRow label={t('createServer.network.ipAllocation')} value={primaryIp.trim() || t('fields.autoAssign')} mono />
                        ) : null}
                      </div>
                    </div>

                    <div className="px-3 py-2.5">
                      <p className="type-overline text-muted-foreground">{t('createServer.startup.environmentVariables')}</p>
                      <p className="mt-1 font-mono text-mini tabular-nums text-foreground">
                        {requiredVariables.length > 0 ? `${requiredVariablesDone}/${requiredVariables.length}` : '—'}
                      </p>
                    </div>
                  </div>
                </aside>
              </div>
            )}
          </DialogBody>

          {!installFailed && unmetSteps.length > 0 && (
            <div role="status" className="shrink-0 border-t border-warning/30 bg-warning/5 px-5 py-2.5 text-micro text-warning">
              <p className="font-medium">{t('createServer.validation.unmetSteps')}</p>
              <ul className="mt-1 list-inside list-disc">{unmetSteps.map((reason, index) => <li key={`${index}-${reason}`}>{reason}</li>)}</ul>
            </div>
          )}

          <DialogFooter className="sm:justify-between">
            <Button variant="outline" size="sm" className="h-8 px-3 text-mini" onClick={() => setOpen(false)}>
              {t('common:actions.cancel')}
            </Button>
            {installFailed ? (
              <Button size="sm" onClick={() => mutation.mutate()} disabled={mutation.isPending}>
                {mutation.isPending ? t('createServer.creating') : t('createServer.retryInstall')}
              </Button>
            ) : (
              <Button size="sm" className="h-8 px-3 text-mini disabled:bg-surface-3 disabled:text-muted-foreground" onClick={() => mutation.mutate()} disabled={disableSubmit}>
                {mutation.isPending ? t('createServer.creating') : t('createServer.submit')}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** One aside line: muted label on the left, live value on the right. */
function SummaryRow({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <span className="shrink-0 text-micro text-muted-foreground">{label}</span>
      <span className={cn('min-w-0 truncate text-right text-mini text-foreground', mono && 'font-mono tabular-nums')}>{value}</span>
    </div>
  );
}

export default CreateServerModal;
