export interface NpcFreightSelection {
  itemId: number;
  quantity: number;
}

export interface NpcFreightRequest {
  destinationId: number;
  items: NpcFreightSelection[];
}

export interface NpcFreightStart extends NpcFreightRequest {
  requestId: string;
  fee: number;
}

export interface NpcFreightQuote {
  originId: number;
  destinationId: number;
  items: Record<string, number>;
  volume: number;
  hops: number;
  fee: number;
  transitS: number;
}

export interface NpcFreightOrder extends Omit<NpcFreightQuote, 'transitS'> {
  id: number;
  createdAt: number;
  dueAt: number;
  deliveredAt: number | null;
}

export interface NpcFreightView {
  originId: number | null;
  destinations: { id: number; name: string }[];
  orders: NpcFreightOrder[];
}
