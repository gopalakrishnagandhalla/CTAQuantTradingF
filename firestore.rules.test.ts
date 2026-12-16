import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

/**
 * Phase 0 & Phase 5 Security Rules Structural & Dirty-Dozen Guard Verification
 * Verifies that production firestore.rules explicitly encodes all Eight Pillars:
 * default deny, email_verified gate, owner isolation, strict hasAll/hasOnly blueprints,
 * affectedKeys allowlists, server request.time enforcement, ID regex hardening,
 * and immutable research safety locks.
 */
test('Firestore security rules enforce Eight Pillars and Dirty-Dozen invariants', () => {
  const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
  const rules = fs.readFileSync(rulesPath, 'utf-8');

  // Rules v2 & Global safety net catch-all
  assert.match(rules, /rules_version\s*=\s*'2'/);
  assert.match(rules, /match\s+\/\{document=\*\*\}\s*\{\s*allow\s+read,\s*write:\s*if\s+false;\s*\}/);

  // Verified user & ID hardening primitives
  assert.match(rules, /function\s+isValidId\(id\)/);
  assert.match(rules, /email_verified\s*==\s*true/);
  assert.match(rules, /request\.auth\.uid\s*==\s*userId/);
  assert.match(rules, /request\.time/);

  // Every collection in firebase-blueprint.json must have an explicit match block
  const blueprint = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'firebase-blueprint.json'), 'utf-8')) as {
    firestore: Record<string, unknown>;
  };
  for (const collectionPath of Object.keys(blueprint.firestore)) {
    const escaped = collectionPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.ok(new RegExp(escaped).test(rules), `Missing match block for ${collectionPath}`);
  }

  // Anti-update-gap & safety lock invariants
  assert.match(rules, /data\.keys\(\)\.hasAll\(/);
  assert.match(rules, /data\.keys\(\)\.hasOnly\(/);
  assert.match(rules, /affectedKeys\(\)\.hasOnly\(/);
  assert.match(rules, /signal_approved\s*==\s*false/);
  assert.match(rules, /execution_enabled\s*==\s*false/);
  assert.match(rules, /incoming\(\)\.createdAt\s*==\s*existing\(\)\.createdAt/);
  assert.match(rules, /incoming\(\)\.ownerId\s*==\s*existing\(\)\.ownerId/);
});
