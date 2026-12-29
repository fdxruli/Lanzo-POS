import { operationalSurface, protectedSurface } from '../pwa/bootSurface';
import useKitchenOrdersCloud from '../hooks/restaurant/useKitchenOrdersCloud';
import CloudKitchenMonitorRest8Container from '../components/restaurant/CloudKitchenMonitorRest8Container';
import LocalKitchenMonitor from '../components/restaurant/LocalKitchenMonitor';
import KitchenReview from '../components/restaurant/KitchenReview';
import { useAppStore } from '../store/useAppStore';
import { useActorAccess } from '../services/auth/useActorAccess';
import { hasKitchenContext, kitchenAuthority } from '../services/restaurant/kitchenAccess';
import NoPermission from '../components/common/NoPermission';
import './OrderPage.css';
import './OrderPageCloud.css';

export default function OrdersPage() {
  const kitchenCloud = useKitchenOrdersCloud();
  const businessTypes = useAppStore((state) => state.companyProfile?.business_type);
  const license = useAppStore((state) => state.licenseDetails);
  const { canAccessPermission, runtimeSnapshot } = useActorAccess();
  const authority = kitchenAuthority(businessTypes, license);
  const contextKey = JSON.stringify([businessTypes, license, runtimeSnapshot?.generation, runtimeSnapshot?.actorKey]);

  if (!canAccessPermission('orders') || !hasKitchenContext(businessTypes, license)) return <NoPermission />;

  if (authority === 'cloud' && kitchenCloud.isCloudKdsEnabled) {
    return (
      <div ref={kitchenCloud.isLoading ? undefined : operationalSurface} className="kds-container mode-cloud">
        <CloudKitchenMonitorRest8Container kitchenCloud={kitchenCloud} />
        <KitchenReview key={contextKey} />
      </div>
    );
  }

  if (authority === 'local') return <><LocalKitchenMonitor key={contextKey} /><KitchenReview key={contextKey} /></>;
  return <><p ref={protectedSurface} role="status">La autoridad de cocina no está disponible. Verifica la licencia y la conexión.</p><KitchenReview key={contextKey} /></>;
}
