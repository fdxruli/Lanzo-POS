import { useMemo } from 'react';
import { useAppStore } from '../../store/useAppStore';
import { resolveBusinessTypes } from '../../utils/businessType';
import ProductFormV2 from './form-v2/ProductFormV2';

/** The stable ProductsPage contract and canonical product-form entrypoint. */
export default function ProductForm(props) {
  const companyProfile = useAppStore((state) => state.companyProfile);
  const businessTypes = useMemo(() => resolveBusinessTypes(companyProfile?.business_type)
    .filter(({ status }) => status === 'known' || status === 'explicit_other')
    .map(({ value }) => value), [companyProfile?.business_type]);

  return <ProductFormV2 {...props} businessTypes={businessTypes} />;
}
