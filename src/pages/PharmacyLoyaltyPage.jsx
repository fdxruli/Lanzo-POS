import { protectedSurface } from '../pwa/bootSurface';
import { lazy, Suspense } from 'react';
import { useAppStore } from '../store/useAppStore';
import { useSettingsAccess, useSettingsActionGuard } from '../services/auth/useSettingsAccess';
import { evaluatePharmacyLoyaltyAccess } from '../services/auth/pharmacyLoyaltyAccess';
import { getLicenseKeyFromDetails } from '../services/sync/syncConstants';
import NoPermission from '../components/common/NoPermission';

const WalletPanelLoadFailure = () => (
  <section className="ui-card pharmacy-wallet-settings" role="status" aria-labelledby="wallet-load-failure-title">
    <h2 id="wallet-load-failure-title">Monedero de farmacia</h2>
    <p>No se pudo cargar este panel. Recarga la página cuando tengas conexión para intentarlo de nuevo.</p>
  </section>
);

const PharmacyWalletSettings = lazy(() => (
  import('../components/settings/PharmacyWalletSettings').catch(() => ({
    default: WalletPanelLoadFailure
  }))
));

const getContextKey = ({
  licenseDetails,
  companyProfile,
  licenseStatus,
  licenseValidation,
  gracePeriodEnds,
  settingsAccess
}) => (
  JSON.stringify({
    licenseKey: getLicenseKeyFromDetails(licenseDetails || {}),
    planCode: licenseDetails?.plan_code || licenseDetails?.plan?.code || null,
    licenseValid: licenseDetails?.valid === true,
    licenseStatus,
    licenseValidation,
    gracePeriodEnds,
    businessTypes: Array.isArray(companyProfile?.business_type)
      ? companyProfile.business_type
      : [companyProfile?.business_type].filter(Boolean),
    actorKey: settingsAccess.actorKey,
    generation: settingsAccess.generation,
    tenant: {
      opaqueId: settingsAccess.runtimeSnapshot?.tenant?.opaqueId || null,
      databaseName: settingsAccess.runtimeSnapshot?.tenant?.databaseName || null,
      generation: settingsAccess.runtimeSnapshot?.tenant?.generation ?? null
    }
  })
);

export default function PharmacyLoyaltyPage() {
  const licenseDetails = useAppStore((state) => state.licenseDetails);
  const companyProfile = useAppStore((state) => state.companyProfile);
  const appStatus = useAppStore((state) => state.appStatus);
  const licenseStatus = useAppStore((state) => state.licenseStatus);
  const licenseValidation = useAppStore((state) => state.licenseValidation);
  const gracePeriodEnds = useAppStore((state) => state.gracePeriodEnds);
  const settingsAccess = useSettingsAccess();
  const captureSettingsAction = useSettingsActionGuard();
  const loyaltyAccess = evaluatePharmacyLoyaltyAccess({
    licenseDetails,
    companyProfile,
    appStatus,
    licenseStatus,
    licenseValidation,
    gracePeriodEnds,
    settingsAccess
  });

  if (!loyaltyAccess.canManage) return <NoPermission />;

  if (!loyaltyAccess.isEligible) {
    return (
      <main className="ui-page pharmacy-loyalty-page" aria-labelledby="pharmacy-loyalty-title">
        <header className="ui-page__header"><h1 className="ui-page__title" id="pharmacy-loyalty-title">Fidelización</h1></header>
        <section ref={protectedSurface} className="ui-card" role="status">
          <h2>Monedero de farmacia no disponible</h2>
          <p>Esta sección requiere una licencia Farmacia Pro Cloud vigente y sus capacidades cloud habilitadas.</p>
        </section>
      </main>
    );
  }

  const licenseKey = getLicenseKeyFromDetails(licenseDetails || {});
  const contextKey = getContextKey({
    licenseDetails,
    companyProfile,
    licenseStatus,
    licenseValidation,
    gracePeriodEnds,
    settingsAccess
  });

  return (
    <main className="ui-page pharmacy-loyalty-page" aria-labelledby="pharmacy-loyalty-title">
      <header className="ui-page__header"><h1 className="ui-page__title" id="pharmacy-loyalty-title">Fidelización</h1></header>
      <Suspense fallback={(
        <section className="ui-card pharmacy-wallet-settings" aria-busy="true">
          <h2>Monedero de farmacia</h2>
          <p role="status">Cargando configuración cloud…</p>
        </section>
      )}>
        <PharmacyWalletSettings
          licenseKey={licenseKey}
          contextKey={contextKey}
          captureSettingsAction={captureSettingsAction}
        />
      </Suspense>
    </main>
  );
}
