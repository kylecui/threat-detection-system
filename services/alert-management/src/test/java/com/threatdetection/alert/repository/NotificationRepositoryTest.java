package com.threatdetection.alert.repository;

import com.threatdetection.alert.model.Notification;
import com.threatdetection.alert.model.NotificationChannel;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.orm.jpa.DataJpaTest;
import org.springframework.boot.test.autoconfigure.orm.jpa.TestEntityManager;
import org.springframework.jdbc.core.JdbcTemplate;

import java.sql.Timestamp;
import java.time.LocalDateTime;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

@DataJpaTest(properties = {
        "spring.jpa.database-platform=org.hibernate.dialect.H2Dialect",
        "spring.jpa.hibernate.ddl-auto=create-drop"
})
class NotificationRepositoryTest {

    @Autowired
    private NotificationRepository notifications;

    @Autowired
    private JdbcTemplate jdbc;

    @Autowired
    private TestEntityManager entityManager;

    @Test
    void deletesOnlyNotificationsOlderThanTheCutoff() {
        Long old = notifications.saveAndFlush(new Notification(null, NotificationChannel.EMAIL, "old@example.invalid"))
                .getId();
        Long recent = notifications.saveAndFlush(new Notification(null, NotificationChannel.EMAIL, "new@example.invalid"))
                .getId();
        LocalDateTime cutoff = LocalDateTime.now().minusDays(7);
        jdbc.update("UPDATE notifications SET created_at = ? WHERE id = ?", Timestamp.valueOf(cutoff.minusDays(1)), old);

        assertEquals(1, notifications.deleteOldNotifications(cutoff));
        entityManager.clear();
        assertFalse(notifications.existsById(old));
        assertTrue(notifications.existsById(recent));
    }
}
