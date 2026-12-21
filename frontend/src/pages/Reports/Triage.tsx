import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Alert, Button, Empty, Input, Space, Table } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { useTranslation } from 'react-i18next';
import { useScope } from '@/contexts/ScopeContext';
import { reports, type TriageRow } from '@/services/reports';
import DateTimeText from '@/components/DateTimeText';
import './reports.css';

export default function TriageBoard() {
  const { t } = useTranslation();
  const { tenantId, initialized, setCustomerId } = useScope();
  const navigate = useNavigate();
  const [data, setData] = useState<TriageRow[]>([]);
  const [search, setSearch] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);

  useEffect(() => {
    const request = new AbortController();
    setData([]);
    setError(false);
    setPending(Boolean(tenantId));
    if (tenantId) {
      void reports.triage(tenantId, request.signal).then(rows => {
        if (!request.signal.aborted) setData(rows);
      }).catch(() => { if (!request.signal.aborted) setError(true); })
        .finally(() => { if (!request.signal.aborted) setPending(false); });
    }
    return () => request.abort();
  }, [tenantId, refresh]);

  const visible = useMemo(() => {
    const match = search.trim().toLocaleLowerCase();
    return match ? data.filter(row => `${row.name} ${row.customerId}`.toLocaleLowerCase().includes(match)) : data;
  }, [data, search]);

  function open(customer: string, path: string) { setCustomerId(customer); navigate(path); }
  function numeric(key: 'openHigh' | 'activeHosts' | 'sniffers' | 'highApt'): ColumnsType<TriageRow>[number] {
    return { title: t(`reports.triage.${key}`), dataIndex: key, align: 'right',
      sorter: (left, right) => left[key] - right[key],
      render: (value: number) => <span className={key === 'openHigh' && value > 0 ? 'tds-report-critical' : undefined}>{value}</span> };
  }

  const columns: ColumnsType<TriageRow> = [
    { title: t('reports.triage.customer'), key: 'name', width: 180,
      sorter: (left, right) => left.name.localeCompare(right.name), render: (_, row) =>
        <Button type="link" title={row.customerId} onClick={() => open(row.customerId, '/overview')}>{row.name}</Button> },
    numeric('openHigh'), numeric('activeHosts'), numeric('sniffers'), numeric('highApt'),
    { title: t('reports.triage.devices'), key: 'devices', align: 'right', sorter: (left, right) => left.online - right.online,
      render: (_, row) => <span>{row.online} / {row.total}</span> },
    { title: t('reports.triage.lastAttack'), dataIndex: 'lastAttack', sorter: (left, right) =>
      (left.lastAttack || '').localeCompare(right.lastAttack || ''), render: value => value ? <DateTimeText value={value} /> : '—' },
    { title: t('reports.triage.action'), key: 'actions', render: (_, row) => <Button size="small"
      onClick={() => open(row.customerId, '/investigate/assets')}>{t('reports.triage.hosts')}</Button> },
  ];

  return <section className="tds-report-page">
    <header className="tds-report-toolbar"><h1>{t('nav.triage')}</h1>
      {tenantId && <Space wrap><Input.Search value={search} placeholder={t('reports.triage.search')}
        aria-label={t('reports.triage.search')} onChange={event => setSearch(event.target.value)} allowClear />
        <Button loading={pending} onClick={() => setRefresh(value => value + 1)}>{t('reports.refresh')}</Button></Space>}
    </header>
    {!tenantId && initialized && <Empty description={t('reports.chooseTenant')} />}
    {tenantId && <>
      {error && <Alert showIcon type="error" message={t('reports.loadFailed')} />}
      <Table className="tds-triage-table" rowKey="customerId" dataSource={visible} columns={columns}
        loading={pending} showSorterTooltip={false} scroll={{ x: 985 }} pagination={{ pageSize: 25, hideOnSinglePage: true }} />
    </>}
  </section>;
}
