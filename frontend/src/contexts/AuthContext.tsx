import React, { createContext, useContext, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { useConsoleToast } from '../components/ui/ConsoleToast';
import { authApi } from '../api/auth';
import { api } from '../api/client';
import { User } from '../types';

interface AuthContextType {
  user: User | null;
  isAuthenticated: boolean;
  loading: boolean;
  login: (payload: { username: string; password: string }) => Promise<void>;
  logout: () => Promise<void>;
  refreshUser: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  isAuthenticated: false,
  loading: true,
  login: async () => {},
  logout: async () => {},
  refreshUser: async () => {},
});

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const navigate = useNavigate();
  const toast = useConsoleToast();
  const queryClient = useQueryClient();

  /** Drop every cached query so the next account never sees the previous one's data. */
  const clearSessionCache = () => {
    queryClient.cancelQueries();
    queryClient.clear();
  };

  const refreshUser = async () => {
    try {
      const me = await authApi.getMe();
      setUser(me);
    } catch {
      setUser(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    api.setOnUnauthorized(() => {
      setUser(null);
      clearSessionCache();
      navigate('/login', { replace: true });
    });
    refreshUser();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navigate]);

  const login = async (payload: { username: string; password: string }) => {
    const loggedUser = await authApi.login(payload);
    clearSessionCache();
    setUser(loggedUser);
    toast.success(`欢迎回来，${loggedUser.username}`);
  };

  const logout = async () => {
    try {
      await authApi.logout();
    } catch {
      // Ignore network error during logout
    } finally {
      setUser(null);
      clearSessionCache();
      toast.info('已安全退出登录');
      navigate('/login', { replace: true });
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        isAuthenticated: !!user,
        loading,
        login,
        logout,
        refreshUser,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => useContext(AuthContext);
