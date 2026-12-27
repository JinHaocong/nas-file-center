import React from 'react';
import { BrowserRouter, HashRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PaperProvider } from './contexts/PaperContext';
import { ThemeProvider } from './contexts/ThemeContext';
import { DisplayPreferencesProvider } from './contexts/DisplayPreferencesContext';
import { ConsoleToastProvider } from './components/ui/ConsoleToast';
import { AuthProvider } from './contexts/AuthContext';
import { AppRouter } from './router';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      retry: 1,
    },
  },
});

export const App: React.FC<{ demo?: boolean }> = ({ demo }) => {
  const Router = demo ? HashRouter : BrowserRouter;
  return (
    <QueryClientProvider client={queryClient}>
      <Router>
        <ThemeProvider>
          <PaperProvider>
            <DisplayPreferencesProvider>
              <ConsoleToastProvider>
                <AuthProvider>
                  <AppRouter />
                </AuthProvider>
              </ConsoleToastProvider>
            </DisplayPreferencesProvider>
          </PaperProvider>
        </ThemeProvider>
      </Router>
    </QueryClientProvider>
  );
};

export default App;
