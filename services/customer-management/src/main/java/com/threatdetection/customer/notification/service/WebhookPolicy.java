package com.threatdetection.customer.notification.service;

import java.net.InetAddress;
import java.net.URI;
import java.net.UnknownHostException;
import java.util.Locale;

final class WebhookPolicy {
    private WebhookPolicy() {}

    static URI destination(String url) {
        URI target = URI.create(url);
        String scheme = target.getScheme();
        String host = target.getHost();
        if (!("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme))
                || host == null || target.getRawUserInfo() != null || target.getRawFragment() != null
                || target.getPort() == 0 || target.getPort() > 65535) {
            throw new IllegalArgumentException("Invalid webhook URL");
        }
        String normalized = host.toLowerCase(Locale.ROOT).replaceFirst("\\.$", "");
        if ((!normalized.contains(".") && !normalized.contains(":"))
                || normalized.endsWith(".localhost") || normalized.endsWith(".docker.internal")
                || normalized.equals("metadata.google.internal")) {
            throw new IllegalArgumentException("Webhook destination is not permitted");
        }
        return target;
    }

    static InetAddress[] resolveAllowed(String host) throws UnknownHostException {
        InetAddress[] addresses = InetAddress.getAllByName(host);
        for (InetAddress address : addresses) {
            if (!isAllowedAddress(address)) {
                throw new IllegalArgumentException("Webhook destination is not permitted");
            }
        }
        return addresses;
    }

    static boolean isAllowedAddress(InetAddress address) {
        String ip = address.getHostAddress();
        return !address.isAnyLocalAddress() && !address.isLoopbackAddress()
                && !address.isLinkLocalAddress() && !address.isMulticastAddress()
                && !"100.100.100.200".equals(ip) && !"fd00:ec2:0:0:0:0:0:254".equals(ip);
    }

    static boolean isAllowedHeader(String name) {
        String normalized = name.toLowerCase(Locale.ROOT);
        return !normalized.startsWith("x-auth-") && !normalized.startsWith("x-internal-")
                && !normalized.equals("x-customer-id") && !normalized.equals("x-tenant-id")
                && !normalized.equals("host");
    }
}
