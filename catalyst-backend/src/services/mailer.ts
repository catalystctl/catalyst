import nodemailer from 'nodemailer';
import { prisma } from '../db.js';
import { cachedConfig, invalidateConfig } from '../lib/config-cache.js';
import { translatorFor } from '../i18n/translate.js';
import { DEFAULT_LOCALE, type SupportedLocale } from '../i18n/locales.js';
import { decryptAtRest, encryptAtRest, SECRET_MASK } from '../lib/secrets-at-rest.js';
import {
  EMAIL_LOGO_DISPLAY_PX,
  clampEmailText,
  resolveEmailLogo,
} from './email-branding.js';

/** Escape interpolated values before they reach an HTML email body. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export type SmtpSettings = {
  host?: string | null;
  port?: number | null;
  username?: string | null;
  password?: string | null;
  from?: string | null;
  replyTo?: string | null;
  secure?: boolean | null;
  requireTls?: boolean | null;
  pool?: boolean | null;
  maxConnections?: number | null;
  maxMessages?: number | null;
};

export const SMTP_SETTING_ID = 'smtp';
export const SECURITY_SETTING_ID = 'security';
export const MOD_MANAGER_SETTING_ID = 'mod_manager';

export type SecuritySettings = {
  authRateLimitMax: number;
  authRateLimitWindowMs: number;
  fileRateLimitMax: number;
  fileRateLimitWindowMs: number;
  consoleRateLimitMax: number;
  consoleRateLimitWindowMs: number;
  consoleOutputLinesMax: number;
  consoleOutputByteLimitBytes: number;
  agentMessageMax: number;
  agentMetricsMax: number;
  serverMetricsMax: number;
  lockoutMaxAttempts: number;
  lockoutWindowMinutes: number;
  lockoutDurationMinutes: number;
  auditRetentionDays: number;
  maxBufferMb: number;
  // Email verification
  requireEmailVerification: boolean;
  // Open self-registration for /register and better-auth sign-up
  registrationEnabled: boolean;
  // Allow non-expiring SFTP passwords (Admin > Security). Off by default.
  sftpPermanentTokensEnabled: boolean;
  // File tunnel security settings
  fileTunnelRateLimitMax: number;
  fileTunnelRateLimitWindowMs: number;
  fileTunnelMaxUploadMb: number;
  fileTunnelMaxPendingPerNode: number;
  fileTunnelConcurrentMax: number;
};

export type ModManagerSettings = {
  curseforgeApiKey: string | null;
  modrinthApiKey: string | null;
};

export const DEFAULT_CONSOLE_OUTPUT_BYTE_LIMIT = 256 * 1024; // 256KB/s per server
export const MIN_CONSOLE_OUTPUT_BYTE_LIMIT = 64 * 1024;
export const MAX_CONSOLE_OUTPUT_BYTE_LIMIT = 2 * 1024 * 1024;

/** Hard ceiling: 10 GiB, matching the agent's operator cap (SEC-H-04). */
export const MAX_UPLOAD_MB_CEILING = 10 * 1024;

export const sanitizeMaxUploadMb = (value: number | null | undefined): number => {
  if (!Number.isFinite(value) || Number(value) <= 0) {
    return DEFAULT_SECURITY_SETTINGS.fileTunnelMaxUploadMb;
  }
  return Math.min(MAX_UPLOAD_MB_CEILING, Math.max(1, Math.floor(Number(value))));
};

export const maxUploadBytesFromMb = (mb: number): number =>
  sanitizeMaxUploadMb(mb) * 1024 * 1024;

const resolveConsoleOutputByteLimitDefault = () => {
  const raw = Number.parseInt(process.env.CONSOLE_OUTPUT_BYTE_LIMIT_BYTES ?? '', 10);
  if (!Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_CONSOLE_OUTPUT_BYTE_LIMIT;
  }
  return Math.min(MAX_CONSOLE_OUTPUT_BYTE_LIMIT, Math.max(MIN_CONSOLE_OUTPUT_BYTE_LIMIT, raw));
};

export const sanitizeConsoleOutputByteLimit = (value: number | null | undefined) => {
  if (!Number.isFinite(value) || Number(value) <= 0) {
    return resolveConsoleOutputByteLimitDefault();
  }
  return Math.min(
    MAX_CONSOLE_OUTPUT_BYTE_LIMIT,
    Math.max(MIN_CONSOLE_OUTPUT_BYTE_LIMIT, Number(value)),
  );
};

export const RATE_LIMIT_TIME_WINDOWS_MS = {
  second: 1000,
  minute: 60_000,
  hour: 3_600_000,
  day: 86_400_000,
  month: 2_592_000_000,
} as const;

export type RateLimitTimeUnit = keyof typeof RATE_LIMIT_TIME_WINDOWS_MS;

export const isValidTimeWindowMs = (ms: number): boolean =>
  (Object.values(RATE_LIMIT_TIME_WINDOWS_MS) as readonly number[]).includes(ms);

export const DEFAULT_SECURITY_SETTINGS: SecuritySettings = {
  authRateLimitMax: 60,
  authRateLimitWindowMs: RATE_LIMIT_TIME_WINDOWS_MS.minute,
  fileRateLimitMax: 180,
  fileRateLimitWindowMs: RATE_LIMIT_TIME_WINDOWS_MS.minute,
  consoleRateLimitMax: 120,
  consoleRateLimitWindowMs: RATE_LIMIT_TIME_WINDOWS_MS.minute,
  consoleOutputLinesMax: 2000,
  consoleOutputByteLimitBytes: resolveConsoleOutputByteLimitDefault(),
  agentMessageMax: 10000,
  agentMetricsMax: 10000,
  serverMetricsMax: 60,
  lockoutMaxAttempts: 5,
  lockoutWindowMinutes: 15,
  lockoutDurationMinutes: 15,
  auditRetentionDays: 90,
  maxBufferMb: 50,
  // Email verification
  requireEmailVerification: true,
  // Open registration defaults OFF. First setup keeps it false; admins may enable.
  registrationEnabled: false,
  // Permanent SFTP passwords are an explicit admin opt-in.
  sftpPermanentTokensEnabled: false,
  // File tunnel security settings
  fileTunnelRateLimitMax: 100,
  fileTunnelRateLimitWindowMs: RATE_LIMIT_TIME_WINDOWS_MS.minute,
  fileTunnelMaxUploadMb: 500,
  fileTunnelMaxPendingPerNode: 50,
  fileTunnelConcurrentMax: 10,
};

export const getSmtpSettings = async (): Promise<SmtpSettings> => {
  return cachedConfig('smtp', async () => {
  const settings = await prisma.systemSetting.findUnique({ where: { id: SMTP_SETTING_ID } });
  if (!settings) {
    return {
      host: null,
      port: null,
      username: null,
      password: null,
      from: null,
      replyTo: null,
      secure: false,
      requireTls: false,
      pool: false,
      maxConnections: null,
      maxMessages: null,
    };
  }
  // SECURITY: the password is deliberately excluded from the cached payload
  // (process-local L1 map and Redis L2 are not credential stores). It is
  // fetched fresh per transport creation in createTransporter().
  return {
    host: settings.smtpHost,
    port: settings.smtpPort,
    username: settings.smtpUsername,
    password: null,
    from: settings.smtpFrom,
    replyTo: settings.smtpReplyTo,
    secure: settings.smtpSecure,
    requireTls: settings.smtpRequireTls,
    pool: settings.smtpPool,
    maxConnections: settings.smtpMaxConnections,
    maxMessages: settings.smtpMaxMessages,
  };
  });
};

export const upsertSmtpSettings = async (payload: SmtpSettings) => {
  const encryptedPassword = encryptAtRest(payload.password) ?? null;
  const result = await prisma.systemSetting.upsert({
    where: { id: SMTP_SETTING_ID },
    create: {
      id: SMTP_SETTING_ID,
      smtpHost: payload.host ?? null,
      smtpPort: payload.port ?? null,
      smtpUsername: payload.username ?? null,
      smtpPassword: encryptedPassword,
      smtpFrom: payload.from ?? null,
      smtpReplyTo: payload.replyTo ?? null,
      smtpSecure: payload.secure ?? false,
      smtpRequireTls: payload.requireTls ?? false,
      smtpPool: payload.pool ?? false,
      smtpMaxConnections: payload.maxConnections ?? null,
      smtpMaxMessages: payload.maxMessages ?? null,
    },
    update: {
      smtpHost: payload.host ?? null,
      smtpPort: payload.port ?? null,
      smtpUsername: payload.username ?? null,
      smtpPassword: encryptedPassword,
      smtpFrom: payload.from ?? null,
      smtpReplyTo: payload.replyTo ?? null,
      smtpSecure: payload.secure ?? false,
      smtpRequireTls: payload.requireTls ?? false,
      smtpPool: payload.pool ?? false,
      smtpMaxConnections: payload.maxConnections ?? null,
      smtpMaxMessages: payload.maxMessages ?? null,
    },
  });
  await invalidateConfig('smtp');
  return result;
};

export const getSecuritySettings = async (): Promise<SecuritySettings> => {
  // The stored row is the source of truth for every policy field, so it is
  // read (and cached) BEFORE the rate-limit overrides below. An override may
  // only inflate throttles; it must never reset auditRetentionDays,
  // registrationEnabled or any other operator setting (#453).
  const cached = await cachedConfig('security', async () => {
  const settings = await prisma.systemSetting.findUnique({ where: { id: SECURITY_SETTING_ID } });
  if (!settings) {
    return { ...DEFAULT_SECURITY_SETTINGS };
  }
  const resolveWindow = (value: number | null | undefined, fallback: number) =>
    value && isValidTimeWindowMs(value) ? value : fallback;

  return {
    authRateLimitMax: settings.authRateLimitMax ?? DEFAULT_SECURITY_SETTINGS.authRateLimitMax,
    authRateLimitWindowMs: resolveWindow(settings.authRateLimitWindowMs, DEFAULT_SECURITY_SETTINGS.authRateLimitWindowMs),
    fileRateLimitMax: settings.fileRateLimitMax ?? DEFAULT_SECURITY_SETTINGS.fileRateLimitMax,
    fileRateLimitWindowMs: resolveWindow(settings.fileRateLimitWindowMs, DEFAULT_SECURITY_SETTINGS.fileRateLimitWindowMs),
    consoleRateLimitMax: settings.consoleRateLimitMax ?? DEFAULT_SECURITY_SETTINGS.consoleRateLimitMax,
    consoleRateLimitWindowMs: resolveWindow(settings.consoleRateLimitWindowMs, DEFAULT_SECURITY_SETTINGS.consoleRateLimitWindowMs),
    consoleOutputLinesMax: settings.consoleOutputLinesMax ?? DEFAULT_SECURITY_SETTINGS.consoleOutputLinesMax,
    consoleOutputByteLimitBytes: sanitizeConsoleOutputByteLimit(
      settings.consoleOutputByteLimitBytes,
    ),
    agentMessageMax: settings.agentMessageMax ?? DEFAULT_SECURITY_SETTINGS.agentMessageMax,
    agentMetricsMax: settings.agentMetricsMax ?? DEFAULT_SECURITY_SETTINGS.agentMetricsMax,
    serverMetricsMax: settings.serverMetricsMax ?? DEFAULT_SECURITY_SETTINGS.serverMetricsMax,
    lockoutMaxAttempts: settings.lockoutMaxAttempts ?? DEFAULT_SECURITY_SETTINGS.lockoutMaxAttempts,
    lockoutWindowMinutes: settings.lockoutWindowMinutes ?? DEFAULT_SECURITY_SETTINGS.lockoutWindowMinutes,
    lockoutDurationMinutes:
      settings.lockoutDurationMinutes ?? DEFAULT_SECURITY_SETTINGS.lockoutDurationMinutes,
    auditRetentionDays: settings.auditRetentionDays ?? DEFAULT_SECURITY_SETTINGS.auditRetentionDays,
    fileTunnelMaxUploadMb: sanitizeMaxUploadMb(settings.fileTunnelMaxUploadMb),
    maxBufferMb: settings.maxBufferMb ?? DEFAULT_SECURITY_SETTINGS.maxBufferMb,
    requireEmailVerification: settings.requireEmailVerification ?? DEFAULT_SECURITY_SETTINGS.requireEmailVerification,
    registrationEnabled: settings.registrationEnabled ?? DEFAULT_SECURITY_SETTINGS.registrationEnabled,
    sftpPermanentTokensEnabled:
      settings.sftpPermanentTokensEnabled ?? DEFAULT_SECURITY_SETTINGS.sftpPermanentTokensEnabled,
    fileTunnelRateLimitMax: settings.fileTunnelRateLimitMax ?? DEFAULT_SECURITY_SETTINGS.fileTunnelRateLimitMax,
    fileTunnelRateLimitWindowMs: resolveWindow(settings.fileTunnelRateLimitWindowMs, DEFAULT_SECURITY_SETTINGS.fileTunnelRateLimitWindowMs),
    fileTunnelMaxPendingPerNode: settings.fileTunnelMaxPendingPerNode ?? DEFAULT_SECURITY_SETTINGS.fileTunnelMaxPendingPerNode,
    fileTunnelConcurrentMax: settings.fileTunnelConcurrentMax ?? DEFAULT_SECURITY_SETTINGS.fileTunnelConcurrentMax,
  };
  });
  // A deployment-level registration switch still wins over the stored row.
  const env = process.env.REGISTRATION_ENABLED;
  const stored: SecuritySettings =
    env !== undefined && env !== ''
      ? {
          ...cached,
          registrationEnabled: !['0', 'false', 'no', 'off'].includes(env.toLowerCase()),
        }
      : cached;

  // Benchmark fair mode: inflate the throttle layer only, on top of the stored
  // policy. The cache above keeps the real settings and inflation happens per
  // call, so flipping the flag never poisons what other readers see.
  const fairMode =
    process.env.DISABLE_RATE_LIMIT === "1" ||
    process.env.DISABLE_RATE_LIMIT === "true" ||
    process.env.BENCHMARK_DISABLE_RATE_LIMIT === "1" ||
    process.env.BENCHMARK_DISABLE_RATE_LIMIT === "true" ||
    process.env.BENCHMARK_FAIR === "1" ||
    process.env.BENCHMARK_FAIR === "true";
  if (!fairMode) {
    return stored;
  }
  return {
    ...stored,
    authRateLimitMax: 1_000_000,
    authRateLimitWindowMs: RATE_LIMIT_TIME_WINDOWS_MS.minute,
    fileRateLimitMax: 1_000_000,
    fileRateLimitWindowMs: RATE_LIMIT_TIME_WINDOWS_MS.minute,
    consoleRateLimitMax: 1_000_000,
    consoleRateLimitWindowMs: RATE_LIMIT_TIME_WINDOWS_MS.minute,
    agentMessageMax: 1_000_000,
    agentMetricsMax: 1_000_000,
    serverMetricsMax: 1_000_000,
    fileTunnelRateLimitMax: 1_000_000,
    fileTunnelRateLimitWindowMs: RATE_LIMIT_TIME_WINDOWS_MS.minute,
    fileTunnelMaxPendingPerNode: 500,
    fileTunnelConcurrentMax: 100,
  };
};

export const getModManagerSettings = async (): Promise<ModManagerSettings> => {
  return cachedConfig('mod_manager', async () => {
  const settings = await prisma.systemSetting.findUnique({
    where: { id: MOD_MANAGER_SETTING_ID },
    omit: { curseforgeApiKey: false, modrinthApiKey: false },
  });
  const fallback = await prisma.systemSetting.findUnique({
    where: { id: SMTP_SETTING_ID },
    omit: { curseforgeApiKey: false, modrinthApiKey: false },
  });
  const source = settings ?? fallback;
  if (!source) {
    return { curseforgeApiKey: null, modrinthApiKey: null };
  }
  return {
    curseforgeApiKey: source.curseforgeApiKey ?? null,
    modrinthApiKey: source.modrinthApiKey ?? null,
  };
  });
};

export const upsertModManagerSettings = async (payload: ModManagerSettings) => {
  const result = await prisma.systemSetting.upsert({
    where: { id: MOD_MANAGER_SETTING_ID },
    create: {
      id: MOD_MANAGER_SETTING_ID,
      curseforgeApiKey: payload.curseforgeApiKey ?? null,
      modrinthApiKey: payload.modrinthApiKey ?? null,
    },
    update: {
      curseforgeApiKey: payload.curseforgeApiKey ?? null,
      modrinthApiKey: payload.modrinthApiKey ?? null,
    },
  });
  await invalidateConfig('mod_manager');
  return result;
};

export const upsertSecuritySettings = async (payload: SecuritySettings) => {
  const consoleOutputByteLimitBytes = sanitizeConsoleOutputByteLimit(
    payload.consoleOutputByteLimitBytes,
  );
  const authRateLimitWindowMs = isValidTimeWindowMs(payload.authRateLimitWindowMs)
    ? payload.authRateLimitWindowMs
    : DEFAULT_SECURITY_SETTINGS.authRateLimitWindowMs;
  const fileRateLimitWindowMs = isValidTimeWindowMs(payload.fileRateLimitWindowMs)
    ? payload.fileRateLimitWindowMs
    : DEFAULT_SECURITY_SETTINGS.fileRateLimitWindowMs;
  const consoleRateLimitWindowMs = isValidTimeWindowMs(payload.consoleRateLimitWindowMs)
    ? payload.consoleRateLimitWindowMs
    : DEFAULT_SECURITY_SETTINGS.consoleRateLimitWindowMs;
  const fileTunnelRateLimitWindowMs = isValidTimeWindowMs(payload.fileTunnelRateLimitWindowMs)
    ? payload.fileTunnelRateLimitWindowMs
    : DEFAULT_SECURITY_SETTINGS.fileTunnelRateLimitWindowMs;
  const result = await prisma.systemSetting.upsert({
    where: { id: SECURITY_SETTING_ID },
    create: {
      id: SECURITY_SETTING_ID,
      authRateLimitMax: payload.authRateLimitMax,
      authRateLimitWindowMs,
      fileRateLimitMax: payload.fileRateLimitMax,
      fileRateLimitWindowMs,
      consoleRateLimitMax: payload.consoleRateLimitMax,
      consoleRateLimitWindowMs,
      consoleOutputLinesMax: payload.consoleOutputLinesMax,
      consoleOutputByteLimitBytes,
      agentMessageMax: payload.agentMessageMax,
      agentMetricsMax: payload.agentMetricsMax,
      serverMetricsMax: payload.serverMetricsMax,
      lockoutMaxAttempts: payload.lockoutMaxAttempts,
      lockoutWindowMinutes: payload.lockoutWindowMinutes,
      lockoutDurationMinutes: payload.lockoutDurationMinutes,
      auditRetentionDays: payload.auditRetentionDays,
      maxBufferMb: payload.maxBufferMb,
      requireEmailVerification: payload.requireEmailVerification,
      registrationEnabled: payload.registrationEnabled,
      sftpPermanentTokensEnabled: payload.sftpPermanentTokensEnabled,
      fileTunnelRateLimitMax: payload.fileTunnelRateLimitMax,
      fileTunnelRateLimitWindowMs,
      fileTunnelMaxUploadMb: payload.fileTunnelMaxUploadMb,
      fileTunnelMaxPendingPerNode: payload.fileTunnelMaxPendingPerNode,
      fileTunnelConcurrentMax: payload.fileTunnelConcurrentMax,
    },
    update: {
      authRateLimitMax: payload.authRateLimitMax,
      authRateLimitWindowMs,
      fileRateLimitMax: payload.fileRateLimitMax,
      fileRateLimitWindowMs,
      consoleRateLimitMax: payload.consoleRateLimitMax,
      consoleRateLimitWindowMs,
      consoleOutputLinesMax: payload.consoleOutputLinesMax,
      consoleOutputByteLimitBytes,
      agentMessageMax: payload.agentMessageMax,
      agentMetricsMax: payload.agentMetricsMax,
      serverMetricsMax: payload.serverMetricsMax,
      lockoutMaxAttempts: payload.lockoutMaxAttempts,
      lockoutWindowMinutes: payload.lockoutWindowMinutes,
      lockoutDurationMinutes: payload.lockoutDurationMinutes,
      auditRetentionDays: payload.auditRetentionDays,
      maxBufferMb: payload.maxBufferMb,
      requireEmailVerification: payload.requireEmailVerification,
      registrationEnabled: payload.registrationEnabled,
      sftpPermanentTokensEnabled: payload.sftpPermanentTokensEnabled,
      fileTunnelRateLimitMax: payload.fileTunnelRateLimitMax,
      fileTunnelRateLimitWindowMs,
      fileTunnelMaxUploadMb: payload.fileTunnelMaxUploadMb,
      fileTunnelMaxPendingPerNode: payload.fileTunnelMaxPendingPerNode,
      fileTunnelConcurrentMax: payload.fileTunnelConcurrentMax,
    },
  });
  await invalidateConfig('security');
  return result;
};

const createTransporter = async (settings: SmtpSettings) => {
  if (!settings.host || !settings.port) {
    throw new Error('SMTP settings incomplete');
  }
  // The password is never cached (see getSmtpSettings) — read it fresh so
  // SMTP credentials live only in Postgres and the transport, not in any
  // process-local or Redis cache.
  const row = await prisma.systemSetting.findUnique({ where: { id: SMTP_SETTING_ID }, select: { smtpPassword: true } });
  const password = decryptAtRest(row?.smtpPassword ?? null) ?? null;
  return nodemailer.createTransport({
    host: settings.host,
    port: settings.port,
    secure: Boolean(settings.secure),
    requireTLS: Boolean(settings.requireTls),
    pool: Boolean(settings.pool),
    // Timeouts so a stalled SMTP server cannot hang sendMail forever
    // (welcome emails are awaited inline by HTTP registration requests).
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
    maxConnections: settings.maxConnections ?? undefined,
    maxMessages: settings.maxMessages ?? undefined,
    auth: settings.username && password ? { user: settings.username, pass: password } : undefined,
  } as any);
};

/**
 * True when an SMTP host+port are configured — i.e. invite/welcome emails
 * can actually be delivered. Used by flows that offer a copy/paste fallback
 * (e.g. invite links) when mail is not set up.
 */
export const isMailConfigured = async (): Promise<boolean> => {
  const settings = await getSmtpSettings();
  return Boolean(settings.host && settings.port);
};

export const sendEmail = async (payload: {
  to: string;
  subject: string;
  html: string;
  text?: string;
}) => {
  const settings = await getSmtpSettings();
  const transporter = await createTransporter(settings);
  const from = settings.from || settings.username || 'no-reply@catalyst.local';
  await transporter.sendMail({
    from,
    to: payload.to,
    subject: payload.subject,
    html: payload.html,
    text: payload.text,
    replyTo: settings.replyTo ?? undefined,
  });
};

export const renderInviteEmail = async (args: {
  serverName: string;
  inviteUrl: string;
  expiresAt: Date;
  locale?: SupportedLocale;
}) => {
  const t = translatorFor(args.locale ?? DEFAULT_LOCALE);
  const expires = args.expiresAt.toLocaleString(args.locale ?? DEFAULT_LOCALE);

  // Panel branding comes from the theme row: the operator's panel name and
  // logo. The image is *resolved*, never embedded here, so an invitation can
  // never carry a multi-megabyte payload again, and a custom logo replaces the
  // bundled Catalyst mark (#385, #389).
  const branding = await prisma.themeSettings.findUnique({
    where: { id: 'default' },
    select: { panelName: true, logoUrl: true },
  });
  const panelName = clampEmailText(branding?.panelName || 'Catalyst');
  const logo = resolveEmailLogo(branding?.logoUrl);
  const inviteUrl = escapeHtml(args.inviteUrl);
  const logoAlt = escapeHtml(t('invite.logoAlt', { panelName }));

  return {
    subject: t('invite.subject', { serverName: args.serverName, panelName }),
    html: `
      <div style="background-color:#0f172a;padding:32px;">
        <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:640px;margin:0 auto;background:#0b1120;border-radius:16px;border:1px solid #1e293b;">
          <tr>
            <td style="padding:32px 32px 12px;text-align:center;">
              <div style="margin:0 auto 12px;width:72px;height:72px;border-radius:16px;background:#1e293b;">
                <img src="${escapeHtml(logo.src)}" alt="${logoAlt}" width="${EMAIL_LOGO_DISPLAY_PX}" height="${EMAIL_LOGO_DISPLAY_PX}" style="display:block;width:${EMAIL_LOGO_DISPLAY_PX}px;height:${EMAIL_LOGO_DISPLAY_PX}px;margin:8px auto;border:0;border-radius:12px;" />
              </div>
              <div style="font-size:14px;letter-spacing:2px;text-transform:uppercase;color:#94a3b8;">${escapeHtml(panelName)}</div>
              <h1 style="margin:12px 0 0;font-size:24px;color:#f8fafc;">${t('invite.heading')}</h1>
            </td>
          </tr>
          <tr>
            <td style="padding:0 32px 24px;color:#cbd5f5;font-size:15px;line-height:1.6;">
              <p style="margin:0 0 16px;">${escapeHtml(t('invite.body', { serverName: args.serverName }))}</p>
              <p style="margin:0 0 20px;">${t('invite.action')}</p>
              <div style="text-align:center;margin:24px 0;">
                <a href="${inviteUrl}" style="background:#38bdf8;color:#0f172a;text-decoration:none;padding:12px 22px;border-radius:10px;font-weight:600;display:inline-block;">${t('invite.accept')}</a>
              </div>
              <p style="margin:0;color:#94a3b8;font-size:12px;text-align:center;">${t('invite.linkFallback')}</p>
              <p style="margin:4px 0 0;font-size:12px;text-align:center;word-break:break-all;"><a href="${inviteUrl}" style="color:#38bdf8;text-decoration:underline;">${inviteUrl}</a></p>
              <div style="background:#111827;border-radius:12px;padding:16px 18px;color:#94a3b8;font-size:13px;margin-top:20px;">
                ${escapeHtml(t('invite.expires', { date: expires }))}
              </div>
            </td>
          </tr>
          <tr>
            <td style="padding:0 32px 28px;color:#64748b;font-size:12px;text-align:center;">
              ${t('invite.footer')}
              <div style="margin-top:8px;color:#475569;font-size:11px;">${t('invite.poweredBy')}</div>
            </td>
          </tr>
        </table>
      </div>
    `,
    text: t('invite.text', { panelName, serverName: args.serverName, url: args.inviteUrl, date: expires }),
  };
};


export const renderAlertEmail = async (args: {
  title: string;
  message: string;
  severity: string;
  type: string;
  createdAt: Date;
  alertUrl: string;
  locale?: SupportedLocale;
}) => {
  const t = translatorFor(args.locale ?? DEFAULT_LOCALE);
  const panelName = (await prisma.themeSettings.findUnique({ where: { id: 'default' } }))?.panelName || 'Catalyst';
  const createdAt = args.createdAt.toLocaleString(args.locale ?? DEFAULT_LOCALE);
  const severity = args.severity.toUpperCase();
  return {
    subject: t('alert.subject', { panelName, title: args.title }),
    html: `
      <div style="background:#0f172a;padding:24px;font-family:Arial,sans-serif;color:#e2e8f0">
        <div style="max-width:640px;margin:0 auto;background:#111827;border:1px solid #1f2937;border-radius:12px;padding:24px;">
          <h2 style="color:#f8fafc;margin:0 0 8px;">${escapeHtml(args.title)}</h2>
          <p style="margin:0 0 16px;color:#94a3b8;font-size:14px;">${escapeHtml(args.message).replace(/\n/g, '<br />')}</p>
          <div style="display:flex;gap:12px;margin-bottom:16px;font-size:13px;color:#cbd5f5;">
            <div><strong>${t('alert.severity')}</strong> ${severity}</div>
            <div><strong>${t('alert.type')}</strong> ${escapeHtml(args.type)}</div>
            <div><strong>${t('alert.time')}</strong> ${createdAt}</div>
          </div>
          <a href="${escapeHtml(args.alertUrl)}" style="display:inline-block;background:#0ea5e9;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;font-size:14px;">${t('alert.view')}</a>
          <p style="margin-top:16px;font-size:12px;color:#64748b;">${t('alert.footer', { panelName })}</p>
        </div>
      </div>
    `,
    text: `${args.title}
${args.message}
${t('alert.severity')} ${severity}
${t('alert.type')} ${args.type}
${t('alert.time')} ${createdAt}
${args.alertUrl}`,
  };
};
