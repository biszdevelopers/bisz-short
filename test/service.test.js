import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { serve } from "@hono/node-server";
import { createApps } from "../src/apps.js";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { fileURLToPath } from "node:url";
import { count } from "drizzle-orm";
import { createHmac, randomUUID } from "node:crypto";
import { generateKeyPair, SignJWT } from "jose";
import { createAuth, readAuthSettings } from "../src/auth.js";
import { createRevocationStore } from "../src/revocations.js";
import { createStore } from "../src/database.js";
import { shortVisits } from "../src/schema.js";

test("internal CRUD controls public redirects and visit history", async (t) => {
    const postgres = new PGlite();
    const db = drizzle(postgres);
    const settings = readAuthSettings({
        BASIS_AUTH_ISSUER: "https://test-auth.example",
        BASIS_AUTH_INTERNAL_URL: "http://localhost:3001",
        BASIS_AUTH_RESOURCE_SECRET: "test-resource-secret",
        BASIS_AUTH_BACKCHANNEL_PATH: "/auth/test-logout",
    });
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const now = Math.floor(Date.now() / 1000);
    function sign(typ, payload, audience = settings.audience) {
        return new SignJWT(payload).setProtectedHeader({ alg: "RS256", typ })
            .setIssuer(settings.issuer).setAudience(audience).setIssuedAt(payload.iat ?? now)
            .setExpirationTime(now + 300).sign(privateKey);
    }
    const allScopes = "shortlink.read shortlink.create shortlink.update shortlink.delete";
    const access = (jti, scope = allScopes, extra = {}, audience) => sign("at+jwt", {
        gty: "authorization_code", client_id: "portal", sub: "user-123",
        permissions: [], jti, scope, ...extra,
    }, audience);
    const jti = randomUUID();
    const token = await access(jti);
    let receiveProof;
    const proof = new Promise((resolve) => { receiveProof = resolve; });
    const auth = createAuth(settings, createRevocationStore(db), {
        keys: async () => publicKey,
        send: async (url, options) => {
            receiveProof({ url: String(url), ...options });
            return new Response(null, { status: 200 });
        },
    });
    const { publicApp, internalApp } = createApps(createStore(db, 90), { auth });
    const servers = [];
    t.after(async () => {
        await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
        await postgres.close();
    });
    await migrate(db, { migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)) });
    async function listen(app) {
        const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
        servers.push(server);
        await once(server, "listening");
        return `http://127.0.0.1:${server.address().port}`;
    }
    const [pub, api] = await Promise.all([listen(publicApp), listen(internalApp)]);
    const links = "/api/links";
    const call = (path, method = "GET", body, bearer = token) => fetch(api + path, {
        method,
        headers: {
            authorization: `Bearer ${bearer}`,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: JSON.stringify(body),
    });
    const redirect = (path) => fetch(pub + path, { redirect: "manual" });

    const denied = await fetch(api + links);
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get("www-authenticate"), 'Bearer error="invalid_token"');
    assert.deepEqual(await denied.json(), { error: "invalid_token", error_description: "Invalid access token" });
    const reader = await access(randomUUID(), "shortlink.read");
    assert.equal((await call(links, "GET", undefined, reader)).status, 200);
    for (const [path, method] of [[links, "POST"], [links + "/demo", "PATCH"], [links + "/demo", "DELETE"]]) {
        assert.equal((await call(path, method, undefined, reader)).status, 403);
    }
    const writer = await access(randomUUID(), "shortlink.create");
    assert.equal((await call(links, "GET", undefined, writer)).status, 403);
    const wrongAudience = await access(randomUUID(), allScopes, {}, "urn:other");
    assert.equal((await call(links, "GET", undefined, wrongAudience)).status, 401);
    const machineToken = await access(randomUUID(), allScopes, { gty: "client_credentials", sub: "portal" });
    assert.equal((await call(links, "GET", undefined, machineToken)).status, 200);
    const invalidMachineToken = await access(randomUUID(), allScopes, { gty: "client_credentials" });
    assert.equal((await call(links, "GET", undefined, invalidMachineToken)).status, 401);
    const machineReader = await access(randomUUID(), "shortlink.read", { gty: "client_credentials", sub: "reader-client", client_id: "reader-client" });
    assert.equal((await call(links, "GET", undefined, machineReader)).status, 200);
    assert.equal((await call(links, "POST", { url: "https://example.com" }, machineReader)).status, 403);
    const machineCode = "/api/links/machine-demo";
    assert.equal((await call(links, "POST", { code: "machine-demo", url: "https://example.com" }, machineToken)).status, 201);
    assert.equal((await call(machineCode, "PATCH", { enabled: false }, machineToken)).status, 200);
    assert.equal((await call(machineCode, "DELETE", undefined, machineToken)).status, 200);
    const missingGrantType = await access(randomUUID(), "shortlink.read", { gty: undefined });
    assert.equal((await call(links, "GET", undefined, missingGrantType)).status, 200);
    const refreshToken = await access(randomUUID(), "shortlink.read", { gty: "refresh_token" });
    assert.equal((await call(links, "GET", undefined, refreshToken)).status, 200);
    const clientSubject = await access(randomUUID(), allScopes, { sub: "portal" });
    assert.equal((await call(links, "GET", undefined, clientSubject)).status, 401);
    assert.equal((await fetch(pub + links)).status, 404);
    assert.equal((await fetch(api + "/demo")).status, 404);
    assert.equal((await call(links, "POST", { url: "javascript:alert(1)" })).status, 400);

    const create = await call(links, "POST", {
        code: "Demo",
        url: "https://example.com/page?x=1#anchor",
        owner_user_id: 42,
    });
    assert.equal(create.status, 201);
    assert.equal((await create.json()).code, "Demo");
    assert.equal((await call(links, "POST", { code: "demo", url: "https://example.com/" })).status, 409);
    assert.equal((await call(links + "?owner_user_id=42&offset=1").then((res) => res.json())).length, 0);
    assert.deepEqual(
        (await call(links + "?owner_user_id=42").then((res) => res.json())).map(({ code }) => code),
        ["Demo"],
    );

    assert.equal((await redirect("/s/demo")).status, 404);
    await db.insert(shortVisits).values({
        code: "Demo", initial_url: pub + "/demo", visited_at: new Date("2000-01-01T00:00:00Z"),
    });
    const hit = await redirect("/demo?q=%2F");
    assert.equal(hit.status, 302);
    assert.equal(hit.headers.get("location"), "https://example.com/page?x=1&q=%2F#anchor");
    const path = links + "/demo";
    assert.equal((await call(path).then((res) => res.json())).click_count, 1);
    const visits = await call(path + "/visits").then((res) => res.json());
    assert.deepEqual(visits.map(({ initial_url }) => initial_url), [pub + "/demo?q=%2F"]);

    assert.equal((await call(path, "PATCH", { enabled: false })).status, 200);
    assert.equal((await redirect("/demo")).status, 404);
    assert.equal((await call(path, "PATCH", { enabled: true, expires_at: "2000-01-01T00:00:00Z" })).status, 200);
    assert.equal((await redirect("/demo")).status, 410);
    assert.equal((await call(path, "PATCH", { expires_at: null, url: "https://example.org/" })).status, 200);
    assert.equal((await redirect("/demo")).headers.get("location"), "https://example.org/");

    assert.equal((await call(path, "DELETE")).status, 200);
    assert.equal((await call(path)).status, 404);
    assert.equal((await redirect("/demo")).status, 404);
    const [remaining] = await db.select({ count: count() }).from(shortVisits);
    assert.equal(remaining.count, 0);

    const callback = (fields) => fetch(api + settings.backchannelPath, {
        method: "POST", body: new URLSearchParams(fields),
    });
    const nonce = "n".repeat(43);
    const challenge = "C".repeat(43);
    assert.equal((await callback({ action: "test", nonce, challenge })).status, 202);
    const sent = await proof;
    assert.equal(sent.url, "http://localhost:3001/internal/backchannel/validate");
    assert.equal(sent.headers.Authorization, "Bearer test-resource-secret");
    assert.equal(sent.headers["X-Basis-Resource"], encodeURIComponent(settings.audience));
    assert.deepEqual(JSON.parse(sent.body), {
        nonce,
        challenge_hash: createHmac("sha256", settings.resourceSecret).update(challenge).digest("hex"),
    });

    async function revoke(validAfter, formJti = jti, tokenJti = jti) {
        const signed = await sign("at-revocation+jwt", {
            access_token_jti: tokenJti, valid_after: validAfter, access_token_expires_at: now + 300,
        });
        return callback({
            action: "revoke_access_token", jti: formJti,
            valid_after: String(validAfter), revocation_token: signed,
        });
    }
    assert.equal((await revoke(now, "wrong")).status, 400);
    assert.equal((await call(links)).status, 200);
    assert.equal((await revoke(now + 120)).status, 204);
    assert.equal((await call(links)).status, 200);
    assert.equal((await revoke(now)).status, 204);
    assert.equal((await revoke(now + 120)).status, 204);
    assert.equal((await call(links)).status, 401);
    assert.equal((await call(links, "GET", undefined, reader)).status, 200);

    const logout = await sign("logout+jwt", {
        sub: "user-123", jti: randomUUID(),
        events: { "http://schemas.openid.net/event/backchannel-logout": {} },
    });
    assert.equal((await callback({ logout_token: token })).status, 400);
    assert.equal((await callback({ logout_token: logout })).status, 204);
    assert.equal((await call(links, "GET", undefined, reader)).status, 401);
    // User logout does not end machine grants, but signed JTI revocation does.
    assert.equal((await call(links, "GET", undefined, machineToken)).status, 200);
    const machineJti = (await import("jose")).decodeJwt(machineToken).jti;
    assert.equal((await revoke(now, machineJti, machineJti)).status, 204);
    assert.equal((await call(links, "GET", undefined, machineToken)).status, 401);
    const fresh = await access(randomUUID(), allScopes, { iat: now + 1 });
    assert.equal((await call(links, "GET", undefined, fresh)).status, 200);
});
