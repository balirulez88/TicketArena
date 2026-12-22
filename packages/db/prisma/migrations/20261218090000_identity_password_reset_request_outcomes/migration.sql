-- Password reset (ticket 88): a reset request is decided as of the time it was made. `passwordChangedAt`
-- is set by every reset and password change (null until the first), so a request made before it issues
-- no link; a request's link-less outcome is recorded once, keyed by its event id, so no later delivery
-- decides it again (ADR 0033).

-- AlterTable
ALTER TABLE "identity"."users" ADD COLUMN "passwordChangedAt" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "identity"."password_reset_request_outcomes" (
    "requestId" UUID NOT NULL,
    "outcome" TEXT NOT NULL,
    "decidedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "password_reset_request_outcomes_pkey" PRIMARY KEY ("requestId"),
    CONSTRAINT "password_reset_request_outcomes_outcome_check"
        CHECK ("outcome" IN ('no_account', 'password_changed', 'expired'))
);

-- CreateIndex
CREATE INDEX "password_reset_request_outcomes_decidedAt_idx" ON "identity"."password_reset_request_outcomes"("decidedAt");
