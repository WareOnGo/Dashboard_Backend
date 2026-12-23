# Warehouse QA 0.9 verification

The reference is the 23 December 2026 warehouse entry SOP. The caller document carries version 0.3 and the application policy is 0.9.

## Scope

PEB and Shed listings use the existing review workflow. A single offered Shed unit of 250,000 sq ft or more fails. Two units of 125,000 sq ft each pass that check. Brokers and other building types stay out of scope. The update leaves both entry forms and their validators unchanged.

- The QA engine accepts metric lengths. A dock opening or floor load needs an explicit unit. A reviewer must approve an employee's correction before the record changes.
- With Fire NOC checked, clearly installed equipment can appear alongside planned additions. A future-only plan requires review.
- The photo check counts distinct saved URLs. Legacy gallery photos can be adopted through an approved correction. A no-change response keeps the original storage.
- The model receives redacted descriptive text. Dedicated phone checks run locally. Gallery content and phone numbers stay out of the model request.
- Unmapped state prefixes leave the PIN comparison unevaluated. Dock counts above 50 retain the existing review outcome.

## Verification

All 59 structured rule records matched the supplied reference. Of the quoted examples, 612 were decidable locally and all matched. Another 95 required context and 60 masked or invisible examples were excluded from literal replay. Tests use synthetic contact and invisible-character cases.

A separate read-only validation of pending reviews returned 144 judgments from 57 live calls. Of 136 scored judgments, 131 agreed with earlier labeled values or preselected SOP interpretations. Eight ambiguous cases had no reference. None of the 18 reference BAD judgments passed as GOOD. The sample includes repeated values and has no admin adjudication.

The automated suites use fixtures for model responses and disposable PostgreSQL schemas for approval, handoff, stale evidence, audit, and correction checks. Browser tests cover explicit unit selection and Shed corrections on desktop and mobile. The [rollout guide](warehouse-qa-rollout.md) explains how to re-evaluate older results.

## Repeat the policy comparison

Supply the structured rulebook and the separate caller SOP as local Markdown files.

```sh
node scripts/checkWarehouseQaPolicy.js "$RULEBOOK"
node scripts/replayWarehouseQaExamples.js "$CALLER_SOP"
```
