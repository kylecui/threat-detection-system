package com.threatdetection.alert.service.notification;

import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import org.springframework.web.reactive.function.client.WebClient;

import java.time.Duration;
import java.util.Map;

/**
 * Slack通知服务
 */
@Service
@RequiredArgsConstructor
@Slf4j
public class SlackService {

    private final WebClient.Builder webClientBuilder;

    @Value("${slack.webhook.url:}")
    private String slackWebhookUrl;

    /**
     * 发送Slack消息
     * @param webhookUrl Slack webhook URL
     * @param message 消息内容
     * @return 发送结果
     */
    public SlackResult sendMessage(String webhookUrl, String message) {
        try {
            WebhookClient.post(webClientBuilder, webhookUrl, Map.of("text", message), Map.of(), null)
                    .block(Duration.ofSeconds(10));
            return SlackResult.success();
        } catch (Exception error) {
            log.warn("Slack webhook delivery failed");
            return SlackResult.failure("Webhook delivery failed");
        }
    }

    /**
     * 发送Slack消息（使用配置的webhook URL）
     * @param message 消息内容
     * @return 发送结果
     */
    public SlackResult sendMessage(String message) {
        if (!isAvailable()) {
            return SlackResult.failure("Slack webhook URL not configured");
        }
        return sendMessage(slackWebhookUrl, message);
    }

    /**
     * 检查服务是否可用
     * @return true if available
     */
    public boolean isAvailable() {
        return slackWebhookUrl != null && !slackWebhookUrl.isEmpty();
    }

    public static class SlackResult {
        private final boolean success;
        private final String errorMessage;

        public SlackResult(boolean success, String errorMessage) {
            this.success = success;
            this.errorMessage = errorMessage;
        }

        public static SlackResult success() {
            return new SlackResult(true, null);
        }

        public static SlackResult failure(String errorMessage) {
            return new SlackResult(false, errorMessage);
        }

        public boolean isSuccess() {
            return success;
        }

        public String getErrorMessage() {
            return errorMessage;
        }
    }
}