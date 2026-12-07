import assert from "node:assert/strict";
import { test } from "node:test";
import express from "express";
import request from "supertest";
import { createOrderRouter } from "../src/orderRouter.js";
import { OrderService } from "../src/orderService.js";
import type { Order } from "../src/order.js";
import type { OrderRepository } from "../src/orderRepository.js";

const stored: Order = {
  id: "7f9c2a52-3c1e-4c4b-9a43-1d2a5f0e8b10",
  productCode: "BOOK-01",
  quantity: 2,
  createdAt: "2026-12-04T10:00:00.000Z",
};

function makeApp() {
  const lookups: string[] = [];
  const repository: OrderRepository = {
    async createOrReplay(order) {
      return { order, replayed: false };
    },
    async findById() {
      return undefined;
    },
    async findByIdempotencyKey(key) {
      lookups.push(key);
      return key === "known-key" ? stored : undefined;
    },
  };
  const app = express();
  app.use("/api/orders", createOrderRouter(new OrderService(repository)));
  return { app, lookups };
}

test("lookup by idempotency key returns the matching order in a list", async () => {
  const { app } = makeApp();
  const response = await request(app)
    .get("/api/orders?idempotencyKey=known-key")
    .expect(200);
  assert.deepEqual(response.body, { data: [stored] });
});

test("lookup with no matching order returns an empty list", async () => {
  const { app } = makeApp();
  const response = await request(app)
    .get("/api/orders?idempotencyKey=unknown-key")
    .expect(200);
  assert.deepEqual(response.body, { data: [] });
});

test("lookup rejects a missing, invalid, or repeated key without querying storage", async () => {
  const { app, lookups } = makeApp();
  for (const path of [
    "/api/orders",
    "/api/orders?idempotencyKey=",
    "/api/orders?idempotencyKey=bad%20key",
    "/api/orders?idempotencyKey=a&idempotencyKey=b",
  ]) {
    const response = await request(app).get(path).expect(400);
    assert.equal(response.body.error.code, "INVALID_IDEMPOTENCY_KEY", path);
  }
  assert.deepEqual(lookups, []);
});
