/**
 * Warm a route's lazy chunk on hover/focus so the click renders at once.
 * The specifiers match App.tsx's lazy() imports, so Vite serves one chunk.
 */
const loaders: Array<[string, () => Promise<unknown>]> = [
  ['/dashboard', () => import('../pages/dashboard/DashboardPage')],
  ['/servers', () => import('../pages/servers/ServersPage')],
  ['/profile', () => import('../pages/ProfilePage')],
  ['/admin/nodes', () => import('../pages/admin/NodesPage')],
  ['/admin/templates', () => import('../pages/templates/TemplatesPage')],
  ['/admin/users', () => import('../pages/admin/UsersPage')],
  ['/admin/roles', () => import('../pages/admin/RolesPage')],
  ['/admin/api-keys', () => import('../pages/ApiKeysPage')],
  ['/admin/database', () => import('../pages/admin/DatabasePage')],
  ['/admin/system-errors', () => import('../pages/admin/SystemErrorsPage')],
  ['/admin/system', () => import('../pages/admin/SystemPage')],
  ['/admin/environment', () => import('../pages/admin/EnvironmentPage')],
  ['/admin/security', () => import('../pages/admin/SecurityPage')],
  ['/admin/theme-settings', () => import('../pages/admin/ThemeSettingsPage')],
  ['/admin/migration', () => import('../pages/admin/MigrationPage')],
  ['/admin/alerts', () => import('../pages/admin/AlertsPage')],
  ['/admin/audit-logs', () => import('../pages/admin/AuditLogsPage')],
  ['/admin/plugins/marketplace', () => import('../pages/admin/plugins/MarketplacePage')],
  ['/admin/plugins', () => import('../pages/admin/PluginsPage')],
  ['/admin', () => import('../pages/admin/AdminDashboardPage')],
];

const warmed = new Set<string>();

export function prefetchRoute(to: string): void {
  const hit = loaders.find(([path]) => to === path);
  if (!hit || warmed.has(hit[0])) return;
  warmed.add(hit[0]);
  // A failed prefetch is harmless: the real navigation retries the import.
  hit[1]().catch(() => warmed.delete(hit[0]));
}
