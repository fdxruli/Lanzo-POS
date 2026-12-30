import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The component and transition rules remain real. Only the read RPC is replaced
// with a synthetic response; no network or business write is permitted.
export default defineConfig({
  root: process.cwd(),
  plugins: [react(), {
    name: 'synthetic-fulfillment-read',
    enforce: 'pre',
    transform(code, id) {
      if (id.endsWith('/src/services/ecommerce/ecommercePosConversionServiceBase.js')) {
        const start = code.indexOf('export async function inspectEcommercePosOrderFinancialState({');
        const body = code.indexOf('} = {}) {', start);
        if (start < 0 || body < 0) throw new Error('Inspection fixture injection failed');
        const index = body + '} = {}) {'.length;
        return code.slice(0, index) + `\n return { outcome: 'indeterminate', message: 'Consulta sintética de solo lectura: identificador 11111111-2222-3333-4444-555555555555, la revisión conserva sus referencias originales y no se inicia ningún cobro.' };\n` + code.slice(index);
      }
      if (!id.endsWith('/src/services/ecommerce/ecommerceOrderFulfillmentService.js')) return null;
      const signature = 'export async function getEcommerceOrderFulfillment({';
      const start = code.indexOf(signature);
      const body = code.indexOf('} = {}) {', start);
      if (start < 0 || body < 0) throw new Error('Fulfillment fixture injection failed');
      const index = body + '} = {}) {'.length;
      return code.slice(0, index) + '\n  return { success: true, order: globalThis.__posUiFixtureOrder };\n' + code.slice(index);
    }
  }]
});
