import { useEffect, useLayoutEffect, useState } from 'react';
import { Alert, Button, Input, Select, Space, Table, Tag } from 'antd';
import HostMacLink from '@/components/HostMacLink';
import { useAuth } from '@/contexts/AuthContext';
import { controlWriters } from '@/services/deviceControl';
import { hosts, type HostAsset, type HostNote } from '@/services/hosts';
import { ouiVendor } from '@/services/oui';
import DateTimeText from '@/components/DateTimeText';
import { HostCustomerPicker } from './HostCustomerPicker';
import { useHostCustomer } from './useHostCustomer';
import AssetNoteDialog from './AssetNoteDialog';
import './host.css';

export default function HostInventory() {
  const scope=useHostCustomer();
  const { customer }=scope;
  const { hasRole }=useAuth();
  const canWrite = controlWriters.some(hasRole);
  const [filter,setFilter]=useState('all');
  const [search,setSearch]=useState('');
  const [offset,setOffset]=useState(0);
  const [result,setResult]=useState<{ items: HostAsset[]; hasMore: boolean }>();
  const [revision,setRevision]=useState(0);
  const [error,setError]=useState(false);
  const [dialog, setDialog] = useState<{ customer: string; note?: Partial<HostNote> }>();
  useLayoutEffect(() => {
    setOffset(0);
    setDialog(undefined);
  }, [customer]);
  useEffect(() => {
    const controller=new AbortController();
    setResult(undefined);
    setError(false);
    if (customer) {
      const timeout=window.setTimeout(() => {
        void hosts.inventory(customer,filter,search,offset,controller.signal).then(value => {
          if (!controller.signal.aborted) setResult(value);
        }).catch(() => {
          if (!controller.signal.aborted) setError(true);
        });
      },150);
      return () => {window.clearTimeout(timeout);controller.abort();};
    }
    return () => controller.abort();
  },[customer,filter,search,offset,revision]);
  return <section className="tds-host-page">
    <header className="tds-host-header">
      <h1>内网资产台账</h1>
      <Space wrap>
        <HostCustomerPicker scope={scope}/>
        {canWrite && customer && <Button type="primary" onClick={() => setDialog({ customer })}>添加备注或导入</Button>}
      </Space>
    </header>
    <Space wrap>
      <Input.Search aria-label="搜索资产" placeholder="MAC、IP、名称或责任人"
        onSearch={value => {setSearch(value);setOffset(0);}} allowClear/>
      <Select aria-label="资产类型" value={filter}
        onChange={value => {setFilter(value);setOffset(0);}}
        options={[{value:'all',label:'全部资产'},{value:'host',label:'内网主机'},{value:'decoy',label:'虚拟哨兵'},
          {value:'new',label:'新发现未知'},{value:'sniffer',label:'混杂模式响应'}]}/>
    </Space>
    {!customer && scope.initialized && <p>请先选择客户范围。</p>}
    {error && <Alert type="error" message="无法加载资产" action={<Button onClick={() => setRevision(value=>value+1)}>重试</Button>}/>}
    {customer && <>
      <Table<HostAsset> rowKey={row => row.mac || row.ip || 'unknown'} pagination={false}
        loading={!result && !error} dataSource={result?.items} size="small" scroll={{ x: 860 }}
        columns={[
          { title:'MAC', dataIndex:'mac', render:(value?:string) => <HostMacLink mac={value} customer={customer}/> },
          { title:'最近 IP', dataIndex:'ip', render:(value?:string) => value || '—' },
          { title:'厂商', key:'vendor', render:(_,row) => ouiVendor(row.mac) || '—' },
          { title:'状态', key:'state', render:(_,row) => <Space size={4} wrap>
            <Tag>{row.isDecoy === true ? '虚拟哨兵' : row.isDecoy === false ? '内网主机' : '待识别'}</Tag>
            {row.newUnknown && <Tag color="blue">新发现</Tag>}
            {row.sniffing && <Tag color="orange">混杂模式</Tag>}
          </Space> },
          { title:'资产名称', dataIndex:'assetName', render:(value?:string) => value || '—' },
          { title:'业务标签', dataIndex:'businessTag', render:(value?:string) => value || '—' },
          { title:'责任人', dataIndex:'ownerName', render:(value?:string) => value || '—' },
          { title:'最近观测', dataIndex:'lastSeen', render:(value?:string) => value ? <DateTimeText value={value} /> : '—' },
          ...(canWrite ? [{ title:'操作', key:'edit', render:(_:unknown,row:HostAsset) =>
            <Button type="link" onClick={() => {
              setDialog({ customer, note: { kind:row.mac ? 'MAC' : 'IP', value:row.mac || row.ip,
                name:row.assetName,tag:row.businessTag,owner:row.ownerName } });
            }}>备注</Button> }] : []),
        ]}/>
      <Space>
        <Button disabled={!offset} onClick={() => setOffset(value => Math.max(value-40,0))}>上一页</Button>
        <Button disabled={!result?.hasMore} onClick={() => setOffset(value=>value+40)}>下一页</Button>
      </Space>
    </>}
    {dialog && canWrite && dialog.customer === customer && <AssetNoteDialog
      key={dialog.customer} customer={dialog.customer} initial={dialog.note}
      close={() => setDialog(undefined)} saved={() => setRevision(value=>value+1)}/>}
  </section>;
}
