# Firestore Security Specification (Phase 0 — Payload-First TDD)

## 1. Data Invariants

1. **Zero Public or Anonymous Access**: Every collection under `/users/{userId}/...` requires an authenticated user with a verified email (`request.auth != null && request.auth.token.email_verified == true`) whose `request.auth.uid == userId`.
2. **PII Isolation**: User `email`, `displayName`, and `photoURL` exist exclusively at `/users/{userId}/private/profile` with zero `list` access and strict `isVerifiedOwner(userId)` gating.
3. **Research-Only Safety Lock Enforcement**:
   - `PaperTradeDoc` requires `execution_enabled == false` on create and update.
   - `PublishedSignalDoc` and `SignalNotificationDoc` require `signal_approved == false && execution_enabled == false` on create and update.
4. **Immutable Ownership & Creation Timestamps**:
   - All user-owned documents require `ownerId == request.auth.uid` on create and `incoming().ownerId == existing().ownerId` on update.
   - All `createdAt` and `updatedAt` timestamps must match `request.time` on create; `createdAt` is immutable on update and `updatedAt == request.time`.
5. **Path Variable Hardening & Strict Field Allowlisting**:
   - All document IDs (`userId`, `itemId`, `entryId`, `tradeId`, `signalId`, `notificationId`) must match `^[a-zA-Z0-9_-]+$` and length `1..128` on single-document operations (`get`, `create`, `update`, `delete`).
   - All writes validate `keys().hasAll(...) && keys().hasOnly(...)` on create and `diff(existing()).affectedKeys().hasOnly(...)` on update.

## 2. "Dirty Dozen" Adversarial Payloads (Must Return PERMISSION_DENIED)

1. **Unauthenticated Read**: `get(/users/userA/watchlist/WL-1)` with `auth = null`.
2. **Unverified Email Spoof**: `create(/users/userA/private/profile)` with `auth = { uid: 'userA', token: { email: 'a@test.com', email_verified: false } }`.
3. **Cross-User Watchlist Read/List**: `list(/users/userA/watchlist)` while authenticated as `userB`.
4. **Cross-User Profile Hijack**: `get(/users/userA/private/profile)` while authenticated as `userB`.
5. **Identity Spoofing on Create**: `create(/users/userA/watchlist/WL-1)` with `ownerId: 'userB'`.
6. **Shadow Ghost Field Injection**: `create(/users/userA/watchlist/WL-1)` including extra field `isAdmin: true`.
7. **Safety Lock Tampering (Signal)**: `create(/users/userA/signals/SIG-1)` with `signal_approved: true` or `execution_enabled: true`.
8. **Safety Lock Tampering (Paper Trade)**: `update(/users/userA/paperTrades/PT-1)` changing `execution_enabled: true`.
9. **Client Timestamp Forgery**: `create(/users/userA/watchlist/WL-1)` passing custom timestamp instead of server timestamp `request.time`.
10. **Immutable `createdAt` Overwrite**: `update(/users/userA/journal/JRN-1)` modifying `createdAt`.
11. **Path ID Poisoning**: `create(/users/userA/watchlist/invalid..slash!id)` violating `isValidId()`.
12. **Denial-of-Wallet Oversized String**: `update(/users/userA/journal/JRN-1)` with `notes` > 2000 characters.
