import { describe, expect, it } from "vitest";
import fixture from "../../../e2e/fixtures/base-beta45.yaml?raw";
import { at, cleanRetiredFields, inspectBaseYaml, localOnlyPaths, maskBaseYaml, parseBaseYaml, patchBaseYaml } from "../baseYaml";

const inspect = (text: string, config = {}, diagnostics = {}) => inspectBaseYaml(fixture,text,config,diagnostics);
const patch = (path: (number|string)[], value: unknown) => patchBaseYaml(fixture,path,value);

describe("beta.45 guarded YAML", () => {
  it("accepts the real document and patches a scalar without touching empty tokens, comments or secrets", () => {
    expect(inspect(fixture).errors).toEqual([]);
    const source=fixture.replace("  log_level: info","  log_level: info # keep this comment");
    const edited=patchBaseYaml(source,["system","log_level"],"warn");
    expect(edited).toEqual(source.replace("log_level: info","log_level: \"warn\""));
    expect(parseBaseYaml(edited).data).not.toEqual(parseBaseYaml(source).data);
    expect(edited).not.toMatch(/:\s+(?:null|~)\s*$/m);
    expect(edited).toContain("synthetic-broker-password");
    expect(maskBaseYaml(edited)).not.toContain("synthetic-broker-password");
    expect(maskBaseYaml(edited)).toContain("••••••••");
    const voidValue=patch(["uploader","platform_url"],"");
    expect(voidValue).toMatch(/platform_url: ""/);
    expect(inspect(voidValue).errors).toEqual([]);
  });

  it("patches only a dynamic value, including per-VLAN overrides", () => {
    const before=fixture;
    const text=patch(["system","interfaces",0,"dynamic","max_entries"],21);
    const result=inspect(text);
    expect(result.errors).toEqual([]);
    expect(result.l1).toBe(false);
    expect(result.changes.map(x=>x.path)).toEqual(["system.interfaces.0.dynamic.max_entries"]);
    const vlans=patchBaseYaml(before,["system","interfaces",0,"vlans"],[{id:101,max_entries:20}]);
    const edited=patchBaseYaml(vlans,["system","interfaces",0,"vlans",0,"max_entries"],23);
    const vlanReport=inspectBaseYaml(vlans,edited,{},{});
    expect(vlanReport.errors).toEqual([]);
    expect(vlanReport.l1).toBe(false);
    expect(vlanReport.changes.map(x=>x.path)).toEqual(["system.interfaces.0.vlans.0.max_entries"]);
  });

  it("unions all jurisdiction sources, freezing whole arrays and rejecting invalid paths", () => {
    const before={_jurisdiction:{local_only:["guards.static[0].ip"]},guards:{static:[{}]},system:{interfaces:[{}]}};
    const config={channel:{localOnlyPaths:[["system","interfaces","0","dynamic","max_entries"],["collector","db_path"]]}};
    const diagnostics={jurisdiction:{reportedLocalOnly:["guards.whitelist[0]"]},channel:{localOnlyPaths:[["policies"]]}};
    expect(localOnlyPaths(before,before,config,diagnostics)).toEqual(["guards.static","system.interfaces","collector.db_path","policies","guards.whitelist"]);
    const edit=patch(["guards","static",0,"ip"],"192.0.2.3");
    expect(inspect(edit,{channel:{localOnlyPaths:[["guards","static","0","ip"]]}}).errors).toContain("guards.static · 设备本地管辖");
  });

  it("flags confirmed operations and preserves array items on add/remove", () => {
    const enable=patch(["containment","auto_block","enabled"],true);
    expect(inspect(enable)).toMatchObject({l1:false,l2:true,errors:[]});
    const l1=patch(["mqtt_sub","keepalive_sec"],45);
    expect(inspect(l1)).toMatchObject({l1:true,l2:false,errors:[]});
    const entries=at(parseBaseYaml(fixture).data,"guards.dhcp_exceptions") as unknown[];
    const added=patchBaseYaml(fixture,["guards","dhcp_exceptions"],{ip:"192.0.2.4",mac:"02:01:01:01:01:01"},"append");
    expect(at(parseBaseYaml(added).data,"guards.dhcp_exceptions")).toEqual([...entries,{ip:"192.0.2.4",mac:"02:01:01:01:01:01"}]);
    const removed=patchBaseYaml(added,["guards","dhcp_exceptions",entries.length],undefined,"delete");
    expect(removed).toBe(fixture);
    expect(at(parseBaseYaml(removed).data,"guards.dhcp_exceptions")).toEqual(entries);
    expect(inspect(patch(["guards","dhcp_exceptions"],[]))).toMatchObject({l2:true,errors:[]});
  });

  it.each([
    ["arp_spoof.enabled", true, true],
    ["block.max_concurrent", 33, false],
    ["containment.audit_enabled", false, true],
    ["containment.audit_immutable", false, true],
    ["system.log_level", "debug", false],
    ["system.log_level", "trace", false],
  ] as const)("restricts %s=%s to super admins", (path, value, l2) => {
    const candidate = patch(path.split("."), value);
    expect(candidate).not.toBe(fixture);
    expect(inspect(candidate).errors).toContain(path + " · 仅超级管理员可修改");
    expect(inspectBaseYaml(fixture, candidate, {}, {}, true)).toMatchObject({ errors: [], l2 });
    expect(inspectBaseYaml(candidate, candidate, {}, {}).errors).toEqual([]);
  });

  it("allows customers to switch to warn, rotate monthly, and change static guard yield", () => {
    const observed = patch(["storage", "rotate"], "off");
    const changes: [string, string | boolean][] = [
      ["system.log_level", "warn"],
      ["storage.rotate", "monthly"],
      ["threats.steering.static_guard_yield", false],
    ];
    const candidate = changes.reduce((text, [path, value]) => patchBaseYaml(text, path.split("."), value), observed);
    const report = inspectBaseYaml(observed, candidate, {}, {});
    expect(report).toMatchObject({ errors: [], l1: false, l2: false });
    expect(report.changes.map(change => change.path).sort()).toEqual(changes.map(([path]) => path).sort());
  });

  it("rejects changed credentials, invalid values, and lost sections; explicitly cleans retired keys", () => {
    expect(inspect(patch(["mqtt_sub","password"],"***")).errors).toContain("mqtt_sub.password · 该字段必须保留设备原值");
    expect(inspect(patch(["modules","conntrack","udp_timeout"],0)).errors).toContain("modules.conntrack.udp_timeout · 字段类型或取值超出范围");
    expect(inspect(patch(["guards","static",0,"interface"],"enp5s0")).errors).toContain("guards.static · 请选择监控网口");
    expect(inspect(patch(["threats","steering","rules",0,"backend_id"],31)).errors).toContain("threats.steering.rules · 后端引用不存在或 ID 与 UID 不匹配");
    expect(inspect(patch(["vlans"],[])).errors).toContain("vlans · 请清理废弃字段");
    const old=fixture+"\nvlans: []\n";
    expect(inspectBaseYaml(old,cleanRetiredFields(old),{},{})).toMatchObject({errors:[]});
    expect(cleanRetiredFields(old)).toBe(fixture+"\n");
    const auth = fixture.replace(/^api:(\r?\n)/m, "api:$1  auth_tokens: { operator: synthetic-api-token }$1");
    const edited = patchBaseYaml(auth,["api","listen"],"127.0.0.1:8443");
    expect(edited).toContain("auth_tokens: { operator: synthetic-api-token }");
    expect(maskBaseYaml(edited)).not.toContain("synthetic-api-token");
    const masked=fixture.replace("synthetic-broker-password","***");
    expect(inspectBaseYaml(masked,masked,{},{}).errors).toContain("设备报告缺少凭据原值，请重新读取配置");
    expect(inspect(patchBaseYaml(fixture,["storage"],undefined,"delete")).errors).toContain("storage · 缺少设备已提交的配置节");
  });
});

