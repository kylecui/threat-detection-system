package com.threatdetection.ingestion.repository;

import com.threatdetection.ingestion.model.DeviceStatusHistoryEntity;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;
import org.springframework.stereotype.Repository;

import java.time.Instant;
import java.util.List;

/**
 * V1哨兵心跳状态历史数据访问层
 */
@Repository
public interface DeviceStatusHistoryRepository extends JpaRepository<DeviceStatusHistoryEntity, Long> {

    @Modifying
    @Query(value = """
            INSERT INTO device_status_history
                (dev_serial, customer_id, sentry_count, real_host_count, dev_start_time, dev_end_time,
                 report_time, created_at, heartbeat_uid, sent_at, received_at, raw_time, raw_log)
            VALUES (:serial, :customer, :sentries, :hosts, :startTime, :endTime,
                    :receivedAt, :receivedAt, :uid, :sentAt, :receivedAt, LEFT(:rawTime, 64), :rawLog)
            ON CONFLICT (heartbeat_uid) WHERE heartbeat_uid IS NOT NULL DO NOTHING
            """, nativeQuery = true)
    int insertHeartbeat(@Param("serial") String serial, @Param("customer") String customer,
                        @Param("sentries") int sentries, @Param("hosts") int hosts,
                        @Param("startTime") Long startTime, @Param("endTime") Long endTime,
                        @Param("uid") String uid, @Param("sentAt") Instant sentAt,
                        @Param("receivedAt") Instant receivedAt, @Param("rawTime") String rawTime,
                        @Param("rawLog") String rawLog);

    List<DeviceStatusHistoryEntity> findByDevSerialOrderByReportTimeDesc(String devSerial);

    List<DeviceStatusHistoryEntity> findByCustomerIdOrderByReportTimeDesc(String customerId);
}
