import test from "node:test";
import assert from "node:assert/strict";
import { templateLine, check } from "../server/commentary.js";
import { bucketFor, pointsFor } from "../server/predictions.js";
import { localCheck } from "../server/moderation.js";

const ball = (o = {}) => ({
  matchId: "demo", seq: 1, innings: 1, battingTeam: "Hyderabad Hawks",
  over: 3, ball: 2, batter: "Arjun Rao", bowler: "Aman Sharma",
  runs: 0, batterRuns: 0, extra: null, legal: true,
  isWicket: false, wicketType: null, ...o,
});

test("runs are put in the right prediction bucket", () => {
  assert.equal(bucketFor(0), "0-5");
  assert.equal(bucketFor(5), "0-5");
  assert.equal(bucketFor(6), "6-10");
  assert.equal(bucketFor(10), "6-10");
  assert.equal(bucketFor(11), "11+");
  assert.equal(bucketFor(30), "11+");
});

test("prediction scoring: 10 right, 3 next bucket, 0 otherwise", () => {
  assert.equal(pointsFor("6-10", "6-10"), 10);
  assert.equal(pointsFor("0-5", "6-10"), 3);
  assert.equal(pointsFor("11+", "6-10"), 3);
  assert.equal(pointsFor("6-10", "0-5"), 3);
  assert.equal(pointsFor("0-5", "11+"), 0);
  assert.equal(pointsFor("11+", "0-5"), 0);
});

test("word filter blocks abuse and allows normal cricket talk", () => {
  assert.equal(localCheck("you are a stupid idiot"), true);
  assert.equal(localCheck("Stupid!"), true);
  assert.equal(localCheck("What a brilliant over!"), false);
  assert.equal(localCheck("That was a poor shot, he should have left it"), false);
});

test("template commentary only uses facts from the ball", () => {
  const wicket = templateLine(ball({ isWicket: true, wicketType: "bowled" }));
  assert.match(wicket, /OUT/);
  assert.match(wicket, /Arjun Rao/);
  assert.match(wicket, /bowled/);

  assert.match(templateLine(ball({ runs: 6, batterRuns: 6 })), /SIX/);
  assert.match(templateLine(ball({ runs: 4, batterRuns: 4 })), /FOUR/);
  assert.match(templateLine(ball({ runs: 1, extra: "wide", legal: false })), /Wide/);
  assert.match(templateLine(ball({ runs: 0 })), /Dot ball/);
});

test("AI commentary guard accepts a correct line", () => {
  const b = ball({ runs: 4, batterRuns: 4 });
  assert.equal(check("Arjun Rao drives Aman Sharma to the boundary for four.", b), null);
});

test("AI commentary guard rejects invented or wrong facts", () => {
  // the bowler is given a batting action
  const six = ball({ runs: 6, batterRuns: 6 });
  assert.equal(check("Aman Sharma smashes a six over the rope.", six), "bowler given a batting action");

  // a number that is not in the data
  assert.equal(check("Arjun Rao scored 50 off Aman Sharma.", ball({ runs: 1, batterRuns: 1 })), "unknown number");

  // words that need outside knowledge
  assert.equal(check("Arjun Rao reaches a century off Aman Sharma.", ball({ runs: 1, batterRuns: 1 })), "banned word");

  // a wicket that did not happen
  assert.equal(check("Arjun Rao is out for a single.", ball({ runs: 1, batterRuns: 1 })), "wicket invented");

  // a wicket that is ignored
  assert.equal(
    check("Arjun Rao defends the delivery from Aman Sharma.", ball({ isWicket: true, wicketType: "bowled" })),
    "wicket not mentioned"
  );

  // runs that do not match
  assert.match(check("Arjun Rao hits a four off Aman Sharma.", ball({ runs: 1, batterRuns: 1 })), /runs differ/);

  // not about the players in this ball
  assert.equal(check("A quiet delivery with no run.", ball()), "no player named");
});