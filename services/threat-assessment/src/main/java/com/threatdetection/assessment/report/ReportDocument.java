package com.threatdetection.assessment.report;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.web.util.HtmlUtils;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

record ReportDocument(String title, String scope, String period, String locale, String summary,
                      List<Section> sections) {
    record Section(String name, List<String> columns, List<List<String>> rows) {}

    static ReportDocument posture(String scope, String window, String locale, Map<String,Object> metrics,
                                  ObjectMapper mapper) throws JsonProcessingException {
        boolean zh = locale.equals("zh-CN");
        long alerts = number(metrics, "alerts"), closed = number(metrics, "closed");
        String rate = alerts == 0 ? "—" : BigDecimal.valueOf(closed*100d/alerts).setScale(1, RoundingMode.HALF_UP)+"%";
        String mttr = metrics.get("mttr_seconds") instanceof Number n
                ? BigDecimal.valueOf(n.doubleValue()/60).setScale(1, RoundingMode.HALF_UP).toPlainString() : "—";
        List<List<String>> measurements = List.of(
                metric(zh?"在线哨兵":"Online sentinels", metrics,"online"),
                metric(zh?"离线哨兵":"Offline sentinels", metrics,"offline"),
                metric(zh?"真实主机":"Observed hosts", metrics,"hosts"),
                metric(zh?"虚拟哨兵":"Decoys", metrics,"decoys"),
                metric(zh?"首次高危失陷主机":"New high-risk hosts", metrics,"new_high"),
                metric(zh?"混杂嗅探主机":"Promiscuous sniffing hosts", metrics,"sniffers"),
                metric(zh?"慢速 APT 潜伏发现":"Long-window APT hosts", metrics,"slow_apt"),
                List.of(zh?"处置闭环率":"Resolution rate", rate),
                List.of(zh?"平均处置耗时（分钟）":"Mean time to resolve (min)",mttr));
        Map<String,Long> severity=mapper.readValue(metrics.get("severity_counts").toString(),new TypeReference<>(){});
        var levels=List.of("CRITICAL","HIGH","MEDIUM","LOW","INFO").stream()
                .map(level->List.of(level,Long.toString(severity.getOrDefault(level,0L)))).toList();
        String text=zh ? "受评周期新增 %d 台高危主机。收到 %d 条告警，其中 %d 条在周期内完成处置。"
                : "%d newly high-risk hosts were observed. %d alerts were created and %d were resolved within the period.";
        return new ReportDocument(zh?"周期安全态势报表":"Security posture report",scope,window,locale,
                text.formatted(number(metrics,"new_high"),alerts,closed),List.of(
                new Section(zh?"安全指标":"Security measures",List.of(zh?"指标":"Measure",zh?"值":"Value"),measurements),
                new Section(zh?"告警分级":"Alert severity",List.of(zh?"级别":"Severity",zh?"告警数":"Alerts"),levels)));
    }

    static ReportDocument host(String scope, String window, String locale, String mac, Map<String,Object> entity,
                               List<Map<String,Object>> events, boolean truncated) {
        boolean zh=locale.equals("zh-CN");
        var identity=object(entity.get("identity"));
        var assessment=object(entity.get("assessment"));
        var apt=object(entity.get("apt"));
        var note=object(entity.get("note"));
        var facts=List.of(List.of("MAC",mac), List.of(zh?"厂商":"Vendor",shown(identity.get("vendor"))),
                List.of("IP / VLAN",shown(identity.get("ip"))+" / "+shown(identity.get("vlan_id"))),
                List.of(zh?"资产名称":"Asset",shown(note.get("asset_name"))),
                List.of(zh?"风险与评分":"Risk and score",shown(assessment.get("threat_level"))+" / "+shown(assessment.get("threat_score"))),
                List.of(zh?"APT 阶段与累计分":"APT phase and score",shown(apt.get("inferred_attack_phase"))+" / "+shown(apt.get("decay_accumulated_score"))));
        List<List<String>> timeline=new ArrayList<>();
        for (var event:events) {
            String technique=event.get("mitre") instanceof List<?> list
                    ? String.join(" / ",list.stream().filter(com.threatdetection.assessment.service.MitreEvidence.Technique.class::isInstance)
                         .map(com.threatdetection.assessment.service.MitreEvidence.Technique.class::cast)
                         .map(com.threatdetection.assessment.service.MitreEvidence.Technique::id).toList()) : "";
            timeline.add(List.of(shown(event.get("occurred_at")),shown(event.get("event_type")),
                    shown(event.get("event_id")),shown(event.get("severity")),technique));
        }
        String summary=zh?"本报告列出 %d 条时间线证据。".formatted(events.size()):"This report includes %d timeline entries.".formatted(events.size());
        if (truncated) summary+=zh?" 报表达到证据页容量上限，可在主机调查页继续查阅。":" The export reached its evidence limit. Additional entries remain available in host investigation.";
        return new ReportDocument(zh?"单主机事件复盘":"Host incident review",scope,window,locale,summary,List.of(
                new Section(zh?"取证摘要":"Evidence summary",List.of(zh?"项目":"Item",zh?"值":"Value"),facts),
                new Section(zh?"攻击故事线":"Storyline",zh?List.of("时间","类型","证据 ID","级别","MITRE"):
                        List.of("Time","Type","Evidence ID","Severity","MITRE"),timeline)));
    }

    String html(String narrative) {
        var html=new StringBuilder("""
                <!doctype html><html lang="%s"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
                <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'">
                <title>%s</title><style>
                body{font:16px/1.6 system-ui,sans-serif;max-width:65rem;margin:3rem auto;padding:0 1.5rem;color:#142b42}
                h1{font-size:1.8rem;margin-bottom:.25rem}h2{font-size:1.2rem;margin-top:2rem}header{border-bottom:2px solid #186b6c}
                table{border-collapse:collapse;width:100%%;margin-bottom:1rem}th,td{border-bottom:1px solid #c7d5df;text-align:left;padding:.5rem;overflow-wrap:anywhere}
                th{background:#edf4f6}small{color:#425e72}p{white-space:pre-line}thead{display:table-header-group}tr{break-inside:avoid}
                @media print{body{margin:0;padding:0;color:#111}h2{break-after:avoid}a{color:inherit}}
                </style><main><header><h1>%s</h1><p>%s<br><small>%s</small></p></header><p>%s</p>
                """.formatted(escape(locale),escape(title),escape(title),escape(scope),escape(period),escape(summary)));
        if (narrative!=null && !narrative.isBlank()) html.append("<h2>").append(locale.equals("zh-CN")?"管理摘要":"Executive summary")
                .append("</h2><p>").append(escape(narrative)).append("</p>");
        for (Section section:sections) {
            html.append("<h2>").append(escape(section.name)).append("</h2><table><thead><tr>");
            for (String column:section.columns) html.append("<th scope=col>").append(escape(column)).append("</th>");
            html.append("</tr></thead><tbody>");
            for (var row:section.rows) {
                html.append("<tr>");
                for (String value:row) html.append("<td>").append(escape(value)).append("</td>");
                html.append("</tr>");
            }
            html.append("</tbody></table>");
        }
        return html.append("</main></html>").toString();
    }

    private static String escape(String value) { return HtmlUtils.htmlEscape(value); }
    private static String shown(Object value) { return value==null ? "—" : value.toString(); }
    private static Map<?,?> object(Object value) {return value instanceof Map<?,?> map ? map : Map.of();}
    private static long number(Map<String,Object> values,String key) {return ((Number)values.get(key)).longValue();}
    private static List<String> metric(String label,Map<String,Object> values,String key){return List.of(label,shown(values.get(key)));}
}
