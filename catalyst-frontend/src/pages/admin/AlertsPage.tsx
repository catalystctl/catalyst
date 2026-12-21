import AlertsPage from '../alerts/AlertsPage';

function AdminAlertsPage() {
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <AlertsPage scope="all" showAdminTargets />
    </div>
  );
}

export default AdminAlertsPage;
