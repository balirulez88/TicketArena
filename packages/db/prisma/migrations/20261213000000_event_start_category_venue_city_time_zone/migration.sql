-- Events get a start (an instant, stored in UTC) and a category; venues get a city and an IANA time
-- zone in which their events' times are shown (ADR 0031). All four are required, so the rows that
-- already exist are filled first and the defaults are dropped after: a new row must name them.
-- The fill is a placeholder for catalogs seeded before this change (the seed never updates an
-- existing row): a city and zone that are valid, and a start 30 days after the later of now and the
-- on-sale, so it is in the future and after the sale.

-- CreateEnum
CREATE TYPE "EventCategory" AS ENUM ('CONCERT', 'THEATRE', 'SPORT', 'OTHER');

-- AlterTable
ALTER TABLE "venues" ADD COLUMN "city" TEXT NOT NULL DEFAULT 'Budapest',
ADD COLUMN "timeZone" TEXT NOT NULL DEFAULT 'Europe/Budapest';

ALTER TABLE "venues" ALTER COLUMN "city" DROP DEFAULT,
ALTER COLUMN "timeZone" DROP DEFAULT;

-- AlterTable
ALTER TABLE "events" ADD COLUMN "category" "EventCategory" NOT NULL DEFAULT 'OTHER',
ADD COLUMN "startsAt" TIMESTAMPTZ(3);

UPDATE "events" SET "startsAt" = GREATEST(now(), "onSaleAt", "queueClosesAt") + interval '30 days';

ALTER TABLE "events" ALTER COLUMN "startsAt" SET NOT NULL,
ALTER COLUMN "category" DROP DEFAULT;
