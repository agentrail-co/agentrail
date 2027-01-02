# Agent identity

Agentrail uses this package for names shared across the API and the capture
contract. A verified OAuth client takes priority over a self-reported MCP
client name. For example, a verified Codex request still counts as Codex
when the caller labels itself `probe`.

Web Bot Auth verification for additional signers is opt-in. A verified
signature from the exact host `muse.ai` verifies Muse; requests carrying the
`Muse-PersonalAgent/<version>` user-agent token declare Muse. A subdomain or
an unsigned plain browser request provides no such proof: plain browser
traffic from Muse or Instinct looks like an ordinary browser, so Agentrail
leaves the product name unknown without identifying evidence.

The SDK contract lists the default key directories and the opt-in signers
separately. Recognizing a signer in this package does not enable directory
fetches in deployed SDKs.

A client that no list names is a crawler when its user agent gives a
contact page or a name ending in bot, crawler or spider. A name ending
in agent, assistant or `-User` (`ExampleAgent`, `Example-User`) says it
acts for someone, so its contact page alone does not make it a crawler.
One that also holds a crawler's word (`SiteAuditAgent`), or is only the
header's own name (`CustomUserAgent`), does not say so. The linker and
the MCP and CLI tabs read this one rule. Meta sends the bare
`meta-webindexer/1.1` for its search indexer and for its assistant, so
that exact string is named as a Meta fetch that may be either.

Raw crawler filtering applies only to anonymous HTTP and edge visits.
A tool call, signed-in person, registration, CLI, verified signature,
connected trace, or returned session keeps the event eligible for linking.
So does a returned link code, but not from a crawler on the list, which
follows marked links as it follows any other.
Legacy edge sessions with no rotation or provenance still count as minted
on that request.
