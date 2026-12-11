import { useMemo, useState } from 'react';
import { useScope } from '@/contexts/ScopeContext';

export function useHostCustomer(explicit?: string) {
  const { effectiveCustomerId, customers, initialized } = useScope();
  const [chosen, setChosen] = useState<string>();
  const active = useMemo(() => customers.filter(c => c.status === 'ACTIVE')
    .map(c => ({ value: c.customerId, label: c.name || c.customerId })), [customers]);
  const customer = initialized
    ? explicit || effectiveCustomerId || (active.some(row => row.value === chosen) ? chosen : undefined)
      || (active.length === 1 ? active[0].value : undefined)
    : undefined;
  return { customer, initialized, options: active, choose: setChosen, needsChoice: !explicit && !effectiveCustomerId };
}

