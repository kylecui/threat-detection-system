package com.threatdetection.assessment.controller;

import com.threatdetection.assessment.dto.*;
import com.threatdetection.assessment.model.ThreatAssessment;
import com.threatdetection.assessment.service.ThreatAssessmentService;
import com.threatdetection.assessment.service.ThreatQueryService;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.Parameter;
import io.swagger.v3.oas.annotations.tags.Tag;
import jakarta.validation.Valid;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.data.domain.Page;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * REST API controller for threat assessment operations
 * 
 * <p>对齐API文档:
 * <ul>
 *   <li>threat_assessment_query_api.md - 查询和趋势分析</li>
 *   <li>threat_assessment_overview.md - 系统概述</li>
 *   <li>POST /evaluate - 执行威胁评估</li>
 * </ul>
 * 
 * @author ThreatDetection Team
 * @version 2.0
 */
@RestController
@RequestMapping("/api/v1/assessment")
@Tag(name = "Threat Assessment", description = "Threat assessment query and analysis API")
public class AssessmentController {

    private static final Logger logger = LoggerFactory.getLogger(AssessmentController.class);

    private final ThreatQueryService threatQueryService;
    private final ThreatAssessmentService threatAssessmentService;

    public AssessmentController(ThreatQueryService threatQueryService,
                               ThreatAssessmentService threatAssessmentService) {
        this.threatQueryService = threatQueryService;
        this.threatAssessmentService = threatAssessmentService;
    }

    @GetMapping("/overview-snapshot")
    @Operation(summary = "Get a consistent dashboard overview in one request")
    public ResponseEntity<OverviewSnapshotResponse> getOverviewSnapshot(
            @RequestParam(name = "customer_id", required = false) String customerId,
            @RequestParam(name = "tenant_id", required = false) Long tenantId,
            @RequestParam(name = "hours", defaultValue = "24") int hours) {
        if ((customerId == null || customerId.isBlank()) && tenantId == null) {
            return ResponseEntity.badRequest().build();
        }
        try {
            return ResponseEntity.ok(threatQueryService.getOverviewSnapshot(customerId, tenantId, hours));
        } catch (IllegalArgumentException e) {
            return ResponseEntity.badRequest().build();
        }
    }

    /**
     * 执行威胁评估
     * 
     * <p>API文档: POST /api/v1/assessment/evaluate
     * <p>基于蜜罐机制的聚合攻击数据执行实时威胁评估
     * 
     * @param request 评估请求数据
     * @return 评估结果
     */
    @PostMapping("/evaluate")
    @Operation(summary = "Execute threat assessment",
               description = "Evaluate threat based on aggregated attack data from honeypot detection")
    public ResponseEntity<AssessmentResponse> evaluateThreat(
            @Parameter(description = "Assessment request with aggregated attack data", required = true)
            @Valid @RequestBody AssessmentRequest request) {
        
        logger.info("Executing threat assessment: customerId={}, attackMac={}, attackCount={}",
                   request.getCustomerId(), request.getAttackMac(), request.getAttackCount());

        try {
            // 1. 转换请求为聚合数据
            AggregatedAttackData data = request.toAggregatedData();
            
            // 2. 验证数据完整性
            if (!data.isValid()) {
                logger.warn("Invalid assessment request: customerId={}, attackMac={}",
                           request.getCustomerId(), request.getAttackMac());
                return ResponseEntity.badRequest().build();
            }
            
            // 3. 执行威胁评估
            ThreatAssessment assessment = threatAssessmentService.assessThreat(data);
            
            // 4. 转换为响应DTO
            AssessmentResponse response = AssessmentResponse.fromEntity(assessment);
            
            logger.info("✅ Threat assessment completed: assessmentId={}, customerId={}, level={}, score={}",
                       response.getAssessmentId(), request.getCustomerId(),
                       response.getThreatLevel(), response.getThreatScore());
            
            return ResponseEntity.status(HttpStatus.CREATED).body(response);
            
        } catch (IllegalArgumentException e) {
            logger.warn("Invalid assessment data: customerId={}, error={}",
                       request.getCustomerId(), e.getMessage());
            return ResponseEntity.badRequest().build();
        } catch (Exception e) {
            logger.error("Error executing threat assessment: customerId={}, attackMac={}",
                        request.getCustomerId(), request.getAttackMac(), e);
            return ResponseEntity.internalServerError().build();
        }
    }

    /**
     * 获取评估详情
     * 
     * <p>API文档: threat_assessment_query_api.md § 5.1
     * 
     * @param assessmentId 评估记录ID
     * @return 评估详情
     */
    @GetMapping("/{assessmentId}")
    @Operation(summary = "Get assessment details",
               description = "Retrieve detailed information about a specific threat assessment")
    public ResponseEntity<ThreatAssessmentDetailResponse> getAssessment(
            @Parameter(description = "Assessment ID", required = true)
            @PathVariable Long assessmentId,
            @RequestHeader(name = "X-Auth-Roles", defaultValue = "") String roles,
            @RequestHeader(name = "X-Customer-Id", defaultValue = "") String customerId,
            @RequestHeader(name = "X-Tenant-Id", required = false) Long tenantId) {
        
        logger.debug("Retrieving assessment: id={}", assessmentId);

        try {
            ThreatAssessmentDetailResponse response = threatQueryService.getAssessmentDetail(assessmentId);
            var callerRoles = List.of(roles.split(","));
            boolean allowed = callerRoles.contains("SUPER_ADMIN")
                    || (callerRoles.contains("TENANT_ADMIN")
                        ? threatQueryService.customerBelongsToTenant(response.getCustomerId(), tenantId)
                        : (callerRoles.contains("CUSTOMER_ADMIN") || callerRoles.contains("CUSTOMER_USER"))
                            && !customerId.isBlank() && customerId.equals(response.getCustomerId()));
            return allowed ? ResponseEntity.ok(response) : ResponseEntity.status(403).build();
        } catch (IllegalArgumentException e) {
            logger.warn("Assessment not found: id={}", assessmentId);
            return ResponseEntity.notFound().build();
        } catch (Exception e) {
            logger.error("Error retrieving assessment: id={}", assessmentId, e);
            return ResponseEntity.internalServerError().build();
        }
    }

    @DeleteMapping("/{assessmentId}")
    @Operation(summary = "Delete a threat assessment")
    public ResponseEntity<Void> deleteAssessment(
            @PathVariable Long assessmentId,
            @RequestParam(name = "customer_id", required = false) String customerId,
            @RequestParam(name = "tenant_id", required = false) Long tenantId) {
        try {
            threatQueryService.deleteAssessment(assessmentId, customerId, tenantId);
            return ResponseEntity.noContent().build();
        } catch (IllegalArgumentException e) {
            logger.warn("Assessment delete rejected: id={}, customerId={}, tenantId={}, reason={}",
                    assessmentId, customerId, tenantId, e.getMessage());
            return ResponseEntity.notFound().build();
        }
    }

    @PostMapping("/batch-delete")
    @Operation(summary = "Delete multiple threat assessments")
    public ResponseEntity<Map<String, Integer>> batchDeleteAssessments(
            @Valid @RequestBody BatchDeleteAssessmentRequest request,
            @RequestParam(name = "customer_id", required = false) String customerId,
            @RequestParam(name = "tenant_id", required = false) Long tenantId) {
        try {
            int deleted = threatQueryService.deleteAssessments(request.getIds(), customerId, tenantId);
            return ResponseEntity.ok(Map.of("deleted", deleted));
        } catch (IllegalArgumentException e) {
            logger.warn("Assessment batch delete rejected: customerId={}, tenantId={}, reason={}",
                    customerId, tenantId, e.getMessage());
            return ResponseEntity.notFound().build();
        }
    }

    /**
     * 查询评估列表 (分页)
     * 
     * <p>API文档: threat_assessment_query_api.md § 5.2
     * 
     * @param customerId 客户ID (必需)
     * @param page 页码 (从0开始,默认0)
     * @param size 每页大小 (默认20)
     * @return 分页结果
     */
    @GetMapping("/assessments")
    @Operation(summary = "Query assessment list",
               description = "Query threat assessments with pagination")
    public ResponseEntity<Page<ThreatAssessmentDetailResponse>> getAssessmentList(
            @Parameter(description = "Customer ID", required = true)
            @RequestParam(name = "customer_id") String customerId,
            
            @Parameter(description = "Page number (0-based)", required = false)
            @RequestParam(defaultValue = "0") int page,
            
            @Parameter(description = "Page size", required = false)
            @RequestParam(defaultValue = "20") int size,

            @Parameter(description = "Threat level filter", required = false)
            @RequestParam(name = "threat_level", required = false) String threatLevel,

            @Parameter(description = "Start time in ISO-8601", required = false)
            @RequestParam(name = "start_time", required = false) String startTime,

            @Parameter(description = "End time in ISO-8601", required = false)
            @RequestParam(name = "end_time", required = false) String endTime,

            @Parameter(description = "Attacker MAC filter", required = false)
            @RequestParam(name = "attack_mac", required = false) String attackMac,

            @Parameter(description = "Detection window tier (1=30s, 2=5m, 3=15m)", required = false)
            @RequestParam(name = "detection_tier", required = false) Integer detectionTier) {

        logger.info("Querying assessment list: customerId={}, page={}, size={}, threatLevel={}, startTime={}, endTime={}, attackMac={}",
                customerId, page, size, threatLevel, startTime, endTime, attackMac);

        try {
            Instant parsedStartTime = startTime != null && !startTime.isBlank() ? Instant.parse(startTime) : null;
            Instant parsedEndTime = endTime != null && !endTime.isBlank() ? Instant.parse(endTime) : null;

            Page<ThreatAssessmentDetailResponse> result = threatQueryService.getAssessmentList(
                    customerId, page, size, threatLevel, parsedStartTime, parsedEndTime, attackMac, detectionTier);
            return ResponseEntity.ok(result);
        } catch (DateTimeParseException e) {
            logger.warn("Invalid time format when querying assessment list: customerId={}, startTime={}, endTime={}",
                    customerId, startTime, endTime, e);
            return ResponseEntity.badRequest().build();
        } catch (Exception e) {
            logger.error("Error querying assessment list: customerId={}", customerId, e);
            return ResponseEntity.internalServerError().build();
        }
    }

    @GetMapping("/assessments/tenant")
    public ResponseEntity<Page<ThreatAssessmentDetailResponse>> getTenantAssessmentList(
            @RequestParam(name = "customer_ids") List<String> customerIds,
            @RequestParam(defaultValue = "0") int page,
            @RequestParam(defaultValue = "20") int size) {

        logger.info("Querying tenant assessment list: customerIds={}, page={}, size={}", customerIds, page, size);

        try {
            Page<ThreatAssessmentDetailResponse> result = threatQueryService.getTenantAssessmentList(customerIds, page, size);
            return ResponseEntity.ok(result);
        } catch (Exception e) {
            logger.error("Error querying tenant assessment list: customerIds={}", customerIds, e);
            return ResponseEntity.internalServerError().build();
        }
    }

    @GetMapping("/grouped")
    @Operation(summary = "Get grouped assessment list",
            description = "Get threat assessments grouped by attack MAC address")
    public ResponseEntity<Page<GroupedThreatResponse>> getGroupedAssessments(
            @Parameter(description = "Customer ID", required = true)
            @RequestParam(name = "customer_id") String customerId,
            @RequestParam(defaultValue = "0") int page,
            @RequestParam(defaultValue = "20") int size,
            @RequestParam(name = "threat_level", required = false) String threatLevel,
            @RequestParam(name = "start_time", required = false) String startTime,
            @RequestParam(name = "end_time", required = false) String endTime,
            @RequestParam(name = "attack_mac", required = false) String attackMac) {

        logger.info("Querying grouped assessments: customerId={}, page={}, size={}", customerId, page, size);

        try {
            Instant start = startTime != null && !startTime.isBlank() ? Instant.parse(startTime) : null;
            Instant end = endTime != null && !endTime.isBlank() ? Instant.parse(endTime) : null;
            Page<GroupedThreatResponse> result = threatQueryService.getGroupedAssessmentList(
                    customerId, page, size, threatLevel, start, end, attackMac);
            return ResponseEntity.ok(result);
        } catch (DateTimeParseException e) {
            return ResponseEntity.badRequest().build();
        } catch (Exception e) {
            logger.error("Error querying grouped assessments: customerId={}", customerId, e);
            return ResponseEntity.internalServerError().build();
        }
    }

    @GetMapping("/grouped/tenant")
    public ResponseEntity<Page<GroupedThreatResponse>> getTenantGroupedAssessments(
            @RequestParam(name = "customer_ids") List<String> customerIds,
            @RequestParam(defaultValue = "0") int page,
            @RequestParam(defaultValue = "20") int size) {

        logger.info("Querying tenant grouped assessments: customerIds={}, page={}, size={}", customerIds, page, size);

        try {
            Page<GroupedThreatResponse> result = threatQueryService.getTenantGroupedAssessmentList(customerIds, page, size);
            return ResponseEntity.ok(result);
        } catch (Exception e) {
            logger.error("Error querying tenant grouped assessments: customerIds={}", customerIds, e);
            return ResponseEntity.internalServerError().build();
        }
    }

    /**
     * 获取威胁统计
     * 
     * <p>API文档: threat_assessment_query_api.md § 5.4
     * <p>前端对接: Dashboard统计卡片
     * 
     * @param customerId 客户ID (必需)
     * @return 统计结果
     */
    @GetMapping("/statistics")
    @Operation(summary = "Get threat statistics",
               description = "Get threat statistics including level distribution and average scores")
    public ResponseEntity<ThreatStatisticsResponse> getStatistics(
            @Parameter(description = "Customer ID", required = true)
            @RequestParam(name = "customer_id") String customerId) {

        logger.info("Getting threat statistics: customerId={}", customerId);

        try {
            ThreatStatisticsResponse response = threatQueryService.getStatistics(customerId);
            return ResponseEntity.ok(response);
        } catch (Exception e) {
            logger.error("Error getting statistics: customerId={}", customerId, e);
            return ResponseEntity.internalServerError().build();
        }
    }

    @GetMapping("/statistics/tenant")
    public ResponseEntity<ThreatStatisticsResponse> getTenantStatistics(
            @RequestParam(name = "customer_ids") List<String> customerIds) {

        logger.info("Getting tenant threat statistics: customerIds={}", customerIds);

        try {
            ThreatStatisticsResponse response = threatQueryService.getTenantStatistics(customerIds);
            return ResponseEntity.ok(response);
        } catch (Exception e) {
            logger.error("Error getting tenant statistics: customerIds={}", customerIds, e);
            return ResponseEntity.internalServerError().build();
        }
    }

    /**
     * 获取威胁趋势 (最近24小时)
     * 
     * <p>API文档: threat_assessment_query_api.md § 5.3
     * <p>前端对接: Dashboard趋势图
     * 
     * @param customerId 客户ID (必需)
     * @return 趋势数据点列表 (按小时聚合)
     */
    @GetMapping("/trend")
    @Operation(summary = "Get threat trend",
               description = "Get threat trend for the specified time range (hourly aggregation)")
    public ResponseEntity<List<TrendDataPoint>> getThreatTrend(
            @Parameter(description = "Customer ID", required = true)
            @RequestParam(name = "customer_id") String customerId,
            @Parameter(description = "Hours to look back (default 24)")
            @RequestParam(name = "hours", defaultValue = "24") int hours) {

        logger.info("Getting threat trend: customerId={}, hours={}", customerId, hours);

        try {
            List<TrendDataPoint> trend = threatQueryService.getThreatTrend(customerId, hours);
            return ResponseEntity.ok(trend);
        } catch (Exception e) {
            logger.error("Error getting threat trend: customerId={}", customerId, e);
            return ResponseEntity.internalServerError().build();
        }
    }

    @GetMapping("/trend/tenant")
    public ResponseEntity<List<TrendDataPoint>> getTenantThreatTrend(
            @RequestParam(name = "customer_ids") List<String> customerIds,
            @RequestParam(name = "hours", defaultValue = "24") int hours) {

        logger.info("Getting tenant threat trend: customerIds={}, hours={}", customerIds, hours);

        try {
            List<TrendDataPoint> trend = threatQueryService.getTenantThreatTrend(customerIds, hours);
            return ResponseEntity.ok(trend);
        } catch (Exception e) {
            logger.error("Error getting tenant threat trend: customerIds={}", customerIds, e);
            return ResponseEntity.internalServerError().build();
        }
    }

    /**
     * 获取原始攻击事件端口分布 (TOP 15)
     * 
     * <p>前端对接: Dashboard端口分布横向条形图
     * 
     * @param customerId 客户ID (必需)
     * @return 端口分布列表
     */
    @GetMapping("/port-distribution")
    @Operation(summary = "Get port distribution",
               description = "Get top 15 attacked ports from raw attack events")
    public ResponseEntity<List<PortDistribution>> getPortDistribution(
            @Parameter(description = "Customer ID", required = true)
            @RequestParam(name = "customer_id") String customerId,
            @Parameter(description = "Hours to look back (default 24)")
            @RequestParam(name = "hours", defaultValue = "24") int hours) {

        logger.info("Getting port distribution: customerId={}, hours={}", customerId, hours);

        try {
            List<PortDistribution> distribution = threatQueryService.getPortDistribution(customerId, hours);
            return ResponseEntity.ok(distribution);
        } catch (Exception e) {
            logger.error("Error getting port distribution: customerId={}", customerId, e);
            return ResponseEntity.internalServerError().build();
        }
    }

    @GetMapping("/port-distribution/tenant")
    public ResponseEntity<List<PortDistribution>> getTenantPortDistribution(
            @RequestParam(name = "customer_ids") List<String> customerIds,
            @RequestParam(name = "hours", defaultValue = "24") int hours) {

        logger.info("Getting tenant port distribution: customerIds={}, hours={}", customerIds, hours);

        try {
            List<PortDistribution> distribution = threatQueryService.getTenantPortDistribution(customerIds, hours);
            return ResponseEntity.ok(distribution);
        } catch (Exception e) {
            logger.error("Error getting tenant port distribution: customerIds={}", customerIds, e);
            return ResponseEntity.internalServerError().build();
        }
    }

    @GetMapping("/top-attackers")
    public ResponseEntity<List<TopAttackerResponse>> getTopAttackers(
            @RequestParam(name = "customer_id") String customerId,
            @RequestParam(name = "limit", defaultValue = "10") int limit,
            @RequestParam(name = "hours", defaultValue = "24") int hours) {

        logger.info("Getting top attackers: customerId={}, limit={}, hours={}", customerId, limit, hours);

        try {
            List<TopAttackerResponse> response = threatQueryService.getTopAttackers(customerId, limit, hours);
            return ResponseEntity.ok(response);
        } catch (Exception e) {
            logger.error("Error getting top attackers: customerId={}", customerId, e);
            return ResponseEntity.internalServerError().build();
        }
    }

    @GetMapping("/top-attackers/tenant")
    public ResponseEntity<List<TopAttackerResponse>> getTenantTopAttackers(
            @RequestParam(name = "customer_ids") List<String> customerIds,
            @RequestParam(name = "limit", defaultValue = "10") int limit,
            @RequestParam(name = "hours", defaultValue = "24") int hours) {

        logger.info("Getting tenant top attackers: customerIds={}, limit={}, hours={}", customerIds, limit, hours);

        try {
            List<TopAttackerResponse> response = threatQueryService.getTenantTopAttackers(customerIds, limit, hours);
            return ResponseEntity.ok(response);
        } catch (Exception e) {
            logger.error("Error getting tenant top attackers: customerIds={}", customerIds, e);
            return ResponseEntity.internalServerError().build();
        }
    }

    /**
     * 健康检查
     * 
     * <p>API文档: threat_assessment_query_api.md § 5.6
     */
    @GetMapping("/health")
    @Operation(summary = "Health check",
               description = "Check if the threat assessment service is healthy")
    public ResponseEntity<Map<String, String>> health() {
        Map<String, String> status = new HashMap<>();
        status.put("status", "UP");
        status.put("service", "threat-assessment");
        return ResponseEntity.ok(status);
    }
}
