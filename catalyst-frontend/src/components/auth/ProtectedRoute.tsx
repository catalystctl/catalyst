import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router';
import { useAuthStore } from '../../stores/authStore';
import { useEffectiveAccess } from '../../hooks/useEffectiveAccess';
import {
  ADMIN_PERMISSIONS,
  hasAnyAdminPermission,
  hasAnyPermission,
} from '../../utils/permissions';
import LoadingSpinner from '../shared/LoadingSpinner';

export { ADMIN_PERMISSIONS, hasAnyAdminPermission, hasAnyPermission };

type Props = {
  children: ReactNode;
  requireAdmin?: boolean;
  requireAdminWrite?: boolean;
  requirePermissions?: string[];
  redirectTo?: string;
};

function ProtectedRoute({ children, requireAdmin, requireAdminWrite, requirePermissions, redirectTo }: Props) {
  const location = useLocation();
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const isReady = useAuthStore((s) => s.isReady);
  const { check, isLoading: accessLoading } = useEffectiveAccess();
  const requiresAccessGate = Boolean(requireAdmin || requireAdminWrite || requirePermissions);

  const hasAdminAccess = check(ADMIN_PERMISSIONS, { includeTargets: false });
  const hasAdminWrite = check(['admin.write'], { includeTargets: false });
  const hasRequiredAccess = requirePermissions
    ? check(requirePermissions)
    : hasAdminAccess;

  if (!isReady || (isAuthenticated && requiresAccessGate && accessLoading)) {
    return (
      <div className="grid min-h-[50dvh] place-items-center">
        <LoadingSpinner />
      </div>
    );
  }

  if (!isAuthenticated) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }

  if (requireAdminWrite && !hasAdminWrite) {
    return <Navigate to={redirectTo ?? '/dashboard'} replace />;
  }

  if (requirePermissions && !hasRequiredAccess) {
    return <Navigate to={redirectTo ?? '/dashboard'} replace />;
  }

  if (requireAdmin && !hasAdminAccess) {
    return <Navigate to={redirectTo ?? '/dashboard'} replace />;
  }

  return children;
}

export default ProtectedRoute;
