# Diffluent — Agent & Engineering Rules

## Source of Truth & Precedence
1. Explicitly approved requirements and amendments (Swetha owns business logic; Varunn owns technical architecture & Forge feasibility).
2. Master Specification V0.1 (27-module scope M01–M27, Ribbon Logic V1.0, `Result<T>`, `RecordEnvelope`).
3. Things to Ensure While Building (modular monolith, one owner per responsibility, no duplicate logic).
4. Day 1 Implementation Pack V0.1 (D01–D07 CSV contracts, INR paise synthetic fixtures).
5. Business Logic Amendment V0.2 (BL01–BL07 remain proposed until explicitly approved by Swetha; isolate unresolved formulas behind typed interfaces).

## Mandatory Engineering Safeguards
- **Money & Units:** Integer minor units (`amountMinor`) or exact decimal strings (`qty`). Never binary float for money. Explicit currency and units.
- **Data Integrity:** Actual, commitment, reservation, proposed, forecast, and simulated values must remain distinct. Missing data = unknown (never 0).
- **Security:** Server-side `TenantContext` derivation only; never trust client/Rovo tenant or actor IDs. Maker ≠ Checker ≠ Approver.
- **Storage:** Use `TenantScopedStore<T>` (`ForgeKvsTenantStore` / `InMemoryTenantStore`) for ordinary versioned records; use Custom Entities + `kvs.transact()` for atomic multi-resource reservations (M16).
- **Visuals:** Preserve Ribbon Logic V1.0 (Forest Green `#0E3A32`, Warm Ivory `#FBF7EF`, Emerald `#17A46B`, Cobalt `#216BFF`, Rovo Lavender `#EEEBFA`, Exception Amber `#D96B28`, Playfair Display + Inter). Never hardcode sample confidence or metrics.
