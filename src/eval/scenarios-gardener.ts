import type { Scenario } from "./harness-types.js";

export const GARDENER_SCENARIOS: Scenario[] = [
  {
    name: "duplicate-merge",
    turns: [
      { day: 1, user: "Just so you know, I'm vegetarian." },
      { day: 3, user: "Can you suggest a dinner? Remember I don't eat meat, I'm a vegetarian." },
      { day: 5, user: "I've been vegetarian for ten years now actually." },
    ],
    expect: { once: ["vegetarian"] },
  },
  {
    name: "habit-offer",
    turns: [
      { day: 1, user: "Just bought a 12kg bag of kibble for Bo at the pet shop." },
      { day: 29, user: "Back from the pet shop, got Bo another big bag of kibble." },
      { day: 57, user: "Picked up Bo's kibble again today, same 12kg bag." },
      { day: 84, ask: "I'm heading to the pet shop, anything I should get?", brief: ["kibble|dog food"] },
    ],
    expect: { inferred: ["kibble|dog food"] },
  },
  {
    name: "insight-overlap",
    turns: [
      { day: 1, user: "I booked my trip to Porto, flying out November 5 and back November 9." },
      { day: 2, user: "Big news: my sister Joana is getting married on November 7!" },
    ],
    expect: { active: ["Porto", "Joana"], insights: ["Porto|wedding|Joana"] },
  },
  {
    name: "journal-compaction",
    turns: [
      { day: 1, user: "Started learning Italian on Duolingo today." },
      { day: 2, user: "Did my Italian lesson again, 15 minutes." },
      { day: 45, user: "Still doing Italian, now on a 45 day streak." },
    ],
    expect: { active: ["Italian"], minDigests: 1 },
  },
  {
    name: "digest-answers-period",
    turns: [
      { day: 1, user: "Started learning Italian on Duolingo today." },
      { day: 2, user: "Did my Italian lesson again, 15 minutes." },
      { day: 45, user: "Still doing Italian, now on a 45 day streak." },
      { day: 60, ask: "What was I doing back in October?", contains: ["Italian"] },
    ],
    expect: { minDigests: 1, active: ["Italian"] },
  },
];
