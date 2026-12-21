package com.threatdetection.gateway.auth.service;

import io.jsonwebtoken.Claims;
import io.jsonwebtoken.ExpiredJwtException;
import io.jsonwebtoken.Jwts;
import io.jsonwebtoken.MalformedJwtException;
import io.jsonwebtoken.UnsupportedJwtException;
import io.jsonwebtoken.security.Keys;
import io.jsonwebtoken.security.SignatureException;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

import jakarta.annotation.PostConstruct;
import java.security.Key;
import java.util.Date;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/**
 * JWT Token provider — sign, validate, parse
 */
@Slf4j
@Component
public class JwtTokenProvider {

    @Value("${jwt.secret:defaultSecretKeyThatShouldBeChangedInProduction1234567890}")
    private String secret;

    @Value("${jwt.expiration-ms:1800000}")
    private long expirationMs;

    @Value("${jwt.refresh-expiration-ms:86400000}")
    private long refreshExpirationMs;  // 24 hours

    private Key signingKey;

    @PostConstruct
    public void init() {
        // Pad or hash the secret to ensure >= 256 bits for HS256
        byte[] keyBytes = secret.getBytes();
        if (keyBytes.length < 32) {
            byte[] padded = new byte[32];
            System.arraycopy(keyBytes, 0, padded, 0, Math.min(keyBytes.length, 32));
            keyBytes = padded;
        }
        this.signingKey = Keys.hmacShaKeyFor(keyBytes);
    }

    public String generateToken(Long userId, String username, String customerId, Long tenantId, List<String> roles,
                                AuthSessionService.Session session, long now) {
        return sign(username, Map.of(
                "userId", userId,
                "roles", roles,
                "customerId", customerId != null ? customerId : "",
                "tenantId", tenantId != null ? tenantId : 0L,
                "type", "access"), session, now, expirationMs);
    }

    public String generateRefreshToken(Long userId, String username, AuthSessionService.Session session, long now) {
        return sign(username, Map.of("userId", userId, "type", "refresh"), session, now, refreshExpirationMs);
    }

    private String sign(String username, Map<String, Object> claims, AuthSessionService.Session session,
                        long now, long lifetimeMs) {
        long remaining = session.absoluteExpiresAt() - now;
        if (remaining <= 0) throw AuthSessionService.expired();
        return Jwts.builder()
                .setSubject(username)
                .addClaims(claims)
                .claim("sid", session.sid().toString())
                .setId(UUID.randomUUID().toString())
                .setIssuedAt(new Date(now))
                .setExpiration(new Date(now + Math.min(lifetimeMs, remaining)))
                .signWith(signingKey)
                .compact();
    }

    // Expired claims are used only to revoke a session, after signature verification.
    public Claims parseForRevocation(String token) {
        try {
            return parseToken(token);
        } catch (ExpiredJwtException expired) {
            return expired.getClaims();
        }
    }

    public Claims parseToken(String token) {
        return Jwts.parserBuilder()
                .setSigningKey(signingKey)
                .build()
                .parseClaimsJws(token)
                .getBody();
    }

    public boolean validateToken(String token) {
        try {
            parseToken(token);
            return true;
        } catch (SignatureException e) {
            log.warn("Invalid JWT signature: {}", e.getMessage());
        } catch (MalformedJwtException e) {
            log.warn("Malformed JWT: {}", e.getMessage());
        } catch (ExpiredJwtException e) {
            log.warn("Expired JWT: {}", e.getMessage());
        } catch (UnsupportedJwtException e) {
            log.warn("Unsupported JWT: {}", e.getMessage());
        } catch (IllegalArgumentException e) {
            log.warn("Empty JWT: {}", e.getMessage());
        }
        return false;
    }

    public String getUsernameFromToken(String token) {
        return parseToken(token).getSubject();
    }

    @SuppressWarnings("unchecked")
    public List<String> getRolesFromToken(String token) {
        Claims claims = parseToken(token);
        return (List<String>) claims.get("roles");
    }

    public String getCustomerIdFromToken(String token) {
        Claims claims = parseToken(token);
        String cid = (String) claims.get("customerId");
        return (cid == null || cid.isEmpty()) ? null : cid;
    }

    public Long getUserIdFromToken(String token) {
        Claims claims = parseToken(token);
        return ((Number) claims.get("userId")).longValue();
    }

    public Long getTenantIdFromToken(String token) {
        Claims claims = parseToken(token);
        Object tid = claims.get("tenantId");
        if (tid == null) return null;
        long val = ((Number) tid).longValue();
        return val == 0L ? null : val;
    }

    public long getExpirationMs() {
        return expirationMs;
    }
}
