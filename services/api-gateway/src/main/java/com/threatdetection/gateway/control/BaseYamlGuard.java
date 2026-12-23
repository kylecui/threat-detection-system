package com.threatdetection.gateway.control;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.MissingNode;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;
import org.yaml.snakeyaml.LoaderOptions;
import org.yaml.snakeyaml.Yaml;
import org.yaml.snakeyaml.constructor.SafeConstructor;
import org.yaml.snakeyaml.events.AliasEvent;
import org.yaml.snakeyaml.events.CollectionStartEvent;
import org.yaml.snakeyaml.events.ScalarEvent;
import org.yaml.snakeyaml.DumperOptions.ScalarStyle;
import org.yaml.snakeyaml.DumperOptions;
import org.yaml.snakeyaml.nodes.Tag;
import org.yaml.snakeyaml.representer.Representer;
import org.yaml.snakeyaml.resolver.Resolver;

import java.io.StringReader;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.regex.Pattern;

final class BaseYamlGuard {
    static final int MAX_BYTES = 262_144;
    static final String BACKENDS = "threats.steering.backends";
    static final Set<String> CONFIG_ACTIONS = Set.of("config.validate", "config.draft", "config.push", "config.restore");
    private static final JsonNode ABSENT = MissingNode.getInstance();
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final JsonNode SCHEMA = loadSchema();
    private static final Map<String, JsonNode> FIELDS = new LinkedHashMap<>();
    static {
        SCHEMA.path("fields").forEach(rule -> FIELDS.put(rule.path("path").asText(), rule));
    }

    record Confirmation(boolean superAdmin, boolean riskAck, String l1Confirm) {
        static final Confirmation NONE = new Confirmation(false, false, null);
    }

    private static JsonNode loadSchema() {
        try (var resource = BaseYamlGuard.class.getResourceAsStream("/baseYamlSchema.json")) {
            return JSON.readTree(resource);
        } catch (Exception e) {
            throw new IllegalStateException("base.yaml rules are unavailable", e);
        }
    }

    static void validate(String text, JsonNode config, JsonNode diagnostics, JsonNode device,
                         String serial, Confirmation confirmation, String action) {
        String observed = config.path("observed").path("yaml_text").textValue();
        if (observed == null || observed.isBlank()) throw bad("config_read_required", "");
        JsonNode before = parse(observed, MAX_BYTES, true);
        if (maskedCredential(at(before, "mqtt_sub.password")) || maskedCredential(at(before, "api.auth_tokens")))
            throw bad("config_original_credentials_required", "");
        int limit = MAX_BYTES;
        for (JsonNode n : List.of(config.path("channel").path("max_file_bytes"),
                diagnostics.path("channel").path("max_file_bytes"),
                at(before, "mqtt_sub.base_yaml_sync.max_file_bytes"))) {
            if (!n.isMissingNode() && !n.isNull()) {
                if (!n.isIntegralNumber() || n.asLong() < 1) throw bad("invalid_channel_file_limit", "");
                limit = (int) Math.min(limit, n.asLong());
            }
        }
        JsonNode after = parse(text, limit, false);
        if (!confirmation.superAdmin()) enforceCustomerScope(before, after);
        if (isPro(device, config, diagnostics)
                && ("config.push".equals(action) || !at(before, "threats.steering").equals(at(after, "threats.steering"))))
            throw forbidden("cloud_config_management_not_licensed", "");
        if (!after.path("version").isIntegralNumber() || after.path("version").asLong() != 1)
            throw bad("file_schema_unsupported", "version");
        for (String section : keys(after)) {
            if (!contains(SCHEMA.path("top"), section)) throw bad("yaml_invalid", safe(section));
        }
        for (JsonNode path : SCHEMA.path("retired")) {
            if (!at(after, path.asText()).isMissingNode()) throw bad("retired_config_key", path.asText());
        }
        for (String section : keys(before)) {
            if (!after.has(section) && !contains(SCHEMA.path("retired"), section)) throw bad("sections_lost", safe(section));
        }

        Set<String> frozen = new LinkedHashSet<>();
        for (JsonNode paths : List.of(at(before, "_jurisdiction.local_only"),
                at(diagnostics, "jurisdiction.reported_local_only"), at(config, "channel.local_only_paths"),
                at(diagnostics, "channel.local_only_paths"))) {
            if (paths.isMissingNode() || paths.isNull()) continue;
            if (!paths.isArray()) throw bad("invalid_local_only_paths", "");
            for (JsonNode path : paths) {
                String key = localPath(path);
                frozen.add(freezeArray(before, after, key));
            }
        }
        for (String path : frozen) {
            if (!at(before, path).equals(at(after, path))) throw forbidden("jurisdiction_blocked", safe(path));
        }
        Rules walk = new Rules();
        walk.compare(before, after, "");
        if (walk.l1 != null && !confirmation.superAdmin()) throw forbidden("config_l1_forbidden", walk.l1);
        validateShape(after, "");
        validateRelations(after);
        if (walk.l1 != null) {
            String deviceId = at(before, "system.device_id").asText("");
            String identity = deviceId.isBlank() ? serial : deviceId;
            String end = identity.substring(Math.max(0, identity.length() - 4));
            if (end.length() != 4 || !end.equalsIgnoreCase(confirmation.l1Confirm()))
                throw bad("config_l1_confirmation_required", walk.l1);
        }
        if (walk.risk != null && !confirmation.riskAck()) throw bad("config_risk_ack_required", walk.risk);
    }

    private static void enforceCustomerScope(JsonNode before, JsonNode after) {
        for (String section : List.of("arp_spoof", "block")) {
            String path = firstChangedPath(before.path(section), after.path(section), section);
            if (path != null) throw forbidden("config_super_admin_only", safe(path));
        }
        for (String path : List.of("containment.audit_enabled", "containment.audit_immutable")) {
            if (!at(before, path).equals(at(after, path))) throw forbidden("config_super_admin_only", path);
        }
        String logLevel = "system.log_level";
        JsonNode level = at(after, logLevel);
        if (!at(before, logLevel).equals(level) && ("trace".equals(level.asText()) || "debug".equals(level.asText())))
            throw forbidden("config_super_admin_only", logLevel);
    }

    private static String firstChangedPath(JsonNode before, JsonNode after, String path) {
        if (before.equals(after)) return null;
        if (before.isObject() && after.isObject()) {
            var names = new LinkedHashSet<>(keys(before));
            names.addAll(keys(after));
            for (String name : names) {
                String changed = firstChangedPath(before.path(name), after.path(name), join(path, name));
                if (changed != null) return changed;
            }
        }
        return path;
    }

    private static boolean isPro(JsonNode... inputs) {
        for (JsonNode input : inputs) {
            for (String prefix : List.of("", "observed.", "channel.", "device.")) {
                for (String field : List.of("license", "license_tier", "licenseTier")) {
                    if ("pro".equalsIgnoreCase(at(input, prefix + field).asText())) return true;
                }
            }
        }
        return false;
    }

    private static JsonNode parse(String text, int limit, boolean baseline) {
        if (text == null || text.isBlank() || text.indexOf(0) >= 0 || !StandardCharsets.UTF_8.newEncoder().canEncode(text))
            throw bad("yaml_invalid", "");
        if (text.getBytes(StandardCharsets.UTF_8).length > limit) throw bad("payload_too_large", "");
        var options = new LoaderOptions();
        options.setAllowDuplicateKeys(false);
        options.setMaxAliasesForCollections(0);
        options.setNestingDepthLimit(32);
        options.setCodePointLimit(MAX_BYTES);
        var dumper = new DumperOptions();
        var yaml = new Yaml(new SafeConstructor(options), new Representer(dumper), dumper, options, new Resolver() {
            @Override protected void addImplicitResolvers() {
                addImplicitResolver(Tag.BOOL, Pattern.compile("true|True|TRUE|false|False|FALSE"), "tTfF");
                addImplicitResolver(Tag.INT, Pattern.compile("[-+]?(?:0|[1-9][0-9]*)"), "-+0123456789");
                addImplicitResolver(Tag.NULL, Resolver.NULL, "~nN\0");
                addImplicitResolver(Tag.NULL, Resolver.EMPTY, null);
            }
        });
        try {
            for (var event : yaml.parse(new StringReader(text))) {
                if (event instanceof AliasEvent) throw bad("yaml_alias_forbidden", "");
                if (event instanceof CollectionStartEvent collection && collection.getTag() != null)
                    throw bad("yaml_invalid", "");
                if (event instanceof ScalarEvent value && (value.getTag() != null || value.getValue().indexOf(0) >= 0
                        || "<<".equals(value.getValue()) || (!baseline && value.getScalarStyle() == ScalarStyle.PLAIN
                        && (value.getValue().equals("~") || value.getValue().equalsIgnoreCase("null")))))
                    throw bad("yaml_invalid", "");
            }
            Object doc = yaml.load(text);
            if (!(doc instanceof Map<?,?>) || !safeTypes(doc)) throw bad("yaml_invalid", "");
            return JSON.valueToTree(doc);
        } catch (ResponseStatusException status) {
            throw status;
        } catch (RuntimeException error) {
            throw bad("yaml_invalid", "");
        }
    }

    private static boolean safeTypes(Object item) {
        if (item instanceof Map<?,?> map) return map.entrySet().stream().allMatch(entry ->
                entry.getKey() instanceof String key && key.matches("[a-zA-Z0-9_.-]{1,128}") && safeTypes(entry.getValue()));
        if (item instanceof List<?> list) return list.stream().allMatch(BaseYamlGuard::safeTypes);
        return item == null || item instanceof String || item instanceof Number || item instanceof Boolean;
    }

    private static String localPath(JsonNode path) {
        String value;
        if (path.isArray()) {
            var segments = new ArrayList<String>();
            for (JsonNode segment : path) {
                if (!segment.isTextual() || !segment.asText().matches("[a-zA-Z0-9_-]+")) throw bad("invalid_local_only_paths", "");
                segments.add(segment.asText());
            }
            value = String.join(".", segments);
        } else {
            value = path.asText("").replaceAll("\\[([0-9]*)\\]", ".$1").replaceAll("\\.+", ".");
            if (value.endsWith(".")) value = value.substring(0, value.length() - 1);
        }
        if (value.length() > 2048 || !value.matches("[a-zA-Z0-9_-]+(\\.[a-zA-Z0-9_-]+)*"))
            throw bad("invalid_local_only_paths", "");
        return value;
    }

    private static String freezeArray(JsonNode before, JsonNode after, String path) {
        String prefix = "";
        for (String segment : path.split("\\.")) {
            prefix = join(prefix, segment);
            if (at(before, prefix).isArray() || at(after, prefix).isArray()
                    || FIELDS.getOrDefault(pattern(prefix), ABSENT).path("type").asText().equals("array"))
                return prefix;
        }
        return path;
    }

    private static final class Rules {
        String l1;
        String risk;

        void compare(JsonNode before, JsonNode after, String path) {
            if (before.equals(after)) return;
            String field = pattern(path);
            if (contains(SCHEMA.path("retired"), field)) return; // validate() already requires it absent in the candidate.
            if (protectedPath(field)) throw forbidden("denied_config_key", safe(path));
            if (isCredential(path)) throw forbidden("denied_config_key", safe(path));
            if ("threats.steering.backends".equals(path)) {
                if (!builtins(before).equals(builtins(after))) throw forbidden("denied_config_key", path);
                before = withoutBuiltins(before);
                after = withoutBuiltins(after);
            }
            if (contains(SCHEMA.path("enableRisk"), field) && after.asBoolean(false)
                    || contains(SCHEMA.path("disableRisk"), field) && (!after.isBoolean() || !after.booleanValue())
                    || contains(SCHEMA.path("changeRisk"), field)
                    || field.startsWith("policy_auto.") || before.isArray() && !before.isEmpty() && after.isArray() && after.isEmpty()
                    || field.matches("policies\\.#.*") && after.isObject() && "drop".equals(after.path("action").asText())
                    || field.equals("policies.#.action") && "drop".equals(after.asText()))
                risk = safe(path);

            JsonNode rule = FIELDS.get(field);
            if (rule != null && rule.path("risk").intValue() == 1) {
                // Changes to the contents of a stable network list are classified at field level.
                if (!rule.path("type").asText().equals("array") || before.size() != after.size()
                        || before.isArray() != after.isArray()) l1 = safe(path);
            }
            if (rule != null && "tags".equals(rule.path("type").asText())) return;
            if (before.isObject() || after.isObject()) {
                if ((!before.isObject() && !before.isMissingNode() && !before.isNull())
                        || (!after.isObject() && !after.isMissingNode())) throw bad("yaml_invalid", safe(path));
                var names = new LinkedHashSet<>(keys(before));
                names.addAll(keys(after));
                if (names.isEmpty() && !isKnownContainer(field)) throw forbidden("denied_config_key", safe(path));
                for (String name : names) {
                    if (name.contains(".") && !before.path(name).equals(after.path(name)))
                        throw bad("yaml_invalid", safe(path));
                    compare(before.path(name), after.path(name), join(path,name));
                }
            } else if (before.isArray() || after.isArray()) {
                if (rule == null || !"array".equals(rule.path("type").asText())) throw forbidden("denied_config_key", safe(path));
                if (!after.isArray() && !after.isMissingNode()) throw bad("yaml_invalid", safe(path));
                if (before.isArray() && !before.isEmpty() && after.isMissingNode()) throw bad("array_must_be_explicit", safe(path));
                for (int i=0; i<Math.max(before.size(),after.size()); i++) compare(before.path(i),after.path(i),join(path,""+i));
            } else if (rule == null || rule.path("type").asText().equals("array")) {
                throw forbidden("denied_config_key", safe(path));
            }
        }
    }

    private static void validateShape(JsonNode value, String path) {
        String field = pattern(path);
        JsonNode rule = FIELDS.get(field);
        boolean structuredEntry = value.isObject() && Set.of("guards.whitelist.#", "guards.frozen_ips.#").contains(field);
        if (rule != null && !structuredEntry && !valid(rule,value))
            throw bad("invalid_config_value", safe(path));
        if (value.isObject()) {
            for (String key : keys(value)) validateShape(value.path(key), join(path,key));
        } else if (value.isArray()) {
            if (rule != null && rule.has("required")) for (JsonNode row : value) {
                for (JsonNode required : rule.path("required")) {
                    if (field.equals(BACKENDS) && row.path("builtin").asBoolean() && "uid".equals(required.asText())) continue;
                    if (!row.hasNonNull(required.asText())) throw bad("required_config_field", safe(path)+"."+required.asText());
                }
            }
            for (int i=0; i<value.size(); i++) {
                if (field.equals(BACKENDS) && value.path(i).path("builtin").asBoolean(false)) continue;
                validateShape(value.path(i), join(path,""+i));
            }
        }
    }

    private static boolean valid(JsonNode rule, JsonNode node) {
        String str = node.asText("");
        boolean blank = node.isNull() || (node.isTextual() && str.isEmpty());
        boolean numeric = node.isIntegralNumber() && node.canConvertToInt();
        return switch (rule.path("type").asText()) {
            case "array" -> node.isArray() && node.size() <= rule.path("max").asInt();
            case "integer" -> numeric && node.intValue() >= rule.path("min").asInt() && node.intValue() <= rule.path("max").asInt();
            case "select" -> node.isTextual() && contains(rule.path("options"), str);
            case "bool" -> node.isBoolean();
            case "false" -> node.isBoolean() && !node.booleanValue();
            case "str" -> node.isTextual() || node.isNull();
            case "nonempty", "monitor" -> node.isTextual() && !str.isBlank();
            case "ip" -> ipv4(str);
            case "optional-ip" -> blank || ipv4(str);
            case "cidr" -> network(str) != null;
            case "optional-cidr" -> blank || network(str) != null;
            case "address" -> blank || Set.of("dhcp","none","auto").contains(str) || network(str) != null;
            case "link-local" -> str.startsWith("169.254.") && (str.endsWith("/16") || str.endsWith("/24")) && network(str)!=null;
            case "mac" -> str.matches("(?i)([0-9a-f]{2}:){5}[0-9a-f]{2}");
            case "oui" -> str.matches("(?i)([0-9a-f]{2}:){2}[0-9a-f]{2}");
            case "ip-or-mac" -> ipv4(str) || str.matches("(?i)([0-9a-f]{2}:){5}[0-9a-f]{2}");
            case "archive-size" -> numeric && (node.intValue() == -1 || node.intValue() > 0);
            case "discovery-mode" -> node.isBoolean() || numeric && node.intValue() >= -1 && node.intValue() <= 1;
            case "backend-id" -> numeric && node.intValue() >= 0 && node.intValue() <= 31;
            case "backend-uid" -> node.isTextual() || node.isNull();
            case "backend-type" -> blank || contains(SCHEMA.path("backendTypes"), str);
            case "ports" -> blank || ports(str);
            case "container" -> blank || str.matches("[a-zA-Z0-9][a-zA-Z0-9_.-]*");
            case "tags" -> blank || node.isTextual() && str.matches("[a-z0-9,-]*")
                    || node.isArray() && iterable(node).stream().allMatch(x -> x.isTextual() && x.asText().matches("[a-z0-9,-]*"));
            case "reference" -> blank || node.isTextual() && !str.contains("/") && !str.contains("\\") && !str.contains("..");
            case "url" -> httpUrl(str);
            default -> false;
        };
    }

    private static void validateRelations(JsonNode doc) {
        var monitor = new HashSet<String>();
        var names = new HashSet<String>();
        var networks = new ArrayList<long[]>();
        int routes = 0;
        for (JsonNode iface : at(doc,"system.interfaces")) {
            String name = iface.path("name").asText();
            if ("jz-hp0".equals(name) || !names.add(name)) throw bad("invalid_interface", "system.interfaces");
            boolean watches = "monitor".equals(iface.path("role").asText());
            if (watches) monitor.add(name);
            routes += interfaceAddress(iface,watches,networks);
            var ids = new HashSet<Integer>();
            for (JsonNode vlan : iface.path("vlans")) {
                if (!ids.add(vlan.path("id").asInt())) throw bad("duplicate_vlan","system.interfaces.vlans");
                routes += interfaceAddress(vlan,watches,networks);
            }
        }
        if (routes > 1) throw bad("multiple_default_routes","system.interfaces");
        for (JsonNode item : at(doc,"guards.static")) {
            if (!monitor.contains(item.path("interface").asText())) throw bad("monitor_interface_required","guards.static");
        }
        for (JsonNode item : at(doc,"guards.whitelist")) {
            if (item.isObject() && item.path("ip").asText("").isEmpty() && item.path("mac").asText("").isEmpty())
                throw bad("invalid_config_value", "guards.whitelist");
        }
        var ids = new HashMap<Integer, JsonNode>();
        var uids = new HashSet<String>();
        for (JsonNode item : at(doc,BACKENDS)) {
            int id = item.path("id").asInt(-1);
            String uid = item.path("uid").asText("");
            if (ids.put(id,item) != null || !uid.isEmpty() && !uids.add(uid)) throw bad("duplicate_backend",BACKENDS);
            validateLogSource(item.path("log_source"));
        }
        for (JsonNode item : at(doc,"threats.steering.rules")) {
            JsonNode backend = ids.get(item.path("backend_id").asInt(-1));
            String uid = item.path("backend_uid").asText("");
            if (backend == null || !uid.isEmpty() && !uid.equals(backend.path("uid").asText()))
                throw bad("backend_reference_not_found","threats.steering.rules");
        }
        if (at(doc,"modules.mgmt_plane.src_limited").asBoolean(false) && at(doc,"modules.mgmt_plane.sources").isEmpty())
            throw bad("management_sources_required","modules.mgmt_plane.sources");
        JsonNode timeout = at(doc,"modules.conntrack");
        if (timeout.isObject()) for (String key : List.of("tcp_established_timeout","tcp_closing_timeout","udp_timeout","redirected_timeout"))
            if (!timeout.hasNonNull(key)) throw bad("required_config_field","modules.conntrack."+key);
        JsonNode mqtt = at(doc,"mqtt_sub");
        if (mqtt.path("max_reconnect_interval_sec").asInt(Integer.MAX_VALUE) < mqtt.path("reconnect_interval_sec").asInt(0))
            throw bad("invalid_reconnect_interval","mqtt_sub");
        String pair = at(doc,"inline.pair").asText("");
        if (!pair.isEmpty() || "inline".equals(at(doc,"system.mode").asText())) {
            String[] list = pair.split(":",-1);
            if (list.length != 2 || !names.contains(list[0]) || !names.contains(list[1]) || list[0].equals(list[1]))
                throw bad("invalid_inline_pair","inline.pair");
        }
    }

    private static int interfaceAddress(JsonNode item, boolean monitor, List<long[]> nets) {
        if ("dhcp".equals(item.path("address").asText()) && !item.path("gateway").asText("").isEmpty())
            throw bad("dhcp_static_gateway", "system.interfaces");
        long[] net = network(item.path("subnet").asText(""));
        if (monitor && net != null) {
            for (long[] previous : nets) if (net[0] <= previous[1] && previous[0] <= net[1])
                throw bad("monitor_subnet_overlap","system.interfaces");
            nets.add(net);
        }
        return item.path("default_route").asBoolean(false) ? 1 : 0;
    }

    private static void validateLogSource(JsonNode source) {
        if (source.isMissingNode() || source.isNull()) return;
        List<String> required = switch (source.path("kind").asText()) {
            case "local_file" -> List.of("path");
            case "syslog" -> List.of("port");
            case "ssh_tail" -> List.of("host","user","key_ref","remote_path");
            case "http_json" -> List.of("url");
            default -> throw bad("invalid_config_value", BACKENDS+".log_source.kind");
        };
        for (String key : required)
            if (!source.hasNonNull(key) || source.path(key).asText("").isBlank())
                throw bad("required_config_field",BACKENDS+".log_source."+key);
        if ("http_json".equals(source.path("kind").asText())) {
            int interval = source.path("interval_sec").asInt();
            if (interval > 0 && interval < 5 || !source.path("ca_ref").asText("").isEmpty()
                    && !source.path("url").asText().startsWith("https://")) throw bad("invalid_log_source",BACKENDS+".log_source");
        }
    }

    private static boolean ipv4(String address) {
        if (!address.matches("(0|[1-9][0-9]{0,2})(\\.(0|[1-9][0-9]{0,2})){3}")) return false;
        return Arrays.stream(address.split("\\.")).mapToInt(Integer::parseInt).allMatch(v -> v <= 255);
    }
    private static long[] network(String cidr) {
        String[] pieces = cidr.split("/", -1);
        if (pieces.length!=2 || !ipv4(pieces[0]) || !pieces[1].matches("([0-9]|[12][0-9]|3[012])")) return null;
        long ip = 0;
        for (String octet : pieces[0].split("\\.")) ip = ip * 256 + Integer.parseInt(octet);
        long mask = (1L << (32 - Integer.parseInt(pieces[1]))) - 1;
        return new long[]{ip & ~mask, ip | mask};
    }
    private static boolean ports(String value) {
        for (String port : value.split(",",-1)) {
            if (!port.matches("(tcp|udp):[0-9]{1,5}") || Integer.parseInt(port.substring(4)) > 65535
                    || Integer.parseInt(port.substring(4)) == 0) return false;
        }
        return true;
    }
    private static boolean httpUrl(String value) {
        try {
            URI uri = URI.create(value);
            return ("http".equals(uri.getScheme()) || "https".equals(uri.getScheme())) && uri.getHost()!=null;
        } catch (IllegalArgumentException e) {
            return false;
        }
    }
    private static List<JsonNode> builtins(JsonNode source) {
        return iterable(source).stream().filter(x -> x.path("builtin").asBoolean(false)).toList();
    }
    private static JsonNode withoutBuiltins(JsonNode source) {
        if (!source.isArray()) return source;
        var list = JSON.createArrayNode();
        iterable(source).stream().filter(x -> !x.path("builtin").asBoolean(false)).forEach(list::add);
        return list;
    }
    private static boolean isKnownContainer(String s) {
        return FIELDS.keySet().stream().anyMatch(x -> x.startsWith(s+"."));
    }
    private static boolean protectedPath(String s) {
        return iterable(SCHEMA.path("protected")).stream().anyMatch(path -> path.asText().equals(s)
                || path.asText().equals("modules.*.stage") && s.matches("modules\\.[^.]+\\.stage"));
    }
    private static boolean isCredential(String path) {
        return path.matches("(?i)(.*\\.)?(password|auth_tokens|token|secret|private_key)(\\..*)?");
    }
    private static boolean maskedCredential(JsonNode value) {
        if (value.isContainerNode()) return iterable(value).stream().anyMatch(BaseYamlGuard::maskedCredential);
        return value.isTextual() && Set.of("***", "<redacted>", "••••••••").contains(value.asText());
    }
    static JsonNode at(JsonNode node, String path) {
        for (String segment : path.split("\\."))
            node = node.isArray() && segment.matches("[0-9]{1,8}") ? node.path(Integer.parseInt(segment)) : node.path(segment);
        return node;
    }
    private static String pattern(String path) { return path.replaceAll("(^|\\.)([0-9]+)(?=\\.|$)","$1#"); }
    private static String join(String path, String name) { return path.isEmpty() ? name : path+"."+name; }
    private static List<String> keys(JsonNode node) {
        var keys = new ArrayList<String>();
        node.fieldNames().forEachRemaining(keys::add);
        return keys;
    }
    private static List<JsonNode> iterable(JsonNode node) {
        var values = new ArrayList<JsonNode>();
        node.elements().forEachRemaining(values::add);
        return values;
    }
    private static boolean contains(JsonNode array, String value) {
        for (JsonNode item : array) if (item.isTextual() && item.asText().equals(value)) return true;
        return false;
    }
    private static String safe(String path) { return path.matches("[a-zA-Z0-9_.#-]{0,250}") ? path : ""; }
    static ResponseStatusException bad(String code, String path) {
        return new ResponseStatusException(HttpStatus.BAD_REQUEST, code+(path.isEmpty() ? "" : ": "+path));
    }
    private static ResponseStatusException forbidden(String code, String path) {
        return new ResponseStatusException(HttpStatus.FORBIDDEN, code+(path.isEmpty() ? "" : ": "+path));
    }
}

