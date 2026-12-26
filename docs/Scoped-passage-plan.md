---
uid: 7dbcd71d-1e82-495b-a1a8-b1efe2290322
created_at: 2026-12-26T02:09:28.556210+00:00
sensitivity: public
type: plan
supersedes: []
---

# Inspect the source behind a Librarian result

**Proposed optional desktop feature.** A user opens a result for “Recovery runbook”, renames the note and asks why an older answer used that paragraph. The inspector should show the exact matching passage when it can verify the revision, and explain when the saved reference needs review.

## Local implementation

1. **Projection owner.** Reuse the [Kosmos Governed Context Projection](KOSMOS-GOVERNED-CONTEXT-PROJECTION.md) identity and access filters. Pair a vault-local identity with the note UID and exact revision digest. A path is a navigation hint. Refuse duplicate UIDs within a vault and never select another vault by matching its path.
2. **Librarian owner.** Attach a passage range and digest only when the reader can reconstruct the exact source bytes. Specify the indexed representation and keep its digest separate from the file digest. Test CRLF, front matter, emoji and accented text. Convert byte ranges to editor positions only after verification. Where only a normalized excerpt survives, offer ordinary navigation and label the excerpt unverified.
3. **Desktop owner.** Add an explicit Inspect source action. Reopen the permitted revision, compare its digest and highlight the verified range. On change, ask the reader to review the new version. Show authored links and inferred suggestions with separate labels. Keep inferred suggestions outside authored note fields.
4. **Optional provider owner.** A separately configured evidence service can resolve an external edition using an opaque site and project binding plus edition, body digest, exclusive UTF-8 range and passage digest. Verify the provider and current access on every open. Keep credentials out of notes and exports. Do not follow URLs supplied by retrieved notes. Keep local mode available without a service. Qualify GKOS v3 ranking independently of the inspector.

## Verification and rollback

Run two disposable vaults containing identical paths and UIDs. Rename a note within one vault, edit a byte, move it outside a shared folder, revoke assistant access and restart. A rename with verified identity should resolve. Changed bytes should require review. Excluded notes must disappear from assistant output, cached previews and relationship labels. Confirm the user's local view never broadens an assistant's scope.

Compare the installed desktop plugin with the feature disabled and enabled. Record navigation accuracy, stale highlights, denied disclosures and reopen time. Require zero stale highlights and zero denied disclosures. Exercise the [existing personal workflow](PERSONAL-NOTES.md) offline and keep the standalone viewer on its current release path. Disable the inspector and discard its derived index to roll back. No vault migration is required.

Reviewed repository baseline `632b150f2a7b93d374730d98d753a90599fbc73d`.
