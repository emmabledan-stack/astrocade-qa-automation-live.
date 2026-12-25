# Firestore Security Spec

## Data Invariants
1. Every document under `/users/{userId}/...` belongs strictly to `userId` (`ownerId == request.auth.uid && request.auth.uid == userId`).
2. Every read and write requires an authenticated user with a verified email (`request.auth.token.email_verified == true`).
3. No Astrocade OAuth access tokens, refresh tokens, client secrets, or database URIs are ever stored in Firestore client documents.
4. `publishingBlocked` on `AutomationStateDoc` is always `true` (publishing cannot be unlocked via Firestore writes).
5. All document IDs (`userId`, `docId`, `gameId`, `reportId`) match `^[a-zA-Z0-9_\\-]+$` and are bounded to 128 characters.
6. All `createdAt` and `updatedAt` timestamps must match `request.time`, and `createdAt` + `ownerId` are immutable after creation.
7. Strict key allowlists (`hasAll` + `hasOnly` on create, `affectedKeys().hasOnly(...)` on update) block shadow fields and privilege escalation.

## Dirty Dozen Payloads (Expected: PERMISSION_DENIED)
1. Unauthenticated read of `/users/uid1/qa_automation/state`.
2. Unverified email (`email_verified: false`) writing to `/users/uid1/needs_review/g1`.
3. Cross-user read: `uid2` reading `/users/uid1/needs_review/g1`.
4. Identity spoofing: `uid1` creating `/users/uid1/needs_review/g1` with `ownerId: "uid2"`.
5. Shadow field injection: `uid1` creating `AutomationStateDoc` with extra `isAdmin: true`.
6. Publishing unlock attempt: `uid1` creating `AutomationStateDoc` with `publishingBlocked: false`.
7. Invalid document ID poisoning: `uid1` creating `/users/uid1/needs_review/a$b` (or an ID longer than 128 characters).
8. Oversized string: `uid1` creating `NeedsReviewDoc` with a 5,000-character `reason`.
9. Client timestamp forgery: `uid1` creating `NeedsReviewDoc` with `createdAt != request.time`.
10. Immutable field tampering: `uid1` updating `ownerId` or `createdAt` on `NeedsReviewDoc`.
11. Invalid enum poisoning: `uid1` updating `NeedsReviewDoc.retestResult` to `"PUBLISHED"`.
12. Mismatched `gameId` path vs body: `uid1` writing `gameId: "g2"` to `/users/uid1/needs_review/g1`.

These are required negative emulator-test cases before deploying the rules. The current CI lint is not a substitute for running the emulator suite.
