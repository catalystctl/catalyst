import { useState, useEffect, useCallback, useDeferredValue, useMemo, useRef, useId } from 'react';
import { useNavigate } from 'react-router';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import {
 Search,
 X,
 LayoutDashboard,
 Server,
 Users,
 Shield,
 ShieldCheck,
 Network,
 FileText,
 Bell,
 Database as DbIcon,
 Settings,
 Key,
 Plug,
 Store,
 Palette,
 Plus,
 Loader2,

 Terminal,
 FolderOpen,
 FolderSync,
 HardDrive,
 Clock,
 BarChart3,
 Wrench,
 Mail,
 Lock,
 Zap,
 Globe,
 Layers,
 Layout,
 SwatchBook,
 Wand2,
 Fingerprint,
 Smartphone,
 History,
 ArrowRightLeft,
 Sun,
 Moon,
 MonitorDot,
 Package,
 AlertTriangle,
 SlidersHorizontal,
 type LucideIcon,
} from 'lucide-react';
import { useEffectiveAccess } from '../../hooks/useEffectiveAccess';
import { useServers } from '../../hooks/useServers';
import { useNodes, useCreationNodes } from '../../hooks/useNodes';
import { useTemplates } from '../../hooks/useTemplates';
import { useAvailableDatabaseHosts } from '../../hooks/useServerDatabases';
import { usePluginTabs } from '../../plugins/hooks';
import { queryClient } from '@/lib/queryClient';
import { qk } from '@/lib/queryKeys';
import type { AdminUser, Role } from '../../types/admin';
import type { Alert } from '../../types/alert';
import type { ApiKey } from '../../services/apiKeys';
import { canShowServerDatabasesTab, canShowServerSftpTab } from '../../utils/serverTabs';
import { cn } from '../../lib/utils';

// ══════════════════════════════════════════════════════════════
// Types
// ══════════════════════════════════════════════════════════════

interface SearchItem {
 id: string;
 label: string;
 description: string;
 icon: LucideIcon;
 to: string;
 category: SearchCategory;
 keywords: string[];
 permissions?: string[];
 badge?: string;
 path?: string;
}

type SearchCategory =
 | 'Navigation'
 | 'Admin'
 | 'Settings'
 | 'Servers'
 | 'Nodes'
 | 'Templates'
 | 'Profile'
 | 'Actions'
 | 'Server Tabs'
 | 'Users & Roles'
 | 'Plugins';

const buildCategoryMeta = (t: TFunction): Record<SearchCategory, { label: string; icon: LucideIcon; color: string }> => ({
 Navigation: { label: t('layout:search.categories.pages'), icon: LayoutDashboard, color: 'text-muted-foreground' },
 Admin: { label: t('layout:search.categories.admin'), icon: Shield, color: 'text-muted-foreground' },
 Settings: { label: t('layout:search.categories.settings'), icon: Settings, color: 'text-muted-foreground' },
 Servers: { label: t('layout:search.categories.servers'), icon: Server, color: 'text-muted-foreground' },
 Nodes: { label: t('layout:search.categories.nodes'), icon: MonitorDot, color: 'text-muted-foreground' },
 Templates: { label: t('layout:search.categories.templates'), icon: FileText, color: 'text-muted-foreground' },
 Profile: { label: t('layout:search.categories.account'), icon: Users, color: 'text-muted-foreground' },
 'Users & Roles': { label: t('layout:search.categories.usersRoles'), icon: Users, color: 'text-muted-foreground' },
 Actions: { label: t('layout:search.categories.actions'), icon: Zap, color: 'text-muted-foreground' },
 'Server Tabs': { label: t('layout:search.categories.serverTabs'), icon: Terminal, color: 'text-muted-foreground' },
 Plugins: { label: t('layout:search.categories.plugins'), icon: Plug, color: 'text-muted-foreground' },
});

const CATEGORY_ORDER: SearchCategory[] = [
 'Navigation',
 'Actions',
 'Admin',
 'Settings',
 'Servers',
 'Server Tabs',
 'Nodes',
 'Templates',
 'Users & Roles',
 'Plugins',
 'Profile',
];

// ══════════════════════════════════════════════════════════════
// Static Item Registry
// Every page, settings section, and feature the panel supports.
// Keywords enable discovery — "SSO", "palette", "allocation", etc.
// ══════════════════════════════════════════════════════════════

interface StaticItemDef {
 id: string;
 label: string;
 description: string;
 icon: LucideIcon;
 to: string;
 category: SearchCategory;
 keywords: string[];
 permissions?: string[];
 badge?: string;
 path?: string;
}

const buildStaticItems = (t: TFunction): StaticItemDef[] => [
 // ── User Navigation ──────────────────────────────────────
 {
 id: 'nav-dashboard',
 label: t('layout:nav.dashboard'),
 description: t('layout:search.items.navDashboard.description'),
 icon: LayoutDashboard,
 to: '/dashboard',
 category: 'Navigation',
 keywords: ['home', 'overview', 'main'],
 path: '/dashboard',
 },
 {
 id: 'nav-servers',
 label: t('layout:nav.servers'),
 description: t('layout:search.items.navServers.description'),
 icon: Server,
 to: '/servers',
 category: 'Navigation',
 keywords: ['game', 'minecraft', 'server list'],
 path: '/servers',
 },
 {
 id: 'nav-profile',
 label: t('layout:nav.profile'),
 description: t('layout:search.items.navProfile.description'),
 icon: Users,
 to: '/profile',
 category: 'Navigation',
 keywords: ['account', 'settings', 'user'],
 path: '/profile',
 },

 // ── Admin Pages ──────────────────────────────────────────
 {
 id: 'admin-overview',
 label: t('layout:search.items.adminOverview.label'),
 description: t('layout:search.items.adminOverview.description'),
 icon: LayoutDashboard,
 to: '/admin',
 category: 'Admin',
 keywords: ['admin', 'dashboard', 'overview', 'stats', 'platform'],
 permissions: ['settings.read', 'settings.write'],
 badge: t('layout:nav.admin'),
 path: '/admin',
 },
 {
 id: 'admin-users',
 label: t('layout:nav.users'),
 description: t('layout:search.items.adminUsers.description'),
 icon: Users,
 to: '/admin/users',
 category: 'Admin',
 keywords: ['user', 'account', 'people', 'member'],
 permissions: ['user.read', 'user.create', 'user.update', 'user.delete', 'user.ban', 'user.unban', 'user.set_roles'],
 badge: t('layout:nav.admin'),
 path: '/admin/users',
 },
 {
 id: 'admin-roles',
 label: t('layout:search.items.adminRoles.label'),
 description: t('layout:search.items.adminRoles.description'),
 icon: Shield,
 to: '/admin/roles',
 category: 'Admin',
 keywords: ['role', 'permission', 'rbac', 'access', 'group', 'policy'],
 permissions: ['role.read', 'role.create', 'role.update', 'role.delete'],
 badge: t('layout:nav.admin'),
 path: '/admin/roles',
 },
 {
 id: 'admin-nodes',
 label: t('layout:nav.nodes'),
 description: t('layout:search.items.adminNodes.description'),
 icon: Network,
 to: '/admin/nodes',
 category: 'Admin',
 keywords: ['node', 'machine', 'host', 'compute', 'infrastructure'],
 permissions: ['node.read', 'node.view_stats', 'node.create', 'node.update', 'node.delete', 'node.agent_control', 'node.manage_allocation', 'node.create_servers'],
 badge: t('layout:nav.admin'),
 path: '/admin/nodes',
 },
 {
 id: 'admin-templates',
 label: t('layout:nav.templates'),
 description: t('layout:search.items.adminTemplates.description'),
 icon: FileText,
 to: '/admin/templates',
 category: 'Admin',
 keywords: ['template', 'egg', 'nest', 'server template', 'setup'],
 permissions: ['template.read', 'template.create', 'template.update', 'template.delete'],
 badge: t('layout:nav.admin'),
 path: '/admin/templates',
 },
 {
 id: 'admin-alerts',
 label: t('layout:nav.alerts'),
 description: t('layout:search.items.adminAlerts.description'),
 icon: Bell,
 to: '/admin/alerts',
 category: 'Admin',
 keywords: ['alert', 'notification', 'rule', 'cpu', 'memory', 'disk', 'threshold', 'monitoring'],
 permissions: ['alert.read', 'alert.create', 'alert.update', 'alert.delete', 'settings.read', 'settings.write'],
 badge: t('layout:nav.admin'),
 path: '/admin/alerts',
 },
 {
 id: 'admin-databases',
 label: t('layout:search.items.adminDatabases.label'),
 description: t('layout:search.items.adminDatabases.description'),
 icon: DbIcon,
 to: '/admin/database',
 category: 'Admin',
 keywords: ['database', 'mysql', 'postgres', 'postgresql', 'db host', 'sql'],
 permissions: ['settings.read', 'settings.write'],
 badge: t('layout:nav.admin'),
 path: '/admin/database',
 },
 {
 id: 'admin-system',
 label: t('layout:nav.system'),
 description: t('layout:search.items.adminSystem.description'),
 icon: Settings,
 to: '/admin/system',
 category: 'Admin',
 keywords: ['system', 'health', 'status', 'uptime', 'configuration'],
 permissions: ['settings.read', 'settings.write'],
 badge: t('layout:nav.admin'),
 path: '/admin/system',
 },
 {
 id: 'admin-environment',
 label: t('layout:nav.environment'),
 description: t('layout:search.items.adminEnvironment.description'),
 icon: SlidersHorizontal,
 to: '/admin/environment',
 category: 'Admin',
 keywords: ['environment', 'env', 'variables', 'configuration', 'dotenv', 'restart'],
 permissions: ['settings.read', 'settings.write'],
 badge: t('layout:nav.admin'),
 path: '/admin/environment',
 },
 {
 id: 'admin-security',
 label: t('layout:nav.security'),
 description: t('layout:search.items.adminSecurity.description'),
 icon: Shield,
 to: '/admin/security',
 category: 'Admin',
 keywords: ['security', 'rate limit', 'lockout', 'brute force', 'throttle', 'firewall'],
 permissions: ['settings.read', 'settings.write'],
 badge: t('layout:nav.admin'),
 path: '/admin/security',
 },
 {
 id: 'admin-audit-logs',
 label: t('layout:nav.auditLogs'),
 description: t('layout:search.items.adminAuditLogs.description'),
 icon: History,
 to: '/admin/audit-logs',
 category: 'Admin',
 keywords: ['audit', 'log', 'history', 'trail', 'compliance'],
 permissions: ['settings.read', 'settings.write'],
 badge: t('layout:nav.admin'),
 path: '/admin/audit-logs',
 },
 {
 id: 'admin-system-errors',
 label: t('layout:nav.systemErrors'),
 description: t('layout:search.items.adminSystemErrors.description'),
 icon: AlertTriangle,
 to: '/admin/system-errors',
 category: 'Admin',
 keywords: ['system errors', 'error log', 'exceptions', 'stack trace', 'crash', 'failures', 'sentry'],
 permissions: ['settings.read', 'settings.write'],
 badge: t('layout:nav.admin'),
 path: '/admin/system-errors',
 },
 {
 id: 'admin-api-keys',
 label: t('layout:nav.apiKeys'),
 description: t('layout:search.items.adminApiKeys.description'),
 icon: Key,
 to: '/admin/api-keys',
 category: 'Admin',
 keywords: ['api key', 'token', 'api', 'authentication', 'key management'],
 permissions: ['apikey.read', 'apikey.read_all', 'apikey.write'],
 badge: t('layout:nav.admin'),
 path: '/admin/api-keys',
 },
 {
 id: 'admin-plugins',
 label: t('layout:nav.plugins'),
 description: t('layout:search.items.adminPlugins.description'),
 icon: Plug,
 to: '/admin/plugins',
 category: 'Admin',
 keywords: ['plugin', 'extension', 'addon', 'module', 'integration'],
 permissions: ['settings.read', 'settings.write'],
 badge: t('layout:nav.admin'),
 path: '/admin/plugins',
 },
 {
 id: 'admin-marketplace',
 label: t('layout:nav.marketplace'),
 description: t('layout:search.items.adminMarketplace.description'),
 icon: Store,
 to: '/admin/plugins/marketplace',
 category: 'Admin',
 keywords: ['marketplace', 'store', 'plugin', 'index', 'catalog', 'update'],
 permissions: ['settings.read', 'settings.write'],
 badge: t('layout:nav.admin'),
 path: '/admin/plugins/marketplace',
 },
 {
 id: 'admin-migration',
 label: t('layout:nav.migration'),
 description: t('layout:search.items.adminMigration.description'),
 icon: ArrowRightLeft,
 to: '/admin/migration',
 category: 'Admin',
 keywords: ['migration', 'pterodactyl', 'import', 'transfer', 'migrate'],
 permissions: ['migration.manage'],
 badge: t('layout:nav.admin'),
 path: '/admin/migration',
 },

 // ── Theme Settings Deep Links ───────────────────────────
 // One entry per section on the page, each carrying the section's anchor id
 // (keys-theme-profile contract). They used to be ~11 rows that all landed at
 // the top of /admin/theme-settings.
 {
 id: 'settings-theme-overview',
 label: t('layout:search.items.settingsThemeOverview.label'),
 description: t('layout:search.items.settingsThemeOverview.description'),
 icon: Palette,
 to: '/admin/theme-settings',
 category: 'Settings',
 keywords: ['theme', 'appearance', 'branding', 'look', 'style'],
 permissions: ['settings.read', 'settings.write'],
 path: '/admin/theme-settings',
 },
 {
 id: 'settings-branding',
 label: t('layout:search.items.settingsBranding.label'),
 description: t('layout:search.items.settingsBranding.description'),
 icon: Layers,
 to: '/admin/theme-settings#branding',
 category: 'Settings',
 keywords: [
 'branding', 'logo', 'panel name', 'favicon', 'identity', 'brand',
 'custom logo', 'site name', 'title',
 ],
 permissions: ['settings.read', 'settings.write'],
 path: '/admin/theme-settings',
 },
 {
 id: 'settings-palette-generator',
 label: t('layout:search.items.settingsPaletteGenerator.label'),
 description: t('layout:search.items.settingsPaletteGenerator.description'),
 icon: Wand2,
 to: '/admin/theme-settings#palette-generator',
 category: 'Settings',
 keywords: [
 'palette', 'color palette', 'palette generator', 'theme palette',
 'color scheme', 'generate colors', 'seed color', 'harmony',
 'auto theme', 'color picker',
 ],
 permissions: ['settings.read', 'settings.write'],
 path: '/admin/theme-settings',
 },
 {
 id: 'settings-brand-colors',
 label: t('layout:search.items.settingsBrandColors.label'),
 description: t('layout:search.items.settingsBrandColors.description'),
 icon: SwatchBook,
 to: '/admin/theme-settings#brand-colors',
 category: 'Settings',
 keywords: [
 'primary color', 'secondary color', 'accent color', 'brand color',
 'main color', 'button color', 'link color',
 ],
 permissions: ['settings.read', 'settings.write'],
 path: '/admin/theme-settings',
 },
 {
 id: 'settings-semantic-colors',
 label: t('layout:search.items.settingsSemanticColors.label'),
 description: t('layout:search.items.settingsSemanticColors.description'),
 icon: Palette,
 to: '/admin/theme-settings#semantic-colors',
 category: 'Settings',
 keywords: [
 'success color', 'warning color', 'danger color', 'info color',
 'error color', 'status color', 'feedback color',
 ],
 permissions: ['settings.read', 'settings.write'],
 path: '/admin/theme-settings',
 },
 {
 id: 'settings-dark-surfaces',
 label: t('layout:search.items.settingsDarkSurfaces.label'),
 description: t('layout:search.items.settingsDarkSurfaces.description'),
 icon: Moon,
 to: '/admin/theme-settings#dark-surfaces',
 category: 'Settings',
 keywords: [
 'dark mode', 'dark theme', 'dark surfaces', 'dark background',
 'dark card', 'dark border', 'night mode', 'dark colors',
 ],
 permissions: ['settings.read', 'settings.write'],
 path: '/admin/theme-settings',
 },
 {
 id: 'settings-light-surfaces',
 label: t('layout:search.items.settingsLightSurfaces.label'),
 description: t('layout:search.items.settingsLightSurfaces.description'),
 icon: Sun,
 to: '/admin/theme-settings#light-surfaces',
 category: 'Settings',
 keywords: [
 'light mode', 'light theme', 'light surfaces', 'light background',
 'light card', 'light border', 'day mode', 'light colors',
 ],
 permissions: ['settings.read', 'settings.write'],
 path: '/admin/theme-settings',
 },
 {
 id: 'settings-theme-mode',
 label: t('layout:search.items.settingsThemeMode.label'),
 description: t('layout:search.items.settingsThemeMode.description'),
 icon: Layers,
 to: '/admin/theme-settings#theme-mode',
 category: 'Settings',
 keywords: [
 'theme mode', 'default theme', 'light', 'dark', 'system theme',
 'toggle theme', 'theme switch',
 ],
 permissions: ['settings.read', 'settings.write'],
 path: '/admin/theme-settings',
 },
 {
 id: 'settings-layout',
 label: t('layout:search.items.settingsLayout.label'),
 description: t('layout:search.items.settingsLayout.description'),
 icon: Layout,
 to: '/admin/theme-settings#layout-radius',
 category: 'Settings',
 keywords: [
 'layout', 'border radius', 'roundness', 'spacing', 'corners',
 'rounded', 'pill', 'sharp',
 ],
 permissions: ['settings.read', 'settings.write'],
 path: '/admin/theme-settings',
 },
 {
 id: 'settings-custom-css',
 label: t('layout:search.items.settingsCustomCss.label'),
 description: t('layout:search.items.settingsCustomCss.description'),
 icon: Globe,
 to: '/admin/theme-settings#custom-css',
 category: 'Settings',
 keywords: [
 'custom css', 'css', 'custom styling', 'stylesheet', 'injection',
 'custom style', 'override', 'advanced styling',
 ],
 permissions: ['settings.read', 'settings.write'],
 path: '/admin/theme-settings',
 },
 {
 id: 'settings-sso',
 label: t('layout:search.items.settingsSso.label'),
 description: t('layout:search.items.settingsSso.description'),
 icon: ShieldCheck,
 to: '/admin/theme-settings#sso',
 category: 'Settings',
 keywords: [
 'sso', 'oauth', 'oidc', 'single sign-on', 'whmcs', 'paymenter',
 'external login', 'third-party login', 'identity provider', 'idp',
 'federated login', 'social login',
 ],
 permissions: ['settings.read', 'settings.write'],
 path: '/admin/theme-settings',
 },

 // ── Security Settings Deep Links ────────────────────────
 {
 id: 'settings-rate-limits',
 label: t('layout:search.items.settingsRateLimits.label'),
 description: t('layout:search.items.settingsRateLimits.description'),
 icon: Zap,
 to: '/admin/security',
 category: 'Settings',
 keywords: [
 'rate limit', 'throttle', 'requests per minute', 'rpm',
 'request limit', 'api limit', 'abuse prevention',
 'auth rate', 'file rate', 'console rate', 'agent rate',
 ],
 permissions: ['settings.read', 'settings.write'],
 path: '/admin/security',
 },
 {
 id: 'settings-lockout-policy',
 label: t('layout:search.items.settingsLockoutPolicy.label'),
 description: t('layout:search.items.settingsLockoutPolicy.description'),
 icon: Lock,
 to: '/admin/security',
 category: 'Settings',
 keywords: [
 'lockout', 'failed login', 'brute force', 'account lock',
 'login attempts', 'max attempts', 'lockout duration', 'lockout window',
 ],
 permissions: ['settings.read', 'settings.write'],
 path: '/admin/security',
 },
 {
 id: 'settings-auth-lockouts',
 label: t('layout:search.items.settingsAuthLockouts.label'),
 description: t('layout:search.items.settingsAuthLockouts.description'),
 icon: Lock,
 to: '/admin/security',
 category: 'Settings',
 keywords: [
 'lockout', 'locked account', 'locked out', 'unlock', 'locked email',
 'failed attempts', 'blocked',
 ],
 permissions: ['settings.read', 'settings.write'],
 path: '/admin/security',
 },
 {
 id: 'settings-file-tunnel',
 label: t('layout:search.items.settingsFileTunnel.label'),
 description: t('layout:search.items.settingsFileTunnel.description'),
 icon: FolderSync,
 to: '/admin/security',
 category: 'Settings',
 keywords: [
 'file tunnel', 'file transfer', 'upload limit', 'download limit',
 'file rate limit', 'concurrent files', 'tunnel settings',
 ],
 permissions: ['settings.read', 'settings.write'],
 path: '/admin/security',
 },
 {
 id: 'settings-audit-retention',
 label: t('layout:search.items.settingsAuditRetention.label'),
 description: t('layout:search.items.settingsAuditRetention.description'),
 icon: History,
 to: '/admin/security',
 category: 'Settings',
 keywords: [
 'audit retention', 'log retention', 'retention period', 'data retention',
 'log cleanup', 'log expiry',
 ],
 permissions: ['settings.read', 'settings.write'],
 path: '/admin/security',
 },

 // ── System Settings Deep Links ──────────────────────────
 {
 id: 'settings-smtp',
 label: t('layout:search.items.settingsSmtp.label'),
 description: t('layout:search.items.settingsSmtp.description'),
 icon: Mail,
 to: '/admin/system',
 category: 'Settings',
 keywords: [
 'smtp', 'email', 'mail', 'notification email', 'outbound email',
 'mail server', 'email server', 'from address', 'reply-to',
 'starttls', 'ssl', 'email pool',
 ],
 permissions: ['settings.read', 'settings.write', 'update.trigger'],
 path: '/admin/system',
 },
 {
 id: 'settings-mod-manager',
 label: t('layout:search.items.settingsModManager.label'),
 description: t('layout:search.items.settingsModManager.description'),
 icon: Key,
 to: '/admin/system',
 category: 'Settings',
 keywords: [
 'curseforge', 'modrinth', 'mod manager', 'mod api key',
 'mod download', 'mod platform', 'mod integration',
 ],
 permissions: ['settings.read', 'settings.write', 'update.trigger'],
 path: '/admin/system',
 },
 {
 id: 'settings-health',
 label: t('layout:search.items.settingsHealth.label'),
 description: t('layout:search.items.settingsHealth.description'),
 icon: MonitorDot,
 to: '/admin/system',
 category: 'Settings',
 keywords: [
 'health', 'status', 'uptime', 'database status', 'node status',
 'system health', 'platform status', 'monitoring', 'heartbeat',
 ],
 permissions: ['settings.read', 'settings.write', 'update.trigger'],
 path: '/admin/system',
 },

 // ── Node Settings Deep Links ────────────────────────────
 {
 id: 'settings-node-allocations',
 label: t('layout:search.items.settingsNodeAllocations.label'),
 description: t('layout:search.items.settingsNodeAllocations.description'),
 icon: Network,
 to: '/admin/nodes',
 category: 'Settings',
 keywords: [
 'allocation', 'ip pool', 'port allocation', 'cidr', 'ip address',
 'port range', 'network allocation', 'node allocation',
 'ipam', 'subnet', 'gateway',
 ],
 permissions: ['node.read', 'node.view_stats', 'node.create', 'node.update', 'node.delete', 'node.agent_control', 'node.manage_allocation', 'node.create_servers'],
 path: '/admin/nodes',
 },

 // ── Profile / Account Features ──────────────────────────
 {
 id: 'profile-2fa',
 label: t('layout:search.items.profile2fa.label'),
 description: t('layout:search.items.profile2fa.description'),
 icon: Smartphone,
 to: '/profile',
 category: 'Profile',
 keywords: [
 '2fa', 'two-factor', 'totp', 'authenticator', 'otp',
 'google authenticator', 'authy', 'security code',
 ],
 path: '/profile',
 },
 {
 id: 'profile-passkeys',
 label: t('layout:search.items.profilePasskeys.label'),
 description: t('layout:search.items.profilePasskeys.description'),
 icon: Fingerprint,
 to: '/profile',
 category: 'Profile',
 keywords: [
 'passkey', 'webauthn', 'biometric', 'fingerprint', 'face id',
 'security key', 'yubikey', 'passwordless', 'hardware key',
 ],
 path: '/profile',
 },
 {
 id: 'profile-sso',
 label: t('layout:search.items.profileSso.label'),
 description: t('layout:search.items.profileSso.description'),
 icon: Globe,
 to: '/profile',
 category: 'Profile',
 keywords: [
 'sso', 'oauth', 'linked account', 'external login', 'connected account',
 'whmcs login', 'paymenter login',
 ],
 path: '/profile',
 },
 {
 id: 'profile-sessions',
 label: t('layout:search.items.profileSessions.label'),
 description: t('layout:search.items.profileSessions.description'),
 icon: MonitorDot,
 to: '/profile',
 category: 'Profile',
 keywords: [
 'session', 'active session', 'devices', 'login session',
 'revoke session', 'sign out everywhere', 'logged in devices',
 ],
 path: '/profile',
 },
 {
 id: 'profile-api-keys',
 label: t('layout:search.items.profileApiKeys.label'),
 description: t('layout:search.items.profileApiKeys.description'),
 icon: Key,
 to: '/profile',
 category: 'Profile',
 keywords: [
 'api key', 'personal api key', 'token', 'api token',
 'personal token', 'developer key',
 ],
 path: '/profile',
 },
 {
 id: 'profile-audit-log',
 label: t('layout:search.items.profileAuditLog.label'),
 description: t('layout:search.items.profileAuditLog.description'),
 icon: History,
 to: '/profile',
 category: 'Profile',
 keywords: [
 'audit log', 'activity log', 'my activity', 'my history',
 'personal log', 'recent actions',
 ],
 path: '/profile',
 },
];

// ── Server Tab Definitions ────────────────────────────────

const buildServerTabs = (t: TFunction): { key: string; label: string; description: string; icon: LucideIcon; keywords: string[] }[] => [
 { key: 'console', label: t('layout:search.serverTabs.console.label'), description: t('layout:search.serverTabs.console.description'), icon: Terminal, keywords: ['terminal', 'command', 'output', 'logs', 'stdin', 'stdout'] },
 { key: 'files', label: t('layout:search.serverTabs.files.label'), description: t('layout:search.serverTabs.files.description'), icon: FolderOpen, keywords: ['file', 'files', 'browse', 'edit', 'upload', 'download', 'directory'] },
 { key: 'sftp', label: t('layout:search.serverTabs.sftp.label'), description: t('layout:search.serverTabs.sftp.description'), icon: FolderSync, keywords: ['sftp', 'ftp', 'file transfer', 'sftp credentials', 'sftp info'] },
 { key: 'backups', label: t('layout:search.serverTabs.backups.label'), description: t('layout:search.serverTabs.backups.description'), icon: HardDrive, keywords: ['backup', 'restore', 'snapshot', 'archive'] },
 { key: 'tasks', label: t('layout:search.serverTabs.tasks.label'), description: t('layout:search.serverTabs.tasks.description'), icon: Clock, keywords: ['task', 'schedule', 'cron', 'automate', 'recurring', 'backup schedule'] },
 { key: 'databases', label: t('layout:search.serverTabs.databases.label'), description: t('layout:search.serverTabs.databases.description'), icon: DbIcon, keywords: ['database', 'mysql', 'postgres', 'db'] },
 { key: 'metrics', label: t('layout:search.serverTabs.metrics.label'), description: t('layout:search.serverTabs.metrics.description'), icon: BarChart3, keywords: ['metrics', 'cpu', 'memory', 'ram', 'disk', 'network', 'usage', 'performance', 'graphs', 'charts'] },
 { key: 'alerts', label: t('layout:search.serverTabs.alerts.label'), description: t('layout:search.serverTabs.alerts.description'), icon: Bell, keywords: ['alert', 'notification', 'threshold', 'cpu alert', 'memory alert'] },
 { key: 'modManager', label: t('layout:search.serverTabs.modManager.label'), description: t('layout:search.serverTabs.modManager.description'), icon: Package, keywords: ['mod', 'mods', 'curseforge', 'modrinth', 'plugin', 'modpack'] },
 { key: 'pluginManager', label: t('layout:search.serverTabs.pluginManager.label'), description: t('layout:search.serverTabs.pluginManager.description'), icon: Plug, keywords: ['plugin', 'plugins', 'extension', 'bukkit', 'spigot', 'paper'] },
 { key: 'configuration', label: t('layout:search.serverTabs.configuration.label'), description: t('layout:search.serverTabs.configuration.description'), icon: Wrench, keywords: ['config', 'configuration', 'startup', 'jvm', 'flags', 'arguments', 'java options'] },
 { key: 'users', label: t('layout:search.serverTabs.users.label'), description: t('layout:search.serverTabs.users.description'), icon: Users, keywords: ['subuser', 'user', 'permission', 'access', 'share server', 'collaborator'] },
 { key: 'settings', label: t('layout:search.serverTabs.settings.label'), description: t('layout:search.serverTabs.settings.description'), icon: Settings, keywords: ['settings', 'rename', 'reinstall', 'preferences', 'server settings'] },
 { key: 'admin', label: t('layout:search.serverTabs.admin.label'), description: t('layout:search.serverTabs.admin.description'), icon: Shield, keywords: ['admin', 'owner', 'transfer', 'suspend', 'unsuspend', 'delete', 'reinstall'] },
];

const SERVER_TAB_PERMISSIONS: Record<string, readonly string[]> = {
 console: ['console.read'],
 files: ['file.read'],
 sftp: ['file.read'],
 backups: ['backup.read'],
 tasks: ['server.read', 'server.schedule'],
 databases: ['database.read'],
 metrics: ['server.read'],
 alerts: ['alert.read'],
 modManager: ['mods.manage'],
 pluginManager: ['plugins.manage'],
 configuration: ['server.read', 'server.startup', 'file.read', 'file.write'],
 users: ['server.read'],
 settings: ['server.update', 'server.install', 'server.reinstall', 'server.clone'],
 admin: [
  'server.startup', 'server.update', 'server.resources', 'server.network',
  'server.storage', 'server.rebuild', 'server.reinstall', 'server.kill',
  'server.transfer', 'server.migrate', 'server.suspend', 'server.archive',
  'server.delete', 'backup.create',
 ],
};

// ── Quick Actions ─────────────────────────────────────────
//
// Every action is gated by the permission its destination requires; the gate
// lives in the component (which reads the caller's permissions) so the list can
// stay a pure function here.

interface QuickActionDef extends Omit<SearchItem, 'category'> {
 /** Any one of these grants is enough to offer the action. */
 permissions: string[];
}

const buildQuickActions = (t: TFunction): QuickActionDef[] => [
 {
 id: 'action-create-server',
 label: t('layout:search.quickActions.createServer.label'),
 description: t('layout:search.quickActions.createServer.description'),
 icon: Plus,
 to: '/servers?action=create',
 keywords: ['create', 'new', 'deploy', 'provision', 'add server'],
 permissions: ['server.create'],
 },
 {
 id: 'action-create-backup',
 label: t('layout:search.quickActions.createBackup.label'),
 description: t('layout:search.quickActions.createBackup.description'),
 icon: HardDrive,
 to: '/servers',
 keywords: ['backup', 'snapshot', 'archive', 'save', 'new backup', 'create backup'],
 permissions: ['backup.create'],
 },
 {
 id: 'action-restart-server',
 label: t('layout:search.quickActions.restartServer.label'),
 description: t('layout:search.quickActions.restartServer.description'),
 icon: Zap,
 to: '/servers',
 keywords: ['restart', 'reboot', 'power cycle', 'bounce'],
 permissions: ['server.start', 'server.stop'],
 },
 {
 id: 'action-create-user',
 label: t('layout:search.quickActions.createUser.label'),
 description: t('layout:search.quickActions.createUser.description'),
 icon: Users,
 to: '/admin/users',
 keywords: ['user', 'account', 'invite', 'new user', 'create user', 'member'],
 permissions: ['user.create'],
 },
];

// ══════════════════════════════════════════════════════════════
// Component
// ══════════════════════════════════════════════════════════════

interface SearchPaletteProps {
 isOpen: boolean;
 onClose: () => void;
 onCreateServer?: () => void;
}

function SearchPalette({ isOpen, onClose, onCreateServer }: SearchPaletteProps) {
 const navigate = useNavigate();
  const { t } = useTranslation('layout');
 const { check: hasAccess } = useEffectiveAccess();
 const { data: servers, isLoading: serversLoading } = useServers();
 const { data: nodes, isLoading: nodesLoading } = useNodes();
 const { data: creationNodes = [] } = useCreationNodes();
 const { data: templates, isLoading: templatesLoading } = useTemplates();
 const { data: databaseHosts = [] } = useAvailableDatabaseHosts();
 const pluginTabs = usePluginTabs('admin');

 // ── Entity index from data already in the cache (no new requests, F12) ──
 //
 // Users, roles, API keys and alerts are only in the cache when the caller has
 // visited (or already loaded) those pages. Subscribe to cache events (rather
 // than building disabled query observers during render, which notifies other
 // subscribers mid-render) so the palette reacts when the cache fills or
 // updates while it stays open.
 const [cacheTick, setCacheTick] = useState(0);
 useEffect(() => {
   if (!isOpen) return undefined;
   return queryClient.getQueryCache().subscribe((event) => {
     if (event.type === 'added' || event.type === 'updated' || event.type === 'removed') {
       setCacheTick((tick) => tick + 1);
     }
   });
 }, [isOpen]);

 const cachedEntities = useMemo(() => {
   const firstList = <T,>(data: { users?: T[]; roles?: T[]; alerts?: T[] } | T[] | undefined): T[] => {
     if (!data) return [];
     if (Array.isArray(data)) return data;
     return data.users ?? data.roles ?? data.alerts ?? [];
   };
   const roleData = queryClient.getQueryData<Role[]>(qk.adminRoles());
   return {
     users: firstList<AdminUser>(queryClient.getQueryData(qk.adminUsers())),
     roles: Array.isArray(roleData) ? roleData : [],
     apiKeys: queryClient.getQueryData<ApiKey[]>(qk.apiKeys()) ?? [],
     alerts: firstList<Alert>(queryClient.getQueryData(qk.alerts())),
   };
   // eslint-disable-next-line react-hooks/exhaustive-deps -- cacheTick re-reads on cache events while open
 }, [cacheTick, isOpen]);

 const [query, setQuery] = useState('');
 const [selectedIndex, setSelectedIndex] = useState(0);
 const [activeCategory, setActiveCategory] = useState<SearchCategory | 'All'>('All');
 const inputRef = useRef<HTMLInputElement>(null);
 const listId = useId();
 // Captured during the first render (AppLayout mounts the palette only while
 // open), before Radix moves focus into the dialog.
 const returnFocusRef = useRef<HTMLElement | null>(
   typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
     ? document.activeElement
     : null,
 );
 const listRef = useRef<HTMLDivElement>(null);
 const prevIsOpenRef = useRef(false);

 // ── Static items (permission-filtered) ──

 const staticItems = useMemo((): SearchItem[] => {
 return buildStaticItems(t).filter((item) =>
  item.permissions ? hasAccess(item.permissions) : true,
 );
 }, [t, hasAccess]);

 // ── Dynamic items (servers, nodes, templates, server tabs, actions) ──

 const dynamicItems = useMemo((): SearchItem[] => {
 const items: SearchItem[] = [];

 // Servers + their tabs
 if (Array.isArray(servers)) {
 for (const server of servers) {
 items.push({
 id: `server-${server.id}`,
 label: server.name,
 description: server.node?.name || t('search.unknownNode'),
 icon: Server,
 to: `/servers/${server.id}`,
 category: 'Servers',
 keywords: [server.node?.name || '', server.status || '', 'game server'],
 path: `/servers/${server.id}`,
 });

 const target = { serverId: server.id };
 const hasDatabaseRead = hasAccess(['database.read'], { target });
 for (const tab of buildServerTabs(t)) {
 const required = SERVER_TAB_PERMISSIONS[tab.key];
 if (required && !hasAccess(required, { target })) continue;
 if (
 tab.key === 'databases' &&
 !canShowServerDatabasesTab({
 hasDatabaseRead,
 databaseAllocation: server.databaseAllocation,
 hostCount: databaseHosts.length,
 })
 ) {
 continue;
 }
 if (
 tab.key === 'sftp' &&
 !canShowServerSftpTab({
  hasFileRead: hasAccess(['file.read'], { target }),
  sftpEnabled: server.node?.sftpEnabled,
 })
 ) {
 continue;
 }
 if (tab.key === 'modManager' && !server.template?.features?.modManager) continue;
 if (tab.key === 'pluginManager' && !server.template?.features?.pluginManager) continue;
 items.push({
 id: `server-${server.id}-tab-${tab.key}`,
 label: t('search.serverTabTitle', { server: server.name, tab: tab.label }),
 description: tab.description,
 icon: tab.icon,
 to: `/servers/${server.id}/${tab.key}`,
 category: 'Server Tabs',
 keywords: [
 `${tab.label.toLowerCase()} ${server.name.toLowerCase()}`,
 `${server.name.toLowerCase()} ${tab.label.toLowerCase()}`,
 ...tab.keywords.map((k) => `${k} ${server.name.toLowerCase()}`),
 ],
 path: `/servers/${server.id}/${tab.key}`,
 });
 }
 }
 }

 // Nodes + allocation pages
 if (Array.isArray(nodes)) {
 for (const node of nodes) {
 if (!hasAccess(['node.read', 'admin.read'], { target: { nodeId: node.id } })) continue;
 items.push({
 id: `node-${node.id}`,
 label: node.name,
 description: t('search.hostWithServers', { host: node.hostname || node.publicAddress || '', servers: node._count?.servers ?? 0 }),
 icon: MonitorDot,
 to: `/admin/nodes/${node.id}`,
 category: 'Nodes',
 keywords: [node.hostname || '', node.publicAddress || '', 'node', 'machine'],
 badge: t('layout:nav.admin'),
 path: `/admin/nodes/${node.id}`,
 });
 items.push({
 id: `node-${node.id}-allocations`,
 label: t('search.nodeAllocations', { name: node.name }),
 description: t('search.nodeAllocationsDescription'),
 icon: Network,
 to: `/admin/nodes/${node.id}/allocations`,
 category: 'Nodes',
 keywords: [
 `${node.name.toLowerCase()} allocation`,
 `${node.name.toLowerCase()} ip pool`,
 `${node.name.toLowerCase()} ports`,
 'allocation', 'ip pool', 'cidr', 'port',
 ],
 badge: t('layout:nav.admin'),
 path: `/admin/nodes/${node.id}/allocations`,
 });
 }
 }

 // Templates
 if (Array.isArray(templates) && hasAccess(['template.read'], { includeTargets: false })) {
 for (const tmpl of templates) {
 items.push({
 id: `template-${tmpl.id}`,
 label: tmpl.name,
 description: tmpl.description || tmpl.nest?.name || t('search.serverTemplate'),
 icon: FileText,
 to: `/admin/templates/${tmpl.id}`,
 category: 'Templates',
 keywords: [tmpl.nest?.name || '', 'template', 'egg', 'server template'],
 badge: t('layout:nav.admin'),
 path: `/admin/templates/${tmpl.id}`,
 });
 }
 }

 // Users, roles, API keys and alerts — cached entities only.
 if (hasAccess(['user.read', 'user.update'], { includeTargets: false })) {
   for (const account of cachedEntities.users) {
     items.push({
       id: `user-${account.id}`,
       label: account.username,
       description: account.email,
       icon: Users,
       to: '/admin/users',
       category: 'Users & Roles',
       keywords: [account.email, 'user', 'account', 'member'],
       badge: t('layout:nav.users'),
       path: `/admin/users#${account.id}`,
     });
   }
 }
 if (hasAccess(['role.read', 'role.update'], { includeTargets: false })) {
   for (const role of cachedEntities.roles) {
     items.push({
       id: `role-${role.id}`,
       label: role.name,
       description: role.description || t('search.roleDescription'),
       icon: Shield,
       to: '/admin/roles',
       category: 'Users & Roles',
       keywords: ['role', 'permission', 'group', ...role.permissions.slice(0, 5)],
       badge: t('layout:nav.roles'),
       path: `/admin/roles#${role.id}`,
     });
   }
 }
 if (hasAccess(['apikey.read', 'apikey.write'], { includeTargets: false })) {
   for (const apiKey of cachedEntities.apiKeys) {
     const name = apiKey.name || apiKey.start || apiKey.prefix || apiKey.id.slice(0, 8);
     items.push({
       id: `api-key-${apiKey.id}`,
       label: name,
       description: apiKey.enabled ? t('search.apiKeyEnabled') : t('search.apiKeyDisabled'),
       icon: Key,
       to: '/admin/api-keys',
       category: 'Admin',
       keywords: ['api key', 'token', apiKey.start || '', apiKey.prefix || ''],
       badge: t('layout:nav.apiKeys'),
       path: `/admin/api-keys#${apiKey.id}`,
     });
   }
 }
 if (hasAccess(['alert.read', 'alert.update', 'settings.read'])) {
   for (const alert of cachedEntities.alerts) {
     items.push({
       id: `alert-${alert.id}`,
       label: alert.title,
       description: alert.server?.name || alert.node?.name || alert.message,
       icon: Bell,
       to: '/admin/alerts',
       category: 'Admin',
       keywords: ['alert', alert.severity, alert.type, alert.server?.name || ''],
       badge: t('layout:nav.alerts'),
       path: '/admin/alerts',
     });
   }
 }

 // Plugin tabs — the same source and compatibility-token rules as the rail.
 for (const tab of pluginTabs) {
   const allowed = tab.requiredPermissions?.length
     ? hasAccess(tab.requiredPermissions, { includeTargets: false })
     : hasAccess(['settings.read', 'settings.write', 'admin.read', 'admin.write'], { includeTargets: false });
   if (!allowed) continue;
   items.push({
     id: `plugin-tab-${tab.id}`,
     label: tab.label,
     description: t('search.pluginTab'),
     icon: Plug,
     to: `/admin/plugin/${tab.id}`,
     category: 'Plugins',
     keywords: ['plugin', 'extension', 'tab'],
     badge: t('layout:sections.plugins'),
     path: `/admin/plugin/${tab.id}`,
   });
 }

 // Only advertise an action when the caller can perform it.
 for (const action of buildQuickActions(t)) {
   const allowed = action.id === 'action-create-server'
     ? creationNodes.length > 0
     : hasAccess(action.permissions);
   if (!allowed) continue;
   const { permissions: _permissions, ...item } = action;
   items.push({ ...item, category: 'Actions' as SearchCategory });
 }

 return items;
 }, [servers, nodes, templates, databaseHosts.length, creationNodes, t, cachedEntities, pluginTabs, hasAccess]);

 // ── Combined ──

 const combinedItems = useMemo(
 () => [...staticItems, ...dynamicItems],
 [staticItems, dynamicItems],
 );

 // ── Available categories ──

 const categoryMeta = useMemo(() => buildCategoryMeta(t), [t]);
 const availableCategories = useMemo(() => {
 const cats = new Set<SearchCategory>();
 combinedItems.forEach((item) => cats.add(item.category));
 return CATEGORY_ORDER.filter((c) => cats.has(c));
 }, [combinedItems]);

 // ── Filtered by query + category ──

 const deferredQuery = useDeferredValue(query);

 const filteredItems = useMemo(() => {
 let items = combinedItems;

 if (activeCategory !== 'All') {
 items = items.filter((item) => item.category === activeCategory);
 }

 if (!deferredQuery.trim()) return items;

 const terms = deferredQuery.toLowerCase().split(/\s+/);

 return items.filter((item) => {
 const haystack = [
 item.label,
 item.description,
 item.path || '',
 item.badge || '',
 ...item.keywords,
 ]
 .join(' ')
 .toLowerCase();

 return terms.every((term) => haystack.includes(term));
 });
 }, [combinedItems, deferredQuery, activeCategory]);

 // ── Grouped results ──

 const groupedItems = useMemo(() => {
 const groups = new Map<SearchCategory, SearchItem[]>();
 filteredItems.forEach((item) => {
 const list = groups.get(item.category) || [];
 list.push(item);
 groups.set(item.category, list);
 });

 return CATEGORY_ORDER.filter((c) => groups.has(c)).map((category) => ({
 category,
 items: groups.get(category)!,
 }));
 }, [filteredItems]);

 // Keyboard order must match the grouped DOM order.
 const flatItems = useMemo(() => groupedItems.flatMap((group) => group.items), [groupedItems]);
 const flatIndexById = useMemo(
 () => new Map(flatItems.map((item, index) => [item.id, index])),
 [flatItems],
 );

 // ── Reset on open ──

 useEffect(() => {
 if (isOpen && !prevIsOpenRef.current) {
 setQuery('');
 setSelectedIndex(0);
 setActiveCategory('All');
 }
 prevIsOpenRef.current = isOpen;
 }, [isOpen]);

 const closeAndRestoreFocus = useCallback(() => {
 onClose();
 // Also restore focus for controlled callers that keep the component mounted
 // after onClose (Radix's own onCloseAutoFocus fires on the real unmount).
 requestAnimationFrame(() => {
 if (returnFocusRef.current?.isConnected) returnFocusRef.current.focus();
 });
 }, [onClose]);

 // Lock the page scroll while the palette is open (Radix still owns the
 // focus trap and aria-hidden background tightening, F34).
 useEffect(() => {
 if (!isOpen) return;
 const previousOverflow = document.body.style.overflow;
 document.body.style.overflow = 'hidden';
 return () => {
 document.body.style.overflow = previousOverflow;
 };
 }, [isOpen]);

 // Reset selection when query/category changes
 useEffect(() => {
 setSelectedIndex(0);
 }, [query, activeCategory]);

 // Scroll selected item into view
 useEffect(() => {
 if (isOpen && listRef.current && flatItems.length > 0) {
 const el = listRef.current.querySelector(`[data-index="${selectedIndex}"]`);
 if (el) el.scrollIntoView({ block: 'nearest' });
 }
 }, [isOpen, selectedIndex, flatItems.length]);

 // ── Handlers ──

 const handleKeyDown = useCallback(
 (e: React.KeyboardEvent) => {
 switch (e.key) {
 case 'ArrowDown':
 e.preventDefault();
 if (flatItems.length) setSelectedIndex((prev) => (prev + 1) % flatItems.length);
 break;
 case 'ArrowUp':
 e.preventDefault();
 if (flatItems.length) setSelectedIndex((prev) => (prev - 1 + flatItems.length) % flatItems.length);
 break;
 case 'Enter':
 e.preventDefault();
 if (flatItems[selectedIndex]) {
 const item = flatItems[selectedIndex];
 if (item.id === 'action-create-server' && onCreateServer) {
 onCreateServer();
 } else {
 navigate(item.to);
 }
 onClose();
 }
 break;
 case 'Backspace':
 if (!query && activeCategory !== 'All') {
 e.preventDefault();
 setActiveCategory('All');
 }
 break;
 }
 },
 [flatItems, selectedIndex, navigate, onClose, onCreateServer, query, activeCategory],
 );

 const handleItemClick = (item: SearchItem) => {
 if (item.id === 'action-create-server' && onCreateServer) {
 onCreateServer();
 } else {
 // A `#section` target (theme settings deep links) is honoured by the
 // destination page's own hash handling; pushing it is all the palette owes.
 navigate(item.to);
 }
 onClose();
 };

 const handleCategoryClick = (cat: SearchCategory | 'All') => {
 setActiveCategory(cat);
 setSelectedIndex(0);
 };

 const isLoading = serversLoading || nodesLoading || templatesLoading;

 // ── Render ──

 if (!isOpen) return null;

 return (
 <DialogPrimitive.Root open onOpenChange={(open) => { if (!open) closeAndRestoreFocus(); }}>
 <DialogPrimitive.Portal>
 <DialogPrimitive.Overlay className="fixed inset-0 z-[100] bg-[hsl(var(--scrim))] backdrop-blur-sm" />
 <DialogPrimitive.Content
 aria-label={t('common:actions.search')}
 aria-modal="true"
 aria-describedby={undefined}
 onOpenAutoFocus={(e) => { e.preventDefault(); inputRef.current?.focus(); }}
 onCloseAutoFocus={(e) => {
 e.preventDefault();
 if (returnFocusRef.current?.isConnected) returnFocusRef.current?.focus();
 }}
 className="fixed inset-0 z-[101] overflow-y-auto p-4 focus:outline-none"
 >
 {/* Modal */}
 <div
 className="relative mx-auto mt-[8vh] max-w-2xl animate-in fade-in-0 zoom-in-95 duration-150"
 onMouseDown={(e) => { if (e.target === e.currentTarget) closeAndRestoreFocus(); }}
 >
 <div className="overflow-hidden rounded-md border border-border/50 bg-card shadow-elevated">
 {/* ── Search Input ── */}
 <div className="flex items-center border-b border-border px-4">
 <Search className="h-5 w-5 shrink-0 text-muted-foreground" />
 <input
 ref={inputRef}
 type="text"
 value={query}
 onChange={(e) => setQuery(e.target.value)}
 onKeyDown={handleKeyDown}
 placeholder={t('search.placeholder')}
 aria-label={t('search.placeholder')}
 role="combobox"
 aria-autocomplete="list"
 aria-expanded={flatItems.length > 0}
 aria-controls={listId}
 aria-busy={isLoading}
 aria-activedescendant={flatItems[selectedIndex] ? `${listId}-option-${selectedIndex}` : undefined}
 className="flex-1 border-none bg-transparent px-3 py-4 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-0"
 />
 {isLoading && (
 <span role="status" aria-label={t('common:actions.loading')}>
 <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-hidden="true" />
 </span>
 )}
 <button
 type="button"
 onClick={closeAndRestoreFocus}
 aria-label={t('search.close')}
 className="ml-2 rounded-sm p-1.5 text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground"
 >
 <X className="h-4 w-4" />
 </button>
 </div>

 {/* ── Category Pills (visible when no query) ── */}
 {!query.trim() && availableCategories.length > 1 && (
 <div className="sticky top-0 z-10 flex gap-1.5 overflow-x-auto border-b border-border bg-card px-4 py-2 scrollbar-hide">
 <button
 type="button"
 onClick={() => handleCategoryClick('All')}
 className={cn(
 'shrink-0 h-7 rounded-sm px-3 text-mini font-medium transition-colors',
 activeCategory === 'All'
 ? 'bg-primary text-primary-foreground shadow-sm'
 : 'text-muted-foreground hover:bg-surface-2 hover:text-foreground',
 )}
 >
 {t('search.all')}
 </button>
 {availableCategories.map((cat) => {
 const meta = categoryMeta[cat];
 const CatIcon = meta.icon;
 return (
 <button
 key={cat}
 type="button"
 onClick={() => handleCategoryClick(cat)}
 className={cn(
 'flex h-7 shrink-0 items-center gap-1.5 rounded-sm px-3 text-mini font-medium transition-colors',
 activeCategory === cat
 ? 'bg-primary text-primary-foreground shadow-sm'
 : 'text-muted-foreground hover:bg-surface-2 hover:text-foreground',
 )}
 >
 <CatIcon className="h-3 w-3" />
 {meta.label}
 </button>
 );
 })}
 </div>
 )}

 {/* ── Results List ── */}
 <div ref={listRef} id={listId} role="listbox" aria-label={t('search.placeholder')} aria-busy={isLoading} className="max-h-[55vh] overflow-y-auto py-2">
 {flatItems.length === 0 ? (
 <div className="py-12 text-center">
 <Search className="mx-auto mb-3 h-10 w-10 text-muted-foreground/40" aria-hidden="true" />
 <p className="text-sm font-medium text-muted-foreground">{t('search.noResults')}</p>
 <p className="mt-1 text-xs text-muted-foreground/70">
 {t('search.noResultsHint')}
 </p>
 </div>
 ) : (
 <div className="space-y-1 px-2">
 {groupedItems.map(({ category, items }) => {
 const meta = categoryMeta[category];
 const CatIcon = meta.icon;

 return (
 <div key={category} role="group" aria-label={meta.label}>
 {/*
 Header is the group's accessible name; the listbox owns the options, so
 it is presentational and must not add its own row semantics.
 */}
 <div role="presentation" className="sticky top-0 z-10 flex items-center gap-2 bg-card px-2 py-1.5">
 <CatIcon className={cn('h-3 w-3', meta.color)} aria-hidden="true" />
 <span className="type-overline">
 {meta.label}
 </span>
 <span className="type-numeric text-micro text-muted-foreground/70">
 {items.length}
 </span>
 </div>

 {/* Items */}
 {items.map((item) => {
 const globalIndex = flatIndexById.get(item.id) ?? -1;
 const isSelected = globalIndex === selectedIndex;
 const Icon = item.icon;

 return (
 <button
 key={item.id}
 type="button"
 data-index={globalIndex}
 id={`${listId}-option-${globalIndex}`}
 role="option"
 aria-selected={isSelected}
 tabIndex={-1}
 onMouseEnter={() => setSelectedIndex(globalIndex)}
 onClick={() => handleItemClick(item)}
 className={cn(
 'flex w-full items-center gap-3 rounded-sm px-3 py-2.5 text-left transition-colors duration-fast',
 isSelected
 ? 'bg-primary/10 text-foreground'
 : 'text-foreground hover:bg-primary/10',
 )}
 >
 <Icon
 className={cn(
 'h-4 w-4 shrink-0 transition-colors',
 isSelected ? 'text-primary' : 'text-muted-foreground',
 )}
 />

 <div className="min-w-0 flex-1">
 <div className="flex items-center gap-2">
 <span className="truncate text-sm font-medium">
 {item.label}
 </span>
 {item.badge && (
 <span className="shrink-0 rounded-sm bg-surface-3 px-1.5 py-0.5 text-micro font-semibold uppercase text-muted-foreground">
 {item.badge}
 </span>
 )}
 </div>
 <p className="truncate type-meta">
 {item.description}
 </p>
 </div>

 {isSelected && (
 <kbd className="shrink-0 rounded-sm bg-surface-2 px-1.5 py-0.5 font-mono text-micro text-muted-foreground">
 ↵
 </kbd>
 )}
 </button>
 );
 })}
 </div>
 );
 })}
 </div>
 )}
 </div>

 {/* ── Footer ── */}
 <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-t border-border px-4 py-2.5">
 <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-mini text-muted-foreground/70">
 <span className="flex items-center gap-1">
 <kbd className="rounded-sm bg-surface-2 px-1.5 py-0.5 font-mono text-micro">
 {typeof navigator !== 'undefined' && /Mac/.test(navigator.platform) ? '⌘K' : 'Ctrl+K'}
 </kbd>
 {t('search.hints.open')}
 </span>
 <span className="flex items-center gap-1">
 <kbd className="rounded-sm bg-surface-2 px-1.5 py-0.5 font-mono text-micro">↑↓</kbd>
 {t('search.hints.navigate')}
 </span>
 <span className="flex items-center gap-1">
 <kbd className="rounded-sm bg-surface-2 px-1.5 py-0.5 font-mono text-micro">↵</kbd>
 {t('search.hints.select')}
 </span>
 <span className="flex items-center gap-1">
 <kbd className="rounded-sm bg-surface-2 px-1.5 py-0.5 font-mono text-micro">esc</kbd>
 {t('search.hints.close')}
 </span>
 </div>
 <div className="type-numeric text-mini text-muted-foreground/70">
 {t('search.resultCount', { count: flatItems.length })}
 </div>
 </div>
 </div>
 </div>
 </DialogPrimitive.Content>
 </DialogPrimitive.Portal>
 </DialogPrimitive.Root>
 );
}

export default SearchPalette;
