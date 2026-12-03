import { createHmac } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { z } from "zod";

const text = z.string().min(1);
const seconds = z.int().nonnegative();
const accessClaims = z.object({
    sub: text,
    client_id: text,
    gty: z.enum(["authorization_code", "refresh_token", "client_credentials"]).optional(),
    scope: z.string(),
    permissions: z.array(z.string()),
    jti: text,
    iat: seconds,
}).refine(({ sub, client_id, gty }) =>
    gty === "client_credentials" ? sub === client_id : sub !== client_id,
);
const logoutEvent = "http://schemas.openid.net/event/backchannel-logout";
const logoutClaims = z.object({
    sub: text,
    jti: text,
    iat: seconds,
    events: z.object({ [logoutEvent]: z.record(z.string(), z.unknown()) }),
});
const revocationClaims = z.object({
    access_token_jti: text,
    valid_after: seconds,
    access_token_expires_at: seconds.nullable().optional(),
});
const challengeValue = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const httpUrl = z.string().url().refine((value) => {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username &&
        !url.password && !url.search && !url.hash;
}).transform((value) => value.replace(/\/$/, ""));

export function readAuthSettings(env) {
    const optional = (value) => value?.trim() || undefined;
    const settings = z.object({
        issuer: httpUrl,
        audience: text,
        internalUrl: httpUrl.optional(),
        resourceSecret: text.optional(),
        backchannelPath: z.string().regex(/^\/auth\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/),
    }).parse({
        issuer: optional(env.BASIS_AUTH_ISSUER) ?? "https://auth.bisz.dev",
        audience: optional(env.BASIS_AUTH_RESOURCE) ?? "urn:basis:api:shortlinks",
        internalUrl: optional(env.BASIS_AUTH_INTERNAL_URL),
        resourceSecret: optional(env.BASIS_AUTH_RESOURCE_SECRET),
        backchannelPath: optional(env.BASIS_AUTH_BACKCHANNEL_PATH) ?? "/auth/backchannel-logout",
    });
    if (Boolean(settings.internalUrl) !== Boolean(settings.resourceSecret)) {
        throw new Error("Set both BASIS_AUTH_INTERNAL_URL and BASIS_AUTH_RESOURCE_SECRET for backchannel verification");
    }
    return settings;
}

function rejectAccess(c, reason) {
    console.warn("Basis Auth access token rejected:", reason);
    return c.json({ error: "invalid_token", error_description: "Invalid access token" }, 401, {
        "WWW-Authenticate": 'Bearer error="invalid_token"',
    });
}

export function createAuth(settings, revocations, {
    keys = createRemoteJWKSet(new URL(`${settings.issuer}/oauth/jwks`)),
    send = fetch,
} = {}) {
    async function verify(token, typ) {
        const { payload } = await jwtVerify(token, keys, {
            algorithms: ["RS256"],
            issuer: settings.issuer,
            audience: settings.audience,
            typ,
            requiredClaims: ["exp", "iat"],
        });
        return payload;
    }

    function requireScope(scope) {
        return async (c, next) => {
            let claims;
            try {
                const token = /^Bearer (\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
                if (!token) return rejectAccess(c, "Missing bearer access token");
                claims = accessClaims.parse(await verify(token, "at+jwt"));
            } catch (error) {
                return rejectAccess(c, error.code ?? error.name);
            }
            if (await revocations.isRevoked(claims)) return rejectAccess(c, "Access token revoked");
            if (!claims.scope.split(/\s+/).includes(scope)) {
                return c.json({ error: "insufficient_scope" }, 403, {
                    "WWW-Authenticate": `Bearer error="insufficient_scope", scope="${scope}"`,
                });
            }
            await next();
        };
    }

    async function sendProof(nonce, challenge) {
        const challenge_hash = createHmac("sha256", settings.resourceSecret).update(challenge).digest("hex");
        const response = await send(new URL("/internal/backchannel/validate", settings.internalUrl), {
            method: "POST",
            headers: {
                Authorization: `Bearer ${settings.resourceSecret}`,
                "X-Basis-Resource": encodeURIComponent(settings.audience),
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ nonce, challenge_hash }),
            redirect: "error",
            signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) throw new Error(`Proof rejected (HTTP ${response.status})`);
        await response.body?.cancel();
    }

    async function backchannel(c) {
        if (c.req.header("content-type")?.split(";")[0].trim().toLowerCase() !==
            "application/x-www-form-urlencoded") {
            return c.json({ error: "invalid_request" }, 415);
        }
        const form = new URLSearchParams(await c.req.text());
        const action = form.get("action");
        if (action === "test") {
            if (!settings.resourceSecret || !settings.internalUrl) {
                return c.json({ error: "backchannel_not_configured" }, 503);
            }
            const nonce = challengeValue.safeParse(form.get("nonce"));
            const challenge = challengeValue.safeParse(form.get("challenge"));
            if (!nonce.success || !challenge.success) return c.json({ error: "invalid_request" }, 400);
            setImmediate(() => {
                sendProof(nonce.data, challenge.data).catch((error) => {
                    console.error("Basis Auth backchannel verification failed:", error.message);
                });
            });
            return c.body(null, 202);
        }

        let apply;
        try {
            if (action === "revoke_access_token") {
                const payload = revocationClaims.parse(await verify(form.get("revocation_token"), "at-revocation+jwt"));
                if (form.get("jti") !== payload.access_token_jti ||
                    form.get("valid_after") !== String(payload.valid_after)) {
                    throw new Error("Revocation fields do not match token");
                }
                apply = () => revocations.revokeToken(
                    payload.access_token_jti, payload.valid_after, payload.access_token_expires_at ?? null,
                );
            } else if (action === null && form.has("logout_token")) {
                const payload = logoutClaims.parse(await verify(form.get("logout_token"), "logout+jwt"));
                apply = () => revocations.logoutSubject(payload.sub, payload.iat);
            } else {
                return c.json({ error: "invalid_request" }, 400);
            }
        } catch (error) {
            console.warn("Basis Auth callback rejected:", error.code ?? error.name);
            return c.json({ error: "invalid_request" }, 400);
        }

        // Let persistence errors return 5xx so Basis Auth can retry delivery.
        await apply();
        return c.body(null, 204);
    }

    return { requireScope, backchannel, backchannelPath: settings.backchannelPath };
}
