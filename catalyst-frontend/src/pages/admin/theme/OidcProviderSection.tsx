/**
 * F23 — extracted from ThemeSettingsPage (was ~2,100 lines): the OIDC / SSO
 * provider configuration card and its input field helper. Self-contained
 * (own query + mutation) so the page no longer owns this state.
 */
import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation } from '@tanstack/react-query';
import { Save } from 'lucide-react';
import { qk } from '@/lib/queryKeys';
import { queryClient } from '@/lib/queryClient';
import { toast } from 'sonner';
import { useOidcConfig } from '../../../hooks/useAdmin';
import { adminApi } from '../../../services/api/admin';
import { notifyError } from '../../../utils/notify';

// ─── OIDC Provider Section ───

// Stable empty default — inline `= {}` creates a new object every render and
// trips the React 19 "adjust state when props change" sync into an infinite loop.
const EMPTY_OIDC_CONFIGS: Record<
 string,
 { clientId: string; clientSecret: string; discoveryUrl: string; source: string }
> = {};
function OidcProviderSection() {
 const { t } = useTranslation('admin-system');
 const { data: serverConfigs = EMPTY_OIDC_CONFIGS, isLoading } = useOidcConfig();
 const [configs, setConfigs] = useState<
 Record<string, { clientId: string; clientSecret: string; discoveryUrl: string; source: string }>
 >({});

 // Same remount rule as the main form below: start the tracker as undefined
 // so a cached-but-unchanged `serverConfigs` reference still syncs on mount.
 const [prevServerConfigs, setPrevServerConfigs] = useState<typeof serverConfigs | undefined>(undefined);
 if (serverConfigs !== prevServerConfigs) {
 const initial = prevServerConfigs === undefined;
 // Only adopt a refetched serverConfigs when the admin has no unsaved OIDC
 // edits; otherwise a background refetch silently resets the form (F20).
 const localDirty =
   !initial && JSON.stringify(configs) !== JSON.stringify(prevServerConfigs);
 setPrevServerConfigs(serverConfigs);
 if ((initial || !localDirty) && Object.keys(serverConfigs).length > 0) {
 setConfigs(serverConfigs);
 }
 }

 const updateField = (provider: string, field: string, value: string) => {
 setConfigs((prev) => ({
 ...prev,
 [provider]: { ...prev[provider], [field]: value },
 }));
 };

 const oidcMutation = useMutation({
 mutationFn: (localConfigs: typeof configs) => adminApi.updateOidcConfig(localConfigs),
 onSuccess: () => {
 toast.success(t('theme.toastOauthSaved'));
 },
 onSettled: () => {
 // OIDC config is a separate endpoint; invalidating adminThemeSettings here
 // refetched the page's settings and wiped unsaved theme edits (audit F20).
 queryClient.invalidateQueries({ queryKey: qk.adminOidcConfig() });
 },
 onError: (err: unknown) => {
 notifyError(err);
 },
 });

 if (isLoading) {
 return (
 <div className="flex items-center gap-2 py-4 text-mini text-muted-foreground">
 <div className="h-4 w-4 animate-spin rounded-full border-2 border-border border-t-transparent" />
 {t('theme.oauthLoading')}
 </div>
 );
 }

 return (
 <div className="space-y-6">
 {(['paymenter', 'whmcs'] as const).map((provider) => {
 const cfg = configs[provider] || {
 clientId: '',
 clientSecret: '',
 discoveryUrl: '',
 source: 'none',
 };
 const isConfigured = cfg.source !== 'none';

 return (
 <div key={provider} className="space-y-3">
 <div className="flex items-center gap-2">
 <span className="text-sm font-semibold text-foreground">
 {provider.charAt(0).toUpperCase() + provider.slice(1)}
 </span>
 <span
 className={`rounded-sm border px-2 py-0.5 text-micro font-medium ${
 isConfigured
 ? 'border-success/30 bg-success/10 text-success'
 : 'border-border/60 bg-surface-2 text-foreground/80'
 }`}
 >
 {isConfigured ? t('theme.configured', { source: cfg.source }) : t('theme.notConfigured')}
 </span>
 </div>

 <div className="grid gap-3 sm:grid-cols-3">
 <InputField
 label={t('theme.clientId')}
 value={cfg.clientId}
 onChange={(v) => updateField(provider, 'clientId', v)}
 placeholder={`${provider.toUpperCase()}_OIDC_CLIENT_ID`}
 />
 <div>
 <InputField
 label={t('theme.clientSecret')}
 type="password"
 value={cfg.clientSecret}
 onChange={(v) => updateField(provider, 'clientSecret', v)}
 placeholder={
 cfg.clientSecret
 ? t('theme.clientSecretPlaceholder')
 : `${provider.toUpperCase()}_OIDC_CLIENT_SECRET`
 }
 />
 {cfg.source === 'database' && cfg.clientSecret && (
 <p className="mt-1 text-micro text-muted-foreground">
 {t('theme.clientSecretMasked')}
 </p>
 )}
 </div>
 <InputField
 label={t('theme.discoveryUrl')}
 type="url"
 value={cfg.discoveryUrl}
 onChange={(v) => updateField(provider, 'discoveryUrl', v)}
 placeholder="https://example.com/.well-known/openid-configuration"
 />
 </div>
 </div>
 );
 })}

 <div className="flex items-center gap-3">
 <button
 type="button"
 onClick={() => oidcMutation.mutate(configs)}
 disabled={oidcMutation.isPending}
 className="inline-flex h-8 items-center gap-2 rounded-sm bg-primary px-3 text-mini font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
 >
 {oidcMutation.isPending ? (
 <>
 <div className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
 {t('saving')}
 </>
 ) : (
 <>
 <Save className="h-3.5 w-3.5" />
 {t('theme.saveOAuthConfig')}
 </>
 )}
 </button>
 <p className="text-micro text-muted-foreground">
 {t('theme.oauthEnvOverride')}
 </p>
 </div>
 </div>
 );
}

function InputField({
 label,
 value,
 onChange,
 placeholder,
 type = 'text',
}: {
 label: string;
 value: string;
 onChange: (v: string) => void;
 placeholder?: string;
 type?: string;
}) {
 const id = useId();
 return (
 <div>
 <label htmlFor={id} className="type-overline mb-1 block">{label}</label>
 <input
 id={id}
 type={type}
 value={value}
 onChange={(e) => onChange(e.target.value)}
 placeholder={placeholder}
 className="w-full h-8 rounded-sm border border-border/40 bg-card px-3 text-mini text-foreground placeholder:text-muted-foreground transition-colors focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
 />
 </div>
 );
}

export default OidcProviderSection;
