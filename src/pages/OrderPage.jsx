import useKitchenOrdersCloud from '../hooks/restaurant/useKitchenOrdersCloud';
import CloudKitchenMonitorRest8Container from '../components/restaurant/CloudKitchenMonitorRest8Container';
import LocalKitchenMonitor from '../components/restaurant/LocalKitchenMonitor';
import { useAppStore } from '../store/useAppStore';
import { useActorAccess } from '../services/auth/useActorAccess';
import { kitchenAuthority } from '../services/restaurant/kitchenAccess';
import NoPermission from '../components/common/NoPermission';
import './OrderPage.css';
import './OrderPageCloud.css';

export default function OrdersPage() {
  const kitchenCloud = useKitchenOrdersCloud();
  const businessTypes = useAppStore((state) => state.companyProfile?.business_type);
  const license = useAppStore((state) => state.licenseDetails);
  const { canAccessPermission } = useActorAccess();
  const authority = kitchenAuthority(businessTypes, license);

  if (!canAccessPermission('orders') || authority === 'unavailable') return <NoPermission />;

  if (authority === 'cloud' && kitchenCloud.isCloudKdsEnabled) {
    return (
      <div className="kds-container mode-cloud">
        <CloudKitchenMonitorRest8Container kitchenCloud={kitchenCloud} />
      </div>
    );
  }

  if (authority === 'local') return <LocalKitchenMonitor />;
  return <p role="status">El monitor Cloud no está disponible. Verifica la licencia y la conexión.</p>;
}
