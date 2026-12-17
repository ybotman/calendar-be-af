// STATUS UPDATE 2026-12-17:
// Script A ran on TEST (Milonga NUEVA!) then REVERTED (Quinn sibling check: 11 monthly singletons exist).
// Script B ran on TEST: Milonga NUEVA! isRepeating=false + recurrenceRule=null (sibling rule).
// Script C ran on TEST: 8 empty rules nulled. ✅ DONE.
// PROD Script A: MILONGA TRASNOCHANDO only (no siblings); BLUE MILONGA → clear rule instead (7 siblings).
// See prod-venue-tz-apply-plan-2026-12-17.md for PROD steps.

// src/maintenance/isrepeating-cleanup-hold.js
// ============================================================
// isRepeating inconsistency cleanup scripts — HOLD, DO NOT RUN
//
// Status: AWAITING Toby decision on Milonga NUEVA! + Quinn sign-off.
//
// Context (TEST, appId=1, 2026-12-17):
//   9 events have recurrenceRule present but isRepeating=false.
//   8 of them have recurrenceRule="" (empty string, effectively inert).
//   1 has a real rule: Milonga NUEVA! id=6b0c488f35cec0a5b44b4177
//     rule: "FREQ=WEEKLY;BYDAY=SA;UNTIL=20280107T235959"
//     → If flipped: generates weekly Saturday events through Jan 7, 2028 (~55 occurrences)
//     → If cleared: becomes a singleton event (no future recurrence)
//
// Toby decision needed: honor the rule (flip isRepeating=true) or clear the rule?
//
// Once Toby decides:
//   - If FLIP Milonga NUEVA!: run Script A
//   - If CLEAR Milonga NUEVA!: run Script B
//   - Run Script C for the 8 empty-string cleanups (always, once approved)
//
// All IDs:
//   Real rule (1): 6b0c488f35cec0a5b44b4177  (Milonga NUEVA!)
//   Empty rule (8): 6af489c4a3ee48e1763832bd, 6ae16418c6f27a1c9f9df7c1,
//                   6a70f942c51eca2a3f066d43, 6a70f6efc51eca2a3f066d2f,
//                   6b0c496935cec0a5b44b4179, 6b2190e7820b84df54371d4f,
//                   6b0c4bf25eab3e31bcc16a77, 6b21f95ba674055ad736b45b
// ============================================================

// ── Script A: Flip Milonga NUEVA! to recurring (if Toby decides to honor the rule) ──
// Run against TEST first, then PROD after Quinn CRK.
/*
db.events.updateOne(
  { _id: ObjectId("6b0c488f35cec0a5b44b4177") },
  { $set: { isRepeating: true, updatedAt: new Date() } }
)
*/

// ── Script B: Clear Milonga NUEVA! rule (if Toby decides to treat it as a singleton) ──
/*
db.events.updateOne(
  { _id: ObjectId("6b0c488f35cec0a5b44b4177") },
  { $set: { recurrenceRule: null, isRepeating: false, updatedAt: new Date() } }
)
*/

// ── Script C: Null out empty-string recurrenceRule for the 8 inert events ──
// Safe either way — empty string rule is effectively no rule.
// Run dry-run verification first:
/*
db.events.find({
  _id: { $in: [
    ObjectId("6af489c4a3ee48e1763832bd"),
    ObjectId("6ae16418c6f27a1c9f9df7c1"),
    ObjectId("6a70f942c51eca2a3f066d43"),
    ObjectId("6a70f6efc51eca2a3f066d2f"),
    ObjectId("6b0c496935cec0a5b44b4179"),
    ObjectId("6b2190e7820b84df54371d4f"),
    ObjectId("6b0c4bf25eab3e31bcc16a77"),
    ObjectId("6b21f95ba674055ad736b45b")
  ]},
  recurrenceRule: ""
}, { _id: 1, title: 1, recurrenceRule: 1, isRepeating: 1 }).toArray()

// Should return 8 docs. If count matches, run:
db.events.updateMany(
  {
    _id: { $in: [
      ObjectId("6af489c4a3ee48e1763832bd"),
      ObjectId("6ae16418c6f27a1c9f9df7c1"),
      ObjectId("6a70f942c51eca2a3f066d43"),
      ObjectId("6a70f6efc51eca2a3f066d2f"),
      ObjectId("6b0c496935cec0a5b44b4179"),
      ObjectId("6b2190e7820b84df54371d4f"),
      ObjectId("6b0c4bf25eab3e31bcc16a77"),
      ObjectId("6b21f95ba674055ad736b45b")
    ]},
    recurrenceRule: ""
  },
  { $set: { recurrenceRule: null, updatedAt: new Date() } }
)
*/
