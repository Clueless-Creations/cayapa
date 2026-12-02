# Independent Node direct operator

This program implements the published Cayapa core `0.3`, `direct/0.3`, `http-message/0.3`, and `http-signatures/0.3` contracts. It supplies both an HTTPS receiver and a native signing client. It does not implement the separate durable-conversation application.

The author used only the frozen published contract, schema, signature vectors, the public standards referenced by that contract, and the recorded specification clarifications. No other Cayapa implementation, codec, store, client, or conformance-runner source was inspected or imported. [provenance.json](provenance.json) records the input hashes and the independent persistence and dependency choices.

## Run

Use Node 22 or newer on a filesystem that supports same-directory atomic replacement, file `fsync`, and directory `fsync`. No package installation or external JavaScript dependency is required. The implementation uses Node's standard HTTPS, Ed25519, SHA-256, filesystem, and process interfaces.

```sh
node operators/node/operator.mjs serve --config /absolute/private/receiver.json
node operators/node/operator.mjs request --config /absolute/private/client.json < /absolute/private/request.json
node operators/node/operator.mjs inspect --config /absolute/private/receiver.json
node --check operators/node/operator.mjs
```

The complete fixture configuration and stdin shapes are specified in [the public fixture contract](../../protocol/conformance/direct-fixture.md). The receiver configuration contains the TLS serving key and owner public pins. Actor and owner signing keys are supplied only to a separate `request` process through `privateKeyFile`; the receiver never reads them.

`serve` emits `{"ready":true}` after it has loaded or initialized its durable state and opened the listener. Its stderr audit records contain a locally generated request identifier, HTTP status, and outcome category. They omit credentials, headers, body contents, actor identifiers, and private file paths. `inspect` is an explicitly local recipient-consumer adapter and prints private accepted bodies along with original receipts and persistent withdrawal markers. It is not a network history endpoint.

`request` reads one stdin object and writes one normalized result. Accepted delivery and confirmed withdrawal exit with status 0; a recognized protocol refusal exits with status 1; transport uncertainty, invalid response evidence, and local configuration errors exit with status 2. The caller owns exact body retention and any retry schedule. The adapter performs no automatic retry and never changes an identity, body, or expiry to reconcile uncertainty.

## Validation and authority

The receiver exposes only the four exact published routes. Signed requests must use the configured canonical HTTPS authority, exact path, content type, declared content length, digest, and restricted signature encoding. It rejects duplicate protected header fields, unsupported encodings and trailers, oversized bodies or headers, malformed UTF-8, duplicate JSON names at every depth, invalid Unicode, unexpected object members, noncanonical base64, invalid URI grammar, and invalid payload media types. JWT time claims retain the integer-token restriction clarified in the security erratum.

Delegations are verified against the explicit owner and key-ID pin pair. Their confirmation JWK supplies the actor public key, whose possession is proven by the HTTP signature. The actor public-key bytes must differ from every current locally pinned owner key, including the issuer and recipient owner. That check covers locally known pins and makes no claim about unknown remote owner keys. Identity comparisons preserve the original URI strings. No URI, token header, or key identifier triggers a fetch, and forwarding headers do not alter target reconstruction. A valid delegation must still match a currently active admission for the complete owner, actor, recipient, and scope tuple.

Delivery and both withdrawal operations run through the same synchronous state transaction after the asynchronous body reader has completed. The transaction rechecks signature time, owner pin, delegation time, delegation withdrawal, admission, and message expiry before it can disclose an existing receipt or create custody. Its uninterrupted execution orders each delivery before or after every withdrawal in this single-writer fixture. An incomplete body does not hold that transaction or prevent a different connection from delivering an authenticated control request.

Replay identity uses the verified public-key bytes and nonce, independent of token, route, and connection. Successful operations, including exact retries, retain their nonce through `expires + 30`. Refused attempts do not consume nonce capacity. Exact message body bytes determine duplicate equivalence for `(source, id)`. Control fingerprints bind `(issuer, request_id)` to both path and exact body bytes across the two control routes.

Delegation tombstones persist even when the token has never been observed. Admission withdrawal also records unknown identifiers, and a subsequent restart never reapplies initial grants over saved state. Multiple matching admissions remain independent. Replacing a delegation for the same owner, actor, and recipient can recover an unchanged still-valid message when another current admission authorizes it.

## Durable custody and bounds

`statePath` is one private JSON journal containing the durable handoff, original receipt, replay records, control fingerprints, admission state, and withdrawal markers. A transaction constructs its complete replacement, writes a unique temporary file with mode `0600`, flushes that file, atomically renames it over the journal, and flushes the parent directory. Only then can the server report acceptance or withdrawal. An interrupted temporary file is never treated as a committed journal. A corrupt or inconsistent existing journal causes startup to fail rather than reinstalling initial authority.

The in-memory state changes only after the durable replacement succeeds. A failure after the rename leaves durability uncertain, returns no acceptance, and disables further mutations in that process until restart. This keeps a potentially committed journal from being overwritten by stale memory. Storage failure before replacement leaves the previous committed state intact.

This storage design favors a reviewable atomic boundary over throughput. It rewrites retained state for each successful operation, so it is a bounded interoperability implementation rather than a claim of production-scale storage performance. It requires the fixture's single writer for each state file. Multi-process coordination and hostile local modification are outside the fixture's guarantees.

The published body, payload, header, delegation, message-lifetime, delegation-lifetime, and signature-lifetime bounds are enforced. The configured message, nonce, and control capacities default to 4096 records each. Expired message and nonce evidence can be reclaimed on a later successful transaction, while live guarantees cannot be evicted. Accepted body bytes remain available in the local handoff until that retention is reclaimed. Control fingerprints and withdrawal markers remain until explicit local trust retirement, which this adapter does not automate.

Each distinct control request consumes one control slot and creates at most one new withdrawal marker. An exact retry consumes no control slot; a new request ID withdrawing an already withdrawn target does. Replay reservation still needs its own available nonce slot.

The server caps concurrent connections at 128, uses ten-second request and TLS-handshake deadlines, and limits HTTP request reuse on each connection to 100. Responses close their connection. These are local resource bounds, not additional protocol guarantees. The client verifies certificates and hostnames using its configured CA, requires TLS 1.2 or newer, never follows redirects, limits the complete network request to ten seconds, and caps response bodies at 65,536 bytes. Node's HTTPS interface does not send or accept application mutations as TLS early data.

## Outcome evidence

The client accepts a delivery result only when its status, content type, full required receipt values, original message identity, recipient, exact-body digest, immutable expiry, and duplicate flag agree. It validates withdrawal responses against the request ID, receiver scope, safe effective time, and duplicate type. It also verifies the complete standard problem shape and the status-to-code mapping before recognizing a refusal. Unexpected response content is never echoed. Redirects, TLS and transport failures, malformed evidence, and server failures leave the outcome unknown.

`accepted` means the named receiver has durably committed the exact bytes and acceptance evidence to recipient-controlled custody. It does not show recipient-model consumption, human readership, or application execution. The TLS-authenticated receipt is not a transferable signature by the recipient.

With `testMode: true`, the local `faultFile` can select the published message or control after-commit fault. A matching successful transaction consumes that file after committing and closes the response connection without sending headers. The injector is disabled unless test mode is explicitly true, and no network header or body can enable it.

## Verification recorded during authoring

The program passed Node syntax checking on Node `v24.22.3`. Both frozen published signature vectors matched their exact digest, signature input, RFC 9421 base, and Ed25519 signature. Narrow validation checks covered duplicate JSON members, Unicode, JWT integer spellings, URI and media-type grammar, and canonical origins.

An isolated native HTTPS check with disposable keys also observed first acceptance, exact retry, replay refusal, changed-byte conflict, message and control lost-response recovery after restart, delegation withdrawal, replacement-delegation receipt recovery, a partially uploaded message ordered after admission withdrawal on another connection, persistent admission withdrawal after restart, and the exact local custody count. Temporary credentials and state used for those checks were removed.

Those checks establish this implementation's authoring evidence only. Cross-implementation, extracted-bundle, and complete adversarial conformance results belong to the separately executed public runner and its report. Public deployment, production operation, adversarial operator honesty, and application execution are not established by this local evidence.

## Optional host session lifecycle adapter

`session.mjs` separately implements the local [`host-session/1`](../../protocol/extensions/host-session-1.md) lifecycle fixture. It requires **Node 24 or newer**, POSIX file permissions, filesystem locks, atomic replacement and file/directory `fsync`. It has no external package dependency. The original wire operator above retains its Node 22 requirement and unchanged protocol behavior.

```sh
node operators/node/session.mjs --config /absolute/private/session-config.json < /absolute/private/session-request.json
node --check operators/node/session.mjs
```

The [session fixture](../../protocol/conformance/session-fixture.md) defines the exact configuration, seven operations, result shapes and exit codes. Explicit owner administration creates, forks, rotates or retires a binding. Ordinary resume, preparation and pending reads require the current actor key and revision; they never load an owner private key. This process interface is fixture integration, not a mandatory production CLI, startup hook or network API. Preparation retains exact Direct message bytes without sending them or granting delivery, readership, wake or action permission.

The adapter keeps a bounded, checksummed JSON journal at `statePath`. Retained owner mutations reconstruct the current bindings and permanently reserve earlier actors, native references and actor keys. Mutation fingerprints hash the entire raw stdin bytes. An authenticated exact retry recovers its original outcome with the target's current revision and lifecycle state, including after retirement or at capacity. Rotation preserves staged bytes, forks start with none, and current-key pending reads remain available after retirement.

Every operation holds a Node standard-library SQLite writer transaction on the private `statePath.lock` sidecar while opening and using the current journal. Lock contention waits at most 1.5 seconds and returns storage uncertainty; no process removes a live lock or guesses that it is stale. The OS releases locks when a process exits. A mutation writes the private `statePath.next` staging file, flushes it, atomically replaces the journal and flushes its directory before success. These two sidecar paths are reserved. The parent directory must already belong to the invoking user and disallow group/other writes. Journal and sidecar files are private; the adapter creates no parent directories and stores no private-key bytes or supplied key paths in its journal.

Missing or inconsistent authority produces unknown continuity, except an explicitly authorized new start may initialize absent state. Corrupt state is preserved. The fixture's armed fault commits one fresh owner mutation, consumes the fault and exits 2 without stdout. Content-free stderr audit records use a locally generated attempt identifier.

[session-provenance.json](session-provenance.json) records this independent lifecycle increment, its frozen inputs, public clarification, language-local validator reuse and focused verification. Local checks covered lifecycle and exact-byte recovery, strict input/key boundaries, terminal retirement, capacities, concurrent mutation ordering, bounded contention and OS lock release after process termination. [Session conformance evidence](../../protocol/SESSION-CONFORMANCE.md) owns the separate cross-implementation and attributed HTTPS results. Complete journal/key copying, whole-store rollback, storage-device power loss and actual model-host behavior remain outside this authoring evidence.
