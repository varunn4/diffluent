# Test Evidence

| Date | Check | Command | Result | Notes |
|---|---|---|---|---|
| 2026-12-16 | Baseline TypeScript | `npm run typecheck` | PASS | `tsc --noEmit` exited 0 |
| 2026-12-16 | Forge CLI | `forge --version` | BLOCKED (sandbox) | Installed globally, but sandbox blocks `AppData\Roaming\@forge\cli-nodejs\Config\config.json` (`EPERM`). Must run in normal PowerShell. |
| 2026-12-17 | Phase 1C Unit Tests | `npm run typecheck; npm test` | PASS (4/4) | Auth guards, Money minor-unit validation, string validation |
| 2026-12-17 | Forge CLI Auth | `forge whoami` | PASS | Logged in as Varunn Madhavan |
| 2026-12-17 | Phase 1A Build & UI Bundle | `npm run typecheck; npm run build; npm test` | PASS (4/4) | `tsc` + `esbuild` (`frontend/dist/app.js` 236.6kb) |
| 2026-12-17 | Forge Register | `forge register --personal -y "Diffluent"` | BLOCKED (non-TTY) | Requires creating an Atlassian Developer Space in an interactive TTY |
| 2026-12-17 | Forge Register / Deploy / Install | `forge register; forge lint; forge deploy; forge install` | PASS | Deployed v2.0.0 to `development` on `diffluent.atlassian.net` |
| 2026-12-17 | Phase 1A Live: Custom UI & Identity | UI `Check Identity` | PASS | `contextAccountId: 712020:2513d5d3-bdde-4295-9e3f-ecf58c7c1968`, Jira `/myself` OK |
| 2026-12-17 | Phase 1A Live: Forge Storage (`@forge/kvs`) | UI `Write & Read Back` | PASS | Wrote & read `"Hello world"` (`2026-12-17T05:32:23.190Z`) |
| 2026-12-17 | Phase 1A Live: Jira Issue Creation | UI `Create Test Issue` | PASS | Created `KAN-4` (`id: 10020`, HTTP `201`) |
| 2026-12-17 | Phase 1A Live: Storage Persistence Across Reload | Page reload (`F5`) | PASS | Auto-loaded `"Hello world"` (`2026-12-17T05:32:23.190Z`) on fresh page load |
| 2026-12-17 | Phase 1A Live: Rovo Action | `diffluent.atlassian.net` top bar | BLOCKED (site entitlement) | Rovo Chat icon not present on free Jira site; `rovo:agent` + `ping-action` deployed & linted |
| 2026-12-17 | Phase 1B Live: Rollback & Concurrent CAS | UI `Run Atomicity & Concurrency Test` (`v2.1.0`) | PASS | Rollback: `res-a` stayed `v1/100` on `res-b` failure; Concurrency: 1 fulfilled, 1 rejected, both `v2/60` |
| 2026-12-17 | Node.js & Forge CLI Upgrade | `node --version; npm --version; forge --version; forge whoami` | PASS | Node `v22.23.5`, npm `10.9.9`, Forge CLI `16.2.0`, logged in as Varunn Madhavan |
| 2026-12-17 | Forge Demo Site Provisioning | `forge site provision` | BLOCKED (Atlassian service) | `Error: Demo site provisioning is temporarily unavailable. Please try again later. (requestId: 9f5580c2077445a88093ca3deb31292b)` |
| 2026-12-17 | Phase 1A Live: Rovo Agent & Action (`one-atlas-zivd.atlassian.net`) | Rovo Chat → `Diffluent Phase 1A Agent` → `Run Ping Diffluent` | PASS | `Status: Succeeded`, `Source: rovo-ping-fn`, `Timestamp: 2026-12-17T07:46:53.244Z` |
| 2026-12-17 | Package 2A & 2B Unit Tests | `npm run typecheck; npm run build; npm test` | PASS (8/8) | 4 Phase 1C + 4 Phase 2A/2B tests (`InMemoryTenantStore`, `ForgeKvsTenantStore` guards, M01, M04) |
| 2026-12-17 | Package 2A & 2B Hardening Review | `npm run typecheck; npm run build; npm test` | PASS (8/8) | Verified self-grant CHECKER/APPROVER block, unit-scope check, ISO calendar date, stale createDraft/OrgDraft version rejection, rollback `nonOverridable` preservation |
| 2026-12-17 | Full 27-Module Suite + E2E Journey | `npm run typecheck; npm run build; npm test` | PASS (23/23) | All Phase 1C, 2A–2D, 3 (Golden Fixture), 4 (Atomic M16/M15/M17/M18), 5 (M19–M24), 6 (M25–M27), and 26-step E2E journey tests pass |
| 2026-12-17 | Checkpoint 1.0 (DEC-007) local | `npm run typecheck; npm run build; npm test` | PASS (104/104) | New `tests/checkpoint1-0.test.mjs` (13 tests). Mutation probes: 30/30 new safeguards caught; V0.3.1 probes 24/24 (4 re-pointed to changed or compiled code). Local only — no Forge run, not VERIFIED |
