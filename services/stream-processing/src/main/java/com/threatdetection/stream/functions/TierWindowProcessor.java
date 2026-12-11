package com.threatdetection.stream.functions;

import com.threatdetection.stream.model.AggregatedAttackData;
import com.threatdetection.stream.service.NetWeightServiceClient;
import com.threatdetection.stream.service.PortWeightService;
import com.threatdetection.stream.service.ThreatIntelServiceClient;
import org.apache.flink.streaming.api.functions.windowing.ProcessWindowFunction;
import org.apache.flink.streaming.api.windowing.windows.TimeWindow;
import org.apache.flink.util.Collector;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.time.Instant;
import java.util.ArrayList;
import java.util.Map;

/**
 * 时间窗口聚合处理器
 * 
 * <p>按窗口聚合攻击数据：
 * - Tier 1: 30秒窗口 - 勒索软件检测
 * - Tier 2: 5分钟窗口 - 主要威胁检测
 * - Tier 3: 15分钟窗口 - APT检测
 */
public class TierWindowProcessor 
        extends ProcessWindowFunction<AttackWindowAggregate.Stats, AggregatedAttackData, String, TimeWindow> {
    
    private static final long serialVersionUID = 1L;
    private static final Logger log = LoggerFactory.getLogger(TierWindowProcessor.class);
    
    private final int tier;
    private final String windowType;
    private transient PortWeightService portWeightService;
    private transient NetWeightServiceClient netWeightServiceClient;
    private transient ThreatIntelServiceClient threatIntelServiceClient;
    
    public TierWindowProcessor(int tier, String windowType) {
        this.tier = tier;
        this.windowType = windowType;
    }
    
    @Override
    public void open(org.apache.flink.configuration.Configuration parameters) throws Exception {
        super.open(parameters);
        this.portWeightService = new PortWeightService();
        String serviceUrl = System.getenv().getOrDefault("NET_WEIGHT_SERVICE_URL", "http://customer-management:8084");
        this.netWeightServiceClient = new NetWeightServiceClient(serviceUrl);
        String intelServiceUrl = System.getenv().getOrDefault("THREAT_INTEL_SERVICE_URL", "http://threat-intelligence:8085");
        this.threatIntelServiceClient = new ThreatIntelServiceClient(intelServiceUrl);
    }
    
    @Override
    public void process(
            String key,
            Context context,
            Iterable<AttackWindowAggregate.Stats> elements,
            Collector<AggregatedAttackData> out) throws Exception {
        
        AttackWindowAggregate.Stats stats = elements.iterator().next();

        // 提取 customerId 和 attackMac
        String[] parts = key.split(":", 2);
        if (parts.length != 2) {
            log.warn("Invalid key format: {}", key);
            return;
        }
        
        String customerId = parts[0];
        String attackMac = parts[1];
        
        int attackCount = stats.attackCount;
        int uniqueIps = stats.honeypotAccessCount.size();
        int uniquePorts = stats.ports.size();
        int uniqueDevices = stats.devices.size();
        String attackIp = stats.attackIp;
        String mostAccessedHoneypotIp = stats.honeypotAccessCount.entrySet().stream()
            .max(Map.Entry.comparingByValue())
            .map(Map.Entry::getKey)
            .orElse(null);

        double netWeight = netWeightServiceClient.getNetWeight(customerId, mostAccessedHoneypotIp);
        double intelWeight = threatIntelServiceClient.getIntelWeight(attackIp);
        
        // 计算混合端口权重 (修正：只传入ports Set)
        double mixedPortWeight = portWeightService.calculateMixedPortWeight(stats.ports);
        
        // V4.0 Phase 3: 计算时间分布权重
        long windowStart = context.window().getStart();
        long windowEnd = context.window().getEnd();
        long windowSize = windowEnd - windowStart;
        long eventTimeSpan = stats.eventTimeSpan();
        double burstIntensity = calculateBurstIntensity(attackCount, eventTimeSpan, windowSize);
        double timeDistWeight = calculateTimeDistributionWeight(burstIntensity);
        
        // 计算基于事件时间的权重（使用事件列表中的最新时间）
        long latestEventTime = stats.latestTimestamp;
        
        // 计算威胁评分 (包含时间分布权重)
        double threatScore = calculateThreatScore(
            attackCount, 
            uniqueIps,
            uniquePorts,
            uniqueDevices,
            mixedPortWeight,
            timeDistWeight,
            latestEventTime,
            netWeight,
            intelWeight
        );
        
        // 确定威胁等级
        String threatLevel = determineThreatLevel(threatScore);
        
        // 构建聚合结果
        AggregatedAttackData aggregated = AggregatedAttackData.builder()
                .customerId(customerId)
                .attackMac(attackMac)
                .attackIp(attackIp)  // V4.0 Phase 2
                .mostAccessedHoneypotIp(mostAccessedHoneypotIp)  // V4.0 Phase 2
                .attackCount(attackCount)
                .uniqueIps(uniqueIps)
                .uniquePorts(uniquePorts)
                .uniqueDevices(uniqueDevices)
                .mixedPortWeight(mixedPortWeight)
                .netWeight(netWeight)
                .intelScore(threatIntelServiceClient.getIntelScore(attackIp))
                .intelWeight(intelWeight)
                .threatScore(threatScore)
                .threatLevel(threatLevel)
                .eventTimeSpan(eventTimeSpan)              // V4.0 Phase 3
                .burstIntensity(burstIntensity)            // V4.0 Phase 3
                .timeDistributionWeight(timeDistWeight)    // V4.0 Phase 3
                .portList(new ArrayList<>(stats.ports))
                .tier(tier)
                .windowType(windowType)
                .windowStart(Instant.ofEpochMilli(context.window().getStart()))
                .windowEnd(Instant.ofEpochMilli(context.window().getEnd()))
                .timestamp(Instant.now())
                .build();
        
        log.debug("Tier {} window: customerId={}, attackMac={}, attackIp={}, mostAccessedHoneypot={}, " +
                "threatScore={}, threatLevel={}, timeDistWeight={}, netWeight={}, intelWeight={}, burstIntensity={}, " +
                "count={}, ips={}, ports={}, devices={}, timeSpan={}ms of {}ms window",
                tier, customerId, attackMac, attackIp, mostAccessedHoneypotIp,
                threatScore, threatLevel, String.format("%.2f", timeDistWeight), String.format("%.2f", netWeight),
                String.format("%.2f", intelWeight), String.format("%.3f", burstIntensity),
                attackCount, uniqueIps, uniquePorts, uniqueDevices,
                eventTimeSpan, windowSize);
        
        out.collect(aggregated);
    }
    
    /**
     * 计算威胁评分
     * 
     * <p>公式: threatScore = (attackCount × uniqueIps × uniquePorts × portWeight) 
     *                     × timeWeight × ipWeight × deviceWeight × timeDistWeight × netWeight × intelWeight
     * 
     * @param attackCount 攻击次数
     * @param uniqueIps 唯一诱饵IP数
     * @param uniquePorts 唯一端口数
     * @param uniqueDevices 唯一设备数
     * @param portWeight 端口权重
     * @param timeDistWeight 时间分布权重
     * @param windowEndMillis 窗口结束时间戳(毫秒)
     * @param netWeight 网段权重
     * @param intelWeight 威胁情报权重
     * @return 威胁评分
     */
    private double calculateThreatScore(int attackCount, int uniqueIps, int uniquePorts,
                                        int uniqueDevices, double portWeight, 
                                        double timeDistWeight, long windowEndMillis,
                                        double netWeight, double intelWeight) {
        // 1. 基础分数
        double baseScore = attackCount * uniqueIps * uniquePorts * portWeight;
        
        // 2. 时间权重
        double timeWeight = calculateTimeWeight(windowEndMillis);
        
        // 3. IP权重（横向移动范围）
        double ipWeight = calculateIpWeight(uniqueIps);
        
        // 4. 设备权重（多设备攻击）
        double deviceWeight = uniqueDevices > 1 ? 1.5 : 1.0;
        
        // 5. V4.0 Phase 3: 时间分布权重
        return baseScore * timeWeight * ipWeight * deviceWeight * timeDistWeight * netWeight * intelWeight;
    }
    
    /**
     * 计算时间权重
     */
    private double calculateTimeWeight(long timestampMillis) {
        Instant instant = Instant.ofEpochMilli(timestampMillis);
        int hour = instant.atZone(java.time.ZoneId.systemDefault()).getHour();
        
        if (hour >= 0 && hour < 6) return 1.2;   // 深夜异常
        if (hour >= 6 && hour < 9) return 1.1;   // 早晨时段
        if (hour >= 9 && hour < 17) return 1.0;  // 工作时间
        if (hour >= 17 && hour < 21) return 0.9; // 傍晚时段
        return 0.8;                              // 夜间时段
    }
    
    /**
     * 计算IP权重（横向移动范围）
     */
    private double calculateIpWeight(int uniqueIps) {
        if (uniqueIps >= 10) return 2.0;  // 大规模扫描
        if (uniqueIps >= 6) return 1.7;   // 广泛扫描
        if (uniqueIps >= 4) return 1.5;   // 中等扫描
        if (uniqueIps >= 2) return 1.3;   // 小范围扫描
        return 1.0;                        // 单一目标
    }
    
    /**
     * 确定威胁等级
     */
    private String determineThreatLevel(double score) {
        if (score >= 200) return "CRITICAL";
        if (score >= 100) return "HIGH";
        if (score >= 50) return "MEDIUM";
        if (score >= 10) return "LOW";
        return "INFO";
    }
    
    private double calculateBurstIntensity(int attackCount, long eventTimeSpan, long windowSize) {
        if (attackCount < 2 || windowSize == 0) {
            return 0.0;
        }
        double intensity = 1.0 - (double) eventTimeSpan / windowSize;
        return Math.max(0.0, Math.min(1.0, intensity));
    }

    /**
     * V4.0 Phase 3: 计算时间分布权重
     * 
     * <p>公式: timeDistWeight = 1.0 + (burstIntensity × 2.0)
     * <p>取值范围: [1.0, 3.0]
     * - 1.0: 完全分散（无威胁加成）
     * - 3.0: 完全集中（勒索软件爆发）
     * 
     * @param burstIntensity 爆发强度系数
     * @return 时间分布权重
     */
    private double calculateTimeDistributionWeight(double burstIntensity) {
        return 1.0 + (burstIntensity * 2.0);
    }
    
}
