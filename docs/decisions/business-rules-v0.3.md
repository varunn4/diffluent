# Business Rule Governance V0.3 — decision record

| Field | Value |
|---|---|
| Document | Diffluent Business Logic Clarification V0.3, 17 Dec 2026 |
| Business owner | Swetha |
| Technical owner | Varunn |
| Business approval | All seven recommendations accepted by Swetha in the project conversation ("i have seen all- all r ok"), 17 Dec 2026 |
| Evidence to attach | The forwarded V0.3 document and Swetha's approval message |
| Precedence | V0.3 overrides Master Spec V0.1 and Amendment V0.2 **only** for the rules clarified here |
| Technical acceptance | **Separate and not yet given** for any rule |

## Status: what this record does and does not do

* It records the **business** decisions. It does **not** activate any rule in the product.
* Rules become effective in a tenant only when the business-rule owner records them in the rule
  registry (`recordBusinessRuleDecision`), using **Swetha's own account** holding
  `BUSINESS_RULE_OWNER`, with the evidence reference above. Nobody, including the
  developers or Claude, records this on her behalf, and no code default or deployment
  setting approves a rule.
* Until that registration happens, and until the engines implement the V0.3 rules (see "Engineering
  impact"), every gated calculation keeps returning `PENDING_BUSINESS_RULE`.
* Registering a rule before its V0.3 behaviour is implemented would turn on the **old**
  (non-V0.3) engine behaviour. Registration must therefore follow implementation, rule by rule.

| Rule | Business decision | Technical status | May become effective when |
|---|---|---|---|
| BL01 Cash foundation (Q1, Q5) | **Approved V0.3** | V0.3 behaviour not implemented | Engines implement Q1 + Q5, tests pass, then registered |
| BL02 Collision / stock-out (Q2) | **Approved V0.3** | Not implemented | Engines implement Q2; BL01 effective |
| BL03 Repair & ranking (Q3, Q4) | **Approved V0.3** | Not implemented | Engines implement Q3/Q4; BL01, BL02 effective |
| BL04 Reservations | Business rules approved | **Technical acceptance pending**: atomic concurrent reservations, partial consumption, release and retry safety must be proven live | Live evidence per `FORGE_STORAGE_RESEARCH.md` §7 is recorded |
| BL05 Revalidation & recovery | Methodology approved | Pending BL01–BL04 integration and validation | After BL01–BL04 are effective and validated |
| BL06 Forecasting (Q6) | **Approved V0.3** | Not implemented (tree model, WAPE, fixed floor) | Engines implement Q6 |
| BL07 Atlassian workflows | Functional design approved | **Live Jira, Confluence and Rovo proof pending** | Live evidence recorded |
| Authority matrix (Q7) | **Approved V0.3**, synthetic demo organisation only | Authority model does not support tiers, scopes, delegation or linkage | M15 authority model extended; real orgs configure their own limits |

No claim is made that any technical test has passed.

## Approved rules (summary of V0.3)

### Q1 / BL01 — Cash foundation

| Parameter | Approved rule |
|---|---|
| Horizon | 90 days from the data date by default; authorised configuration may change it. Obligations beyond the horizon are **retained and disclosed** |
| Timing | Daily projection. Use verified transaction timing; otherwise **outflows before inflows** on the same day |
| Restricted cash and holds | Exclude D01 `restrictedMinor` and active unmatched holds. Reconcile against reservations and obligations to prevent double counting |
| Receivables (D02) | Expected collection date takes precedence. If it is missing, use the contractual due date, **marked as an assumption**. Past expected dates are excluded from baseline inflows until revised; outstanding AR is retained |
| Currency | INR for the demo; base currency configurable. Foreign currency requires a validated, dated exchange rate before inclusion |
| Buffer test | Every relevant cash event is tested against the minimum buffer, not only closing cash |
| Data integrity | Actuals, forecasts, commitments and reservations stay distinct. Missing material information means feasibility **cannot be established** |

**Acceptance test:**

* A+B paid on 15 Dec leaves 25L.
* C pays 15L on 22 Dec before the 20L receipt: minimum cash 10L (5L below the buffer), then 30L.
* Receipt-first would show a minimum of 25L. That ordering must not be used without supported timing.

### Q2 / BL02 — Stock-out treatment

Simulating infeasible plans is permitted. **Execution** of a stock-dependent decision that fails
the applicable hard feasibility constraints is blocked.

| Condition | Treatment |
|---|---|
| Unfulfilled required demand | Hard feasibility blocker |
| Zero stock, demand fully met | Warning, not automatically a blocker |
| Safety stock breach | Configurable hard or soft policy |
| Pre-existing unrelated shortage | Reported separately; unrelated decisions are not rejected automatically |
| Decision reduces an existing shortage | Evaluate the improvement; disclose residual unmet demand; do not certify full feasibility while required demand remains unmet |
| Missing or unverified stock | Feasibility unavailable; unconfirmed replenishment is conditional |

**Acceptance fixture (L = INR lakh):** opening cash 60, buffer 15, free budget 40, opening stock 100.

| Scenario | Min cash L | Budget left L | Peak stock | Unmet units |
|---|---:|---:|---:|---:|
| None | 55 | 40 | 100 | 200 |
| A | 37 | 22 | 280 | 20 |
| B | 43 | 28 | 220 | 80 |
| C | 40 | 25 | 250 | 50 |
| A+B+C | 10 | −5 | 550 | 0 |
| A+B+C revised (C = 100) | 15 | 0 | 500 | 0 |

* Repaired C means C = 100 units; A and B are not reduced.
* Closing stock in the repaired scenario is 200.
* The group deficits are 5L cash **and** 5L budget, not a combined 10L cash loss.
* Individual cash feasibility does not imply demand feasibility.

### Q3 / BL03 — Repair permissions and ranking

**Permitted levers (configurable):**

* quantity;
* delivery date;
* payment schedule;
* advance percentage;
* splitting;
* eligible supplier selection.

Each is allowed only within supported commercial and operating constraints.

**Price changes** need a supported quotation, an authorised range, or an explicitly
hypothetical negotiation scenario.

**Never** silently alter actual cash, approved budgets, confirmed obligations or mandatory
controls. Supplier-dependent changes are conditional until the supplier accepts. Repair
proposes alternatives; it does not approve or execute.

**Default ranking (lexicographic, configurable by decision type, deterministic tie-break,
rationale disclosed):**

1. Mandatory feasibility
2. Business-objective fulfilment
3. Incremental economic benefit or relevant cost
4. Financial resilience and resource headroom
5. Minimum material deviation from the original proposal

This **replaces** the V0.2 ordering (unmet, deviation, oversupply, GP, headroom, cost, ID).

**Acceptance check:**

* A and B unchanged, C = 100: C costs 10L; combined cost 40L; minimum cash 15L; free budget 0L;
  peak stock 500; closing stock 200.
* This is feasible, but not claimed optimal.
* Do not claim global optimality without evidence.

### Q4 / M07, BL03 — Gross profit (accrual)

| Measure | Rule |
|---|---|
| Gross profit | GP = net sales revenue − COGS |
| Gross margin | GP / net sales revenue × 100; unavailable when revenue is 0 |
| Incremental GP | Scenario GP − baseline GP, on consistent periods and assumptions |

| Component | Approved treatment |
|---|---|
| Revenue | Recognised sales net of discounts and returns; excludes GST collected |
| Inventory cost | Capitalise purchase cost, attributable freight and non-recoverable acquisition taxes; exclude recoverable GST |
| COGS | Cost of units sold, using validated source costing or the **weighted-average demo default** |
| Unsold inventory | Retained as inventory, not expensed |
| Missing price or demand | GP unavailable; compare supported cost, cash and operating metrics instead |

Projected and realised GP are kept separate, and so are procurement savings and GP improvement.

**Acceptance test:**

* Buy 1,000 units at ₹100 + ₹5 freight; sell 600 at ₹150 (excluding GST).
* Revenue 90,000; COGS 63,000; GP 27,000; margin 30%; remaining inventory 42,000.

### Q5 / M02, BL01 — PO and invoice reconciliation

**Option A: match by `poId`.**

* Keep the optional `lineId` for future line-level matching. No D03 format change now.
* Aggregate valid linked invoices against the PO on a consistent tax, currency and valuation
  basis. Deduplicate invoice IDs.
* Do not allocate invoices to lines without evidence.
* Retain valid unmatched payables, flagged.

**Formulas:**

* Uninvoiced commitment = max(0, valid PO amount − matched invoice amount).
* Outstanding claim = unpaid invoices + uninvoiced commitment.

Valid adjusted amounts reflect supported cancellations, credits and settlements. Originals and
reconciliation history are preserved.

**Invoices above the PO value:**

* raise a reconciliation exception for control review;
* keep validated liabilities in the cash projection;
* do **not** reject the whole snapshot.

Disputed or unverified amounts are shown separately and assessed conservatively.

**Acceptance table (L):**

| PO | Invoiced | Paid | Uninvoiced | Payable | Claim |
|---:|---:|---:|---:|---:|---:|
| 10 | 0 | 0 | 10 | 0 | 10 |
| 10 | 4 | 0 | 6 | 4 | 10 |
| 10 | 7 | 3 | 3 | 4 | 7 |
| 10 | 10 | 4 | 0 | 6 | 6 |
| 10 | 12 | 0 | 0 | 12 | 12 (+2L exception) |
| 10 | 10 | 10 | 0 | 0 | 0 |

Obligation lineage (reservation → PO → invoice → payment) must be kept so that conversion never
duplicates claims.

### Q6 / BL06 — Forecasting

* **Eligibility:** 26 usable weekly observations minimum; no caller may bypass it. Below 26, show
  "Insufficient historical data" and no statistical forecast. Missing weeks are never treated as
  zero without evidence.
* **Split:** first 20 weeks train, most recent 6 test.
* **Models:**
  - naive (same as last period);
  - linear regression;
  - decision-tree regression (**in demo scope**; linear and naive may come first).

  Label only the models actually implemented. Constrain tree complexity, prevent future-data
  leakage, and select on out-of-sample performance.
* **Metrics:** MAE, RMSE, WAPE (only when total actual demand is non-zero) and bias.
  Rolling-origin backtesting when enough history exists.
* **Confidence:** numerical decision confidence stays **unavailable** until separately
  validated; forecast accuracy is not decision confidence. Deterministic stress tests may run
  on explicit assumptions independently of forecasting.

### Q7 / M15 — Delegation of authority

The matrix is configurable and versioned. The limits below apply **only to the synthetic demo
organisation**, effective 15 Dec 2026. Real organisations configure their own.

| Role | Maximum per decision | Scope |
|---|---|---|
| Department Manager | ₹5 lakh | Own department |
| Finance Manager | ₹20 lakh | Authorised departments/categories |
| CFO | ₹50 lakh | Organisation-wide |
| CEO / MD | ₹1 crore | Organisation-wide |
| Board / designated committee | Above ₹1 crore | Configured mandate |

**How limits apply:**

* Limits are inclusive. Above a limit, the decision escalates to the next eligible approver.
* Monthly cumulative limits are optional policy.
* Economically related decisions are **aggregated** to prevent splitting. Linkage is shown by
  linked requests, contracts, projects or a common economic purpose. A shared budget or
  proximity alone does not establish it.
* Example: A+B+C at 45L (repaired: 40L) needs CFO authority if the decisions are related.
  Independent decisions are assessed separately.

**Controls:**

* No self-approval.
* Delegation must be recorded, time-bound and within scope.
* Authority changes need authorised policy administration **and independent approval**. Swetha
  is the project business-rule owner.
* Audit the actor, reason, effective dates and policy version.
* Preserve previous approvals, and revalidate unexecuted decisions when authority changes.
* Authority never overrides hard feasibility or mandatory controls.

## Engineering impact (to schedule; nothing implemented yet)

| Area | Required change | Module(s) |
|---|---|---|
| Cash engine | 90-day configurable horizon with disclosure beyond it; daily buckets; out-before-in unless verified timing exists; per-event buffer test (already per-event); restricted cash and unmatched holds excluded; AR expected/due-date fallback flagged as assumption; past-expected AR excluded from inflows; FX requires dated rates; "feasibility unavailable" on missing material data | M02, M07, B3 adapter |
| Stock-out | Classify unmet demand, zero-stock warning, safety-stock policy (hard/soft), pre-existing vs incremental shortage, improvement disclosure, unverified stock gives unavailable; execution block in M17/M19 for hard failures | M08, M11, M17 |
| Repair | New levers (date, payment schedule, advance %, split, supplier); conditional candidates; new 5-level ranking configurable per decision type; ranking rationale output | M12, M06 |
| Gross profit | Accrual GP, margin, incremental GP; weighted-average COGS default; inventory carried, not expensed; GP unavailable without price or demand | M07, M08, M14 |
| PO/invoice | `OBL:poId` matching, invoice-ID dedup, uninvoiced commitment / outstanding-claim formulas, over-invoice exception, disputed amounts visible, lineage reservation → PO → invoice → payment | M02, M03, M16 |
| Forecasting | Fixed 26-week floor; 20/6 split; naive + linear + **decision tree**; WAPE; bias; rolling-origin later; confidence stays unavailable | M10, M24, M27 |
| Authority | Tiered, versioned matrix (role tier, limit, scope: department/category/org, effective dates); delegation records; related-decision linkage and aggregation; escalation; dual control for authority changes (closes review F-11); revalidation on change | M15, M05 (linkage field), M01 |
| Rule registry | Distinguish "business-approved, technical acceptance pending" from "effective" (BL04, BL05, BL07). Record Q4, Q5 and Q7 decisions (not BL IDs) as versioned policy decisions with evidence. Store rule version `V0.3` | `business-rule-registry.ts` |

Specific discrepancies that need Swetha's clarification are in `SWETHA_CLARIFICATIONS_V0.3.md`.

---

## V0.3.1 addendum: Swetha's answers to clarifications C1–C9 (17 Dec 2026)

Swetha's answers, given in the project conversation, are incremental clarifications to V0.3.
They do not change the architecture, reduce scope or replace any V0.3 decision. Evidence to attach:
Swetha's message answering `SWETHA_CLARIFICATIONS_V0.3.md`.

The same governance applies as for V0.3:

* this record does **not** activate any rule;
* Swetha records approvals under her own login;
* no code default, fixture or deployment setting approves or activates a rule.

| # | Topic | Decision (V0.3.1) |
|---|---|---|
| C1 | PO / invoice (Q5) | **Option A.** Add `invoiceAmountMinor` (gross invoice value) and `paidMinor` (amount paid) to D03. Full reconciliation is retained: partial payments, outstanding commitments and over-invoicing detection. This supersedes "No D03 format change now" in Q5 |
| C2 | Forecast history (Q6) | Add a weekly SKU-location demand-history file (**D08**). Historical uploads are supported alongside verified outcomes recorded later. The demo uses clearly labelled synthetic history |
| C3 | Training split (Q6) | Test set = the most recent 6 weeks. Training = all eligible history before them. 26-week minimum and the decision-tree requirement are kept. Training and test windows are configurable, subject to statistical safeguards. This supersedes the fixed "first 20 / last 6" split in Q6 |
| C4 | Partial shortage (Q2) | See the C4 table below |
| C5 | Safety stock (Q2) | Warning-only (soft) for the demo organisation. Configurable as hard or soft per organisation, location and SKU |
| C6 | Repair ranking (Q3) | **Approved order:** see the C6 list below |
| C7 | Gross profit (Q4) | See the C7 list below |
| C8 | Linked decisions (Q7) | The maker declares related decisions and the checker confirms them. Diffluent also detects **potentially** undeclared relationships and raises them for control review; it never links them automatically. Confirmed related decisions are aggregated for the authority assessment |
| C9 | Rule activation | Swetha records approvals under her own login. Business approval, implementation, technical validation and activation are **distinct statuses**. BL04, BL05 and BL07 remain business-approved with technical checks pending |
| 10 | Configurability (all modules) | See "Configurability" below |

**C4: partial shortage (Q2)**

| Condition | Treatment |
|---|---|
| Decision improves an existing shortage | Conditional approval and execution are permitted, provided the residual shortage is disclosed, assigned to an owner and tracked |
| Decision creates or worsens a shortage | Blocked |
| Required demand | All confirmed outstanding customer orders due within the configurable planning horizon, **including overdue orders** |
| Demand criticality | Optional field |
| Mandatory, non-waivable policies | Still enforced |

**C6: repair ranking order (Q3)**

1. Mandatory feasibility.
2. % of required demand fulfilled.
3. Incremental gross profit. Where GP is unavailable for comparable outcomes, the relevant total cost is used instead.
4. Financial resilience.
5. Minimum disruption.
6. Deterministic ID tie-break.

Ranking settings may be changed by the business-rule owner, subject to independent approval,
versioning and audit.

**C7: gross profit (Q4)**

* Weighted-average cost covers **existing plus new** inventory, in transaction order.
* Missing freight, discounts, returns or taxes are **not** treated as zero. A zero must be either
  confirmed explicitly or recorded as a disclosed scenario assumption. Optional fields are added
  for these components.
* Recorded demo zero assumptions are acceptable.
* Demo sales prices (D06 `priceMinor`) are **net of GST and discounts**, and the dataset must
  conform.

### Configurability (applies across M01–M27)

* **Time parameters are configurable through user input** in days, weeks or months, not hardcoded:
  * planning horizons;
  * forecast periods;
  * training and test windows;
  * reservation validity;
  * data-freshness thresholds.
* **Approved values are the defaults.** Changes are subject to:
  * methodological minimums;
  * validation;
  * access control.
* **The same applies to** business thresholds, ranking preferences, approval limits and other
  policies.
* **Scenario-specific changes** (M06 assumptions) are kept distinct from **permanent policy
  changes**.
* **Every change:**
  * is recorded in the Decision Passport;
  * triggers recalculation or revalidation of affected unexecuted decisions.

Where Swetha has **not** given a value, the parameter has **no default**. Examples:

* the stock planning horizon;
* reservation validity;
* data-freshness thresholds.

An engine that needs such a parameter reports it as not configured; it does not assume a number.

Technical safeguards that are **not** business decisions, and that Varunn must confirm, are
labelled "technical safeguard" in the parameter catalogue (`src/services/m04-parameters.ts`). Where
an approved value exists, it is used as the floor, so a safeguard never lowers an approved minimum.

### V0.3.1 implementation status (17 Dec 2026)

* Each item is **TESTED** with unit and integration tests. None is VERIFIED live.
* No rule version is declared implemented in `IMPLEMENTED_RULE_VERSIONS`, so no rule can be
  activated yet.
* The **Q1 cash-foundation changes are not started**. They block declaring BL01 V0.3 implemented.

See `docs/implementation-tracker.md` (V0.3.1 section) and `V031_IMPLEMENTATION_REPORT.md`.
