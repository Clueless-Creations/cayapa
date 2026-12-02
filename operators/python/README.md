# Independent Python direct operator

This program implements Cayapa core `0.3`, `direct/0.3`, `http-message/0.3`, and `http-signatures/0.3` using Python's HTTPS and SQLite libraries and the pinned `cryptography` Ed25519 implementation. It provides the public conformance fixture's `serve`, `request`, and `inspect` adapters. It does not implement the durable-conversation application.

## Installation and invocation

Python 3.11 or newer is required. Install the separately declared operator dependency:

```sh
python3 -m pip install -r operators/python/requirements.txt
python3 operators/python/operator.py serve --config /absolute/private/config.json
python3 operators/python/operator.py request --config /absolute/private/config.json < /absolute/private/request.json
python3 operators/python/operator.py inspect --config /absolute/private/config.json
```

The complete configuration and request shapes are defined in the [public fixture contract](../../protocol/conformance/direct-fixture.md). The script removes its own directory from the executable import search path before importing standard libraries, because the fixture filename `operator.py` otherwise shadows Python's standard `operator` module. It imports no local Cayapa implementation or shared codec.

`serve` prints `{"ready":true}` only after the TLS listener and store are ready. Request results are normalized JSON on stdout, with exit status 0 for accepted or revoked, 1 for a recognized refusal, and 2 for an unknown outcome or local configuration failure. Diagnostics on stderr contain only generated request identifiers, operation categories, and status codes. Neither credentials nor bodies are logged.

The receiver configuration contains pinned owner public keys and its own TLS key. Actor and owner signing keys enter only the separate `request` process through the request's explicitly supplied private-key file. No identity, credential, key identifier, or payload causes a network lookup. A configured receiver endpoint and CA trust are required for the native sender.

## Optional local host commands

The Python implementation also supplies `receive`, `ack`, and `admit` as local process interfaces. They are implementation conveniences, not Cayapa network operations or required native-host interfaces. Each accepts one strict JSON object on standard input and the same `--config` argument. No HTTP route exposes these controls. Local filesystem permissions must separate owner administration from an agent's permitted receiving path; possession of a receiver configuration is not a portable network credential.

```sh
python3 operators/python/operator.py receive --config /absolute/private/config.json < /absolute/private/page.json
python3 operators/python/operator.py ack --config /absolute/private/config.json < /absolute/private/ack.json
python3 operators/python/operator.py admit --config /absolute/private/config.json < /absolute/private/admission.json
```

`receive` accepts `{"after":0,"limit":10,"maxBytes":1048576}`. All fields are optional with those defaults. `after` is a nonnegative store-local integer cursor, `limit` is 1 through 100, and `maxBytes` is 1,024 through 1,048,576. The byte budget includes the complete compact JSON result and its final newline. The result is:

```json
{"outcome":"received","messages":[{"cursor":1,"bodyBase64":"exact accepted body bytes in base64","receipt":{"complete":"original direct receipt"}}],"nextCursor":1,"hasMore":false}
```

Rows are pending recipient handoffs in increasing, never-reused local cursor order. A cursor only paginates this store and does not acknowledge anything. A later page can safely skip acknowledged rows. Reading again from zero finds every still-pending handoff, including after a host crash. When the first pending row cannot fit, the command refuses `too_large` without advancing. The receiving host must treat payloads as untrusted data and apply its own execution policy.

`ack` accepts exactly `{"source":"actor URI","id":"message-id","bodySha256":"64 lowercase hexadecimal characters"}`. It acknowledges the exact local handoff only after the caller has durably accepted it. Its result is:

```json
{"outcome":"acknowledged","source":"actor URI","id":"message-id","bodySha256":"64 lowercase hexadecimal characters","duplicate":false,"acknowledgedAt":1795147200,"retainUntil":1795233600}
```

Acknowledgment removes that pending handoff and retains an idempotency tombstone for 86,400 seconds after acknowledgment, or through message expiry if later. A retry within that published interval returns the original timestamps and `duplicate:true`. After reclamation a retry is `not_found`; it never acknowledges another body. A changed digest conflicts. Wire acceptance and deduplication evidence remain through the immutable message expiry, so a valid duplicate delivery after local acknowledgment returns its original receipt without recreating consumed payload. Local acknowledgment establishes host custody, not model comprehension or application execution.

`admit` accepts exactly the configured admission shape: `{"id":"new-grant-id","owner":"sender owner URI","actor":"sender actor URI","recipient":"this recipient actor URI","scope":"cayapa:deliver","notBefore":1795147200,"expiresAt":1795233600,"active":true}`. Its result is `{"outcome":"admitted","admissionId":"new-grant-id","duplicate":false,"active":true,"expiresAt":1795233600}`. `active` reports whether the immutable grant is currently within its interval. The explicit local owner action requires current public pins for both the local owner and sender owner. It does not fetch keys, inspect message content, infer admission from a public introduction, or generate private keys.

The admission ID is its idempotency key. An unchanged repeat returns `duplicate:true`; changing its tuple or validity is `conflict`. A withdrawn ID always refuses `not_admitted`, even after restart. New grants require future expiry; renewing permission uses a new admission ID. Live admission installation uses the same SQLite write transaction boundary as network acceptance and withdrawal. Initial configuration is still installed only when creating a new store.

Optional Python-local `limits.handoffs`, `limits.acknowledgments`, and `limits.admissions` cap pending bodies, live acknowledgment tombstones, and installed admission IDs separately. Defaults are `limits.messages`, `limits.controls`, and the greater of `limits.controls` or the number of configured initial admissions, respectively. The admission default preserves older configurations whose initial grants exceeded their control-intent limit; an explicit `limits.admissions` remains a hard cap. These are implementation configuration extensions; the common fixture requires only its original three limits. A full pending queue refuses new wire custody with `capacity`, and a full acknowledgment ledger refuses a new local acknowledgment without removing its handoff. Live guarantees and unconsumed payloads are never evicted to free capacity. Retired admission IDs remain reserved and count toward their configured bound.

Local command success exits zero. An input, intent, authority or capacity refusal prints `{"outcome":"rejected","code":"..."}` and exits one. `not_found` is a local-only code. Configuration or storage uncertainty prints `{"outcome":"unknown","code":"configuration_or_storage"}` and exits two. An uncertain local acknowledgment must be retried using the same source, ID and digest before the caller assumes it did not commit. Standard error remains content-free.

On first open by this version, one SQLite transaction copies every retained preexisting message into the new private handoff table and records a migration marker. Later opens never recopy acknowledged bodies. Existing withdrawals and initial grants remain intact. Pending bodies now survive message expiry until an explicit acknowledgment; the separate wire retry ledger may still expire. This stronger local retention policy does not change the advertised direct profile or guarantee a shared history API.

## Responsibility and persistence

`statePath` names one SQLite database file. SQLite's WAL journal and `synchronous=FULL` provide durable transactions. Initial admissions are inserted once, together with the store's recipient identity. Restarting reopens existing grants and never reapplies initial active state over a withdrawal. Changing the recipient identity of an existing store is refused.

Each successful delivery commits its exact HTTP body, digest, original receipt, nonce, and private pending handoff in one transaction. `inspect` opens a consistent local read transaction and returns pending handoffs and the persisted withdrawal projections. This legacy conformance adapter is a local recipient observation, not a network history API or evidence of application execution. Ordinary hosts use bounded `receive` instead.

The acceptance transaction rechecks signature and delegation time, the issuer pin, delegation withdrawal, the complete live admission tuple, and immutable message expiry. It then checks the signing-public-key/nonce pair and the actor/message identity. A fresh-nonce exact retry returns the original receipt with only `duplicate` changed. Any byte difference conflicts, including property order or whitespace. Current authority is required before retained evidence can be disclosed.

Owner and local admission withdrawal share the same transaction boundary as acceptance. Control idempotency uses `(issuer, request_id)` across both control routes and compares both the path and exact body. Unseen delegations and unknown admission identifiers receive persistent tombstones. A successful withdrawal affects this receiver only and never deletes an existing handoff.

Replay records remain through signature expiry plus 30 seconds. Wire message evidence may be reclaimed after immutable message expiry; pending recipient handoffs remain until local acknowledgment. Live message and replay evidence is never evicted to admit new work. Withdrawal tombstones and control fingerprints remain until explicit local trust retirement. There is no trust-retirement API in this adapter. Authenticated refusals roll back nonce reservation, which is permitted by the security profile.

## Input, transport, and resource boundaries

The implementation validates UTF-8, duplicate JSON names, unpaired surrogates, exact field sets, RFC 3986 URI syntax, the restricted timestamp form, canonical base64 and base64url, and RFC 9110 media-type grammar. JWT time claims require integer number tokens without a sign, fraction, or exponent. HTTP signatures use the profile's exact ordered components, parameter order, fixed signature bases, and pinned Ed25519 keys. No generic JSON canonicalization is introduced.

A delegated actor key must differ, by raw public-key bytes, from every current owner pin at this receiver. The check includes issuer and recipient owner keys and is repeated at the acceptance transaction. Different key identifiers cannot bypass this rule. Reuse involving an unknown remote owner's key cannot be detected from local pins.

The listener uses direct TLS with a minimum version of TLS 1.2. The native sender verifies both the configured CA chain and the endpoint hostname, does not follow redirects, and validates complete delivery or withdrawal outcomes before reporting success. A syntactically valid HTTP 2xx response alone is insufficient.

Resource bounds are explicit:

| Resource | Bound and rationale |
|---|---|
| Request body and payload | 98,304 and 65,536 bytes, respectively, from the binding. |
| Aggregate request headers and delegation header | 16,384 and 8,192 bytes, respectively, from the binding. Header duplicates count separately. |
| Native response body | 65,536 bytes, from the fixture contract. |
| Native network operation | Ten seconds for the entire operation, including connection establishment and response consumption. A daemon worker prevents DNS or a stalled peer from extending the adapter's result deadline. |
| Server connection | Ten seconds from TLS handshake through response, limiting incomplete-body resource retention. |
| Concurrent server work | 32 connection workers and an accept backlog of 32, a fixed finite demonstration bound. Excess connections are closed. Independent workers allow withdrawal while another connection has an incomplete message body. |
| Store contention | SQLite waits up to five seconds for a database lock, within the connection deadline. |
| Replay, message, and control entries | Positive configured limits, defaulting to 4,096 per class as specified by the fixture. A control slot counts one unique `(issuer, request_id)` across both routes. |
| Local request adapter input | 196,608 bytes, covering the bounded encoded body, credential, and adapter fields while preventing unbounded stdin allocation. |

HTTP content encodings, transfer encodings, trailers, `Expect`, duplicate protected headers, and ambiguous or noncanonical targets are refused. Unknown routes remain 404 and unsupported methods return 405 with the applicable `Allow` value. Forwarding headers never reconstruct the signed target.

The local failure injector is enabled only by `testMode: true`. A matching `faultFile` is consumed after the transaction commits and the connection is closed before response headers. The injector cannot be selected by a network request. The original custody or withdrawal remains available after restart.

## Independent authoring and observed checks

[provenance.json](provenance.json) records the frozen input hashes, published fixture and security errata, and dependencies. The author read the frozen core, direct profile, HTTP and security bindings, fixture, schema, and signature vectors, together with the repository's authoring instructions. The author also consulted the public RFC 3986 and RFC 9110 grammars. No Node operator, legacy application, native CLI, shared Cayapa implementation, or new runner source was an authoring input.

Local checks used Python 3.12.14 and `cryptography` 50.0.0. They verified both published signature bases byte for byte, verified both signatures, reproduced both signatures using the vectors' explicitly nonsecret synthetic material, and checked URI, media, JSON, and JWT integer-token boundaries. A separately generated disposable TLS fixture exercised the public Python commands and observed acceptance, authorized duplicate recovery, byte-change conflict, response loss after commit followed by restart recovery, owner withdrawal, control retry, denied receipt access after withdrawal, local admission withdrawal, and exact persisted handoff inspection.

Those checks are local implementation evidence. Cross-implementation coverage belongs to the separately authored public runner and its report. They do not establish public deployment, production sizing, end-to-end encryption, malicious-recipient accountability, or recipient-model execution.

The optional local commands are later implementation maintenance; the original provenance remains the authoring record for the independently developed wire implementation. Run their focused custody and authority regressions with:

```sh
python3 operators/python/test_local.py
```

The eleven cases cover expiry with pending custody, retry after acknowledgment, a lost acknowledgment result across new processes, stale acknowledgment and identity reuse, bounded continuation, independent capacity limits, one-time migration, atomic acceptance failure, persisted admission withdrawal, explicit pinned-authority installation, and compatibility with earlier initial-grant configurations. They complement the independent wire conformance suite and do not establish a real model host's scheduling behavior.

## Optional host session lifecycle

`session.py` supplies the separate local [`host-session/1`](../../protocol/extensions/host-session-1.md) fixture entrance. It accepts the [strict configuration and request contract](../../protocol/conformance/session-fixture.md) through one invocation per operation:

```sh
python3 operators/python/session.py --config /absolute/private/session-config.json < /absolute/private/session-request.json
```

New and fork allocate distinct actor UUIDs. Resume preserves identity; owner-authorized rotation preserves the actor and staged bytes while changing its current key. Retirement retains a terminal binding and permits current-key pending reads. Owner administration and ordinary actor operations use separate key-control checks. The process creates no delegation, admission, delivery, network request or execution permission.

The protected journal retains successful mutation fingerprints, all actor-key assignments and exact staged message bytes within the fixture's configured capacities. SHA-256 and byte length cover each complete raw mutation request, including whitespace. An authenticated exact owner retry recovers the original outcome with the target's current snapshot before fresh revision, capacity or key-reuse checks. Expired but structurally valid Direct bodies can be staged without implying delivery authority.

This POSIX implementation uses a permanent advisory lock, a bounded replacement file, atomic rename and file/directory synchronization. Journal files are written with mode `0600`; the host must protect configuration, parent directories and key custody. Lock contention is bounded to five seconds, the process has a twelve-second deadline, and journal/result encoding is bounded to two MiB. An intact journal is checked against the configured owner and capacities and replayed for consistency before use. Missing continuity and storage uncertainty remain distinct. The fixture's local fault injector commits a fresh owner mutation, removes the armed fault and exits 2 without stdout; exact retry recovers the committed result.

[session-provenance.json](session-provenance.json) records this independent lifecycle authoring and its local checks. The original [wire provenance](provenance.json) remains unchanged. Local process evidence does not establish cross-implementation exchange, physical power-loss recovery, complete-store rollback detection, clone prevention, production deployment or actual model-host consumption.
