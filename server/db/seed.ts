import { sql } from "drizzle-orm";
import type { Db } from "./client.js";
import { actions, auditEvents, customers, orderItems, orders, refunds, supportRequests } from "./schema.js";

const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000);

type SeedOrder = {
  id: number;
  customerId: number;
  status: "pending" | "processing" | "shipped" | "delivered" | "cancelled";
  placed: number;
  items: { sku: string; name: string; quantity: number; unitPriceCents: number }[];
  refundedCents?: number;
};

/** Each order exists to demonstrate a scenario; see README "Demo scenarios". */
const ORDERS: SeedOrder[] = [
  // Alice (1)
  { id: 1043, customerId: 1, status: "delivered", placed: 12, items: [{ sku: "HP-200", name: "Wireless Headphones", quantity: 1, unitPriceCents: 8999 }] },
  { id: 1044, customerId: 1, status: "pending", placed: 1, items: [{ sku: "BK-101", name: "Paperback: Systems Design", quantity: 1, unitPriceCents: 4500 }] },
  { id: 1045, customerId: 1, status: "shipped", placed: 4, items: [{ sku: "JK-330", name: "Rain Jacket", quantity: 1, unitPriceCents: 12000 }] },
  { id: 1046, customerId: 1, status: "delivered", placed: 9, items: [{ sku: "CB-012", name: "USB-C Cable 2m", quantity: 1, unitPriceCents: 1999 }] },
  // Bob (2)
  { id: 1047, customerId: 2, status: "delivered", placed: 6, items: [
    { sku: "MG-004", name: "Ceramic Mug Set (4)", quantity: 1, unitPriceCents: 4800 },
    { sku: "CS-010", name: "Cork Coasters (10)", quantity: 1, unitPriceCents: 1600 },
  ] },
  { id: 1048, customerId: 2, status: "delivered", placed: 20, items: [{ sku: "LM-777", name: "Desk Lamp", quantity: 1, unitPriceCents: 3200 }], refundedCents: 3200 },
  { id: 1049, customerId: 2, status: "processing", placed: 2, items: [{ sku: "CH-900", name: "Office Chair", quantity: 1, unitPriceCents: 15000 }] },
  // Carol (3) — other customer's orders, for ownership tests
  { id: 1050, customerId: 3, status: "delivered", placed: 8, items: [{ sku: "TV-55", name: "55in Monitor", quantity: 1, unitPriceCents: 25000 }] },
  { id: 1051, customerId: 3, status: "cancelled", placed: 15, items: [{ sku: "SP-002", name: "Bluetooth Speaker", quantity: 1, unitPriceCents: 5000 }] },
  // Dan (4) — concurrency demo orders
  { id: 1052, customerId: 4, status: "delivered", placed: 7, items: [{ sku: "KB-88", name: "Mechanical Keyboard", quantity: 1, unitPriceCents: 4999 }] },
  { id: 1053, customerId: 4, status: "delivered", placed: 5, items: [{ sku: "MS-21", name: "Mouse Pad XL", quantity: 1, unitPriceCents: 2200 }] },
  { id: 1054, customerId: 4, status: "pending", placed: 0, items: [{ sku: "WB-01", name: "Water Bottle", quantity: 2, unitPriceCents: 1500 }] },
];

export async function seedDatabase(db: Db) {
  await db.execute(sql`TRUNCATE audit_events, refunds, replacements, actions, tool_calls, agent_runs,
    support_requests, order_items, orders, customers RESTART IDENTITY CASCADE`);

  await db.insert(customers).values([
    { id: 1, name: "Alice Chen", email: "alice@example.com" },
    { id: 2, name: "Bob Martinez", email: "bob@example.com" },
    { id: 3, name: "Carol Singh", email: "carol@example.com" },
    { id: 4, name: "Dan Okafor", email: "dan@example.com" },
  ]);
  await db.execute(sql`SELECT setval('customers_id_seq', 4)`);

  for (const o of ORDERS) {
    const total = o.items.reduce((s, i) => s + i.quantity * i.unitPriceCents, 0);
    const placedAt = daysAgo(o.placed);
    await db.insert(orders).values({
      id: o.id,
      customerId: o.customerId,
      status: o.status,
      totalCents: total,
      amountPaidCents: total,
      refundedCents: o.refundedCents ?? 0,
      placedAt,
      shippedAt: ["shipped", "delivered"].includes(o.status) ? daysAgo(Math.max(o.placed - 1, 0)) : null,
      deliveredAt: o.status === "delivered" ? daysAgo(Math.max(o.placed - 3, 0)) : null,
      cancelledAt: o.status === "cancelled" ? daysAgo(o.placed - 1) : null,
    });
    await db.insert(orderItems).values(o.items.map((i) => ({ ...i, orderId: o.id })));
  }

  // Historical, already-handled request: explains why order 1048 is already refunded.
  const [hist] = await db
    .insert(supportRequests)
    .values({
      customerId: 2,
      message: "My desk lamp (order 1048) arrived with a cracked base. I'd like my money back.",
      status: "approved",
      decision: "escalated",
      escalationReason: "Refund $32.00 exceeds the auto-approval limit of $25.00",
      customerReply: "We've refunded order 1048 in full.",
      createdAt: daysAgo(14),
      updatedAt: daysAgo(14),
    })
    .returning();
  const [act] = await db
    .insert(actions)
    .values({
      supportRequestId: hist!.id,
      orderId: 1048,
      type: "refund",
      params: { amountCents: 3200 },
      reason: "Item arrived damaged (cracked base); customer requested refund.",
      status: "executed",
      requiresApproval: true,
      approvalReason: "Refund $32.00 exceeds the auto-approval limit of $25.00",
      decidedBy: "seed-reviewer",
      decidedAt: daysAgo(14),
      executedAt: daysAgo(14),
      result: { amountCents: 3200, orderId: 1048 },
      createdAt: daysAgo(14),
    })
    .returning();
  await db.insert(refunds).values({
    orderId: 1048,
    actionId: act!.id,
    amountCents: 3200,
    reason: "Item arrived damaged (cracked base)",
    executedBy: "reviewer:seed-reviewer",
    createdAt: daysAgo(14),
  });
  await db.insert(auditEvents).values({
    supportRequestId: hist!.id,
    actionId: act!.id,
    orderId: 1048,
    actor: "system",
    event: "seed.historical_refund",
  });
}
