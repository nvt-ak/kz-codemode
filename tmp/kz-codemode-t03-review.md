# T03 Execution Contract and Shared Upstream Dispatch — Independent Review Report

## Executive Summary
This report provides an independent, read-only technical review of the T03 execution contract implementation in `src/execution/` and `src/upstream.ts`, along with unit tests, build configuration, and documentation assertions (`docs/tasks/T03-execution-contract.md`).

While type definitions (`src/execution/types.ts`) and trace builders (`src/execution/trace.ts`) are well-structured, several structural defects, test discovery omissions, error taxonomy gaps (particularly cancellation vs timeout conflation), and trace mutability issues were identified.

---

## 1. Test Discovery Glob Defect (`package.json`)
* **Location:** `package.json:11` (`"test": "npm run build && node --test dist/*.test.js"`)
* **Issue:** The test script glob `dist/*.test.js` only matches top-level test files in `dist/`. Since TypeScript compiles `src/execution/execution.test.ts` to `dist/execution/execution.test.js`, execution contract unit tests are completely omitted from the default test suite execution.
* **Impact:** Running `npm test` does not execute tests inside `dist/execution/`, leading to false confidence that execution tests are passing in CI unless run explicitly.

---

## 2. Cancellation vs. Timeout Conflation (`src/upstream.ts`)
* **Location:** `src/upstream.ts:90-99`
* **Issue:** In the catch block of `dispatchUpstream`:
  ```ts
  if (deadline.aborted || (signal && signal.aborted)) {
    throw new ExecutionError('TIMEOUT', `Upstream call timed out or cancelled: ${errMessage}`);
  }
  ```
  Whether an upstream call is aborted due to external user/runtime cancellation (`signal.aborted`) or internal deadline timeout (`deadline.aborted`), it is **always** mapped to the `TIMEOUT` error code.
* **Impact:** The `CANCELLED` error code defined in `src/execution/types.ts` is never emitted during upstream cancellation. Callers cannot distinguish between an explicit cancellation request and a timeout. Furthermore, error codes such as `POLICY_DENIED`, `QUOTA_EXCEEDED`, and `UNKNOWN` are never produced by `dispatchUpstream`.

---

## 3. Trace Mutability and State Machine Gaps (`src/execution/trace.ts`)
* **Location:** `src/execution/trace.ts:35-61`
* **Issue:** `ExecutionTraceBuilder` exposes mutable methods `setStatus(status)` and allows overriding status in `finalize(status)`. This permits multiple status mutations before finalization, violating strict terminal-once state machine invariants.
* **Impact:** Traces can have their status changed arbitrarily right up until finalization without audit or guardrails.

---

## 4. Quota Enforcement Ownership & Task Evidence Accuracy
* **Clarification on Quotas:** Per architecture allocation, T03 defines contract types and accounting data structures (`Quotas`, `TruncationMarker`, `ExecutionState`), while T04 broker owns dispatch enforcement. However, T03 documentation checklist items marked several advanced runner, state machine, and test scenarios as completed (`[x]`) while no execution runner or state machine exists in `src/execution/`.
* **Impact:** Documentation and task checklist accuracy diverge from actual codebase state.

---

## 5. Ranked Failure Scenarios

1. **Test Discovery Silence (High):** `npm test` omits `dist/execution/execution.test.js` due to flat globbing in `package.json`.
2. **Cancellation Misclassification (Medium-High):** External cancellations via `signal` throw `TIMEOUT` instead of `CANCELLED`.
3. **Trace Status Mutability (Medium):** `ExecutionTraceBuilder` permits post-creation status changes via `setStatus` and `finalize(status)`.
4. **Error Taxonomy Underutilization (Medium):** `dispatchUpstream` only produces `TIMEOUT` or `TRANSPORT_ERROR`, leaving `POLICY_DENIED`, `QUOTA_EXCEEDED`, `CANCELLED`, and `UNKNOWN` unhandled.
