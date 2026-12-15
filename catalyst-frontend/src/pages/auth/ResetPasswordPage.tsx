import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { authApi } from '../../services/api/auth';
import { notifyError, notifySuccess } from '../../utils/notify';
import { describeError } from '../../utils/errors';
import { PasswordStrengthMeter } from '../../components/shared/PasswordStrengthMeter';
import { BrandFooter } from '../../components/shared/BrandFooter';
import LanguageSwitcher from '../../components/shared/LanguageSwitcher';
import { reportSystemError } from '../../services/api/systemErrors';
import { usePanelBranding } from '../../hooks/usePanelBranding';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { BracketLabel, StatusLed } from '../../components/deck/primitives';
import FieldError from '../../components/auth/FieldError';
import { showsDemoChrome } from '../../demo/isDemo';

/** One banner recipe shared by every auth card. */
const AUTH_BANNER_CLASS = 'rounded-sm border px-3 py-2.5 text-mini';

function ResetPasswordPage() {
 const { t } = useTranslation('auth');
 const [searchParams] = useSearchParams();
 const token = searchParams.get('token') || '';

 const [password, setPassword] = useState('');
 const [confirmPassword, setConfirmPassword] = useState('');
 const [isLoading, setIsLoading] = useState(false);
 const [isReset, setIsReset] = useState(false);
 const { panelName, logoUrl } = usePanelBranding();

 const {
 data: tokenChecked,
 isLoading: tokenValidating,
 isSuccess: tokenValid,
 isError: tokenValidationError,
 } = useQuery({
 queryKey: ['resetToken', token],
 queryFn: async () => {
 if (!token) throw new Error('No token');
 await authApi.validateResetToken(token);
 return true;
 },
 enabled: Boolean(token),
 retry: false,
 });

 const isValidating = Boolean(token) && tokenValidating;
 const isValid = tokenValid;
 // P0.4 sets isError on a failed background refetch too. Only treat the link as
 // invalid when validation never produced a result (`data`) — otherwise a
 // transient refresh blip would discard an already validated token. `retry: false`
 // above keeps a genuinely invalid token surfacing here.
 const tokenInvalid = Boolean(tokenValidationError) && tokenChecked === undefined;

 // Notify once when token is invalid
 useEffect(() => {
 if (tokenInvalid) {
 notifyError(t('resetPassword.invalidLinkToast'));
 }
 }, [tokenInvalid, t]);

 const handleSubmit = async (e: React.FormEvent) => {
 e.preventDefault();

 if (!password.trim()) {
 notifyError(t('resetPassword.passwordRequired'));
 return;
 }

 if (password.length < 8) {
 notifyError(t('resetPassword.passwordTooShort', { min: 8 }));
 return;
 }

 if (password !== confirmPassword) {
 notifyError(t('resetPassword.passwordMismatch'));
 return;
 }

 setIsLoading(true);
 try {
 await authApi.resetPassword(token, password);
 setIsReset(true);
 notifySuccess(t('resetPassword.successToast'));
 } catch (error: unknown) {
 reportSystemError({
 level: 'error',
 component: 'ResetPasswordPage',
 message: describeError(error),
 stack: error instanceof Error ? error.stack : undefined,
 metadata: { context: 'handleSubmit' },
 });
 notifyError(error);
 } finally {
 setIsLoading(false);
 }
 };

 // The invalid-token branch must win: an errored validate query leaves
 // `tokenValidating` true in this build, which used to spin forever.
 if (isValidating && !tokenInvalid) {
 return (
 <div className="app-shell relative flex min-h-[100dvh] items-center justify-center px-4 font-sans">
 <div className="deck-panel w-full max-w-md">
 <div className="flex flex-col items-center px-3 py-6 text-center">
 <div className="h-6 w-6 animate-spin rounded-full border-2 border-border border-t-primary" />
 <p className="type-meta mt-3">{t('resetPassword.validating')}</p>
 </div>
 </div>
 <BrandFooter />
 </div>
 );
 }

 if (!token || !isValid) {
 return (
 <div className="app-shell relative flex min-h-[100dvh] items-center justify-center px-4 font-sans">
 <div className={`absolute right-4 z-20 ${showsDemoChrome ? 'top-[calc(2rem+1rem)]' : 'top-4'}`}>
 <LanguageSwitcher variant="compact" />
 </div>
 <div className="deck-panel w-full max-w-md">
 <div className="px-3 py-4 sm:px-4">
 <div className="flex items-start gap-2.5">
 <img src={logoUrl} alt={t('logoAlt', { panelName })} className="h-8 w-8 rounded-sm border border-border/70" onError={(e) => { (e.target as HTMLImageElement).src = '/logo.png'; }} />
 <div className="min-w-0">
 <div className="flex items-center gap-1.5">
 <StatusLed tone="alarm" />
 <BracketLabel tone="alarm">{t('status.error', { ns: 'common' })}</BracketLabel>
 </div>
 <h1 className="mt-1 font-display text-lg font-semibold tracking-tight text-foreground">{t('resetPassword.invalidTitle')}</h1>
 <p className="type-meta mt-1">
 {t('resetPassword.invalidDescription')}
 </p>
 </div>
 </div>
 <div className="mt-6">
 <Button asChild size="sm" className="h-8 w-full text-mini">
 <Link to="/forgot-password">{t('resetPassword.requestNew')}</Link>
 </Button>
 </div>
 </div>
 </div>
 <BrandFooter />
 </div>
 );
 }

 return (
 <div className="app-shell relative flex min-h-[100dvh] items-center justify-center px-4 font-sans">
 <div className={`absolute right-4 z-20 ${showsDemoChrome ? 'top-[calc(2rem+1rem)]' : 'top-4'}`}>
 <LanguageSwitcher variant="compact" />
 </div>
 <div className="deck-panel w-full max-w-md">
 <div className="px-3 py-4 sm:px-4">
 <div className="flex items-start gap-2.5">
 <img src={logoUrl} alt={t('logoAlt', { panelName })} className="h-8 w-8 rounded-sm border border-border/70" onError={(e) => { (e.target as HTMLImageElement).src = '/logo.png'; }} />
 <div className="min-w-0">
 <h1 className="font-display text-lg font-semibold tracking-tight text-foreground">{t('resetPassword.title')}</h1>
 <p className="type-meta mt-1">{t('resetPassword.subtitle')}</p>
 </div>
 </div>

 {isReset ? (
 <div className="mt-6 space-y-4">
 <div className={`${AUTH_BANNER_CLASS} border-success/25 bg-success/5 text-success`} role="alert">
 <p className="text-mini text-success">
 {t('resetPassword.success')}
 </p>
 </div>
 <Button asChild size="sm" className="h-8 w-full text-mini">
 <Link to="/login">{t('resetPassword.continueToLogin')}</Link>
 </Button>
 </div>
 ) : (
 <form className="mt-6 space-y-4" onSubmit={handleSubmit}>
 <div className="space-y-2">
 <Label htmlFor="password">{t('resetPassword.newPassword')}</Label>
 <Input
 id="password"
 type="password"
 autoComplete="new-password"
 autoFocus
 placeholder="••••••••"
 value={password}
 onChange={(e) => setPassword(e.target.value)}
 className="h-8 rounded-sm text-mini"
 />
 <PasswordStrengthMeter password={password} />
 </div>

 <div className="space-y-2">
 <Label htmlFor="confirmPassword">{t('resetPassword.confirmPassword')}</Label>
 <Input
 id="confirmPassword"
 type="password"
 autoComplete="new-password"
 placeholder="••••••••"
 value={confirmPassword}
 onChange={(e) => setConfirmPassword(e.target.value)}
 className={`h-8 rounded-sm text-mini${confirmPassword && password !== confirmPassword ? ' border-danger/50' : ''}`}
 aria-invalid={confirmPassword && password !== confirmPassword ? true : undefined}
 aria-describedby={confirmPassword && password !== confirmPassword ? 'confirmPassword-error' : undefined}
 />
 <FieldError id="confirmPassword-error" message={confirmPassword && password !== confirmPassword ? t('resetPassword.passwordMismatch') : null} />
 </div>

 <Button
 type="submit"
 size="sm"
 className="h-8 w-full text-mini"
 disabled={isLoading || (confirmPassword !== '' && password !== confirmPassword)}
 >
 {isLoading ? t('resetPassword.submitting') : t('resetPassword.submit')}
 </Button>

 <div className="text-center">
 <Link
 to="/login"
 className="inline-flex min-h-7 items-center text-mini font-medium text-primary transition-colors hover:text-primary/80"
 >
 {t('resetPassword.backToLogin')}
 </Link>
 </div>
 </form>
 )}
 </div>
 </div>
 <BrandFooter />
 </div>
 );
}

export default ResetPasswordPage;
