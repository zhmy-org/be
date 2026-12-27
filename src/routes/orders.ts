import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth/middleware.js';
import type { OrderRepository } from '../orders/repository.js';
import { ALLOWED_ORDER_TRANSITIONS, ORDER_STATUSES, type OrderStatus } from '../orders/types.js';

const orderStatusSchema = z.enum([
  'NEW',
  'CONFIRMED',
  'READY_FOR_FABRICATION',
  'IN_FABRICATION',
  'PACKED',
  'SHIPPED',
  'DELIVERED',
  'CANCELLED',
]);

const orderItemSchema = z.object({
  title: z.string().trim().min(1).max(80),
  subtitle: z.string().trim().max(120).default(''),
  mode: z.enum(['terrain', 'city']).default('terrain'),
  frameSizeLabel: z.string().trim().min(1).max(60),
  woodFinishLabel: z.string().trim().min(1).max(60),
  materialLabel: z.string().trim().min(1).max(80),
  dimensionsMm: z.string().trim().min(1).max(80),
  priceRsd: z.number().int().min(100).max(2000000),
  mapConfig: z.record(z.string(), z.unknown()),
});

const createOrderSchema = z.object({
  customerName: z.string().trim().min(2).max(100),
  customerEmail: z.string().trim().email().max(160),
  customerPhone: z.string().trim().min(5).max(40),
  shippingAddress: z.string().trim().min(5).max(240),
  customerNote: z.string().trim().max(500).default(''),
  currency: z.enum(['RSD', 'EUR']).default('RSD'),
  items: z.array(orderItemSchema).min(1).max(20),
});

const listOrdersQuerySchema = z.object({
  status: orderStatusSchema.optional(),
  q: z.string().trim().max(100).optional(),
});

const transitionSchema = z.object({
  toStatus: orderStatusSchema,
  note: z.string().trim().max(400).optional(),
  trackingCode: z.string().trim().max(80).optional(),
});

export interface OrderRoutesOptions {
  orderRepo: OrderRepository;
  storeName: string;
}

export async function registerOrderRoutes(
  app: FastifyInstance,
  opts: OrderRoutesOptions
): Promise<void> {
  const startedAt = Date.now();

  app.post('/api/v1/orders', async (request, reply) => {
    const parsed = createOrderSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Invalid order payload',
        details: z.flattenError(parsed.error),
      });
    }

    const order = await opts.orderRepo.createOrder({
      userId: request.authUser?.id ?? null,
      ...parsed.data,
    });
    return reply.code(201).send({ order });
  });

  app.get(
    '/api/v1/admin/orders',
    { preHandler: [requireRole(['ADMIN', 'OPERATOR'])] },
    async (request, reply) => {
      const parsed = listOrdersQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Invalid filter query',
          details: z.flattenError(parsed.error),
        });
      }

      const [orders, counts] = await Promise.all([
        opts.orderRepo.listOrders(parsed.data),
        opts.orderRepo.getOrderCounts(),
      ]);
      return reply.code(200).send({ orders, counts, statuses: ORDER_STATUSES });
    }
  );

  app.get(
    '/api/v1/admin/orders/:id',
    { preHandler: [requireRole(['ADMIN', 'OPERATOR'])] },
    async (request, reply) => {
      const id = (request.params as { id: string }).id;
      const order = await opts.orderRepo.findOrderById(id);
      if (!order) {
        return reply.code(404).send({ error: 'Order not found', code: 'ORDER_NOT_FOUND' });
      }
      return reply.code(200).send({
        order,
        allowedNextStatuses: ALLOWED_ORDER_TRANSITIONS[order.status],
      });
    }
  );

  app.patch(
    '/api/v1/admin/orders/:id/status',
    { preHandler: [requireRole(['ADMIN', 'OPERATOR'])] },
    async (request, reply) => {
      const id = (request.params as { id: string }).id;
      const parsed = transitionSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Invalid status transition payload',
          details: z.flattenError(parsed.error),
        });
      }

      const existing = await opts.orderRepo.findOrderById(id);
      if (!existing) {
        return reply.code(404).send({ error: 'Order not found', code: 'ORDER_NOT_FOUND' });
      }

      const allowed: OrderStatus[] = ALLOWED_ORDER_TRANSITIONS[existing.status];
      if (!allowed.includes(parsed.data.toStatus)) {
        return reply.code(400).send({
          error: `Cannot transition order from ${existing.status} to ${parsed.data.toStatus}`,
          code: 'INVALID_TRANSITION',
          allowedNextStatuses: allowed,
        });
      }

      const updated = await opts.orderRepo.transitionOrderStatus({
        id,
        toStatus: parsed.data.toStatus,
        actorEmail: request.authUser?.email ?? 'staff',
        note: parsed.data.note,
        trackingCode: parsed.data.trackingCode,
      });

      return reply.code(200).send({
        order: updated,
        allowedNextStatuses: updated ? ALLOWED_ORDER_TRANSITIONS[updated.status] : [],
      });
    }
  );

  app.get(
    '/api/v1/admin/status',
    { preHandler: [requireRole(['ADMIN', 'OPERATOR'])] },
    async (_request, reply) => {
      const counts = await opts.orderRepo.getOrderCounts();
      return reply.code(200).send({
        service: 'zhmy-be',
        store: opts.storeName,
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        counts,
        jobPrepWorker: {
          status: 'LOCAL_DIRECT',
          note: 'Direct server-side STL/PNG/SVG export active (remote job-prep-service planned in EPIC-004).',
        },
      });
    }
  );
}
