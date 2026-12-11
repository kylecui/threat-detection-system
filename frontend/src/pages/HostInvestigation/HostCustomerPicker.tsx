import { Select } from 'antd';
import type { useHostCustomer } from './useHostCustomer';

export function HostCustomerPicker({ scope }: { scope: ReturnType<typeof useHostCustomer> }) {
  if (!scope.needsChoice || !scope.options.length) return null;
  return <Select aria-label="客户" placeholder="选择客户" options={scope.options} value={scope.customer}
    onChange={scope.choose} style={{ minWidth: 180 }} />;
}
