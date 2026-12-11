import { Link } from 'react-router-dom';
import NetworkIdentifier from './NetworkIdentifier';
import { hostEntityPath } from '@/services/hosts';
import { ouiVendor } from '@/services/oui';

export default function HostMacLink({ mac, customer }: { mac?: string | null; customer?: string }) {
  if (!mac || !/^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(mac)) {
    return <NetworkIdentifier value={mac} kind="mac" />;
  }
  const vendor = ouiVendor(mac);
  return (
    <Link to={hostEntityPath(mac, customer)} onClick={event => event.stopPropagation()}
      title={vendor ? mac + ' · ' + vendor : mac}>
      <NetworkIdentifier value={mac} kind="mac" title={vendor ? mac + ' · ' + vendor : mac} />
    </Link>
  );
}
