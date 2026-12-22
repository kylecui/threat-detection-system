import { useState } from "react";
import { Alert, Button, Checkbox, Collapse, Input, InputNumber, Modal, Segmented, Select, Space, Switch, Tabs, Typography } from "antd";
import {
  array, at, BACKENDS, baseYamlFields, cleanRetiredFields, editablePath, isFrozen, maskBaseYaml,
  object, patchBaseYaml, pathLabel, summarizeChange, type Field, type GuardReport, type Path,
} from "@/services/baseYaml";
import schema from "@/services/baseYamlSchema.json";
import type { ConfigRiskConfirmation } from "@/services/deviceControl";
import "./GuardedBaseYamlEditor.css";

const groups = ["哨兵与防护名单", "蜜罐与定向引导", "主动防御与策略", "日志、采集与存储", "发现与网络作用域", "eBPF 模块与系统基线"];
const names: Record<string,string> = {
  auto_discover: "自动发现", max_entries: "哨兵上限", ttl_hours: "有效时长（小时）", max_ratio: "子网占比（%）",
  warmup_mode: "预热模式", log_level: "日志级别", disk_alert_pct: "磁盘告警阈值（%）",
  default_action: "默认策略动作", engine: "自动阻断引擎", arp_poison_scope: "隔离范围",
  candidate_min_risk_score: "候选风险阈值", audit_enabled: "启用审计", audit_immutable: "审计防篡改",
  default_route: "默认路由", backend_id: "后端 ID", backend_uid: "后端 UID",
  containment: "隔离", policy_auto: "自动策略", policies: "手工策略", block: "阻断", arp_spoof: "ARP 主动防御",
  interfaces: "物理网口", vlans: "VLAN", dynamic: "动态哨兵", static: "静态哨兵", whitelist: "白名单",
  frozen_ips: "冻结 IP", dhcp_exceptions: "DHCP 豁免", steering: "定向引导", backends: "蜜罐后端", rules: "引导规则",
  syslog: "Syslog 外发", log: "运行日志", collector: "采集器", storage: "归档", discovery: "设备发现",
};
const fieldName = (rule: Field) => names[rule.path.split(".").at(-1)!] ?? rule.path.split(".").at(-1)!;

function expand(pattern: string[], value: unknown, path: Path = []): Path[] {
  if (!pattern.length) return [path];
  const [first, ...rest] = pattern;
  if (first === "#") return array(value).flatMap((child,index) => expand(rest,child,[...path,index]));
  return expand(rest,object(value)[first],[...path,first]);
}
function formatDisplay(value: unknown): string {
  if (value == null || value === "") return "—";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function ChangeList({ report, limit = 24 }: { report: GuardReport; limit?: number }) {
  const changes = [...report.changes].sort((a,b) => (a.risk??3)-(b.risk??3));
  return changes.length ? <ul className="tds-base-yaml__diff">
    {changes.slice(0,limit).map((change,index) => <li key={change.path+index} title={change.path}>
      <code>{change.path}</code>
      <span>{summarizeChange(change.before)} → {summarizeChange(change.after)}</span>
    </li>)}
    {changes.length>limit && <li>其余 {changes.length-limit} 项</li>}
  </ul> : <Typography.Text type="secondary">无配置差异</Typography.Text>;
}

export function ConfigRiskDialog({ job, close, current }: {
  job: { title: string; report: GuardReport; suffix: string; submit: (ack: ConfigRiskConfirmation) => Promise<void> } | null;
  close: () => void; current: boolean;
}) {
  const [confirmation, setConfirmation] = useState({ job, ack: false, suffix: "" });
  if (confirmation.job !== job) {
    setConfirmation({ job, ack: false, suffix: "" });
  }
  const { ack, suffix } = confirmation;
  const high = job?.report.l1 || job?.report.l2;
  const first = job?.report.l1;
  const canSubmit = !!job && current && (!first || (
    ack && suffix.length === 4 && suffix.toLowerCase() === job.suffix.toLowerCase()
  ));
  return <Modal open={!!job} title={job?.title} onCancel={close} getContainer={false}
    okText={first ? "确认断联级修改" : high ? "确认高危修改" : "确认"}
    cancelText="返回" okButtonProps={{ danger: !!high, disabled: !canSubmit }}
    destroyOnHidden onOk={() => {
      if (!job || !canSubmit) return;
      const { submit,report }=job;
      close();
      return submit({...(report.l1?{l1Confirm:suffix}:{}),...(report.l2?{riskAck:true}:{})});
    }}>
    {job && <Space direction="vertical" className="tds-base-yaml__dialog">
      {high ? <Alert showIcon type="error" message={first ? "L1 断联级风险" : "L2 主动防御风险"}
        description={first?"设备可能失联或中断流量。请确认具备现场恢复条件后单机提交。":"变更可能阻断业务、减少审计留痕，或清空现有防护规则。请核对以下变更。"} />
        : <Typography.Text>设备确认回执后，配置才视为生效。</Typography.Text>}
      {high && <ChangeList report={job.report} limit={64} />}
      {first && <>
        <Checkbox checked={ack} onChange={event => setConfirmation({ ...confirmation, ack: event.target.checked })}>我知晓设备可能断联并已确认恢复方式</Checkbox>
        <Input aria-label="设备 ID 后 4 位" placeholder="设备 ID 后 4 位" maxLength={4} value={suffix} onChange={event => setConfirmation({ ...confirmation, suffix: event.target.value })} />
      </>}
    </Space>}
  </Modal>;
}

export default function GuardedBaseYamlEditor({ text, report, readonly, superAdmin, pro, onEdit, disabled }: {
  text: string; report: GuardReport; readonly: boolean; superAdmin: boolean; pro: boolean;
  onEdit: (text:string)=>void; disabled: boolean;
}) {
  const [view,setView]=useState("form");
  const [unlocked,setUnlocked]=useState(false);
  const [patchError,setPatchError]=useState(false);
  const candidate=report.candidate;
  const editable=(rule:Field,path:Path)=>editablePath(rule,path,candidate,report,superAdmin&&unlocked,
    readonly||disabled,pro);
  function patch(path:Path,value:unknown,operation?:"set"|"append"|"delete") {
    try { const next=patchBaseYaml(text,path,value,operation); if (next!==text) onEdit(next); setPatchError(false); }
    catch { setPatchError(true); }
  }
  function control(rule: Field,path:Path) {
    const value=at(candidate,path);
    const valueText = value == null ? "" : typeof value==="object" ? formatDisplay(value) : String(value);
    const label=pathLabel(path);
    const off=!editable(rule,path);
    const common={"aria-label":label,disabled:off};
    const monitors=array(at(candidate,"system.interfaces")).map(object).filter(x=>x.role==="monitor");
    const backends=array(at(candidate,BACKENDS)).map(object);
    let input;
    const options: {value:string|number;label:string}[]|undefined=rule.type==="select" ? rule.options?.map(value=>({label:value,value}))
      : rule.type==="monitor" ? monitors.map(x=>({value:String(x.name),label:String(x.name)}))
      : rule.type==="backend-id" ? backends.map(x=>({value:Number(x.id),label:String(x.name||x.uid||x.id)}))
      : rule.type==="backend-uid" ? backends.filter(x=>Boolean(x.uid)).map(x=>({value:String(x.uid),label:String(x.name||x.uid||x.id)}))
      : rule.type==="backend-type" ? schema.backendTypes.map(value=>({label:value,value})) : undefined;
    if (options) input=<Select<string|number,{value:string|number;label:string}> {...common} value={value==null?undefined:value as string|number} options={options}
      onChange={(next:string|number) => {
        if (rule.type==="backend-id"||rule.type==="backend-uid") {
          const backend=backends.find(row=>rule.type==="backend-id"?row.id===next:row.uid===next);
          if (backend) {
            const row=path.slice(0,-1), id=[...row,"backend_id"], uid=[...row,"backend_uid"];
            if (isFrozen(id,report.frozen)||isFrozen(uid,report.frozen)) return;
            try { onEdit(patchBaseYaml(patchBaseYaml(text,id,backend.id),uid,backend.uid??"")); setPatchError(false); }
            catch { setPatchError(true); }
          }
        } else patch(path,next);
      }}/>;
    else if (rule.type==="bool"||rule.type==="false") input=<Switch {...common} checked={value===true}
      onChange={next=>patch(path,rule.type==="false"?false:next)}/>;
    else if (["integer","archive-size"].includes(rule.type)) input=<InputNumber {...common} value={typeof value==="number"?value:null}
      min={rule.min} max={rule.max} precision={0} changeOnBlur={false} onChange={next=>patch(path,next??"")} />;
    else if (rule.type==="discovery-mode") input=<Select {...common} value={typeof value==="boolean"?Number(value):value as number|undefined}
      options={[{value:-1,label:"继承"},{value:0,label:"关闭"},{value:1,label:"开启"}]} onChange={next=>patch(path,next)}/>;
    else input=<Input {...common} value={valueText} onChange={event=>patch(path,event.target.value)} />;
    const invalid=report.errors.some(error=>error.startsWith(label+" ·"));
    return <label key={label} className={"tds-base-yaml__field"+(invalid?" tds-base-yaml__field--invalid":"")} title={label}>
      <span>{fieldName(rule)}</span>{input}
    </label>;
  }
  function editor(rule:Field,path:Path,group:Field[]) {
    const key=pathLabel(path);
    const value=at(candidate,path);
    if (rule.type!=="array") return control(rule,path);
    const entries=array(value);
    if (rule.path==="containment.allowed_modes") {
      return <label key={key} className="tds-base-yaml__field" title={key}>
        <span>适用模式</span>
        <Select<string[]> aria-label={key} mode="multiple" disabled={!editable(rule,path)}
          options={["bypass","switch","inline"].map(value=>({value}))}
          value={entries.filter((entry):entry is string=>typeof entry==="string")}
          onChange={modes=>patch(path,modes)} />
      </label>;
    }
    const descendants=group.filter(field=>field.path.startsWith(rule.path+".#"));
    const scalar=descendants.find(field=>field.path===rule.path+".#");
    const rowFields=descendants.filter(field=>field!==scalar);
    const immediate=rowFields.filter(field=>!rowFields.some(parent=>parent.type==="array" && field.path.startsWith(parent.path+".#")));
    const collectionOff=!editable(rule,path);
    const backendList=rule.path===BACKENDS;
    const add=() => {
      const row:Record<string,unknown>={};
      for (const required of rule.required??[]) {
        const field=descendants.find(item=>item.path===rule.path+".#."+required);
        row[required]=field?.type==="integer"?field.min:field?.options?.[0]??"";
      }
      if (backendList) {
        row.id=Array.from({length:32},(_,id)=>id).find(id=>!entries.some(entry=>object(entry).id===id));
        row.builtin=false;
      }
      if (rule.path==="threats.steering.rules") {
        const backend=object(array(at(candidate,BACKENDS))[0]);
        row.backend_id=backend.id??0; row.backend_uid=backend.uid??"";
      }
      const entry=scalar ? scalar.options?.find(option=>!entries.includes(option))??"" : row;
      patch(path,entry,"append");
    };
    return <section key={key} className="tds-base-yaml__array" aria-label={key}>
      <div className="tds-base-yaml__array-heading">
        <Typography.Text strong title={key}>{fieldName(rule)} · {entries.length}</Typography.Text>
        {!collectionOff && <Button size="small" onClick={add} disabled={entries.length>=rule.max!}>添加条目</Button>}
      </div>
      {entries.map((item,i) => {
        const itemPath=[...path,i];
        const row=object(item);
        const builtin=backendList&&row.builtin===true;
        const referenced=backendList&&array(at(candidate,"threats.steering.rules")).some(entry =>
          object(entry).backend_id===row.id || row.uid && object(entry).backend_uid===row.uid);
        const entry=scalar && (item===null||typeof item!=="object") ? control(scalar,itemPath) : null;
        const node=entry??<Collapse size="small" items={[{key:"fields",label:String(row.name||row.uid||row.id||i+1)+(builtin?" · 内置":""),
          children: builtin?<Typography.Paragraph className="tds-base-yaml__yaml">{formatDisplay(item)}</Typography.Paragraph>
          : <div className="tds-base-yaml__grid">{immediate.flatMap(field=>{
            const tail=field.path.slice(rule.path.length+3).split(".");
            return expand(tail,item,itemPath).map(p=>editor(field,p,descendants));
          })}</div>}]}/>;
        return <div className="tds-base-yaml__row" key={pathLabel(itemPath)}>{node}
          {!builtin&&!collectionOff && <Button size="small" danger type="text" disabled={!!referenced}
            title={referenced?"请先移除引用此后端的引导规则":undefined}
            aria-label={"移除 "+pathLabel(itemPath)} onClick={()=>patch(itemPath,undefined,"delete")}>移除</Button>}</div>;
      })}
    </section>;
  }
  function renderGroup(group:Field[]) {
    const roots=group.filter(rule=>!group.some(parent=>parent.type==="array" && rule.path.startsWith(parent.path+".#")));
    return <div className="tds-base-yaml__grid">{roots.flatMap(rule=>expand(rule.path.split("."),candidate).map(path=>editor(rule,path,group)))}</div>;
  }
  const readOnlyBaseline=["version","system.device_id","mqtt_sub","ipc","bypass","api.auth_tokens","_jurisdiction","collector.db_path",
    "threats.steering.disposals","threats.steering.groups","svc_carrier.auto_revert"];
  return <div className="tds-base-yaml">
    {pro && <Alert type="warning" showIcon message="Pro 许可限制下发与蜜罐引导编辑" />}
    {patchError && <Alert type="error" showIcon message="字段编辑失败，请重新读取配置" />}
    {!text ? <Typography.Text type="secondary">读取设备配置后开始编辑</Typography.Text> : <>
      <Segmented value={view} options={[{value:"form",label:"可视化表单"},{value:"yaml",label:"只读 YAML 与变更 Diff"}]} onChange={setView}/>
      {report.errors.length>0 && <Alert type="error" showIcon message="配置预检未通过"
        description={<><ul className="tds-base-yaml__issues">{report.errors.slice(0,12).map(error=><li key={error}>{error}</li>)}</ul>
          {schema.retired.some(key=>at(candidate,key)!==undefined)&&!readonly&&<Button size="small" onClick={()=>{
            try { onEdit(cleanRetiredFields(text)); } catch { setPatchError(true); }
          }}>清理废弃字段</Button>}</>}/>}
      {view==="yaml" ? <>
        <ChangeList report={report}/>
        <pre className="tds-base-yaml__yaml" aria-label="脱敏只读 YAML">{maskBaseYaml(text)}</pre>
      </> : <Tabs items={groups.map((label,index)=>{
        const group=baseYamlFields.filter(rule=>rule.group===index+1);
        const general=group.filter(rule=>rule.risk!==1);
        return {key:String(index+1),label,children:<>
          {renderGroup(general)}
          {index===1&&<Collapse size="small" items={[{key:"runtime",label:"运行态处置",children:<pre className="tds-base-yaml__yaml">
            {formatDisplay(at(candidate,"threats.steering.disposals"))}</pre>}]}/>}
          {index===5&&<Collapse size="small" items={[
            {key:"baseline",label:"L0 身份与只读基线",children:<ul className="tds-base-yaml__diff">{readOnlyBaseline.map(key=><li key={key} title={key}>
              <code>{key}</code><span>{key==="api.auth_tokens"?"••••••••":key==="mqtt_sub"?"已锁定":formatDisplay(at(candidate,key))}</span></li>)}</ul>},
            {key:"l1",label:"L1 系统 / 网口 / 通道高危区",children:<>
              {superAdmin&&<label className="tds-base-yaml__unlock">
                <Switch checked={unlocked} onChange={setUnlocked} aria-label="解锁 L1 单机高危编辑"/> 解锁 L1 单机高危编辑
              </label>}
              {renderGroup(group.filter(rule=>rule.risk===1))}
            </>},
          ]}/>}
        </>};
      })}/>}
    </>}
  </div>;
}

