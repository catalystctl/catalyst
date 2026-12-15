import {
  Package, Puzzle, Terminal, FolderOpen, HardDrive, Clock, Database, BarChart3, Bell, Wrench, Users, Settings, Shield, FolderSync, Activity, BookOpen,
} from 'lucide-react';

export const TAB_KEYS = [
  // A template's operator guide (#450) leads when the template ships one.
  'overview',
  'console',
  'files',
  'sftp',
  'backups',
  'tasks',
  'databases',
  'metrics',
  'alerts',
  'activity',
  'modManager',
  'pluginManager',
  'configuration',
  'users',
  'settings',
  'admin',
] as const;

export type TabKey = (typeof TAB_KEYS)[number];

export const tabIcons: Record<
 TabKey,
 React.ComponentType<{ className?: string }>
> = {
 overview: BookOpen,
 console: Terminal,
 files: FolderOpen,
 sftp: FolderSync,
 backups: HardDrive,
 tasks: Clock,
 databases: Database,
 metrics: BarChart3,
 alerts: Bell,
 activity: Activity,
 modManager: Package,
 pluginManager: Puzzle,
 configuration: Wrench,
 users: Users,
 settings: Settings,
 admin: Shield,
};


