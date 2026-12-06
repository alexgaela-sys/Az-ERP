// A re-render-safe data version for the ERP database.
//
// erpDb.getSnapshot() returns the SAME object on every call and mutate()
// edits it in place, so array references (db.salesInvoices, db.cheques,
// db.journalEntries …) never change. A useMemo whose dependency list holds
// one of those arrays therefore never recomputes after a save, and the
// screen keeps showing the numbers it computed on first render — the
// "screens don't refresh after saving" bug of the 2026-12-06 test report
// (bank statement stuck at 0 with a phantom reconciliation difference, the
// invoice counter, the cheque list).
//
// Put `dbVersion` in the dependency list of any memo that reads db arrays.
import { useEffect, useState } from 'react';
import { erpDb } from '../services/db';

export function useDbVersion(): number {
  const [version, setVersion] = useState(() => erpDb.getVersion());
  useEffect(() => {
    return erpDb.subscribe(() => setVersion(erpDb.getVersion()));
  }, []);
  return version;
}
