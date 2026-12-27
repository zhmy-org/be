import type {
  CreateOrderInput,
  ListOrdersFilter,
  OrderCounts,
  OrderRecord,
  OrderStatus,
} from './types.js';

export interface OrderRepository {
  createOrder(input: CreateOrderInput): Promise<OrderRecord>;
  listOrders(filter?: ListOrdersFilter): Promise<OrderRecord[]>;
  findOrderById(id: string): Promise<OrderRecord | null>;
  transitionOrderStatus(params: {
    id: string;
    toStatus: OrderStatus;
    actorEmail: string;
    note?: string;
    trackingCode?: string;
  }): Promise<OrderRecord | null>;
  getOrderCounts(): Promise<OrderCounts>;
  close?(): Promise<void>;
}
