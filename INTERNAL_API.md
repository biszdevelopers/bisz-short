# bisz-short internal API specification

The internal API listens on `http://127.0.0.1:6768` by default. The separate public listener serves `GET /:code` on port 6767. In the examples, set `SHORTLINK_API_URL` to the internal base URL available to your backend.

## Authentication and authorization

Register the calling backend as a confidential client in Basis Auth. Grant it the scopes it needs for the short-link resource. The defaults are:

| Setting | Default |
| --- | --- |
| Basis Auth issuer | `https://auth.bisz.dev` |
| Resource audience | `urn:basis:api:shortlinks` |
| Token endpoint | `POST https://auth.bisz.dev/oauth/token` |
| Signing keys | `https://auth.bisz.dev/oauth/jwks` |

Use the OIDC authorization-code flow with PKCE, state, and nonce on behalf of the signed-in user. Register an exact redirect URI and request `resource=urn:basis:api:shortlinks` with the needed `shortlink.*` scopes, identity scopes, and `offline_access` if refresh tokens are needed. Exchange the code at `/oauth/token` using the registered confidential client's authentication and PKCE verifier. Bind the returned ID-token subject to the signed-in user. Store access and rotating refresh tokens only on the backend.

Send `Authorization: Bearer <access_token>` on every link API request. The API verifies the JWT signature (`RS256`), type (`at+jwt`), issuer, audience, expiration, and the `iat`, `jti`, `scope`, and `permissions` claims. Delegated tokens identify the user in `sub`, which differs from `client_id`; their `gty` may be absent or identify `authorization_code` / `refresh_token`. Machine tokens use `gty=client_credentials` and `sub=client_id`. Both token types require the route's `shortlink.*` scope. Authorization uses the space-separated `scope` claim. Grants apply across this resource. `owner_user_id` is an optional reference and list filter, with no effect on authorization.

Machine consumers may request `grant_type=client_credentials` from `/oauth/token`, authenticating with HTTP Basic client credentials and providing `resource=urn:basis:api:shortlinks` and a space-separated `scope` list. These tokens undergo the same signature, audience, scope, and revocation checks as delegated tokens.

The normal browser authorization session uses the portal's `/api/auth/callback/shortlinks` redirect URI. The portal redeems the code with the bisz.me manager client (`0aa972d9-c6d4-4ebb-a7bf-41a5f43d2a0b`) and its server-only secret. The short service validates the resulting delegated access token; it does not receive the manager secret or redeem browser codes.

## Endpoints

| Method | Path | Required scope | Success |
| --- | --- | --- | --- |
| GET | `/api/links` | `shortlink.read` | 200, array of links |
| POST | `/api/links` | `shortlink.create` | 201, created link and `Location` header |
| GET | `/api/links/{code}` | `shortlink.read` | 200, link |
| PATCH | `/api/links/{code}` | `shortlink.update` | 200, updated link |
| DELETE | `/api/links/{code}` | `shortlink.delete` | 200, `{"ok":true}` |
| GET | `/api/links/{code}/visits` | `shortlink.read` | 200, array of visits |

Code lookups are case-insensitive. Responses and the `Location` header preserve the stored spelling. Links remain readable and editable through the API when disabled or expired. JSON request bodies require `Content-Type: application/json`. The request body limit is 16 KiB. Responses use `Cache-Control: no-store`.

### List links

`GET /api/links?limit=100&offset=0&owner_user_id=42`

| Parameter | Type | Default | Behavior |
| --- | --- | --- | --- |
| `limit` | Integer from 1 to 1000 | 100 | Maximum number of records to return |
| `offset` | Nonnegative integer | 0 | Number of matching records to skip |
| `owner_user_id` | Positive integer | Omitted | Include only links with this owner ID |

Results are ordered newest first by `created_at`, then by descending `id`. The response is a JSON array. An empty page is `[]`. There is no total count or cursor in the response.

```sh
curl --fail-with-body -H "Authorization: Bearer $ACCESS_TOKEN" \
  "$SHORTLINK_API_URL/api/links?limit=25&owner_user_id=42"
```

### Create and update a link

`POST /api/links` creates a new link. `PATCH /api/links/{code}` updates only the fields supplied.

| Field | JSON type | Create | Update |
| --- | --- | --- | --- |
| `code` | String | Optional. Generated when omitted. | Immutable |
| `url` | String | Required. Absolute HTTP or HTTPS URL, at most 2048 characters, with spaces and control characters escaped. | Optional |
| `owner_user_id` | Positive integer or `null` | Defaults to `null` | Optional. `null` clears the owner. |
| `enabled` | Boolean | Defaults to `true` | Optional |
| `expires_at` | ISO 8601 datetime string with timezone or `null` | Defaults to `null` | Optional. `null` clears the expiry. |

Supply at least one writable field for PATCH. Both endpoints reject unknown fields. Custom codes accept 1–64 ASCII letters, digits, underscores, and hyphens. Reserved codes are matched case-insensitively: `api`, `portal`, `login`, `logout`, `admin`, `sws`, `s`, `links`, `health`, `sites`, `docs`, `approvals`, `reports`, `users`, `audit`, `storage`, `deployments`, `static`, `assets`, `www`, `root`, `null`, `undefined`, `new`, `edit`, `create`, and `delete`. An omitted code is generated as seven characters. Creating the same code again, including with different casing, returns 409.

Example create body:

```json
{
  "code": "Release",
  "url": "https://example.com/releases",
  "owner_user_id": 42,
  "expires_at": "2030-01-01T08:00:00+08:00"
}
```

The response is `201 Created` with `Location: /api/links/Release` and a link object. The same object shape is used by list, get, and update:

```json
{
  "id": 123,
  "code": "Release",
  "url": "https://example.com/releases",
  "owner_user_id": 42,
  "enabled": 1,
  "click_count": 0,
  "expires_at": "2030-01-01T00:00:00.000Z",
  "created_at": "2026-11-18T02:00:00.000Z",
  "updated_at": "2026-11-18T02:00:00.000Z"
}
```

In responses, `enabled` is an integer (`1` enabled, `0` disabled), and all timestamps are UTC ISO 8601 strings. `owner_user_id` and `expires_at` can be `null`. `click_count` is the lifetime count and does not decrease when old visits are pruned.

### Read and delete a link

`GET /api/links/{code}` returns the link object. `DELETE /api/links/{code}` removes the link and its visit history, then returns `{"ok":true}`. Both return 404 for an unknown code. A second delete of the same code returns 404.

### List visits

`GET /api/links/{code}/visits?limit=100&offset=0` accepts the same `limit` and `offset` as the link list. Results are ordered newest first by `visited_at`, then by descending `id`. An existing link with no matching visits returns `[]`. An unknown link returns 404.

```json
[
  {
    "id": 456,
    "code": "Release",
    "ip": "192.0.2.10",
    "initial_url": "https://example.net/release?source=portal",
    "visited_at": "2026-11-18T03:00:00.000Z"
  }
]
```

`ip` is a string or `null`. `initial_url` is the requested short URL and may include query parameters. Visit data may contain IP addresses or sensitive query values. Grant `shortlink.read` only to backends authorized to read those records. Visit retention defaults to 90 days and is configurable through `SHORT_VISIT_RETENTION_DAYS`. Old rows are pruned when clicks are recorded.

## Error responses

| Status | When | Response |
| --- | --- | --- |
| 400 | Invalid JSON or write fields | `{"error":"Invalid request body","issues":[{"path":["url"],"message":"…"}]}` |
| 400 | Invalid pagination or owner filter, or a reserved code | `{"error":"…"}` |
| 401 | Missing, invalid, expired, or revoked access token | `{"error":"invalid_token","error_description":"Invalid access token"}` |
| 403 | Valid access token missing the required scope | `{"error":"insufficient_scope"}` |
| 404 | Unknown link or route | `{"error":"Short link not found"}` or `{"error":"Not found"}` |
| 409 | Code already in use | `{"error":"Short code already taken"}` |
| 413 | Request exceeds the body limit | `{"error":"Request body too large"}` |
| 415 | Missing or unsupported content type on a JSON write | `{"error":"Expected application/json"}` |
| 500 | Unexpected server error | `{"error":"Internal server error"}` |
| 503 | Automatic code allocation exhausted its attempts | `{"error":"Could not allocate a short code, try again"}` |

A 401 also sends `WWW-Authenticate: Bearer error="invalid_token"`. A 403 sends `WWW-Authenticate: Bearer error="insufficient_scope", scope="<required scope>"`. Validation issue text is descriptive and may change.

## Basis Auth backchannel

The default callback is `POST /auth/backchannel-logout` on the internal listener. Route a reachable HTTPS URL to it and register that URL under the resource's Backchannel settings in Basis Auth. This endpoint is called by Basis Auth. It expects `application/x-www-form-urlencoded`:

| Event | Form fields | Success and effect |
| --- | --- | --- |
| Callback verification | `action=test`, `nonce`, `challenge` | 202 with an empty body. The service sends an HMAC-SHA256 proof to Basis Auth's internal `/internal/backchannel/validate` endpoint. |
| Force logout | `logout_token` | 204 after saving a cutoff for the signed subject. Tokens for that subject issued at or before the signed `iat` are rejected. |
| Revoke access token | `action=revoke_access_token`, `jti`, `valid_after`, `revocation_token` | 204 after processing the signed revocation. The token ID is blocked at or after `valid_after` (Unix seconds). Repeated deliveries retain the earliest revocation time. |

The nonce and challenge are 43-character base64url strings. Verification sends the original nonce and a hex HMAC of the challenge using the resource secret. Logout and revocation JWTs require the configured issuer and audience, an RS256 signature, a valid expiry, and the applicable type (`logout+jwt` or `at-revocation+jwt`). The signed revocation token ID and effective time must match the form fields. Logout cutoffs and active revocations survive service restarts.

The callback returns 400 for invalid form fields or event tokens, 415 for an unsupported content type, 413 for oversized requests, and 503 with `{"error":"backchannel_not_configured"}` for a verification request without the verification settings. Persistence failures return 500 so delivery can be retried.

| Environment variable | Default or purpose |
| --- | --- |
| `BASIS_AUTH_ISSUER` | `https://auth.bisz.dev` |
| `BASIS_AUTH_RESOURCE` | `urn:basis:api:shortlinks` |
| `BASIS_AUTH_BACKCHANNEL_PATH` | `/auth/backchannel-logout`. Custom paths start with `/auth/`. |
| `BASIS_AUTH_INTERNAL_URL` | Private Basis Auth listener used to send the verification proof |
| `BASIS_AUTH_RESOURCE_SECRET` | Resource secret used to sign the proof and authenticate to the private listener |

Set the internal URL and resource secret together before registering the callback. Apply the Drizzle migrations with `npm run db:migrate` before starting the API.
