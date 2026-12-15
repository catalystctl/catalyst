import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { qk } from '../lib/queryKeys';
import { useLocation, useNavigate, useParams, Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { serversApi } from '../services/api/servers';
import { notifyError, notifySuccess } from '../utils/notify';
import { useAuthStore } from '../stores/authStore';
import { reportSystemError } from '../services/api/systemErrors';
import { getApiErrorCode, getLocalizedErrorMessage } from '../i18n/api-errors';
import type { ServerInvitePreview } from '../types/server';
import ServerTabCard from '../components/servers/tabs/ServerTabCard';
import TabEmptyState from '../components/servers/tabs/TabEmptyState';
import TabLoadingState from '../components/servers/tabs/TabLoadingState';
import { BracketLabel } from '../components/deck/primitives';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

/** Server + granted permissions from the invite preview, shown on every branch. */
function InviteSummary({ preview }: { preview: ServerInvitePreview | undefined }) {
  const { t } = useTranslation('auth');
  if (!preview) return null;
  return (
    <div className="rounded-sm border border-border/50 px-3 py-2">
      <div className="type-overline">{t('invite.serverLabel')}</div>
      <div className="font-display text-data font-semibold tracking-tight text-foreground">
        {preview.serverName}
      </div>
      <div className="type-overline mt-2">{t('invite.permissions')}</div>
      <div className="font-mono text-micro tabular-nums text-muted-foreground">
        {preview.permissions.join(', ')}
      </div>
    </div>
  );
}

function InvitesPage() {
  const { t } = useTranslation('auth');
  const { token } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const user = useAuthStore((s) => s.user);
  const setSession = useAuthStore((s) => s.setSession);
  const logout = useAuthStore((s) => s.logout);
  const queryClient = useQueryClient();
  const [accepted, setAccepted] = useState(false);
  // The invited email gained an account after the preview loaded — the
  // register branch reroutes to the sign-in card.
  const [accountExists, setAccountExists] = useState(false);
  // The session stopped matching the invited email (account switch or stale
  // preview) — the accept branch reroutes to the wrong-account card.
  const [accountMismatch, setAccountMismatch] = useState(false);
  // Registered successfully but email verification is pending: better-auth
  // hands out no session then, so the invitee verifies and signs in.
  const [needsVerification, setNeedsVerification] = useState<{ mailConfigured: boolean } | null>(null);
  const [isSigningOut, setIsSigningOut] = useState(false);
  const {
    data: invitePreview,
    isLoading: isPreviewLoading,
    isError: isPreviewError,
    error: previewError,
  } = useQuery<ServerInvitePreview>({
    queryKey: qk.invitePreview(token ?? ''),
    queryFn: async () => {
      const response = await serversApi.previewInvite(token ?? '');
      return response.data;
    },
    enabled: Boolean(token),
    staleTime: 60_000,
    // An unusable token should surface as the invalid-invite state promptly
    // rather than sitting in the preview spinner through retry backoff.
    retry: false,
  });
  const [registerUsername, setRegisterUsername] = useState('');
  const [prevEmail, setPrevEmail] = useState(invitePreview?.email);
  if (invitePreview?.email && invitePreview.email !== prevEmail) {
    setPrevEmail(invitePreview.email);
    setRegisterUsername((current) => current || invitePreview.email.split('@')[0]);
  }
  const [registerPassword, setRegisterPassword] = useState('');

  const invitedEmail = invitePreview?.email;
  // Invite acceptance is email-bound: the server re-checks it, but knowing it
  // up front routes the invitee to the right flow instead of a 403 dead end.
  const emailMatches = useMemo(
    () =>
      Boolean(invitedEmail && user?.email) &&
      invitedEmail!.toLowerCase() === user!.email.toLowerCase(),
    [invitedEmail, user?.email],
  );

  const acceptMutation = useMutation({
    mutationFn: () => serversApi.acceptInvite(token ?? ''),
    onSuccess: () => {
      setAccepted(true);
      notifySuccess(t('invite.acceptedToast'));
      // The invite is consumed: drop the cached "pending" preview so a
      // revisit refetches instead of re-offering a dead accept button.
      queryClient.removeQueries({ queryKey: qk.invitePreview(token ?? '') });
      navigate('/servers');
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: qk.servers() });
    },
    onError: (error: unknown) => {
      if (getApiErrorCode(error) === 'INVITE_NOT_VALID_FOR_ACCOUNT') {
        setAccountMismatch(true);
        queryClient.invalidateQueries({ queryKey: qk.invitePreview(token ?? '') });
      }
      notifyError(error);
    },
  });

  const registerMutation = useMutation({
    mutationFn: async () => {
      if (!token) {
        reportSystemError({ level: 'error', component: 'InvitesPage', message: 'Missing invite token', metadata: { context: 'register mutation' } });
        throw new Error('Missing invite token');
      }
      const response = await serversApi.registerInvite({
        token,
        username: registerUsername.trim(),
        password: registerPassword,
      });
      return response;
    },
    onSuccess: (response: any) => {
      const data = response?.data;
      notifySuccess(t('invite.accountCreatedToast'));
      if (data?.token && data?.userId) {
        // A session cookie was set with the response — sign straight in.
        setSession({
          user: {
            id: data.userId,
            email: data.email,
            username: data.username,
            role: 'user',
            permissions: data.permissions ?? [],
          },
        });
        navigate('/servers');
        return;
      }
      // No session handed over: better-auth withholds sign-in until the email
      // is verified. Faking a session here would 401-bounce the invitee.
      if (data?.emailVerificationRequired) {
        setNeedsVerification({ mailConfigured: Boolean(data.mailConfigured) });
      } else {
        setAccountExists(true);
      }
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: qk.servers() });
    },
    onError: (error: unknown) => {
      if (getApiErrorCode(error) === 'INVITE_EMAIL_HAS_ACCOUNT') {
        // The preview said "no account" but one exists now (or the preview
        // came from an older backend): offer sign-in instead of a dead end.
        setAccountExists(true);
        queryClient.invalidateQueries({ queryKey: qk.invitePreview(token ?? '') });
      }
      notifyError(error);
    },
  });

  const canRegister = useMemo(
    () => registerUsername.trim().length >= 3 && registerPassword.length >= 8,
    [registerPassword, registerUsername],
  );

  /** Deck header — bracket label + display title, no card frame. */
  const header = (description: string) => (
    <header className="flex min-w-0 flex-col gap-1">
      <BracketLabel>{t('invite.serverLabel')}</BracketLabel>
      <h1 className="font-display text-lg font-semibold leading-none tracking-tight text-foreground">
        {t('invite.title')}
      </h1>
      <p className="type-meta">{description}</p>
    </header>
  );

  // P0.4: an error with a cached preview means a background refresh failed, not
  // that the invite is unusable — only treat it as invalid when nothing loaded.
  const isPreviewUnusable = isPreviewError && invitePreview === undefined;

  const handleSignOut = async () => {
    setIsSigningOut(true);
    try {
      // Stay on the invite page: after the session clears it re-renders into
      // the sign-in or create-account branch for the invited email.
      await logout({ stay: true });
    } finally {
      setIsSigningOut(false);
    }
  };

  if (!isAuthenticated) {
    if (!token || isPreviewUnusable) {
      return (
        <div className="mx-auto w-full max-w-lg space-y-3">
          {header(t('invite.registerDescription'))}
          <ServerTabCard>
            <TabEmptyState
              title={getLocalizedErrorMessage(previewError, 'INVITE_NOT_FOUND')}
              action={
                <Button asChild variant="outline" size="sm" className="h-8 text-mini">
                  <Link to="/login">{t('invite.signInInstead')}</Link>
                </Button>
              }
            />
          </ServerTabCard>
        </div>
      );
    }

    if (isPreviewLoading) {
      return (
        <div className="mx-auto w-full max-w-lg space-y-3">
          {header(t('invite.registerDescription'))}
          <ServerTabCard>
            <TabLoadingState rows={3} />
          </ServerTabCard>
        </div>
      );
    }

    // Registration succeeded but the account awaits email verification —
    // tell the invitee what to do next instead of dropping them cold.
    if (needsVerification) {
      return (
        <div className="mx-auto w-full max-w-lg space-y-3">
          {header(
            needsVerification.mailConfigured
              ? t('invite.verifyEmailDescription', { email: invitedEmail ?? '' })
              : t('invite.verifyEmailAdminDescription'),
          )}
          <ServerTabCard>
            <InviteSummary preview={invitePreview} />
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                className="h-8 rounded-sm bg-primary px-3 text-mini font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-60"
                onClick={() => navigate('/login', { state: { from: location } })}
              >
                {t('invite.signIn')}
              </button>
            </div>
          </ServerTabCard>
        </div>
      );
    }

    // The invited email already has an account — creating another one is
    // impossible, so route straight to sign-in.
    if (accountExists || invitePreview?.hasAccount) {
      return (
        <div className="mx-auto w-full max-w-lg space-y-3">
          {header(t('invite.signInDescription', { email: invitedEmail ?? '' }))}
          <ServerTabCard>
            <InviteSummary preview={invitePreview} />
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                className="h-8 rounded-sm bg-primary px-3 text-mini font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-60"
                onClick={() => navigate('/login', { state: { from: location } })}
              >
                {t('invite.signInToAccept')}
              </button>
            </div>
          </ServerTabCard>
        </div>
      );
    }

    return (
      <div className="mx-auto w-full max-w-lg space-y-3">
        {header(t('invite.registerDescription'))}
        <ServerTabCard>
          <InviteSummary preview={invitePreview} />
          <div className="mt-3 space-y-3">
            <div className="space-y-2">
              <Label htmlFor="invite-email">{t('fields.email')}</Label>
              <Input
                id="invite-email"
                className="h-8 bg-background/40 text-mini"
                value={invitePreview?.email ?? ''}
                placeholder={t('invite.emailPlaceholder')}
                disabled
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="invite-username">{t('fields.username')}</Label>
              <Input
                id="invite-username"
                className="h-8 bg-background/40 text-mini"
                value={registerUsername}
                onChange={(event) => setRegisterUsername(event.target.value)}
                placeholder={t('fields.usernamePlaceholder')}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="invite-password">{t('fields.password')}</Label>
              <Input
                id="invite-password"
                type="password"
                autoComplete="new-password"
                className="h-8 bg-background/40 text-mini"
                value={registerPassword}
                onChange={(event) => setRegisterPassword(event.target.value)}
                placeholder="••••••••"
              />
            </div>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              className="h-8 rounded-sm bg-primary px-3 text-mini font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-60"
              onClick={() => registerMutation.mutate()}
              disabled={!canRegister || registerMutation.isPending}
            >
              {t('invite.createAccount')}
            </button>
            <button
              className="h-8 rounded-sm border border-border/60 px-3 text-mini font-medium text-muted-foreground transition-colors hover:border-border hover:text-foreground"
              onClick={() => navigate('/login', { state: { from: location } })}
            >
              {t('invite.signInInstead')}
            </button>
          </div>
        </ServerTabCard>
      </div>
    );
  }

  const wrongAccount = accountMismatch || (Boolean(invitedEmail) && !emailMatches);

  return (
    <div className="mx-auto w-full max-w-lg space-y-3">
      {wrongAccount
        ? header(
            t('invite.wrongAccountDescription', {
              inviteEmail: invitedEmail ?? '',
              currentEmail: user?.email ?? '',
            }),
          )
        : header(t('invite.signedInDescription'))}
      <ServerTabCard>
        {!token || isPreviewUnusable ? (
          <TabEmptyState title={getLocalizedErrorMessage(previewError, 'INVITE_NOT_FOUND')} />
        ) : isPreviewLoading ? (
          <TabLoadingState rows={3} />
        ) : wrongAccount ? (
          <div className="space-y-3">
            <InviteSummary preview={invitePreview} />
            <p className="type-meta">{t('invite.wrongAccountHelp')}</p>
            <button
              className="h-8 rounded-sm bg-primary px-3 text-mini font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-60"
              onClick={() => void handleSignOut()}
              disabled={isSigningOut}
            >
              {t('invite.signOut')}
            </button>
          </div>
        ) : (
          <div className="space-y-3">
            <InviteSummary preview={invitePreview} />
            <button
              className="h-8 rounded-sm bg-primary px-3 text-mini font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-60"
              onClick={() => acceptMutation.mutate()}
              disabled={acceptMutation.isPending || accepted}
            >
              {t('invite.accept')}
            </button>
          </div>
        )}
      </ServerTabCard>
    </div>
  );
}

export default InvitesPage;
