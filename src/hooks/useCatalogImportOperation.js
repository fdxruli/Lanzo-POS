import { useSyncExternalStore } from 'react';
import {
  getCatalogImportOperation,
  subscribeCatalogImportOperation
} from '../services/backup/catalogImportOperation';

export const useCatalogImportOperation = () => useSyncExternalStore(
  subscribeCatalogImportOperation,
  getCatalogImportOperation,
  () => null
);
