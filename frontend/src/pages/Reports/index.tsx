import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Alert, Button, Checkbox, Drawer, Empty, Input, Modal, Segmented, Skeleton, Space, Table, Tag, message } from 'antd';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@/contexts/AuthContext';
import { reports, reportWriters, type ReportKind, type ReportLocale, type ReportRow,
  type ReportSchedule, type ReportView } from '@/services/reports';
import DateTimeText from '@/components/DateTimeText';
import { parseUtcDate } from '@/utils/formatDateTime';
import { HostCustomerPicker } from '../HostInvestigation/HostCustomerPicker';
import { useHostCustomer } from '../HostInvestigation/useHostCustomer';
import './reports.css';

function locale(language: string): ReportLocale { return language.startsWith('en') ? 'en-US' : 'zh-CN'; }

function ReportPeriod({ value }: { value: string }) {
  const [start, end, extra] = value.split(' — ');
  if (extra !== undefined || !parseUtcDate(start) || !parseUtcDate(end)) return <>{value}</>;
  return <><DateTimeText value={start} /> — <DateTimeText value={end} /></>;
}

export default function ReportCenter() {
  const { t, i18n } = useTranslation();
  const auth = useAuth();
  const [params, setParams] = useSearchParams();
  const scope = useHostCustomer(params.get('customer') || undefined);
  const customer = scope.customer;
  const writable = reportWriters.some(auth.hasRole);
  const [kind, setKind] = useState<Exclude<ReportKind,'HOST'>>('WEEKLY');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [offset, setOffset] = useState(0);
  const [rows, setRows] = useState<ReportRow[]>([]);
  const [schedules, setSchedules] = useState<ReportSchedule[]>([]);
  const [schedule, setSchedule] = useState<Pick<ReportSchedule,'cadence'|'enabled'|'notify'>>();
  const [view, setView] = useState<ReportView>();
  const [viewError, setViewError] = useState(false);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState(false);
  const [download, setDownload] = useState<string>();
  const reportId = params.get('report') || undefined;

  useEffect(() => {
    setOffset(0);
    setSchedule(undefined);
  }, [customer]);

  useEffect(() => {
    const request = new AbortController();
    setRows([]);
    setSchedules([]);
    setError(false);
    setLoading(Boolean(customer));
    if (customer) {
      void Promise.all([reports.history(customer, offset, request.signal),
        writable ? reports.schedules(customer, request.signal) : Promise.resolve([])]).then(([list, rules]) => {
        if (!request.signal.aborted) { setRows(list); setSchedules(rules); }
      }).catch(() => { if (!request.signal.aborted) setError(true); })
        .finally(() => { if (!request.signal.aborted) setLoading(false); });
    }
    return () => request.abort();
  }, [customer, offset, revision, writable]);

  useEffect(() => {
    const request = new AbortController();
    setView(undefined);
    setViewError(false);
    if (reportId && customer) {
      void reports.view(customer, reportId, request.signal).then(value => {
        if (!request.signal.aborted) setView(value);
      }).catch(() => { if (!request.signal.aborted) setViewError(true); });
    }
    return () => request.abort();
  }, [customer, reportId]);

  function selectReport(id?: string) {
    setParams(previous => {
      const next = new URLSearchParams(previous);
      if (id) next.set('report', id); else next.delete('report');
      return next;
    });
  }

  async function generate() {
    if (!customer || generating) return;
    setGenerating(true);
    try {
      const { id } = await reports.generate(customer, { kind, locale: locale(i18n.language),
        ...(kind === 'CUSTOM' ? { start, end } : {}) });
      setOffset(0);
      setRevision(value => value + 1);
      selectReport(id);
    } catch { message.error(t('reports.generateFailed')); }
    finally { setGenerating(false); }
  }

  async function saveSchedule() {
    if (!customer || !schedule || saving) return;
    setSaving(true);
    try {
      await reports.changeSchedule(customer, schedule.cadence,
        { enabled: schedule.enabled, notify: schedule.notify, locale: locale(i18n.language) });
      setSchedule(undefined);
      setRevision(value => value + 1);
      message.success(t('reports.saved'));
    } catch { message.error(t('reports.saveFailed')); }
    finally { setSaving(false); }
  }

  async function exportFile(id: string, format: 'html' | 'pdf') {
    if (!customer || download) return;
    setDownload(id + format);
    try { await reports.download(customer, id, format); }
    catch { message.error(t('reports.downloadFailed')); }
    finally { setDownload(undefined); }
  }

  function files(id: string) {
    return <Space>{(['html','pdf'] as const).map(format => <Button key={format} size="small"
      loading={download === id + format} onClick={() => void exportFile(id, format)}>{format.toUpperCase()}</Button>)}</Space>;
  }

  return <section className="tds-report-page">
    <header className="tds-report-toolbar"><h1>{t('nav.reports')}</h1><HostCustomerPicker scope={scope} /></header>
    {!customer && scope.initialized && <Empty description={t('reports.chooseCustomer')} />}
    {customer && <>
      {writable && <div className="tds-report-toolbar tds-report-form">
        <Segmented value={kind} onChange={setKind}
          options={(['WEEKLY','MONTHLY','CUSTOM'] as const).map(value => ({ value, label: t(`reports.kind.${value}`) }))} />
        {kind === 'CUSTOM' && <Space wrap>
          <Input type="date" aria-label={t('reports.start')} value={start} onChange={event => setStart(event.target.value)} />
          <Input type="date" aria-label={t('reports.end')} value={end} onChange={event => setEnd(event.target.value)} />
        </Space>}
        <Button type="primary" loading={generating} disabled={kind === 'CUSTOM' && (!start || !end || start > end)}
          onClick={() => void generate()}>{t('reports.generate')}</Button>
      </div>}
      {error && <Alert showIcon type="error" message={t('reports.loadFailed')}
        action={<Button onClick={() => setRevision(value => value + 1)}>{t('reports.retry')}</Button>} />}
      <h2>{t('reports.history')}</h2>
      <Table rowKey="id" size="middle" dataSource={rows} loading={loading} pagination={false} scroll={{ x: 650 }}
        locale={{ emptyText: t('reports.empty') }} columns={[
          { title: t('reports.type'), render: (_, row) => <Button type="link" onClick={() => selectReport(row.id)}>
            {t(`reports.kind.${row.kind}`)}{row.hostMac ? ` · ${row.hostMac}` : ''}</Button> },
          { title: t('reports.created'), render: (_, row) => <DateTimeText value={row.createdAt} /> },
          { title: t('reports.delivery'), render: (_, row) => <Tag color={row.deliveryState === 'SENT' ? 'success' : row.deliveryState === 'FAILED' ? 'error' : 'default'}>
            {t(`reports.state.${row.deliveryState}`)}</Tag> },
          { title: t('reports.export'), render: (_, row) => files(row.id) },
        ]} />
      {(offset > 0 || rows.length === 50) && <Space className="tds-report-pager">
        <Button disabled={!offset || loading} onClick={() => setOffset(value => value - 50)}>{t('reports.previous')}</Button>
        <Button disabled={rows.length < 50 || loading} onClick={() => setOffset(value => value + 50)}>{t('reports.next')}</Button>
      </Space>}
      {writable && <><h2>{t('reports.schedules')}</h2><div className="tds-report-schedules">
        {(['WEEKLY','MONTHLY'] as const).map(cadence => {
          const current = schedules.find(rule => rule.cadence === cadence);
          return <div className="tds-report-toolbar" key={cadence}>
            <strong>{t(`reports.kind.${cadence}`)}</strong>
            <span>{current?.enabled ? <DateTimeText value={current.nextRunAt} /> : t('reports.inactive')}</span>
            <Button disabled={loading} onClick={() => setSchedule({ cadence, enabled: current?.enabled ?? false,
              notify: current?.notify ?? false })}>{t('reports.configure')}</Button>
          </div>;
        })}
      </div></>}
    </>}
    <Drawer open={Boolean(customer && reportId)} title={view?.document.title || t('nav.reports')} onClose={() => selectReport()}
      width="min(960px, 100vw)" extra={reportId && view ? files(reportId) : undefined}>
      {viewError && <Alert type="error" message={t('reports.loadFailed')} />}
      {!view && !viewError && <Skeleton active />}
      {view && <article className="tds-report-preview">
        <strong>{view.document.scope}</strong><p><ReportPeriod value={view.document.period} /></p><p>{view.document.summary}</p>
        {view.narrative && <><h2>{t('reports.narrative')}</h2><p>{view.narrative}</p></>}
        {view.document.sections.map(section => <section key={section.name}><h2>{section.name}</h2>
          <div className="tds-report-table-scroll"><table><thead><tr>{section.columns.map(column => <th key={column} scope="col">{column}</th>)}</tr></thead>
            <tbody>{section.rows.map((row, index) => <tr key={index}>{row.map((value, cell) =>
              <td key={cell}>{['Time', '时间'].includes(section.columns[cell]) && parseUtcDate(value)
                ? <DateTimeText value={value} /> : value}</td>)}</tr>)}</tbody>
          </table></div></section>)}
      </article>}
    </Drawer>
    <Modal open={Boolean(schedule)} title={t('reports.configure')} okText={t('reports.confirmSchedule')}
      cancelText={t('reports.cancel')} onCancel={() => setSchedule(undefined)} onOk={() => void saveSchedule()} confirmLoading={saving}>
      {schedule && <Space direction="vertical">
        <Checkbox checked={schedule.enabled} onChange={event => setSchedule({ ...schedule, enabled: event.target.checked })}>
          {t(`reports.kind.${schedule.cadence}`)}</Checkbox>
        <Checkbox disabled={!schedule.enabled} checked={schedule.notify}
          onChange={event => setSchedule({ ...schedule, notify: event.target.checked })}>{t('reports.webhook')}</Checkbox>
        {schedule.enabled && schedule.notify && <p>{t('reports.webhookEffect')}</p>}
      </Space>}
    </Modal>
  </section>;
}
