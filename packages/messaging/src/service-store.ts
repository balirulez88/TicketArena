import type { TransactionClient } from "@ticketarena/db";

/**
 * Each service owns its outbox and its `processed_messages` in its own schema (ADR 0009). The
 * relay and the consumer runner are shared code, so they reach those tables only through this
 * binding; nothing else in them knows which schema they run against.
 */
export type ServiceName = "booking" | "payment" | "notification" | "identity";

export interface OutboxRowInput {
  readonly id: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly eventType: string;
  readonly payload: object;
}

export interface ProcessedMessageInput {
  readonly consumer: string;
  readonly messageId: string;
  readonly streamSeq: bigint;
}

export interface ServiceStore {
  /** Schema-qualified outbox table for the relay's raw claim query; a constant, never input. */
  readonly outboxTable: string;
  /** Schema-qualified append-only history of the outbox rows (ADR 0022); a constant too. */
  readonly historyTable: string;
  /** Schema-qualified consumer checkpoint (`processed_messages`); a constant too. */
  readonly processedTable: string;
  insertOutbox(tx: TransactionClient, row: OutboxRowInput): Promise<void>;
  markPublished(tx: TransactionClient, id: string): Promise<void>;
  recordPublishFailure(tx: TransactionClient, id: string, error: string): Promise<void>;
  insertProcessed(tx: TransactionClient, row: ProcessedMessageInput): Promise<void>;
  /** `createdAt` of the oldest PENDING outbox row, or null when none is PENDING. */
  oldestPendingCreatedAt(db: TransactionClient): Promise<Date | null>;
}

const bookingStore: ServiceStore = {
  outboxTable: '"public"."outbox_events"',
  historyTable: '"public"."outbox_event_history"',
  processedTable: '"public"."processed_messages"',
  async insertOutbox(tx, data) {
    await tx.outboxEvent.create({ data });
  },
  async markPublished(tx, id) {
    await tx.outboxEvent.update({
      where: { id },
      data: { status: "PUBLISHED", publishedAt: new Date() },
    });
  },
  async recordPublishFailure(tx, id, error) {
    await tx.outboxEvent.update({
      where: { id },
      data: { attempts: { increment: 1 }, lastError: error },
    });
  },
  async insertProcessed(tx, data) {
    await tx.processedMessage.create({ data });
  },
  async oldestPendingCreatedAt(db) {
    const oldest = await db.outboxEvent.findFirst({
      where: { status: "PENDING" },
      orderBy: { createdAt: "asc" },
      select: { createdAt: true },
    });
    return oldest?.createdAt ?? null;
  },
};

const paymentStore: ServiceStore = {
  outboxTable: '"payment"."outbox_events"',
  historyTable: '"payment"."outbox_event_history"',
  processedTable: '"payment"."processed_messages"',
  async insertOutbox(tx, data) {
    await tx.paymentOutboxEvent.create({ data });
  },
  async markPublished(tx, id) {
    await tx.paymentOutboxEvent.update({
      where: { id },
      data: { status: "PUBLISHED", publishedAt: new Date() },
    });
  },
  async recordPublishFailure(tx, id, error) {
    await tx.paymentOutboxEvent.update({
      where: { id },
      data: { attempts: { increment: 1 }, lastError: error },
    });
  },
  async insertProcessed(tx, data) {
    await tx.paymentProcessedMessage.create({ data });
  },
  async oldestPendingCreatedAt(db) {
    const oldest = await db.paymentOutboxEvent.findFirst({
      where: { status: "PENDING" },
      orderBy: { createdAt: "asc" },
      select: { createdAt: true },
    });
    return oldest?.createdAt ?? null;
  },
};

const notificationStore: ServiceStore = {
  outboxTable: '"notification"."outbox_events"',
  historyTable: '"notification"."outbox_event_history"',
  processedTable: '"notification"."processed_messages"',
  async insertOutbox(tx, data) {
    await tx.notificationOutboxEvent.create({ data });
  },
  async markPublished(tx, id) {
    await tx.notificationOutboxEvent.update({
      where: { id },
      data: { status: "PUBLISHED", publishedAt: new Date() },
    });
  },
  async recordPublishFailure(tx, id, error) {
    await tx.notificationOutboxEvent.update({
      where: { id },
      data: { attempts: { increment: 1 }, lastError: error },
    });
  },
  async insertProcessed(tx, data) {
    await tx.notificationProcessedMessage.create({ data });
  },
  async oldestPendingCreatedAt(db) {
    const oldest = await db.notificationOutboxEvent.findFirst({
      where: { status: "PENDING" },
      orderBy: { createdAt: "asc" },
      select: { createdAt: true },
    });
    return oldest?.createdAt ?? null;
  },
};

const identityStore: ServiceStore = {
  outboxTable: '"identity"."outbox_events"',
  historyTable: '"identity"."outbox_event_history"',
  processedTable: '"identity"."processed_messages"',
  async insertOutbox(tx, data) {
    await tx.identityOutboxEvent.create({ data });
  },
  async markPublished(tx, id) {
    await tx.identityOutboxEvent.update({
      where: { id },
      data: { status: "PUBLISHED", publishedAt: new Date() },
    });
  },
  async recordPublishFailure(tx, id, error) {
    await tx.identityOutboxEvent.update({
      where: { id },
      data: { attempts: { increment: 1 }, lastError: error },
    });
  },
  async insertProcessed(tx, data) {
    await tx.identityProcessedMessage.create({ data });
  },
  async oldestPendingCreatedAt(db) {
    const oldest = await db.identityOutboxEvent.findFirst({
      where: { status: "PENDING" },
      orderBy: { createdAt: "asc" },
      select: { createdAt: true },
    });
    return oldest?.createdAt ?? null;
  },
};

const stores: Record<ServiceName, ServiceStore> = {
  booking: bookingStore,
  payment: paymentStore,
  notification: notificationStore,
  identity: identityStore,
};

export function serviceStore(service: ServiceName): ServiceStore {
  return stores[service];
}
