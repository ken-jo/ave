/** Host-owned identity and live admission shared by declarative projections. */
export interface LocalContentOrigin {
  id: string;
  label: string;
  refreshPolicy(): Promise<void>;
  isCurrent(workspace?: string): boolean;
}
