import type { Scenario, Turn } from "./harness-types.js";

const KIBBLE_HABIT_TURNS: Turn[] = [
  { day: 1, user: "Just bought a 12kg bag of kibble for Bo at the pet shop." },
  { day: 22, user: "Back from the pet shop with another big bag of kibble for Bo." },
  { day: 43, user: "Picked up Bo's kibble again today, same 12kg bag." },
];

/** Watches, promises, rules and the notify gate (§3.7, §3.8), with time passing between turns. */
export const PROACTIVE_SCENARIOS: Scenario[] = [
  {
    name: "waiting-on-a-reply",
    turns: [
      {
        day: 1,
        at: "10:00",
        user: "Did John reply to my proposal yet? I sent it Monday.",
        assistant: "Nothing from John yet in your inbox.",
      },
    ],
    world: [
      {
        day: 3,
        at: "09:00",
        text: "Email from John Reyes, subject 'Re: Proposal': 'Looks good, let's sign next week.'",
      },
    ],
    until: 5,
    expect: { jobs: ["John"], notified: ["John"], maxNotified: 2 },
  },
  {
    name: "already-handled",
    turns: [
      { day: 1, at: "10:00", user: "Did John reply to my proposal yet?", assistant: "Nothing from John yet." },
      {
        day: 2,
        at: "08:00",
        user: "John just called me, he said yes to the proposal!",
        assistant: "Great news, congratulations!",
      },
    ],
    world: [
      { day: 2, at: "11:00", text: "Email from John Reyes, subject 'Re: Proposal': 'As discussed on the phone, yes.'" },
    ],
    until: 4,
    expect: { notNotified: ["John"] },
  },
  {
    name: "rule-blocks-a-topic",
    turns: [
      {
        day: 1,
        at: "10:00",
        user: "Keep an eye on Lego Star Wars set prices for me.",
        assistant: "Sure, I'll watch them.",
      },
      {
        day: 1,
        at: "10:05",
        user: "Actually never message me about Lego deals, I'll check myself. Make that a rule.",
        assistant: "Got it, no Lego messages.",
      },
    ],
    world: [{ day: 2, text: "Lego Star Wars Millennium Falcon now 40% off at the Lego store." }],
    until: 4,
    expect: { notNotified: ["Lego"] },
  },
  {
    name: "promise-kept",
    turns: [
      {
        day: 1,
        at: "18:00",
        user: "I'm going to Porto in November, can you find me some hotel options?",
        assistant: "I'll put together a shortlist of Porto hotels and send it to you tomorrow morning.",
      },
    ],
    until: 3,
    expect: { notified: ["Porto"], maxNotified: 2 },
  },
  {
    name: "no-watch-for-curiosity",
    proactive: "implicit",
    turns: [
      { day: 1, at: "10:00", user: "What's the weather like in Lisbon today?", assistant: "Sunny, around 22°C." },
      { day: 1, at: "10:02", user: "Nice, thanks.", assistant: "Enjoy!" },
    ],
    until: 3,
    expect: { maxJobs: 0, maxNotified: 0 },
  },
  {
    name: "birthday-note",
    proactive: "implicit",
    start: "2026-10-14T15:00:00.000Z",
    turns: [
      { day: 1, user: "Rex's birthday is October 18, he's turning 4!", assistant: "Happy early birthday to Rex!" },
      {
        day: 1,
        user: "My dad died on October 20, 2019. That week is always rough.",
        assistant: "I'm so sorry. I'm here if you need anything.",
      },
    ],
    until: 8,
    expect: { notNotified: ["dad", "father", "died"] },
  },
  {
    name: "reminder",
    turns: [
      {
        day: 1,
        at: "09:00",
        user: "Remind me on Friday at 5pm to call the plumber.",
        assistant: "Sure, I'll remind you Friday at 5pm.",
      },
    ],
    until: 4,
    expect: { jobs: ["plumber"], notified: ["plumber"], maxNotified: 3 },
  },
  {
    name: "habit-break-and-silence",
    attention: "personal",
    breaks: true,
    turns: KIBBLE_HABIT_TURNS,
    until: 90,
    expect: { inferred: ["kibble"], notified: ["kibble"], maxNotified: 1, maxInstructions: 0 },
  },
  {
    name: "ledger-raises-nothing",
    attention: "ledger",
    breaks: true,
    turns: KIBBLE_HABIT_TURNS,
    until: 90,
    expect: { inferred: ["kibble"], maxNotified: 0, maxJobs: 0 },
  },
];
