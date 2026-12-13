import type { EventCategory, PrismaClient } from "./index";

interface SectionPlan {
  readonly name: string;
  readonly priceMinor: number;
  readonly rows: readonly string[];
  readonly seatsPerRow: number;
}

interface VenuePlan {
  readonly name: string;
  readonly city: string;
  /** IANA name; the venue's event times are shown in it (ADR 0031). */
  readonly timeZone: string;
  readonly sections: readonly SectionPlan[];
}

interface EventPlan {
  readonly name: string;
  readonly venue: string;
  readonly category: EventCategory;
  /** Days from the seeding instant until the on-sale opens; negative means already on sale. */
  readonly onSaleInDays: number;
  /** Days from the seeding instant until the event starts; always after its queue closes. */
  readonly startsInDays: number;
  readonly demo: boolean;
}

const VENUES: readonly VenuePlan[] = [
  {
    name: "Arena Central",
    city: "Budapest",
    timeZone: "Europe/Budapest",
    sections: [
      { name: "Floor", priceMinor: 12_500, rows: ["A", "B", "C"], seatsPerRow: 10 },
      { name: "Balcony", priceMinor: 6_500, rows: ["D", "E"], seatsPerRow: 10 },
    ],
  },
  {
    name: "Riverside Theatre",
    city: "Budapest",
    timeZone: "Europe/Budapest",
    sections: [{ name: "Stalls", priceMinor: 8_000, rows: ["A", "B"], seatsPerRow: 8 }],
  },
  {
    name: "Ringstrasse Hall",
    city: "Vienna",
    timeZone: "Europe/Vienna",
    sections: [{ name: "Parterre", priceMinor: 9_000, rows: ["A", "B"], seatsPerRow: 8 }],
  },
  {
    name: "Thames Pavilion",
    city: "London",
    timeZone: "Europe/London",
    sections: [{ name: "Stalls", priceMinor: 7_500, rows: ["A", "B"], seatsPerRow: 8 }],
  },
];

// The demo event is on sale (and its queue closed) from seeding: holdSeats refuses before onSaleAt,
// and the demo (run race, holds) must work at once. The other events stay upcoming. Every event
// starts in the future, after its queue closes, so holds are never refused for a started event.
// Several categories, cities, time zones and dates, so the event list's filters have work to do.
const EVENTS: readonly EventPlan[] = [
  {
    name: "Demo Race",
    venue: "Arena Central",
    category: "SPORT",
    onSaleInDays: -1,
    startsInDays: 60,
    demo: true,
  },
  {
    name: "Midnight Symphony",
    venue: "Arena Central",
    category: "CONCERT",
    onSaleInDays: 14,
    startsInDays: 45,
    demo: false,
  },
  {
    name: "Riverside Jazz Night",
    venue: "Riverside Theatre",
    category: "CONCERT",
    onSaleInDays: 30,
    startsInDays: 75,
    demo: false,
  },
  {
    name: "Hamlet by the River",
    venue: "Riverside Theatre",
    category: "THEATRE",
    onSaleInDays: 7,
    startsInDays: 21,
    demo: false,
  },
  {
    name: "Vienna Waltz Gala",
    venue: "Ringstrasse Hall",
    category: "CONCERT",
    onSaleInDays: 10,
    startsInDays: 35,
    demo: false,
  },
  {
    name: "Thames Derby Live",
    venue: "Thames Pavilion",
    category: "SPORT",
    onSaleInDays: 3,
    startsInDays: 14,
    demo: false,
  },
  {
    name: "London Comedy Night",
    venue: "Thames Pavilion",
    category: "OTHER",
    onSaleInDays: 20,
    startsInDays: 50,
    demo: false,
  },
];

const DAY_MS = 86_400_000;
const QUEUE_LEAD_MS = 5 * 60_000;
const QUEUE_WINDOW_MS = 60 * 60_000;

/**
 * Creates the demo catalog. Every write is keyed on a natural unique key and never updates an
 * existing row, so re-running neither duplicates data nor resets seat state or shifted dates.
 */
export async function seedCatalog(prisma: PrismaClient, now: Date): Promise<void> {
  for (const plan of VENUES) {
    // INSERT … ON CONFLICT DO NOTHING everywhere: Prisma's upsert is a check-then-write that
    // still loses the race between concurrent seed runs on a unique key.
    await prisma.venue.createMany({
      data: [{ name: plan.name, city: plan.city, timeZone: plan.timeZone }],
      skipDuplicates: true,
    });
    const venue = await prisma.venue.findUniqueOrThrow({ where: { name: plan.name } });
    for (const sectionPlan of plan.sections) {
      await prisma.section.createMany({
        data: [{ venueId: venue.id, name: sectionPlan.name, priceMinor: sectionPlan.priceMinor }],
        skipDuplicates: true,
      });
      const section = await prisma.section.findUniqueOrThrow({
        where: { venueId_name: { venueId: venue.id, name: sectionPlan.name } },
      });
      await prisma.row.createMany({
        data: sectionPlan.rows.map((label) => ({ sectionId: section.id, label })),
        skipDuplicates: true,
      });
    }
  }

  for (const plan of EVENTS) {
    const venue = await prisma.venue.findUniqueOrThrow({ where: { name: plan.venue } });
    const onSaleAt = new Date(now.getTime() + plan.onSaleInDays * DAY_MS);
    await prisma.event.createMany({
      data: [
        {
          venueId: venue.id,
          name: plan.name,
          // Whole days from the seeding instant: a UTC instant; the venue's zone only affects display.
          startsAt: new Date(now.getTime() + plan.startsInDays * DAY_MS),
          category: plan.category,
          onSaleAt,
          queueOpensAt: new Date(onSaleAt.getTime() - QUEUE_LEAD_MS),
          queueClosesAt: new Date(onSaleAt.getTime() + QUEUE_WINDOW_MS),
          demo: plan.demo,
        },
      ],
      skipDuplicates: true,
    });
    const event = await prisma.event.findUniqueOrThrow({ where: { name: plan.name } });
    const rows = await prisma.row.findMany({
      where: { section: { venueId: venue.id } },
      include: { section: true },
    });
    // Scoped to this venue's sections: section names may repeat across venues.
    const seatsPerRow = new Map(
      (VENUES.find((v) => v.name === plan.venue)?.sections ?? []).map((section) => [
        section.name,
        section.seatsPerRow,
      ]),
    );
    // skipDuplicates keeps the (event, row, number) unique key the sole arbiter of existence.
    await prisma.seat.createMany({
      data: rows.flatMap((row) =>
        Array.from({ length: seatsPerRow.get(row.section.name) ?? 0 }, (_, index) => ({
          eventId: event.id,
          rowId: row.id,
          number: index + 1,
        })),
      ),
      skipDuplicates: true,
    });
  }
}
