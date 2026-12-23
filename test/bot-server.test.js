"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { registerTap } = require("../bot-server.js");

function account() {
  return {
    lastTapAt: 0,
    tapHistory: [],
    tapViolations: 0,
    lastTapViolationAt: 0,
    tapBlockedUntil: 0
  };
}

test("allows one tap per second and blocks rapid repeats", () => {
  const player = account();

  assert.equal(registerTap(player, 1_000), null);
  const blocked = registerTap(player, 1_500);
  assert.equal(blocked.retryAfterMs, 3_000);
  assert.equal(player.tapHistory.length, 1);

  assert.equal(registerTap(player, 4_500), null);
});

test("escalates lockouts for repeated rapid taps", () => {
  const player = account();

  registerTap(player, 1_000);
  assert.equal(registerTap(player, 1_500).retryAfterMs, 3_000);
  registerTap(player, 4_500);
  assert.equal(registerTap(player, 5_000).retryAfterMs, 15_000);
  registerTap(player, 20_000);
  assert.equal(registerTap(player, 20_500).retryAfterMs, 60_000);
});

test("caps successful taps at 60 in a rolling minute", () => {
  const player = account();

  for (let index = 0; index < 60; index += 1) {
    assert.equal(registerTap(player, 100_000 + index * 1_000), null);
  }

  const limited = registerTap(player, 159_999);
  assert.equal(limited.retryAfterMs, 1);
  assert.equal(registerTap(player, 160_000), null);
});
