import crypto from 'node:crypto';
import type { OrderRepository } from './repository.js';
import {
  ORDER_STATUSES,
  type CreateOrderInput,
  type ListOrdersFilter,
  type OrderCounts,
  type OrderRecord,
  type OrderStatus,
} from './types.js';

export class MemoryOrderRepository implements OrderRepository {
  private readonly orders = new Map<string, OrderRecord>();
  private seq = 1;

  async createOrder(input: CreateOrderInput): Promise<OrderRecord> {
    const id = crypto.randomUUID();
    const year = new Date().getUTCFullYear();
    const orderNumber = `ZMI-${year}-${String(this.seq++).padStart(4, '0')}`;
    const now = new Date().toISOString();
    const totalRsd = input.items.reduce((sum, item) => sum + item.priceRsd, 0);

    const record: OrderRecord = {
      id,
      orderNumber,
      status: 'NEW',
      userId: input.userId,
      customerName: input.customerName,
      customerEmail: input.customerEmail,
      customerPhone: input.customerPhone,
      shippingAddress: input.shippingAddress,
      customerNote: input.customerNote,
      currency: input.currency,
      totalRsd,
      trackingCode: null,
      createdAt: now,
      updatedAt: now,
      items: input.items.map((item) => ({
        ...item,
        id: crypto.randomUUID(),
        mapConfig: structuredClone(item.mapConfig),
      })),
      statusEvents: [
        {
          id: crypto.randomUUID(),
          fromStatus: null,
          toStatus: 'NEW',
          actorEmail: input.customerEmail,
          note: 'Order submitted via storefront',
          createdAt: now,
        },
      ],
    };

    this.orders.set(id, record);
    return structuredClone(record);
  }

  async listOrders(filter: ListOrdersFilter = {}): Promise<OrderRecord[]> {
    const q = filter.q?.trim().toLowerCase() ?? '';
    const out: OrderRecord[] = [];
    for (const order of this.orders.values()) {
      if (filter.status && order.status !== filter.status) continue;
      if (q) {
        const hay = [
          order.orderNumber,
          order.customerName,
          order.customerEmail,
          order.customerPhone,
          ...order.items.map((i) => i.title),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) continue;
      }
      out.push(structuredClone(order));
    }
    out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return out;
  }

  async findOrderById(id: string): Promise<OrderRecord | null> {
    const found = this.orders.get(id);
    return found ? structuredClone(found) : null;
  }

  async transitionOrderStatus(params: {
    id: string;
    toStatus: OrderStatus;
    actorEmail: string;
    note?: string;
    trackingCode?: string;
  }): Promise<OrderRecord | null> {
    const order = this.orders.get(params.id);
    if (!order) return null;
    const now = new Date().toISOString();
    const fromStatus = order.status;
    order.status = params.toStatus;
    order.updatedAt = now;
    if (params.trackingCode !== undefined && params.trackingCode.trim()) {
      order.trackingCode = params.trackingCode.trim();
    }
    order.statusEvents.push({
      id: crypto.randomUUID(),
      fromStatus,
      toStatus: params.toStatus,
      actorEmail: params.actorEmail,
      note: params.note?.trim() ?? '',
      createdAt: now,
    });
    return structuredClone(order);
  }

  async getOrderCounts(): Promise<OrderCounts> {
    const counts: OrderCounts = {
      ALL: 0,
      NEW: 0,
      CONFIRMED: 0,
      READY_FOR_FABRICATION: 0,
      IN_FABRICATION: 0,
      PACKED: 0,
      SHIPPED: 0,
      DELIVERED: 0,
      CANCELLED: 0,
    };
    for (const order of this.orders.values()) {
      counts.ALL++;
      if (ORDER_STATUSES.includes(order.status)) {
        counts[order.status]++;
      }
    }
    return counts;
  }
}
