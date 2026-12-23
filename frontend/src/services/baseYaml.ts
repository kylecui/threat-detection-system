import { Document, Scalar, isAlias, isCollection, isMap, isScalar, isSeq, parseDocument, stringify, visit } from "yaml";
import schema from "./baseYamlSchema.json";

export type Path = (string | number)[];
export type Field = { path: string; group: number; risk: number; type: string; min?: number; max?: number;
  options?: string[]; required?: string[] };
type Obj = Record<string, unknown>;
const fields: Field[] = schema.fields;
export const baseYamlFields = fields.filter(field => field.path !== "threats.steering.backends.#.builtin");
const lookup = new Map(fields.map(field => [field.path, field]));
export const BACKENDS = "threats.steering.backends";
export const MASK = "••••••••";
const MAX_BYTES = 262144;
const mac = /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i;

export const object = (value: unknown): Obj => value && typeof value === "object" && !Array.isArray(value)
  ? value as Obj : {};
export const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
export const at = (value: unknown, path: Path | string): unknown =>
  (typeof path === "string" ? path.split(".") : path).reduce<unknown>((parent, key) =>
    Array.isArray(parent) && /^\d+$/.test(String(key)) ? parent[Number(key)] :
      hasKey(object(parent), key) ? object(parent)[key] : undefined, value);
const pattern = (path: Path) => path.map(p => typeof p === "number" ? "#" : p).join(".");
export const pathLabel = (path: Path) => path.join(".");
const knownContainer = (key: string) => fields.some(rule => rule.path.startsWith(key + "."));
const hasKey = (obj: object, key: PropertyKey) => Object.prototype.hasOwnProperty.call(obj,key);
const protectedPath = (key: string) => schema.protected.includes(key) || /^modules\.[^.]+\.stage$/.test(key)
  || /(?:^|\.)(password|auth_tokens|token|secret|private_key)(?:\.|$)/i.test(key);
const empty = (v: unknown) => v === null || v === undefined || v === "";
const maskedCredential = (value: unknown): boolean => {
  if (typeof value === "string") return ["***","<redacted>",MASK].includes(value);
  return (Array.isArray(value)?value:Object.values(object(value))).some(maskedCredential);
};
const same = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b)
    && a.length === b.length && a.every((v, i) => same(v, b[i]));
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const keys = Object.keys(object(a));
  return keys.length === Object.keys(object(b)).length && keys.every(k => hasKey(object(b), k) && same(object(a)[k], object(b)[k]));
};

export function parseBaseYaml(text: string, baseline = false) {
  if (!text || new TextEncoder().encode(text).length > MAX_BYTES || text.includes("\0")) throw new Error("YAML 无效或超过大小上限");
  const doc = parseDocument(text, { version: "1.2", strict: true, uniqueKeys: true, keepSourceTokens: true });
  if (doc.errors.length || doc.warnings.length || !isCollection(doc.contents)) throw new Error("YAML 结构无效");
  visit(doc, (key, node) => {
    if (isAlias(node) || isCollection(node) && node.tag || (isScalar(node) && (node.tag || node.value === "<<" ||
        typeof node.value === "string" && node.value.includes("\0") ||
        !baseline && node.value === null && node.source)))
      throw new Error("YAML 不允许别名、合并键或显式空值");
    if (typeof key === "number" && key > 10000) throw new Error("YAML 容量超限");
  });
  const data: unknown = doc.toJS({ maxAliasCount: 0 });
  if (!data || Array.isArray(data) || typeof data !== "object") throw new Error("YAML 须为映射");
  return { doc, data: object(data) };
}

/** Replace only the changed scalar or the smallest existing collection that owns a structural edit. */
export function patchBaseYaml(text: string, path: Path, value: unknown, operation: "set" | "append" | "delete" = "set") {
  const { doc, data } = parseBaseYaml(text, true);
  if (operation === "set" && same(at(data, path), value)) return text;
  if (operation === "set") {
    const node = doc.getIn(path, true);
    if (isScalar(node) && node.range) {
      const [start, end] = node.range;
      const replacement = new Scalar(value === null ? "" : value);
      if (typeof replacement.value === "string") replacement.type = Scalar.QUOTE_DOUBLE;
      const valueText = stringify(replacement, { lineWidth: 0 }).trimEnd();
      return text.slice(0, start) + (start === end && text[start - 1] === ":" ? " " : "") + valueText + text.slice(end);
    }
  }
  const arrayPath = operation === "delete" ? path.slice(0,-1) : path;
  const sequence = doc.getIn(arrayPath,true);
  if (isSeq(sequence) && sequence.range && operation === "append" && !sequence.flow && sequence.items.length) {
    const [first, end] = sequence.range;
    const indent = " ".repeat(first - (text.lastIndexOf("\n",first-1)+1));
    const row = stringify([value],{nullStr:"",lineWidth:0}).trimEnd()
      .split("\n").map(line=>indent+line).join("\n");
    return text.slice(0,end) + (text[end-1]==="\n"?"":"\n") + row + "\n" + text.slice(end);
  }
  if (isSeq(sequence) && operation === "delete" && sequence.items.length>1 && !sequence.flow) {
    const index=Number(path.at(-1));
    const token=sequence.srcToken;
    const item=sequence.items[index];
    const marker=token?.type==="block-seq" ? token.items[index]?.start.find(start=>start.type==="seq-item-ind") : undefined;
    if (marker && (isScalar(item)||isCollection(item)) && item.range) {
      const start=text.lastIndexOf("\n",marker.offset-1)+1;
      return text.slice(0,start)+text.slice(item.range[2]);
    }
  }
  let parentPath = operation === "append" ? path : path.slice(0, -1);
  while (parentPath.length && !isCollection(doc.getIn(parentPath, true))) parentPath = parentPath.slice(0,-1);
  const original = parentPath.length ? doc.getIn(parentPath, true) : doc.contents;
  const range = isCollection(original) ? original.range : undefined;
  const localPath=path.slice(parentPath.length);
  if (isMap(original) && !original.flow && range && typeof localPath[0]==="string") {
    const [start,end]=range;
    if (operation==="delete" && localPath.length===1) {
      const pair=original.items.find(({key})=>isScalar(key)&&key.value===localPath[0]);
      const keyRange=pair&&isScalar(pair.key)?pair.key.range:undefined;
      const item=pair?.value;
      if (keyRange&&(isCollection(item)||isScalar(item))&&item.range) {
        const lineStart=text.lastIndexOf("\n",keyRange[0]-1)+1;
        return text.slice(0,lineStart)+text.slice(item.range[2]);
      }
    }
    if (operation!=="delete" && !original.has(localPath[0])) {
      const insertion=new Document({});
      insertion.setIn(localPath,operation==="append"?[value]:value??"");
      const indent=" ".repeat(start-(text.lastIndexOf("\n",start-1)+1));
      const added=insertion.toString({nullStr:"",lineWidth:0}).trimEnd().split("\n")
        .map(line=>indent+line).join("\n");
      return text.slice(0,end)+(text[end-1]==="\n"?"":"\n")+added+"\n"+text.slice(end);
    }
  }
  if (operation === "append") {
    const seq = doc.getIn(path, true);
    if (isCollection(seq) && Array.isArray(at(data,path))) seq.add(doc.createNode(value) as never);
    else doc.setIn(path, [value]);
  } else if (operation === "delete") {
    doc.deleteIn(path);
  } else {
    doc.setIn(path, value === null ? "" : value);
  }
  if (!range) return doc.toString({ nullStr: "", lineWidth: 0 });
  const edited = parentPath.length ? doc.getIn(parentPath, true) : doc.contents;
  if (!isCollection(edited)) throw new Error("配置字段不可编辑");
  const [start, end] = range;
  const indent = " ".repeat(start - (text.lastIndexOf("\n", start - 1) + 1));
  const bare = new Document(edited.clone());
  // The collection's own comment belongs to the surrounding source, not the inserted subtree.
  if (bare.contents) bare.contents.commentBefore = undefined;
  let output = bare.toString({ nullStr: "", lineWidth: 0 }).trimEnd().replace(/\n(?=.)/g, "\n" + indent);
  const ownerEnd = text.slice(start, end);
  if (ownerEnd.endsWith("\n")) output += "\n";
  return text.slice(0, start) + output + text.slice(end);
}

export function cleanRetiredFields(text: string) {
  let clean = text;
  for (const retired of schema.retired) {
    const path = retired.split(".");
    if (at(parseBaseYaml(clean, true).data,path) !== undefined) clean = patchBaseYaml(clean,path,undefined,"delete");
  }
  return clean;
}

export function maskBaseYaml(text: string): string {
  try {
    const { doc } = parseBaseYaml(text,true);
    const secrets: string[] = [];
    const mask = (path: Path, value: unknown) => {
      if (/(?:^|\.)(password|auth_tokens|token|secret|private_key)(?:\.|$)/i.test(pathLabel(path))) {
        const gather = (v: unknown) => {
          if (typeof v === "string" && v) secrets.push(v);
          else if (Array.isArray(v)) v.forEach(gather);
          else Object.values(object(v)).forEach(gather);
        };
        gather(value);
        doc.setIn(path, MASK);
      } else if (Array.isArray(value)) value.forEach((v,i) => mask([...path,i],v));
      else for (const [key,v] of Object.entries(object(value))) mask([...path,key],v);
    };
    mask([],doc.toJS({ maxAliasCount: 0 }));
    return secrets.sort((a,b) => b.length-a.length).reduce((out,secret) => out.split(secret).join(MASK),
      doc.toString({ nullStr: "", lineWidth: 0 }));
  } catch {
    return "无法安全预览此 YAML";
  }
}

export function maskControlResult(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskControlResult);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(object(value)).map(
    ([key, child]) => [key, /^yaml_?text$/i.test(key) && typeof child === "string" ? maskBaseYaml(child) :
      /password|auth_?tokens|private_?key|^token$|secret/i.test(key) ? MASK : maskControlResult(child)]));
  return value;
}

export function localOnlyPaths(observed: Obj, current: Obj, config: Obj, diagnostics: Obj): string[] {
  const sources = [at(observed,"_jurisdiction.local_only"), at(config,"channel.localOnlyPaths"),
    at(diagnostics,"channel.localOnlyPaths"),at(diagnostics,"jurisdiction.reportedLocalOnly")];
  return [...new Set(sources.flatMap(source => {
    if (source == null) return [];
    if (!Array.isArray(source)) throw new Error("设备本地管辖路径无法识别");
    return source.map(raw => {
      const text = Array.isArray(raw)
        ? raw.every(v => typeof v === "string" && /^[\w-]+$/.test(v)) ? raw.join(".") : ""
        : typeof raw === "string" ? raw.replace(/\[(\d*)\]/g, ".$1").replace(/\.+/g, ".").replace(/\.$/, "") : "";
      if (!/^[\w-]+(?:\.[\w-]+)*$/.test(text)) throw new Error("设备本地管辖路径无法识别");
      const steps = text.split(".");
      for (let i=1; i<=steps.length; i++) {
        const prefix = steps.slice(0,i).join(".");
        if (Array.isArray(at(observed,prefix)) || Array.isArray(at(current,prefix))
            || lookup.get(prefix.replace(/\.\d+(?=\.|$)/g, ".#"))?.type === "array") return prefix;
      }
      return text;
    });
  }))];
}

export function isFrozen(path: Path, frozen: string[]): boolean {
  const key = pathLabel(path);
  return frozen.some(parent => key === parent || key.startsWith(parent + "."));
}

export function isProLicense(...values: unknown[]): boolean {
  return values.some(value => ["", "observed.", "channel.", "device."].some(prefix =>
    ["license","license_tier","licenseTier"].some(key => String(at(value,prefix+key)).toLowerCase() === "pro")));
}

function ipv4(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9]\d{0,2})(\.(0|[1-9]\d{0,2})){3}$/.test(value)
    && value.split(".").every(s => +s<=255);
}

function subnet(value: unknown): [number,number] | undefined {
  if (typeof value !== "string") return;
  const [ip,prefix,extra] = value.split("/");
  if (extra !== undefined || !prefix || !/^(?:[0-9]|[12][0-9]|3[012])$/.test(prefix) || !ipv4(ip)) return;
  const number = ip.split(".").reduce((n,s)=>n*256+ +s,0);
  const width = 2**(32-Number(prefix));
  const first = Math.floor(number/width)*width;
  return [first,first+width-1];
}

function valid(rule: Field, value: unknown): boolean {
  const text = typeof value === "string" ? value : "";
  switch (rule.type) {
    case "array": return Array.isArray(value) && value.length <= rule.max!;
    case "integer": return typeof value === "number" && Number.isInteger(value) && value >= rule.min! && value <= rule.max!;
    case "select": return rule.options?.includes(text) ?? false;
    case "bool": return typeof value === "boolean";
    case "false": return value === false;
    case "str": return typeof value === "string" || value === null;
    case "nonempty":
    case "monitor": return Boolean(text.trim());
    case "ip": return ipv4(value);
    case "optional-ip": return empty(value) || ipv4(value);
    case "cidr": return !!subnet(value);
    case "optional-cidr": return empty(value) || !!subnet(value);
    case "address": return empty(value) || ["dhcp","none","auto"].includes(text) || !!subnet(value);
    case "link-local": return !!subnet(value) && /^169\.254\..*\/(16|24)$/.test(text);
    case "mac": return mac.test(text);
    case "oui": return /^(?:[0-9a-f]{2}:){2}[0-9a-f]{2}$/i.test(text);
    case "ip-or-mac": return ipv4(value) || mac.test(text);
    case "archive-size": return typeof value === "number" && Number.isInteger(value) && (value===-1 || value>0);
    case "discovery-mode": return typeof value === "boolean" || [-1,0,1].includes(value as number);
    case "backend-id": return typeof value === "number" && Number.isInteger(value) && value>=0 && value<=31;
    case "backend-uid": return typeof value === "string" || value===null;
    case "backend-type": return empty(value) || schema.backendTypes.includes(text);
    case "ports": return empty(value) || text.split(",").every(s => /^(tcp|udp):\d{1,5}$/.test(s) && +s.slice(4)>0 && +s.slice(4)<=65535);
    case "container": return empty(value) || /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(text);
    case "tags": return empty(value) || typeof value === "string" && /^[a-z0-9,-]*$/.test(text)
      || Array.isArray(value) && value.every(v=>typeof v === "string" && /^[a-z0-9,-]*$/.test(v));
    case "reference": return empty(value) || typeof value === "string" && !/[\\/]|\.{2}/.test(text);
    case "url": try { return ["http:", "https:"].includes(new URL(text).protocol); } catch { return false; }
    default: return false;
  }
}

export type GuardChange = { path: string; before: unknown; after: unknown; risk?: 1 | 2 };
export interface GuardReport {
  errors: string[];
  changes: GuardChange[];
  frozen: string[];
  candidate: Obj;
  l1: boolean;
  l2: boolean;
}

export function requiresSuperAdmin(path: string, value?: unknown): boolean {
  return /^(arp_spoof|block)(\.|$)/.test(path)
    || path === "containment.audit_enabled" || path === "containment.audit_immutable"
    || path === "system.log_level" && (value === "debug" || value === "trace");
}

export function inspectBaseYaml(observed: string, candidate: string, config: Obj, diagnostics: Obj, superAdmin = false): GuardReport {
  const result: GuardReport = {errors:[], changes:[], frozen:[], candidate:{}, l1:false,l2:false};
  try {
    const before = parseBaseYaml(observed,true).data;
    const after = parseBaseYaml(candidate).data;
    result.candidate = after;
    result.frozen = localOnlyPaths(before,after,config,diagnostics);
    const issues = new Set<string>();
    const warn = (path: string, message: string) => issues.add(path ? path + " · " + message : message);
    if (maskedCredential(at(before,"mqtt_sub.password"))||maskedCredential(at(before,"api.auth_tokens")))
      warn("","设备报告缺少凭据原值，请重新读取配置");
    for (const key of Object.keys(after)) if (!schema.top.includes(key)) warn(key,"未知顶层节");
    for (const key of Object.keys(before)) if (!hasKey(after,key) && !schema.retired.includes(key)) warn(key,"缺少设备已提交的配置节");
    for (const key of schema.retired) if (at(after,key)!==undefined) warn(key,"请清理废弃字段");
    if (after.version!==1) warn("version","须为 1");
    const limits = [at(before,"mqtt_sub.base_yaml_sync.max_file_bytes"),at(config,"channel.maxFileBytes"),
      at(diagnostics,"channel.maxFileBytes")].filter(v=>v!=null);
    if (limits.some(v=>typeof v!=="number" || !Number.isInteger(v) || v<1))
      warn("","设备文件大小上限无效");
    else if (new TextEncoder().encode(candidate).length>Math.min(MAX_BYTES,...limits as number[])) warn("","超过设备文件大小上限");
    for (const key of result.frozen) if (!same(at(before,key),at(after,key))) warn(key,"设备本地管辖");
    const compare = (a: unknown,b: unknown,path: Path) => {
      if (same(a,b)) return;
      const key=pattern(path), label=pathLabel(path), rule=lookup.get(key);
      if (!superAdmin && requiresSuperAdmin(key, b)) {
        const beforeObject = object(a);
        const afterObject = object(b);
        if (a === beforeObject && b === afterObject) {
          const members = new Set([...Object.keys(beforeObject), ...Object.keys(afterObject)]);
          for (const name of members) compare(beforeObject[name], afterObject[name], [...path, name]);
        } else warn(label,"仅超级管理员可修改");
        return;
      }
      if (schema.retired.includes(key)) { result.changes.push({path:label,before:a,after:b}); return; }
      if (protectedPath(key)) { warn(label,"该字段必须保留设备原值"); return; }
      if (key === BACKENDS) {
        const builtin = (x: unknown) => array(x).filter(row=>object(row).builtin===true);
        if (!same(builtin(a),builtin(b))) warn(label,"内置蜜罐必须保留设备原值");
        a=array(a).filter(row=>object(row).builtin!==true);
        b=array(b).filter(row=>object(row).builtin!==true);
      }
      const clearing = Array.isArray(a)&&a.length>0&&Array.isArray(b)&&b.length===0;
      const high = clearing || schema.enableRisk.includes(key)&&b===true || schema.disableRisk.includes(key)&&b!==true
        || schema.changeRisk.includes(key) || key.startsWith("policy_auto.")
        || key==="policies.#"&&object(b).action==="drop" || key==="policies.#.action"&&b==="drop";
      const l1 = rule?.risk===1 && (rule?.type!=="array" || array(a).length!==array(b).length || Array.isArray(a)!==Array.isArray(b));
      if (l1) result.l1=true;
      if (high) result.l2=true;
      if (rule?.type==="tags") {
        result.changes.push({path:label,before:a,after:b,risk:l1?1:high?2:undefined}); return;
      }
      if (Array.isArray(a)||Array.isArray(b)) {
        if (rule?.type!=="array") { warn(label,"该字段必须保留设备原值"); return; }
        if (b===undefined && array(a).length) warn(label,"清空数组时请显式保留空数组");
        if (clearing || l1) result.changes.push({path:label,before:a,after:b,risk:l1?1:2});
        for (let i=0;i<Math.max(array(a).length,array(b).length);i++) compare(array(a)[i],array(b)[i],[...path,i]);
      } else if (a&&typeof a==="object" || b&&typeof b==="object") {
        const names=[...new Set([...Object.keys(object(a)),...Object.keys(object(b))])];
        if (!names.length&&!knownContainer(key)) warn(label,"该字段必须保留设备原值");
        for (const name of names) {
          if (name.includes(".")&&!same(object(a)[name],object(b)[name])) warn(label,"路径键无效");
          else compare(object(a)[name],object(b)[name],[...path,name]);
        }
      } else if (!rule || rule.type==="array") warn(label,"该字段必须保留设备原值");
      else result.changes.push({path:label,before:a,after:b,risk:l1?1:high?2:undefined});
    };
    compare(before,after,[]);
    const shape = (value: unknown,path: Path) => {
      const key=pattern(path), field=lookup.get(key);
      const structuredEntry = value && typeof value==="object" && !Array.isArray(value)
        && ["guards.whitelist.#","guards.frozen_ips.#"].includes(key);
      if (field && !structuredEntry && !valid(field,value))
        warn(pathLabel(path),"字段类型或取值超出范围");
      if (Array.isArray(value)) value.forEach((row,i) => {
        for (const required of field?.required??[]) {
          if (key===BACKENDS && object(row).builtin===true && required==="uid") continue;
          if (object(row)[required]==null) warn(pathLabel([...path,i,required]),"必填");
        }
        if (!(key===BACKENDS && object(row).builtin===true)) shape(row,[...path,i]);
      });
      else for (const [name,child] of Object.entries(object(value))) shape(child,[...path,name]);
    };
    shape(after,[]);
    validateRelations(after,warn);
    result.errors=[...issues];
  } catch (error) {
    result.errors = [error instanceof Error ? error.message : "配置预检失败"];
  }
  return result;
}

function validateRelations(doc: Obj, warn: (path:string,message:string)=>void) {
  const ifaces = array(at(doc,"system.interfaces")).map(object);
  const names = new Set<string>();
  const monitor = new Set<unknown>();
  const networks: [number,number][]=[];
  let routes=0;
  for (const iface of ifaces) {
    const name = String(iface.name??"");
    if (name==="jz-hp0"||names.has(name)) warn("system.interfaces","网口名重复或已废弃");
    names.add(name);
    if (iface.role==="monitor") monitor.add(iface.name);
    const vlans = array(iface.vlans).map(object);
    if (new Set(vlans.map(vlan=>vlan.id)).size!==vlans.length) warn("system.interfaces.vlans","VLAN ID 重复");
    for (const node of [iface,...vlans]) {
      if (node.default_route===true) routes++;
      if (node.address==="dhcp"&&!empty(node.gateway)) warn("system.interfaces","DHCP 网口不得填写静态网关");
      const net=subnet(node.subnet);
      if (iface.role==="monitor"&&net) {
        if (networks.some(previous=>net[0]<=previous[1]&&previous[0]<=net[1])) warn("system.interfaces","监控子网重叠");
        networks.push(net);
      }
    }
  }
  if (routes>1) warn("system.interfaces","只能设置一条默认路由");
  for (const guard of array(at(doc,"guards.static")).map(object))
    if (!monitor.has(guard.interface)) warn("guards.static","请选择监控网口");
  for (const row of array(at(doc,"guards.whitelist")))
    if (typeof row==="object"&&empty(object(row).ip)&&empty(object(row).mac)) warn("guards.whitelist","至少填写 IP 或 MAC");
  const backends = array(at(doc,BACKENDS)).map(object);
  const ids = new Map(backends.map(row=>[row.id,row]));
  const uids = backends.map(row=>row.uid).filter(Boolean);
  if (ids.size!==backends.length||new Set(uids).size!==uids.length) warn(BACKENDS,"后端 ID 或 UID 重复");
  for (const row of array(at(doc,"threats.steering.rules")).map(object)) {
    const backend=ids.get(row.backend_id);
    if (!backend||row.backend_uid&&backend.uid!==row.backend_uid) warn("threats.steering.rules","后端引用不存在或 ID 与 UID 不匹配");
  }
  for (const row of backends) {
    if (empty(row.log_source)) continue;
    const source=object(row.log_source);
    const required: Record<string,string[]>={local_file:["path"],syslog:["port"],ssh_tail:["host","user","key_ref","remote_path"],http_json:["url"]};
    if (!hasKey(required,String(source.kind)) || required[String(source.kind)].some(key=>empty(source[key])))
      warn(BACKENDS+".log_source","日志来源缺少必填字段");
    if (source.kind==="http_json"&&(Number(source.interval_sec)>0&&Number(source.interval_sec)<5
      ||source.ca_ref&&!String(source.url).startsWith("https://"))) warn(BACKENDS+".log_source","检查 HTTPS 与采集间隔");
  }
  if (at(doc,"modules.mgmt_plane.src_limited")===true&&!array(at(doc,"modules.mgmt_plane.sources")).length)
    warn("modules.mgmt_plane.sources","开启源地址限制前至少配置一个来源");
  if (at(doc,"modules.conntrack")) for (const key of ["tcp_established_timeout","tcp_closing_timeout","udp_timeout","redirected_timeout"])
    if (at(doc,"modules.conntrack."+key)==null) warn("modules.conntrack."+key,"必填");
  if (Number(at(doc,"mqtt_sub.max_reconnect_interval_sec"))<Number(at(doc,"mqtt_sub.reconnect_interval_sec")))
    warn("mqtt_sub","最大重连间隔不能小于初始间隔");
  const pair=String(at(doc,"inline.pair")??"");
  if (pair||at(doc,"system.mode")==="inline") {
    const ports=pair.split(":");
    if (ports.length!==2||ports[0]===ports[1]||ports.some(name=>!names.has(name))) warn("inline.pair","请选择两个不同的网口");
  }
}

export function editablePath(rule: Field, path: Path, data: Obj, report: GuardReport, superAdmin: boolean, unlocked: boolean, readonly: boolean, pro: boolean) {
  const parts=pathLabel(path);
  return !readonly && (superAdmin || !requiresSuperAdmin(parts)) && (rule.risk!==1 || superAdmin && unlocked) && !isFrozen(path,report.frozen)
    && !(pro && rule.group===2)
    && !(parts.startsWith(BACKENDS+".") && at(data,parts.split(".").slice(0,4).join(".")+".builtin")===true);
}

export function summarizeChange(value: unknown): string {
  if (value===undefined) return "未设置";
  if (value===null) return '""';
  if (Array.isArray(value)) return value.length ? String(value.length)+" 项" : "[]";
  if (typeof value==="object") return "映射";
  return String(value);
}

