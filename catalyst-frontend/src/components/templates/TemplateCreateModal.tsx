import { useMemo, useRef, useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import type { ChangeEvent } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { qk } from '@/lib/queryKeys';
import { queryClient } from '@/lib/queryClient';
import {
 Upload,
 Link as LinkIcon,
 Loader2,
 Download,
 CheckCircle,
 Plus,
} from 'lucide-react';
import Combobox from '../../components/ui/combobox';
import type {
 TemplateImageOption,
 TemplateRuntimePolicy,
 TemplateVariable,
} from '../../types/template';
import { templatesApi, type BatchImportResult } from '../../services/api/templates';
import { nestsApi } from '../../services/api/nests';
import { notifyError, notifySuccess } from '../../utils/notify';
import { normalizeTemplateImport, parseEggContent } from '../../utils/pterodactylImport';
import { effectiveRuntimePolicy } from '../../utils/runtimePolicy';
import TemplateProviderEditor, { extractProviderIds } from './TemplateProviderEditor';
import {
 Dialog,
 DialogContent,
 DialogHeader,
 DialogBody,
 DialogFooter,
 DialogTitle,
 DialogDescription,
} from '@/components/ui/dialog';
import { FormSection } from '@/components/ui/form-section';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { reportSystemError } from '../../services/api/systemErrors';
import { describeError } from '../../utils/errors';
import { BracketLabel } from '../../components/deck/primitives';

type VariableDraft = {
 id: string;
 name: string;
 description: string;
 defaultValue: string;
 required: boolean;
 input: TemplateVariable['input'];
 rules: string;
};

type ImageOptionDraft = TemplateImageOption & { id: string };

const createDraftId = () =>
 crypto.randomUUID?.() ?? `draft-${Date.now()}-${Math.random().toString(36).slice(2)}`;

const createVariableDraft = (): VariableDraft => ({
 id: createDraftId(),
 name: '',
 description: '',
 defaultValue: '',
 required: false,
 input: 'text',
 rules: '',
});

const createImageOptionDraft = (option?: Partial<TemplateImageOption>): ImageOptionDraft => ({
 id: createDraftId(),
 name: option?.name ?? '',
 label: option?.label ?? '',
 image: option?.image ?? '',
});

/**
 * Ports declared by an egg's Catalyst `ports` extension.
 *
 * `normalizeTemplateImport` collapses that list to the primary port; a
 * multi-port egg (game + query, RCON) should arrive with its full set seeded in
 * the Ports field instead of only the first entry.
 */
function eggDeclaredPorts(raw: unknown): number[] {
 const ports = (raw as { ports?: unknown } | null | undefined)?.ports;
 if (!Array.isArray(ports)) return [];
 const parsed = ports
 .map((entry) =>
 entry && typeof entry === 'object'
 ? Number(
 (entry as Record<string, unknown>).port ??
 (entry as Record<string, unknown>).default,
 )
 : Number(entry),
 )
 .filter((port) => Number.isInteger(port) && port > 0 && port <= 65535);
 return Array.from(new Set(parsed));
}

function TemplateCreateModal() {
 const { t } = useTranslation('templates');
 const [open, setOpen] = useState(false);
 const importFileRef = useRef<HTMLInputElement | null>(null);
 const [name, setName] = useState('');
 const [description, setDescription] = useState('');
 // Operator guide (#450): Markdown shown as the Overview tab on the server.
 const [overview, setOverview] = useState('');
 const [author, setAuthor] = useState('');
 const [version, setVersion] = useState('');
 const [image, setImage] = useState('');
 const [installImage, setInstallImage] = useState('');
 const [imageOptions, setImageOptions] = useState<ImageOptionDraft[]>([]);
 const [defaultImage, setDefaultImage] = useState('');
 const [startup, setStartup] = useState('');
 const [stopCommand, setStopCommand] = useState('');
 const [sendSignalTo, setSendSignalTo] = useState<'SIGTERM' | 'SIGINT' | 'SIGKILL'>('SIGTERM');
 const [installScript, setInstallScript] = useState('');
 const [configFile, setConfigFile] = useState('');
 const [configFiles, setConfigFiles] = useState<string[]>([]);
 const [supportedPorts, setSupportedPorts] = useState('25565');
 const [allocatedMemoryMb, setAllocatedMemoryMb] = useState('1024');
 const [allocatedCpuCores, setAllocatedCpuCores] = useState('2');
 const [allocatedDiskMb, setAllocatedDiskMb] = useState('10240');
 const [iconUrl, setIconUrl] = useState('');
 const [restartOnExit, setRestartOnExit] = useState(false);
 const [maxInstances, setMaxInstances] = useState('');
 const [backupPaths, setBackupPaths] = useState('');
 const [fileEditorEnabled, setFileEditorEnabled] = useState(true);
 const [fileEditorRestrictedPaths, setFileEditorRestrictedPaths] = useState('');
 const [templateFeatures, setTemplateFeatures] = useState<Record<string, any>>({});
 const [variables, setVariables] = useState<VariableDraft[]>([createVariableDraft()]);
 const [importError, setImportError] = useState('');
 const [modManagerEnabled, setModManagerEnabled] = useState(false);
 const [modProviders, setModProviders] = useState<string[]>([]);
 const [pluginManagerEnabled, setPluginManagerEnabled] = useState(false);
 const [pluginProviders, setPluginProviders] = useState<string[]>([]);
 const [nestId, setNestId] = useState('');
 const [importModalOpen, setImportModalOpen] = useState(false);
 const [importUrl, setImportUrl] = useState('');
 const [importUrlLoading, setImportUrlLoading] = useState(false);
 const [importUrlError, setImportUrlError] = useState('');
 const [batchImportLoading, setBatchImportLoading] = useState(false);
 const [batchImportResult, setBatchImportResult] = useState<BatchImportResult | null>(null);
 // Set by applyTemplateImport: unlocks the one-click "Import & create" path.
 const [importedFromEgg, setImportedFromEgg] = useState(false);
 // D13: create a nest inline instead of stacking the nests manager on top.
 const [newNestName, setNewNestName] = useState('');

 // Re-open this modal when a nests manager sends the user back after creating a nest
 // If a nest was just created, auto-select it (preserves imported data)
 useEffect(() => {
 const handler = (e: Event) => {
 const detail = (e as CustomEvent).detail;
 const createdId = detail?.createdId as string | undefined;
 setOpen(true);
 if (createdId) {
 setNestId(createdId);
 }
 };
 window.addEventListener('catalyst:return-to-template-create', handler);
 return () => window.removeEventListener('catalyst:return-to-template-create', handler);
 }, []);

 const { data: nests = [] } = useQuery({
 queryKey: qk.nests(),
 queryFn: nestsApi.list,
 staleTime: 5 * 60 * 1000,
 });

 /**
  * D13: create the nest from inside this dialog and select it. Opening the
  * nests manager on top of an unsaved template form lost the user's place and
  * stacked two modals; the inline field keeps both.
  */
 const createNestMutation = useMutation({
 mutationFn: (nestName: string) => nestsApi.create({ name: nestName }),
 onSuccess: (created) => {
 notifySuccess(t('nests.created'));
 setNewNestName('');
 if (created?.id) setNestId(created.id);
 },
 onError: (error: unknown) => {
 notifyError(error, 'templates:nests.createError');
 },
 onSettled: () => {
 queryClient.invalidateQueries({ queryKey: qk.nests() });
 queryClient.invalidateQueries({ queryKey: qk.templates() });
 },
 });

 const parsedPorts = useMemo(
 () =>
 supportedPorts
 .split(',')
 .map((entry) => Number(entry.trim()))
 .filter((value) => Number.isFinite(value) && value > 0),
 [supportedPorts],
 );

 const buildVariables = () =>
 variables
 .filter((variable) => variable.name.trim())
 .map((variable) => ({
 name: variable.name.trim(),
 description: variable.description.trim() || undefined,
 default: variable.defaultValue,
 required: variable.required,
 input: variable.input,
 rules: variable.rules
 .split(';')
 .map((rule) => rule.trim())
 .filter(Boolean),
 }));

 const buildTemplatePayload = (raw: unknown) => {
 const payload = normalizeTemplateImport(raw);
 const toNumber = (value: unknown, fallback: number) => {
 const parsed = Number(value);
 return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
 };
 const ports = Array.isArray(payload.supportedPorts)
 ? (payload.supportedPorts as unknown[])
 .map((port) => Number(port))
 .filter((value) => Number.isFinite(value) && value > 0)
 : [];
 const variablesPayload = Array.isArray(payload.variables)
 ? (payload.variables as Record<string, unknown>[])
 .map((variable) => ({
 name: String(variable?.name ?? '').trim(),
 description: variable?.description ? String(variable.description) : undefined,
 default: String(variable?.default ?? ''),
 required: Boolean(variable?.required),
 input: (variable?.input as TemplateVariable['input']) ?? 'text',
 rules: Array.isArray(variable?.rules) ? (variable.rules as string[]) : undefined,
 }))
 .filter((variable: TemplateVariable) => variable.name)
 : [];
 const imagesPayload = Array.isArray(payload.images)
 ? (payload.images as Record<string, unknown>[])
 .map((option) => ({
 name: String(option?.name ?? '').trim(),
 label: option?.label ? String(option.label) : undefined,
 image: String(option?.image ?? '').trim(),
 }))
 .filter((option: TemplateImageOption) => option.name && option.image)
 : [];

 return {
 name: String(payload.name ?? ''),
 description: payload.description ? String(payload.description) : undefined,
 author: String(payload.author ?? ''),
 version: String(payload.version ?? ''),
 image: String(payload.image ?? ''),
 images: imagesPayload,
 defaultImage: payload.defaultImage ? String(payload.defaultImage) : undefined,
 installImage: payload.installImage ? String(payload.installImage) : undefined,
 startup: String(payload.startup ?? ''),
 stopCommand: String(payload.stopCommand ?? ''),
 sendSignalTo:
 payload.sendSignalTo === 'SIGKILL'
 ? 'SIGKILL'
 : payload.sendSignalTo === 'SIGINT'
 ? 'SIGINT'
 : 'SIGTERM',
 variables: variablesPayload,
 installScript: payload.installScript ? String(payload.installScript) : undefined,
 supportedPorts: ports.length ? ports : [25565],
 allocatedMemoryMb: toNumber(payload.allocatedMemoryMb, 1024),
 allocatedCpuCores: toNumber(payload.allocatedCpuCores, 2),
 allocatedDiskMb: toNumber(
  payload.allocatedDiskMb ?? (payload.features as Record<string, unknown> | undefined)?.recommendedDiskMb,
  10240,
 ),
 features: (() => {
 const features = (payload.features ?? {}) as Record<string, unknown>;
 return {
 ...templateFeatures,
 ...(payload.features ?? {}),
 ...(features.iconUrl ? { iconUrl: String(features.iconUrl) } : {}),
 ...(features.configFile ? { configFile: String(features.configFile) } : {}),
 ...(Array.isArray(features.configFiles) ? { configFiles: features.configFiles } : {}),
 ...(features.restartOnExit ? { restartOnExit: Boolean(features.restartOnExit) } : {}),
 ...(features.maxInstances ? { maxInstances: Number(features.maxInstances) } : {}),
 ...(Array.isArray(features.backupPaths) ? { backupPaths: features.backupPaths } : {}),
 ...(features.fileEditor
 ? (() => {
 const fe = features.fileEditor as Record<string, unknown>;
 return {
 fileEditor: {
 enabled: Boolean(fe.enabled),
 ...(Array.isArray(fe.restrictedPaths)
 ? { restrictedPaths: fe.restrictedPaths }
 : {}),
 },
 };
 })()
 : {}),
 };
 })(),
 };
 };

 const mutation = useMutation({
 mutationFn: () =>
 templatesApi.create({
 name,
 description: description || undefined,
 overview: overview.trim() || null,
 author,
 version,
 image,
 images: imageOptions
 .filter((option) => option.name && option.image)
 .map(({ name, label, image }) => ({ name, label, image })),
 defaultImage: defaultImage || undefined,
 installImage: installImage || undefined,
 startup,
 stopCommand,
 sendSignalTo,
 variables: buildVariables(),
 installScript: installScript || undefined,
 supportedPorts: parsedPorts,
 allocatedMemoryMb: Number(allocatedMemoryMb),
 allocatedCpuCores: Number(allocatedCpuCores),
 allocatedDiskMb: Number(allocatedDiskMb),
 features: {
 ...templateFeatures,
 ...(iconUrl ? { iconUrl } : {}),
 ...(configFile ? { configFile } : {}),
 ...(configFiles.length ? { configFiles } : {}),
 ...(restartOnExit ? { restartOnExit } : {}),
 ...(maxInstances ? { maxInstances: Number(maxInstances) } : {}),
 ...(backupPaths
 ? {
 backupPaths: backupPaths
 .split(',')
 .map((p) => p.trim())
 .filter(Boolean),
 }
 : {}),
 ...(fileEditorEnabled
 ? {
 fileEditor: {
 enabled: fileEditorEnabled,
 ...(fileEditorRestrictedPaths
 ? {
 restrictedPaths: fileEditorRestrictedPaths
 .split(',')
 .map((p) => p.trim())
 .filter(Boolean),
 }
 : {}),
 },
 }
 : { fileEditor: { enabled: false } }),
 ...(modManagerEnabled && modProviders.length
 ? {
 modManager: { providers: modProviders },
 }
 : {}),
 ...(pluginManagerEnabled && pluginProviders.length
 ? {
 pluginManager: { providers: pluginProviders },
 }
 : {}),
 },
 ...(nestId ? { nestId } : {}),
 }),
 onSuccess: () => {
 notifySuccess(t('create.success'));
 setOpen(false);
 setName('');
 setDescription('');
 setOverview('');
 setAuthor('');
 setVersion('');
 setImage('');
 setInstallImage('');
 setImageOptions([]);
 setDefaultImage('');
 setStartup('');
 setStopCommand('');
 setSendSignalTo('SIGTERM');
 setInstallScript('');
 setConfigFile('');
 setConfigFiles([]);
 setSupportedPorts('25565');
 setAllocatedMemoryMb('1024');
 setAllocatedCpuCores('2');
 setAllocatedDiskMb('10240');
 setIconUrl('');
 setRestartOnExit(false);
 setMaxInstances('');
 setBackupPaths('');
 setFileEditorEnabled(true);
 setFileEditorRestrictedPaths('');
 setTemplateFeatures({});
 setModManagerEnabled(false);
 setModProviders([]);
 setPluginManagerEnabled(false);
 setPluginProviders([]);
 setNestId('');
 setVariables([createVariableDraft()]);
 setImportError('');
 setImportedFromEgg(false);
 setNewNestName('');
 },
 onError: (error: unknown) => {
   notifyError(error, 'templates:create.error');
 },
 onSettled: () => {
 queryClient.invalidateQueries({ queryKey: qk.templates() });
 queryClient.invalidateQueries({ queryKey: qk.nests() });
 },
 });

 const applyTemplateImport = (raw: unknown) => {
 if (!raw || typeof raw !== 'object') {
 setImportError(t('create.invalidJson'));
 return;
 }
 const payload = normalizeTemplateImport(raw);
 setImportError('');
 setImportedFromEgg(true);
 setName(String(payload.name ?? ''));
 setDescription(String(payload.description ?? ''));
 setOverview(typeof payload.overview === 'string' ? payload.overview : '');
 setAuthor(String(payload.author ?? ''));
 setVersion(String(payload.version ?? ''));
 setImage(String(payload.image ?? ''));
 setImageOptions(
 Array.isArray(payload.images)
 ? (payload.images as Record<string, unknown>[]).map((option) =>
 createImageOptionDraft({
 name: String(option?.name ?? ''),
 label: option?.label ? String(option.label) : undefined,
 image: String(option?.image ?? ''),
 }),
 )
 : [],
 );
 setDefaultImage(String(payload.defaultImage ?? ''));
 setInstallImage(String(payload.installImage ?? ''));
 setStartup(String(payload.startup ?? ''));
 setStopCommand(String(payload.stopCommand ?? ''));
 setSendSignalTo(
 payload.sendSignalTo === 'SIGKILL'
 ? 'SIGKILL'
 : payload.sendSignalTo === 'SIGINT'
 ? 'SIGINT'
 : 'SIGTERM',
 );
 setInstallScript(String(payload.installScript ?? ''));
 const features = (payload.features ?? {}) as Record<string, unknown>;
 setConfigFile(String(features.configFile ?? ''));
 setConfigFiles(
 Array.isArray(features.configFiles)
 ? (features.configFiles as unknown[]).map(String)
 : features.configFile
 ? [String(features.configFile)]
 : [],
 );
 // Seed every port the egg declares (game + query + RCON); fall back to the
 // importer's primary port, then to the Minecraft default.
 const declaredPorts = eggDeclaredPorts(raw);
 setSupportedPorts(
 declaredPorts.length
 ? declaredPorts.join(', ')
 : Array.isArray(payload.supportedPorts) && payload.supportedPorts.length
 ? (payload.supportedPorts as unknown[]).join(', ')
 : '25565',
 );
 setAllocatedMemoryMb(payload.allocatedMemoryMb ? String(payload.allocatedMemoryMb) : '1024');
 setAllocatedCpuCores(payload.allocatedCpuCores ? String(payload.allocatedCpuCores) : '2');
 setAllocatedDiskMb(
  payload.allocatedDiskMb
  ? String(payload.allocatedDiskMb)
  : features.recommendedDiskMb
  ? String(features.recommendedDiskMb)
  : '10240',
 );
 setIconUrl(String(features.iconUrl ?? ''));
 setRestartOnExit(Boolean(features.restartOnExit));
 setMaxInstances(String(features.maxInstances ?? ''));
 setBackupPaths(
 Array.isArray(features.backupPaths) ? (features.backupPaths as unknown[]).join(', ') : '',
 );
 setFileEditorEnabled(features.fileEditor !== false);
 const fileEditor = features.fileEditor as Record<string, unknown> | undefined;
 setFileEditorRestrictedPaths(
 Array.isArray(fileEditor?.restrictedPaths)
 ? (fileEditor.restrictedPaths as unknown[]).join(', ')
 : '',
 );
 setTemplateFeatures(payload.features ?? {});
 setModManagerEnabled(!!features.modManager);
 setModProviders(extractProviderIds((features.modManager as any)?.providers));
 setPluginManagerEnabled(!!features.pluginManager);
 setPluginProviders(extractProviderIds((features.pluginManager as any)?.providers));
 const importedVariables = Array.isArray(payload.variables)
 ? (payload.variables as Record<string, unknown>[]).map((variable) => ({
 id: createDraftId(),
 name: String(variable?.name ?? ''),
 description: String(variable?.description ?? ''),
 defaultValue: String(variable?.default ?? ''),
 required: Boolean(variable?.required),
 input: (variable?.input as TemplateVariable['input']) ?? 'text',
 rules: Array.isArray(variable?.rules) ? (variable.rules as string[]).join('; ') : '',
 }))
 : [];
 setVariables(importedVariables.length ? importedVariables : [createVariableDraft()]);
 };

 const handleImportFile = async (event: ChangeEvent<HTMLInputElement>) => {
 const files = Array.from(event.target.files ?? []);
 if (!files.length) return;
 setImportError('');
 if (files.length === 1) {
 setOpen(true);
 const reader = new FileReader();
 reader.onload = () => {
 try {
 const content = String(reader.result || '');
 const parsed = parseEggContent(content);
 if (!parsed) {
 setImportError(t('create.parseFailed'));
 return;
 }
 applyTemplateImport(parsed);
 } catch (error) {
 reportSystemError({
 level: 'error',
 component: 'TemplateCreateModal',
 message: describeError(error),
 stack: error instanceof Error ? error.stack : undefined,
 metadata: { context: 'parse import file' },
 });
 setImportError(t('create.parseFailed'));
 }
 };
 reader.onerror = () => {
 setImportError(t('create.readFailed'));
 };
 reader.readAsText(files[0]);
 event.target.value = '';
 return;
 }

 setOpen(false);
 const results = await Promise.all(
 files.map(async (file) => {
 try {
 const text = await file.text();
 const parsed = parseEggContent(text);
 if (!parsed) return { ok: false };
 const payload = buildTemplatePayload(parsed);
 await templatesApi.create(payload);
 return { ok: true };
 } catch (error) {
 reportSystemError({
 level: 'error',
 component: 'TemplateCreateModal',
 message: describeError(error),
 stack: error instanceof Error ? error.stack : undefined,
 metadata: { context: 'import template file' },
 });
 return { ok: false };
 }
 }),
 );
 const successCount = results.filter((result) => result.ok).length;
 const failureCount = results.length - successCount;
 if (successCount) {
 notifySuccess(t('create.importedTemplates', { count: successCount }));
 queryClient.invalidateQueries({ queryKey: qk.templates() });
 queryClient.invalidateQueries({ queryKey: qk.nests() });
 }
 if (failureCount) {
 notifyError(t('create.failedTemplates', { count: failureCount }));
 }
 event.target.value = '';
 };

 const handleImportUrl = async () => {
 const url = importUrl.trim();
 if (!url) return;
 setImportUrlLoading(true);
 setImportUrlError('');
 try {
 const response = await fetch(url);
 if (!response.ok) {
 reportSystemError({ level: 'error', component: 'TemplateCreateModal', message: `HTTP ${response.status}`, metadata: { context: 'handleImportUrl' } });
 throw new Error(`HTTP ${response.status}`);
 }
 const content = await response.text();
 const parsed = parseEggContent(content);
 if (!parsed) {
 setImportUrlError(t('create.invalidUrl'));
 setImportUrlLoading(false);
 return;
 }
 setImportModalOpen(false);
 setImportUrl('');
 setOpen(true);
 applyTemplateImport(parsed);
 } catch (error: unknown) {
 reportSystemError({
 level: 'error',
 component: 'TemplateCreateModal',
 message: describeError(error),
 stack: error instanceof Error ? error.stack : undefined,
 metadata: { context: 'fetch import URL' },
 });
 setImportUrlError((error as { message?: string } | null | undefined)?.message || t('create.fetchFailed'));
 } finally {
 setImportUrlLoading(false);
 }
 };

 const handleBatchImport = async () => {
 setBatchImportLoading(true);
 setBatchImportResult(null);
 try {
 // One import for the set the panel recommends (#451): the Catalyst-
 // maintained version of each template, or the Pterodactyl egg the
 // templates repository designates for an entry it does not maintain.
 const result = await templatesApi.importDefaults();
 setBatchImportResult(result ?? null);
 if (result) {
 queryClient.invalidateQueries({ queryKey: qk.templates() });
 queryClient.invalidateQueries({ queryKey: qk.nests() });
 }
 } catch (error: unknown) {
 reportSystemError({
 level: 'error',
 component: 'TemplateCreateModal',
 message: (error as { message?: string } | null | undefined)?.message || 'Batch import failed',
 metadata: { context: 'handleDefaultImport' },
 });
 notifyError(error, 'templates:create.batchError');
 } finally {
 setBatchImportLoading(false);
 }
 };

 // Signal-based stops don't require a stop command
 const usingSignalStop = sendSignalTo === 'SIGINT' || sendSignalTo === 'SIGKILL';

 const disableSubmit =
 !name ||
 !author ||
 !version ||
 !image ||
 !startup ||
 (!stopCommand.trim() && !usingSignalStop) ||
 !parsedPorts.length ||
 !Number(allocatedMemoryMb) ||
 !Number(allocatedCpuCores) ||
 !Number(allocatedDiskMb) ||
 Number(allocatedDiskMb) < 1024 ||
 mutation.isPending;

 // Compute missing required fields for display
 const missingFields: string[] = useMemo(() => {
 const isSignalStop = sendSignalTo === 'SIGINT' || sendSignalTo === 'SIGKILL';
 const missing: string[] = [];
 if (!name) missing.push(t('missing.name'));
 if (!author) missing.push(t('missing.author'));
 if (!version) missing.push(t('missing.version'));
 if (!image) missing.push(t('missing.image'));
 if (!startup) missing.push(t('missing.startup'));
 // Stop command is only required when NOT using signal-based stop
 if (!stopCommand.trim() && !isSignalStop) missing.push(t('missing.stopCommand'));
 if (!parsedPorts.length) missing.push(t('missing.ports'));
 if (!Number(allocatedMemoryMb)) missing.push(t('missing.memory'));
 if (!Number(allocatedCpuCores)) missing.push(t('missing.cpu'));
 if (!Number(allocatedDiskMb) || Number(allocatedDiskMb) < 1024) missing.push(t('missing.disk'));
 return missing;
 }, [
 name,
 author,
 version,
 image,
 startup,
 stopCommand,
 sendSignalTo,
 parsedPorts.length,
 allocatedMemoryMb,
 allocatedCpuCores,
 allocatedDiskMb,
   t,
 ]);

 // ── Aside summary values ────────────────────────────────────────────
 const selectedNest = nests.find((nest) => nest.id === nestId);
 const validImageOptions = imageOptions.filter((option) => option.name && option.image);
 const definedVariables = buildVariables();
 // What the agent will actually apply for this template (#433). An imported
 // egg may declare its own runtime policy; anything it leaves unset falls back
 // to the profile a new template records explicitly.
 const runtimePolicy = effectiveRuntimePolicy(
 templateFeatures.runtime as TemplateRuntimePolicy | undefined,
 );

 return (
 <div>
 <div className="flex flex-wrap gap-2">
 <button
 className="h-8 rounded-sm bg-primary px-3 text-mini font-medium text-primary-foreground transition-colors hover:bg-primary/90"
 onClick={() => {
 setImportError('');
 setOpen(true);
 }}
 >
 {t('create.newTemplate')}
 </button>
 <button
 className="h-8 rounded-sm border border-border/60 px-3 text-mini font-medium text-muted-foreground transition-colors hover:border-border hover:text-foreground"
 onClick={() => {
 setImportUrl('');
 setImportUrlError('');
 setImportModalOpen(true);
 }}
 >
 {t('form.import')}
 </button>
 <input
 ref={importFileRef}
 type="file"
 accept="application/json,.json,application/x-yaml,.yaml,.yml"
 onChange={handleImportFile}
 multiple
 className="hidden"
 />
 </div>
 <Dialog
 open={open}
 onOpenChange={(next) => {
 setOpen(next);
 if (!next) {
 setImportError('');
 setImportedFromEgg(false);
 setNewNestName('');
 }
 }}
 >
 <DialogContent size="full" className="sm:h-[min(90dvh,54rem)]">
 <DialogHeader>
 <DialogTitle>{t('create.titleStep2')}</DialogTitle>
 <DialogDescription>
 {t('create.descriptionStep2')}
 </DialogDescription>
 </DialogHeader>
 <DialogBody className="min-h-0 p-0">
 <div className="grid min-h-0 grid-cols-1 lg:h-full lg:grid-cols-[minmax(0,1fr)_20rem]">
 {/* ── Editor ── */}
 <div className="min-w-0 space-y-3 overflow-y-auto p-4 lg:pr-5">
 {importError ? (
 <p className="rounded-sm border border-danger/30 bg-danger/5 px-3 py-2 text-mini text-danger">
 {importError}
 </p>
 ) : null}

 {/* D12: an imported egg that already satisfies every required field can be
     created in one click; otherwise the form below is the review step. */}
 {importedFromEgg && missingFields.length === 0 ? (
 <div className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-primary/30 bg-primary/5 px-3 py-2">
 <p className="min-w-0 flex-1 type-meta">{t('create.importReady')}</p>
 <Button
 size="sm"
 className="h-8 shrink-0 gap-1.5 px-3 text-mini"
 onClick={() => mutation.mutate()}
 disabled={mutation.isPending}
 >
 {mutation.isPending ? (
 <Loader2 className="h-3.5 w-3.5 animate-spin" />
 ) : (
 <CheckCircle className="h-3.5 w-3.5" />
 )}
 {mutation.isPending ? t('create.creating') : t('create.importAndCreate')}
 </Button>
 </div>
 ) : null}

 {/* 1 — Nest & identity */}
 <FormSection index={1} title={t('create.stepNest')} eyebrow={t('details.title')}>
 <div className="flex flex-col gap-3 text-left">
 {nests.length > 0 ? (
 <div className="max-w-md space-y-1.5">
 <span className="type-overline">{t('create.selectNestLabel')}</span>
 <Combobox
 value={nestId || '__none__'}
 onChange={(v) => setNestId(v === '__none__' ? '' : v)}
 options={[
 { value: '__none__', label: t('create.skipNest'), keywords: [t('create.skipNest')] },
 ...nests.map((nest) => ({
 value: nest.id,
 label: (
 <span className="flex items-center gap-2">
 {nest.icon ? (
 <img
 src={nest.icon}
 alt=""
 className="h-4 w-4 rounded-sm object-cover"
 />
 ) : (
 <span className="flex h-4 w-4 items-center justify-center rounded-sm bg-surface-2 font-display text-micro font-semibold text-muted-foreground">
 {nest.name.slice(0, 2)}
 </span>
 )}
 {nest.name}
 </span>
 ),
 keywords: [nest.name],
 })),
 ]}
 placeholder={t('create.skipNest')}
 searchPlaceholder={t('create.searchNests')}
 emptyMessage={t('create.noNestsFound')}
 />
 </div>
 ) : (
 <div className="max-w-md rounded-sm border border-dashed border-border/50 px-4 py-3">
 <p className="type-meta">
 {t('create.noNests')} {t('create.noNestsSuffix')}
 </p>
 </div>
 )}
 {/* Inline nest create (D13): the nests manager used to be stacked on top of
     this dialog and its return threw the half-filled form away. */}
 <form
 className="max-w-md space-y-1.5"
 onSubmit={(event) => {
 event.preventDefault();
 const nestName = newNestName.trim();
 if (nestName && !createNestMutation.isPending) createNestMutation.mutate(nestName);
 }}
 >
 <label className="block space-y-1">
 <span className="type-overline">{t('create.createNest')}</span>
 <div className="flex items-center gap-1.5">
 <input
 className="h-8 w-full min-w-0 rounded-sm border border-border/60 bg-background/40 px-2.5 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={newNestName}
 onChange={(event) => setNewNestName(event.target.value)}
 placeholder={t('create.nestNamePlaceholder')}
 aria-label={t('create.nestNamePlaceholder')}
 />
 <Button
 type="submit"
 size="sm"
 className="h-8 shrink-0 gap-1.5 px-3 text-mini"
 disabled={!newNestName.trim() || createNestMutation.isPending}
 >
 {createNestMutation.isPending ? (
 <Loader2 className="h-3.5 w-3.5 animate-spin" />
 ) : (
 <Plus className="h-3.5 w-3.5" />
 )}
 {createNestMutation.isPending ? t('nests.saving') : t('common:actions.create')}
 </Button>
 </div>
 </label>
 </form>
 <p className="type-meta">{t('create.nestsHint')}</p>
 </div>

 <div className="mt-3 border-t border-border/60 pt-3">
 <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
 <label className="block space-y-1">
 <span className="type-overline">{t('form.name')}</span>
 <input
 className="h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2.5 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={name}
 onChange={(event) => setName(event.target.value)}
 placeholder="Minecraft Paper"
 />
 </label>
 <label className="block space-y-1">
 <span className="type-overline">{t('form.author')}</span>
 <input
 className="h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2.5 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={author}
 onChange={(event) => setAuthor(event.target.value)}
 placeholder="Catalyst Maintainers"
 />
 </label>
 <label className="block space-y-1">
 <span className="type-overline">{t('form.version')}</span>
 <input
 className="h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2.5 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={version}
 onChange={(event) => setVersion(event.target.value)}
 placeholder="1.20.4"
 />
 </label>
 <label className="block space-y-1">
 <span className="type-overline">{t('form.iconUrl')}</span>
 <input
 className="h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2.5 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={iconUrl}
 onChange={(event) => setIconUrl(event.target.value)}
 placeholder="https://example.com/icon.png"
 />
 </label>
 </div>
 <label className="mt-3 block space-y-1">
 <span className="type-overline">{t('form.description')}</span>
 <textarea
 className="min-h-[4rem] w-full rounded-sm border border-border/60 bg-background/40 px-2.5 py-2 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 rows={2}
 value={description}
 onChange={(event) => setDescription(event.target.value)}
 placeholder={t('form.descriptionPlaceholder')}
 />
 </label>
 <label className="mt-3 block space-y-1 md:col-span-2">
 <span className="type-overline">{t('form.overview')}</span>
 <textarea
 className="min-h-[8rem] w-full rounded-sm border border-border/60 bg-background/40 px-2.5 py-2 font-mono text-micro text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 rows={6}
 value={overview}
 onChange={(event) => setOverview(event.target.value)}
 placeholder={t('form.overviewPlaceholder')}
 aria-describedby="create-template-overview-hint"
 />
 <span id="create-template-overview-hint" className="type-meta block">
 {t('form.overviewHint')}
 </span>
 </label>
 </div>
 </FormSection>

 {/* 2 — Runtime images */}
 <FormSection index={2} title={t('form.runtimeImages')} eyebrow={t('image')}>
 <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
 <label className="block space-y-1">
 <span className="type-overline">{t('form.containerImage')}</span>
 <input
 className="h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2.5 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={image}
 onChange={(event) => setImage(event.target.value)}
 placeholder="itzg/minecraft-server:latest"
 />
 </label>
 <label className="block space-y-1">
 <span className="type-overline">{t('form.defaultImage')}</span>
 <input
 className="h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2.5 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={defaultImage}
 onChange={(event) => setDefaultImage(event.target.value)}
 placeholder="eclipse-temurin:21-jre"
 />
 </label>
 <label className="block space-y-1 md:col-span-2">
 <span className="type-overline">{t('form.installImage')}</span>
 <input
 className="h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2.5 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={installImage}
 onChange={(event) => setInstallImage(event.target.value)}
 placeholder="alpine:3.19"
 />
 </label>
 </div>
 <div className="mt-3 space-y-2">
 <div className="flex flex-wrap items-center justify-between gap-2">
 <BracketLabel tone="muted">{t('form.imageVariants')}</BracketLabel>
 <button
 className="h-7 rounded-sm border border-border/60 px-2.5 text-mini font-medium text-muted-foreground transition-colors hover:border-border hover:text-foreground"
 onClick={() => setImageOptions((prev) => [...prev, createImageOptionDraft()])}
 type="button"
 >
 {t('form.addImage')}
 </button>
 </div>
 {imageOptions.length ? (
 <div className="space-y-2">
 {imageOptions.map((option, index) => (
 <div
 key={option.id}
 className="grid grid-cols-1 gap-2 md:grid-cols-[1fr_1fr_1fr_auto] md:items-end"
 >
 <label className="block space-y-1">
 <span className="type-overline">{t('form.name')}</span>
 <input
 className="h-7 w-full rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={option.name}
 onChange={(event) =>
 setImageOptions((prev) =>
 prev.map((item, itemIndex) =>
 itemIndex === index
 ? { ...item, name: event.target.value }
 : item,
 ),
 )
 }
 />
 </label>
 <label className="block space-y-1">
 <span className="type-overline">{t('form.variantLabel')}</span>
 <input
 className="h-7 w-full rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={option.label ?? ''}
 onChange={(event) =>
 setImageOptions((prev) =>
 prev.map((item, itemIndex) =>
 itemIndex === index
 ? { ...item, label: event.target.value }
 : item,
 ),
 )
 }
 />
 </label>
 <label className="block space-y-1">
 <span className="type-overline">{t('form.variantImage')}</span>
 <input
 className="h-7 w-full rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={option.image}
 onChange={(event) =>
 setImageOptions((prev) =>
 prev.map((item, itemIndex) =>
 itemIndex === index
 ? { ...item, image: event.target.value }
 : item,
 ),
 )
 }
 />
 </label>
 <button
 className="h-7 rounded-sm border border-danger/30 px-2.5 text-mini font-medium text-danger transition-colors hover:border-danger/60"
 onClick={() =>
 setImageOptions((prev) =>
 prev.filter((_, itemIndex) => itemIndex !== index),
 )
 }
 type="button"
 >
 {t('common:actions.remove')}
 </button>
 </div>
 ))}
 </div>
 ) : (
 <p className="type-meta">
 {t('form.variantsHint')}
 </p>
 )}
 </div>
 </FormSection>

 {/* 3 — Commands, config & resources */}
 <FormSection index={3} title={t('form.commandsConfig')} eyebrow={t('details.runtime')}>
 <div className="space-y-3">
 <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
 <label className="block space-y-1">
 <span className="type-overline">{t('form.configFile')}</span>
 <input
 className="h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2.5 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={configFile}
 onChange={(event) => setConfigFile(event.target.value)}
 placeholder="/config/server.properties"
 />
 </label>
 <label className="block space-y-1">
 <span className="type-overline">{t('form.configFiles')}</span>
 <input
 className="h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2.5 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={configFiles.join(', ')}
 onChange={(event) => {
 const next = event.target.value
 .split(',')
 .map((entry) => entry.trim())
 .filter(Boolean);
 setConfigFiles(next);
 }}
 placeholder="/config/server.properties, /config/extra.yml"
 />
 </label>
 </div>
 <label className="block space-y-1">
 <span className="type-overline">{t('form.startupCommand')}</span>
 <textarea
 className="min-h-[4rem] w-full rounded-sm border border-border/60 bg-background/40 px-2.5 py-2 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 rows={2}
 value={startup}
 onChange={(event) => setStartup(event.target.value)}
 placeholder="java -Xmx{{MEMORY}}M -jar server.jar"
 />
 </label>
 <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
 <label className="block space-y-1 md:col-span-2">
 <span className="type-overline">{t('form.stopCommand')}</span>
 <input
 className="h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2.5 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={stopCommand}
 onChange={(event) => setStopCommand(event.target.value)}
 placeholder="stop"
 />
 </label>
 <label className="block space-y-1">
 <span className="type-overline">{t('form.signal')}</span>
 <select
 className="h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2.5 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={sendSignalTo}
 onChange={(event) =>
 setSendSignalTo(
 event.target.value as 'SIGTERM' | 'SIGINT' | 'SIGKILL',
 )
 }
 >
 <option value="SIGTERM">SIGTERM</option>
 <option value="SIGINT">SIGINT</option>
 <option value="SIGKILL">SIGKILL</option>
 </select>
 </label>
 </div>
 <label className="block space-y-1">
 <span className="type-overline">{t('form.installScript')}</span>
 <textarea
 className="min-h-[7rem] w-full rounded-sm border border-border/60 bg-background/40 px-2.5 py-2 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 rows={5}
 value={installScript}
 onChange={(event) => setInstallScript(event.target.value)}
 placeholder="#!/bin/sh"
 />
 </label>
 </div>

 <div className="mt-3 border-t border-border/60 pt-3">
 <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
 <BracketLabel tone="muted">{t('form.resourcesPorts')}</BracketLabel>
 </div>
 <div className="grid grid-cols-1 gap-3 md:grid-cols-4">
 <label className="block space-y-1">
 <span className="type-overline">{t('form.ports')}</span>
 <input
 className="h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2.5 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={supportedPorts}
 onChange={(event) => setSupportedPorts(event.target.value)}
 placeholder="25565, 25566"
 />
 </label>
 <label className="block space-y-1">
 <span className="type-overline">{t('form.allocatedMemory')}</span>
 <input
 className="h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2.5 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 type="number"
 min={128}
 value={allocatedMemoryMb}
 onChange={(event) => setAllocatedMemoryMb(event.target.value)}
 />
 </label>
 <label className="block space-y-1">
 <span className="type-overline">{t('form.allocatedCpu')}</span>
 <input
 className="h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2.5 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 type="number"
 min={1}
 step={1}
 value={allocatedCpuCores}
 onChange={(event) => setAllocatedCpuCores(event.target.value)}
 />
 </label>
 <label className="block space-y-1">
 <span className="type-overline">{t('form.allocatedDisk')}</span>
 <input
 className="h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2.5 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 type="number"
 min={1024}
 max={1048576}
 step={1024}
 value={allocatedDiskMb}
 onChange={(event) => setAllocatedDiskMb(event.target.value)}
 />
 </label>
 </div>
 </div>
 </FormSection>

 {/* 4 — Variables */}
 <FormSection index={4} title={t('form.variables')} eyebrow={t('details.variables')}>
 <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
 <BracketLabel tone="muted">{t('form.variables')}</BracketLabel>
 <button
 className="h-7 rounded-sm border border-border/60 px-2.5 text-mini font-medium text-muted-foreground transition-colors hover:border-border hover:text-foreground"
 onClick={() => setVariables((prev) => [...prev, createVariableDraft()])}
 type="button"
 >
 {t('form.addVariable')}
 </button>
 </div>
 {variables.map((variable, index) => (
 <div
 key={variable.id}
 className="border-b border-border/50 pb-3 last:border-b-0 last:pb-0"
 >
 <div className="flex items-center justify-between gap-2">
 <div className="type-overline">
   {t('form.variableIndex', { index: index + 1 })}
 </div>
 {variables.length > 1 ? (
 <button
 className="text-mini text-danger transition-colors hover:text-danger/80"
 onClick={() =>
 setVariables((prev) =>
 prev.filter((_, itemIndex) => itemIndex !== index),
 )
 }
 type="button"
 >
 {t('common:actions.remove')}
 </button>
 ) : null}
 </div>
 <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
 <label className="block space-y-1">
 <span className="type-overline">{t('form.name')}</span>
 <input
 className="h-7 w-full rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={variable.name}
 onChange={(event) =>
 setVariables((prev) =>
 prev.map((item, itemIndex) =>
 itemIndex === index
 ? { ...item, name: event.target.value }
 : item,
 ),
 )
 }
 />
 </label>
 <label className="block space-y-1">
 <span className="type-overline">{t('form.default')}</span>
 <input
 className="h-7 w-full rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={variable.defaultValue}
 onChange={(event) =>
 setVariables((prev) =>
 prev.map((item, itemIndex) =>
 itemIndex === index
 ? { ...item, defaultValue: event.target.value }
 : item,
 ),
 )
 }
 />
 </label>
 <label className="block space-y-1 md:col-span-2">
 <span className="type-overline">{t('form.description')}</span>
 <input
 className="h-7 w-full rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={variable.description}
 onChange={(event) =>
 setVariables((prev) =>
 prev.map((item, itemIndex) =>
 itemIndex === index
 ? { ...item, description: event.target.value }
 : item,
 ),
 )
 }
 />
 </label>
 <label className="flex items-center gap-2 text-mini text-muted-foreground">
 <input
 type="checkbox"
 className="rounded-sm border-border/60 text-primary focus:ring-primary"
 checked={variable.required}
 onChange={(event) =>
 setVariables((prev) =>
 prev.map((item, itemIndex) =>
 itemIndex === index
 ? { ...item, required: event.target.checked }
 : item,
 ),
 )
 }
 />
 {t('form.required')}
 </label>
 <label className="block space-y-1">
 <span className="type-overline">{t('form.inputType')}</span>
 <select
 className="h-7 w-full rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={variable.input}
 onChange={(event) =>
 setVariables((prev) =>
 prev.map((item, itemIndex) =>
 itemIndex === index
 ? {
 ...item,
 input: event.target.value as TemplateVariable['input'],
 }
 : item,
 ),
 )
 }
 >
 <option value="text">{t('form.inputText')}</option>
 <option value="number">{t('form.inputNumber')}</option>
 <option value="password">{t('form.inputPassword')}</option>
 <option value="select">{t('form.inputSelect')}</option>
 <option value="checkbox">{t('form.inputCheckbox')}</option>
 <option value="textarea">{t('form.inputTextarea')}</option>
 </select>
 </label>
 <label className="block space-y-1 md:col-span-2">
 <span className="type-overline">{t('form.rules')}</span>
 <input
 className="h-7 w-full rounded-sm border border-border/60 bg-background/40 px-2 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={variable.rules}
 onChange={(event) =>
 setVariables((prev) =>
 prev.map((item, itemIndex) =>
 itemIndex === index
 ? { ...item, rules: event.target.value }
 : item,
 ),
 )
 }
 placeholder="between:512,16384; in:val1,val2"
 />
 </label>
 </div>
 </div>
 ))}
 </FormSection>

 {/* 5 — Advanced features */}
 <FormSection index={5} title={t('form.advancedFeatures')} eyebrow={t('resources')}>
 <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
 <label className="flex items-center gap-2 text-mini text-muted-foreground">
 <input
 type="checkbox"
 className="rounded-sm border-border/60 text-primary focus:ring-primary"
 checked={restartOnExit}
 onChange={(event) => setRestartOnExit(event.target.checked)}
 />
 {t('form.restartOnExit')}
 </label>
 <label className="block space-y-1">
 <span className="type-overline">{t('form.maxInstances')}</span>
 <input
 className="h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2.5 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 type="number"
 min={1}
 value={maxInstances}
 onChange={(event) => setMaxInstances(event.target.value)}
 placeholder={t('form.maxInstancesPlaceholder')}
 />
 </label>
 <label className="flex items-center gap-2 text-mini text-muted-foreground">
 <input
 type="checkbox"
 className="rounded-sm border-border/60 text-primary focus:ring-primary"
 checked={fileEditorEnabled}
 onChange={(event) => setFileEditorEnabled(event.target.checked)}
 />
 {t('form.enableFileEditor')}
 </label>
 <label className="block space-y-1">
 <span className="type-overline">{t('form.fileEditorRestrictedPaths')}</span>
 <input
 className="h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2.5 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={fileEditorRestrictedPaths}
 onChange={(event) => setFileEditorRestrictedPaths(event.target.value)}
 placeholder="/sensitive, /config"
 />
 </label>
 </div>
 <label className="mt-3 block space-y-1">
 <span className="type-overline">{t('form.backupPaths')}</span>
 <input
 className="h-8 w-full rounded-sm border border-border/60 bg-background/40 px-2.5 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={backupPaths}
 onChange={(event) => setBackupPaths(event.target.value)}
 placeholder="/world, /plugins, /config"
 />
 </label>
 <TemplateProviderEditor
 modManagerEnabled={modManagerEnabled}
 onModManagerEnabledChange={setModManagerEnabled}
 modProviders={modProviders}
 onModProvidersChange={setModProviders}
 pluginManagerEnabled={pluginManagerEnabled}
 onPluginManagerEnabledChange={setPluginManagerEnabled}
 pluginProviders={pluginProviders}
 onPluginProvidersChange={setPluginProviders}
 />
 </FormSection>
 </div>

 {/* ── Summary ── */}
 <aside className="min-w-0 space-y-3 overflow-y-auto border-t border-border/70 bg-surface-1/40 p-4 lg:border-l lg:border-t-0">
 <BracketLabel tone="muted">{t('details.title')}</BracketLabel>

 <div className="overflow-hidden rounded-sm border border-border bg-card">
 <div className="border-b border-border/70 px-3 py-2.5">
 <span className="block truncate text-data font-semibold text-foreground">
 {name.trim() || '—'}
 </span>
 <p className="mt-1 line-clamp-2 text-micro text-muted-foreground">
 {description.trim() || '—'}
 </p>
 </div>

 <SummaryRow label={t('form.nestOptional')}>
 {selectedNest ? (
 <span className="flex min-w-0 items-center gap-2">
 {selectedNest.icon ? (
 <img
 src={selectedNest.icon}
 alt=""
 className="h-4 w-4 rounded-sm object-cover"
 />
 ) : (
 <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm bg-surface-2 font-display text-micro font-semibold text-muted-foreground">
 {selectedNest.name.slice(0, 2)}
 </span>
 )}
 <span className="truncate text-micro text-foreground">{selectedNest.name}</span>
 </span>
 ) : (
 <span className="text-micro text-muted-foreground">{t('state.notAvailable')}</span>
 )}
 </SummaryRow>

 <SummaryRow label={t('details.runtime')}>
 <span className="truncate text-micro text-foreground">
 {image.trim() || '—'}
 </span>
 </SummaryRow>

 <SummaryRow label={t('details.imageVariants')}>
 <span className="text-micro text-foreground">
 {validImageOptions.length ? validImageOptions.length : '—'}
 </span>
 </SummaryRow>

 <SummaryRow label={t('details.variables')}>
 <span className="text-micro text-foreground">
 {definedVariables.length ? definedVariables.length : '—'}
 </span>
 </SummaryRow>

 <SummaryRow label={t('details.ports')}>
 <span className="truncate text-micro text-foreground">
 {parsedPorts.length ? parsedPorts.join(', ') : '—'}
 </span>
 </SummaryRow>
 </div>

 {/* ── Effective runtime behavior (#433): read-only, so the author sees
 the optional agent behavior this template selects before creating it. ── */}
 <div className="overflow-hidden rounded-sm border border-border bg-card">
 <div className="border-b border-border/70 px-3 py-2.5">
 <span className="block text-data font-semibold text-foreground">
 {t('create.runtimeBehaviourTitle')}
 </span>
 <p className="mt-1 text-micro text-muted-foreground">
 {t('create.runtimeBehaviourHint')}
 </p>
 </div>

 <SummaryRow label={t('create.runtimeJavaMemory')}>
 <span className="text-micro text-foreground">
 {runtimePolicy.javaMemory.enabled ? t('create.runtimeOn') : t('create.runtimeOff')}
 </span>
 </SummaryRow>

 <SummaryRow label={t('create.runtimeEula')}>
 <span className="text-micro text-foreground">
 {runtimePolicy.eula.enabled ? t('create.runtimeOn') : t('create.runtimeOff')}
 </span>
 </SummaryRow>

 <SummaryRow label={t('create.runtimeSteamcmd')}>
 <span className="text-micro text-foreground">
 {runtimePolicy.steamcmd.retryOnSelfUpdate
 ? t('create.runtimeAttempts', { max: runtimePolicy.steamcmd.maxAttempts })
 : t('create.runtimeOff')}
 </span>
 </SummaryRow>

 <SummaryRow label={t('create.runtimeSteamCompat')}>
 <span className="text-micro text-foreground">
 {runtimePolicy.steamCompat.implicitDefaults
 ? t('create.runtimeOn')
 : t('create.runtimeOff')}
 </span>
 </SummaryRow>
 </div>
 </aside>
 </div>
 </DialogBody>

 <DialogFooter className="gap-3 sm:justify-between">
 <Button
 variant="outline"
 size="sm"
 className="h-8 px-3 text-mini"
 onClick={() => {
 setOpen(false);
 setImportError('');
 }}
 >
 {t('common:actions.cancel')}
 </Button>
 <div className="flex min-w-0 items-center gap-3">
 {missingFields.length > 0 ? (
 <p className="min-w-0 truncate text-micro font-medium text-warning">
 {t('form.missingFields')} {missingFields.join(', ')}
 </p>
 ) : (
 <p className="hidden min-w-0 truncate text-micro text-muted-foreground sm:block">
 {t('create.availableNow')}
 </p>
 )}
 <Button size="sm" className="h-8 px-3 text-mini" onClick={() => mutation.mutate()} disabled={disableSubmit}>
 {mutation.isPending ? t('create.creating') : t('create.submit')}
 </Button>
 </div>
 </DialogFooter>
 </DialogContent>
 </Dialog>
 {/* ── Import Modal ── */}
 <Dialog
 open={importModalOpen}
 onOpenChange={(next) => {
 setImportModalOpen(next);
 if (!next) {
 setBatchImportLoading(false);
 setBatchImportResult(null);
 }
 }}
 >
 <DialogContent size="lg">
 <DialogHeader>
 <DialogTitle>{t('create.importTitle')}</DialogTitle>
 <DialogDescription>
 {t('create.importDescription')}
 </DialogDescription>
 </DialogHeader>
 <DialogBody className="space-y-5">
 {/* URL Import */}
 <div className="space-y-2">
 <div className="flex items-center gap-2">
 <LinkIcon className="h-4 w-4 text-primary" />
 <span className="text-mini font-semibold text-foreground">
 {t('create.fromUrl')}
 </span>
 </div>
 <p className="type-meta">
 {t('create.fromUrlHint')}
 </p>
 <div className="flex gap-2">
 <Input
 className="h-8 flex-1 rounded-sm border-border/60 bg-background/40 px-2.5 text-mini"
 value={importUrl}
 onChange={(e) => {
 setImportUrl(e.target.value);
 setImportUrlError('');
 }}
 placeholder="https://raw.githubusercontent.com/.../egg.json"
 onKeyDown={(e) => {
 if (e.key === 'Enter' && !importUrlLoading) handleImportUrl();
 }}
 />
 <Button
 size="sm"
 className="h-8 px-3 text-mini"
 onClick={handleImportUrl}
 disabled={!importUrl.trim() || importUrlLoading}
 >
 {importUrlLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
 {importUrlLoading ? t('create.fetching') : t('form.import')}
 </Button>
 </div>
 {importUrlError && (
 <p className="text-mini text-danger">{importUrlError}</p>
 )}
 </div>

 {/* Divider */}
 <div className="flex items-center justify-center">
 <span className="type-overline">{t('create.or')}</span>
 </div>

 {/* Local Upload */}
 <div className="space-y-2">
 <div className="flex items-center gap-2">
 <Upload className="h-4 w-4 text-primary" />
 <span className="text-mini font-semibold text-foreground">
 {t('create.fromLocalFile')}
 </span>
 </div>
 <p className="type-meta">
 {t('create.fromLocalFileHint')}
 </p>
 <Button
 type="button"
 variant="outline"
 className="h-auto w-full gap-2 border-dashed px-4 py-4 text-mini"
 onClick={() => importFileRef.current?.click()}
 >
 <Upload className="h-4 w-4" />
 {t('create.chooseFile')}
 <span className="text-micro text-muted-foreground">(.json, .yaml, .yml)</span>
 </Button>
 </div>

 {/* Divider */}
 <div className="flex items-center justify-center">
 <span className="type-overline">{t('create.or')}</span>
 </div>

 {/* Current Defaults import (#451) */}
 <div className="space-y-2">
 <div className="flex items-center gap-2">
 <Download className="h-4 w-4 text-primary" />
 <span className="text-mini font-semibold text-foreground">
 {t('create.importDefaults')}
 </span>
 </div>
 <p className="type-meta">
 {t('create.importDefaultsHint')}
 </p>
 {batchImportResult ? (
 <div className="space-y-2 rounded-sm border border-border/50 px-3 py-2">
 <div className="flex items-center gap-2 text-mini font-semibold text-foreground">
 <CheckCircle className="h-4 w-4 text-success" />
 {t('create.importComplete')}
 </div>
 <div className="type-meta flex flex-wrap gap-3">
 <span className="text-success font-medium">
 {t('create.importedCount', { total: batchImportResult.imported })}
 </span>
 {batchImportResult.skipped > 0 && (
 <span className="text-warning font-medium">
 {t('create.skippedCount', { total: batchImportResult.skipped })}
 </span>
 )}
 {batchImportResult.failed > 0 && (
 <span className="text-danger font-medium">
 {t('create.failedCount', { total: batchImportResult.failed })}
 </span>
 )}
 </div>
 {(batchImportResult.importedEntries.length > 0 ||
 batchImportResult.skippedEntries.length > 0) && (
 <ul className="space-y-0.5" aria-label={t('create.importSources')}>
 {[...batchImportResult.importedEntries, ...batchImportResult.skippedEntries]
 .slice(0, 12)
 .map((entry, i) => (
 <li key={`${entry.path}-${i}`} className="flex items-center gap-2 text-micro">
 <span className="truncate text-foreground/90">{entry.name}</span>
 <span
 className={`ml-auto shrink-0 rounded-sm border px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide ${
 entry.source === 'catalyst'
 ? 'border-primary/40 bg-primary/10 text-primary'
 : 'border-border/60 bg-muted/40 text-muted-foreground'
 }`}
 >
 {entry.source === 'catalyst'
 ? t('create.sourceCatalyst')
 : t('create.sourcePterodactyl')}
 </span>
 </li>
 ))}
 </ul>
 )}
 {batchImportResult.failed > 0 && batchImportResult.failedEggs.length > 0 && (
 <details className="text-micro text-muted-foreground">
 <summary className="cursor-pointer font-medium hover:text-foreground">
 {t('create.errorDetails')}
 </summary>
 <ul className="mt-1 space-y-0.5 pl-3">
 {batchImportResult.failedEggs.slice(0, 10).map((e, i) => (
 <li key={i} className="truncate">
 {e.egg}: {e.errors?.[0]?.message ?? t('create.failedCount', { total: 1 })}
 </li>
 ))}
 {batchImportResult.failedEggs.length > 10 && (
 <li className="italic">
 {t('create.moreErrors', { total: batchImportResult.failedEggs.length - 10 })}
 </li>
 )}
 </ul>
 </details>
 )}
 </div>
 ) : (
 <Button
 type="button"
 variant="outline"
 className="h-auto w-full gap-2 border-dashed px-4 py-4 text-mini"
 onClick={handleBatchImport}
 disabled={batchImportLoading}
 >
 {batchImportLoading ? (
 <>
 <Loader2 className="h-4 w-4 animate-spin" />
 {t('create.importingDefaults')}
 </>
 ) : (
 <>
 <Download className="h-4 w-4" />
 {t('create.importDefaultsButton')}
 </>
 )}
 </Button>
 )}
 {batchImportLoading && (
 <p className="type-meta">
 {t('create.importDefaultsProgress')}
 </p>
 )}
 </div>
 </DialogBody>
 <DialogFooter>
 <Button
 variant="outline"
 size="sm"
 className="h-8 px-3 text-mini"
 onClick={() => {
 setImportModalOpen(false);
 setBatchImportLoading(false);
 setBatchImportResult(null);
 }}
 >
 {t('common:actions.cancel')}
 </Button>
 </DialogFooter>
 </DialogContent>
 </Dialog>
 </div>
 );
}

/** Aside row: a muted label on the left, the live value on the right. */
function SummaryRow({
 label,
 children,
}: {
 label: string;
 children: React.ReactNode;
}) {
 return (
 <div className="flex items-center justify-between gap-2 border-b border-border/70 px-3 py-2 last:border-b-0">
 <span className="shrink-0 text-micro text-muted-foreground">{label}</span>
 <span className="flex min-w-0 items-center justify-end">{children}</span>
 </div>
 );
}

export default TemplateCreateModal;
