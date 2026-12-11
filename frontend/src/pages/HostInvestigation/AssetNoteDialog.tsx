import { useState } from 'react';
import { Form, Input, Modal, message } from 'antd';
import { hosts, type HostNote } from '@/services/hosts';

import { parseAssetCsv } from './assetCsv';

export default function AssetNoteDialog({ customer, close, saved, initial }: {
  customer: string; close: () => void; saved: () => void; initial?: Partial<HostNote>;
}) {
  const [form] = Form.useForm();
  const [saving, setSaving] = useState(false);
  const [csv, setCsv] = useState<string>();
  const [error, setError] = useState('');
  const save = async () => {
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      const values = csv === undefined ? [await form.validateFields() as HostNote] : parseAssetCsv(csv);
      await hosts.saveNotes(customer, values);
      message.success('资产备注已保存');
      saved();
      close();
    } catch (cause) {
      setError(cause instanceof Error && csv !== undefined ? cause.message : '请核对资产地址、名称和权限');
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal open title={csv === undefined ? '资产备注' : '导入资产备注'} onCancel={close}
      onOk={() => void save()} okText="保存" cancelText="取消" confirmLoading={saving}>
      {csv === undefined ? (
        <Form form={form} layout="vertical" initialValues={{ kind: 'MAC', ...initial }}>
          <Form.Item name="kind" label="身份类型" rules={[{ required: true }]}>
            <select aria-label="身份类型"><option>MAC</option><option>IP</option></select>
          </Form.Item>
          <Form.Item name="value" label="地址" rules={[{ required: true }]}><Input maxLength={45} /></Form.Item>
          <Form.Item name="name" label="资产名称" rules={[{ required: true }]}><Input maxLength={120} /></Form.Item>
          <Form.Item name="tag" label="业务标签"><Input maxLength={80} /></Form.Item>
          <Form.Item name="owner" label="责任人"><Input maxLength={120} /></Form.Item>
        </Form>
      ) : (
        <>
          <p>CSV 表头为 kind,value,name,tag,owner</p>
          <Input.TextArea aria-label="CSV 内容" value={csv} onChange={event => setCsv(event.target.value)} rows={6} />
        </>
      )}
      {!initial && <label>
        导入 CSV
        <input type="file" accept=".csv,text/csv" disabled={saving} onChange={event => {
          const file = event.target.files?.[0];
          if (!file) return;
          if (file.size > 256_000) { setError('CSV 文件过大'); return; }
          void file.text().then(setCsv).catch(() => setError('读取 CSV 失败'));
        }} />
      </label>}
      {error && <p role="alert">{error}</p>}
    </Modal>
  );
}
