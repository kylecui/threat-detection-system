import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Modal } from 'antd';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clearReadCache } from '@/services/readCache';
import NotificationConfig from '../Configuration/NotificationConfig';
import ThreatList from '../ThreatList';
import AlertCenter from '../AlertCenter';
import HostInventory from '../HostInvestigation/Inventory';
import { DevicesTab } from '../CustomersAndDevices';

type Row = Record<string, unknown>;
interface TestColumn {
  title?: ReactNode;
  render?: (value: unknown, row: Row) => ReactNode;
}

interface TestTableProps {
  dataSource?: Row[];
  columns?: TestColumn[];
  pagination?: false | { total?: number; pageSize?: number; onChange?: (page: number, size: number) => void };
  expandable?: {
    expandedRowKeys: string[];
    onExpand: (expanded: boolean, row: Row) => void;
    expandedRowRender: (row: Row) => ReactNode;
  };
}

function TestTable({ dataSource, columns, pagination, expandable }: TestTableProps) {
  return <div>
    {dataSource?.map(row => {
      const mac = String(row.attackMac);
      const open = expandable?.expandedRowKeys.includes(mac) ?? false;
      return <Fragment key={String(row.id ?? mac)}>
        <div>
          {expandable && <button aria-label={open ? 'Collapse row' : 'Expand row'}
            onClick={() => expandable.onExpand(!open, row)} />}
          {String(row.attackIp ?? row.title ?? '')}
          {columns?.find(column => column.title === 'common.actions')?.render?.(undefined, row)}
        </div>
        {open && expandable?.expandedRowRender(row)}
      </Fragment>;
    })}
    {pagination && (pagination.total ?? 0) > (pagination.pageSize ?? 20)
      && <button title="2" onClick={() => pagination.onChange?.(2, pagination.pageSize ?? 20)}>2</button>}
  </div>;
}

vi.mock('antd', async (importOriginal) => {
  const original = await importOriginal<typeof import('antd')>();
  return {
    ...original,
    Table: TestTable,
    DatePicker: { ...original.DatePicker, RangePicker: () => null },
    message: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
  };
});

interface TestDeviceTableProps extends TestTableProps {
  request?: () => Promise<{ data: Row[] }>;
  params?: Record<string, unknown>;
}

vi.mock('@ant-design/pro-components', async (importOriginal) => {
  const original = await importOriginal<typeof import('@ant-design/pro-components')>();
  function TestProTable({ request, params, ...table }: TestDeviceTableProps) {
    const read = useRef(request);
    const [rows, setRows] = useState<Row[]>();
    const scope = JSON.stringify(params);
    useEffect(() => { read.current = request; }, [request]);
    useEffect(() => {
      let active = true;
      void read.current?.().then(response => { if (active) setRows(response.data); });
      return () => { active = false; };
    }, [scope]);
    return <TestTable {...table} dataSource={rows} />;
  }
  return { ...original, ProTable: TestProTable };
});

function blobText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

const mocks = vi.hoisted(() => ({
  scope: { effectiveCustomerId: 'customer-a', tenantId: 1, initialized: true, customers: [] },
  role: 'SUPER_ADMIN',
  get: vi.fn(),
  put: vi.fn(),
  post: vi.fn(),
  delete: vi.fn(),
  inventory: vi.fn(),
  getDevices: vi.fn(),
}));

vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});
vi.mock('@/contexts/ScopeContext', () => ({ useScope: () => mocks.scope }));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { username: 'admin' }, hasRole: (role: string) => mocks.role === role }),
}));
vi.mock('@/hooks/usePermission', () => ({
  usePermission: () => ({
    isSuperAdmin: mocks.role === 'SUPER_ADMIN',
    isTenantAdmin: mocks.role === 'TENANT_ADMIN',
    isCustomerAdmin: mocks.role === 'CUSTOMER_ADMIN',
    canAccess: (roles: string[]) => roles.includes(mocks.role),
  }),
}));
vi.mock('@/services/api', () => ({
  default: { get: mocks.get, put: mocks.put, post: mocks.post, delete: mocks.delete },
}));
vi.mock('@/services/hosts', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/services/hosts')>();
  return { ...original, hosts: { ...original.hosts, inventory: mocks.inventory } };
});
vi.mock('@/services/customer', () => ({ default: { getDevices: mocks.getDevices } }));
vi.mock('../HostInvestigation/AssetNoteDialog', () => ({
  default: ({ customer }: { customer: string }) => <div>note dialog for {customer}</div>,
}));
vi.mock('@/components/DeviceControlPanel', () => ({
  default: ({ customerId, devSerial }: { customerId: string; devSerial: string }) => (
    <div>{customerId}/{devSerial}</div>
  ),
}));

const mac = 'AA:BB:CC:DD:EE:FF';
const time = '2026-12-25T09:00:00Z';
const threatGroup = {
  attackMac: mac, customerId: 'customer-a', maxThreatLevel: 'HIGH', maxThreatScore: 80,
  assessmentCount: 1, totalAttackCount: 3, tierCount: 1, latestAssessmentTime: time,
};
const alertGroup = {
  attackMac: mac, maxSeverity: 'HIGH', maxThreatScore: 80,
  alertCount: 1, unresolvedCount: 1, latestAlertTime: time,
};
const threat = {
  id: 42, attackMac: mac, threatLevel: 'HIGH', assessmentTime: time, attackCount: 3,
  detectionTier: 1, threatScore: 80, attackIp: '192.0.2.42',
};
const resultPage = (content: unknown[], totalElements = content.length) => ({
  data: { content, totalElements, number: 0, size: 20 },
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function renderPage(Component: React.ComponentType) {
  const view = render(<Component />, { wrapper: MemoryRouter });
  return () => view.rerender(<Component />);
}

beforeEach(() => {
  mocks.scope.effectiveCustomerId = 'customer-a';
  mocks.scope.tenantId = 1;
  mocks.role = 'SUPER_ADMIN';
  mocks.get.mockReset();
  mocks.put.mockReset();
  mocks.post.mockReset();
  mocks.delete.mockReset();
  mocks.inventory.mockReset();
  mocks.getDevices.mockReset();
  clearReadCache();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('resets the notification form, drops the old customer response and disables writes on failure', async () => {
  mocks.role = 'TENANT_ADMIN';
  const old = deferred<{ data: { webhookUrl: string } }>();
  const current = deferred<never>();
  mocks.get.mockResolvedValueOnce({ data: { webhookUrl: 'https://old.example/alerts' } })
    .mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  const rerender = renderPage(NotificationConfig);

  expect(await screen.findByDisplayValue('https://old.example/alerts')).toBeEnabled();
  expect(mocks.get.mock.calls[0][0]).toBe('/api/v1/customers/customer-a/notification-config');
  fireEvent.click(screen.getByRole('button', { name: /common\.refresh$/ }));
  const oldSignal = mocks.get.mock.calls[1][1].signal as AbortSignal;

  mocks.scope.effectiveCustomerId = 'customer-b';
  rerender();
  expect(oldSignal.aborted).toBe(true);
  await act(async () => current.reject(new Error('load failed')));
  await act(async () => old.resolve({ data: { webhookUrl: 'https://stale.example/alerts' } }));
  expect(await screen.findByText('notificationConfig.preferenceLoadFailed')).toBeVisible();
  expect(screen.getByLabelText('Webhook URL')).toHaveValue('');
  expect(screen.getByRole('button', { name: /notificationConfig\.savePreference$/ })).toBeDisabled();
  expect(screen.getByRole('button', { name: /notificationConfig\.testNotification$/ })).toBeDisabled();
  expect(mocks.put).not.toHaveBeenCalled();
  mocks.role = 'CUSTOMER_USER';
  rerender();
  expect(screen.queryByRole('button', { name: /notificationConfig\.savePreference$/ })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /notificationConfig\.testNotification$/ })).not.toBeInTheDocument();
});

it('resets grouped pagination after filtering and exports the current grouped data', async () => {
  mocks.get.mockResolvedValue(resultPage([threatGroup], 40));
  const blobs: Blob[] = [];
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL(blob: Blob) { blobs.push(blob); return 'blob:fixture'; }
    static revokeObjectURL() { /* The fixture URL has no backing resource. */ }
  });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  renderPage(ThreatList);

  fireEvent.click(await screen.findByTitle('2'));
  await waitFor(() => expect(mocks.get).toHaveBeenLastCalledWith('/api/v1/assessment/grouped',
    expect.objectContaining({ params: expect.objectContaining({ page: 1 }) })));
  fireEvent.change(screen.getByLabelText('threatList.searchAttackMac'),
    { target: { value: mac } });
  await waitFor(() => expect(mocks.get).toHaveBeenLastCalledWith('/api/v1/assessment/grouped',
    expect.objectContaining({ params: expect.objectContaining({ page: 0, attack_mac: mac }) })));
  fireEvent.click(screen.getByRole('button', { name: /threatList\.exportCsv$/ }));
  fireEvent.click(screen.getByRole('button', { name: /threatList\.exportJson$/ }));
  expect(blobs.map(blob => blob.type)).toEqual(['text/csv;charset=utf-8;', 'application/json;charset=utf-8;']);
  expect(await blobText(blobs[0])).toContain('customer-a,AA:BB:CC:DD:EE:FF,HIGH,80,1');
  expect(JSON.parse(await blobText(blobs[1]))).toEqual([expect.objectContaining({
    attackMac: mac, totalAttackCount: 3, assessmentCount: 1,
  })]);
});

it('refreshes the grouped threat and its expanded rows after deletion', async () => {
  let deleted = false;
  mocks.get.mockImplementation((url: string) => {
    if (url.endsWith('/grouped')) return Promise.resolve(resultPage([threatGroup]));
    return Promise.resolve(resultPage(deleted ? [] : [threat]));
  });
  mocks.delete.mockImplementation(async () => { deleted = true; clearReadCache(); });
  const confirm = vi.spyOn(Modal, 'confirm').mockImplementation(() => ({ destroy: vi.fn(), update: vi.fn() }));
  renderPage(ThreatList);

  fireEvent.click(await screen.findByLabelText('Expand row'));
  expect(await screen.findByText('192.0.2.42')).toBeInTheDocument();
  fireEvent.click(screen.getByLabelText('threatList.deleteThreatRecordAria'));
  const onOk = confirm.mock.calls[0][0].onOk;
  await act(async () => { await onOk?.(); });
  expect(mocks.delete).toHaveBeenCalledWith('/api/v1/assessment/42');
  expect(mocks.get.mock.calls.filter(([url]) => url.endsWith('/grouped'))).toHaveLength(2);
  expect(mocks.get.mock.calls.filter(([url]) => url.endsWith('/assessments'))).toHaveLength(2);
  expect(screen.queryByText('192.0.2.42')).not.toBeInTheDocument();
});

it('clears expanded threats when the customer changes, even when both groups have the same MAC', async () => {
  mocks.get.mockImplementation((url: string) => Promise.resolve(
    url.endsWith('/grouped') ? resultPage([threatGroup]) : resultPage([threat]),
  ));
  const rerender = renderPage(ThreatList);

  fireEvent.click(await screen.findByLabelText('Expand row'));
  expect(await screen.findByText('192.0.2.42')).toBeInTheDocument();
  mocks.scope.effectiveCustomerId = 'customer-b';
  rerender();
  expect(await screen.findByLabelText('Expand row')).toBeInTheDocument();
  expect(screen.queryByLabelText('Collapse row')).not.toBeInTheDocument();
  expect(screen.queryByText('192.0.2.42')).not.toBeInTheDocument();
});

it('loads alerts by MAC, aborts old expansions and retries a failed expansion', async () => {
  const previous = deferred<ReturnType<typeof resultPage>>();
  const detail = { id: 2, title: 'matching alert', status: 'NEW', severity: 'HIGH', createdAt: time };
  const oldList = { ...detail, id: 1, title: 'old scope alert' };
  const alerts = vi.fn().mockReturnValueOnce(previous.promise)
    .mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce(resultPage([detail]));
  mocks.get.mockImplementation((url: string, options: unknown) => {
    if (url.endsWith('/grouped')) return Promise.resolve(resultPage([alertGroup]));
    if (url.endsWith('/analytics')) return Promise.resolve({ data: {} });
    return alerts(options);
  });
  const rerender = renderPage(AlertCenter);
  fireEvent.click(await screen.findByRole('button', { name: 'Expand row' }));
  const options = alerts.mock.calls[0][0];
  expect(options.params).toMatchObject({ customerId: 'customer-a', attackMac: mac });

  mocks.scope.effectiveCustomerId = 'customer-b';
  mocks.scope.tenantId = 2;
  rerender();
  expect(options.signal.aborted).toBe(true);
  await act(async () => previous.resolve(resultPage([oldList])));
  expect(screen.queryByText('old scope alert')).not.toBeInTheDocument();
  fireEvent.click(await screen.findByRole('button', { name: 'Expand row' }));
  fireEvent.click(await screen.findByRole('button', { name: 'common.retry' }));
  expect(await screen.findByText('matching alert')).toBeVisible();
  expect(alerts.mock.calls[2][0].params).toMatchObject({ customerId: 'customer-b', attackMac: mac });
});

it('closes the asset note and starts at offset zero for the new customer', async () => {
  mocks.inventory.mockResolvedValue({ items: [], hasMore: true });
  const rerender = renderPage(HostInventory);
  fireEvent.click(screen.getByRole('button', { name: '添加备注或导入' }));
  expect(screen.getByText('note dialog for customer-a')).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole('button', { name: '下一页' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await waitFor(() => expect(mocks.inventory).toHaveBeenLastCalledWith('customer-a', 'all', '', 40, expect.any(AbortSignal)));

  mocks.scope.effectiveCustomerId = 'customer-b';
  rerender();
  expect(screen.queryByText(/note dialog for/)).not.toBeInTheDocument();
  await waitFor(() => expect(mocks.inventory).toHaveBeenLastCalledWith('customer-b', 'all', '', 0, expect.any(AbortSignal)));
});

it('closes the device control drawer before changing its customer', async () => {
  mocks.getDevices.mockImplementation((customer: string) => Promise.resolve(
    customer === 'customer-a' ? [{ id: 1, devSerial: 'SERIAL-A', customerId: customer }] : [],
  ));
  const rerender = renderPage(DevicesTab);
  fireEvent.click(await screen.findByRole('button', { name: 'nav.deviceControl' }));
  expect(await screen.findByText('customer-a/SERIAL-A')).toBeVisible();
  mocks.scope.effectiveCustomerId = 'customer-b';
  rerender();
  const previousRowAction = screen.queryByRole('button', { name: 'nav.deviceControl' });
  if (previousRowAction) fireEvent.click(previousRowAction);
  expect(screen.queryByText(/customer-[ab]\/SERIAL-A/)).not.toBeInTheDocument();
});
