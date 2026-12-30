export const normalizePhoneKey = (phone) => {
  const raw = String(phone ?? '');
  return raw.replace(/\D/g, '');
};

export const getCustomerPhoneValidationError = (phone) => {
  if (!String(phone ?? '').trim()) return 'El teléfono es obligatorio.';
  if (!normalizePhoneKey(phone)) return 'Escribe un teléfono que contenga al menos un dígito.';
  return '';
};

export const toIndexedPhoneKey = (phone) => {
  const normalized = normalizePhoneKey(phone);
  return normalized.length > 0 ? normalized : null;
};

export const isCustomerPhoneActive = (customer = {}) => Boolean(
  customer
  && customer.isActive !== false
  && !customer.deletedAt
  && !customer.deletedTimestamp
  && !customer.deleted_at
);

export const getCustomerPhoneIndexKey = (customer = {}, existingCustomer = null) => {
  if (!isCustomerPhoneActive(customer)) return null;

  const phoneKey = toIndexedPhoneKey(customer.phone ?? existingCustomer?.phone);
  if (!phoneKey) return null;

  const hasConflictReason = Object.prototype.hasOwnProperty.call(customer, 'conflictReason');
  const conflictReason = hasConflictReason
    ? customer.conflictReason
    : existingCustomer?.conflictReason;
  if (conflictReason !== 'DUPLICATE_PHONE') return phoneKey;

  const conflictSnapshot = customer.conflictCloudSnapshot
    || customer.latestCloudSnapshot
    || customer.conflictBaseSnapshot
    || existingCustomer?.conflictCloudSnapshot
    || existingCustomer?.latestCloudSnapshot
    || existingCustomer?.conflictBaseSnapshot;
  const conflictedPhoneKey = toIndexedPhoneKey(
    conflictSnapshot?.phone ?? existingCustomer?.phone ?? customer.phone
  );

  return conflictedPhoneKey === phoneKey ? null : phoneKey;
};

export const buildPhoneBuckets = (customers = []) => {
  const buckets = new Map();

  customers.forEach((customer) => {
    if (!isCustomerPhoneActive(customer)) return;
    const phoneKey = toIndexedPhoneKey(customer?.phone);
    if (!phoneKey) return;

    if (!buckets.has(phoneKey)) {
      buckets.set(phoneKey, []);
    }

    buckets.get(phoneKey).push(customer);
  });

  return buckets;
};

export const getPhoneConflictGroups = (customers = []) => {
  const buckets = buildPhoneBuckets(customers);

  return Array.from(buckets.entries())
    .filter(([, records]) => records.length > 1)
    .map(([phoneKey, records]) => ({ phoneKey, records }));
};

export const summarizePhoneConflictGroups = (groups = [], max = 3) => {
  if (!Array.isArray(groups) || groups.length === 0) return '';

  return groups
    .slice(0, max)
    .map(({ phoneKey, records }) => `${phoneKey} (${records.length})`)
    .join(', ');
};
