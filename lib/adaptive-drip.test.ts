import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ROOM_DRIP_MAX_CODE_POINTS,
  adaptiveTakeCount,
  createAdaptiveDripDriver,
  createRoomAdaptiveDripDriver,
  roomAdaptiveTakeCount,
  typewriterTakeCount,
} from "./adaptive-drip";

describe("adaptiveTakeCount", () => {
  it("已到的字本幀一次接上，不逐字拖", () => {
    assert.equal(adaptiveTakeCount(1), 1);
    assert.equal(adaptiveTakeCount(12), 12);
    assert.equal(adaptiveTakeCount(40), 40);
    assert.equal(adaptiveTakeCount(400), 400);
  });
});

describe("typewriterTakeCount", () => {
  it("與聊天相同，一次接上", () => {
    assert.equal(typewriterTakeCount(40), 40);
    assert.equal(typewriterTakeCount(400), 400);
  });
});

describe("createAdaptiveDripDriver flush／stop", () => {
  it("flushDisplay 對齊 received；stopAndClear 清空 bubble", () => {
    const raf = (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    };
    const driver = createAdaptiveDripDriver(raf, () => {}, adaptiveTakeCount);
    let frames = 0;
    driver.upsert({ key: "k", role: "lead", modelId: "m", label: "L", received: "abc" });
    driver.schedule(() => {
      frames += 1;
    });
    assert.ok(frames >= 1);
    const flushed = driver.flushDisplay();
    assert.equal(flushed[0]?.displayed, "abc");
    driver.stopAndClear();
    assert.equal(driver.snapshot().length, 0);
  });
});

describe("roomAdaptiveTakeCount／createRoomAdaptiveDripDriver", () => {
  it("會議室每幀不超過上限；flush 可一次對齊", () => {
    assert.equal(ROOM_DRIP_MAX_CODE_POINTS, 120);
    assert.equal(roomAdaptiveTakeCount(999), 120);
    const q: FrameRequestCallback[] = [];
    const raf = (cb: FrameRequestCallback) => {
      q.push(cb);
      return q.length;
    };
    const caf = () => {
      q.length = 0;
    };
    const driver = createRoomAdaptiveDripDriver(raf, caf);
    driver.upsert({
      key: "k",
      role: "lead",
      modelId: "m",
      label: "L",
      received: "測".repeat(300),
    });
    driver.schedule(() => {});
    assert.equal(q.length, 1);
    q.shift()!(0);
    const afterOne = driver.snapshot()[0]!;
    assert.equal([...afterOne.displayed].length, 120);
    const flushed = driver.flushDisplay();
    assert.equal([...flushed[0]!.displayed].length, 300);
  });
});
