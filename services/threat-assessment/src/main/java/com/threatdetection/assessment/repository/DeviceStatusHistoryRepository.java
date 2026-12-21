package com.threatdetection.assessment.repository;

import com.threatdetection.assessment.model.DeviceStatusHistory;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;
import org.springframework.stereotype.Repository;

import java.time.Instant;
import java.util.List;
import java.util.Optional;

/**
 * 设备状态历史记录仓库
 */
@Repository
public interface DeviceStatusHistoryRepository extends JpaRepository<DeviceStatusHistory, Long> {
    
    /**
     * 根据设备序列号查找最新状态
     */
    Optional<DeviceStatusHistory> findTopByDevSerialOrderByReportTimeDesc(String devSerial);
    
    /**
     * 根据客户ID查找所有设备状态
     */
    List<DeviceStatusHistory> findByCustomerIdOrderByReportTimeDesc(String customerId);

    @Query(value = """
            SELECT * FROM device_status_history
            WHERE customer_id = :customer AND UPPER(dev_serial) = UPPER(:serial)
              AND received_at <= :receivedAt AND heartbeat_uid IS DISTINCT FROM :uid
            ORDER BY received_at DESC, id DESC LIMIT 1
            """, nativeQuery = true)
    Optional<DeviceStatusHistory> findPreviousHeartbeat(@Param("serial") String serial, @Param("customer") String customer,
                                                        @Param("receivedAt") Instant receivedAt, @Param("uid") String uid);

    @Modifying
    @Query(value = """
            INSERT INTO device_status_history AS existing
                (dev_serial, customer_id, sentry_count, real_host_count, dev_start_time, dev_end_time,
                 report_time, created_at, heartbeat_uid, sent_at, received_at, raw_time, raw_log,
                 is_healthy, is_expired, is_expiring_soon, sentry_count_changed, real_host_count_changed)
            VALUES (:#{#status.devSerial}, :#{#status.customerId}, :#{#status.sentryCount}, :#{#status.realHostCount},
                    :#{#status.devStartTime}, :#{#status.devEndTime}, :#{#status.receivedAt}, :#{#status.receivedAt},
                    :#{#status.heartbeatUid}, :#{#status.sentAt}, :#{#status.receivedAt},
                    LEFT(:#{#status.rawTime}, 64), :#{#status.rawLog}, :#{#status.isHealthy},
                    :#{#status.isExpired}, :#{#status.isExpiringSoon},
                    :#{#status.sentryCountChanged}, :#{#status.realHostCountChanged})
            ON CONFLICT (heartbeat_uid) WHERE heartbeat_uid IS NOT NULL DO UPDATE SET
                is_healthy = EXCLUDED.is_healthy,
                is_expired = EXCLUDED.is_expired,
                is_expiring_soon = EXCLUDED.is_expiring_soon,
                sentry_count_changed = EXCLUDED.sentry_count_changed,
                real_host_count_changed = EXCLUDED.real_host_count_changed,
                raw_log = COALESCE(NULLIF(existing.raw_log, ''), EXCLUDED.raw_log)
            """, nativeQuery = true)
    int upsertHeartbeatHealth(@Param("status") DeviceStatusHistory status);
    
    /**
     * 查找所有不健康的设备
     */
    List<DeviceStatusHistory> findByIsHealthyFalseOrderByReportTimeDesc();
    
    /**
     * 查找所有临近到期的设备
     */
    List<DeviceStatusHistory> findByIsExpiringSoonTrueOrderByReportTimeDesc();
    
    /**
     * 查找所有已过期的设备
     */
    List<DeviceStatusHistory> findByIsExpiredTrueOrderByReportTimeDesc();
    
    /**
     * 查找指定时间范围内的设备状态
     */
    @Query("SELECT d FROM DeviceStatusHistory d WHERE d.devSerial = :devSerial " +
           "AND d.reportTime BETWEEN :startTime AND :endTime ORDER BY d.reportTime DESC")
    List<DeviceStatusHistory> findByDevSerialAndTimeRange(
        @Param("devSerial") String devSerial,
        @Param("startTime") Instant startTime,
        @Param("endTime") Instant endTime
    );
    
    /**
     * 统计客户的设备数量
     */
    @Query("SELECT COUNT(DISTINCT d.devSerial) FROM DeviceStatusHistory d WHERE d.customerId = :customerId")
    Long countDevicesByCustomerId(@Param("customerId") String customerId);
    
    /**
     * 查找诱饵数量变化的记录
     */
    List<DeviceStatusHistory> findBySentryCountChangedTrueOrderByReportTimeDesc();
    
    /**
     * 查找在线设备数量变化的记录
     */
    List<DeviceStatusHistory> findByRealHostCountChangedTrueOrderByReportTimeDesc();
}
