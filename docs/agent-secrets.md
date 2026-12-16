# Agent secrets

A deployed agent's tools read third-party credentials from the environment:
`GRAFANA_SERVICE_ACCOUNT_TOKEN`, `LOG_ARCHIVE_BUCKET`, `DATABRICKS_TOKEN`,
`GH_TOKEN`, `FIREWORKS_API_KEY`, and `CLICKUP_API_TOKEN` (named in the inspector's
ClickUp error, not yet read by a client). Locally they come from a gitignored
`.env`. A Lambda gets no environment except what the deploy sets, so they live in
one AWS Secrets Manager secret in the infrastructure account, named
`AGENT_SECRETS`, and the run loads it into the environment before the agent starts
(`agents/secrets.ts`, called from `agents/lambda.ts`).

## What the secret holds

A JSON object mapping environment variable name to string value:

```json
{
  "GRAFANA_SERVICE_ACCOUNT_TOKEN": "...",
  "LOG_ARCHIVE_BUCKET": "...",
  "DATABRICKS_TOKEN": "...",
  "GH_TOKEN": "...",
  "FIREWORKS_API_KEY": "...",
  "CLICKUP_API_TOKEN": "..."
}
```

Every agent shares the one set. Per-agent secrets are a later change. The loader
only adds a variable the process does not already have, so a value set in the
function's own environment (or in a test) is never replaced.

A few variables are read when the module loads rather than when a tool runs:
`LOG_LEVEL` in `agents/log.ts`, `AWS_REGION` and `AWS_BEARER_TOKEN_BEDROCK` in
`agents/providers.ts`, `DATABRICKS_WAREHOUSE_ID` in `agents/tools/databricks.ts`.
A key the secret sets for one of those is written into the environment after the
module already read it, so it has no effect; `DATABRICKS_WAREHOUSE_ID` also
falls back to a default, so the tool works without it. The other credentials
above are read when the tool runs, which is why they belong here.

## The contract with the deploy

The Pulumi stack (`deploy-infrastructure/agents/index.ts` on the deploy PR)
creates the secret, grants the function `secretsmanager:GetSecretValue` on it,
and passes its ARN to the function as `AGENT_SECRETS_ARN`. The loader reads that
variable; when it is unset, the loader does nothing, which is every local and
CLI run and every test. The function's role is the only identity that can read
the secret.

## Filling it by hand

Pulumi creates the secret's name and never its value. Put the JSON in from a
shell, as plaintext (the console's key/value editor splits the object into rows):

```bash
aws secretsmanager put-secret-value \
  --secret-id AGENT_SECRETS \
  --secret-string file:///path/to/agent-secrets.json \
  --region us-west-2 \
  --profile <infrastructure-account-profile>
```

The `file://` prefix matters, or the CLI stores the literal path. Confirm without
printing the values:

```bash
aws secretsmanager get-secret-value \
  --secret-id AGENT_SECRETS \
  --query SecretString --output text \
  --region us-west-2 \
  --profile <infrastructure-account-profile> | jq -r 'keys[]'
```

Then delete the local copy. An agent needs the file at `.env` for local runs, so
keep that one out of git and out of every other copy.

## Rotation

`put-secret-value` again with the new value creates a new version and moves
`AWSCURRENT` to it. No redeploy is needed. A container reads the secret once when
it starts, so a warm function keeps the old values until the container is
recycled; the next cold start picks up the new ones. If a credential is being
revoked and the old value must stop being used at once, wait for the containers
to go idle, or force a new container by changing the function's configuration.

Record what rotated and when in the ticket, not in this repository.

## When the secret cannot be read

A missing, unreadable or malformed secret warns and the run continues. That is on
purpose: an agent whose tools need no third-party credential should not fail
because this one secret is absent, and an agent that does need one fails inside
the tool that needed it, with the same "not set" error a local run gets. The
warning names the secret and the error, and carries no value.

Only a successful read is remembered for the life of the container. A failed one
is tried again on the next invocation, so filling the secret in or recovering
from a throttled call does not need a new container, and the warning repeats until
the secret works rather than going quiet while every run still has no
credentials.
