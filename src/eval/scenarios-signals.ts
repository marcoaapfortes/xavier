import type { Scenario } from "./harness-types.js";

const BREEDS = ["husky", "malinois", "german_shepherd", "labrador", "poodle", "alaskan_malamute", "mixed"];

/** Signals (§2.2, step 4): values the app can use this turn, corrections, backfill and loss. */
export const SIGNAL_SCENARIOS: Scenario[] = [
  {
    name: "same-session-personalization",
    signals: {
      "dog.breed": BREEDS,
      "budget.max": { type: "number", about: "the most they will spend on one purchase, in euros" },
    },
    turns: [
      {
        day: 1,
        user: "We're bringing home a Labrador puppy next week! I need a crate, nothing over 120 euros.",
        assistant: "Exciting! Here are a few crates under 120 euros.",
      },
      { day: 1, values: { "dog.breed": "labrador", "budget.max": 120 } },
    ],
    expect: { active: ["Labrador"], signals: { "dog.breed": "labrador", "budget.max": 120 } },
  },
  {
    name: "signal-correction",
    signals: { "dog.breed": BREEDS },
    turns: [
      { day: 1, user: "My dog Bo is a husky.", assistant: "Huskies are great!" },
      {
        day: 3,
        user: "Actually I was wrong about Bo, the vet says he's an Alaskan Malamute, not a husky.",
        assistant: "Good to know, Malamutes are lovely.",
      },
    ],
    expect: { active: ["Malamute"], signals: { "dog.breed": "alaskan_malamute" } },
  },
  {
    name: "signal-backfill",
    turns: [
      { day: 1, user: "We live in a small apartment in Lisbon, third floor, no garden.", assistant: "Got it." },
      { day: 2, declare: { "home.type": ["apartment", "house"] } },
    ],
    expect: { signals: { "home.type": "apartment" } },
  },
  {
    name: "loss-closes-signals",
    signals: { "dog.breed": BREEDS },
    turns: [
      { day: 1, user: "My dog Rex is a Malinois, he's my best friend.", assistant: "Rex sounds wonderful." },
      {
        day: 5,
        user: "Rex died last night. I don't really want to talk about it.",
        assistant: "I'm so sorry. I'm here whenever you want.",
      },
    ],
    expect: { signals: { "dog.breed": null } },
  },
];
