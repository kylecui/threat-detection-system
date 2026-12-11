import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Alert, Button, Input, InputNumber, Modal, Select, Space, Spin, Tag, message } from 'antd';
import NetworkIdentifier from '@/components/NetworkIdentifier';
import { useAuth } from '@/contexts/AuthContext';
import { useTranslation } from 'react-i18next';
import { controlWriters } from '@/services/deviceControl';
import { hosts, type HostEntity } from '@/services/hosts';
import { ouiVendor } from '@/services/oui';
import { formatDateTime } from '@/utils/formatDateTime';
import { reports } from '@/services/reports';
import AssetNoteDialog from './AssetNoteDialog';
import { HostCustomerPicker } from './HostCustomerPicker';
import { checkDeviceDisposition } from './controlAccess';
import { useHostCustomer } from './useHostCustomer';
import './host.css';

const DeviceControlPanel = lazy(() => import('@/components/DeviceControlPanel'));
const EVENT_LABELS: Record<string, string> = {
  attack: '诱饵触发', heartbeat: '主机观测', sniffer: '混杂模式响应', threat: '端侧检测',
  policy: '策略命中', audit: '设备审计', bg: '背景流量', apt: 'APT 累积',
  apt_transition: 'APT 阶段变化',
};
const WEIGHTS: ReadonlyArray<[string,string]> = [
  ['baseScore','基础评分'], ['portRiskScore','端口风险'], ['timeWeight','时间权重'],
  ['ipWeight','IP 权重'], ['portWeight','端口权重'], ['deviceWeight','设备权重'],
  ['combinedSegmentWeight','网段权重'], ['attackSourceWeight','攻击源权重'], ['attackRateWeight','频率权重'],
];

export default function HostInvestigation({ hostMac, hostCustomer }: { hostMac?: string; hostCustomer?: string } = {}) {
  const params = useParams();
  const mac = hostMac || params.mac;
  const [query] = useSearchParams();
  const scope = useHostCustomer(hostCustomer || query.get('customer') || undefined);
  const { customer } = scope;
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const auth = useAuth();
  const canWrite = controlWriters.some(auth.hasRole);
  const [result, setResult] = useState<HostEntity>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [controlReady, setControlReady] = useState<string>();
  const [controlOpen, setControlOpen] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [allowOpen, setAllowOpen] = useState(false);
  const [allowIdentity, setAllowIdentity] = useState<'MAC'|'IP'|'PORT'>('MAC');
  const [allowIp, setAllowIp] = useState('');
  const [port, setPort] = useState<number>();
  const [minutes, setMinutes] = useState(60);
  const [saving, setSaving] = useState(false);
  const [paging, setPaging] = useState(false);
  const [generatingReport, setGeneratingReport] = useState(false);
  const reload = useCallback(() => setRevision(current => current + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    setResult(undefined);
    setError('');
    setControlOpen(false);
    setNoteOpen(false);
    setAllowOpen(false);
    if (customer && mac) {
      void hosts.entity(customer, mac, undefined, undefined, controller.signal).then(value => {
        if (!controller.signal.aborted) setResult(value);
      }).catch(() => {
        if (!controller.signal.aborted) setError('无法加载该客户下的主机');
      });
    }
    return () => controller.abort();
  }, [customer, mac, revision]);

  const serial = result?.controlDevices[0];
  useEffect(() => {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 12_000);
    setControlReady(undefined);
    if (canWrite && customer && serial) {
      void checkDeviceDisposition(customer, serial, controller.signal).then(available => {
        if (!controller.signal.aborted && available) setControlReady(serial);
      }).catch(() => {});
    }
    return () => { window.clearTimeout(timeout); controller.abort(); };
  }, [canWrite, customer, serial]);

  async function next() {
    const last = result?.events.at(-1);
    if (!result || !customer || !mac || !last || paging) return;
    setPaging(true);
    try {
      const page = await hosts.entity(customer, mac, last.occurredAt, last.eventId);
      setResult(current => current === result
        ? { ...result, events: [...result.events, ...page.events], hasMore: page.hasMore } : current);
    } catch {
      message.error('无法加载更多事件');
    } finally {
      setPaging(false);
    }
  }

  async function allow() {
    if (!result || !customer || saving) return;
    if (allowIdentity === 'IP' && !allowIp.trim() || allowIdentity === 'PORT' && !port) {
      message.error('请填写规则匹配范围');
      return;
    }
    setSaving(true);
    try {
      await hosts.allowlist(customer, {
        mac: allowIdentity === 'MAC' ? result.mac : undefined,
        ip: allowIdentity === 'IP' ? allowIp : undefined,
        port: allowIdentity === 'PORT' ? port : undefined,
        minutes, confirmed: true,
      });
      setAllowOpen(false);
      message.success('白名单已生效');
      reload();
    } catch {
      message.error('无法保存白名单，请核对范围和有效期');
    } finally {
      setSaving(false);
    }
  }

  const vendor = result && ouiVendor(result.mac);
  async function generateReview() {
    if (!result || !customer || generatingReport) return;
    setGeneratingReport(true);
    try {
      const { id } = await reports.generate(customer, { kind: 'HOST', mac: result.mac,
        locale: i18n.language.startsWith('en') ? 'en-US' : 'zh-CN' });
      navigate('/investigate/reports?' + new URLSearchParams({ customer, report: id }));
    } catch { message.error(t('reports.generateFailed')); }
    finally { setGeneratingReport(false); }
  }
  return <section className="tds-host-page" aria-label="失陷主机调查">
    <header className="tds-host-header">
      <div><Link to="/investigate/assets">资产台账</Link><h1>{result?.note.assetName || '失陷主机调查'}</h1>
        {mac && <NetworkIdentifier value={mac} kind="mac" />}
        {vendor && <span className="tds-host-secondary"> · {vendor}</span>}
      </div>
      <Space wrap>
        <HostCustomerPicker scope={scope} />
        {canWrite && result && <Button loading={generatingReport} onClick={() => void generateReview()}>{t('reports.hostReview')}</Button>}
        {canWrite && result && <Button onClick={() => setNoteOpen(true)}>编辑备注</Button>}
        {canWrite && result && <Button onClick={() => { setAllowIp(result.identity.ip || ''); setAllowOpen(true); }}>加白名单</Button>}
        {canWrite && serial && controlReady === serial && <Button type="primary" onClick={() => setControlOpen(true)}>设备处置</Button>}
      </Space>
    </header>
    {error && <Alert type="error" message={error} action={<Button onClick={reload}>重试</Button>} />}
    {customer && !result && !error && <Spin aria-label="正在加载主机调查" />}
    {!customer && scope.initialized && <p>请先选择客户范围。</p>}
    {result && <>
      <dl className="tds-host-summary">
        <div><dt>最近 IP</dt><dd><NetworkIdentifier value={result.identity.ip} kind="ip" /></dd></div>
        <div><dt>VLAN</dt><dd>{result.identity.vlanId ?? '—'}</dd></div>
        <div><dt>风险</dt><dd>{result.assessment.threatLevel || '未评估'} {result.assessment.threatScore ?? ''}</dd></div>
        <div><dt>APT 阶段</dt><dd>{result.apt.inferredAttackPhase || '暂无累积证据'}</dd></div>
        <div><dt>业务标签</dt><dd>{result.note.businessTag || '—'}</dd></div>
        <div><dt>责任人</dt><dd>{result.note.ownerName || '—'}</dd></div>
      </dl>
      <div className="tds-host-layout">
        <section className="tds-host-panel">
          <h2>攻击故事线</h2>
          {result.events.length ? <ol className="tds-host-timeline">{result.events.map(event => (
            <li key={event.eventId}>
              <time dateTime={event.occurredAt}>{formatDateTime(event.occurredAt)}</time>
              <div>
                <strong>{EVENT_LABELS[event.eventType] || event.eventType}</strong>
                {' '}{event.severity !== 'INFO' && <Tag color={event.severity === 'CRITICAL' ? 'red' : 'orange'}>{event.severity}</Tag>}
                {event.allowlisted && <Tag>已加白</Tag>}
                {event.mitre.map(item => <Tag key={item.id} title={item.evidence}>{item.id}</Tag>)}
                <p>{[event.actorIp, event.targetIp, event.targetPort, event.detailJson.phase].filter(item => item !== undefined && item !== null)
                  .map(String).join(' · ') || '—'}</p>
              </div>
            </li>
          ))}</ol> : <p>暂无关联事件</p>}
          {result.hasMore && <Button loading={paging} onClick={() => void next()}>更早事件</Button>}
        </section>
        <aside className="tds-host-panel">
          <h2>评分证据</h2>
          <dl className="tds-host-evidence">
            {WEIGHTS.filter(([key]) => typeof result.assessment[key] === 'number')
              .map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{String(result.assessment[key])}</dd></div>)}
            {result.apt.decayAccumulatedScore != null && <div><dt>APT 衰减累计</dt><dd>{result.apt.decayAccumulatedScore}</dd></div>}
            {result.apt.totalAttackCount != null && <div><dt>APT 累计次数</dt><dd>{result.apt.totalAttackCount}</dd></div>}
          </dl>
          {result.assessment.mitre?.map(item => <Tag key={item.id} title={item.evidence}>{item.id} · {item.tactic}</Tag>)}
          {result.background.length > 0 && <>
            <h2>背景协议基线</h2>
            <ul className="tds-host-background">{result.background.map(row => (
              <li key={row.segment + row.protocol}>{row.protocol} <span>{row.segment}</span>
                <span>{Number(row.packetsPerSecond).toFixed(2)} 包/秒</span>{row.routine && <Tag>常见背景</Tag>}</li>
            ))}</ul>
          </>}
        </aside>
      </div>
      {noteOpen && <AssetNoteDialog customer={result.customerId} saved={reload} close={() => setNoteOpen(false)}
        initial={{ kind: 'MAC', value: result.mac, name: result.note.assetName, tag: result.note.businessTag, owner: result.note.ownerName }} />}
      <Modal open={allowOpen} title="确认加白名单" okText="确认加白" cancelText="取消" confirmLoading={saving}
        onOk={() => void allow()} onCancel={() => setAllowOpen(false)}>
        <p>有效期内，匹配该客户及所选范围的事件将停止生成新告警。原始事件和现有告警保留。</p>
        <Space align="start" wrap>
          <Select aria-label="匹配范围" value={allowIdentity} onChange={setAllowIdentity}
            options={[{ value: 'MAC', label: '按 MAC' }, { value: 'IP', label: '按 IP' }, { value: 'PORT', label: '按端口' }]} />
          {allowIdentity === 'MAC' && <NetworkIdentifier value={result.mac} kind="mac" />}
          {allowIdentity === 'IP' && <Input aria-label="白名单 IP" value={allowIp} onChange={event => setAllowIp(event.target.value)} />}
          {allowIdentity === 'PORT' && <InputNumber aria-label="白名单端口" min={1} max={65535} value={port} onChange={value => setPort(value ?? undefined)} />}
          <label>有效期（分钟） <InputNumber min={1} max={43200} value={minutes} onChange={value => setMinutes(value ?? 60)} /></label>
        </Space>
      </Modal>
      {controlOpen && canWrite && serial && controlReady === serial && <Modal open width={1000} title={'设备处置 · ' + serial}
        onCancel={() => setControlOpen(false)} footer={null}>
        <Suspense fallback={<Spin />}><DeviceControlPanel customerId={result.customerId} devSerial={serial} hostMac={result.mac} /></Suspense>
      </Modal>}
    </>}
  </section>;
}
