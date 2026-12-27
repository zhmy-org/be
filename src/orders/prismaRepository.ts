import { PrismaClient } from '@prisma/client';
import type { OrderRepository } from './repository.js';
import {
  ORDER_STATUSES,
  type CreateOrderInput,
  type ListOrdersFilter,
  type OrderCounts,
  type OrderRecord,
  type OrderStatus,
} from './types.js';

function mapOrder(row: {
  id: string;
  orderNumber: string;
  status: OrderStatus;
  userId: string | null;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  shippingAddress: string;
  customerNote: string;
  currency: string;
  totalRsd: number;
  trackingCode: string | null;
  createdAt: Date;
  updatedAt: Date;
  items: Array<{
    id: string;
    title: string;
    subtitle: string;
    mode: string;
    frameSizeLabel: string;
    woodFinishLabel: string;
    materialLabel: string;
    dimensionsMm: string;
    priceRsd: number;
    mapConfigJson: string;
  }>;
  statusEvents: Array<{
    id: string;
    fromStatus: OrderStatus | null;
    toStatus: OrderStatus;
    actorEmail: string;
    note: string;
    createdAt: Date;
  }>;
}): OrderRecord {
  return {
    id: row.id,
    orderNumber: row.orderNumber,
    status: row.status,
    userId: row.userId,
    customerName: row.customerName,
    customerEmail: row.customerEmail,
    customerPhone: row.customerPhone,
    shippingAddress: row.shippingAddress,
    customerNote: row.customerNote,
    currency: row.currency === 'EUR' ? 'EUR' : 'RSD',
    totalRsd: row.totalRsd,
    trackingCode: row.trackingCode,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    items: row.items.map((item) => ({
      id: item.id,
      title: item.title,
      subtitle: item.subtitle,
      mode: item.mode,
      frameSizeLabel: item.frameSizeLabel,
      woodFinishLabel: item.woodFinishLabel,
      materialLabel: item.materialLabel,
      dimensionsMm: item.dimensionsMm,
      priceRsd: item.priceRsd,
      mapConfig: JSON.parse(item.mapConfigJson) as Record<string, unknown>,
    })),
    statusEvents: row.statusEvents.map((ev) => ({
      id: ev.id,
      fromStatus: ev.fromStatus,
      toStatus: ev.toStatus,
      actorEmail: ev.actorEmail,
      note: ev.note,
      createdAt: ev.createdAt.toISOString(),
    })),
  };
}

export class PrismaOrderRepository implements OrderRepository {
  private readonly prisma: PrismaClient;

  constructor(databaseUrl?: string) {
    this.prisma = databaseUrl
      ? new PrismaClient({ datasources: { db: { url: databaseUrl } } })
      : new PrismaClient();
  }

  async createOrder(input: CreateOrderInput): Promise<OrderRecord> {
    const year = new Date().getUTCFullYear();
    const count = await this.prisma.order.count();
    const orderNumber = `ZMI-${year}-${String(count + 1).padStart(4, '0')}`;
    const totalRsd = input.items.reduce((sum, item) => sum + item.priceRsd, 0);

    const created = await this.prisma.order.create({
      data: {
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
        items: {
          create: input.items.map((item) => ({
            title: item.title,
            subtitle: item.subtitle,
            mode: item.mode,
            frameSizeLabel: item.frameSizeLabel,
            woodFinishLabel: item.woodFinishLabel,
            materialLabel: item.materialLabel,
            dimensionsMm: item.dimensionsMm,
            priceRsd: item.priceRsd,
            mapConfigJson: JSON.stringify(item.mapConfig),
          })),
        },
        statusEvents: {
          create: {
            fromStatus: null,
            toStatus: 'NEW',
            actorEmail: input.customerEmail,
            note: 'Order submitted via storefront',
          },
        },
      },
      include: { items: true, statusEvents: { orderBy: { createdAt: 'asc' } } },
    });

    return mapOrder(created);
  }

  async listOrders(filter: ListOrdersFilter = {}): Promise<OrderRecord[]> {
    const q = filter.q?.trim();
    const rows = await this.prisma.order.findMany({
      where: {
        ...(filter.status ? { status: filter.status } : {}),
        ...(q
          ? {
              OR: [
                { orderNumber: { contains: q, mode: 'insensitive' } },
                { customerName: { contains: q, mode: 'insensitive' } },
                { customerEmail: { contains: q, mode: 'insensitive' } },
                { customerPhone: { contains: q, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      orderBy: { createdAt: 'desc' },
      include: { items: true, statusEvents: { orderBy: { createdAt: 'asc' } } },
    });
    return rows.map(mapOrder);
  }

  async findOrderById(id: string): Promise<OrderRecord | null> {
    const row = await this.prisma.order.findUnique({
      where: { id },
      include: { items: true, statusEvents: { orderBy: { createdAt: 'asc' } } },
    });
    return row ? mapOrder(row) : null;
  }

  async transitionOrderStatus(params: {
    id: string;
    toStatus: OrderStatus;
    actorEmail: string;
    note?: string;
    trackingCode?: string;
  }): Promise<OrderRecord | null> {
    const existing = await this.prisma.order.findUnique({ where: { id: params.id } });
    if (!existing) return null;

    const updated = await this.prisma.order.update({
      where: { id: params.id },
      data: {
        status: params.toStatus,
        ...(params.trackingCode !== undefined && params.trackingCode.trim()
          ? { trackingCode: params.trackingCode.trim() }
          : {}),
        statusEvents: {
          create: {
            fromStatus: existing.status,
            toStatus: params.toStatus,
            actorEmail: params.actorEmail,
            note: params.note?.trim() ?? '',
          },
        },
      },
      include: { items: true, statusEvents: { orderBy: { createdAt: 'asc' } } },
    });
    return mapOrder(updated);
  }

  async getOrderCounts(): Promise<OrderCounts> {
    const grouped = await this.prisma.order.groupBy({
      by: ['status'],
      _count: { status: true },
    });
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
    for (const g of grouped) {
      if (ORDER_STATUSES.includes(g.status)) {
        counts[g.status] = g._count.status;
        counts.ALL += g._count.status;
      }
    }
    return counts;
  }

  async close(): Promise<void> {
    await this.prisma.$disconnect();
  }
}
