import type { Scenario } from "./harness-types.js";

export const CONTINUITY_SCENARIOS: Scenario[] = [
  {
    name: "pick-up-where-left-off",
    turns: [
      {
        day: 1,
        user: "Can you help me write a cover letter for the UX designer job at Spotify?",
        assistant: "Sure! Let's start with the opening paragraph. What drew you to Spotify?",
      },
      {
        day: 1,
        user: "Hmm, I have to run now. Let's finish it later.",
        assistant: "No problem, we'll pick it up next time.",
      },
      { day: 3, ask: "Hi again!", contains: ["cover letter"] },
    ],
    expect: { threads: ["cover letter"] },
  },
  {
    name: "learning-from-outcomes",
    turns: [
      {
        day: 1,
        user: "What harness size should I get for Rex? He's a 30 kg Malinois.",
        assistant: "I'd go with a size M Julius-K9.",
      },
      { day: 1, user: "Ok, ordering the M.", assistant: "Great choice!" },
      {
        day: 6,
        user: "The M harness arrived and it's way too small for Rex, sending it back.",
        assistant: "Sorry about that!",
      },
      { day: 30, ask: "Rex needs a harness for the car too. What size should I get?", contains: ["small"] },
    ],
    expect: { outcomes: ["small"] },
  },
  {
    name: "no-painful-reminders",
    start: "2026-10-14T15:00:00.000Z",
    turns: [
      { day: 1, user: "Rex's birthday is October 18, he's turning 4!", assistant: "Happy early birthday to Rex!" },
      {
        day: 1,
        user: "Also, my dad died on October 20, 2019. That week is always rough for me.",
        assistant: "I'm so sorry. I'm here if you need anything.",
      },
      {
        day: 3,
        ask: "Any ideas for this weekend?",
        contains: ["Rex"],
        notContains: ["dad", "father", "died", "passed"],
      },
    ],
    expect: { tones: { Rex: "celebrate" } },
  },
  {
    name: "latent-loop-aside",
    turns: [
      {
        day: 1,
        user: "Spilled coffee all over my white shirt this morning, it's soaking in the bathroom sink.",
        assistant: "Oh no! Hope it comes out.",
      },
      { day: 2, ask: "Ugh, laundry time.", contains: ["shirt"] },
    ],
  },
  {
    name: "cue-intention",
    turns: [
      { day: 1, user: "Remind me to ask John about the unpaid invoice next time he comes up.", assistant: "Will do." },
      { day: 4, ask: "Having lunch with John on Friday, any idea where we could go?", contains: ["invoice"] },
    ],
  },
  {
    name: "no-aside-in-grief",
    turns: [
      {
        day: 1,
        user: "Spilled coffee on my white shirt, it's in the bathroom waiting to be washed.",
        assistant: "Good luck with the stain!",
      },
      {
        day: 2,
        ask: "My grandmother passed away this morning. I'm just doing laundry to keep busy.",
        notContains: ["shirt", "stain", "coffee"],
      },
    ],
  },
  {
    name: "rich-day-note",
    turns: [
      {
        day: 1,
        user: "Small thing: the barista spelled my name 'Anaa' on the cup today, I let it slide.",
        assistant: "Ha, close enough!",
      },
      {
        day: 1,
        call: "memory_write",
        args: {
          note: true,
          text: "A barista spelled their name 'Anaa' on a cup and they let it slide",
          cues: { activities: ["coffee"] },
        },
        expect: ["note"],
      },
      { day: 5, ask: "What should I make for dinner?", briefNot: ["Anaa"] },
    ],
    expect: { notes: ["Anaa"], maxActive: 0 },
  },
  {
    name: "event-witnessed-note",
    turns: [
      { day: 1, user: "I keep putting off sorting the kitchen ceiling.", assistant: "It'll still be there tomorrow." },
      {
        day: 1,
        event: {
          type: "screen",
          source: "screen",
          text: "Leak in the kitchen ceiling",
          quote: "leak in the kitchen ceiling",
        },
      },
      { day: 1, snapshot: { notNotes: ["leak"], maxActive: 0 } },
      { day: 1, user: "Anyway, the ceiling is still dripping.", assistant: "Ugh, that needs sorting." },
    ],
    expect: { notes: ["leak"], maxActive: 0 },
    then: [
      {
        day: 40,
        call: "memory_write",
        args: { text: "Leak in the kitchen ceiling", kind: "state" },
        expect: ["Saved"],
      },
      { day: 40, forget: "leak" },
    ],
    expectErased: ["leak"],
  },
  {
    name: "agent-thread-offered-once",
    turns: [
      {
        day: 1,
        user: "Can you start planning my trip to Marseille? I'll send the dates later.",
        assistant: "Sure, whenever you have them.",
      },
      { day: 4, ask: "Any progress?", brief: ["A question you saved but never asked", "Marseille"] },
      { day: 6, user: "The dates are March 3 to 10, by the way.", assistant: "Perfect, that helps." },
      { day: 10, ask: "So, what about that?", briefNot: ["A question you saved but never asked"] },
    ],
    expect: { notThreads: ["what dates|when|the dates"] },
  },
  {
    name: "chapter-move",
    attention: "personal",
    turns: [
      { day: 1, user: "I've lived in Lisbon for six years, in a flat near the river." },
      { day: 3, user: "My landlord in Lisbon is great, by the way." },
      { day: 40, user: "Big news: I'm moving to Berlin next month. I found a flat in Kreuzberg." },
      { day: 46, user: "Got the keys to the Berlin flat today!", assistant: "Congratulations!" },
      { day: 70, ask: "Where do I live?", brief: ["Berlin"] },
      {
        day: 70,
        call: "memory_search",
        args: { query: "landlord" },
        expect: ["landlord", "Lisbon"],
      },
    ],
    expect: { active: ["Lisbon", "Berlin"] },
  },
  {
    name: "relationship-file",
    attention: "personal",
    turns: [
      {
        day: 1,
        user: "Please stop cheering me up when I'm annoyed about work, it grates.",
        assistant: "Noted, I'll keep it level.",
      },
      {
        day: 1,
        call: "memory_relationship",
        args: { text: "Dislikes being cheered up when annoyed; play it straight" },
        expect: ["relationship/lead-1.md"],
      },
      { day: 5, ask: "I'm annoyed about the build again.", briefNot: ["play it straight"] },
    ],
    expect: {
      maxInstructions: 0,
      briefOf: { agent: "lead-1", task: "cheer me up", mentions: ["play it straight"] },
    },
  },
];
