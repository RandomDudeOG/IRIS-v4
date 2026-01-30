
export interface ApiKey {
  id: string;
  name: string;
  value: string;
  status: 'active' | 'inactive';
}

export interface TranscriptionItem {
  type: 'user' | 'ai';
  text: string;
  timestamp: number;
}

export enum AppState {
  BOOTING = 'BOOTING',
  IDLE = 'IDLE',
  LOCKED = 'LOCKED',
  CONNECTING = 'CONNECTING',
  LISTENING = 'LISTENING',
  THINKING = 'THINKING',
  SPEAKING = 'SPEAKING',
  ERROR = 'ERROR'
}
