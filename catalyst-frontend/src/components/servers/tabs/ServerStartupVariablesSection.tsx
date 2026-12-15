import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Save, RotateCcw, AlertCircle, CheckCircle2, Cog } from 'lucide-react';
import { qk } from '../../../lib/queryKeys';
import { serversApi } from '../../../services/api/servers';
import { notifyError, notifySuccess } from '../../../utils/notify';
import { getLocalizedErrorMessage } from '../../../i18n/api-errors';
import type { ServerStartupVariable } from '../../../types/server';
import SectionHeader from './SectionHeader';

// Stable empty fallback — inline `?? []` / ternary `[]` recreates identity every
// render and infinite-loops the React 19 prev-state sync while loading.
const EMPTY_STARTUP_VARIABLES: ServerStartupVariable[] = [];

interface Props {
 serverId: string;
 isSuspended: boolean;
 canEdit: boolean;
}

export default function ServerStartupVariablesSection({
 serverId,
 isSuspended,
 canEdit,
}: Props) {
 const { t } = useTranslation('server-tabs');
 const queryClient = useQueryClient();
 const [localValues, setLocalValues] = useState<Record<string, string>>({});
 const [localErrors, setLocalErrors] = useState<Record<string, string>>({});
 const [touched, setTouched] = useState<Set<string>>(new Set());

 const {
 data: variablesData,
 isLoading,
 isError,
 } = useQuery<ServerStartupVariable[]>({
 queryKey: qk.serverVariables(serverId),
 queryFn: () => serversApi.getVariables(serverId),
 enabled: Boolean(serverId),
 staleTime: 60_000,
 // Must return stable empty ref — fresh `[]` every read re-triggers prev-state sync.
 select: (data) => (Array.isArray(data) ? data : EMPTY_STARTUP_VARIABLES),
 });
 // Always an array for .forEach/.map/.some — never trust raw cache shape.
 // EMPTY_STARTUP_VARIABLES is module-scoped so identity is stable while loading.
 const variables = Array.isArray(variablesData) ? variablesData : EMPTY_STARTUP_VARIABLES;

  // Track touched names in a ref so the sync effect can stay keyed on the
  // variables array (F20): a refetch/SSE invalidation must merge server values
  // into untouched fields without wiping the admin's unsaved edits.
  const touchedRef = useRef(touched);
  touchedRef.current = touched;

  useEffect(() => {
    const names = new Set(variables.map((v) => v.name));
    setLocalValues((prev) => {
      const next: Record<string, string> = {};
      for (const v of variables) {
        next[v.name] = touchedRef.current.has(v.name) && v.name in prev ? prev[v.name] : v.value;
      }
      return next;
    });
    setLocalErrors((prev) => {
      const next: Record<string, string> = {};
      for (const [name, error] of Object.entries(prev)) {
        if (names.has(name)) next[name] = error;
      }
      return next;
    });
    setTouched((prev) => {
      const next = new Set<string>();
      for (const name of prev) if (names.has(name)) next.add(name);
      return next;
    });
  }, [variables]);

 const updateMutation = useMutation({
 mutationFn: (payload: Record<string, string>) =>
 serversApi.updateVariables(serverId, payload),
 onSuccess: () => {
 notifySuccess(t('tabs.startup.saved'));
 setTouched(new Set());
 },
 onSettled: () => {
 queryClient.invalidateQueries({ queryKey: qk.serverVariables(serverId) });
 queryClient.invalidateQueries({ queryKey: qk.server(serverId) });
 },
 onError: (error: unknown) => {
 // Resolve through the shared helper so a coded backend error is translated
 // and any field details are named, instead of showing a bare sentence.
 const message = getLocalizedErrorMessage(error, t('tabs.startup.saveFailed'));
 const fields = (error as { response?: { data?: { fields?: Record<string, string> } } } | null | undefined)?.response?.data?.fields;
 if (fields) {
 setLocalErrors(fields);
 }
 notifyError(message);
 },
 });

 const hasChanges = useMemo(() => {
 if (variables.length === 0) return false;
 return variables.some((v) => localValues[v.name] !== v.value);
 }, [variables, localValues]);

 const handleChange = (name: string, value: string) => {
 setLocalValues((prev) => ({ ...prev, [name]: value }));
 setTouched((prev) => new Set(prev).add(name));
 // Clear error when user types
 if (localErrors[name]) {
 setLocalErrors((prev) => {
 const next = { ...prev };
 delete next[name];
 return next;
 });
 }
 };

 const handleSave = () => {
 if (variables.length === 0) return;
 const payload: Record<string, string> = {};
 variables.forEach((v) => {
 if (v.name in localValues) {
 payload[v.name] = localValues[v.name];
 }
 });
 updateMutation.mutate(payload);
 };

 const handleReset = () => {
 if (variables.length === 0) return;
 const next: Record<string, string> = {};
 variables.forEach((v) => {
 next[v.name] = v.value;
 });
 setLocalValues(next);
 setLocalErrors({});
 setTouched(new Set());
 };

 const clientValidate = (variable: ServerStartupVariable, value: string): string | null => {
 if (variable.required && value.trim() === '') {
 return t('tabs.startup.validation.required');
 }
 if (variable.input === 'number' && value.trim() !== '' && Number.isNaN(Number(value))) {
 return t('tabs.startup.validation.number');
 }
 for (const rule of variable.rules) {
 const [ruleName, ...rest] = rule.split(':');
 const param = rest.join(':');
 // Laravel semantics: between is a numeric range only for numeric/integer
 // rules; otherwise it validates string length (imported Ptero eggs rely on
 // this — e.g. MC_VERSION 1.21.1 with between:3,15 is a valid string).
 if (ruleName === 'between') {
 const [minStr, maxStr] = param.split(',');
 const min = Number(minStr);
 const max = Number(maxStr);
 if (!Number.isNaN(min) && !Number.isNaN(max) && min <= max) {
 const isNumericRule = variable.rules.includes('numeric') || variable.rules.includes('integer');
 if (isNumericRule) {
 const num = Number(value);
 if (Number.isNaN(num) || num < min || num > max) {
 return t('tabs.startup.validation.between', { min, max });
 }
 } else if (value.length < min || value.length > max) {
 return t('tabs.startup.validation.betweenLength', { min, max });
 }
 }
 }
 if (ruleName === 'regex') {
 try {
 const re = new RegExp(param);
 if (!re.test(value)) {
 return t('tabs.startup.validation.format');
 }
 } catch {
 // ignore invalid regex
 }
 }
 if (ruleName === 'in') {
 const allowed = param.split(',');
 if (!allowed.includes(value)) {
 return t('tabs.startup.validation.oneOf', { values: allowed.join(', ') });
 }
 }
 }
 return null;
 };

 const isDirty = (variable: ServerStartupVariable) =>
 localValues[variable.name] !== variable.value;

 const renderInput = (variable: ServerStartupVariable) => {
 const value = localValues[variable.name] ?? variable.value ?? '';
 const error = localErrors[variable.name] || (touched.has(variable.name) ? clientValidate(variable, value) : null);
 const disabled = !canEdit || isSuspended || updateMutation.isPending;
 const inputClasses =
 'h-7 w-full rounded-sm border bg-background/40 px-2.5 text-mini text-foreground outline-none transition-colors ' +
 (error
 ? 'border-danger/40 focus:border-danger'
 : 'border-border/40 focus:border-primary');

 if (variable.input === 'checkbox') {
 // The backend resolves the pair so an imported egg keeps its 1/0 format
 // (#313); panel-authored templates fall back to true/false.
 const trueValue = variable.trueValue ?? 'true';
 const falseValue = variable.falseValue ?? 'false';
 const checked =
 value === trueValue || value === 'true' || value === '1' || value === 'on';
 return (
 <label className="relative inline-flex cursor-pointer items-center">
 <input
 type="checkbox"
 className="sr-only peer"
 checked={checked}
 onChange={(e) => handleChange(variable.name, e.target.checked ? trueValue : falseValue)}
 disabled={disabled}
 />
 <div className="h-5 w-10 rounded-full bg-surface-3 transition peer-checked:bg-primary dark:bg-surface-2" />
 <div className="pointer-events-none absolute left-0.5 h-4 w-4 rounded-full bg-card shadow transition peer-checked:translate-x-5" />
 </label>
 );
 }

 if (variable.input === 'number') {
 return (
 <input
 type="number"
 className={inputClasses}
 value={value}
 onChange={(e) => handleChange(variable.name, e.target.value)}
 disabled={disabled}
 placeholder={variable.default}
 />
 );
 }

 // text and select fallback
 return (
 <input
 type="text"
 className={inputClasses}
 value={value}
 onChange={(e) => handleChange(variable.name, e.target.value)}
 disabled={disabled}
 placeholder={variable.default}
 />
 );
 };

  return (
    <div>
      <div className="flex items-center justify-between gap-3">
        <SectionHeader icon={Cog} title={t('tabs.startup.title')} />
        {canEdit && !isSuspended && (
          <div className="flex items-center gap-2">
            {hasChanges && (
              <button
                type="button"
                className="flex h-7 items-center gap-1 rounded-sm border border-border/60 px-2.5 text-mini text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground"
                onClick={handleReset}
                disabled={updateMutation.isPending}
              >
                <RotateCcw className="h-3 w-3" />
                {t('common:actions.reset')}
              </button>
            )}
            <button
              type="button"
              className="flex h-7 items-center gap-1 rounded-sm bg-primary px-3 text-mini font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
              onClick={handleSave}
              disabled={!hasChanges || isSuspended || updateMutation.isPending}
            >
              <Save className="h-3 w-3" />
              {updateMutation.isPending ? t('tabs.startup.saving') : t('common:actions.save')}
            </button>
          </div>
        )}
      </div>

      <div className="mt-2">
        {isLoading ? (
          <div className="space-y-2">
            {Array.from({ length: 3 }).map((_, i) => (
              <div key={i} className="h-10 animate-pulse rounded-sm bg-surface-2" />
            ))}
          </div>
        ) : isError && !variablesData ? (
          <div className="flex items-center gap-2 py-3 text-mini text-danger">
            <AlertCircle className="h-4 w-4" />
            {t('tabs.startup.loadFailed')}
          </div>
        ) : variables.length === 0 ? (
          <p className="type-meta py-3">{t('tabs.startup.empty')}</p>
        ) : (
          <div>
            {variables.map((variable) => {
              const value = localValues[variable.name] ?? variable.value ?? '';
              const error = localErrors[variable.name] || (touched.has(variable.name) ? clientValidate(variable, value) : null);
              const changed = isDirty(variable);
              return (
                <div
                  key={variable.name}
                  className={`flex flex-wrap items-center justify-between gap-3 border-b border-border/50 py-2.5 last:border-0 ${
                    error ? 'bg-danger/5' : changed ? 'bg-primary/5' : ''
                  }`}
                >
                  <div className="min-w-[10rem] flex-1">
                    <div className="flex items-center gap-1.5 text-mini font-medium text-foreground">
                      <span className="font-mono text-mini">{variable.name}</span>
                      {variable.required && <span className="text-danger">*</span>}
                      {changed && !error && <CheckCircle2 className="h-3 w-3 text-primary" />}
                    </div>
                    {error && (
                      <p className="mt-0.5 flex items-center gap-1 text-micro text-danger">
                        <AlertCircle className="h-3 w-3" />
                        {error}
                      </p>
                    )}
                  </div>
                  <div className="w-full sm:w-64">{renderInput(variable)}</div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );

}
