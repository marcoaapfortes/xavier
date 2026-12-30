import type { Kind } from "../core/types.js";

export interface ProbeFact {
  content: string;
  /** Default the subject's own file. */
  path?: string;
  kind?: Kind;
}

export interface ProbeQuery {
  q: string;
  /** Text of the fact that answers it. */
  want: string;
  /** What the query tests, for the per-type breakdown. */
  type: "keyword" | "stem" | "partial" | "page" | "paraphrase";
}

export interface Probe {
  name: string;
  facts: ProbeFact[];
  queries: ProbeQuery[];
  /** Questions memory has no answer to: every result is noise. */
  unanswerable?: string[];
}

const FRIENDS = [
  "joao",
  "sofia",
  "pedro",
  "lucas",
  "beatriz",
  "miguel",
  "carla",
  "rui",
  "helena",
  "diogo",
  "marta",
  "tiago",
];

const FRIEND_FACTS = [
  "works as an accountant in Coimbra",
  "has a cat named Mimi",
  "plays football on Sundays",
  "is training for a triathlon",
  "drives a Volkswagen Golf",
  "is learning Italian at night school",
  "loves sushi and ramen",
  "has two sons in primary school",
  "is afraid of heights",
  "drinks green tea instead of coffee",
  "visited Brazil last summer",
  "collects vinyl records",
  "is allergic to peanuts",
  "works night shifts at the hospital",
  "bought a flat in Braga",
  "watches horror series on Netflix",
  "keeps money in a Millennium BCP account",
  "takes the train to Porto every Friday",
];

function distractors(): ProbeFact[] {
  const out: ProbeFact[] = [];
  FRIENDS.forEach((name, i) => {
    const who = name.charAt(0).toUpperCase() + name.slice(1);
    for (let j = 0; j < 6; j++) {
      out.push({
        content: `${who} ${FRIEND_FACTS[(i * 5 + j * 3) % FRIEND_FACTS.length]}`,
        path: `people/${i % 2 ? "colleague" : "friend"}-${name}.md`,
      });
    }
  });
  const topics: [string, string[]][] = [
    [
      "recipes",
      [
        "Makes lentil soup on Mondays",
        "Bakes sourdough bread at weekends",
        "Has a recipe for pastel de nata from a grandmother",
        "Avoids deep-frying at home",
        "Cooks risotto for guests",
      ],
    ],
    [
      "garden",
      [
        "Grows tomatoes and basil on the balcony",
        "Waters the plants every second day",
        "Wants a lemon tree",
        "Composts kitchen scraps",
      ],
    ],
    [
      "house",
      [
        "The building's lift breaks often",
        "Neighbours upstairs are noisy",
        "Internet provider is MEO with 1 Gbps fibre",
        "Recycling is collected on Wednesdays",
        "The flat has two bedrooms",
      ],
    ],
    [
      "work",
      [
        "Leads the design system project",
        "Has a quarterly review in December",
        "Works from home on Mondays and Fridays",
        "Mentors two junior designers",
        "Presents at the design all-hands next month",
        "Uses Linear for tickets",
      ],
    ],
    ["reading", ["Is reading Pachinko", "Liked The Three-Body Problem", "Wants to read more poetry"]],
  ];
  for (const [topic, facts] of topics) for (const content of facts) out.push({ content, path: `topics/${topic}.md` });
  return out;
}

/** One person's memory: work, home, partner, dog, family, money, health, travel. */
export const PROFILE_PROBE: Probe = {
  name: "profile",
  facts: [
    { content: "Works as a product designer at Figma", kind: "attribute" },
    { content: "Lives in Lisbon, in the Alfama neighbourhood", kind: "attribute" },
    { content: "Has been vegetarian since 2019", kind: "preference" },
    { content: "Is allergic to penicillin", kind: "attribute" },
    { content: "Prefers short, direct answers", kind: "preference" },
    { content: "Drives a 2018 Toyota Corolla", kind: "attribute" },
    { content: "Runs 5 km every Tuesday and Thursday morning", kind: "routine" },
    { content: "Is learning Japanese on Duolingo", kind: "goal" },
    { content: "Wants to run a half marathon in spring 2027", kind: "goal" },
    { content: "Is saving for a flat in Porto", kind: "goal" },
    { content: "Drinks oat milk flat whites", kind: "preference" },
    { content: "Hates horror movies", kind: "preference" },
    { content: "Plays the saxophone in a community jazz band", kind: "attribute" },
    { content: "Sleeps badly when stressed about deadlines", kind: "state" },
    { content: "Uses a MacBook Pro for work and an old ThinkPad at home", kind: "attribute" },
    { content: "Is renovating the kitchen", kind: "state" },
    { content: "Birthday is on 14 March", kind: "attribute" },
    { content: "Maria works as a pediatric nurse", path: "people/partner-maria.md", kind: "attribute" },
    { content: "Maria is allergic to cats", path: "people/partner-maria.md", kind: "attribute" },
    { content: "Maria loves Thai food", path: "people/partner-maria.md", kind: "preference" },
    { content: "Rex is a three-year-old Border Collie", path: "people/dog-rex.md", kind: "attribute" },
    { content: "Rex is afraid of fireworks", path: "people/dog-rex.md", kind: "attribute" },
    { content: "Rex eats grain-free kibble", path: "people/dog-rex.md", kind: "attribute" },
    { content: "Ines lives in Berlin and works in fintech", path: "people/sister-ines.md", kind: "attribute" },
    { content: "Ines has twin daughters", path: "people/sister-ines.md", kind: "relationship" },
    { content: "Tom expects weekly status reports on Fridays", path: "people/boss-tom.md", kind: "attribute" },
    { content: "Pays rent of 1,200 euros on the first of the month", path: "topics/finance.md", kind: "routine" },
    { content: "Keeps savings in a Revolut account", path: "topics/finance.md", kind: "attribute" },
    { content: "Sees a physiotherapist for a knee injury", path: "topics/health.md", kind: "state" },
    { content: "Takes vitamin D in winter", path: "topics/health.md", kind: "routine" },
    { content: "Visited Kyoto in April 2025 and loved the temples", path: "topics/travel.md", kind: "episode" },
    { content: "Prefers window seats on flights", path: "topics/travel.md", kind: "preference" },
    { content: "Has TAP Miles&Go frequent flyer status", path: "topics/travel.md", kind: "attribute" },
    ...distractors(),
  ],
  queries: [
    { q: "Corolla", want: "Toyota Corolla", type: "keyword" },
    { q: "Alfama", want: "Lives in Lisbon", type: "keyword" },
    { q: "fintech", want: "Ines lives in Berlin", type: "keyword" },
    { q: "is Maria ok with cats?", want: "Maria is allergic to cats", type: "keyword" },
    { q: "how much is the rent", want: "Pays rent", type: "keyword" },
    { q: "knee", want: "physiotherapist", type: "keyword" },
    { q: "frequent flyer number", want: "TAP Miles", type: "keyword" },
    { q: "boiler or kitchen work", want: "renovating the kitchen", type: "keyword" },
    { q: "half marathon training plan", want: "half marathon", type: "keyword" },
    { q: "when is my birthday", want: "Birthday is on 14 March", type: "keyword" },
    { q: "what do I do for work", want: "product designer", type: "stem" },
    { q: "where do I live", want: "Lives in Lisbon", type: "stem" },
    { q: "what instrument do I play", want: "saxophone", type: "stem" },
    { q: "what does Rex eat", want: "grain-free kibble", type: "stem" },
    { q: "home renovations", want: "renovating the kitchen", type: "stem" },
    { q: "Kyot", want: "Kyoto", type: "partial" },
    { q: "saxo", want: "saxophone", type: "partial" },
    { q: "physio", want: "physiotherapist", type: "partial" },
    { q: "Duolingo streak", want: "Japanese", type: "keyword" },
    { q: "my partner's job", want: "pediatric nurse", type: "page" },
    { q: "dinner ideas for my partner", want: "Thai food", type: "page" },
    { q: "what breed is my dog", want: "Border Collie", type: "page" },
    { q: "my sister's kids", want: "twin daughters", type: "page" },
    { q: "when does my boss want updates", want: "status reports", type: "page" },
    { q: "any food restrictions?", want: "vegetarian", type: "paraphrase" },
    { q: "medication allergies", want: "penicillin", type: "paraphrase" },
    { q: "what car do I have", want: "Toyota Corolla", type: "paraphrase" },
    { q: "exercise routine", want: "Runs 5 km", type: "paraphrase" },
    { q: "which language am I studying", want: "Japanese", type: "paraphrase" },
    { q: "usual coffee order", want: "oat milk flat whites", type: "paraphrase" },
    { q: "which bank holds my money", want: "Revolut", type: "paraphrase" },
    { q: "supplements I take", want: "vitamin D", type: "paraphrase" },
    { q: "trip to Japan", want: "Kyoto", type: "paraphrase" },
    { q: "airplane seating preference", want: "window seats", type: "paraphrase" },
    { q: "which laptop do I use", want: "MacBook Pro", type: "paraphrase" },
    { q: "buying a home", want: "saving for a flat", type: "paraphrase" },
    { q: "scary films", want: "horror movies", type: "paraphrase" },
    { q: "New Year's Eve plans with the dog", want: "afraid of fireworks", type: "paraphrase" },
  ],
  unanswerable: [
    "what's the weather tomorrow",
    "tell me a joke",
    "stock price of nvidia",
    "how do I fix a flat bike tyre",
    "who won the champions league",
    "translate good morning into German",
  ],
};
