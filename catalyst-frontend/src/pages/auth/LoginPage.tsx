import { type BaseSyntheticEvent, useEffect, useMemo, useRef, useState } from 'react';
import { useForm, Controller } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router';
import { useTranslation } from 'react-i18next';
import { useAuthStore } from '../../stores/authStore';

import { authApi } from '../../services/api/auth';
import type { PluginOauthProvider } from '../../services/api/auth';
import { profileApi } from '../../services/api/profile';
import type { LoginSchema } from '../../validators/auth';
import { createLoginSchema } from '../../validators/auth';
import { authClient } from '../../services/authClient';
import { reportSystemError } from '../../services/api/systemErrors';
import { notifyError, notifySuccess } from '../../utils/notify';
import { getApiErrorCode, getLocalizedErrorMessage } from '../../i18n/api-errors';
import { describeError } from '../../utils/errors';
import { useThemeStore } from '../../stores/themeStore';
import { usePanelBranding } from '../../hooks/usePanelBranding';
import { useSetupStatus } from '../../hooks/useSetupStatus';
import { BrandFooter } from '../../components/shared/BrandFooter';
import LanguageSwitcher from '../../components/shared/LanguageSwitcher';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';
import {
 Dialog,
 DialogBody,
 DialogContent,
 DialogHeader,
 DialogTitle,
 DialogDescription,
} from '@/components/ui/dialog';
import FieldError from '../../components/auth/FieldError';
import { showsDemoChrome } from '../../demo/isDemo';

/** One banner recipe shared by every auth card. */
const AUTH_BANNER_CLASS = 'rounded-sm border px-3 py-2.5 text-mini';

function LoginPage() {
 const { t } = useTranslation(['auth', 'validation']);
 const navigate = useNavigate();
 const login = useAuthStore((s) => s.login);
 const verifyTwoFactor = useAuthStore((s) => s.verifyTwoFactor);
 const isLoading = useAuthStore((s) => s.isLoading);
 const error = useAuthStore((s) => s.error);
 const setSession = useAuthStore((s) => s.setSession);
 const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
 const isReady = useAuthStore((s) => s.isReady);
 const [authStep, setAuthStep] = useState<'passkey' | 'totp' | null>(null);
 const [passkeySubmitting, setPasskeySubmitting] = useState(false);
 const [allowPasskeyFallback, setAllowPasskeyFallback] = useState(false);
 const [totpCode, setTotpCode] = useState('');
 const [totpTrustDevice, setTotpTrustDevice] = useState(false);
 const [totpSubmitting, setTotpSubmitting] = useState(false);
 const [totpError, setTotpError] = useState<string | null>(null);
 const [verificationEmail, setVerificationEmail] = useState<string | null>(null);
 const [resendingVerification, setResendingVerification] = useState(false);
 const loginSchema = useMemo(() => createLoginSchema(t), [t]);
 const {
 register,
 handleSubmit,
 control,
 formState: { errors },
 } = useForm<LoginSchema>({
 resolver: zodResolver(loginSchema),
 });


 const location = useLocation();
 const [searchParams] = useSearchParams();
 const ssoError = searchParams.get('error');
 const ssoProvider = searchParams.get('provider');
 const oauthError = searchParams.get('oauthError');
 const oauthProviderLabel = searchParams.get('providerLabel');
 const [pluginProviders, setPluginProviders] = useState<PluginOauthProvider[]>([]);
 const from = (location.state as { from?: { pathname?: string } } | undefined)?.from?.pathname;
 const fromSetup = Boolean(
 (location.state as { fromSetup?: boolean } | undefined)?.fromSetup,
 );
 const { setupRequired, isLoading: isSetupLoading } = useSetupStatus();

 // Redirect away from /login if already authenticated.
 // Only triggers once isReady is true (after init() completes) to avoid
 // racing with the initial session check. The ref prevents re-triggering
 // on every re-render.
 const redirectedRef = useRef(false);
 useEffect(() => {
 if (isAuthenticated && isReady && !redirectedRef.current) {
 redirectedRef.current = true;
 navigate(from || '/servers', { replace: true });
 }
 }, [isAuthenticated, isReady, from, navigate]);

 // Fresh install: no accounts yet. If the user lands on /login (bookmark,
 // 401 bounce before setup status settled, etc.) send them to the OOBE
 // wizard — unless they just finished setup and cookie auto-login failed.
 useEffect(() => {
 if (isSetupLoading || isAuthenticated || fromSetup) return;
 if (setupRequired) {
 navigate('/setup', { replace: true });
 }
 }, [isSetupLoading, isAuthenticated, fromSetup, setupRequired, navigate]);

 // Plugin-provided sign-in providers (Discord OAuth etc.) — public endpoint,
 // so buttons render before any session exists. Failures are silent: the
 // password form is always the primary path.
 useEffect(() => {
  let active = true;
  authApi
    .getOAuthProviders()
    .then((providers) => {
      if (active) setPluginProviders(providers);
    })
    .catch(() => {});
  return () => {
    active = false;
  };
 }, []);

 const handlePluginProvider = (provider: PluginOauthProvider) => {
  const target = from || '/servers';
  window.location.href = `${provider.authorizeUrl}?redirect=${encodeURIComponent(target)}`;
 };

 const syncPasskeySession = async () => {
 try {
 const { user } = await authApi.refresh();
 setSession({ user });
 return true;
 } catch (err) {
 reportSystemError({
 level: 'error',
 component: 'LoginPage',
 message: describeError(err),
 stack: err instanceof Error ? err.stack : undefined,
 metadata: { context: 'syncPasskeySession' },
 });
 return false;
 }
 };

 const applyPasskeySession = async (data?: any, _tokenOverride?: string | null) => {
 // Cookie-based auth: HttpOnly cookies are set by the backend.
 // No need to store tokens in localStorage/sessionStorage.
 if (data?.user) {
 setSession({ user: data.user });
 useAuthStore.setState({ isAuthenticated: true });
 await syncPasskeySession();
 return true;
 }

 return syncPasskeySession();
 };

 const onSubmit = async (values: LoginSchema, fallbackOverride?: boolean | BaseSyntheticEvent) => {
 setVerificationEmail(null);
 const allowFallback =
 typeof fallbackOverride === 'boolean' ? fallbackOverride : allowPasskeyFallback;
 try {
 if (!values.email || !values.password) {
 setAuthStep('passkey');
 return;
 }
 localStorage.setItem('catalyst-remember-me', values.rememberMe ? 'true' : 'false');
 await login({ ...values, allowPasskeyFallback: Boolean(allowFallback) });
 setTimeout(() => navigate(from || '/servers'), 100);
 } catch (err) {
 reportSystemError({
 level: 'error',
 component: 'LoginPage',
 message: describeError(err),
 stack: err instanceof Error ? err.stack : undefined,
 metadata: { context: 'onSubmit' },
 });
 const errorCode = getApiErrorCode(err);
 if (errorCode === 'PASSKEY_REQUIRED') {
 setAuthStep('passkey');
 return;
 }
 if (errorCode === 'TWO_FACTOR_REQUIRED') {
 setTotpError(null);
 setAuthStep('totp');
 return;
 }
 if (errorCode === 'EMAIL_VERIFICATION_REQUIRED') {
 setVerificationEmail(values.email);
 return;
 }
 }
 };

 const handleResendVerification = async () => {
 if (!verificationEmail) return;
 setResendingVerification(true);
 try {
 await profileApi.resendVerification(verificationEmail);
 notifySuccess(t('login.verificationEmailSent'));
 } catch (err) {
 notifyError(err);
 } finally {
 setResendingVerification(false);
 }
 };

 const handlePasskeySignIn = async () => {
 try {
 setPasskeySubmitting(true);
 await authClient.signIn.passkey({
 fetchOptions: {
 onError(context) {
 if (context.error?.code === 'AUTH_CANCELLED' || context.error?.name === 'AbortError')
 return;
 // Handle account lockout/banned errors from the before hook
 if (context.error?.code === 'ACCOUNT_LOCKED') {
 notifyError(t('passkey.accountLocked'));
 return;
 }
 if (context.error?.code === 'ACCOUNT_BANNED') {
 notifyError(t('passkey.accountBanned'));
 return;
 }
 notifyError(context.error ?? t('passkey.failed'));
 },
 onSuccess(context) {
 const token = context.response?.headers?.get?.('set-auth-token') || null;
 void applyPasskeySession(context.data, token).then(() => {
 setAuthStep(null);
 setTimeout(() => navigate(from || '/servers'), 100);
 });
 },
 },
 });
 } catch (err: unknown) {
 reportSystemError({
 level: 'error',
 component: 'LoginPage',
 message: describeError(err),
 stack: err instanceof Error ? err.stack : undefined,
 metadata: { context: 'handlePasskeySignIn' },
 });
 const error = err as { name?: string };
 if (error?.name === 'AbortError') {
 setAuthStep('passkey');
 return;
 }
 notifyError(t('passkey.failed'));
 } finally {
 setPasskeySubmitting(false);
 }
 };

 const handleProvider = async (providerId: 'whmcs' | 'paymenter') => {
 try {
 await authApi.signInWithProvider(providerId);
 } catch (err) {
 reportSystemError({
 level: 'error',
 component: 'LoginPage',
 message: describeError(err),
 stack: err instanceof Error ? err.stack : undefined,
 metadata: { context: 'handleProvider' },
 });
 return;
 }
 };

 const authProviders = useThemeStore((s) => s.themeSettings?.authProviders);
 const showWhmcs = authProviders?.whmcs ?? false;
 const showPaymenter = authProviders?.paymenter ?? false;
 const { panelName, logoUrl } = usePanelBranding();

 const handleTotpSubmit = async () => {
 if (!totpCode) {
 setTotpError(t('twoFactor.codeRequired'));
 return;
 }
 setTotpSubmitting(true);
 setTotpError(null);
 try {
 await verifyTwoFactor({ code: totpCode, trustDevice: totpTrustDevice });
 setAuthStep(null);
 setTotpCode('');
 setTotpTrustDevice(false);
 setTimeout(() => navigate(from || '/servers'), 100);
 } catch (err: unknown) {
 reportSystemError({
 level: 'error',
 component: 'LoginPage',
 message: describeError(err),
 stack: err instanceof Error ? err.stack : undefined,
 metadata: { context: 'handleTotpSubmit' },
 });
 setTotpError(getLocalizedErrorMessage(err));
 } finally {
 setTotpSubmitting(false);
 }
 };

 return (
 <div className="app-shell relative flex min-h-[100dvh] items-center justify-center px-4 font-sans">
 <div className={`absolute right-4 z-20 ${showsDemoChrome ? 'top-[calc(2rem+1rem)]' : 'top-4'}`}>
 <LanguageSwitcher variant="compact" />
 </div>
 <div className="deck-panel w-full max-w-md">
        <div className="px-3 py-4 sm:px-4">
          <div className="flex items-start gap-2.5">
            <img
              src={logoUrl}
              alt={t('logoAlt', { panelName })}
              className="h-8 w-8 rounded-sm border border-border/70"
              onError={(e) => {
                (e.target as HTMLImageElement).src = '/logo.png';
              }}
            />
            <div className="min-w-0">
              <h1 className="font-display text-lg font-semibold tracking-tight text-foreground">{t('login.title')}</h1>
              <p className="type-meta mt-1">{t('login.subtitle', { panelName })}</p>
            </div>
          </div>

 {verificationEmail && !authStep && (
 <div role="alert" className={`mt-4 space-y-1 ${AUTH_BANNER_CLASS} border-danger/25 bg-danger/5 text-danger`}>
 <p>{t('login.emailVerificationRequired')}</p>
 <button
 type="button"
 className="min-h-7 text-mini font-medium underline underline-offset-4 transition-colors hover:text-danger/80 disabled:cursor-not-allowed disabled:opacity-60"
 onClick={handleResendVerification}
 disabled={resendingVerification}
 >
 {resendingVerification ? t('login.resendingVerification') : t('login.resendVerification')}
 </button>
 </div>
 )}

 {error && !authStep && !verificationEmail && (
 <div role="alert" className={`mt-4 ${AUTH_BANNER_CLASS} border-danger/25 bg-danger/5 text-danger`}>{error}</div>
 )}

 {ssoError === 'login_required' && !authStep && (
 <div role="alert" className={`mt-4 ${AUTH_BANNER_CLASS} border-info/40 bg-info/5 text-foreground`}>
 {t('sso.loginRequired', {
 provider: ssoProvider === 'whmcs' ? 'WHMCS' : 'Paymenter',
 action:
 ssoProvider === 'whmcs'
 ? t('sso.continueWithWhmcs')
 : t('sso.continueWithPaymenter'),
 })}
 </div>
 )}

 {oauthError && !authStep && (
 <div role="alert" className={`mt-4 ${AUTH_BANNER_CLASS} border-danger/25 bg-danger/5 text-danger`}>
  {oauthProviderLabel
  ? t('sso.oauthFailed', { provider: oauthProviderLabel })
  : t('sso.oauthFailedNoProvider')}
  {oauthError !== 'failed' ? ` (${oauthError})` : ''}
 </div>
 )}

 <form className="mt-6 space-y-4" noValidate onSubmit={handleSubmit(onSubmit)}>
 <div className="space-y-2">
 <Label htmlFor="email">{t('fields.email')}</Label>
 <Input
 id="email"
 type="email"
 autoComplete="username webauthn"
 autoFocus
 placeholder={t('fields.emailPlaceholder')}
 className={`h-8 rounded-sm text-mini${errors.email ? ' border-danger/50' : ''}`}
 aria-invalid={errors.email ? true : undefined}
 aria-describedby={errors.email ? 'email-error' : undefined}
 {...register('email')}
 />
 <FieldError id="email-error" message={errors.email?.message} />
 </div>

 <div className="space-y-2">
 <div className="flex items-center justify-between">
 <Label htmlFor="password">{t('fields.password')}</Label>
 <Link
 to="/forgot-password"
 className="inline-flex min-h-7 items-center text-mini font-medium text-primary transition-colors hover:text-primary/80"
 >
 {t('login.forgotPassword')}
 </Link>
 </div>
 <Input
 id="password"
 type="password"
 autoComplete="current-password webauthn"
 placeholder="••••••••"
 className={`h-8 rounded-sm text-mini${errors.password ? ' border-danger/50' : ''}`}
 aria-invalid={errors.password ? true : undefined}
 aria-describedby={errors.password ? 'password-error' : undefined}
 {...register('password')}
 />
 <FieldError id="password-error" message={errors.password?.message} />
 </div>

 <Button
 type="submit"
 size="sm"
 className="h-8 w-full text-mini"
 disabled={isLoading || authStep === 'passkey'}
 >
 {isLoading ? t('login.submitting') : t('login.submit')}
 </Button>

 <div className="flex items-center gap-2">
 <Controller
 name="rememberMe"
 control={control}
 render={({ field }) => (
 <Checkbox
 id="rememberMe"
 checked={field.value}
 onCheckedChange={field.onChange}
 />
 )}
 />
 <Label htmlFor="rememberMe" className="text-mini font-normal">
 {t('login.rememberMe')}
 </Label>
 </div>
 </form>

 <div className="mt-4">
 <Button
 variant="outline"
 size="sm"
 className="h-8 w-full text-mini"
 onClick={handlePasskeySignIn}
 disabled={passkeySubmitting}
 >
 {passkeySubmitting ? t('passkey.waiting') : t('passkey.signIn')}
 </Button>
 </div>

 {(showWhmcs || showPaymenter) && (
 <div className="mt-6 space-y-2">
 {showWhmcs && (
 <Button variant="outline" size="sm" className="h-8 w-full text-mini" onClick={() => handleProvider('whmcs')}>
 {t('sso.continueWithWhmcs')}
 </Button>
 )}
 {showPaymenter && (
 <Button
 variant="outline"
 size="sm"
 className="h-8 w-full text-mini"
 onClick={() => handleProvider('paymenter')}
 >
 {t('sso.continueWithPaymenter')}
 </Button>
 )}
 </div>
 )}

 {pluginProviders.length > 0 && (
 <div className="mt-4 space-y-2">
 {pluginProviders.map((provider) => (
 <Button
 key={`${provider.plugin}:${provider.id}`}
 variant="outline"
 size="sm"
 className="h-8 w-full text-mini"
 onClick={() => handlePluginProvider(provider)}
 >
 {t('sso.continueWithProvider', { provider: provider.label })}
 </Button>
 ))}
 </div>
 )}
 </div>
 </div>
 <Dialog open={authStep === 'passkey'} onOpenChange={() => setAuthStep(null)}>
 <DialogContent size="sm">
 <DialogHeader>
 <DialogTitle>{t('passkey.dialogTitle')}</DialogTitle>
 <DialogDescription>
 {t('passkey.dialogDescription')}
 </DialogDescription>
 </DialogHeader>
 <DialogBody className="space-y-3">
 <Button size="sm" className="h-8 w-full text-mini" onClick={handlePasskeySignIn} disabled={passkeySubmitting}>
 {passkeySubmitting ? t('passkey.waiting') : t('passkey.use')}
 </Button>
 <Button
 variant="ghost"
 size="sm"
 className="h-8 w-full text-mini"
 onClick={() => {
 setAllowPasskeyFallback(true);
 void handleSubmit((values) =>
 onSubmit({ ...values, allowPasskeyFallback: true }, true),
 )();
 }}
 disabled={passkeySubmitting}
 >
 {t('passkey.useAnotherWay')}
 </Button>
 </DialogBody>
 </DialogContent>
 </Dialog>
 <Dialog open={authStep === 'totp'} onOpenChange={() => setAuthStep(null)}>
 <DialogContent size="sm">
 <DialogHeader>
 <DialogTitle>{t('twoFactor.dialogTitle')}</DialogTitle>
 <DialogDescription>
 {t('twoFactor.dialogDescription')}
 </DialogDescription>
 </DialogHeader>
 <DialogBody className="space-y-3">
 {totpError && (
 <div role="alert" className={`${AUTH_BANNER_CLASS} border-danger/25 bg-danger/5 text-danger`}>
 {totpError}
 </div>
 )}
 <Label htmlFor="totp-code">{t('twoFactor.dialogTitle')}</Label>
 <Input
 id="totp-code"
 type="text"
 inputMode="numeric"
 autoComplete="one-time-code"
 value={totpCode}
 onChange={(e) => setTotpCode(e.target.value)}
 placeholder="123456"
 className="h-8 rounded-sm text-mini"
 />
 <div className="flex items-center gap-2">
 <Checkbox
 id="trustDevice"
 checked={totpTrustDevice}
 onCheckedChange={(checked) => setTotpTrustDevice(checked as boolean)}
 />
 <Label htmlFor="trustDevice" className="text-mini font-normal">
 {t('twoFactor.trustDevice')}
 </Label>
 </div>
 <Button size="sm" className="h-8 w-full text-mini" onClick={handleTotpSubmit} disabled={totpSubmitting}>
 {totpSubmitting ? t('twoFactor.verifying') : t('twoFactor.verify')}
 </Button>
 </DialogBody>
 </DialogContent>
 </Dialog>
 <BrandFooter />
 </div>
 );
}

export default LoginPage;
