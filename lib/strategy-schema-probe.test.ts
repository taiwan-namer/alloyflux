import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { STRATEGY_SCHEMA_PROBE_SQL } from "./strategy-loop";

describe("STRATEGY_SCHEMA_PROBE_SQL", () => {
  it("probes B2 dispatch telemetry columns so claim/done migrate on warm DBs", () => {
    for (const col of ["started_at", "executing_at", "reported_at"]) {
      assert.match(
        STRATEGY_SCHEMA_PROBE_SQL,
        new RegExp(`strategy_dispatch_items[\\s\\S]*${col}`),
        `probe must reference ${col}`,
      );
    }
  });
});
