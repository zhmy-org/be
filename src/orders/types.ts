export type OrderStatus =
  | 'NEW'
  | 'CONFIRMED'
  | 'READY_FOR_FABRICATION'
  | 'IN_FABRICATION'
  | 'PACKED'
  | 'SHIPPED'
  | 'DELIVERED'
  | 'CANCELLED';

export const ORDER_STATUSES: OrderStatus[] = [
  'NEW',
  'CONFIRMED',
  'READY_FOR_FABRICATION',
  'IN_FABRICATION',
  'PACKED',
  'SHIPPED',
  'DELIVERED',
  'CANCELLED',
];

export const ALLOWED_ORDER_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  NEW: ['CONFIRMED', 'CANCELLED'],
  CONFIRMED: ['READY_FOR_FABRICATION', 'CANCELLED'],
  READY_FOR_FABRICATION: ['IN_FABRICATION', 'CANCELLED'],
  IN_FABRICATION: ['PACKED', 'CANCELLED'],
  PACKED: ['SHIPPED'],
  SHIPPED: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export interface OrderItemInput {
  title: string;
  subtitle: string;
  mode: string;
  frameSizeLabel: string;
  woodFinishLabel: string;
  materialLabel: string;
  dimensionsMm: string;
  priceRsd: number;
  mapConfig: Record<string, unknown>;
}

export interface OrderItemRecord extends OrderItemInput {
  id: string;
}

export interface OrderStatusEventRecord {
  id: string;
  fromStatus: OrderStatus | null;
  toStatus: OrderStatus;
  actorEmail: string;
  note: string;
  createdAt: string;
}

export interface OrderRecord {
  id: string;
  orderNumber: string;
  status: OrderStatus;
  userId: string | null;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  shippingAddress: string;
  customerNote: string;
  currency: 'RSD' | 'EUR';
  totalRsd: number;
  trackingCode: string | null;
  createdAt: string;
  updatedAt: string;
  items: OrderItemRecord[];
  statusEvents: OrderStatusEventRecord[];
}

export interface CreateOrderInput {
  userId: string | null;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  shippingAddress: string;
  customerNote: string;
  currency: 'RSD' | 'EUR';
  items: OrderItemInput[];
}

export interface ListOrdersFilter {
  status?: OrderStatus;
  q?: string;
}

export type OrderCounts = Record<OrderStatus | 'ALL', number>;
