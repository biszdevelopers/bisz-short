# bisz-short

Standalone short-link backend. The public listener on **6767** serves `GET /:code` (for example, `http://localhost:6767/demo`). The management API listens only on **127.0.0.1:6768** and accepts Basis Auth delegated user and machine-to-machine access tokens.

## Run

Requires Node.js 24 or later.

1. Run `npm ci`.
2. Create a PostgreSQL database and set its connection string as `DATABASE_URL` in `.env`. Copy `.env.example` as a starting point.
3. Run `npm run db:migrate` to apply the Drizzle migrations.
4. Run `npm start`.

The public listener binds to all interfaces by default. Set `PUBLIC_HOST` to change that. If you run behind a trusted reverse proxy that overwrites the forwarding headers and controls access to the origin, set `TRUST_PROXY=true` to use the forwarded visitor IP and scheme in visit records.

## Management API

See the [internal API specification](INTERNAL_API.md) for the full consumer and backchannel contract.

Register `urn:basis:api:shortlinks` as a resource in Basis Auth. Register each consumer (such as bisz-portal) as a confidential OIDC client with an exact redirect URI, authorization-code and refresh-token grants, and the needed `shortlink.*` scopes. Obtain a user-delegated access token through authorization code + PKCE with `resource=urn:basis:api:shortlinks`. The normal browser flow redirects the authorization session to the portal callback, where the portal redeems the code using the bisz.me manager client credentials. Request `offline_access` for rotating refresh tokens. For machine-to-machine consumers, request `grant_type=client_credentials` at `/oauth/token` with HTTP Basic client authentication, the same resource, and the required `shortlink.create`, `shortlink.read`, `shortlink.update`, or `shortlink.delete` scopes. Both grant types use the same per-operation scope checks.

Send `Authorization: Bearer <access_token>` with each request and `Content-Type: application/json` with JSON bodies. Missing, invalid, or revoked access tokens return 401. A valid token missing the route's scope returns 403.

| Method | Path | Scope | Behavior |
| --- | --- | --- | --- |
| GET | `/api/links` | `shortlink.read` | List newest first. Accepts `limit` (default 100, max 1000), `offset`, and optional `owner_user_id`. |
| POST | `/api/links` | `shortlink.create` | Create a link. Requires `url`; accepts `code`, `owner_user_id`, `enabled`, and `expires_at`. An omitted code is generated. |
| GET | `/api/links/:code` | `shortlink.read` | Read one link, including its lifetime click count. |
| PATCH | `/api/links/:code` | `shortlink.update` | Change the URL, owner, enabled state, or expiry. Use `null` to clear expiry or owner. |
| DELETE | `/api/links/:code` | `shortlink.delete` | Delete the link and its visit records. |
| GET | `/api/links/:code/visits` | `shortlink.read` | List recent visits with `limit` and `offset`. |

For example, send this JSON to `POST /api/links`:

```json
{"code":"demo","url":"https://example.com/page","expires_at":"2030-01-01T00:00:00Z"}
```

Codes are case insensitive and stay fixed after creation. URLs must use HTTP or HTTPS. A public request returns 302 and forwards its query string to the destination. Disabled or missing links return 404, and expired links return 410.

## Basis Auth settings

| Environment variable | Default or purpose |
| --- | --- |
| `BASIS_AUTH_ISSUER` | `https://auth.bisz.dev`. The API fetches signing keys from the issuer's `/oauth/jwks`. |
| `BASIS_AUTH_RESOURCE` | `urn:basis:api:shortlinks`. The expected token audience. |
| `BASIS_AUTH_BACKCHANNEL_PATH` | `/auth/backchannel-logout`. Paths must start with `/auth/`. |
| `BASIS_AUTH_INTERNAL_URL` | Basis Auth's private listener URL for callback verification. |
| `BASIS_AUTH_RESOURCE_SECRET` | Resource secret used with the private listener for callback verification. |

Set the internal URL and resource secret together before registering the callback. Route an HTTPS URL reachable by Basis Auth to `POST http://127.0.0.1:6768/auth/backchannel-logout`, then register that URL under the resource's **Backchannel** settings. The API acknowledges verification challenges and delivers the HMAC proof to Basis Auth's private listener. Signed logout events invalidate tokens issued for the subject at or before the event, and signed access-token revocations block the specified token ID when its revocation takes effect. Both survive process restarts.

## Database

The [Drizzle schema](src/schema.js) preserves the Basis Sites `short_links` columns, case-insensitive code uniqueness, and `short_visits` for click history. The API returns timestamps as UTC ISO 8601 strings. `owner_user_id` remains a nullable reference value; the service does not need the Basis Sites user database. Visit records older than `SHORT_VISIT_RETENTION_DAYS` (default 90) are pruned on redirects; lifetime counts are retained. Migrations create the tables in the configured PostgreSQL database. Existing records can be imported separately.

Run `npm test` to apply the migrations to an in-memory PostgreSQL instance (PGlite) and verify both listeners. After editing the Drizzle schema, run `npm run db:generate` to generate a migration.
