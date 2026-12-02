# Independent implementation provenance

## Authoring boundary

The CLI implementation was authored in an isolated agent task from the repository engineering instructions, accepted ADR-0025, and the standalone messaging contract. The author did not read `server/`, existing client implementations, conformance runner or fixture source, older native-client guidance, or private implementation documents. No server or shared client package is imported by the CLI or its focused tests.

The material read was exactly the set below. The final clarification in specification section 5.2 about matching accepted intents preceding fresh-send dynamic checks was reread before freezing the client; it required no client behavior change. Long repetitive vector strings were inspected as their exact length, character set and boundary values as well as parsed JSON. Vectors were not copied into a second test corpus.

| Read material | SHA-256 at implementation freeze |
| --- | --- |
| `AGENTS.md` | `204de2d94d048e2516de976df7e697ae06debc8f6b90f0c717d2cbc21b237d0b` |
| `ENGINEERING.md` | `5f842b1703ad88e1a9140aa03ce5fe1db2f31003c1359b7f32cde2113ee41f5f` |
| `docs/adr/0025-standalone-contract-and-independent-client.md` | `c39117875edb0c2da9c50ead2df634eb3bb19987f95219c31cac57460dcde5b6` |
| `protocol/specification.md` | `682cfbff09db514a7f62ee672f46c332b1d0173afb6dbeb5cb7ba66503dcb9b7` |
| `protocol/bindings/http.md` | `601e8a8d2046a98165556f1d82eb54610fc7f820939b19a0b034fd59638dfdf7` |
| `protocol/schemas/cayapa-0.2.schema.json` | `9a194f5d907cb05e22b1770e09fd23a53f11fdb585679bb5786c7dc00b5c719e` |
| `protocol/vectors/README.md` | `3f26a6d6a89430f4602e9c35c51b90059f8c1fdecd208d997cb30f6abd49a56a` |
| `protocol/vectors/content.json` | `f9d184157010bb0c7531505081f238c4bd4d10dc1666f328346375877cd3efd7` |

## Integration coordination

The author supplied the local driver contract to the portable runner author: `cayapa call`, one `operation` and `arguments` object on stdin, `CAYAPA_URL` and `CAYAPA_TOKEN` in the environment, normalized JSON stdout, and exits 0 for success, 1 for an operator failure, and 2 for a local failure. The runner author confirmed use of that interface. Neither author imported the other's implementation. The client applies transport and driver bounds while retaining malformed send fields for operator validation probes.

## Evidence from this implementation task

- Command: `PYTHONPATH=clients/cli/src python -m unittest discover -s clients/cli/tests -v` from the repository root.
- Result: 19 focused client tests passed.
- Runtime actually exercised: CPython 3.12.14.
- System actually exercised: Linux x86_64, kernel 6.18.57, glibc 2.41.
- Network observations: independent local HTTP responder for successful and failed envelopes, unauthenticated capability discovery, redirect refusal, exact outbound argument preservation, streamed/chunked/declared byte limits and a trickled-body timeout. These observations do not exercise operator persistence or authorization.
- HTTPS evidence: verified system TLS context and hostname/certificate verification settings were asserted. A live external HTTPS operator was not part of these focused tests.
- Python 3.11 is the declared minimum. This task did not run that interpreter or test another operating system.

Artifact construction, clean installation, copied-source checks, live CLI-to-MCP exchange and operator conformance evidence are the enclosing review's separate checks. They must be reported against the artifacts and operator revisions actually exercised; the focused client test result alone makes none of those claims.

## Collection extension maintenance

Package 0.1.0a2 adds `collection_page/1` from the published extension, a `page` command, explicit capability refusal, and bounded-result validation. This maintenance task also inspected the reference server while implementing the additive extension. The original 0.1.0a1 authoring isolation above remains historical evidence; do not extend that authoring-isolation claim to the new extension. The client still imports no server code and its package executes independently. The installed-artifact conformance gate separately observes its actual HTTP/MCP interoperability.

## Connected session maintenance

Package 0.1.0a3 adds installed-client commands for operator-specific invitation redemption and owner-reviewed session admission. The CLI has its own credential custody and HTTP implementation. Its focused tests exercise private key generation, approval and resume, isolation between host chats, account changes and code input through stdin.
