package com.threatdetection.gateway.auth.service;

import com.threatdetection.gateway.auth.entity.LlmProvider;

public final class LlmProviderAccess {
    private LlmProviderAccess() {}

    public static boolean canUse(LlmProvider provider, Long userId, Long tenantId) {
        return "SYSTEM".equals(provider.getOwnerType())
                || ("TENANT".equals(provider.getOwnerType()) && tenantId != null && tenantId.equals(provider.getOwnerId()))
                || ("USER".equals(provider.getOwnerType()) && userId != null && userId.equals(provider.getOwnerId()));
    }
}
