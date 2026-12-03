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

  it("probes session/message columns used on hot paths so warm DBs still ALTER", () => {
    for (const col of [
      "pause_state",
      "models_json",
      "template_id",
      "turn_lock_at",
      "completion_status",
      "speaker_model",
      "session_id",
    ]) {
      assert.match(STRATEGY_SCHEMA_PROBE_SQL, new RegExp(col), `probe must reference ${col}`);
    }
  });

  it("probes strategy_session_reports so report writes migrate when other probes already pass", () => {
    assert.match(
      STRATEGY_SCHEMA_PROBE_SQL,
      /strategy_session_reports/,
      "probe must reference strategy_session_reports",
    );
  });
});
