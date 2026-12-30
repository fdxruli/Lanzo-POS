import { db, STORES } from './dexie';
import { handleDexieError, validateOrThrow, DatabaseError, DB_ERROR_CODES } from './utils';
import { generateID } from '../utils';
import {
  buildPhoneBuckets,
  getCustomerPhoneIndexKey,
  isCustomerPhoneActive,
  toIndexedPhoneKey
} from './customerPhoneUtils';
import { normalizeCustomerDebtCents } from './customerDebtIndex';

// Importamos los esquemas de validacion existentes
import { productSchema } from '../../schemas/productSchema';
import { customerSchema } from '../../schemas/customerSchema';

const SCHEMAS = {
  [STORES.MENU]: productSchema,
  [STORES.CUSTOMERS]: customerSchema
};

const PHONE_FIELD = 'phone';

const buildPhoneConstraintError = (message, details = {}) => {
  return new DatabaseError(DB_ERROR_CODES.CONSTRAINT_VIOLATION, message, {
    field: PHONE_FIELD,
    actionable: 'CHECK_FORM',
    ...details
  });
};

const applyCustomerWriteMetadata = (dataToSave, existingRecord) => {
  const now = new Date().toISOString();

  if (!dataToSave.createdAt) {
    dataToSave.createdAt = existingRecord?.createdAt || now;
  }

  dataToSave.updatedAt = now;
};

const applyCustomerPhonePolicy = async (dataToSave, existingRecord) => {
  const allCustomers = await db.table(STORES.CUSTOMERS).toArray();
  const buckets = buildPhoneBuckets(allCustomers);

  const currentId = dataToSave.id || existingRecord?.id || null;
  const effectiveCustomer = { ...existingRecord, ...dataToSave };
  if (!isCustomerPhoneActive(effectiveCustomer)) {
    delete dataToSave.phoneKey;
    return allCustomers.filter((customer) => (
      customer.id !== currentId
      && !isCustomerPhoneActive(customer)
      && toIndexedPhoneKey(customer.phoneKey ?? customer.phone) === toIndexedPhoneKey(dataToSave.phone)
      && customer.phoneKey
    ));
  }

  const incomingPhoneKey = getCustomerPhoneIndexKey(effectiveCustomer, existingRecord);

  if (!incomingPhoneKey) {
    delete dataToSave.phoneKey;
    return [];
  }

  const samePhoneRecords = (buckets.get(incomingPhoneKey) || [])
    .filter((customer) => customer.id !== currentId);

  if (samePhoneRecords.length > 0) {
    throw buildPhoneConstraintError('El telefono ya esta registrado para otro cliente.');
  }

  dataToSave.phoneKey = incomingPhoneKey;
  return allCustomers.filter((customer) => (
    customer.id !== currentId
    && !isCustomerPhoneActive(customer)
    && toIndexedPhoneKey(customer.phoneKey ?? customer.phone) === incomingPhoneKey
    && customer.phoneKey
  ));
};

const clearInactivePhoneIndex = async (table, customers = []) => {
  for (const customer of customers) {
    await table.where('id').equals(customer.id).modify((record) => {
      delete record.phoneKey;
    });
  }
};

/**
 * Repositorio Generico para operaciones CRUD basicas.
 * Incluye validacion Zod automatica y manejo de errores estandarizado.
 */
export const generalRepository = {
  async getAll(storeName) {
    try {
      return await db.table(storeName).toArray();
    } catch (error) {
      if (error?.name === 'DatabaseError') throw error;
      throw handleDexieError(error, `Get All ${storeName}`);
    }
  },

  async getById(storeName, id) {
    try {
      return await db.table(storeName).get(id);
    } catch (error) {
      if (error?.name === 'DatabaseError') throw error;
      throw handleDexieError(error, `Get By ID ${storeName}`);
    }
  },

  async save(storeName, data) {
    try {
      if (storeName === STORES.CUSTOMERS) {
        return await db.transaction('rw', [db.table(storeName)], async () => {
          const table = db.table(storeName);
          const dataToSave = { ...data };
          const existingRecord = data?.id ? await table.get(data.id) : null;
          applyCustomerWriteMetadata(dataToSave, existingRecord);
          const inactiveIndexOwners = await applyCustomerPhonePolicy(dataToSave, existingRecord);

          if (existingRecord) {
            // Directory writes cannot alter the customer's financial projection.
            dataToSave.debt = existingRecord.debt;
            dataToSave.debtCents = existingRecord.debtCents ?? existingRecord.debt_cents;
          } else {
            dataToSave.debtCents = normalizeCustomerDebtCents(dataToSave.debt ?? 0);
          }

          const validatedData = validateOrThrow(SCHEMAS[storeName], dataToSave, `Save ${storeName}`);
          await clearInactivePhoneIndex(table, inactiveIndexOwners);
          if (existingRecord) {
            // Keep the IndexedDB financial hooks out of directory edits.
            delete validatedData.debt;
            delete validatedData.debtCents;
            await table.update(data.id, validatedData);
            if (!dataToSave.phoneKey) {
              await table.where('id').equals(data.id).modify((record) => {
                delete record.phoneKey;
              });
            }
          } else {
            await table.put(validatedData);
          }

          return { success: true };
        });
      }

      const dataToSave = { ...data };
      const existingRecord = data?.id
        ? await db.table(storeName).get(data.id)
        : null;

      if (storeName === STORES.MENU && dataToSave.name) {
        dataToSave.name_lower = dataToSave.name.toLowerCase();
      }

      if (storeName === STORES.MENU && dataToSave.committedStock === undefined) {
        dataToSave.committedStock = existingRecord?.committedStock ?? 0;
      }

      if (storeName === STORES.PRODUCT_BATCHES && dataToSave.committedStock === undefined) {
        dataToSave.committedStock = existingRecord?.committedStock ?? 0;
      }

      const schema = SCHEMAS[storeName];
      const validatedData = validateOrThrow(schema, dataToSave, `Save ${storeName}`);

      if (data?.id && existingRecord) {
        await db.table(storeName).update(data.id, validatedData);
      } else {
        await db.table(storeName).put(validatedData);
      }

      return { success: true };
    } catch (error) {
      if (error?.name === 'DatabaseError') throw error;
      throw handleDexieError(error, `Save ${storeName}`);
    }
  },

  async saveBulk(storeName, dataArray) {
    try {
      if (storeName === STORES.CUSTOMERS) {
        return await db.transaction('rw', [db.table(storeName)], async () => {
          const table = db.table(storeName);
          const rows = Array.isArray(dataArray) ? dataArray : [];
          const existingRows = await table.toArray();
          const existingById = new Map(existingRows.map((customer) => [customer.id, customer]));
          const incomingIds = rows.map((customer) => customer?.id).filter(Boolean);
          if (new Set(incomingIds).size !== incomingIds.length) {
            throw buildPhoneConstraintError('El lote contiene más de un registro con el mismo ID de cliente.', {
              actionable: 'CHECK_FORM'
            });
          }

          const replacingIds = new Set(incomingIds);
          const buckets = buildPhoneBuckets(existingRows.filter((customer) => !replacingIds.has(customer.id)));
          const normalizedRows = [];
          const inactiveIndexOwners = [];

          rows.forEach((item, index) => {
            const existingRecord = existingById.get(item?.id);
            const processed = { ...item };
            const now = new Date().toISOString();
            processed.createdAt = existingRecord?.createdAt || processed.createdAt || now;
            processed.updatedAt = now;
            if (existingRecord) {
              processed.debt = existingRecord.debt;
              processed.debtCents = existingRecord.debtCents ?? existingRecord.debt_cents;
              if (processed.creditLimit === undefined) processed.creditLimit = existingRecord.creditLimit;
            } else {
              processed.debtCents = normalizeCustomerDebtCents(processed.debt ?? 0);
            }

            const effectiveCustomer = { ...existingRecord, ...processed };
            const contactKey = isCustomerPhoneActive(effectiveCustomer)
              ? toIndexedPhoneKey(effectiveCustomer.phone)
              : null;
            const phoneKey = getCustomerPhoneIndexKey(effectiveCustomer, existingRecord);
            if (contactKey) {
              const owners = buckets.get(contactKey) || [];
              const remainsQuarantined = !phoneKey && effectiveCustomer.conflictReason === 'DUPLICATE_PHONE';
              if (owners.length > 0 && !remainsQuarantined) {
                throw buildPhoneConstraintError('El telefono ya esta registrado para otro cliente.', {
                  actionable: 'CHECK_FORM'
                });
              }
              const staleOwners = existingRows.filter((customer) => (
                customer.id !== processed.id
                && !isCustomerPhoneActive(customer)
                && customer.phoneKey
                && toIndexedPhoneKey(customer.phoneKey ?? customer.phone) === contactKey
              ));
              inactiveIndexOwners.push(...staleOwners);
              buckets.set(contactKey, [...owners, effectiveCustomer]);
              if (phoneKey) processed.phoneKey = phoneKey;
              else delete processed.phoneKey;
            } else {
              delete processed.phoneKey;
              const staleOwners = existingRows.filter((customer) => (
                customer.id !== processed.id
                && !isCustomerPhoneActive(customer)
                && customer.phoneKey
                && toIndexedPhoneKey(customer.phoneKey ?? customer.phone) === toIndexedPhoneKey(effectiveCustomer.phone)
              ));
              inactiveIndexOwners.push(...staleOwners);
            }

            const validated = validateOrThrow(SCHEMAS[storeName], processed, `Bulk Save ${storeName} (Index ${index})`);
            if (existingRecord) {
              delete validated.debt;
              delete validated.debtCents;
            }
            if (!phoneKey) delete validated.phoneKey;
            normalizedRows.push({ id: processed.id, existingRecord, validated, phoneKey });
          });

          await clearInactivePhoneIndex(table, inactiveIndexOwners);
          const newRows = [];
          for (const { id, existingRecord, validated, phoneKey } of normalizedRows) {
            if (existingRecord) {
              await table.update(id, validated);
              if (!phoneKey) {
                await table.where('id').equals(id).modify((record) => {
                  delete record.phoneKey;
                });
              }
            } else {
              newRows.push(validated);
            }
          }
          if (newRows.length > 0) await table.bulkPut(newRows);
          return { success: true };
        });
      }

      const schema = SCHEMAS[storeName];

      const validItems = dataArray.map((item, index) => {
        const processed = { ...item };

        if (storeName === STORES.MENU && processed.name) {
          processed.name_lower = processed.name.toLowerCase();
        }

        if (storeName === STORES.MENU && processed.committedStock === undefined) {
          processed.committedStock = 0;
        }

        if (storeName === STORES.PRODUCT_BATCHES && processed.committedStock === undefined) {
          processed.committedStock = 0;
        }

        return validateOrThrow(schema, processed, `Bulk Save ${storeName} (Index ${index})`);
      });

      await db.table(storeName).bulkPut(validItems);
      return { success: true };
    } catch (error) {
      if (error?.name === 'DatabaseError') throw error;
      throw handleDexieError(error, `Bulk Save ${storeName}`);
    }
  },

  async delete(storeName, id) {
    try {
      await db.table(storeName).delete(id);
      return { success: true };
    } catch (error) {
      if (error?.name === 'DatabaseError') throw error;
      throw handleDexieError(error, `Delete ${storeName}`);
    }
  },

  async recycle(sourceStore, trashStore, id, reason = 'Eliminado por usuario') {
    try {
      await db.transaction('rw', [sourceStore, trashStore], async () => {
        const item = await db.table(sourceStore).get(id);

        if (!item) {
          throw new Error('ItemNotFound');
        }

        const deletedItem = {
          ...item,
          deletedTimestamp: new Date().toISOString(),
          deletedReason: reason,
          originalStore: sourceStore
        };

        await db.table(trashStore).put(deletedItem);
        await db.table(sourceStore).delete(id);
      });

      return { success: true };
    } catch (error) {
      if (error.message === 'ItemNotFound') {
        return { success: false, message: 'El item ya no existe' };
      }
      if (error?.name === 'DatabaseError') throw error;
      throw handleDexieError(error, `Recycle ${sourceStore}`);
    }
  },

  /**
   * Eliminación suave con cascadeo configurable.
   *
   * PATRÓN UNIFICADO: Esta función centraliza todo el patrón de soft delete
   * con opciones de cascadeo, reemplazando los tres patrones inconsistentes:
   * - saveDataSafe + deleteDataSafe (manual)
   * - recycleData
   * - transacción directa (deleteCategoryCascading)
   *
   * @param {string} sourceStore - Tienda origen (ej: STORES.MENU)
   * @param {string} trashStore - Tienda papelera (ej: STORES.DELETED_MENU)
   * @param {string} id - ID del registro a eliminar
   * @param {object} options - Opciones de cascadeo
   * @param {object} options.cascade - Objeto con configuraciones de cascadeo
   *   - updates: Array de { store, index, value, field } para modificar registros relacionados
   *   - deletes: Array de { store, index, value } para eliminar registros relacionados
   * @param {string} options.reason - Razón de eliminación (default: 'Eliminado por usuario')
   * @returns {Promise<object>} { success: boolean, message?: string, error?: DatabaseError }
   *
   * @example
   * // Eliminar producto moviendo a papelera
   * softDeleteWithCascade(STORES.MENU, STORES.DELETED_MENU, productId)
   *
   * @example
   * // Eliminar categoría con cascadeo a productos
   * softDeleteWithCascade(STORES.CATEGORIES, STORES.DELETED_CATEGORIES, categoryId, {
   *   cascade: {
   *     updates: [
   *       { store: STORES.MENU, index: 'categoryId', value: categoryId, field: 'categoryId', setTo: '' }
   *     ]
   *   }
   * })
   */
  async softDeleteWithCascade(sourceStore, trashStore, id, options = {}) {
    const { cascade = {}, reason = 'Eliminado por usuario' } = options;
    const { updates = [], deletes = [] } = cascade;

    const transactionStores = [
      ...new Set([
        sourceStore,
        trashStore,
        ...updates.map(u => u.store),
        ...deletes.map(d => d.store)
      ].filter(Boolean))
    ];

    try {
      await db.transaction('rw', transactionStores, async () => {
        const item = await db.table(sourceStore).get(id);

        if (!item) {
          throw new Error('ItemNotFound');
        }

        const deletedItem = {
          ...item,
          deletedTimestamp: new Date().toISOString(),
          deletedReason: reason,
          originalStore: sourceStore
        };

        await db.table(trashStore).put(deletedItem);
        await db.table(sourceStore).delete(id);

        for (const update of updates) {
          const { store, index, value, field, setTo } = update;
          await db.table(store)
            .where(index).equals(value)
            .modify({ [field]: setTo });
        }

        for (const del of deletes) {
          const { store, index, value } = del;
          await db.table(store).where(index).equals(value).delete();
        }
      });

      return { success: true };
    } catch (error) {
      if (error.message === 'ItemNotFound') {
        return { success: false, message: 'El item ya no existe' };
      }
      if (error?.name === 'DatabaseError') throw error;
      throw handleDexieError(error, `Soft Delete with Cascade ${sourceStore}`);
    }
  },

  async findByIndex(storeName, indexName, value) {
    try {
      return await db.table(storeName).where(indexName).equals(value).toArray();
    } catch (error) {
      if (error?.name === 'DatabaseError') throw error;
      throw handleDexieError(error, `Find By Index ${storeName}`);
    }
  },

  async getMultiple(storeName, ids) {
    try {
      return await db.table(storeName).bulkGet(ids);
    } catch (error) {
      if (error?.name === 'DatabaseError') throw error;
      throw handleDexieError(error, `Bulk Get ${storeName}`);
    }
  },

  /**
   * Eliminación masiva segura por claves.
   * Usa bulkDelete de Dexie para operaciones eficientes en lote.
   */
  async bulkDelete(storeName, keys) {
    try {
      await db.table(storeName).bulkDelete(keys);
      return { success: true };
    } catch (error) {
      if (error?.name === 'DatabaseError') throw error;
      throw handleDexieError(error, `Bulk Delete ${storeName}`);
    }
  },

  /**
   * Limpia completamente una tienda (todos los registros).
   * Usa clear() de Dexie para máxima eficiencia.
   */
  async clearStore(storeName) {
    try {
      await db.table(storeName).clear();
      return { success: true };
    } catch (error) {
      if (error?.name === 'DatabaseError') throw error;
      throw handleDexieError(error, `Clear Store ${storeName}`);
    }
  }
};

export const categoriesRepository = {
  async saveCategory(categoryData) {
    const isNew = !categoryData.id;

    const displayName = categoryData.name.trim();
    const comparisonName = displayName.replace(/\s+/g, '').toLowerCase();

    const existing = await db.table(STORES.CATEGORIES)
      .filter(c => c.name.replace(/\s+/g, '').toLowerCase() === comparisonName && c.isActive !== false)
      .first();

    if (existing && existing.id !== categoryData.id) {
      throw new DatabaseError(DB_ERROR_CODES.CONSTRAINT_VIOLATION, 'Ya existe una categoria activa con este nombre.');
    }

    const payload = {
      id: categoryData.id || generateID('cat'),
      name: displayName,
      color: categoryData.color || '#cccccc',
      sortOrder: Number(categoryData.sortOrder) || 0,
      isActive: true,
      updatedAt: new Date().toISOString(),
      ...(isNew && { createdAt: new Date().toISOString() })
    };

    await db.table(STORES.CATEGORIES).put(payload);
    return payload;
  },

  async softDeleteCategory(categoryId) {
    const category = await db.table(STORES.CATEGORIES).get(categoryId);
    if (!category) return { success: false, message: 'Categoria no encontrada' };

    await db.table(STORES.CATEGORIES).update(categoryId, {
      isActive: false,
      deletedAt: new Date().toISOString()
    });

    return { success: true };
  },

  async getActiveCategories() {
    const categories = await db.table(STORES.CATEGORIES)
      .filter(c => c.isActive !== false)
      .toArray();

    return categories.sort((a, b) => a.sortOrder - b.sortOrder);
  }
};
