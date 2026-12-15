import { lazy } from 'react';

export const ServerOverviewTab = lazy(() => import('./tabs/ServerOverviewTab'));
export const ServerConsoleTab = lazy(() => import('./ServerConsoleTab.js'));
export const ServerSftpTab = lazy(() => import('./tabs/ServerSftpTab'));
export const ServerTasksTab = lazy(() => import('./tabs/ServerTasksTab'));
export const ServerDatabasesTab = lazy(() => import('./tabs/ServerDatabasesTab'));
export const ServerMetricsTab = lazy(() => import('./tabs/ServerMetricsTab'));
export const ServerSettingsTab = lazy(() => import('./tabs/ServerSettingsTab'));
export const ServerAdminTab = lazy(() => import('./tabs/ServerAdminTab'));
export const ServerUsersTab = lazy(() => import('./tabs/ServerUsersTab'));
export const ServerConfigurationTab = lazy(() => import('./tabs/ServerConfigurationTab'));
export const ServerModManagerTab = lazy(() => import('./tabs/ServerModManagerTab'));
export const ServerPluginManagerTab = lazy(() => import('./tabs/ServerPluginManagerTab'));
export const ServerActivityLogTab = lazy(() => import('./tabs/ServerActivityLogTab'));
export const AlertsPage = lazy(() => import('../../pages/alerts/AlertsPage.js'));
// Files + backups are heavy (Monaco, uploader, archive UI) and sit inside the
// tab content Suspense below — lazy so opening a server does not preload them (F2).
export const FileManager = lazy(() => import('../files/FileManager.js'));
export const BackupSection = lazy(() => import('../backups/BackupSection.js'));


export function TabSkeleton() {
 return (
 <div className="flex h-96 items-center justify-center">
 <div className="h-8 w-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
 </div>
 );
}

