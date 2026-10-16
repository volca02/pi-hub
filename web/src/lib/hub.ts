import { createContext, useContext } from "react";
import type { Command, Installation, SessionSummary, User } from "../types";

export interface Hub {
  user: User;
  sessions: SessionSummary[];
  installations: Installation[];
  commands: Record<string, Command[]>;
  wsConnected: boolean;
  refresh: () => void;
  loadCommands: (sessionId: string) => Promise<void>;
  logout: () => void;
}

export const HubCtx = createContext<Hub | null>(null);

export function useHub(): Hub {
  const ctx = useContext(HubCtx);
  if (!ctx) throw new Error("Hub context missing");
  return ctx;
}
