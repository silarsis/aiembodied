export interface ObserverScope {
  avatarId?: string;
  sourceId?: string;
  placeId?: string;
  component?: string;
  detail: boolean;
}

export interface ObserverSummary {
  id: string;
  name: string;
  scope: ObserverScope;
  createdAt: number;
}

export interface ObserverBridge {
  list(): Promise<ObserverSummary[]>;
  isEnabled(): Promise<boolean>;
  create(name: string, scope: ObserverScope): Promise<{ observer: ObserverSummary; token: string }>;
  revoke(id: string): Promise<boolean>;
  setEnabled(enabled: boolean): Promise<void>;
}
