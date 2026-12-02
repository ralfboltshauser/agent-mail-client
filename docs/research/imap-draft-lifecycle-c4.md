# IMAP draft lifecycle architecture review

Observed on AMC 0.1.6, Desktop and Engine commit `bcd9b84e6828`. The proposed behavior is for review.

## C4 level 1 · System context

```mermaid
flowchart LR
  Owner["Owner<br/>Person"]
  AMC["Agent Mail Client<br/>Software system"]
  Mail["Mail provider<br/>External system"]
  Other["Other mail client<br/>External system"]
  Owner -->|"Edits, reviews and sends"| AMC
  AMC -->|"IMAP reads and Drafts writes; SMTP submission"| Mail
  Other -->|"Reads and edits provider-side drafts"| Mail
```

The provider exposes each appended message to any client reading its Drafts folder. AMC can control what it publishes there. It cannot make two independent IMAP commands atomic or hide the intermediate state from other clients. [RFC 8508](https://www.rfc-editor.org/rfc/rfc8508.html)

## C4 level 2 · Containers

```mermaid
flowchart LR
  Owner["Owner"]
  Provider["Mail provider<br/>IMAP Drafts and SMTP"]
  subgraph AMC["AMC"]
    Desktop["Desktop app<br/>Compose and thread reader"]
    Replica[("Desktop SQLite replica<br/>Synced messages and cached draft records")]
    Engine["Engine on Host<br/>Draft, sync and delivery APIs"]
    DB[("Engine SQLite<br/>Authoritative draft revision, mail and Outbox")]
    Desktop -->|"Queries local views"| Replica
    Desktop -->|"HTTPS compose, edit and send"| Engine
    Engine -->|"Replication feed"| Desktop
    Desktop -->|"Applies replicated changes"| Replica
    Engine <-->|"Reads and commits revisions and mail"| DB
  end
  Owner -->|"Compose and read"| Desktop
  Engine <-->|"IMAP mirror and mailbox sync; SMTP send"| Provider
```

The Engine draft owns the working revision. A provider message is a separate object located by account endpoint, folder, UIDVALIDITY and UID. The Desktop replica receives both object types. The thread reader renders messages with the Draft label even when the editable-draft list is empty. [Engine wiring](../../apps/engine/src/main.ts) · [Replica reads](../../apps/desktop/src/main/replica.ts) · [Thread reader](../../apps/desktop/src/renderer/src/components/thread-view.tsx)

## C4 level 3 · Engine components

```mermaid
flowchart TD
  Desktop["Desktop app and other authorized clients"]
  Provider["Mail provider"]
  DB[("Engine SQLite")]
  subgraph Engine["Engine"]
    API["Draft entry points<br/>Compose HTTP, draft HTTP and MCP"]
    Drafts["Drafts service<br/>Owns revisions, mirroring and draft import"]
    Adapter["IMAP draft adapter<br/>APPEND and verified UID deletion"]
    Sync["IMAP mailbox sync<br/>Ingests provider messages and flags"]
    Outbox["Outbox and delivery<br/>Submits and finalizes reviewed sends"]
    API -->|"Starts, opens, edits or prepares send"| Drafts
    Drafts -->|"Enqueues reviewed send"| Outbox
    Outbox -->|"Finalizes draft after delivery"| Drafts
    Drafts -->|"Reads provider drafts; writes and removes mirrors"| Adapter
  end
  Desktop --> API
  Drafts <-->|"Drafts and cleanup records"| DB
  Outbox <-->|"Frozen send and result"| DB
  Adapter <-->|"IMAP draft operations"| Provider
  Sync <-->|"IMAP folder and message operations"| Provider
  Sync -->|"Messages and Draft flags"| DB
  Outbox -->|"SMTP submission"| Provider
```

[Compose API](../../apps/engine/src/http/compose.ts) · [Draft lifecycle](../../apps/engine/src/mail/drafts.ts) · [IMAP operations](../../apps/engine/src/providers/imap/provider.ts) · [Mailbox sync](../../apps/engine/src/providers/imap/sync.ts) · [Delivery](../../apps/engine/src/mail/delivery.ts)

## Dynamic view · One reply, two provider copies

```mermaid
sequenceDiagram
  participant D as Desktop
  participant E as Engine draft service
  participant I as IMAP Drafts
  participant S as Mailbox sync
  D->>E: Start reply
  E->>I: APPEND quoted-only revision → UID A
  D->>E: Save reply text to the same draft
  E->>I: APPEND edited revision → UID B
  E->>I: Attempt verified removal of A
  Note over E,I: Removal refused. Exact check unknown.
  S->>I: Read Drafts
  S-->>D: Replicate A and B as thread messages
  D->>E: Send reviewed revision
  E->>I: Attempt verified removal of B
  Note over E,I: Removal refused again.
  Note over D,E: One successful send. Two Draft cards are visible.
  Note over E: Finalization deletes draft and cascades cleanup records.
  E->>I: Poll for provider drafts
  Note over E: A and B become editable imports after the screenshot.
```

# Proposed decision

**Keep working IMAP drafts in the Engine.** Stop automatically publishing AMC-created drafts and intermediate revisions to IMAP Drafts. Desktop, CLI and MCP continue to use the same Engine revision. Import drafts made in another client as a separate operation with a verified link to their source. Preserve the existing review and delivery gates. For existing linked drafts, reuse the exact-source cleanup checks on the appropriate send or discard paths. [Draft identity and cleanup](../../apps/engine/src/mail/drafts.ts) · [Imported-draft safety rules](../runbook.md#imap-draft-replacements)

```mermaid
flowchart LR
  Clients["Desktop, CLI and MCP"] -->|"Create and edit through Engine APIs"| Drafts["Engine draft service"]
  Drafts <-->|"One authoritative working revision"| DB[("Engine SQLite")]
  Provider["IMAP Drafts"] -->|"Import remote source with UID and hash"| Drafts
  Drafts -->|"Reviewed revision"| Outbox["Outbox"]
  Outbox -->|"SMTP send"| SMTP["Mail provider"]
  Outbox -->|"Confirmed completion"| Cleanup["Engine provider-copy cleanup"]
  Cleanup -->|"Verify known source before UID-scoped removal"| Provider
```

**Product tradeoff.** New AMC working drafts would be available across AMC clients. They would no longer appear automatically in other IMAP clients. If cross-client editing is required, evaluate explicit publishing and server-side UID REPLACE separately. REPLACE requires a supported provider and its own concurrency and unknown-outcome tests. It does not turn AMC’s prior source read into a compare-and-swap. [RFC 8508](https://www.rfc-editor.org/rfc/rfc8508.html)

Preflighting deletion before APPEND can catch some failures, but it still leaves a window for failure or concurrent edits. Deleting first puts the previous provider version at risk if APPEND fails. Hiding cards or preserving import suppression alone would leave both physical copies on the provider.

## Checks before implementation

- Explain the two live cleanup refusals as far as the evidence allows. Return a typed outcome for endpoint, UIDVALIDITY, missing UID, flag, byte verification, STORE, post-STORE verification and expunge failures. Log only the outcome and correlation metadata. Reproduce the failing branch with a provider fake before altering deletion behavior.
- Prove that opening, saving, switching accounts, retrying or reopening an AMC working draft performs zero IMAP APPENDs. Exercise Desktop compose and the CLI and MCP draft entry points.
- Verify that delivery still sends the reviewed revision once and that Undo retains it. Check imported draft changes, account relink, UIDVALIDITY resets and unsupported MIME against the existing deletion safety rules.
- Handle legacy mirrors explicitly. Preserve provenance and cleanup outcomes independently of an editable draft's lifetime. Reconcile only verified copies and keep changed or ambiguous copies available for review. Existing leftovers require their own verified reconciliation.
