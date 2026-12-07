import type { CreateOrderOptions, Order, OrderResult } from "./order.js";

export interface OrderRepository {
  // The implementation must enforce keyed creation atomically across callers.
  createOrReplay(
    order: Order,
    options?: CreateOrderOptions,
  ): Promise<OrderResult>;
  findById(id: string): Promise<Order | undefined>;
  findByIdempotencyKey(key: string): Promise<Order | undefined>;
}
