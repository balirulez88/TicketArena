-- Email confirmation (ticket 85) brings the Identity service's first integration event, so its schema
-- gets the outbox, outbox history and processed_messages every service owns (ADR 0009, ADR 0022), and
-- the confirmation tokens: only a token's SHA-256 is stored, and it is usable once until it expires.

-- CreateEnum
CREATE TYPE "identity"."OutboxStatus" AS ENUM ('PENDING', 'PUBLISHED', 'FAILED');

-- CreateTable
CREATE TABLE "identity"."outbox_events" (
    "id" UUID NOT NULL,
    "aggregateType" TEXT NOT NULL,
    "aggregateId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "identity"."OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMP(3),
    "permanentFailures" INTEGER NOT NULL DEFAULT 0,
    "failedAt" TIMESTAMPTZ(3),

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id"),
    -- A row is FAILED exactly when it records when it failed.
    CONSTRAINT "outbox_events_failed_at_check"
        CHECK (("status" = 'FAILED') = ("failedAt" IS NOT NULL))
);

-- CreateTable
CREATE TABLE "identity"."outbox_event_history" (
    "id" BIGSERIAL NOT NULL,
    "outboxId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "fromStatus" TEXT,
    "toStatus" TEXT,
    "attempt" INTEGER NOT NULL,
    "error" TEXT,
    "operator" TEXT,
    "reason" TEXT,
    "at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "outbox_event_history_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "outbox_event_history_kind_check"
        CHECK ("kind" IN ('PUBLISH_FAILED', 'STATUS_CHANGED')),
    -- A status change names both ends; a publish failure names neither and carries its error.
    CONSTRAINT "outbox_event_history_status_check" CHECK (
        ("kind" = 'STATUS_CHANGED' AND "fromStatus" IN ('PENDING', 'PUBLISHED', 'FAILED')
            AND "toStatus" IN ('PENDING', 'PUBLISHED', 'FAILED'))
        OR ("kind" = 'PUBLISH_FAILED' AND "fromStatus" IS NULL AND "toStatus" IS NULL
            AND "error" IS NOT NULL))
);

-- CreateTable
CREATE TABLE "identity"."processed_messages" (
    "consumer" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "streamSeq" BIGINT NOT NULL,
    "processedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_messages_pkey" PRIMARY KEY ("consumer","messageId")
);

-- CreateTable
CREATE TABLE "identity"."email_verification_tokens" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "usedAt" TIMESTAMPTZ(3),
    "invalidatedAt" TIMESTAMPTZ(3),

    CONSTRAINT "email_verification_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "outbox_events_status_createdAt_idx" ON "identity"."outbox_events"("status", "createdAt");

-- CreateIndex
CREATE INDEX "outbox_events_aggregateType_aggregateId_idx" ON "identity"."outbox_events"("aggregateType", "aggregateId");

-- CreateIndex
CREATE INDEX "outbox_events_createdAt_id_idx" ON "identity"."outbox_events"("createdAt", "id");

-- CreateIndex
CREATE INDEX "outbox_event_history_outboxId_id_idx" ON "identity"."outbox_event_history"("outboxId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "email_verification_tokens_tokenHash_key" ON "identity"."email_verification_tokens"("tokenHash");

-- CreateIndex
CREATE INDEX "email_verification_tokens_userId_idx" ON "identity"."email_verification_tokens"("userId");

-- AddForeignKey
ALTER TABLE "identity"."outbox_event_history" ADD CONSTRAINT "outbox_event_history_outboxId_fkey" FOREIGN KEY ("outboxId") REFERENCES "identity"."outbox_events"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "identity"."email_verification_tokens" ADD CONSTRAINT "email_verification_tokens_userId_fkey" FOREIGN KEY ("userId") REFERENCES "identity"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
