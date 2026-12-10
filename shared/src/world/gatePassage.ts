export interface GatePassage {
  id: number;
  gateId: number;
  otherSystemId: number;
  direction: 'in' | 'out';
  pilotName: string;
  shipType: string;
  at: number;
}

export interface GatePassagesView {
  passages: GatePassage[];
  hasMore: boolean;
}
