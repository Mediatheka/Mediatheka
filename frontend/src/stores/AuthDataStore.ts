import { create } from 'zustand';
import { AuthenticationType } from '../pages/Base';

interface AuthState {
  loggingOut: boolean;
  auth: AuthenticationType | null;
  setAuth: (auth: AuthenticationType) => void;
}

export const useAuthStore = create<AuthState>(set => ({
  auth: null,
  loggingOut: false,
  setAuth: auth => set({ auth }),
}));
