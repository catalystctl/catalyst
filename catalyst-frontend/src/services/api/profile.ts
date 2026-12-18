import { z } from 'zod';
import apiClient from './client';
import { reportSystemError } from './systemErrors';
import { authClient } from '../authClient';

const isDemoMode = import.meta.env.VITE_DEMO_MODE === 'true';

// ── Types ──

export interface ProfileAccount {
  id: string;
  providerId: string;
  accountId: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProfileSummary {
  id: string;
  email: string;
  username: string;
  name: string;
  firstName: string | null;
  lastName: string | null;
  image: string | null;
  emailVerified: boolean;
  twoFactorEnabled: boolean;
  hasPassword: boolean;
  createdAt: string;
  failedLoginAttempts: number;
  lastFailedLogin: string | null;
  lastSuccessfulLogin: string | null;
  preferences: Record<string, unknown>;
  accounts: ProfileAccount[];
}

export interface Passkey {
  id: string;
  name?: string;
  userId: string;
  credentialID: string;
  deviceType: string;
  backedUp: boolean;
  transports?: string;
  createdAt: string;
  aaguid?: string;
}

export interface UserSession {
  id: string;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  ipAddress: string | null;
  userAgent: string | null;
  token: string;
  impersonatedBy?: string | null;
}

export interface AuditLogEntry {
  id: string;
  action: string;
  resource: string;
  resourceId: string | null;
  details: unknown;
  timestamp: string;
}

export interface ApiKeySummary {
  id: string;
  name: string | null;
  prefix: string | null;
  start: string | null;
  enabled: boolean;
  allPermissions: boolean;
  permissions: string[];
  lastRequest: string | null;
  requestCount: number;
  expiresAt: string | null;
  createdAt: string;
}

// ── Service ──

/** F30: runtime schema for the profile payload (drift fails loudly). */
const profileSummarySchema = z.object({
  id: z.string(),
  email: z.string(),
  username: z.string(),
  name: z.string().optional().default(''),
  firstName: z.string().nullable().optional().default(null),
  lastName: z.string().nullable().optional().default(null),
  image: z.string().nullable().optional().default(null),
  emailVerified: z.boolean().optional().default(false),
  twoFactorEnabled: z.boolean().optional().default(false),
  hasPassword: z.boolean().optional().default(false),
  createdAt: z.string().optional().default(''),
  failedLoginAttempts: z.number().optional().default(0),
  lastFailedLogin: z.string().nullable().optional().default(null),
  lastSuccessfulLogin: z.string().nullable().optional().default(null),
  preferences: z.record(z.string(), z.unknown()).optional().default({}),
  accounts: z.array(z.unknown()).optional().default([]),
}).passthrough();

const profileEnvelopeSchema = z.object({
  success: z.boolean(),
  data: profileSummarySchema,
});

export const profileApi = {
  // ── Profile ──
  async getProfile(): Promise<ProfileSummary> {
    const data = await apiClient.get<{ success: boolean; data: ProfileSummary }>('/api/auth/profile', {
      schema: profileEnvelopeSchema as unknown as z.ZodType<{ success: boolean; data: ProfileSummary }>,
    });
    if (!data?.success) {
      reportSystemError({
        level: 'error',
        component: 'ApiProfile',
        message: 'Failed to load profile',
        metadata: { action: 'getProfile' },
      });
      throw new Error('Failed to load profile');
    }
    return data.data;
  },
  async updateProfile(payload: { username?: string; firstName?: string; lastName?: string }) {
    const { data } = await apiClient.patch<{ success: boolean; data: unknown }>('/api/auth/profile', payload);
    return data;
  },
  async updatePreferences(prefs: Record<string, unknown>) {
    const data = await apiClient.patch('/api/auth/profile/preferences', prefs);
    return data;
  },

  // ── Password ──
  async changePassword(payload: { currentPassword: string; newPassword: string; revokeOtherSessions?: boolean }) {
    if (isDemoMode) throw new Error('Password changes are disabled in the demo.');
    const res = await authClient.changePassword(payload);
    if (res.error) throw new Error(res.error.message || 'Failed to change password');
    return res.data;
  },
  async setPassword(payload: { newPassword: string }) {
    if (isDemoMode) throw new Error('Password changes are disabled in the demo.');
    // ponytail: better-auth exposes no client route to set a first password for
    // credential-less (SSO) users — the server `setPassword` endpoint is server-only.
    // Delegate to changePassword (the correct authenticated password method); a
    // credential-less user gets CREDENTIAL_ACCOUNT_NOT_FOUND until a backend
    // /profile/set-password wrapper (auth.api.setPassword) is added.
    const res = await authClient.changePassword({
      currentPassword: '',
      newPassword: payload.newPassword,
    });
    if (res.error) throw new Error(res.error.message || 'Failed to set password');
    return res.data;
  },

  // ── 2FA ──
  async enableTwoFactor(payload: { password: string }) {
    if (isDemoMode) throw new Error('Two-factor changes are disabled in the demo.');
    const res = await authClient.twoFactor.enable({ password: payload.password });
    if (res.error) {
      // Surface whatever detail better-auth provides (status, code, message)
      // so the system-error report shows the real cause, not just the action.
      const e = res.error as { message?: string; status?: number | string; code?: string };
      const detail = e.message || e.code || (e.status !== undefined ? `HTTP ${e.status}` : '');
      throw new Error(detail ? `Failed to enable 2FA: ${detail}` : 'Failed to enable 2FA');
    }
    return res.data;
  },

  // Completes TOTP enrollment: the server only activates the second factor
  // (user.twoFactorEnabled + twoFactor.verified) once it has verified a code
  // from the authenticator.  `enable` alone returns the QR material and leaves
  // enrollment pending, so callers must not report success before this.
  async verifyTwoFactorSetup(payload: { code: string }) {
    if (isDemoMode) throw new Error('Two-factor changes are disabled in the demo.');
    const res = await authClient.twoFactor.verifyTotp({ code: payload.code.trim() });
    if (res.error) {
      const e = res.error as { message?: string; status?: number | string; code?: string };
      const detail = e.message || e.code || (e.status !== undefined ? `HTTP ${e.status}` : '');
      throw new Error(detail ? `Failed to verify 2FA setup: ${detail}` : 'Failed to verify 2FA setup');
    }
    return res.data;
  },
  async disableTwoFactor(payload: { password: string }) {
    if (isDemoMode) throw new Error('Two-factor changes are disabled in the demo.');
    const res = await authClient.twoFactor.disable({ password: payload.password });
    if (res.error) throw new Error(res.error.message || 'Failed to disable 2FA');
    return res.data;
  },
  async generateBackupCodes(payload: { password: string }) {
    if (isDemoMode) throw new Error('Two-factor changes are disabled in the demo.');
    const res = await authClient.twoFactor.generateBackupCodes({ password: payload.password });
    if (res.error) throw new Error(res.error.message || 'Failed to generate backup codes');
    return res.data;
  },

  // ── Passkeys ──
  // Better Auth client path proxy maps camelCase → kebab path segments.
  // Server endpoint is GET /passkey/list-user-passkeys → client: passkey.listUserPasskeys().
  // (passkey.listPasskeys would hit the non-existent /passkey/list-passkeys.)
  async listPasskeys(): Promise<Passkey[]> {
    if (isDemoMode) return [];
    const res = await (authClient as any).passkey.listUserPasskeys();
    if (res.error) {
      reportSystemError({
        level: 'error',
        component: 'ApiProfile',
        message: res.error.message || 'Failed to load passkeys',
        metadata: { action: 'listPasskeys', code: res.error.code, status: res.error.status },
      });
      throw new Error(res.error.message || 'Failed to load passkeys');
    }
    return (res.data ?? []) as Passkey[];
  },
  async createPasskey(payload: { name?: string; authenticatorAttachment?: 'platform' | 'cross-platform' }) {
    if (isDemoMode) throw new Error('Passkeys are disabled in the demo.');
    const res = await authClient.passkey.addPasskey({
      name: payload.name,
      authenticatorAttachment: payload.authenticatorAttachment,
    });
    if (res.error) {
      const err = res.error as { message?: string } | string | null;
      const msg = typeof err === 'string' ? err : err?.message || 'Failed to add passkey';
      reportSystemError({ level: 'error', component: 'ApiProfile', message: msg, metadata: { action: 'createPasskey' } });
      throw new Error(msg);
    }
    return res;
  },
  async deletePasskey(id: string) {
    if (isDemoMode) throw new Error('Passkeys are disabled in the demo.');
    const res = await (authClient as any).passkey.deletePasskey({ id });
    if (res.error) throw new Error(res.error.message || 'Failed to delete passkey');
    return res.data;
  },
  async updatePasskey(id: string, name: string) {
    if (isDemoMode) throw new Error('Passkeys are disabled in the demo.');
    const res = await (authClient as any).passkey.updatePasskey({ id, name });
    if (res.error) throw new Error(res.error.message || 'Failed to update passkey');
    return res.data;
  },

  // ── Avatar ──
  async uploadAvatar(file: File) {
    const form = new FormData();
    form.append('file', file);
    // apiClient sets Content-Type: application/json by default for POST,
    // but FormData must let the browser set multipart/form-data with the
    // correct boundary.  We explicitly unset Content-Type to allow this.
    const { data } = await apiClient.post<{ success: boolean; data: { image: string } }>(
      '/api/auth/profile/avatar',
      form,
      { headers: { 'Content-Type': '' } },
    );
    return data;
  },
  async removeAvatar() {
    const data = await apiClient.delete('/api/auth/profile/avatar');
    return data;
  },

  // ── Email ──
  async resendVerification(email: string) {
    if (isDemoMode) return null;
    const res = await authClient.sendVerificationEmail({ email });
    if (res.error) throw new Error(res.error.message || 'Failed to send verification email');
    return res.data;
  },

  // ── Sessions ──
  async listSessions(): Promise<UserSession[]> {
    if (isDemoMode) return [];
    const res = await authClient.listSessions();
    if (res.error) {
      reportSystemError({ level: 'error', component: 'ApiProfile', message: 'Failed to load sessions', metadata: { action: 'listSessions' } });
      throw new Error('Failed to load sessions');
    }
    return (res.data ?? []).map((s) => ({
      id: s.id,
      token: s.token,
      expiresAt: new Date(s.expiresAt).toISOString(),
      createdAt: new Date(s.createdAt).toISOString(),
      updatedAt: new Date(s.updatedAt).toISOString(),
      ipAddress: s.ipAddress ?? null,
      userAgent: s.userAgent ?? null,
    }));
  },
  async revokeSession(token: string) {
    if (isDemoMode) return null;
    // better-auth looks sessions up by token only; a row id silently no-ops.
    const res = await authClient.revokeSession({ token });
    if (res.error) throw new Error(res.error.message || 'Failed to revoke session');
    return res.data;
  },
  async revokeAllSessions() {
    if (isDemoMode) return null;
    // revokeOtherSessions keeps the current session; revokeSessions signs it out too.
    const res = await authClient.revokeOtherSessions();
    if (res.error) throw new Error(res.error.message || 'Failed to revoke sessions');
    return res.data;
  },

  // ── Audit Log ──
  async getAuditLog(limit = 50, page = 1): Promise<{ logs: AuditLogEntry[]; total: number }> {
    const data = await apiClient.get<{ success: boolean; data: { logs: AuditLogEntry[]; total: number } }>(
      `/api/auth/profile/audit-log?limit=${limit}&page=${page}`,
    );
    if (!data?.success) {
      reportSystemError({
        level: 'error',
        component: 'ApiProfile',
        message: 'Failed to load audit log',
        metadata: { action: 'getAuditLog' },
      });
      throw new Error('Failed to load audit log');
    }
    return data.data;
  },

  // ── Export ──
  async exportData(): Promise<void> {
    // Use apiClient with responseType: 'blob' to download the GDPR export.
    // apiClient handles CSRF tokens and credentials automatically.
    const blob = await apiClient.get<Blob>('/api/auth/profile/export', {
      responseType: 'blob',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'catalyst-account-export.json';
    a.click();
    URL.revokeObjectURL(url);
  },

  // ── API Keys overview ──
  async getApiKeys(): Promise<ApiKeySummary[]> {
    const data = await apiClient.get<{ success: boolean; data: ApiKeySummary[] }>('/api/auth/profile/api-keys');
    if (!data?.success) {
      reportSystemError({
        level: 'error',
        component: 'ApiProfile',
        message: 'Failed to load API keys',
        metadata: { action: 'getApiKeys' },
      });
      throw new Error('Failed to load API keys');
    }
    return data.data;
  },

  // ── Delete Account ──
  async deleteAccount() {
    const data = await apiClient.post<{ success: boolean }>('/api/auth/profile/delete', { confirm: 'DELETE' });
    return data;
  },

  // ── SSO ──
  // Better Auth client path proxy: listAccounts → GET /list-accounts
  // (listUserAccounts would hit the non-existent /list-user-accounts.)
  async listSsoAccounts(): Promise<ProfileAccount[]> {
    if (isDemoMode) return [];
    const res = await (authClient as any).listAccounts();
    if (res.error) {
      reportSystemError({
        level: 'error',
        component: 'ApiProfile',
        message: res.error.message || 'Failed to load SSO accounts',
        metadata: { action: 'listSsoAccounts', code: res.error.code, status: res.error.status },
      });
      throw new Error(res.error.message || 'Failed to load SSO accounts');
    }
    return (res.data ?? []) as ProfileAccount[];
  },
  async linkSso(providerId: string) {
    if (isDemoMode) throw new Error('Single sign-on is disabled in the demo.');
    const frontendOrigin = typeof window !== 'undefined' ? window.location.origin : '';
    // WHMCS/Paymenter register through better-auth's genericOAuth plugin, so
    // linking goes through the core linkSocial action → POST /link-social.
    // (better-auth 1.7 removed the plugin-specific /oauth2/link endpoint.)
    const res = await (authClient as any).linkSocial({
      provider: providerId,
      callbackURL: `${frontendOrigin}/profile`,
    });
    if (res.error) throw new Error(res.error.message || 'Failed to link SSO account');
    const data = res.data as any;
    if (data?.redirect && data?.url) {
      // data.url is the identity provider's authorization endpoint on its own
      // origin, so panel-origin allowlisting cannot apply to it — only enforce
      // a safe redirect scheme.
      const target = new URL(data.url);
      if (target.protocol !== 'http:' && target.protocol !== 'https:') {
        throw new Error('Untrusted redirect URL from SSO link');
      }
      window.location.href = data.url;
    }
    return data;
  },
  // accountRowId is better-auth's account row id (listAccounts → `id`),
  // which is what 1.7's unlinkAccount deletes by — not the provider subject.
  async unlinkSso(providerId: string, accountRowId: string) {
    const { data } = await apiClient.post<{ success: boolean; data: unknown }>('/api/auth/profile/sso/unlink', { providerId, accountId: accountRowId });
    return data;
  },
};
