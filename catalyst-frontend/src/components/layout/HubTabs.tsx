import { Link, useLocation } from 'react-router';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { useAuthStore } from '../../stores/authStore';
import { hasAnyPermission } from '../auth/ProtectedRoute';
import { buildHubs, hubForPath } from './navSections';
import { prefetchRoute } from '../../lib/routePrefetch';

/** Tab bar shared by the member pages of one sidebar hub. */
export default function HubTabs() {
  const { t } = useTranslation('layout');
  const { pathname } = useLocation();
  const userPermissions = useAuthStore((s) => s.user?.permissions);
  const permissions = userPermissions ?? [];
  const hubs = buildHubs(t)
    .map((hub) => ({ ...hub, members: hub.members.filter((m) => hasAnyPermission(permissions, m.permissions ?? [])) }))
    .filter((hub) => hub.members.length > 0);
  const hub = hubForPath(hubs, pathname);
  if (!hub || hub.members.length < 2) return null;

  const active = hub.members
    .filter((m) => pathname === m.to || pathname.startsWith(`${m.to}/`))
    .sort((a, b) => b.to.length - a.to.length)[0];

  return (
    <nav aria-label={hub.label} className="mb-4 flex shrink-0 gap-1 overflow-x-auto border-b border-border/60 [scrollbar-width:none]">
      {hub.members.map((m) => {
        const Icon = m.icon;
        const isActive = active?.to === m.to;
        return (
          <Link
            key={m.to}
            to={m.to}
            aria-current={isActive ? 'page' : undefined}
            onMouseEnter={() => prefetchRoute(m.to)}
            onFocus={() => prefetchRoute(m.to)}
            className={cn(
              '-mb-px flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-2 text-data transition-colors',
              isActive
                ? 'border-primary text-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground',
            )}
          >
            <Icon className="h-3.5 w-3.5" />
            {m.label}
          </Link>
        );
      })}
    </nav>
  );
}
