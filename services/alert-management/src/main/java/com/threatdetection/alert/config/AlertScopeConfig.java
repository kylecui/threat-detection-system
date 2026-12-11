package com.threatdetection.alert.config;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.namedparam.MapSqlParameterSource;
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate;
import org.springframework.web.servlet.HandlerInterceptor;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

import java.util.List;
import java.util.regex.Pattern;

@Configuration
class AlertScopeConfig implements WebMvcConfigurer {
    private static final Pattern RESOURCE = Pattern.compile("^/api/v1/alerts/([0-9]{1,18})(?:/.*)?$");
    private final NamedParameterJdbcTemplate jdbc;

    AlertScopeConfig(NamedParameterJdbcTemplate jdbc) {
        this.jdbc=jdbc;
    }

    @Override
    public void addInterceptors(InterceptorRegistry registry) {
        registry.addInterceptor(new HandlerInterceptor() {
            @Override
            public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler) throws Exception {
                var match=RESOURCE.matcher(request.getRequestURI());
                String header=request.getHeader("X-Auth-Roles");
                if (!match.matches() || header==null) return true;
                var roles=List.of(header.split(","));
                if (roles.contains("SUPER_ADMIN")) return true;
                String customer=request.getHeader("X-Customer-Id");
                String tenant=request.getHeader("X-Tenant-Id");
                boolean scopedCustomer=roles.contains("CUSTOMER_USER") || roles.contains("CUSTOMER_ADMIN");
                boolean scopedTenant=roles.contains("TENANT_ADMIN");
                if ((!scopedTenant && !scopedCustomer) || (scopedTenant && (tenant==null || !tenant.matches("[0-9]{1,18}")))
                        || (!scopedTenant && (customer==null || customer.isBlank()))) {
                    response.sendError(403);
                    return false;
                }
                Boolean allowed=jdbc.queryForObject("""
                        SELECT EXISTS(SELECT FROM alerts a
                          JOIN customers c ON c.customer_id=(CAST(a.metadata AS jsonb)->>'customerId')
                          JOIN tenants t ON t.id=c.tenant_id
                          WHERE a.id=:alert AND c.status='ACTIVE' AND t.status='ACTIVE'
                            AND (CAST(:tenant AS bigint) IS NULL OR c.tenant_id=:tenant)
                            AND (CAST(:customer AS text) IS NULL OR c.customer_id=:customer))
                        """,new MapSqlParameterSource("alert",Long.valueOf(match.group(1)))
                        .addValue("tenant",scopedTenant ? Long.valueOf(tenant) : null)
                        .addValue("customer",scopedTenant ? null : customer),Boolean.class);
                if (!Boolean.TRUE.equals(allowed)) response.sendError(404);
                return Boolean.TRUE.equals(allowed);
            }
        }).addPathPatterns("/api/v1/alerts/**");
    }
}
