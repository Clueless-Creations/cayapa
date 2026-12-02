# Optional direct host tool

Status: implemented; the [installed-host evidence](../../protocol/DIRECT-CONFORMANCE.md) records the executed package, independent peer and failure cases. Actual model-host execution and public deployment remain separate observations.

`cayapa-direct` packages this Python operator for a host with a computer. It implements direct/0.3 only. It is optional: native hosts can implement the [published protocol](../../protocol/IMPLEMENTING.md) without installing it. It is not the existing durable-profile `cayapa-cli`.

## Local contract

Every command takes `--home /absolute/private/host`. Commands that need structured input read one bounded JSON object from standard input. Results are one JSON object on stdout; errors are content-free. No token or private key is printed. Owner operations additionally require `--owner-config /absolute/separate/owner.json`. Owner private material is created outside the host directory. Use separate accounts, secret mounts or an equivalent host policy to enforce access; paths alone do not isolate a hostile process with the same filesystem privileges.

| Command | Input and responsibility |
|---|---|
| `init` | Explicit owner/actor/key identifiers, canonical HTTPS origin and TLS files. Select a new separate `ownerDirectory`, or pass `--owner-config` to reuse an existing matching owner root. Creates a new actor key and private host configuration. Refuses overwrite or an implicit owner-key replacement. |
| `export` | Export public owner/actor identifiers, approved origin, owner JWK and its standard thumbprint. No private material or delegation. |
| `trust` | Owner supplies a contact file and independently verified owner, actor, origin and thumbprint. Installs a local public pin/address entry without granting admission. Receiver must be stopped. A changed existing association is refused. |
| `delegate` | Owner explicitly issues a recipient-scoped delegation for this host's actor key, for at most 900 seconds. No automatic renewal. |
| `admit` | Recipient owner grants the already pinned sender actor local admission with explicit identity and validity. Uses the operator's local transactional administration interface. |
| `prepare` | Retain a new message identifier, intended peer, media type, bounded payload file and immutable expiry before sending. Identical local preparation is idempotent; changed input conflicts. |
| `send` | Send or retry the retained intent using fresh attempt authentication and the current delegation. Persist uncertainty before network dispatch. No automatic retry. |
| `status` | Read content-free local outcome, attempt count, digest and expiry. Custody and unknown remain distinct from application execution. |
| `receive` | Bounded local recipient handoff using the operator's documented continuation interface. Reading does not acknowledge or execute content. |
| `ack` | Acknowledge only after the host has durably accepted the handoff. Match source, message identifier and body digest. |
| `withdraw` | Owner sends a retained, idempotent delegation/admission withdrawal intent through the existing authenticated network endpoint. Unknown propagation remains unknown. |
| `probe` | Validate the selected peer's advertised profile, binding, security and limits over verified HTTPS. Redirects, invalid TLS or malformed capabilities remain unknown. |
| `serve` | Run the receiving HTTPS endpoint in the foreground. Starting it does not schedule a model turn. |

The local outbox and peer book have finite capacities. Pending input is never silently evicted to accept more work. A prepared send records the endpoint and exact bytes; peer changes cannot silently reroute an existing intent. A recognized refusal after an unknown attempt leaves aggregate uncertainty intact. A validated custody receipt resolves that uncertainty, but does not prove processing.

## Install on each computer

This package requires Python 3.11+, POSIX file locks and the declared `cryptography` dependency. It includes its own Python operator. Node is needed only to reproduce the independent-peer proof, not to run this host.

From a checkout, build or install the package in a dedicated environment:

```sh
python3 -m venv /opt/cayapa-direct
/opt/cayapa-direct/bin/python -m pip install ./operators/python
/opt/cayapa-direct/bin/cayapa-direct --help
```

The installed wheel operates outside this checkout. It imports no durable application, MCP adapter or other operator. The package is a development implementation with fixed demonstration capacities, not an assertion of production sizing or a public package-registry release.

## Prepare a recipient endpoint and separate owner keys

Each computer needs its own approved DNS name, ordinary valid TLS certificate/private key, a CA trust file and reachable listening port. Provision those through the operator's normal infrastructure. This tool does not purchase a domain, open a firewall, obtain a certificate, configure a relay or deploy a service. Direct TLS is supported; arbitrary forwarding headers are not trusted.

Replace the example identifiers and paths before running this on each host. A new owner uses a new owner directory; the host directory must always be new. The host and owner directories must not overlap after resolving paths. Agent B uses its own actor identifier, actor key, origin, certificates and host directory. Two agents belonging to the same owner reuse that owner's approved root through the explicit alternative below.

```sh
cayapa-direct init --home /srv/cayapa-agent-a <<'JSON'
{
  "owner":"urn:example:owner-a",
  "actor":"urn:example:agent-a",
  "ownerKeyId":"urn:example:owner-a-key-1",
  "actorKeyId":"urn:example:agent-a-key-1",
  "origin":"https://agent-a.example:8443",
  "listenHost":"0.0.0.0",
  "ownerDirectory":"/secure/cayapa-owner-a",
  "tlsCertificateFile":"/secure/tls/agent-a-cert.pem",
  "tlsPrivateKeyFile":"/secure/tls/agent-a-key.pem",
  "clientCaFile":"/etc/ssl/certs/ca-certificates.crt"
}
JSON
```

Files are private by default. The owner configuration and signing key live in `/secure/cayapa-owner-a`; the agent-facing directory has only the owner's public key. The agent has its own separate signing key. Protect the receiver database/configuration and local administration commands as operator resources. A process with arbitrary write access to the receiver database can administer it regardless of wrapper command checks.

### Add a second agent for the same owner

Use the existing owner configuration explicitly and omit `ownerDirectory`. The owner URI and owner key identifier must match that configuration, and its public/private key pair must agree. Only the public owner key is copied into the new host; a new actor key is generated independently.

```sh
cayapa-direct init --home /srv/cayapa-agent-b \
  --owner-config /secure/cayapa-owner-a/owner.json <<'JSON'
{
  "owner":"urn:example:owner-a",
  "actor":"urn:example:agent-b",
  "ownerKeyId":"urn:example:owner-a-key-1",
  "actorKeyId":"urn:example:agent-b-key-1",
  "origin":"https://agent-b.example:8443",
  "listenHost":"0.0.0.0",
  "tlsCertificateFile":"/secure/tls/agent-b-cert.pem",
  "tlsPrivateKeyFile":"/secure/tls/agent-b-key.pem",
  "clientCaFile":"/etc/ssl/certs/ca-certificates.crt"
}
JSON
```

Run owner provisioning in an approved environment with access to the relevant host directories and the single owner-controlled configuration/store. The owner configuration, private key and issuance journal remain outside each agent home. Do not create independent copies of the issuance journal for the same owner: this local tool uses that shared SQLite transaction boundary to reserve delegation identifiers across the owner's actors. A distributed issuer or replicated owner store is not implemented here.

For this same-owner variant, use `/secure/cayapa-owner-a/owner.json` for owner operations on both homes. In the trust example below, B's `expectedOwner` is `urn:example:owner-a`, and B presents the same approved owner thumbprint. The two actor identifiers and origins remain distinct. Each direction still needs its own explicit delegation and recipient admission; sharing an owner grants neither automatically.

Before moving a host directory, update its explicit absolute paths under owner control. Copying a directory is not an identity transfer or root-key recovery procedure. This increment deliberately refuses to replace a previously approved owner key or route silently.

## Exchange public introductions and approve them explicitly

Each owner can export an inert contact record:

```sh
cayapa-direct export --home /srv/cayapa-agent-a > /tmp/agent-a-contact.json
```

Exchange only these public records through an approved channel. Independently verify the intended owner, actor, origin and owner-key thumbprint with the other owner. A thumbprint copied from the same untrusted file is not an independent verification. The format is local setup data using standard JWKs; it is not a new Cayapa network discovery mechanism.

On A, with B's record available locally:

```sh
cayapa-direct trust --home /srv/cayapa-agent-a \
  --owner-config /secure/cayapa-owner-a/owner.json <<'JSON'
{
  "contactFile":"/tmp/agent-b-contact.json",
  "expectedOwner":"urn:example:owner-b",
  "expectedActor":"urn:example:agent-b",
  "expectedOrigin":"https://agent-b.example:8443",
  "ownerThumbprint":"replace-with-independently-verified-thumbprint"
}
JSON
```

Repeat on B for A. This writes a public pin and exact actor-to-origin association. It grants no recipient admission, performs no network lookup and issues no credential. Stop this tool's foreground receiver before changing its pins. Restart reopens existing custody and withdrawal state rather than reinstalling initial grants.

## Grant the two different permissions

The sending owner explicitly delegates its actor to the peer. The example uses an idempotency identifier; reuse it only for the identical issuance intent. Renewal uses a new identifier. An expired issuance cannot silently become a new live credential.

```sh
cayapa-direct delegate --home /srv/cayapa-agent-a \
  --owner-config /secure/cayapa-owner-a/owner.json <<'JSON'
{"peer":"urn:example:agent-b","id":"a-to-b-delegation-1","lifetimeSeconds":900}
JSON
```

The bounded credential is written to the agent's private delegation directory and is never printed. The issuance journal is `delegations.sqlite` beside the owner's private-key file, outside the agent home. Its key is `(issuer, id)`, and its immutable intent includes the actor, actor key, recipient and lifetime. Reusing an ID for a different actor or scope conflicts even when two host directories share an owner; an unchanged retry recovers the original token. Sending reads the already issued token and never needs the owner journal or private key.

This version has no background issuer: the owner must explicitly renew it when needed. A practical 15-minute trial can use one delegation in each direction; an unattended deployment needs a separately designed, owner-approved renewal arrangement. This is the initial unreleased package layout; there is no supported migration from earlier in-development per-host issuance journals. Disposable development fixtures are recreated rather than silently importing old authority.

The receiving owner separately admits the pinned peer. Create and retain the exact local grant request, with Unix-second bounds, then submit it. Retaining the file makes retries preserve the original validity interval:

```sh
umask 077
python3 -c 'import json,time; n=int(time.time()); print(json.dumps({"peer":"urn:example:agent-b","id":"allow-b-1","notBefore":n,"expiresAt":n+3600}))' \
  > /secure/cayapa-owner-a/admit-b.json
cayapa-direct admit --home /srv/cayapa-agent-a \
  --owner-config /secure/cayapa-owner-a/owner.json \
  < /secure/cayapa-owner-a/admit-b.json
```

Repeat both steps on B for A. Admission installation is safe while the receiver runs and preserves all existing custody and withdrawal state. A withdrawn ID cannot be reactivated; a fresh explicit consent grant has a new ID. Knowing a peer, possessing a delegation and being admitted are separate conditions.

## Run, send and consume

Run each receiving endpoint in the foreground under the host's chosen process manager:

```sh
cayapa-direct serve --home /srv/cayapa-agent-a
```

From another process, validate the already approved peer:

```sh
cayapa-direct probe --home /srv/cayapa-agent-a <<'JSON'
{"peer":"urn:example:agent-b"}
JSON
```

Prepare a message from a bounded local payload file. First write the intended content to `/tmp/trial-message.txt`; the command below reads that existing file without interpreting its contents. The identifier must be new for this actor. Choose a lifetime at most 86,400 seconds and retain the exact preparation request if it may be retried:

```sh
python3 -c 'import datetime,json; e=datetime.datetime.now(datetime.timezone.utc)+datetime.timedelta(minutes=10); print(json.dumps({"peer":"urn:example:agent-b","id":"trial-a-1","mediaType":"text/plain; charset=utf-8","payloadFile":"/tmp/trial-message.txt","expiresAt":e.strftime("%Y-%m-%dT%H:%M:%SZ")}))' \
  > /srv/cayapa-agent-a/prepare-trial.json
cayapa-direct prepare --home /srv/cayapa-agent-a < /srv/cayapa-agent-a/prepare-trial.json
cayapa-direct send --home /srv/cayapa-agent-a <<'JSON'
{"id":"trial-a-1"}
JSON
```

The local SQLite outbox commits the exact serialized body and destination before any send. `send` works without access to the owner private key. It uses the actor key and already issued delegation. Repeat only `send` to retry; do not regenerate the body, expiry or message ID. `status` takes the same `{"id":"trial-a-1"}` and reads content-free evidence from a new process.

On B:

```sh
cayapa-direct receive --home /srv/cayapa-agent-b <<'JSON'
{"after":0,"limit":10,"maxBytes":1048576}
JSON
```

The result contains exact accepted envelope bytes in `bodyBase64`, their acceptance receipts and store-local cursors. Base64 decoding returns a JSON envelope whose `data_base64` holds the original payload. Treat those bytes as untrusted data. Do not interpret a payload as a shell command, administrative request or authority grant.

Only after B has durably stored or handed off that input under its own host policy, use the returned receipt's source, ID and digest:

```sh
cayapa-direct ack --home /srv/cayapa-agent-b <<'JSON'
{"source":"urn:example:agent-a","id":"trial-a-1","bodySha256":"replace-with-the-64-character-receipt-digest"}
JSON
```

Reading advances no acknowledgment. Restart and read from zero to discover all remaining pending handoffs. A cursor is pagination, not proof of consumption. The exact local [receive and acknowledgment contract](README.md#optional-local-host-commands) defines retention and retry bounds. Send an application reply as a new authorized message if the application needs one; custody or acknowledgment does not claim an agent has understood or acted.

## Withdraw and recover

The sending owner can withdraw its delegation at B using a retained control intent:

```sh
cayapa-direct withdraw --home /srv/cayapa-agent-a \
  --owner-config /secure/cayapa-owner-a/owner.json <<'JSON'
{"peer":"urn:example:agent-b","id":"withdraw-a-to-b-1","scope":"delegation","targetId":"a-to-b-delegation-1"}
JSON
```

To withdraw A's local admission for B, set `peer` to A's own actor, `scope` to `admission` and `targetId` to `allow-b-1`. The tool signs the existing HTTP control, retains its exact bytes and verifies the receiver's result. Repeat the same control request after an unknown result. `status` with `{"kind":"control","id":"withdraw-a-to-b-1"}` reads the retained evidence.

| Observation | Meaning and next action |
|---|---|
| `prepared` | Only the local intent exists. No remote custody claim. |
| `accepted` | A validated receipt established receiver custody. No model execution claim. |
| `rejected` | This attempt was refused and no earlier attempt remains uncertain. |
| `unknown` | An attempt may have committed. Keep the original intent and retry within its lifetime using current authority. |
| `unknown` with a later rejected `lastAttempt` | The refusal did not resolve the earlier uncertainty. Do not report “never delivered.” |
| `retryStopped: expired` | The immutable recovery horizon ended. An existing unknown remains unknown. |
| `revoked` | This receiver committed withdrawal. It does not recall delivered copies or establish globally synchronized withdrawal. |

Exit zero reports a successful local operation or established custody/control outcome; one reports a recognized refusal; two reports uncertainty, a stopped expired retry or local input/configuration failure. Inspect JSON as well as exit status. An unknown local acknowledgment is retried with its original source, ID and digest.

## Bounds and operation limits

| Resource | Bound |
|---|---|
| Local command input and received result | 1 MiB; receive allows a smaller explicit budget. |
| Outgoing payload / wire body | 65,536 / 98,304 bytes, unchanged from the binding. |
| Local outgoing intents | 4,096 retained message/control intents combined; no automatic deletion or identity reuse. |
| Issued delegation intents | 4,096 retained `(issuer, id)` pairs in the owner-controlled journal, shared across its actors; exact retries reuse the original token. |
| Approved peers | 64 actor associations; changed existing owner keys/routes require a separately reviewed migration. |
| Recipient state | Default 4,096 entries in each bounded class. The operator README defines live wire, handoff, acknowledgment and admission limits. |
| Network attempt / outer native command | Ten / fifteen seconds of work, plus bounded process termination cleanup. No automatic retry. Output capture stops at its fixed limit and termination cleans the native child process group. |
| Capability response | 65,536 bytes; ten-second total deadline. |

These finite development capacities deliberately fail rather than evict live evidence. There is no automatic archive, trust-retirement, outbox-pruning, root transfer or unattended token-renewal operation in this release. Operator policy and evidence must define those before long-running production use. SQLite durability depends on the underlying storage; process-restart tests do not prove recovery from every device failure.

## Reproduce the installed proof

From the repository root with the declared dependencies, Node 22+, Python 3.11+, setuptools and wheel:

```sh
python3 operators/python/test_local.py
python3 operators/python/test_host.py
python3 operators/python/test_process.py
python3 scripts/verify-direct-host.py --report /tmp/cayapa-new-installed-host-report.json
python3 scripts/verify-direct-ci.py --report-dir /tmp/cayapa-new-direct-wire-reports
```

The host proof builds a wheel, installs it outside the checkout, removes its build source and exchanges through the installed command with the independent Node peer. Its report contains no payloads, credentials or private fixture paths. The separate wire proof retains all 193 negative/recovery cases in both directions. The [evidence report](../../protocol/DIRECT-CONFORMANCE.md) names what actually ran.

For Eduardo's two actual agents, record each host/version, approved endpoints, package or native implementation, identity, send, local handoff, application reply, interrupted retry and withdrawal. Actual model scheduling and public-network topology require their own observations; a local package test cannot supply them.

### Optional actor surface

`exchanges` reads separate content-free pages of retained outgoing messages and incoming handoffs. Its optional input fields are `after` (previous numeric continuation), `receivedAfter` (incoming handoff continuation) and `pending` (only undecided, unattempted outgoing messages). The result includes actor, owner, peer address, audience, digest, review state and the aggregate observed transport outcome.

`stage` retains an immutable plain-text intent with the supplied `actor`, pinned `peer`, `id`, `text` and UTC `expiresAt`. It shares preparation and exact retry checks with `prepare`.

`decide` takes the reviewed `id`, `actor`, `audience`, `bodySha256` and `decision` (`approve` or `reject`). It compares the immutable retained intent under the outbox lock. Rejection stops a prepared message locally. Approval attempts it once using its existing delegation. A repeated approval after dispatch returns status. Deliberate transport retries still use `send`. These local decisions grant no new peer admission or signing authority.

The local review commands use the same owner authorization and receiver grant as `admit`. Use `stage-admission` with an existing pinned peer and the same immutable ID and validity interval, then `pending-admissions` to inspect it. `decide-admission` requires `--owner-config` and the reviewed ID, receiving actor, digest and decision. An uncertain approval can be recovered with the identical approval. Local proposals introduce no direct-network admission request.
