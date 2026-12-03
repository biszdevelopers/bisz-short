import { and, eq, lte, or, sql } from "drizzle-orm";
import { authRevocations } from "./schema.js";

const unixTime = () => Math.floor(Date.now() / 1000);
const { kind, key, valid_after, expires_at } = authRevocations;
const target = [kind, key];

export function createRevocationStore(db) {
    return {
        async isRevoked(claims) {
            const [entry] = await db.select({ key }).from(authRevocations).where(or(
                and(eq(kind, "token"), eq(key, claims.jti), lte(valid_after, unixTime())),
                and(eq(kind, "subject"), eq(key, claims.sub), lte(sql`${claims.iat}::bigint`, valid_after)),
            )).limit(1);
            return Boolean(entry);
        },
        revokeToken(jti, validAfter, expiresAt) {
            return db.transaction(async (tx) => {
                await tx.delete(authRevocations).where(lte(expires_at, unixTime()));
                if (expiresAt !== null && expiresAt <= unixTime()) return;

                await tx.insert(authRevocations).values({
                    kind: "token", key: jti, valid_after: validAfter, expires_at: expiresAt,
                }).onConflictDoUpdate({
                    target,
                    set: {
                        valid_after: sql`least(${valid_after}, excluded.valid_after)`,
                        expires_at: sql`case when ${expires_at} is null or excluded.expires_at is null
                            then null else greatest(${expires_at}, excluded.expires_at) end`,
                    },
                });
            });
        },
        logoutSubject(subject, issuedAt) {
            return db.insert(authRevocations).values({
                kind: "subject", key: subject, valid_after: issuedAt,
            }).onConflictDoUpdate({
                target,
                set: { valid_after: sql`greatest(${valid_after}, excluded.valid_after)` },
            });
        },
    };
}
