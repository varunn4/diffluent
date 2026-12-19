# Module Registry (27 Modules)

| Module | Name | Ownership / Responsibility | Dependencies | Status |
|---|---|---|---|---|
| M01 | Organisation & Role Foundations | Tenant, org, and role-based access foundations | None | INTEGRATED (Resolver + UI + Unit Tested) |
| M02 | Business Twin | Resource availability and business state twin | M01 | INTEGRATED (Resolver + Unit Tested) |
| M03 | Data Ingestion & Validation | CSV/manual intake, preview, row validation, publishing | M01, M02 | INTEGRATED (Resolver + UI + Unit Tested) |
| M04 | Policy Editor | Business policies and governance rules | M01 | TESTED (Unit & Hardened) |
| M05 | Decision Intake | Decision proposal intake | M01, M02 | INTEGRATED (Resolver + UI + Unit Tested) |
| M06 | Scenario Creation | Scenario modeling and parameterization | M05 | TESTED (Unit) |
| M07 | Financial Calculations | Dated financial projections (gated on BL01) | M02, M04, M06 | IMPLEMENTED & UNIT-TESTED (BL01 Pending Approval) |
| M08 | Operational Calculations | Dated operational capacity projections | M02, M04, M06 | IMPLEMENTED & UNIT-TESTED (BL01 Pending Approval) |
| M09 | Stress Testing | Stress-testing scenarios | M07, M08 | IMPLEMENTED & UNIT-TESTED (BL06 Pending Approval) |
| M10 | Statistical Forecasting | Forecasting engine (OLS vs naive baseline) | M07, M08 | IMPLEMENTED & UNIT-TESTED (BL06 Pending Approval) |
| M11 | Collision Detection | Individual vs combined feasibility & violations | M07, M08 | IMPLEMENTED & UNIT-TESTED (BL02 Pending Approval) |
| M12 | Automatic Repair | Bounded, explainable alternative generation | M11 | IMPLEMENTED & UNIT-TESTED (BL03 Pending Approval) |
| M13 | Controls | Policy and threshold controls | M04, M11 | TESTED (Unit) |
| M14 | Comparison | Side-by-side scenario/decision comparison | M07, M08, M11 | TESTED (Unit) |
| M15 | Approval | Maker-checker-approver workflow | M01, M04, M13 | TESTED (Unit) |
| M16 | Resource Reservation | Atomic resource reservation (`kvs.transact()` + Custom Entities) | M02, M15 | IMPLEMENTED & UNIT-TESTED (Live Phase 1B Proven) |
| M17 | Lifecycle Transitions | Decision lifecycle state machine | M15, M16 | TESTED (Unit) |
| M18 | Execution Integration | Controlled execution task plan & outbox | M16, M17 | TESTED (Unit) |
| M19 | Revalidation | Execution monitoring (Jira Done != financial proof) | M02, M17 | TESTED (Unit) |
| M20 | Continuous Revalidation | Dependency-based stale detection | M17, M19 | TESTED (Unit) |
| M21 | Decision Recovery | Remaining-scope recovery & reapproval | M15, M20 | TESTED (Unit) |
| M22 | Outcome Tracking | Independent verified outcome & variance tracking | M18 | TESTED (Unit) |
| M23 | Decision Passport | Append-only chronological audit history | M17, M22 | TESTED (Unit) |
| M24 | Controlled Learning | Verified outcome learning & independent promotion | M22, M23 | TESTED (Unit) |
| M25 | Rovo | Rovo agent actions using backend services | M05, M06, M11, M12 | INTEGRATED & LIVE PING VERIFIED (`one-atlas-zivd.atlassian.net`) |
| M26 | Atlassian Adapters | Jira & outbox integration adapters | M17, M18 | INTEGRATED & LIVE JIRA ISSUE VERIFIED (`KAN-4`) |
| M27 | Decision Ribbon & Command Centre | Ribbon Logic V1.0 Custom UI | M01–M26 | INTEGRATED (Custom UI + Resolver + Unit Tested) |
