import * as aws from "@pulumi/aws";

/**
 * The Bifrost image the workbench account runs, and the ECR repository it is
 * mirrored into. Phase 0 item 3 of `docs/bifrost-gateway.md`.
 *
 * The image is upstream's OSS release, not one we build. The delegate worker
 * is built here and pushed with the commit sha as its tag
 * (`.github/workflows/deploy.yml`); Bifrost has no source in this repo, so the
 * equivalent pin is the upstream digest, and the mirror in
 * `.github/workflows/deploy-workbench.yml` copies it into the account's ECR.
 *
 * Why mirror at all, rather than pull from Docker Hub at task start: the
 * gateway is a component every harness depends on, so its image should not be
 * fetched from a public registry on every Fargate task start, and a public
 * tag can be repointed. The mirror is reproducible (pinned by digest) and is
 * what the derived gateway image is built `FROM` (`pg-password-image.ts`); the
 * task itself runs that derivative, not the mirror directly, because it needs
 * `aws-cli` to resolve its database password.
 *
 * These constants are the single source of truth for the pin. The workflow
 * duplicates the upstream reference because GitHub Actions cannot import a
 * TypeScript module, and `bifrost-image.test.ts` fails if the two drift.
 */

/** The ECR repository the mirror pushes into, in this account. */
export const BIFROST_REPOSITORY_NAME = "bifrost";

/** The upstream repository and release tag the digest below was resolved from. */
export const BIFROST_UPSTREAM_REPOSITORY = "maximhq/bifrost";
export const BIFROST_UPSTREAM_TAG = "v2.9.1";

/**
 * The OCI image index digest that `maximhq/bifrost:v2.9.1` resolved to on
 * 2026-12-15. This is the multi-arch index, so it pins both the arm64 and the
 * amd64 manifests; the mirror pulls `--platform linux/amd64` for Fargate. The
 * amd64 manifest digest at that time was
 * `sha256:1163dd91d606be1eaa2c39a5a84f0e3d49e2be50511101bbc0ce9a9e5fc34918`
 * (the arm64 manifest is `sha256:3bc42942b739bcbaab8402f2e49ab73851aa2241eef018de49fcf07b0a18c398`).
 *
 * Resolved from the Docker Hub registry API (there is no docker, crane or
 * skopeo here): a pull token from `auth.docker.io`, then a manifest GET on
 * `registry-1.docker.io/v2/maximhq/bifrost/manifests/v2.9.1` with both the OCI
 * index and manifest-list `Accept` headers, reading `Docker-Content-Digest` and
 * re-hashing the body to confirm it. Re-resolving a tag later is the only way to
 * prove the digest a re-push would produce, so a future bump repeats that rather
 * than guessing. The per-platform `v2.9.1-amd64` and `v2.9.1-arm64` tags were
 * cross-checked against the index entries and agree (each per-platform index
 * carries the same platform manifest digest plus an attestation manifest). As a
 * control on the method, the old `v2.7.0` tag re-resolved to the digest the file
 * already held.
 *
 * v2.3.1 rather than v2.3.0 is the floor for Bedrock prompt caching: at v2.3.0
 * the Bedrock converter dropped a top-level `cache_control` and instead nested
 * a `cachePoint` inside `toolResult.content`, which Bedrock accepts while
 * caching nothing (maximhq/bifrost#8541, fixed by #8595). The pin kept that fix
 * through v2.4.0, which also added one more of the same kind (a single-text-block
 * tool result now renders like the equivalent string, so a cached prefix holds
 * across turns), and v2.4.0 is the version the migration note below describes.
 * The injector (`core/providers/utils/promptcache.go`) and the converter's
 * cache-point functions (`applyBedrockAutomaticCachePoint`,
 * `isBedrockCacheableBlock`, `newBedrockCachePoint`,
 * `withoutTopLevelCacheControl`, `checkAutomaticCachePointTTL`) are unchanged
 * through v2.7.0 and still present at v2.9.1, so the two injection points in
 * `config.json` mean what they meant.
 *
 * v2.4.0 does carry store migrations, and this is the part a bump has to be
 * careful about. Read from `framework/configstore/migrations.go` and
 * `framework/logstore/migrations.go` at both tags: no new migration drops a
 * table or a column that v2.3.2 created, and none deletes or rewrites stored
 * rows. The one that is not purely additive is
 * `widen_oauth2_client_id_columns`, which widens
 * `oauth2_authorize_requests.client_id` and `oauth2_refresh_tokens.client_id`
 * from `varchar(255)` to `text` with a hash index — a widening cast that
 * preserves every value, not a rewrite. An older binary reading those columns
 * still works, and this deployment configures no OAuth2 server, so both tables
 * are empty here. So the pin can be rolled back on the previous digest alone.
 *
 * The mechanism that makes "rollback is the previous digest" true rather than
 * merely likely: `framework/migrator` does not refuse a database whose
 * migration ledger is *ahead* of the binary's list
 * (`ValidateUnknownMigrations` defaults to false in both versions, so the
 * unknown-ledger check is skipped), and the forward loop only runs migrations
 * that are not yet recorded. Two of the new migrations are declared
 * non-reversible by their own `Rollback` (`add_relays_tables`, and the log
 * store's `add_relay_logs_table`), which matters only if someone rolls the
 * *schema* back: those tables would be dropped with the relay endpoints and
 * recorded relay calls in them. Rolling back the image does not drop them, and
 * nothing in this deployment creates a relay. The RDS snapshot is still the
 * rollback of last resort for a schema move, per the plan's upgrade procedure.
 *
 * Upgrade cadence: deliberately, in a reviewed PR that bumps this digest and
 * the `BIFROST_UPSTREAM` reference in `.github/workflows/deploy-workbench.yml`
 * together (the test fails if they disagree). Not automatically, and not on
 * every upstream release: Bifrost ships weekly, and a gateway every harness
 * depends on should move on our schedule. The upgrade procedure in the plan
 * is an RDS snapshot, a new task definition and a watched `/health`; revisit
 * monthly, or sooner when a release carries a fix the fleet needs.
 *
 * ## Why v2.7.0, and what was compared
 *
 * v2.4.0 -> v2.7.0 is one jump of three tags (`v2.5.0`, `v2.6.0`, `v2.7.0`; there
 * is no v2.5.2 or v2.6.1, and v2.7.0 is the newest `transports/*` tag in the
 * repository on 2026-12-01: `git tag -l 'transports/v2.*' | sort -V | tail` ends
 * there). The jump is not for a bug: it is the release line that carries
 * **datasheet entry overrides**, the mechanism `bifrost/model-metadata-overrides.json`
 * and the reconciler's model-metadata half exist to use. Read from the source at
 * each tag: `framework/modelcatalog/datasheet/entryoverrides.go` does not exist
 * at v2.4.0 or v2.5.0, is first introduced at v2.6.0, and the management routes
 * this deployment calls are in `transports/bifrost-http/handlers/providers.go` at
 * v2.7.0 (`GET /api/models/datasheet`, `GET /api/models/datasheet/entry`,
 * `PUT /api/models/datasheet/overrides`, `DELETE /api/models/datasheet/overrides/{id}`).
 * v2.7.0 rather than v2.6.0 because it is the newest stable tag and its override
 * surface is a superset: `ParseEntryOverride`'s validation, the pricing-claim
 * conflict check and `GET /api/models/datasheet/entry` are all in v2.7.0, and
 * the earlier tag is missing the last of them.
 *
 * **The config-store migrations between the two versions, reviewed migration by
 * migration.** 30 new config-store migrations and 11 new log-store migrations,
 * read from `framework/configstore/migrations.go` and
 * `framework/logstore/migrations.go` at both tags (the steps are listed in
 * `configstoreMigrationSteps` / `logstoreMigrationSteps`; none was removed and no
 * existing migration was renumbered). Every one is additive or a widening: not
 * one statement in the new set is `DROP TABLE`, `DROP COLUMN`, `DELETE`,
 * `TRUNCATE` or a row-rewriting `UPDATE`. The two that move anything are
 * `widen_batch_jobs_provider_status_and_endpoint` (`batch_jobs.provider_status`
 * and `.endpoint` to `TEXT`, a preserving cast in a table this deployment does
 * not use) and `add_datasheet_overrides_table`, which **creates**
 * `governance_datasheet_overrides`. That table is the feature: the overrides
 * live in it, the datasheet sync never writes it, and every load merges it over
 * the pristine upstream rows (`entryoverrides.go`, `LoadEntryOverridesFromStore`).
 * Its own `Rollback` refuses, because dropping it would delete the edits; that
 * only matters if someone rolls the *schema* back, which this procedure does not.
 *
 * The tables this deployment holds data in are otherwise unchanged in shape:
 * `governance_model_pricing` and `governance_model_parameters` keep their names
 * and keys, and the pricing columns the 2.5-2.7 line adds arrive by migrations of
 * their own (`add_cache_creation_above_12hr_pricing_columns` and predecessors)
 * rather than by a rewrite of stored rows.
 *
 * Two things a bump can break that the migrations do not cover, both checked
 * because they would fail at boot on the running task:
 *
 * - **The injected `config.json` is still valid at v2.7.0.** Both schemas have
 *   `additionalProperties: false` at the top level, so a key v2.7.0 dropped would
 *   be a boot failure with the gateway refusing its own file. Read from
 *   `transports/config.schema.json` at both tags: every top-level key and every
 *   `client.*` key this file uses still exists, and the additions
 *   (`datasheet_overrides`, `model_routers`, and six `client.*` fields the
 *   deployment does not set) are new rather than renames. `framework.pricing`'s
 *   property set is identical.
 * - **The two `prompt_cache` blocks in `config.json` still mean what they meant.**
 *   Every cache-point function the v2.4.0 note names is still present at v2.7.0
 *   in `core/providers/utils/promptcache.go` (`InjectChatCacheBreakpoints`,
 *   `ChatCachePointsSupported`, `StripChatCachePoints`, `ResponsesBreakpointsAsCacheControl`'s
 *   predecessors included); the release line adds explicit-breakpoint helpers
 *   around them rather than replacing them.
 *
 * **Rollback.** Dropping back to the v2.4.0 digest still works the way the v2.4.0
 * note describes: `ValidateUnknownMigrations` is still `false` by default at
 * v2.7.0 (`framework/migrator/migrator.go`), so an older binary does not refuse a
 * ledger that is ahead of it, and columns and tables it does not know are
 * ignored. Two consequences worth naming: an old binary ignores
 * `governance_datasheet_overrides`, so a rollback silently stops applying the
 * committed model metadata (the rows stay in the table; the feature does not
 * run), and the tables a new migration created are left in place, which is
 * harmless for the relay, skill, RSS and MCP tables this deployment never writes.
 *
 * ## Why v2.9.1, and what was compared
 *
 * v2.7.0 -> v2.9.1 is one jump of three tags (`v2.8.0`, `v2.9.0`, `v2.9.1`; there
 * is no other `transports/v2.*` tag between them, and v2.9.1 is the newest on
 * 2026-12-15: `git tag -l 'transports/v2.*' | sort -V | tail` ends there).
 * v2.9.0 is a security release: Go 1.27.4 (CVE-2026-97054 and the cgo/toolchain
 * fixes), `golang.org/x/net` 0.62.0, `klauspost/compress` 1.20.3 and `brotli`
 * 1.2.8, plus the breaking passthrough default for virtual keys and the
 * session-cookie/WebSocket origin checks. v2.8.0 adds Warp virtual keys, MCP
 * OAuth client identity and governance list sorting; v2.9.1 adds MCP client
 * descriptions, tightens the logging write queue and fixes several Bedrock and
 * Anthropic stream issues. The deployment config is unchanged: it sets no
 * `passthrough` policy and no `batch_s3_config`, uses no management route from a
 * virtual key, sets no `server.base_path` (the `/gateway` prefix v2.9.0 reserves
 * would only refuse one), and its `client.allowed_origins` lists the gateway's
 * exact public origin, which satisfies the origin check without a wildcard.
 *
 * **The config-store and log-store migrations between the two versions, reviewed
 * migration by migration.** 10 new config-store migrations and 3 new log-store
 * migrations, read from `framework/configstore/migrations.go` and
 * `framework/logstore/migrations.go` at both tags (the lists are
 * `configstoreMigrationSteps` / `logstoreMigrationSteps`; none was removed and
 * no existing migration was renumbered). Every statement in the new set is
 * additive or a widening; none is `DROP TABLE`, `DROP COLUMN`, `DELETE` or
 * `TRUNCATE`, and none rewrites a row in a table this deployment holds data in.
 *
 * The config-store additions, in list order:
 * - `add_warp_virtual_key_id_column` — nullable `warp_config.virtual_key_id`;
 *   reversible, no row touched (Warp is unused here).
 * - `add_client_config_mcp_oauth_client_identity_columns` — three nullable
 *   `config_client` columns; reversible.
 * - `add_object_storage_tags_json_column` — nullable
 *   `config_client.object_storage_tags_json`; reversible.
 * - `add_relay_routes_table` — **creates** `config_relay_routes` and copies any
 *   `routes` already embedded in a `config_relays` row into the new table; it
 *   leaves `config_json` in place. No relay exists in this deployment, so both
 *   tables are empty here. Its own `Rollback` would rewrite `config_relays` and
 *   drop the table, so it is destructive only if someone rolls the *schema* back.
 * - `add_relay_grant_routes_column` — adds `routes` to
 *   `governance_virtual_key_relay_grants` and backfills existing grants to
 *   `["*"]` with one `UPDATE`. That table is empty here because no relay is
 *   configured, so it rewrites no row this deployment owns.
 * - `widen_batch_jobs_id_and_batch_id` — widens `batch_jobs.id` and `.batch_id`
 *   from varchar to `TEXT` (metadata-only on Postgres, preserving every value).
 *   `Rollback` refuses (narrowing would truncate stored ids). The batch table is
 *   not used here.
 * - `add_avatar_pricing_columns` — adds two nullable realtime-avatar rate
 *   columns to `governance_model_pricing`, a table this deployment uses;
 *   additive, existing rows keep NULL. `Rollback` refuses because dropping them
 *   would lose operator-set rates; that matters only to a schema rollback.
 * - `add_raw_request_response_mode_column` — nullable
 *   `config_providers.raw_request_response_mode`; reversible.
 * - `add_safeguards_classifier_columns` — nullable `safeguards_classifier` on
 *   `config_client` and `config_providers`; reversible.
 * - `add_mcp_client_description_column` — nullable `description` on
 *   `config_mcp_clients`; reversible.
 *
 * The log-store additions:
 * - `logs_add_object_store_id_column` — adds nullable `object_store_id` to
 *   `logs`, `mcp_tool_logs`, `agent_logs` and `relay_logs`; additive, and its
 *   `Rollback` refuses while any row records a value.
 * - `relay_logs_widen_job_id` — widens `relay_logs.job_id` to `TEXT`
 *   (metadata-only on Postgres); non-rollbackable, and the relay log table is
 *   unused here.
 * - `logs_add_safeguards_column` — nullable `logs.safeguards`; additive, and
 *   its `Rollback` refuses while a recorded verdict exists.
 *
 * The v2.9.0 release notes also name `add_agent_push_config_secret_storage_column`
 * and `normalize_virtual_key_is_active`; neither exists as a migration step in
 * the v2.9.1 source tree (only in the changelog text), so this binary applies
 * neither. That release note lists several earlier changes too; the diff of the
 * migration lists is the source of the 10 + 3 above.
 *
 * The tables this deployment holds data in otherwise keep their names, keys and
 * row contents: `governance_model_pricing` gains two nullable columns,
 * `config_providers` and `config_client` gain nullable settings, `config_keys`
 * and the virtual-key tables are untouched by the new set, and the two log
 * tables gain nullable columns without a rewrite.
 *
 * Three things a bump can break that the migrations do not cover, all re-checked
 * at v2.9.1:
 * - **The injected `config.json` is still valid at v2.9.1.** Both schemas use
 *   `additionalProperties: false` at the top level and none of the keys this
 *   file sets was removed: every top-level, `client.*`, `governance.*` and
 *   `framework.pricing` key still exists. The only additions since v2.7.0 are
 *   five `client.*` fields (`object_storage_tags`, `safeguards_classifier`,
 *   `mcp_oauth_client_name`, `mcp_oauth_client_uri`, `mcp_oauth_logo_uri`) and
 *   `safeguards_classifier`/`raw_request_response_mode` on provider entries, all
 *   unused here; `framework.pricing` and `governance.auth_config` are identical.
 *   `azure_key_config` and `bedrock_key_config` accept the same properties as
 *   before (the Azure endpoint/client/tenant/secret and the Bedrock region), and
 *   `$defs/prompt_cache` and `cache_control_injection_point` are byte-identical,
 *   so the bedrock `prompt_cache` block still means what it meant. Validating
 *   the file with ajv against both tags' schemas gives the identical result at
 *   v2.7.0 and v2.9.1: one pre-existing upstream gap
 *   (`$defs/provider_with_bedrock_config` does not `$ref` `prompt_cache`), which
 *   is not a v2.9.1 regression; the config-file loader parses the field into
 *   `ProviderConfig.PromptCache` for every provider and the schema validator is
 *   a test/editor aid, not a boot gate.
 * - **The `prompt_cache` block still means what it meant.** `PromptCache`,
 *   `PromptCacheConfig` and the two injection points are unchanged in
 *   `core/schemas/provider.go`; `core/providers/utils/promptcache.go` is
 *   byte-identical between the two tags; and every Bedrock cache-point function
 *   the earlier notes name is still present in `core/providers/bedrock/utils.go`
 *   and `core/providers/bedrock/{chat,responses,invoke}.go`.
 * - **The passthrough and Bedrock S3 changes do not reach this deployment's
 *   callers.** `config.json` sets no `passthrough` policy, and no virtual key in
 *   the repo reaches a management route, a non-inference route, or a
 *   method-override header; all harness traffic is inference (`/v1/*`,
 *   `/anthropic/*`, `/openai/*`, `/genai/*`). No `batch_s3_config` or Bedrock S3
 *   media/batch use exists in the repo, and a request without a virtual key is
 *   unchanged.
 *
 * **Rollback.** Dropping back to the v2.7.0 digest still works the way the
 * earlier notes describe: `ValidateUnknownMigrations` remains `false` by default
 * at v2.9.1 (`framework/migrator/migrator.go`), so a v2.7.0 binary does not
 * refuse a ledger ahead of its list and ignores columns and tables it does not
 * know. The added tables are `config_relay_routes` (plus pre-existing relay
 * tables) and the added columns on `config_client`, `config_providers`,
 * `config_mcp_clients`, `warp_config`, `governance_model_pricing`,
 * `governance_virtual_key_relay_grants`, `batch_jobs`, `logs`, `mcp_tool_logs`,
 * `agent_logs` and `relay_logs`; none is populated by this deployment's usage
 * except the two nullable pricing columns (NULL for existing rows) and nullable
 * log columns, which a v2.7.0 binary simply ignores. The relay route/grant
 * backfills touch no row here. The RDS snapshot remains the rollback of last
 * resort for a schema move, per the plan's upgrade procedure.
 */
export const BIFROST_UPSTREAM_DIGEST =
  "sha256:f258ac001ad64e708be5b477f1648683cc1edc6dbe693aa48195a0526caa7fac";

/**
 * The repository, with tag immutability on.
 *
 * Immutable tags are the point of mirroring: once `bifrost:v2.9.1` is here it
 * cannot be repointed at different content. The mirror workflow skips a push
 * when the tag already exists, because an immutable repository rejects a
 * re-push and the workflow runs on every workbench change rather than only on
 * a digest bump.
 *
 * No lifecycle policy yet. This is one image per release and the account is
 * the developer inner loop; a "keep the last N" policy is a one-line addition
 * when the count is actually a problem.
 */
export const createBifrostRepository = (args: { provider: aws.Provider }) =>
  new aws.ecr.Repository(
    "bifrostRepository",
    {
      name: BIFROST_REPOSITORY_NAME,
      imageTagMutability: "IMMUTABLE",
      forceDelete: false,
    },
    { provider: args.provider },
  );
