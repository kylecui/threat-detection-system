import { describe, expect, it } from 'vitest';
import { parseAssetCsv } from '@/pages/HostInvestigation/assetCsv';
import { ouiVendor } from './oui';

describe('offline asset lookup and CSV import', () => {
  it('matches an IEEE prefix and leaves a locally administered MAC unassigned', () => {
    expect(ouiVendor('00:00:0c:00:00:01')).toBe('Cisco');
    expect(ouiVendor('02:00:0c:00:00:01')).toBeUndefined();
  });

  it('keeps quoted commas and requires an explicit type', () => {
    expect(parseAssetCsv('kind,value,name,tag,owner\r\nMAC,00:00:0C:12:34:56,"Core, west",prod,Alex'))
      .toEqual([{ kind: 'MAC', value: '00:00:0C:12:34:56', name: 'Core, west', tag: 'prod', owner: 'Alex' }]);
    expect(() => parseAssetCsv('kind,value,name,tag,owner\nMAC,AB,"not closed')).toThrow();
  });
});
