import { useState } from "react";
import { Alert, Button, Checkbox, Collapse, Input, InputNumber, Modal, Segmented, Select, Space, Switch, Tabs, Typography } from "antd";
import {
  array, at, BACKENDS, baseYamlFields, cleanRetiredFields, editablePath, isFrozen, maskBaseYaml,
  object, patchBaseYaml, pathLabel, summarizeChange, requiresSuperAdmin, type Field, type GuardReport, type Path,
} from "@/services/baseYaml";
import schema from "@/services/baseYamlSchema.json";
import type { ConfigRiskConfirmation } from "@/services/deviceControl";
import { baseYamlFieldLabel } from "./baseYamlFieldLabels";
import "./GuardedBaseYamlEditor.css";

type FormSection = [title: string, ...paths: string[]];
const tabs = (superAdmin: boolean): { label: string; sections: FormSection[] }[] => [
  { label: "哨兵与防护名单", sections: [
    ["静态哨兵", "guards.static"],
    ["防护名单", "guards.whitelist", "guards.frozen_ips", "guards.dhcp_exceptions"],
    ...(superAdmin ? [["伪 MAC 地址池", "fake_mac_pool"] satisfies FormSection] : []),
  ] },
  { label: "蜜罐与定向引导", sections: [
    ["引导全局参数", "threats.steering.static_guard_yield", ...(superAdmin ? ["threats.steering.decoy_reply_src_mac",
      "threats.steering.delivery", "threats.steering.allow_persistent_disposals"] : [])],
    ["蜜罐后端（内置只读 + 外置可编辑）", BACKENDS],
    ["定向引导规则", "threats.steering.rules"],
  ] },
  { label: "主动防御与策略", sections: [
    ["隔离总控与审计", "containment.enabled", "containment.audit_enabled", "containment.audit_immutable",
      "containment.candidate_min_risk_score", "containment.candidate_stale_hours", "containment.risk_score_decay_hours",
      "containment.merge_subnet_prefix", "containment.allowed_modes"],
    ["自动阻断", "containment.auto_block"],
    ["旁路与子网隔离", "containment.bypass", "containment.switch", "containment.subnet_containment"],
    ["自动策略 (policy_auto)", "policy_auto"],
    ["手工策略 (policies)", "policies"],
    ...(superAdmin ? [["阻断与 ARP 主动防御", "block", "arp_spoof"] satisfies FormSection] : []),
  ] },
  { label: superAdmin ? "日志、采集与存储" : "日志与存储", sections: [
    ["系统与运行日志", "system.log_level", "log.format", "log.heartbeat_interval_sec", "log.timezone"],
    ["Syslog 外发", "log.syslog"],
    ["MQTT 数据外发", "log.mqtt"],
    ...(superAdmin ? [
      ["HTTPS 与平台上传", "log.https", "uploader"],
      ["采集与去重", "collector", "dedup"],
      ["归档与日志接入", "storage", "log_ingest"],
    ] satisfies FormSection[] : [
      ["HTTPS 外发", "log.https"],
      ["存储与归档", "storage.rotate", "storage.disk_alert_pct", "storage.max_archive_gb"],
    ] satisfies FormSection[]),
  ] },
  { label: "发现与网络作用域", sections: [
    ["设备发现", "discovery"],
    ["网络作用域与异常检测", "network_scopes"],
  ] },
  { label: "eBPF 模块与系统基线", sections: [
    ["ARP 蜜罐", "modules.arp_honeypot"],
    ["ICMP 蜜罐", "modules.icmp_honeypot"],
    ["背景流量处理", "modules.bg_handler"],
    ["观测处理", "modules.observation_handler"],
    ["取证捕获", "modules.forensics"],
    ["连接跟踪 (conntrack)", "modules.conntrack"],
    ["PCAP 抓包", "modules.pcap_capture"],
  ] },
];
const highRiskSections: FormSection[] = [
  ["系统与模式", "system.mode", "system.data_dir", "system.run_dir", "system.managed_by_rswitch", "events", "route_a"],
  ["物理网口与 VLAN 网络配置", "system.interfaces", "inline"],
  ["MQTT 通道调优", "mqtt_sub"],
  ["服务载体 (svc_carrier)", "svc_carrier"],
  ["管理面与 API", "mgmt", "api", "modules.mgmt_plane"],
];
const readOnlyBaseline = {
  version: "配置文件版本",
  "system.device_id": "设备标识",
  mqtt_sub: "MQTT 控制通道",
  ipc: "进程间通信",
  bypass: "旁路基线",
  "api.auth_tokens": "API 认证令牌",
  _jurisdiction: "设备本地管辖",
  "collector.db_path": "采集数据库路径",
  "threats.steering.groups": "引导分组",
  "svc_carrier.auto_revert": "服务载体自动回退",
};
const fieldName = (rule: Field) => baseYamlFieldLabel(rule.path) ?? "配置项";
const matchesPath = (path: string, prefix: string) => path === prefix || path.startsWith(prefix + ".");
const joinIdentity = (...parts: unknown[]) => parts
  .filter(part => typeof part === "number" || typeof part === "string" && part.trim())
  .join(" · ");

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
  const interfaces = array(at(candidate, "system.interfaces")).map(object);
  const monitors = interfaces.filter(row => row.role === "monitor");
  const backends = array(at(candidate, BACKENDS)).map(object);
  const editable=(rule:Field,path:Path)=>editablePath(rule,path,candidate,report,superAdmin,unlocked,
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
    let input;
    const options: {value:string|number;label:string}[]|undefined=rule.type==="select" ? rule.options
      ?.filter(value => superAdmin || !requiresSuperAdmin(rule.path, value))
      .map(value=>({label:value,value}))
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
    return <div key={label} className={"tds-base-yaml__field"+(invalid?" tds-base-yaml__field--invalid":"")} title={label}>
      <span>{fieldName(rule)}</span>{input}
    </div>;
  }
  function editor(rule:Field,path:Path,group:Field[],sectionTitle?:string) {
    const key=pathLabel(path);
    const value=at(candidate,path);
    if (rule.type!=="array") return control(rule,path);
    const entries=array(value);
    if (rule.path==="containment.allowed_modes") {
      return <div key={key} className="tds-base-yaml__field" title={key}>
        <span>{fieldName(rule)}</span>
        <Select<string[]> aria-label={key} mode="multiple" disabled={!editable(rule,path)}
          options={["bypass","switch","inline"].map(value=>({value}))}
          value={entries.filter((entry):entry is string=>typeof entry==="string")}
          onChange={modes=>patch(path,modes)} />
      </div>;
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
    return <section key={key} className={sectionTitle ? "tds-base-yaml__section" : "tds-base-yaml__array"} aria-label={key}>
      <div className="tds-base-yaml__array-heading">
        {sectionTitle ?
          <h3 className="tds-base-yaml__section-title" title={key}>{sectionTitle} <small>{entries.length} 项</small></h3> :
          <Typography.Text strong title={key}>{fieldName(rule)} · {entries.length} 项</Typography.Text>}
        {!collectionOff && <Button size="small" onClick={add} disabled={entries.length>=rule.max!}>添加条目</Button>}
      </div>
      {entries.map((item,i) => {
        const itemPath=[...path,i];
        const row=object(item);
        const builtin=backendList&&row.builtin===true;
        const referenced=backendList&&array(at(candidate,"threats.steering.rules")).some(entry =>
          object(entry).backend_id===row.id || row.uid && object(entry).backend_uid===row.uid);
        const entry=scalar && (item===null||typeof item!=="object") ? control(scalar,itemPath) : null;
        const node=entry??<Collapse size="small" items={[{key:"fields",label:String(row.name || row.uid || row.id || `条目 ${i + 1}`)+(builtin?" · 内置":""),
          children: <div className="tds-base-yaml__grid">{immediate.flatMap(field=>{
            const tail=field.path.slice(rule.path.length+3).split(".");
            return expand(tail,item,itemPath)
              .filter(fieldPath => !builtin || at(candidate, fieldPath) !== undefined)
              .map(fieldPath => editor(field,fieldPath,descendants));
          })}</div>}]}/>;
        return <div className="tds-base-yaml__row" key={pathLabel(itemPath)}>{node}
          {!builtin&&!collectionOff && <Button size="small" danger type="text" disabled={!!referenced}
            title={referenced?"请先移除引用此后端的引导规则":undefined}
            aria-label={"移除 "+pathLabel(itemPath)} onClick={()=>patch(itemPath,undefined,"delete")}>移除</Button>}</div>;
      })}
    </section>;
  }
  function renderSection([title, ...paths]: FormSection, group: Field[]) {
    const fields = paths.flatMap(prefix => group.filter(rule => matchesPath(rule.path, prefix)));
    const collection = paths.length === 1 && fields.find(rule => rule.type === "array" && rule.path === paths[0]);
    if (collection) {
      const content = editor(collection, collection.path.split("."), fields, title);
      if (collection.path !== "policies" || at(candidate, "system.mode") !== "bypass") return content;
      return <div className="tds-base-yaml__sections" key={title}>
        {content}
        <Typography.Text type="secondary">旁路模式下 drop 策略仅暂存记录，不执行内联丢包。</Typography.Text>
      </div>;
    }

    const roots = fields.filter(rule => !fields.some(parent => parent.type === "array" &&
      rule.path.startsWith(parent.path + ".#")));
    return <section className="tds-base-yaml__section" key={title}>
      <h3 className="tds-base-yaml__section-title">{title}</h3>
      <div className="tds-base-yaml__grid">
        {roots.flatMap(rule => expand(rule.path.split("."), candidate).map(path => editor(rule, path, fields)))}
      </div>
    </section>;
  }

  function renderInterfaceSentinels(group: Field[]) {
    const physical = group.filter(rule => rule.path.startsWith("system.interfaces.#.dynamic."));
    const virtual = group.filter(rule => rule.path.startsWith("system.interfaces.#.vlans.#."));
    const renderDynamic = (fields: Field[], prefix: Path) =>
      <div className="tds-base-yaml__grid">
        {fields.map(rule => control(rule, [...prefix, rule.path.slice(rule.path.lastIndexOf(".") + 1)]))}
      </div>;
    return <section className="tds-base-yaml__section">
      <h3 className="tds-base-yaml__section-title">按物理网口与 VLAN 动态哨兵</h3>
      {interfaces.length === 0 && <Typography.Text type="secondary">暂无物理网口</Typography.Text>}
      {interfaces.map((row, index) => {
        const path: Path = ["system", "interfaces", index];
        const name = String(row.name || `网口 ${index + 1}`);
        const title = superAdmin ? joinIdentity(name, row.role, row.subnet) : name;
        return <section key={pathLabel(path)} className="tds-base-yaml__interface" aria-label={title}>
          <h4 className="tds-base-yaml__identity" title={pathLabel(path)}>{title}</h4>
          {renderDynamic(physical, [...path, "dynamic"])}
          {array(row.vlans).map((item, vlanIndex) => {
            const vlan = object(item);
            const vlanPath = [...path, "vlans", vlanIndex];
            const vlanTitle = joinIdentity(`VLAN ${vlan.id ?? vlanIndex + 1}`, vlan.name,
              superAdmin ? vlan.subnet || vlan.address : undefined);
            return <section key={pathLabel(vlanPath)} className="tds-base-yaml__vlan" aria-label={vlanTitle}>
              <h5 className="tds-base-yaml__identity" title={pathLabel(vlanPath)}>{vlanTitle}</h5>
              {renderDynamic(virtual, vlanPath)}
            </section>;
          })}
        </section>;
      })}
    </section>;
  }
  return <div className="tds-base-yaml">
    {pro && <Alert type="warning" showIcon message="Pro 许可限制下发与蜜罐引导编辑" />}
    {patchError && <Alert type="error" showIcon message="字段编辑失败，请重新读取配置" />}
    {!text ? <Typography.Text type="secondary">读取设备配置后开始编辑</Typography.Text> : <>
      <Segmented value={view} options={[{value:"form",label:"参数配置"},{value:"yaml",label:"变更预览"}]} onChange={setView}/>
      {report.errors.length>0 && <Alert type="error" showIcon message="配置预检未通过"
        description={<><ul className="tds-base-yaml__issues">{report.errors.slice(0,12).map(error=><li key={error}>{error}</li>)}</ul>
          {schema.retired.some(key=>at(candidate,key)!==undefined)&&!readonly&&<Button size="small" onClick={()=>{
            try { onEdit(cleanRetiredFields(text)); } catch { setPatchError(true); }
          }}>清理废弃字段</Button>}</>}/>}
      {view==="yaml" ? <>
        <ChangeList report={report}/>
        <Collapse size="small" items={[{ key: "raw", label: "查看脱敏配置原文（只读）",
          children: <pre className="tds-base-yaml__yaml" aria-label="脱敏只读配置">{maskBaseYaml(text)}</pre> }]}/>
      </> : <Tabs items={tabs(superAdmin).slice(0, superAdmin ? 6 : 4).map(({ label, sections },index)=>{
        const group=baseYamlFields.filter(rule=>rule.group===index+1);
        const general=group.filter(rule=>rule.risk!==1);
        const highRisk = group.filter(rule => rule.risk === 1);
        const isModuleSwitch = (rule: Field) => rule.path.startsWith("modules.") && rule.path.endsWith(".enabled");
        return {key:String(index+1),label,children:<div className="tds-base-yaml__sections">
          {index === 0 && <>
            {renderSection(["全局动态哨兵", "guards.dynamic"], general)}
            {renderInterfaceSentinels(general)}
          </>}
          {sections.map(section => renderSection(section, general))}
          {index===1&&<Collapse size="small" items={[{key:"runtime",label:"运行态处置（只读）",children:<pre className="tds-base-yaml__yaml" title="threats.steering.disposals">
            {formatDisplay(at(candidate,"threats.steering.disposals"))}</pre>}]}/>}
          {index===5&&<Collapse size="small" items={[
            {key:"baseline",label:"L0 身份与只读基线",children:<dl className="tds-base-yaml__grid tds-base-yaml__baseline">
              {Object.entries(readOnlyBaseline).map(([key, name]) => <div key={key} title={key}>
                <dt>{name}</dt>
                <dd>{key==="api.auth_tokens"?"••••••••":key==="mqtt_sub"?"已锁定":formatDisplay(at(candidate,key))}</dd>
              </div>)}
            </dl>},
            {key:"l1",label:"L1 系统 / 网口 / 通道高危区",children:<div className="tds-base-yaml__sections">
              {superAdmin&&<label className="tds-base-yaml__unlock">
                <Switch checked={unlocked} onChange={setUnlocked} aria-label="解锁 L1 单机高危编辑"/> 解锁 L1 单机高危编辑
              </label>}
              {highRiskSections.map(section => renderSection(section, highRisk.filter(rule => !isModuleSwitch(rule))))}
              {renderSection(["eBPF 模块开关", "modules"], highRisk.filter(isModuleSwitch))}
            </div>},
          ]}/>}
        </div>};
      })}/>}
    </>}
  </div>;
}

