# Module Registry (27 Modules)

| Module | Name | Ownership / Responsibility | Dependencies | Status |
|---|---|---|---|---|
| M01 | Organisation & Role Foundations | Tenant, org, and role-based access foundations | None | NOT STARTED |
| M02 | Business Twin | Resource availability and business state twin | M01 | NOT STARTED |
| M03 | Data Ingestion & Validation | CSV/manual intake, preview, row validation, publishing | M01, M02 | NOT STARTED |
| M04 | Policy Editor | Business policies and governance rules | M01 | NOT STARTED |
| M05 | Decision Intake | Decision proposal intake | M01, M02 | NOT STARTED |
| M06 | Scenario Creation | Scenario modeling and parameterization | M05 | NOT STARTED |
| M07 | Financial Calculations | Dated financial projections (gated on BL01) | M02, M04, M06 | BLOCKED |
| M08 | Operational Calculations | Dated operational capacity projections | M02, M04, M06 | NOT STARTED |
| M09 | Forecasting | Forecasting engine | M07, M08 | NOT STARTED |
| M10 | Stress Testing | Stress-testing scenarios | M07, M08 | NOT STARTED |
| M11 | Collision Detection | Individual vs combined feasibility & violations | M07, M08 | NOT STARTED |
| M12 | Automatic Repair | Bounded, explainable alternative generation | M11 | NOT STARTED |
| M13 | Controls | Policy and threshold controls | M04, M11 | NOT STARTED |
| M14 | Comparison | Side-by-side scenario/decision comparison | M07, M08, M11 | NOT STARTED |
| M15 | Approval | Maker-checker-approver workflow | M01, M04, M13 | NOT STARTED |
| M16 | Resource Reservation | Atomic resource reservation (gated on Phase 1B) | M02, M15 | BLOCKED |
| M17 | Lifecycle Transitions | Decision lifecycle state machine | M15, M16 | NOT STARTED |
| M18 | Execution Integration | Controlled execution tracking | M16, M17 | NOT STARTED |
| M19 | Revalidation | Revalidation of commitments against new actuals | M02, M17 | NOT STARTED |
| M20 | Recovery | Recovery workflows for invalidated commitments | M17, M19 | NOT STARTED |
| M21 | Reapproval | Reapproval after recovery/modification | M15, M20 | NOT STARTED |
| M22 | Outcome Tracking | Verified outcome recording | M18 | NOT STARTED |
| M23 | Decision History | Immutable audit trail and history | M17, M22 | NOT STARTED |
| M24 | Controlled Learning | Verified outcome learning & model promotion | M22, M23 | NOT STARTED |
| M25 | Rovo | Rovo agent actions using backend services | M05, M06, M11, M12 | NOT STARTED |
| M26 | Atlassian Adapters | Jira & Confluence integration adapters | M17, M18 | NOT STARTED |
| M27 | Decision Ribbon & Command Centre | Ribbon Logic V1.0 Custom UI | M01–M26 | NOT STARTED |
