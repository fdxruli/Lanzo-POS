import { createRoot } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import '../../../src/index.css';
import '../../../src/styles/design-tokens.css';
import '../../../src/styles/buttons.css';
import '../../../src/styles/ui-card.css';
import MessageModal from '../../../src/components/common/MessageModal.jsx';
import PharmacyWalletSettings from '../../../src/components/settings/PharmacyWalletSettings.jsx';

const captureSettingsAction = () => ({
  assertCurrent: (permission) => {
    if (permission !== 'settings_controls') throw new Error('QA_PERMISSION_DENIED');
    return { tenant: { opaqueId: 'qa-fixture', databaseName: 'qa_fixture', generation: 1 } };
  }
});

const router = createMemoryRouter([{
  path: '/',
  element: (
    <main className="ui-page pharmacy-loyalty-page" aria-labelledby="pharmacy-loyalty-title">
      <header className="ui-page__header">
        <h1 className="ui-page__title" id="pharmacy-loyalty-title">Fidelización · QA local</h1>
        <p>Catálogo Cloud sintético para validar interfaz; no hay datos de clientes ni operaciones financieras.</p>
      </header>
      <PharmacyWalletSettings
        licenseKey="fixture-license"
        contextKey="fixture-tenant:fixture-license:fixture-actor:g1"
        captureSettingsAction={captureSettingsAction}
      />
      <MessageModal />
    </main>
  )
}]);

createRoot(document.getElementById('root')).render(<RouterProvider router={router} />);
